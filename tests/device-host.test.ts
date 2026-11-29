// The device worker's owner (web/device-host.ts `deviceHost`): what a failed start leaves, requests paired with their answers by
// id, and a backend's error after the start reaching what waits on the backends. The device worker is faked here
// (`WarmWorkers.take` hands it out; `WorkerGlobalScope` and `self` make this thread a worker).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { deviceHost } from '../web/device-host.ts';
import type { WarmWorkers } from '../web/warm-workers.ts';
import { CLOSE_MS, Devices, type DevicesInit } from '../web/devices.ts';
import type { FromDeviceWorker, ToDeviceWorker } from '../web/device-worker.ts';
import { openOverlay } from '../web/overlay.ts';
import { msgOf, toWire, type WireError } from '../web/msg.ts';
import { Ending } from '../web/worker-end.ts';

class FakeDeviceWorker {
  sent: ToDeviceWorker[] = [];
  terminated = false;
  onmessage: ((e: { data: FromDeviceWorker }) => void) | null = null;
  onerror: ((e: { message: string; preventDefault: () => void }) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  postMessage(m: ToDeviceWorker) {
    this.sent.push(m);
  }
  terminate() {
    this.terminated = true;
  }
  /** Delivers `m` as the device worker's message, on a task of its own as a real worker's. */
  answer(m: FromDeviceWorker) {
    return new Promise<void>((r) =>
      setTimeout(() => {
        this.onmessage!({ data: m });
        r();
      }),
    );
  }
  last<T extends ToDeviceWorker['type']>(type: T) {
    return this.sent.findLast((m) => m.type === type) as Extract<ToDeviceWorker, { type: T }>;
  }
  all<T extends ToDeviceWorker['type']>(type: T) {
    return this.sent.filter((m) => m.type === type) as Extract<ToDeviceWorker, { type: T }>[];
  }
}

const BELL = 64;

/** A host over a fake device worker in a fake worker scope; `ready` posts `ready` (or the start's error). */
async function host(
  start: FromDeviceWorker = { type: 'ready' },
  fake = new FakeDeviceWorker(),
  ending?: boolean | Ending,
  notice?: (m: unknown) => void,
) {
  const g = globalThis as Record<string, unknown>;
  const scope = class {};
  g.WorkerGlobalScope = scope;
  g.self = new scope();
  const warm: WarmWorkers = { take: () => fake as unknown as Worker, end: () => {} };
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const init: DevicesInit = { memory, shared: [0], ram: 4096, ramSize: 0, signal: 0, specs: [{ type: 'rng' }], deterministic: false };
  try {
    const h = deviceHost(init, BELL, false, notice, warm, ending);
    await fake.answer(start);
    return { h: await h, fake, bell: new Int32Array(memory.buffer, BELL, 2) };
  } finally {
    delete g.WorkerGlobalScope;
    delete g.self;
  }
}

test("a device worker that fails to start is ended, the start failing with its error", async () => {
  const fake = new FakeDeviceWorker();
  await assert.rejects(host({ type: 'error', message: 'Error: no image', error: toWire(new Error('no image')) }, fake), /no image/);
  assert.ok(fake.terminated, 'ended: its overlays\' locks and the guest memory go with it');
});

/** `f` in a fake browser worker's scope (`endWithOwner` leaves a worker to its thread's end only there). */
async function inScope<T>(f: () => Promise<T>) {
  const g = globalThis as Record<string, unknown>;
  g.WorkerGlobalScope = class {};
  try {
    return await f();
  } finally {
    delete g.WorkerGlobalScope;
  }
}

test("a device worker that fails to start ends as its start's `ending` says: held, then left to the thread's end or terminated", async () => {
  // A failed start is often the machine worker's end: a terminate just before the page's strands both threads in
  // Chromium (#330, review/worker-end-checker finding 1). Held until the start's outcome is known (a failed resume boots again).
  const error: FromDeviceWorker = { type: 'error', message: 'Error: no image', error: toWire(new Error('no image')) };
  const [ends, goesOn] = [new FakeDeviceWorker(), new FakeDeviceWorker()];
  const [e1, e2] = [new Ending(), new Ending()];
  await assert.rejects(host(error, ends, e1), /no image/);
  await assert.rejects(host(error, goesOn, e2), /no image/);
  assert.ok(!ends.terminated && !goesOn.terminated, 'held until the start says');
  await inScope(async () => e1.settle(true));
  assert.ok(!ends.terminated, "the thread ends next: left to that end");
  e2.settle(false);
  assert.ok(goesOn.terminated, 'the thread goes on: terminated');
  const fake = new FakeDeviceWorker();
  await inScope(() => assert.rejects(host(error, fake, true), /no image/));
  assert.ok(!fake.terminated, 'ending: left to the thread\'s end');
});

test("a device worker closed with its start's `Ending` (a restore's backends that refused their chains) waits for it", async () => {
  // web/vm.ts: a restore whose quiesce fails closes the device worker and fails the start (finding 1's second path).
  const { h, fake } = await host();
  const e = new Ending();
  const closed = h.close({ ending: e });
  await fake.answer({ type: 'closed' });
  await closed;
  assert.ok(!fake.terminated, 'its files released, the worker held');
  e.settle(false);
  assert.ok(fake.terminated, 'the start went on: terminated');
});

test('overlapping saves and flushes each get their own answer (by id), in any order', async () => {
  const { h, fake } = await host();
  const s1 = h.save();
  const s2 = h.save();
  const [a, b] = fake.all('save');
  assert.notEqual(a.id, b.id);
  await fake.answer({ type: 'saved', id: b.id, state: ['second'] });
  await fake.answer({ type: 'saved', id: a.id, state: ['first'] });
  assert.deepEqual(await s1, ['first']);
  assert.deepEqual(await s2, ['second']);
  const f1 = h.flush();
  const f2 = h.flush();
  for (const f of fake.all('flush')) await fake.answer({ type: 'flushed', id: f.id });
  const settled = await Promise.race([Promise.all([f1, f2]).then(() => 'both'), new Promise((r) => setTimeout(r, 500, 'stranded'))]);
  assert.equal(settled, 'both');
  // A close answers what's still waiting: a drain or a refusal as nothing, a save as an error.
  const r = h.refusal();
  const s = assert.rejects(h.save(), /closed/);
  const closed = h.close();
  await fake.answer({ type: 'closed' });
  assert.equal(await r, undefined);
  await s;
  await closed;
  // It never ends itself (web/device-worker.ts): a close that isn't the thread's end terminates it once it said closed.
  assert.ok(fake.terminated, 'terminated once it said closed');
});

test("a device worker closed at its owner's end is left to that end, in a browser worker", async () => {
  const { h, fake } = await host();
  const g = globalThis as Record<string, unknown>;
  g.WorkerGlobalScope = class {};
  try {
    const closed = h.close({ ending: true });
    await fake.answer({ type: 'closed' });
    await closed;
  } finally {
    delete g.WorkerGlobalScope;
  }
  assert.ok(!fake.terminated, 'left to the machine worker\'s end (web/worker-end.ts `endWithOwner`)');
});

test('a device worker that never answers its close is terminated when the wait runs out', async (t) => {
  const { h, fake } = await host();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closed = h.close();
  t.mock.timers.tick(CLOSE_MS + 500);
  await closed;
  assert.ok(fake.terminated, 'terminated without its answer');
});

test("a backend's error after the start reaches a quiesce, the save waiting and every later request", async () => {
  const { h, fake, bell } = await host();
  const saving = assert.rejects(h.save(), /virtio-rng: boom/);
  // `Devices.serve` threw: the doorbell says -1 at once, the worker's message with the error comes after.
  Atomics.add(bell, 0, 1);
  setTimeout(() => {
    Atomics.store(bell, 1, -1);
    Atomics.notify(bell, 1);
    setTimeout(() => void fake.answer({ type: 'error', message: 'Error: virtio-rng: boom', error: toWire(new Error('virtio-rng: boom')) }), 20);
  }, 10);
  await assert.rejects(h.quiesce(), /virtio-rng: boom/);
  await saving;
  await assert.rejects(h.flush(), /virtio-rng: boom/);
  assert.match(String(await h.failure(new Error('device backends failed (see their error)'))), /virtio-rng: boom/);
  assert.equal(await h.failure('other'), (await h.failure('other')), 'the same error');
  assert.match(String(h.broken()), /virtio-rng: boom/, "what the VM's run loop throws (web/vm.ts): the machine fails with it");
});

/** `p`'s outcome, or 'hangs' if it doesn't settle within `ms`. */
const within = <T>(p: Promise<T>, ms = 500) =>
  Promise.race([
    p.then(
      (v) => ({ v }),
      (e: unknown) => ({ e }),
    ),
    new Promise<'hangs'>((r) => setTimeout(r, ms, 'hangs')),
  ]);

test("an uncaught error in the device worker after its start (a backend's own timer) is told, and the machine goes on (#273)", async () => {
  const notices: unknown[] = [];
  const { h, fake } = await host({ type: 'ready' }, new FakeDeviceWorker(), undefined, (m) => notices.push(m));
  const saving = h.save();
  fake.onerror!({ message: 'Uncaught Error: completion ring full', preventDefault: () => {} });
  await fake.answer({ type: 'saved', id: fake.last('save').id, state: ['s'] });
  assert.deepEqual(await within(saving), { v: ['s'] }, 'a request in flight is answered as before');
  assert.equal(h.broken(), undefined, 'not a failure of the machine: the backends serve on');
  assert.equal(notices.length, 1);
  const told = notices[0] as WireError;
  assert.equal(told.msg?.key, 'machine:device-host.fault');
  assert.match(told.cause?.cause?.text ?? '', /completion ring full/, 'the error as the detail, under what it means');
  // What the device worker caught itself (an unhandled rejection, which no `error` event reports): the same.
  await fake.answer({ type: 'fault', error: toWire(new Error('pump: boom')) });
  assert.equal(notices.length, 2);
  assert.equal((notices[1] as WireError).msg?.key, 'machine:device-host.fault');
  assert.match((notices[1] as WireError).cause?.cause?.text ?? '', /pump: boom/);
  assert.equal(h.broken(), undefined);
});

test("an answer that can't be read (messageerror) fails the requests in flight, not the machine", async () => {
  const { h, fake } = await host();
  const saving = h.save();
  const flushing = h.flush();
  fake.onmessageerror!({});
  for (const p of [saving, flushing] as Promise<unknown>[]) {
    const r = await within(p);
    assert.ok(r !== 'hangs' && 'e' in r, `rejected, not ${JSON.stringify(r)}`);
    assert.equal(msgOf(r.e)?.key, 'machine:device-host.unread');
  }
  assert.equal(h.broken(), undefined);
  const later = h.flush();
  await fake.answer({ type: 'flushed', id: fake.last('flush').id });
  assert.deepEqual(await within(later), { v: undefined }, 'later requests are answered');
});

test("a request the device worker couldn't read, or whose handling threw, fails with that", async () => {
  const { h, fake } = await host();
  const saving = h.save();
  await fake.answer({ type: 'unread' });
  const r = await within(saving);
  assert.ok(r !== 'hangs' && 'e' in r && msgOf(r.e)?.key === 'machine:device-host.unread', JSON.stringify(r));
  const draining = h.flush();
  await fake.answer({ type: 'failed', id: fake.last('flush').id, error: toWire(new Error('no backends')) });
  const d = await within(draining);
  assert.ok(d !== 'hangs' && 'e' in d && /no backends/.test(String(d.e)), JSON.stringify(d));
  assert.equal(h.broken(), undefined);
});

test('Devices.open releases the overlays it opened when a disk fails to open or a restore throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'device-host-'));
  try {
    const image = join(dir, 'disk.img');
    writeFileSync(image, new Uint8Array(1 << 16));
    const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
    const base = { memory, shared: [0, 1024], ram: 8192, ramSize: 0, signal: 4096, deterministic: true };
    const overlay = 'device-host-test';
    // The second disk's image isn't there: the first's overlay was open already.
    await assert.rejects(
      Devices.open(
        {
          ...base,
          specs: [
            { type: 'blk', url: pathToFileURL(image).href, overlay },
            { type: 'blk', url: pathToFileURL(join(dir, 'missing.img')).href },
          ],
        },
        () => {},
      ),
      /ENOENT/,
    );
    (await openOverlay(overlay, undefined, 200)).close(); // not "in use"
    // A restore whose state doesn't fit the devices (another page's snapshot of the machine).
    await assert.rejects(
      Devices.open({ ...base, specs: [{ type: 'blk', url: pathToFileURL(image).href, overlay }], state: [null, null] }, () => {}),
      /other devices/,
    );
    (await openOverlay(overlay, undefined, 200)).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review/device-errors-suspend-start finding 7: an init that can't be posted ends the device worker, the ports not handed", async () => {
  // A DataCloneError (a spec that can't be cloned, a port already detached) transfers nothing: the start's ports and
  // canvas are still the machine worker's (a resume that can never pass may boot instead), and the worker is ended.
  class Refusing extends FakeDeviceWorker {
    override postMessage(m: ToDeviceWorker) {
      if (m.type === 'init') throw new DOMException('could not be cloned', 'DataCloneError');
      super.postMessage(m);
    }
  }
  const fake = new Refusing();
  const g = globalThis as Record<string, unknown>;
  const scope = class {};
  g.WorkerGlobalScope = scope;
  g.self = new scope();
  let handed = false;
  try {
    const warm: WarmWorkers = { take: () => fake as unknown as Worker, end: () => {} };
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const init: DevicesInit = { memory, shared: [0], ram: 4096, ramSize: 0, signal: 0, specs: [{ type: 'rng' }], deterministic: false };
    await assert.rejects(deviceHost(init, BELL, false, undefined, warm, undefined, () => (handed = true)), /could not be cloned/);
  } finally {
    delete g.WorkerGlobalScope;
    delete g.self;
  }
  assert.ok(!handed, 'nothing was transferred: the ports are not the device worker\'s');
  assert.ok(fake.terminated, 'the device worker is ended');
});
