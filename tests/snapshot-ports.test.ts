// A save's start and end around the machine (web/app/areas/snapshot-actions.ts, docs/usb.md "The page"): one that
// the machine moved on from while its USB ports were being emptied attaches again what `emptyPorts` detached
// (`plugBack`), the built-in keyboard too, for a snapshot to a file, a kept one and Suspend alike
// (review/template-gate-tidy-names finding 6); a second save asked before the first's starts is none
// (review/sound-renew-overlay-asks finding 4); a Suspend that fails sets the guest's clock as a snapshot's resume does
// (finding 3); a save that fails after the machine stopped by itself (the guest powered off) doesn't say it runs on
// (review/console-renew-save-mic finding 2). In Chromium over a made-up run, no guest. ~3 s.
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

test('a second save asked while the first prepares (a double press) is none: the devices stay out until the one save resumes', { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/tests/browser/core.html`);
  const r = await page.evaluate(async () => {
    const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
    const { power } = await import('/web/app/areas/power.svelte.ts' as string);
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const saves: string[] = [];
    const events: string[] = [];
    let finish: (() => void) | undefined;
    const run = {
      live: () => true,
      input: { hold: () => undefined },
      save: (m: { type: string }, o: { done: (d: unknown) => void }) => {
        saves.push(m.type);
        finish = () => o.done({ type: 'snapshot-done', pins: [], bytes: 1, pausedMs: 1 });
      },
    };
    const noop = () => undefined;
    let attached = ['stick'];
    const actions = new SnapshotActions({
      machine: {
        run,
        name: 'm',
        stored: { record: { id: 'm1', name: 'm' }, disks: new Map() },
        about: async () => ({ shape: {}, shapeHash: 'h', urls: [] }),
        store: { writing: (f: () => Promise<unknown>) => f(), put: async () => undefined },
      },
      messages: { stateText: noop, notify: noop, setState: noop },
      agent: { syncClock: noop, dropCaches: async () => undefined, owesRenew: () => false },
      refusal: async () => { await tick(); },
      askBytes: async () => 0,
      emptyPorts: async () => {
        await tick();
        const was = attached;
        attached = [];
        events.push(`out:${was.join()}`);
        return was;
      },
      plugBack: async (_r: unknown, was: string[]) => {
        if (was.length) events.push(`back:${was.join()}${power.saving ? ' while saving' : ''}`);
        attached = [...attached, ...was];
      },
    });
    power.state = 'running';
    power.switching = power.saving = false;
    const a = actions.keep('a');
    const b = actions.keep('b');
    await b;
    for (let i = 0; i < 100 && !finish; i++) await tick();
    finish?.();
    await a;
    return { saves, events, attached, saving: power.saving };
  });
  assert.deepEqual(r, { saves: ['snapshot'], events: ['out:stick', 'back:stick'], attached: ['stick'], saving: false });
  await page.close();
});

test("a Suspend that fails (the machine runs on) sets the guest's clock, held during its pause", { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/tests/browser/core.html`);
  const r = await page.evaluate(async () => {
    const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
    const { power } = await import('/web/app/areas/power.svelte.ts' as string);
    const noop = () => undefined;
    let synced = 0;
    let failed = false;
    const run = {
      live: () => true,
      input: { hold: () => undefined },
      save: (_m: unknown, o: { error: (e: unknown) => void }) => {
        failed = true;
        o.error(new Error('the storage is full'));
      },
    };
    const actions = new SnapshotActions({
      machine: { run, name: 'm', stored: { record: { id: 'm1', name: 'm' }, disks: new Map() } },
      messages: { stateText: noop, notify: noop, setState: noop },
      agent: { syncClock: () => void synced++, dropCaches: async () => undefined, owesRenew: () => false },
      refusal: async () => undefined,
      askBytes: async () => 0,
      emptyPorts: async () => [],
      plugBack: async () => undefined,
    });
    power.state = 'running';
    power.switching = power.saving = false;
    await actions.suspend();
    return { failed, synced, saving: power.saving, paused: power.paused };
  });
  assert.deepEqual(r, { failed: true, synced: 1, saving: false, paused: false });
  await page.close();
});

test('a save that fails after the machine stopped by itself says no "still running" and leaves the stopped state as it is', { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/tests/browser/core.html`);
  const r = await page.evaluate(async () => {
    (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = undefined; // a download: no picker
    const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
    const { power } = await import('/web/app/areas/power.svelte.ts' as string);
    const { said: words, t } = await import('/web/i18n.ts' as string);
    const { MsgError } = await import('/web/msg.ts' as string);
    const noop = () => undefined;
    const said: { states: string[]; notes: string[][]; synced: number } = { states: [], notes: [], synced: 0 };
    // The run stays the page's after the guest powered off (web/app/run/runner.ts `ended`): `live()` is still true.
    const run = {
      live: () => true,
      input: { hold: () => undefined },
      save: (_m: unknown, o: { error: (e: unknown) => void }) => {
        power.state = 'off'; // the worker said `off` during the save, and its end failed the save
        o.error(new MsgError('snapshots:run.stopped'));
      },
    };
    const actions = new SnapshotActions({
      machine: {
        run,
        name: 'm',
        stored: { record: { id: 'm1', name: 'm' }, disks: new Map() },
        about: async () => ({ shape: {}, shapeHash: 'h', urls: [] }),
        store: { writing: (f: () => Promise<unknown>) => f(), put: async () => undefined },
      },
      messages: {
        stateText: noop,
        notify: (m: unknown) => said.notes.push(words(m).details),
        setState: (s: string) => said.states.push(s),
      },
      agent: { syncClock: () => void said.synced++, dropCaches: async () => undefined, owesRenew: () => false },
      refusal: async () => undefined,
      askBytes: async () => 0,
      emptyPorts: async () => [],
      plugBack: async () => undefined,
    });
    for (const f of [() => actions.save({ toFile: true }), () => actions.keep('k'), () => actions.suspend()]) {
      power.state = 'running';
      power.switching = power.saving = false;
      await f();
    }
    const runsOn = [
      t('snapshots:snapshot-actions.runsOn.noFile'),
      t('snapshots:snapshot-actions.runsOn.nothingKept'),
      t('machine:snapshot-actions.runsOn'),
    ];
    return { ...said, runsOn: said.notes.flat().filter((l) => runsOn.includes(l)), saving: power.saving };
  });
  assert.equal(r.notes.length, 3, 'each failure is said');
  assert.deepEqual(r.runsOn, [], 'none says the machine runs on');
  assert.deepEqual(r.states, [], "the stopped state's message and actions stay");
  assert.equal(r.synced, 0, 'no clock to set');
  assert.equal(r.saving, false);
  await page.close();
});
