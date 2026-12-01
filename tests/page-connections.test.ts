// The browser's network connections on the page (docs/networking/adapters.md §3), in Chromium, on two stored machines
// whose only disk is blank: the firmware runs and finds nothing to boot, which is all an adapter needs to be live (its
// client gets the machine's port at the start). The control server, 127.0.0.1:1, never answers, so no client gets
// further than trying, and its connection is held all the same. A new machine connects in one wizard (no connections
// yet: straight to the kind); a second tab's machine sees that connection in use by the first, named, and takes it
// after asking, the first saying so; Change connection… on an adapter that has one asks first, and Edit leads to the
// connection's Settings (Back to the machine), Details… to its Details; the Network tab detaches it; an ephemeral connection is kept nowhere and is gone
// after a reload, its adapter detached and saying why; Connections renames and deletes (naming the machines it is on).
// A machine powered off lets its connection go; attached and detached from another tab, a running machine follows at
// once; adapters move up and down.
// Needs the firmware (images/build.sh edk2) and the tailnet client (net/ts/build.sh).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { type Browser, type BrowserContext, type Page } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { answerAsks } from './page-ask.ts';
import { t, t as tWords } from '../web/i18n.ts';
import { words } from './words.ts';
import { openHome } from './page-home.ts';

const NO_CONNECTION = t('network:NetAdapter.noConnection');
const CHANGE = t('network:NetAdapter.change');
const CONNECT = t('network:NetWizard.connect');
const ATTACH = t('network:NetWizard.attach');
const CHANGE_ADAPTER = t('machines:AdapterCard.adapter.change');
/** A connection to choose in the wizard, in use by `holder`'s machine. */
const heldBy = (holder: string) => words('network:NetPickStep.kind.held', { holder });
const FIRMWARE = new URL('../target/images/edk2/QEMU_EFI.fd', import.meta.url);
const WASM = new URL('../target/net/ts.wasm', import.meta.url);
const skip = !existsSync(FIRMWARE) ? 'SKIPPED: run images/build.sh edk2' : !existsSync(WASM) ? 'SKIPPED: build the tailnet client (net/ts/build.sh)' : undefined;

let browser: Browser;
let base: string;
let close: () => void;
const contexts: BrowserContext[] = [];
before(async () => {
  if (skip) return;
  const server = await startServer();
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
});
after(async () => { for (const c of contexts) await c.close().catch(() => {}); await browser?.close(); close?.(); });

/** Two stored machines, each with a blank disk and one adapter, made through the page's own code. */
async function seed(page: Page): Promise<{ a: string; b: string }> {
  return page.evaluate(async (modules) => {
    // Typed here as the page has them (tsc can't resolve the page's absolute URLs).
    const { Store } = await import(modules[0]) as typeof import('../web/app/store.ts');
    const { attach, createDisk, createMachine } = await import(modules[1]) as typeof import('../web/app/machines.ts');
    const store = await Store.open();
    const ids: string[] = [];
    for (const name of ['Alpha', 'Bravo']) {
      const m = await createMachine(store, { name, ncpus: 1, ramMiB: 256, display: '2d', usb: false });
      await attach(store, m, await createDisk(store, { kind: 'blank', size: 64 << 20, name: `${name} disk` }));
      ids.push(m.id);
    }
    store.close();
    return { a: ids[0], b: ids[1] };
  }, ['/web/app/store.ts', '/web/app/machines.ts']);
}
/** What IndexedDB `waarm64` has of a kind (connections, machines). */
const records = (page: Page, kind: string) => page.evaluate((k) => new Promise<{ id: string; [k: string]: unknown }[]>((resolve, reject) => {
  const open = indexedDB.open('waarm64');
  open.onsuccess = () => {
    const req = open.result.transaction(k).objectStore(k).getAll();
    req.onsuccess = () => { open.result.close(); resolve(req.result); };
    req.onerror = () => reject(req.error);
  };
  open.onerror = () => reject(open.error);
}), kind);
const adapterOf = async (page: Page, id: string) => ((await records(page, 'machines')).find((m) => m.id === id)!.adapters as { connection?: string }[])[0];
const phase = (page: Page) => page.evaluate(() => document.getElementById('network')?.dataset.phase);
const text = async (page: Page, sel: string) => (await page.locator(sel).textContent()) ?? '';
/** The page's machine has started (its adapters are live). */
const started = (page: Page) => page.waitForFunction(() => ['booting', 'running'].includes(document.getElementById('state')?.dataset.state ?? ''), null, { timeout: 60_000 });
async function menu(page: Page) {
  if (!(await page.evaluate(() => (document.getElementById('network') as HTMLDetailsElement).open))) await page.locator('#network summary').click();
}
/** A new tailnet connection on the page's machine's first adapter, through the menu's wizard (`pick`: the browser has some already). */
async function newTailnet(page: Page, o: { hostname: string; pick: boolean; keep?: boolean }) {
  await menu(page);
  await page.click('#net-setup');
  // An adapter that has a connection: the wizard asks first; another one is attached.
  if (await page.locator('#net-step-change').isVisible()) await page.click('#net-change-other');
  assert.equal(await page.locator('#net-step-pick').isVisible(), o.pick, o.pick ? 'the connections to choose from first' : 'no connections yet: the kind at once');
  if (o.pick) await page.click('#net-pick-new');
  await page.click('#net-pick-tailnet');
  await page.fill('#net-control', 'http://127.0.0.1:1');
  await page.fill('#net-hostname', o.hostname);
  assert.equal(await page.isChecked('#net-keep'), true, 'kept by default');
  if (o.keep === false) await page.uncheck('#net-keep');
  await page.click('#net-connect');
  await page.waitForFunction(() => !(document.getElementById('net-wizard') as HTMLDialogElement).open, null, { timeout: 10_000 });
  await page.waitForFunction(() => document.getElementById('network')!.dataset.phase !== 'off', null, { timeout: 30_000 });
}

test('connections: a new machine connected in one wizard, another tab\'s machine taking it, Detach, an ephemeral one gone after a reload, Connections', { skip, timeout: 5 * 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  contexts.push(context);
  const pageA = await context.newPage();
  const errors: string[] = [];
  const asked: string[] = [];
  pageA.on('pageerror', (e) => errors.push(`A: ${e}`));
  await answerAsks(pageA, (q) => { asked.push(`A: ${q.text}`); });
  await pageA.goto(`${base}/web/app/?autostart=1`);
  const { a, b } = await seed(pageA);

  // Alpha: no connections yet, so Connect… goes straight to the kind; one wizard attaches and connects.
  await pageA.goto(`${base}/web/app/?autostart=1&m=${a}`);
  await started(pageA);
  await menu(pageA);
  assert.ok((await text(pageA, '#net-conn')).includes(NO_CONNECTION), 'the menu says no connection is attached');
  await newTailnet(pageA, { hostname: 'alpha', pick: false });
  const [t] = await records(pageA, 'connections');
  assert.ok(t, 'the connection is kept');
  assert.deepEqual(t.tailnet, { controlURL: 'http://127.0.0.1:1', hostname: 'alpha', exitNode: '', stateKey: t.id });
  assert.equal(t.ephemeral, false);
  assert.equal((await adapterOf(pageA, a)).connection, t.id, 'attached to Alpha\'s adapter');
  assert.match(await text(pageA, '#net-conn'), /127\.0\.0\.1:1/);
  assert.equal(await text(pageA, '#net-setup'), CHANGE);

  // Change connection… on Alpha's adapter, which has a connection: the wizard asks first. Attach a different connection
  // goes on to the pick step (Back returns to the choice); Edit closes it for the connection's Settings on the Home
  // page, whose Save writes it back and whose Back leads to the machine's screen.
  await pageA.click('#net-setup');
  await pageA.locator('#net-step-change').waitFor({ state: 'visible' });
  assert.equal(await text(pageA, '#net-wizard-title'), tWords('network:NetWizard.title.change'));
  await pageA.click('#net-change-other');
  assert.equal(await pageA.locator('#net-step-pick').isVisible(), true);
  assert.equal(await pageA.locator('[id^=net-pick-edit-]').count(), 0, 'no Edit… on the connections to pick');
  await pageA.click('#net-back');
  await pageA.click('#net-change-edit');
  await pageA.locator('section[data-selected=connection-settings]').waitFor();
  assert.equal(await pageA.evaluate(() => location.hash), `#home/connections/${t.id}/settings`);
  assert.equal(await pageA.locator('.machines nav [data-action=back]').getAttribute('data-back'), 'screen');
  assert.equal(await pageA.locator('#settings-hostname').inputValue(), 'alpha');
  await pageA.fill('#settings-hostname', 'alpha-two');
  await pageA.click('section[data-selected=connection-settings] [data-action=save]');
  await pageA.waitForFunction(() => !document.querySelector('section[data-selected=connection-settings] [data-action=revert]'), null, { timeout: 15_000 });
  assert.equal(((await records(pageA, 'connections'))[0].tailnet as { hostname: string }).hostname, 'alpha-two', 'saved');
  await pageA.click('.machines nav [data-action=back]');
  await pageA.waitForFunction(() => document.getElementById('machines-open')?.getAttribute('aria-pressed') === 'false', null, { timeout: 5000 });
  // Details… leads to the connection's Details, Back to the machine's screen too.
  await menu(pageA);
  await pageA.click('#net-details-open');
  await pageA.locator('section[data-selected=connection-details]').waitFor();
  assert.equal(await pageA.evaluate(() => location.hash), `#home/connections/${t.id}`);
  await pageA.keyboard.press('Escape');
  await pageA.waitForFunction(() => document.getElementById('machines-open')?.getAttribute('aria-pressed') === 'false', null, { timeout: 5000 });

  // Bravo, in another tab: Alpha has it, and says so; Use it here takes it (Alpha disconnects and says why).
  const pageB = await context.newPage();
  pageB.on('pageerror', (e) => errors.push(`B: ${e}`));
  await answerAsks(pageB, (q) => { asked.push(`B: ${q.text}`); });
  await pageB.goto(`${base}/web/app/?autostart=1&m=${b}`);
  await started(pageB);
  await menu(pageB);
  await pageB.click('#net-setup');
  assert.equal(await pageB.locator('#net-step-pick').isVisible(), true);
  const choice = pageB.locator(`[data-connection="${t.id}"]`);
  // New connection… and Back: the choice again.
  await pageB.click('#net-pick-new');
  await pageB.click('#net-pick-tailnet');
  assert.equal(await pageB.locator('#net-hostname').inputValue(), '', "a new connection's form");
  await pageB.click('#net-back');
  await pageB.click('#net-back');
  await pageB.waitForFunction(([id, src]) => new RegExp(src).test(document.querySelector(`[data-connection="${id}"]`)?.textContent ?? ''), [t.id, heldBy('Alpha').source], { timeout: 5_000 });
  await choice.click();
  assert.equal(await text(pageB, '#net-connect'), CONNECT);
  await pageB.click('#net-connect');
  await pageB.waitForFunction(() => document.getElementById('network')!.dataset.phase !== 'off', null, { timeout: 30_000 });
  assert.equal(asked.length, 1, `asked once: ${asked}`);
  assert.match(asked[0], /^B: /);
  assert.match(asked[0], words('network:net-claims.held', { holder: 'Alpha' }));
  assert.match(asked[0], words('network:network-actions.held.useHere'));
  await pageA.waitForFunction(() => document.getElementById('network')!.dataset.phase === 'off', null, { timeout: 15_000 });
  await menu(pageA);
  assert.match(await text(pageA, '#net-hint'), words('network:net-live.taken'));
  assert.equal(await pageA.locator('#net-connect-now').isVisible(), true, 'Alpha keeps it attached: Connect is there');
  assert.equal((await adapterOf(pageB, b)).connection, t.id, 'attached to Bravo too');

  // Alpha's Network tab: Detach takes it off Alpha. (Home opens where the connection's page was left: Connections.)
  await openHome(pageA);
  await pageA.click(`[data-machine="${a}"]`);
  await pageA.click('[data-tab="network"]');
  await pageA.waitForSelector('[data-adapter="0"] [data-action="detach-connection"]');
  await pageA.click('[data-adapter="0"] [data-action="detach-connection"]');
  await pageA.waitForFunction((src) => new RegExp(src).test(document.querySelector('[data-adapter="0"] [data-connection-name]')?.textContent ?? ''), words('machines:AdapterCard.adapter.noConnection').source, { timeout: 10_000 });
  assert.equal((await adapterOf(pageA, a)).connection, undefined);

  // Bravo: an ephemeral connection in its place, kept nowhere; after a reload it is gone and the adapter says so.
  await menu(pageB);
  await newTailnet(pageB, { hostname: 'bravo', pick: true, keep: false });
  assert.equal((await records(pageB, 'connections')).length, 1, 'the ephemeral one is not stored');
  assert.match(await text(pageB, '#net-conn'), words('network:NetAdapter.connection.ephemeral'));
  const eph = (await adapterOf(pageB, b)).connection;
  assert.ok(eph && eph !== t.id);
  await pageB.reload();
  await started(pageB);
  await pageB.waitForFunction((src) => new RegExp(src).test(document.getElementById('net-hint')?.textContent ?? ''), words('network:net-live.gone').source, { timeout: 15_000 });
  assert.equal(await phase(pageB), 'off');
  assert.ok((await text(pageB, '#net-conn')).includes(NO_CONNECTION), 'the menu says no connection is attached');
  assert.equal((await adapterOf(pageB, b)).connection, undefined, 'detached in the record');

  // Connections: rename, then delete (it is on no machine now; the question says what goes).
  await openHome(pageB);
  await pageB.click('[data-machine="connections"]');
  const row = pageB.locator(`li[data-connection="${t.id}"]`);
  await row.locator('[data-field="connection-name"]').fill('Home tailnet');
  await row.locator('[data-field="connection-name"]').press('Enter');
  await row.locator('[data-field="connection-name"]').blur();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await records(pageB, 'connections'))[0].name, 'Home tailnet');
  asked.length = 0;
  await row.locator('[data-action="delete-connection"]').click();
  await pageB.waitForFunction((id) => !document.querySelector(`li[data-connection="${id}"]`), t.id, { timeout: 10_000 });
  assert.equal(asked.length, 1);
  assert.match(asked[0], words('network:network-actions.delete.confirm.what', { name: 'Home tailnet' }));
  assert.deepEqual(await records(pageB, 'connections'), []);
  assert.deepEqual(errors, []);
});

test('power off lets a connection go; a running machine follows what another tab attaches; adapters move', { skip, timeout: 5 * 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  contexts.push(context);
  const pageA = await context.newPage();
  const errors: string[] = [];
  pageA.on('pageerror', (e) => errors.push(`A: ${e}`));
  await answerAsks(pageA, () => {});
  await pageA.goto(`${base}/web/app/?autostart=1`);
  const { a, b } = await seed(pageA);
  const locks = () => pageA.evaluate(async () => ((await navigator.locks.query()).held ?? []).map((l) => l.name!).filter((n) => n.startsWith('waarm64-net:')));
  /** The locks once they are `want` (or after 5 s): a lock is let go just after its client stops, and freed asynchronously. */
  const locksBecome = async (want: string[]) => {
    let got = await locks();
    for (let k = 0; k < 50 && JSON.stringify(got) !== JSON.stringify(want); k++) {
      await pageA.waitForTimeout(100);
      got = await locks();
    }
    return got;
  };

  // Alpha connects, and powered off lets go: nothing to Connect to, and Change connection… still there.
  await pageA.goto(`${base}/web/app/?autostart=1&m=${a}`);
  await started(pageA);
  await newTailnet(pageA, { hostname: 'alpha', pick: false });
  const [t] = await records(pageA, 'connections');
  assert.deepEqual(await locks(), [`waarm64-net:${t.id}`]);
  await pageA.click('#power-off');
  await pageA.waitForFunction(() => document.getElementById('state')?.dataset.state === 'off', null, { timeout: 30_000 });
  await pageA.waitForFunction(() => document.getElementById('network')!.dataset.phase === 'off', null, { timeout: 10_000 });
  assert.deepEqual(await locksBecome([]), [], 'its lock is let go');
  // Connections says no one has it (not another tab: the lock let go here is still held a moment after).
  await openHome(pageA);
  await pageA.click('[data-machine="connections"]');
  const meta = pageA.locator(`li[data-connection="${t.id}"] .meta`);
  await meta.waitFor({ timeout: 10_000 });
  await pageA.waitForTimeout(500);
  const state = await meta.textContent() ?? '';
  assert.ok(state.includes(tWords('machines:ConnectionsPane.connection.unused')), `not in use: ${state}`);
  await pageA.click('#wordmark[data-action=back]');
  assert.equal((await records(pageA, 'connections'))[0].connectAtStart, true, "it isn't a Disconnect");
  await menu(pageA);
  assert.equal(await pageA.locator('#net-connect-now').isVisible(), false);
  assert.equal(await text(pageA, '#net-setup'), CHANGE);

  // Bravo runs in another tab; from Alpha's tab, attaching to it connects it there at once.
  const pageB = await context.newPage();
  pageB.on('pageerror', (e) => errors.push(`B: ${e}`));
  await pageB.goto(`${base}/web/app/?autostart=1&m=${b}`);
  await started(pageB);
  assert.equal(await phase(pageB), 'off');
  await openHome(pageA);
  await pageA.click(`[data-machine="${b}"]`);
  await pageA.click('[data-tab="network"]');
  await pageA.click('[data-adapter="0"] [data-action="attach-connection"]');
  await pageA.locator(`#net-wizard [data-connection="${t.id}"]`).click();
  assert.equal(await text(pageA, '#net-connect'), ATTACH);
  await pageA.click('#net-connect');
  await pageB.waitForFunction(() => document.getElementById('network')!.dataset.phase !== 'off', null, { timeout: 15_000 });
  assert.deepEqual(await locksBecome([`waarm64-net:${t.id}`]), [`waarm64-net:${t.id}`], 'Bravo holds it');
  await menu(pageB);
  assert.match(await text(pageB, '#net-conn'), /127\.0\.0\.1:1/);
  // Detached there, it stops here.
  await pageA.click('[data-adapter="0"] [data-action="detach-connection"]');
  await pageB.waitForFunction(() => document.getElementById('network')!.dataset.phase === 'off', null, { timeout: 15_000 });
  assert.deepEqual(await locksBecome([]), []);
  // The menu's line follows the phase a moment later (under CI's load it was read before it moved: 2026-11-02).
  await pageB.waitForFunction((words) => (document.querySelector('#net-conn')?.textContent ?? '').includes(words), NO_CONNECTION, { timeout: 5_000 }).catch(() => {});
  assert.ok((await text(pageB, '#net-conn')).includes(NO_CONNECTION), 'the menu says no connection is attached');
  await pageB.close();

  // Alpha, off: a second adapter, moved first. The first can't go up, the last can't go down, and Save keeps the order.
  await pageA.click(`[data-machine="${a}"]`);
  await pageA.click('[data-tab="network"]');
  await pageA.click('[data-action="add-adapter"]');
  assert.equal(await pageA.locator('[data-adapter="0"] [data-action="adapter-up"]').isDisabled(), true);
  assert.equal(await pageA.locator('[data-adapter="1"] [data-action="adapter-down"]').isDisabled(), true);
  await pageA.click('[data-action="save"]');
  await pageA.waitForFunction(() => document.querySelector('[data-action="save"]')?.hasAttribute('disabled') !== false, null, { timeout: 10_000 });
  const macs = async () => ((await records(pageA, 'machines')).find((m) => m.id === a)!.adapters as { mac: string }[]).map((x) => x.mac);
  const before = await macs();
  assert.equal(before.length, 2);
  await pageA.click('[data-adapter="1"] [data-action="adapter-up"]');
  await pageA.click('[data-action="save"]');
  await pageA.waitForFunction(() => document.querySelector('[data-action="save"]')?.hasAttribute('disabled') !== false, null, { timeout: 10_000 });
  assert.deepEqual(await macs(), [before[1], before[0]]);

  // The MAC, typed over where it is: what isn't one is refused (the field goes back, a note says why), another
  // adapter's too; one typed in dashes and capitals is written as the page writes MACs. The icon beside it gives a new
  // random one. Each is the draft's until Save.
  const macField = '[data-adapter="0"] [data-field="mac"]';
  const typeMac = async (mac: string) => { await pageA.fill(macField, mac); await pageA.press(macField, 'Enter'); };
  const saved = async () => {
    await pageA.click('[data-action="save"]');
    await pageA.waitForFunction(() => document.querySelector('[data-action="save"]')?.hasAttribute('disabled') !== false, null, { timeout: 10_000 });
  };
  await typeMac('52:54:00:zz');
  assert.match(await text(pageA, '[data-adapter="0"] [data-mac-error]'), words('machines:AdapterCard.adapter.mac.bad'));
  assert.equal(await pageA.inputValue(macField), before[1], 'the field goes back');
  await typeMac(before[0]);
  assert.match(await text(pageA, '[data-adapter="0"] [data-mac-error]'), words('machines:AdapterCard.adapter.mac.taken'));
  assert.equal(await pageA.locator('[data-action="save"]').isDisabled(), true, 'nothing to save');
  await typeMac('52-54-00-AB-CD-EF');
  assert.equal(await pageA.inputValue(macField), '52:54:00:ab:cd:ef');
  assert.equal(await pageA.locator('[data-adapter="0"] [data-mac-error]').count(), 0);
  await saved();
  assert.deepEqual(await macs(), ['52:54:00:ab:cd:ef', before[0]]);
  await pageA.click('[data-adapter="0"] [data-action="new-mac"]');
  const renewed = await pageA.inputValue(macField);
  assert.ok(/^52:54:00(:[0-9a-f]{2}){3}$/.test(renewed) && renewed !== '52:54:00:ab:cd:ef' && renewed !== before[0], renewed);
  await saved();
  assert.deepEqual(await macs(), [renewed, before[0]]);

  // Still off, the new adapter (now first) gets the connection from its row: the row says so at once (Change
  // connection… and Detach), with no reload, though nothing connects until the machine starts; Detach brings Attach back.
  const row = '.adapters [data-adapter="0"]';
  const rowShows = (attached: boolean) => pageA.waitForFunction(([sel, attached, change]) => {
    const detach = !!document.querySelector(`${sel} [data-action="detach-connection"]`);
    return detach === attached && (document.querySelector(`${sel} [data-action="attach-connection"]`)?.textContent === change) === attached;
  }, [row, attached, CHANGE_ADAPTER] as const, { timeout: 5_000 })
    .catch(async (e) => { throw new Error(`${e}; the row says ${await text(pageA, row)}`); });
  await rowShows(false);
  await pageA.click(`${row} [data-action="attach-connection"]`);
  await pageA.locator(`#net-wizard [data-connection="${t.id}"]`).click();
  assert.equal(await text(pageA, '#net-connect'), ATTACH);
  await pageA.click('#net-connect');
  await rowShows(true);
  assert.equal(((await records(pageA, 'machines')).find((m) => m.id === a)!.adapters as { connection?: string }[])[0].connection, t.id, 'kept in the record');
  await pageA.click(`${row} [data-action="detach-connection"]`);
  await rowShows(false);
  assert.deepEqual(errors, []);
});

test('a room connection to the global public room: the room\'s first choice, straight to its switches, both on', { skip, timeout: 2 * 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`${e}`));
  await answerAsks(page, () => {});
  await page.goto(`${base}/web/app/?autostart=1`);
  await openHome(page);
  await page.click('[data-machine="connections"]');
  await page.click('[data-action="new-connection"]');
  await page.click('#net-pick-room');
  const choices = await page.locator('#net-step-room-pick button').evaluateAll((bs) => bs.map((b) => b.id));
  assert.deepEqual(choices, ['net-room-global', 'net-room-create', 'net-room-join'], 'the global room first');
  await page.waitForFunction(() => document.activeElement?.id === 'net-room-global', null, { timeout: 5_000 });
  await page.click('#net-room-global');
  assert.equal(await text(page, '#net-wizard-title'), t('network:NetWizard.title.roomGlobal'));
  assert.equal(await page.locator('#net-room-id').count(), 0, 'no name to give');
  assert.equal(await page.locator('#net-room-link').count(), 0, 'no link to paste');
  assert.match(await text(page, '#net-room-global-note'), words('network:NetRoomStep.room.global.note'));
  assert.equal(await page.isChecked('#net-room-direct'), true, 'direct connections on');
  assert.equal(await page.isChecked('#net-room-incoming'), true, 'incoming connections on');
  await page.click('#net-back');
  assert.equal(await page.locator('#net-step-room-pick').isVisible(), true, 'Back goes to the room\'s choice');
  await page.click('#net-room-global');
  await page.click('#net-connect');
  await page.waitForFunction(() => !(document.getElementById('net-wizard') as HTMLDialogElement).open, null, { timeout: 10_000 });
  const [c] = await records(page, 'connections');
  assert.equal(c?.kind, 'room');
  assert.equal(c.name, 'global');
  const room = c.room as { link: string; incoming: boolean; relayOnly: boolean };
  assert.deepEqual([room.link, room.incoming, room.relayOnly], ['waarm64-room:global', true, false]);
  assert.deepEqual(errors, []);
});
