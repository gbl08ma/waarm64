// A save that the machine moved on from while its USB ports were being emptied (web/app/areas/snapshot-actions.ts,
// docs/usb.md "The page"): what `emptyPorts` detached is attached again (`plugBack`), the built-in keyboard too, for a
// snapshot to a file, a kept one and Suspend alike (review/template-gate-tidy-names finding 6). In Chromium over a
// made-up run, no guest. ~3 s.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, type Browser } from 'playwright-core';
import { startServer } from '../tools/serve.ts';

let browser: Browser;
let base: string;
let close: () => void;
before(async () => {
  const server = await startServer();
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
});
after(async () => { await browser?.close(); close?.(); });

test('a save abandoned after the USB ports were emptied (a stop began meanwhile) attaches the devices again', { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/tests/browser/core.html`);
  const r = await page.evaluate(async () => {
    (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = undefined; // a download: no picker
    const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
    const { power } = await import('/web/app/areas/power.svelte.ts' as string);
    const saved: string[] = [];
    const run = {
      live: () => true,
      input: { hold: () => undefined },
      save: (m: { type: string }) => saved.push(m.type),
    };
    const plugged: unknown[] = [];
    const noop = () => undefined;
    const actions = new SnapshotActions({
      machine: { run, name: 'm', stored: { record: { id: 'm1', name: 'm' }, disks: new Map() } },
      messages: { stateText: noop, notify: noop, setState: noop },
      agent: { syncClock: noop, dropCaches: async () => undefined, owesRenew: () => false },
      refusal: async () => undefined,
      askBytes: async () => 0,
      // The ports emptied (the keyboard and a stick), while a stop (Restart, a guest's reboot) began.
      emptyPorts: async () => {
        power.switching = true;
        return ['keyboard', 'stick'];
      },
      plugBack: async (_r: unknown, was: unknown) => {
        plugged.push(was);
      },
    });
    const out: Record<string, unknown> = {};
    for (const [name, f] of [
      ['file', () => actions.save({ toFile: true })],
      ['kept', () => actions.keep('k')],
      ['suspend', () => actions.suspend()],
    ] as const) {
      power.state = 'running';
      power.switching = false;
      plugged.length = 0;
      await f();
      out[name] = { plugged: [...plugged], saving: power.saving };
    }
    power.switching = false;
    return { out, saved };
  });
  const back = { plugged: [['keyboard', 'stick']], saving: false };
  assert.deepEqual(r, { out: { file: back, kept: back, suspend: back }, saved: [] });
  await page.close();
});
