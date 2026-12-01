// A save's start and end around the machine (web/app/areas/snapshot-actions.ts, docs/usb.md "The page"): one that
// the machine moved on from while its USB ports were being emptied attaches again what `emptyPorts` detached
// (`plugBack`), the built-in keyboard too, for a snapshot to a file, a kept one and Suspend alike
// (review/template-gate-tidy-names finding 6); a second save asked before the first's starts is none
// (review/sound-renew-overlay-asks finding 4); a Suspend that fails sets the guest's clock as a snapshot's resume does
// (finding 3); a save that fails after the machine stopped by itself (the guest powered off) doesn't say it runs on
// (review/console-renew-save-mic finding 2); a crash during a Suspend fails it on a run that ended, whose close waits
// for the save's stop (review/intro-close-errors findings 1 and 2); the start's USB attaches wait while a save holds the
// ports empty, and a machine that stops by itself keeps its lock until its worker closed it (review/crash-videodelay-spin
// findings 1 and 2); USB across saves: a second save during the first's re-attaches, a device attached during the question, one
// another tab took during the save (review/usb-lock-flush-spin findings 1, 9 and 2); a device taken from another tab
// while a save empties the ports lets its lock go, and the devices coming back keep their connectors
// (review/usb-saves-spin-waits findings 1 and 2); a Suspend asked while a save prepares or runs (Home's Suspend and
// open) says why it can't and reports it didn't start (finding 3); Detach there answered once the ports are emptied or
// closed leaves the other tab its device (review/usb-locks-suspend-clock finding 2); Snapshot to a file asks about its
// devices before the picker (review/usb-saves-spin-waits finding 5); a lock let go of and taken again at once is had
// (finding 10). In Chromium over a made-up run, no guest; a panic's 2 s tail on Playwright's clock. ~10 s.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type Browser } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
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

test("a crash during a Suspend: the suspend's failure sees a run that ended (no \"still running\", no clock, no devices back), and the run's close waits for the save's stop", { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/tests/browser/core.html`);
  const r = await page.evaluate(async () => {
    const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
    const { Runner } = await import('/web/app/run/runner.ts' as string);
    const { Run, SAVE_STOP_MS } = await import('/web/app/run/run.ts' as string);
    const { power } = await import('/web/app/areas/power.svelte.ts' as string);
    const { said: words, t } = await import('/web/i18n.ts' as string);
    const { MsgError } = await import('/web/msg.ts' as string);
    const noop = () => undefined;
    // A machine worker that never says `stopped` (its stop waits for the save: web/app/worker.ts `stop`).
    const worker = Object.assign(new EventTarget(), { terminated: false, postMessage: noop, terminate: () => void (worker.terminated = true) });
    const machine: Record<string, unknown> = { name: 'm', stored: { record: { id: 'm1', name: 'm', attachments: [] }, disks: new Map() } };
    const ch = { serial: new MessageChannel(), display: new MessageChannel(), netLinks: [] };
    const input = { hold: noop, detach: noop, mouseLock: noop, held: () => false };
    const run = new Run(machine, { worker, input, ch, usb: { close: noop } });
    machine.run = run;
    const said = { states: [] as string[], notes: [] as string[][], synced: 0, plugged: [] as boolean[] };
    const messages = {
      stateText: noop,
      notify: (m: unknown) => said.notes.push(words(m).details),
      setState: (s: string) => said.states.push(s),
    };
    const agent = { syncClock: () => void said.synced++, dropCaches: async () => undefined, owesRenew: () => false, end: noop };
    const actions = new SnapshotActions({
      machine,
      messages,
      agent,
      refusal: async () => undefined,
      askBytes: async () => 0,
      emptyPorts: async () => ['stick'],
      plugBack: async (r: { live(): boolean }) => void said.plugged.push(r.live()),
    });
    const runner = new Runner({
      machine,
      messages,
      agent,
      alive: { clear: noop },
      audio: { detach: noop },
      folders: { end: noop },
      later: { problems: () => ({ table: { emulator: [] } }) },
    });
    power.state = 'running';
    power.switching = power.saving = false;
    await actions.suspend();
    // The GPU worker fails during the save: the run crashes. The close's timer is what it waits for the worker's stop.
    const delays: number[] = [];
    const set = window.setTimeout;
    window.setTimeout = ((f: () => void, ms?: number) => (delays.push(ms ?? 0), set(f, ms))) as typeof setTimeout;
    runner.crash(run, new MsgError('display:runner.gpuWorkerFailed'));
    window.setTimeout = set;
    await new Promise((resolve) => set(resolve, 10));
    ch.serial.port1.close();
    ch.display.port1.close();
    const runsOn = t('machine:snapshot-actions.runsOn');
    return {
      ...said,
      runsOn: said.notes.flat().filter((l) => l === runsOn).length,
      waitsForSave: delays.some((ms) => ms >= SAVE_STOP_MS),
      terminated: worker.terminated,
      saving: power.saving,
    };
  });
  // No "still running", the crash's state and actions stay, no clock set and no device attached again on the ended run;
  // its close waits as long as the save its worker's stop waits for.
  assert.deepEqual(
    { runsOn: r.runsOn, states: r.states, synced: r.synced, pluggedLive: r.plugged.includes(true), waitsForSave: r.waitsForSave },
    { runsOn: 0, states: ['crashed'], synced: 0, pluggedLive: false, waitsForSave: true },
  );
  assert.equal(r.terminated, false);
  assert.equal(r.saving, false);
  await page.close();
});

// review/crash-videodelay-spin finding 1: the start's attach loop (`attachAtStart`) and the built-in keyboard's
// (`syncKeyboard`) going on while a save holds the ports empty. Two attach-at-start devices: the first's attach still
// opening when the save empties the ports, the loop going on to the second; a keyboard message during the save's cache
// drop. The real UsbRun, ports and SnapshotActions over a fake device worker, WebUSB's devices faked.
for (const what of ['kept', 'suspend'] as const) {
  test(`the start's USB attaches during a ${what === 'kept' ? 'kept snapshot' : 'Suspend'}: the ports stay empty for the save, ${what === 'kept' ? 'and every device goes on after' : 'and nothing is said after it'}`, { timeout: 30_000 }, async () => {
    const page = await browser.newPage();
    await page.goto(`${base}/tests/browser/core.html`);
    const r = await page.evaluate(async (what) => {
      const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
      const { UsbRun } = await import('/web/app/areas/usb-attach.ts' as string);
      const { UsbPorts } = await import('/web/app/usb-run-ports.ts' as string);
      const { power, isLive } = await import('/web/app/areas/power.svelte.ts' as string);
      const { usb } = await import('/web/app/areas/usb.svelte.ts' as string);
      const { keys } = await import('/web/app/areas/keys.svelte.ts' as string);
      const { said: words } = await import('/web/i18n.ts' as string);
      const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
      const noop = () => undefined;
      const entry = (id: string, connector: number) => ({ id, api: 'usb', vendorId: 0x2e8a, productId: 0xa, serialNumber: id, connector, atStart: true });
      const entries = [entry('e1', 0), entry('e2', 1)];
      (navigator as unknown as { usb: { getDevices: unknown } }).usb.getDevices = async () =>
        entries.map((e) => ({ vendorId: e.vendorId, productId: e.productId, serialNumber: e.serialNumber, productName: e.id }));
      // The device worker: the first attach on connector 0 stays opening (a slow device); the rest answer at once.
      const mc = new MessageChannel();
      let held = true;
      mc.port2.onmessage = (e: MessageEvent<{ type: string; connector: number; req?: number }>) => {
        const m = e.data;
        if (m.type === 'usb-attach' && m.connector === 0 && held) return void (held = false);
        const state = m.type === 'usb-attach' ? 'attached' : 'detached';
        setTimeout(() => mc.port2.postMessage({ type: 'usb-state', connector: m.connector, state, reason: 'page', req: m.req }), 2);
      };
      const locks = { take: async () => true, drop: noop, dropAfter: noop, holder: async () => undefined, takeFrom: async () => true };
      const ports = new UsbPorts(mc.port1, locks);
      const onPorts = () => ports.attached().map((c: { connector: number }) => c.connector).sort();
      const notes: string[][] = [];
      const messages = { stateText: noop, notify: (m: unknown) => notes.push([words(m).headline, ...words(m).details]), setState: noop };
      const seen: number[][] = [];
      const run = {
        live: () => true,
        usb: ports,
        input: { hold: noop },
        save: (m: { type: string }, o: { done: (d: unknown) => void }) => {
          void (async () => {
            for (let i = 0; i < 20; i++, await tick()) seen.push(onPorts()); // the save's pause
            if (m.type === 'suspend') {
              // `suspended`: the machine stopped (web/app/run/worker-messages.ts `state`, web/app/run/runner.ts `ended`).
              power.saving = power.paused = false;
              power.state = 'suspended';
              ports.close(Promise.resolve());
            } else o.done({ type: 'snapshot-done', pins: [], bytes: 1, pausedMs: 1 });
          })();
        },
      };
      const machine = {
        run,
        name: 'm',
        stored: { record: { id: 'm1', name: 'm' }, disks: new Map() },
        about: async () => ({ shape: {}, shapeHash: 'h', urls: [] }),
        store: { writing: (f: () => Promise<unknown>) => f(), put: async () => undefined },
      };
      const usbRun = new UsbRun({ machine, messages, view: { refresh: noop, pads: { rumble: noop } }, entries: { list: () => entries, locks } });
      usb.follow({ on: () => true, running: () => !!machine.run.usb && isLive(power.state) });
      const actions = new SnapshotActions({
        machine,
        messages,
        // The guest's keyboard driver goes away during the cache drop: the built-in keyboard would be plugged in.
        agent: { syncClock: noop, dropCaches: async () => { keys.live = false; await usbRun.syncKeyboard(run); }, owesRenew: () => false },
        refusal: async () => undefined,
        askBytes: async () => 0,
        emptyPorts: (r: unknown, w: 'snapshot' | 'suspend') => usbRun.emptyPorts(r, w),
        plugBack: (r: unknown, was: unknown) => usbRun.plugBack(r, was),
      });
      power.state = 'running';
      power.switching = power.saving = power.paused = false;
      keys.live = true; // the guest's virtio keyboard is live: no built-in one
      const start = usbRun.attachAtStart(run, async () => undefined);
      for (let i = 0; i < 200 && !ports.connectors[0]; i++) await tick(); // e1 opening
      const ask = (await import('/web/app/ask.svelte.ts' as string)).ask;
      ask.confirm = async () => true; // "the devices will be unplugged": OK
      await (what === 'kept' ? actions.keep('k') : actions.suspend());
      for (let i = 0; i < 100 && power.saving; i++) await tick();
      await start;
      for (let i = 0; i < 20; i++) await tick();
      const after = onPorts();
      if (what === 'kept') ports.close(Promise.resolve());
      mc.port2.close();
      return { during: [...new Set(seen.map((s) => s.join()))], after, notes, saving: power.saving };
    }, what);
    assert.deepEqual(r.during, [''], 'nothing on the ports during the save');
    if (what === 'kept') assert.deepEqual(r.after, [0, 1, 3], 'both devices, and the built-in keyboard, on after it');
    assert.deepEqual(what === 'kept' ? r.notes.length : r.notes, what === 'kept' ? 1 : [], what === 'kept' ? 'only the saved notice' : 'no error after the Suspend');
    assert.equal(r.saving, false);
    await page.close();
  });
}

// review/crash-videodelay-spin finding 2: a machine that stops by itself keeps its lock (Home, any tab: running) and its
// folders until its worker has closed it, as a stop does: a panic's for its tail and the worker's stop, an `off`'s
// until `stopped`. A stop during a panic's tail takes the run over: the tail's end doesn't drop the next start's lock.
test("a machine that stops by itself keeps its lock and folders until its worker closed it; a stop and a start during a panic's tail keep the new lock", { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  // The panic's tail (the runner's PANIC_TAIL_MS, 2 s) is the test's to run out: on Playwright's clock, installed
  // before the load, fast-forwarded past it once the run ended (a frozen clock would also stop the short waits).
  await page.clock.install();
  await page.goto(`${base}/tests/browser/core.html`);
  const TAIL_MS = 2000;
  type Seen = { running: boolean; foldersEnded: number; usb: boolean; stops: number };
  type Case = {
    runner: { lock: { drop: () => void } };
    stopped: () => void;
    state: () => Promise<Seen>;
    tick: (ms: number) => Promise<unknown>;
    ch: { serial: MessageChannel; display: MessageChannel };
  };
  /** One case's step in the page, on its state (`window.__case`). */
  const step = <T>(f: (c: Case) => Promise<T>) => page.evaluate(`(${f})(window.__case)`) as Promise<T>;
  const out: Record<string, unknown> = {};
  for (const how of ['panic', 'off', 'panic-then-start'] as const) {
    const seen: Record<string, unknown> = await page.evaluate(async (how) => {
      const { Runner } = await import('/web/app/run/runner.ts' as string);
      const { Run } = await import('/web/app/run/run.ts' as string);
      const { isRunning } = await import('/web/app/machines.ts' as string);
      const { UsbLocks } = await import('/web/app/usb-live.ts' as string);
      const { UsbPorts } = await import('/web/app/usb-run-ports.ts' as string);
      const { usbLock } = await import('/web/app/usb-ports.ts' as string);
      const { Store } = await import('/web/app/store.ts' as string);
      const { memoryFiles, memoryRecords } = await import('/web/app/store-backends.ts' as string);
      const noop = () => undefined;
      // review/usbworker-locks-x11 finding 1: a WebUSB device attached on the run's ports (a device worker that
      // attaches what it's asked): its lock is held until the worker closed the run, as the machine's.
      const store = new Store(memoryRecords(), memoryFiles(), { channel: false });
      const locks = new UsbLocks(store, () => 'm', noop);
      const usbCh = new MessageChannel();
      usbCh.port2.onmessage = (e: MessageEvent<{ type: string; connector: number; device: unknown; req?: number }>) => {
        const m = e.data;
        if (m.type === 'usb-attach')
          usbCh.port2.postMessage({ type: 'usb-state', connector: m.connector, state: 'attached', device: m.device, speed: 'high', req: m.req });
      };
      const ports = new UsbPorts(usbCh.port1, locks);
      const stick = { api: 'usb', vendorId: 0x2e8a, productId: 0xa, serialNumber: `F1-${how}-${crypto.randomUUID()}` };
      await ports.attach(0, stick);
      const usbHeld = async () => (await navigator.locks.query()).held?.some((l) => l.name === usbLock(stick)) ?? false;
      const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const id = `m-${how}-${crypto.randomUUID()}`;
      // A machine worker that says `stopped` only when told (its stop shutting a panicked VM down). It counts the
      // `stop`s it's told: a panic's comes after the tail, for the rest of its trace to reach the terminal.
      let stops = 0;
      const postMessage = (m: { type: string }) => void (m.type === 'stop' && stops++);
      const worker = Object.assign(new EventTarget(), { postMessage, terminate: noop });
      const stopped = () => worker.dispatchEvent(new MessageEvent('message', { data: { type: 'stopped' } }));
      const machine: Record<string, unknown> = { name: 'm', stored: { record: { id, name: 'm', attachments: [] }, disks: new Map() } };
      const ch = { serial: new MessageChannel(), display: new MessageChannel(), netLinks: [] };
      const input = { hold: noop, detach: noop, mouseLock: noop, held: () => false };
      const run = new Run(machine, { worker, input, ch, usb: ports });
      machine.run = run;
      const ended: number[] = [];
      const runner = new Runner({
        machine,
        messages: { stateText: noop, notify: noop, setState: noop },
        agent: { end: noop },
        alive: { clear: noop },
        audio: { detach: noop },
        folders: { end: () => void ended.push(Date.now()) },
        later: { problems: () => ({ table: {}, retry: {} }) },
      });
      const state = async () => ({ running: await isRunning(id), foldersEnded: ended.length, usb: await usbHeld(), stops });
      (window as unknown as { __case: unknown }).__case = { runner, stopped, state, tick, ch };
      const seen: Record<string, unknown> = { owned: await runner.own() };
      runner.ended(run, how === 'off' ? {} : { problem: 'panic' });
      await tick(50);
      seen.justAfter = await state();
      if (how === 'panic-then-start') {
        // Restart during the tail: the stop waits for the worker's close, then a start owns the machine again.
        const stop = runner.stop();
        stopped();
        await stop;
        seen.restarted = await runner.own();
        seen.restartedUsb = await usbHeld(); // the stop's close let go of the device: not the tail's end
      }
      return seen;
    }, how);
    if (how !== 'off') await page.clock.fastForward(TAIL_MS + 100); // past the panic's tail
    if (how === 'panic-then-start') {
      // Its close is the one already done.
      seen.afterTail = await step(async (c) => (await c.tick(50), c.state()));
      await step(async (c) => c.runner.lock.drop());
    } else {
      // The panic's tail: then the worker is told to stop.
      if (how === 'panic') seen.tail = await step(async (c) => c.state());
      seen.closed = await step(async (c) => (c.stopped(), await c.tick(50), c.state()));
    }
    await step(async (c) => (c.ch.serial.port1.close(), c.ch.display.port1.close()));
    out[how] = seen;
  }
  // `stops`: the worker told to stop at once on an `off`, after the tail on a panic (a stop during it: by the stop).
  const held = { running: true, foldersEnded: 0, usb: true };
  const gone = { running: false, foldersEnded: 1, usb: false, stops: 1 };
  assert.deepEqual(out, {
    panic: { owned: true, justAfter: { ...held, stops: 0 }, tail: { ...held, stops: 1 }, closed: gone },
    off: { owned: true, justAfter: { ...held, stops: 1 }, closed: gone },
    'panic-then-start': {
      owned: true,
      justAfter: { ...held, stops: 0 },
      restarted: true,
      restartedUsb: false,
      afterTail: { running: true, foldersEnded: 1, usb: false, stops: 1 },
    },
  });
  await page.close();
});

// review/usb-lock-flush-spin findings 1, 2 and 9: USB across saves. Two devices on a fake device worker, the real
// UsbRun, ports and SnapshotActions, kept snapshots.
// - 'second save': a second Snapshot pressed while the first's `plugBack` is still attaching them again (the first
//   device slow to open): both devices are on after both saves, and no "couldn't attach again".
// - 'question': a device attached while Snapshot's question is open is named before it is detached (a second question).
// - 'held': a device another tab took during the save isn't attached again: the notice names that tab's machine, in the
//   catalog's words (not the lock's bare error).
for (const what of ['second save', 'question', 'held'] as const) {
  test(`USB across saves, ${what}`, { timeout: 30_000 }, async () => {
    const page = await browser.newPage();
    await page.goto(`${base}/tests/browser/core.html`);
    const r = await page.evaluate(async (what) => {
      const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
      const { UsbRun } = await import('/web/app/areas/usb-attach.ts' as string);
      const { UsbPorts } = await import('/web/app/usb-run-ports.ts' as string);
      const { usbLock } = await import('/web/app/usb-ports.ts' as string);
      const { power, isLive } = await import('/web/app/areas/power.svelte.ts' as string);
      const { usb } = await import('/web/app/areas/usb.svelte.ts' as string);
      const { keys } = await import('/web/app/areas/keys.svelte.ts' as string);
      const { ask } = await import('/web/app/ask.svelte.ts' as string);
      const { said: words, text, msg } = await import('/web/i18n.ts' as string);
      const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
      const noop = () => undefined;
      const entry = (id: string, connector: number) => ({ id, api: 'usb', vendorId: 0x2e8a, productId: 0xa, productName: `Stick ${id}`, serialNumber: id, connector, atStart: false });
      const entries = [entry('e1', 0), entry('e2', 1)];
      // The device worker: an attach on a connector answers after `slow[connector]` ms.
      const slow = [2, 2];
      const mc = new MessageChannel();
      mc.port2.onmessage = (e: MessageEvent<{ type: string; connector: number; req?: number }>) => {
        const m = e.data;
        const state = m.type === 'usb-attach' ? 'attached' : 'detached';
        const ms = m.type === 'usb-attach' ? slow[m.connector] : 2;
        setTimeout(() => mc.port2.postMessage({ type: 'usb-state', connector: m.connector, state, reason: 'page', req: m.req }), ms);
      };
      const elsewhere = new Set<string>(); // the locks another tab's machine took
      const locks = { take: async (l: string) => !elsewhere.has(l), drop: noop, dropAfter: noop, holder: async (l: string) => (elsewhere.has(l) ? 'Machine B' : undefined), takeFrom: async () => false };
      const ports = new UsbPorts(mc.port1, locks);
      const onPorts = () => ports.attached().filter((c: { state: string }) => c.state === 'attached').map((c: { connector: number }) => c.connector).sort();
      const notes: string[][] = [];
      const messages = { stateText: noop, notify: (m: unknown) => notes.push([words(m).headline, ...words(m).details]), setState: noop };
      const run = {
        live: () => true,
        usb: ports,
        input: { hold: noop },
        save: (_m: unknown, o: { done: (d: unknown) => void }) => {
          void (async () => {
            await tick(20);
            o.done({ type: 'snapshot-done', pins: [], bytes: 1, pausedMs: 1 });
          })();
        },
      };
      const machine = {
        run,
        name: 'm',
        stored: { record: { id: 'm1', name: 'm' }, disks: new Map() },
        about: async () => ({ shape: {}, shapeHash: 'h', urls: [] }),
        store: { writing: (f: () => Promise<unknown>) => f(), put: async () => undefined },
      };
      const usbRun = new UsbRun({ machine, messages, view: { refresh: noop, pads: { rumble: noop } }, entries: { list: () => entries, locks } });
      usb.follow({ on: () => true, running: () => !!machine.run.usb && isLive(power.state) });
      const actions = new SnapshotActions({
        machine,
        messages,
        agent: { syncClock: noop, dropCaches: async () => undefined, owesRenew: () => false },
        refusal: async () => undefined,
        askBytes: async () => 0,
        emptyPorts: (r: unknown, w: 'snapshot' | 'suspend') => usbRun.emptyPorts(r, w),
        plugBack: (r: unknown, was: unknown) => usbRun.plugBack(r, was),
      });
      power.state = 'running';
      power.switching = power.saving = power.paused = false;
      keys.live = true; // no built-in keyboard
      const asked: string[] = [];
      ask.confirm = async (q: unknown) => {
        asked.push(text(q));
        return true;
      };
      const names = entries.map((e) => e.productName);
      if (what === 'question') {
        await usbRun.attach(entries[0]);
        // The question is open while the second device is attached (a plugged-in entry, the start's loop).
        ask.confirm = async (q: unknown) => {
          asked.push(text(q));
          if (asked.length === 1) await usbRun.attach(entries[1]);
          return true;
        };
        await actions.keep('a');
      } else {
        await usbRun.attach(entries[0]);
        await usbRun.attach(entries[1]);
        if (what === 'held') {
          // Another tab attaches the first device while the save holds it detached.
          const keep = actions.keep('a');
          for (let i = 0; i < 200 && !power.saving; i++) await tick(1);
          elsewhere.add(usbLock(entries[0]));
          await keep;
        } else {
          slow[0] = 300; // the first device is slow to open again
          await actions.keep('a');
          for (let i = 0; i < 200 && power.saving; i++) await tick(1);
          await actions.keep('b'); // the second Snapshot, while the first device is still being attached again
        }
      }
      for (let i = 0; i < 200 && ports.attached().some((c: { state: string }) => c.state !== 'attached'); i++) await tick();
      await tick(400);
      const after = onPorts();
      ports.close(Promise.resolve());
      mc.port2.close();
      const left = text(msg('usb:usb-attach.held.left', { name: names[0], who: 'Machine B' }));
      return { after, notes, asked: asked.map((q) => names.filter((n) => q.includes(n))), left, saving: power.saving };
    }, what);
    const saved = (n: string[]) => n.length === 1 && !n[0].includes('Stick');
    if (what === 'second save') {
      assert.deepEqual(r.after, [0, 1], 'both devices on after both saves');
      assert.deepEqual(r.notes.filter((n) => !saved(n)), [], 'nothing but the saved notices');
    } else if (what === 'question') {
      assert.deepEqual(r.asked, [['Stick e1'], ['Stick e1', 'Stick e2']], 'the device attached during the question is named before it goes');
      assert.deepEqual(r.after, [0, 1]);
    } else {
      assert.deepEqual(r.after, [1], 'the device the other tab took stays there');
      assert.deepEqual(r.notes.filter((n) => !saved(n)), [[r.left]], "the notice names the other tab's machine");
    }
    assert.equal(r.saving, false);
    await page.close();
  });
}

// review/usb-saves-spin-waits finding 1: a save empties the ports (or another device takes the connector) while "take it
// from the other tab?" is open. The lock taken from the other tab is let go when the attach is refused, not kept with
// the device attached nowhere. The real UsbRun and ports; the locks faked, another tab holding the device's.
for (const what of ['emptied', 'taken'] as const) {
  test(`a device taken from another tab while the ports are ${what === 'emptied' ? 'emptied for a save' : 'given its connector'}: its lock is let go`, { timeout: 30_000 }, async () => {
    const page = await browser.newPage();
    await page.goto(`${base}/tests/browser/core.html`);
    const r = await page.evaluate(async (what) => {
      const { UsbRun } = await import('/web/app/areas/usb-attach.ts' as string);
      const { UsbPorts } = await import('/web/app/usb-run-ports.ts' as string);
      const { usbLock } = await import('/web/app/usb-ports.ts' as string);
      const { power, isLive } = await import('/web/app/areas/power.svelte.ts' as string);
      const { usb } = await import('/web/app/areas/usb.svelte.ts' as string);
      const { ask } = await import('/web/app/ask.svelte.ts' as string);
      const noop = () => undefined;
      const entry = (id: string, connector: number) => ({ id, api: 'usb', vendorId: 0x2e8a, productId: 0xa, productName: `Stick ${id}`, serialNumber: id, connector, atStart: false });
      const entries = [entry('e1', 0), entry('e2', 0)];
      const mc = new MessageChannel();
      mc.port2.onmessage = (e: MessageEvent<{ type: string; connector: number; req?: number }>) => {
        const m = e.data;
        const state = m.type === 'usb-attach' ? 'attached' : 'detached';
        setTimeout(() => mc.port2.postMessage({ type: 'usb-state', connector: m.connector, state, reason: 'page', req: m.req }), 2);
      };
      const elsewhere = new Set([usbLock(entries[0])]); // another tab's machine has e1
      const mine = new Set<string>();
      const locks = {
        take: async (l: string) => !elsewhere.has(l) && !!mine.add(l),
        drop: (l: string) => void mine.delete(l),
        dropAfter: (l: string, _by: unknown, closed: Promise<unknown>) => void closed.then(() => mine.delete(l)),
        holder: async (l: string) => (elsewhere.has(l) ? 'Machine B' : undefined),
        takeFrom: async (l: string) => (elsewhere.delete(l), mine.add(l), true), // B lets it go
      };
      const ports = new UsbPorts(mc.port1, locks);
      const run = { live: () => true, usb: ports };
      const machine = { run };
      const usbRun = new UsbRun({ machine, messages: { notify: noop }, view: { refresh: noop, pads: { rumble: noop } }, entries: { list: () => entries, locks } });
      power.state = 'running';
      usb.follow({ on: () => true, running: () => !!machine.run.usb && isLive(power.state) });
      // While the question is open, a save empties the ports, or e2 goes on e1's connector.
      ask.confirm = async () => {
        if (what === 'emptied') await ports.detachAll();
        else await usbRun.attach(entries[1]);
        return true;
      };
      const err = await usbRun.attach(entries[0]).then(() => 'none', (e: Error) => e.name);
      const out = { err, held: [...mine].filter((l) => l === usbLock(entries[0])).length, on: ports.attached().map((c: { name: string }) => c.name) };
      ports.close(Promise.resolve());
      mc.port2.close();
      return out;
    }, what);
    assert.deepEqual(r.err, what === 'emptied' ? 'UsbEmptiedError' : 'UsbError', 'the attach is refused');
    assert.deepEqual(r.on, what === 'emptied' ? [] : ['Stick e2']);
    assert.equal(r.held, 0, 'the lock taken from the other tab is let go: the device is attached nowhere');
    await page.close();
  });
}

// review/usb-saves-spin-waits finding 2: while a save's `plugBack` attaches the devices again one at a time (the first
// slow to open), Gadget Zero switched on, or the user's Attach of a device still waiting, doesn't take a waiting
// device's connector or say it "couldn't be attached again". The real UsbRun, UsbActions, ports and SnapshotActions over
// a fake device worker.
for (const what of ['zero', 'attach'] as const) {
  test(`USB across saves, ${what === 'zero' ? 'Gadget Zero switched on' : 'the Attach of a waiting device'} while the devices come back`, { timeout: 30_000 }, async () => {
    const page = await browser.newPage();
    await page.goto(`${base}/tests/browser/core.html`);
    const r = await page.evaluate(async (what) => {
      const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
      const { UsbRun } = await import('/web/app/areas/usb-attach.ts' as string);
      const { UsbActions } = await import('/web/app/areas/usb-actions.ts' as string);
      const { UsbPorts } = await import('/web/app/usb-run-ports.ts' as string);
      const { deviceName } = await import('/web/app/usb-ports.ts' as string);
      const { power, isLive } = await import('/web/app/areas/power.svelte.ts' as string);
      const { usb } = await import('/web/app/areas/usb.svelte.ts' as string);
      const { keys } = await import('/web/app/areas/keys.svelte.ts' as string);
      const { ask } = await import('/web/app/ask.svelte.ts' as string);
      const { said: words } = await import('/web/i18n.ts' as string);
      const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
      const noop = () => undefined;
      const entry = (id: string, connector: number) => ({ id, api: 'usb', vendorId: 0x2e8a, productId: 0xa, productName: `Stick ${id}`, serialNumber: id, connector, atStart: false });
      const entries = [entry('e1', 0), entry('e2', 1)];
      const slow = [2, 2];
      const mc = new MessageChannel();
      mc.port2.onmessage = (e: MessageEvent<{ type: string; connector: number; req?: number }>) => {
        const m = e.data;
        const state = m.type === 'usb-attach' ? 'attached' : 'detached';
        const ms = m.type === 'usb-attach' ? slow[m.connector] : 2;
        setTimeout(() => mc.port2.postMessage({ type: 'usb-state', connector: m.connector, state, reason: 'page', req: m.req }), ms);
      };
      const locks = { take: async () => true, drop: noop, dropAfter: noop, holder: async () => undefined, takeFrom: async () => true };
      const ports = new UsbPorts(mc.port1, locks);
      const notes: string[][] = [];
      const messages = { stateText: noop, notify: (m: unknown) => notes.push([words(m).headline, ...words(m).details]), setState: noop };
      const run = {
        live: () => true,
        usb: ports,
        input: { hold: noop },
        save: (_m: unknown, o: { done: (d: unknown) => void }) => void tick(20).then(() => o.done({ type: 'snapshot-done', pins: [], bytes: 1, pausedMs: 1 })),
      };
      const machine = {
        run,
        name: 'm',
        stored: { record: { id: 'm1', name: 'm' }, disks: new Map() },
        about: async () => ({ shape: {}, shapeHash: 'h', urls: [] }),
        store: { writing: (f: () => Promise<unknown>) => f(), put: async () => undefined },
      };
      const view = { refresh: noop, pads: { rumble: noop } };
      const usbEntries = { list: () => entries, locks };
      const usbRun = new UsbRun({ machine, messages, view, entries: usbEntries });
      const actions = new UsbActions({ machine, messages, entries: usbEntries, run: usbRun, view }).page();
      usb.follow({ on: () => true, running: () => !!machine.run.usb && isLive(power.state) });
      const snapshots = new SnapshotActions({
        machine,
        messages,
        agent: { syncClock: noop, dropCaches: async () => undefined, owesRenew: () => false },
        refusal: async () => undefined,
        askBytes: async () => 0,
        emptyPorts: (r: unknown, w: 'snapshot' | 'suspend') => usbRun.emptyPorts(r, w),
        plugBack: (r: unknown, was: unknown) => usbRun.plugBack(r, was),
      });
      power.state = 'running';
      power.switching = power.saving = power.paused = false;
      keys.live = true; // no built-in keyboard
      ask.confirm = async () => true;
      await usbRun.attach(entries[0]);
      await usbRun.attach(entries[1]);
      slow[0] = 500; // the first device is slow to open again
      await snapshots.keep('a');
      for (let i = 0; i < 200 && ports.connectors[0]?.state !== 'attaching'; i++) await tick(1);
      const during = ports.connectors[0]?.state;
      if (what === 'zero') await actions.usbZero();
      else await actions.usbAttach('e2');
      for (let i = 0; i < 200 && ports.attached().some((c: { state: string }) => c.state !== 'attached'); i++) await tick();
      await tick(100);
      const on = ports.attached().map((c: { connector: number; name: string }) => `${c.connector}:${c.name}`);
      ports.close(Promise.resolve());
      mc.port2.close();
      const zero = deviceName({ api: 'virtual', kind: 'gadget-zero' });
      return { during, on, zero, notes: notes.filter((n) => n.length > 1 || n[0].includes('Stick')) };
    }, what);
    assert.equal(r.during, 'attaching', 'the first device was still coming back');
    assert.deepEqual(r.on, what === 'zero' ? ['0:Stick e1', '1:Stick e2', `2:${r.zero}`] : ['0:Stick e1', '1:Stick e2'], 'each device back on its connector');
    assert.deepEqual(r.notes, [], 'no error said');
    await page.close();
  });
}

test('a Suspend asked while a save prepares or runs says why it can\'t and reports it didn\'t start (review/usb-saves-spin-waits finding 3)', { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/tests/browser/core.html`);
  const r = await page.evaluate(async () => {
    const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
    const { power } = await import('/web/app/areas/power.svelte.ts' as string);
    const { said: words, t } = await import('/web/i18n.ts' as string);
    const noop = () => undefined;
    const notes: string[][] = [];
    const saves: string[] = [];
    const releases: ((v: string[]) => void)[] = []; // each save's ports, once emptied
    let finish: (() => void) | undefined;
    const run = {
      live: () => true,
      input: { hold: noop },
      save: (m: { type: string }, o: { done: (d: unknown) => void }) => {
        saves.push(m.type);
        finish = () => o.done({ type: 'snapshot-done', pins: [], bytes: 1, pausedMs: 1 });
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
        notify: (m: unknown, kind: string) => notes.push([kind, words(m).headline, ...words(m).details]),
        setState: noop,
      },
      agent: { syncClock: noop, dropCaches: async () => undefined, owesRenew: () => false },
      refusal: async () => undefined,
      askBytes: async () => 0,
      // The ports held being emptied (a device slow to let go): the save prepares.
      emptyPorts: () => new Promise<string[]>((r) => void releases.push(r)),
      plugBack: async () => undefined,
    });
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const ask = async () => {
      notes.length = 0;
      return { started: await actions.suspend(), notes: [...notes] };
    };
    power.state = 'running';
    power.switching = power.saving = power.paused = false;
    // A snapshot: while it prepares, and while it saves.
    const kept = actions.keep('k');
    for (let i = 0; i < 100 && !releases[0]; i++) await tick();
    const preparing = await ask();
    releases[0]?.([]);
    for (let i = 0; i < 100 && !finish; i++) await tick();
    const saving = { ...(await ask()), during: power.saving };
    finish?.();
    await kept;
    // A Suspend asked twice (a double press) while the first prepares.
    const first = actions.suspend();
    for (let i = 0; i < 100 && !releases[1]; i++) await tick();
    const twice = await ask();
    releases[1]?.([]);
    const firstStarted = await first;
    const want = (cause: string) => [
      ['error', t('machine:worker-snapshot.suspend.busy'), t('machine:snapshot-actions.runsOn'), t(cause)],
    ];
    return {
      preparing,
      saving,
      twice,
      firstStarted,
      saves,
      busy: want('machine:worker-snapshot.suspend.busy.cause'),
      suspending: want('machine:worker-snapshot.suspend.suspending.cause'),
    };
  });
  assert.deepEqual(r.preparing, { started: false, notes: r.busy }, 'while the snapshot prepares');
  assert.deepEqual(r.saving, { started: false, notes: r.busy, during: true }, 'while the snapshot saves');
  assert.deepEqual(r.twice, { started: false, notes: r.suspending }, 'while another Suspend prepares');
  assert.equal(r.firstStarted, true, 'the first Suspend started its save');
  assert.deepEqual(r.saves, ['snapshot', 'suspend'], 'one save each');
  await page.close();
});

// review/usb-locks-suspend-clock finding 2: "Detach it there" answered after this machine can no longer take the device
// (a save emptied its ports, or it stopped, while the question was open): the other tab keeps it, asked for nothing.
// The real UsbRun, ports and device locks, two tabs as two Stores on one channel.
for (const what of ['emptied', 'stopped'] as const) {
  test(`"Detach it there" answered once the ports are ${what}: the other tab keeps the device`, { timeout: 30_000 }, async () => {
    const page = await browser.newPage();
    await page.goto(`${base}/tests/browser/core.html`);
    const r = await page.evaluate(async (what) => {
      const { UsbRun } = await import('/web/app/areas/usb-attach.ts' as string);
      const { UsbLocks } = await import('/web/app/usb-live.ts' as string);
      const { UsbPorts } = await import('/web/app/usb-run-ports.ts' as string);
      const { usbLock } = await import('/web/app/usb-ports.ts' as string);
      const { Store } = await import('/web/app/store.ts' as string);
      const { memoryFiles, memoryRecords } = await import('/web/app/store-backends.ts' as string);
      const { power, isLive } = await import('/web/app/areas/power.svelte.ts' as string);
      const { usb } = await import('/web/app/areas/usb.svelte.ts' as string);
      const { ask } = await import('/web/app/ask.svelte.ts' as string);
      const noop = () => undefined;
      const e1 = { id: 'e1', api: 'usb', vendorId: 0x2e8a, productId: 0xa, productName: 'Stick e1', serialNumber: `D-${what}`, connector: 0, atStart: false };
      const channel = `waarm64-detach-there-${what}-${crypto.randomUUID()}`;
      const [a, b] = [new Store(memoryRecords(), memoryFiles(), { channel }), new Store(memoryRecords(), memoryFiles(), { channel })];
      const released: string[] = [];
      const locksB = new UsbLocks(b, () => 'Machine B', (l: string) => {
        released.push(l); // B's machine detaches it and lets go
        locksB.drop(l);
      });
      const locksA = new UsbLocks(a, () => 'Machine A', noop);
      await locksB.take(usbLock(e1));
      const mc = new MessageChannel();
      mc.port2.onmessage = (ev: MessageEvent<{ type: string; connector: number; req?: number }>) => {
        const m = ev.data;
        const state = m.type === 'usb-attach' ? 'attached' : 'detached';
        setTimeout(() => mc.port2.postMessage({ type: 'usb-state', connector: m.connector, state, reason: 'page', req: m.req }), 2);
      };
      const ports = new UsbPorts(mc.port1, locksA);
      const machine = { run: { live: () => true, usb: ports } };
      const usbRun = new UsbRun({ machine, messages: { notify: noop }, view: { refresh: noop, pads: { rumble: noop } }, entries: { list: () => [e1], locks: locksA } });
      power.state = 'running';
      usb.follow({ on: () => true, running: () => !!machine.run.usb && isLive(power.state) });
      ask.confirm = async () => {
        if (what === 'emptied') await ports.detachAll();
        else ports.close(Promise.resolve()); // the machine stopped while the question was open
        return true;
      };
      const err = await usbRun.attach(e1).then(() => 'none', (x: Error) => x.name);
      await new Promise((r) => setTimeout(r, 300)); // a release asked would have reached B by now
      const out = { err, released: released.length, bHolds: locksB.mine(usbLock(e1)), on: ports.attached().length };
      if (what === 'emptied') ports.close(Promise.resolve());
      locksA.close();
      locksB.close();
      a.close();
      b.close();
      mc.port2.close();
      return out;
    }, what);
    assert.deepEqual(r, { err: what === 'emptied' ? 'UsbEmptiedError' : 'UsbError', released: 0, bHolds: true, on: 0 });
    await page.close();
  });
}

// review/usb-saves-spin-waits finding 5: Snapshot to a file asks its USB question before the save picker: a No leaves no
// file picked (Chromium creates or empties the picked file as the picker closes). The real UsbRun, ports and
// SnapshotActions, the picker stubbed.
test('Snapshot to a file asks about its USB devices before the save picker: a No picks no file', { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/tests/browser/core.html`);
  const r = await page.evaluate(async () => {
    const picked: string[] = [];
    (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = async (o: { suggestedName: string }) => {
      picked.push(o.suggestedName);
      throw new DOMException('cancelled', 'AbortError');
    };
    const { SnapshotActions } = await import('/web/app/areas/snapshot-actions.ts' as string);
    const { UsbRun } = await import('/web/app/areas/usb-attach.ts' as string);
    const { UsbPorts } = await import('/web/app/usb-run-ports.ts' as string);
    const { power, isLive } = await import('/web/app/areas/power.svelte.ts' as string);
    const { usb } = await import('/web/app/areas/usb.svelte.ts' as string);
    const { keys } = await import('/web/app/areas/keys.svelte.ts' as string);
    const { ask } = await import('/web/app/ask.svelte.ts' as string);
    const noop = () => undefined;
    const e1 = { id: 'e1', api: 'usb', vendorId: 0x2e8a, productId: 0xa, productName: 'Stick e1', serialNumber: 'P1', connector: 0, atStart: false };
    const mc = new MessageChannel();
    mc.port2.onmessage = (ev: MessageEvent<{ type: string; connector: number; req?: number }>) => {
      const m = ev.data;
      const state = m.type === 'usb-attach' ? 'attached' : 'detached';
      setTimeout(() => mc.port2.postMessage({ type: 'usb-state', connector: m.connector, state, reason: 'page', req: m.req }), 2);
    };
    const locks = { take: async () => true, drop: noop, dropAfter: noop, holder: async () => undefined, takeFrom: async () => true };
    const ports = new UsbPorts(mc.port1, locks);
    const run = { live: () => true, usb: ports, input: { hold: noop }, save: noop };
    const machine = { run, name: 'm' };
    const messages = { stateText: noop, notify: noop, setState: noop };
    const usbRun = new UsbRun({ machine, messages, view: { refresh: noop, pads: { rumble: noop } }, entries: { list: () => [e1], locks } });
    usb.follow({ on: () => true, running: () => !!machine.run.usb && isLive(power.state) });
    const actions = new SnapshotActions({
      machine,
      messages,
      agent: { syncClock: noop, dropCaches: async () => undefined, owesRenew: () => false },
      refusal: async () => undefined,
      askBytes: async () => 0,
      emptyPorts: (r: unknown, w: 'snapshot' | 'suspend', before?: () => Promise<boolean>) => usbRun.emptyPorts(r, w, before),
      plugBack: (r: unknown, was: unknown) => usbRun.plugBack(r, was),
    });
    power.state = 'running';
    power.switching = power.saving = power.paused = false;
    keys.live = true; // no built-in keyboard
    await usbRun.attach(e1);
    const asked: number[] = [];
    ask.confirm = async () => {
      asked.push(picked.length); // how many pickers had opened when the question came
      return false; // No: the devices stay, nothing is saved
    };
    await actions.save({ toFile: true });
    const no = { asked: [...asked], picked: picked.length, on: ports.attached().map((c: { name: string }) => c.name) };
    // Yes, then the picker cancelled: nothing was unplugged.
    asked.length = 0;
    ask.confirm = async () => {
      asked.push(picked.length);
      return true;
    };
    await actions.save({ toFile: true });
    const yes = { asked, picked: picked.length, on: ports.attached().map((c: { name: string }) => c.name) };
    const out = { no, yes };
    ports.close(Promise.resolve());
    mc.port2.close();
    return out;
  });
  assert.deepEqual(r.no, { asked: [0], picked: 0, on: ['Stick e1'] }, 'asked before any picker, and no picker after a No');
  assert.deepEqual(r.yes, { asked: [0], picked: 1, on: ['Stick e1'] }, 'after a Yes, the picker; cancelled, nothing unplugged');
  await page.close();
});

// review/usb-saves-spin-waits finding 10: a lock this page lets go of and takes again at once (a save's device coming
// back right after the ports were emptied) is had: the page's own release, still on its way, doesn't refuse it.
test('a device lock let go of and taken again at once is had', { timeout: 30_000 }, async () => {
  const page = await browser.newPage();
  await page.goto(`${base}/tests/browser/core.html`);
  const r = await page.evaluate(async () => {
    const { UsbLocks } = await import('/web/app/usb-live.ts' as string);
    const { Store } = await import('/web/app/store.ts' as string);
    const { memoryFiles, memoryRecords } = await import('/web/app/store-backends.ts' as string);
    const store = new Store(memoryRecords(), memoryFiles(), { channel: false });
    const locks = new UsbLocks(store, () => 'Machine A', () => undefined);
    const lock = `waarm64-usb:test-${crypto.randomUUID()}`;
    let refused = 0;
    for (let i = 0; i < 1000; i++) {
      if (!(await locks.take(lock))) refused++;
      locks.drop(lock);
    }
    locks.close();
    store.close();
    return { refused };
  });
  assert.deepEqual(r, { refused: 0 });
  await page.close();
});
