// A machine's workers started ahead of its `bootVm` (web/warm-workers.ts `warmWorkers`, `BootOptions.warm`; bench/boot/REPORT.md
// "SNAPZ loop 7"): what `take` hands out, a worker that failed to load replaced, the rest ended (by `end`, once the vCPU
// workers are started, by its caller when a start fails); and web/worker-end.ts `endWithOwner`: a worker's own workers at its end
// (and `Ending`: held until the start's outcome is known), on the paths that end them: a failed start's or a failed resume's
// (web/app/worker-start.ts), the introduction's (web/app/intro/guest-worker.ts), the RAM scanner's (web/app/worker-ram.ts).
// The browser's workers are faked here (`Worker`, `WorkerGlobalScope`).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { test } from 'node:test';
import { bootVm, type Vm } from '../web/vm.ts';
import { warmWorkers, type WarmWorkers } from '../web/warm-workers.ts';
import { endWithOwner, Ending } from '../web/worker-end.ts';
import type { InspectQuery } from '../web/surface.ts';

// The page's modules import Vite's virtual modules (the core's size): a stub, for the dynamic imports below.
register(
  'data:text/javascript,' +
    encodeURIComponent(
      `export async function resolve(s, c, next) {
        if (s.startsWith('virtual:')) return { url: 'data:text/javascript,export default 0', shortCircuit: true };
        return next(s, c);
      }`,
    ),
);

class FakeWorker {
  static made: FakeWorker[] = [];
  terminated = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  onerror: ((e: { preventDefault(): void }) => void) | null = null;
  readonly url: URL;
  readonly options: WorkerOptions;
  constructor(url: URL, options: WorkerOptions) {
    this.url = url;
    this.options = options;
    FakeWorker.made.push(this);
  }
  postMessage(m: { type?: string }) {
    // A snapshot pool's worker has its instance at once (web/snapshot-pool.ts `startPool` waits for it).
    if (m.type === 'init' && this.file === 'snapshot-pool-worker.ts')
      setTimeout(() => this.onmessage?.({ data: { type: 'ready', frame: 1 << 20 } }));
  }
  terminate() {
    this.terminated = true;
  }
  get file() {
    return this.url.pathname.split('/').pop();
  }
}

/** `f` with the fake browser workers in place, awaited. */
async function inFakeWorker<T>(f: () => Promise<T>) {
  const g = globalThis as Record<string, unknown>;
  FakeWorker.made = [];
  g.Worker = FakeWorker;
  g.WorkerGlobalScope = class {};
  try {
    return await f();
  } finally {
    delete g.Worker;
    delete g.WorkerGlobalScope;
  }
}

/** `f` with the fake browser workers in place. */
function withFakeWorkers(f: () => void) {
  const g = globalThis as Record<string, unknown>;
  FakeWorker.made = [];
  g.Worker = FakeWorker;
  g.WorkerGlobalScope = class {};
  try {
    f();
  } finally {
    delete g.Worker;
    delete g.WorkerGlobalScope;
  }
}

test('warm workers: each kind made ahead, taken in turn, then made anew', () =>
  withFakeWorkers(() => {
    const warm = warmWorkers(3, true)!;
    assert.deepEqual(
      FakeWorker.made.map((w) => [w.file, w.options.type]),
      [['device-worker.ts', 'module'], ['vcpu-worker.ts', 'module'], ['vcpu-worker.ts', 'module'], ['vcpu-worker.ts', 'module'], ['jit-compile-worker.ts', 'module']],
    );
    const ahead = [...FakeWorker.made];
    assert.equal(warm.take('device'), ahead[0]);
    assert.deepEqual([warm.take('vcpu'), warm.take('vcpu'), warm.take('vcpu')], ahead.slice(1, 4));
    const more = warm.take('vcpu') as unknown as FakeWorker; // a snapshot's machine with more vCPUs than the page's
    assert.equal(more.file, 'vcpu-worker.ts');
    assert.ok(!ahead.includes(more));
    assert.equal(warm.take('compile'), ahead[4]);
    // Taken workers are the machine's: `end` leaves them, and their error handler is theirs to set.
    warm.end();
    assert.ok(FakeWorker.made.every((w) => !w.terminated));
    assert.ok(ahead.every((w) => w.onerror === null));
  }));

test("warm workers: `end` ends the ones not taken; one that failed to load is replaced", () =>
  withFakeWorkers(() => {
    const warm = warmWorkers(2, false)!;
    const [device, cpu0, cpu1] = FakeWorker.made;
    let prevented = 0;
    cpu0.onerror!({ preventDefault: () => prevented++ }); // its module didn't load: not the page's error
    assert.equal(prevented, 1);
    const taken = warm.take('vcpu') as unknown as FakeWorker;
    assert.ok(cpu0.terminated, 'the failed worker ended');
    assert.ok(taken !== cpu0 && taken.file === 'vcpu-worker.ts' && !taken.terminated, 'a new one made in its place');
    warm.end();
    assert.ok(device.terminated && cpu1.terminated, 'the ones not taken ended');
    assert.ok(!taken.terminated);
    assert.equal(FakeWorker.made.filter((x) => x.file === 'jit-compile-worker.ts').length, 0, 'no compile worker unless asked');
  }));

test("warm workers: `end({ ending: true })` leaves the ones not taken to the thread's end (a failed start: #286)", () =>
  withFakeWorkers(() => {
    // Chromium strands a worker terminated just after it terminated its own (both threads stay, never ending): the
    // failed start's warm device worker, terminated just before the page terminated the machine worker, stranded it
    // (and stalled the page test's next CDP command to it).
    const warm = warmWorkers(1, true)!;
    warm.end({ ending: true });
    assert.ok(FakeWorker.made.every((w) => !w.terminated), 'left to the owner');
    warm.end(); // nothing left to end: the next start's `begin`
    assert.ok(FakeWorker.made.every((w) => !w.terminated));
  }));

test('warm workers: none outside a browser worker', () => {
  assert.equal(warmWorkers(4, true), undefined); // Node: no Worker global
  withFakeWorkers(() => {
    delete (globalThis as Record<string, unknown>).WorkerGlobalScope; // a page's thread
    assert.equal(warmWorkers(4, true), undefined);
    assert.equal(FakeWorker.made.length, 0);
  });
});

/** A `WarmWorkers` that counts its `end`s (Node's vCPU workers are its own: nothing is taken). */
const counting = () => {
  const w = { ends: 0, takes: 0 };
  const warm: WarmWorkers = {
    take: () => {
      w.takes++;
      throw new Error('take in Node');
    },
    end: () => void w.ends++,
  };
  return { w, warm };
};

const wasm = readFileSync(new URL('../target/wasm32-unknown-unknown/release/waarm64_core.wasm', import.meta.url));

test('bootVm ends the warm workers once its vCPU workers are started', async () => {
  const { w, warm } = counting();
  const kernel = readFileSync(new URL('baremetal/smp.bin', import.meta.url));
  const vm = await bootVm(wasm, { ramSize: 16 << 20, kernel, kernelOffset: 0, cmdline: '', ncpus: 4, parallel: true, realtime: true, idleLimitMs: 30_000, jit: 1, warm });
  try {
    assert.equal(w.ends, 0, 'not before the vCPUs start');
    await vm.runAsync(1000); // the first run starts the vCPU workers
    assert.equal(w.ends, 1, 'ended once they started');
    assert.equal(w.takes, 0);
  } finally {
    await vm.close();
  }
});

test('bootVm leaves the warm workers to its caller when it fails', async () => {
  // The caller knows whether its thread ends next (the machine worker's failed start: `end({ ending: true })`, #286).
  const { w, warm } = counting();
  await assert.rejects(bootVm(wasm, { ramSize: 16 << 20, kernel: new Uint8Array(4), cmdline: '', spill: [1], warm }), RangeError);
  assert.equal(w.ends, 0);
});

test('a machine that is not parallel ends the warm workers at its boot', async () => {
  const { w, warm } = counting();
  const kernel = readFileSync(new URL('baremetal/smp.bin', import.meta.url));
  const vm = await bootVm(wasm, { ramSize: 16 << 20, kernel, kernelOffset: 0, cmdline: '', ncpus: 1, warm });
  assert.equal(w.ends, 1);
  await vm.close();
});

test("a worker's own workers: left to its end only when the caller says it ends next, in a browser worker", () => {
  // In a browser worker, a terminate just before the thread's own end strands both threads in Chromium (and the
  // guest's memory with them): web/worker-end.ts `endWithOwner`. A thread that goes on must end them itself.
  const make = () => new FakeWorker(new URL('file:///x.ts'), {});
  const [ending, goesOn, onPage] = [make(), make(), make()];
  withFakeWorkers(() => {
    endWithOwner(ending, true);
    endWithOwner(goesOn, false);
  });
  endWithOwner(onPage, true);
  assert.ok(!ending.terminated, 'ending: left to the owner');
  assert.ok(goesOn.terminated, 'the thread goes on (a failed resume that boots again): terminated');
  assert.ok(onPage.terminated, 'on the page or in Node nothing ends it for us: terminated');
});

test("a start's `Ending` holds the workers it ends until it says whether the thread ends next", () => {
  const make = () => new FakeWorker(new URL('file:///x.ts'), {});
  const [left, goesOn] = [new Ending(), new Ending()];
  const [a, b, late] = [make(), make(), make()];
  withFakeWorkers(() => {
    endWithOwner(a, left);
    endWithOwner(b, goesOn);
    assert.ok(!a.terminated && !b.terminated, 'held');
    left.settle(true);
    goesOn.settle(false);
    left.settle(false); // once: the first says
    endWithOwner(late, left); // after it: at once, as it said
  });
  assert.ok(!a.terminated && !late.terminated, 'the thread ends next: left to that end');
  assert.ok(b.terminated, 'the thread goes on: terminated');
});

test("a warm worker that failed to load is replaced, the failed one ended as the start's `Ending` says", () =>
  withFakeWorkers(() => {
    const e = new Ending();
    const warm = warmWorkers(0, false, e)!;
    const [device] = FakeWorker.made;
    device.onerror!({ preventDefault: () => {} });
    assert.notEqual(warm.take('device'), device);
    assert.ok(!device.terminated, 'held: the start that took its place may fail next');
    e.settle(true);
    assert.ok(!device.terminated);
  }));

test("a failed resume's warm device worker is held until the boot after it goes on or fails (review finding 5)", () =>
  inFakeWorker(async () => {
    const { warming } = await import('../web/app/worker-start.ts');
    const e = new Ending();
    warming.begin(false, e); // a resume: the device worker comes with the load's pool
    warming.pooled();
    const [first] = FakeWorker.made;
    warming.begin(true, e); // it couldn't resume: the machine boots instead
    assert.ok(!first.terminated, 'held: the boot may fail next (the machine worker\'s end)');
    e.settle(true); // it failed
    warming.end({ ending: true });
    assert.ok(FakeWorker.made.every((w) => !w.terminated), 'all left to the machine worker\'s end');
  }));

test("a refused restore's load pool is left to the machine worker's end, or terminated once the start goes on (review finding 2)", () =>
  inFakeWorker(async () => {
    const { openRestore } = await import('../web/app/worker-start.ts');
    const g = globalThis as Record<string, unknown>;
    g.self = { postMessage() {}, location: { href: 'http://localhost/' } };
    try {
      const lz = { module: {}, snapshotVersion: 1 } as unknown as Parameters<typeof openRestore>[4];
      const pools = () => FakeWorker.made.filter((w) => w.file === 'snapshot-pool-worker.ts');
      const notSnapshot = new Blob([new Uint8Array(64)]);
      // Its header is refused: the start fails, the machine worker's end.
      const e = new Ending();
      await assert.rejects(openRestore(notSnapshot, {} as never, {} as never, false, lz, undefined, undefined, e));
      await new Promise((r) => setTimeout(r, 50)); // the pool's close waits for its start
      assert.ok(pools().length > 0 && pools().every((w) => !w.terminated), 'held');
      e.settle(true);
      assert.ok(pools().every((w) => !w.terminated), 'left to the machine worker\'s end');
      // A suspended copy refused the same way: the machine boots instead, and goes on.
      FakeWorker.made = [];
      const resumed = new Ending();
      await assert.rejects(openRestore(notSnapshot, {} as never, {} as never, true, lz, undefined, undefined, resumed));
      await new Promise((r) => setTimeout(r, 50));
      resumed.settle(false);
      assert.ok(pools().length > 0 && pools().every((w) => w.terminated), 'terminated once the boot runs');
    } finally {
      delete g.self;
    }
  }));

test("the introduction's failed start leaves its warm workers to its end (review finding 3)", () =>
  inFakeWorker(async () => {
    const g = globalThis as Record<string, unknown>;
    const posts: { type: string }[] = [];
    const self = { postMessage: (m: { type: string }) => posts.push(m), onmessage: null as ((e: { data: unknown }) => void) | null };
    const fetch0 = g.fetch;
    g.self = self;
    g.fetch = async () => new Response(null, { status: 404 }); // no image deployed, an offline reload
    try {
      await import('../web/app/intro/guest-worker.ts');
      self.onmessage!({ data: { type: 'start', cols: 80, rows: 25, width: 64, height: 64 } });
      for (let i = 0; i < 100 && !posts.some((m) => m.type === 'end'); i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(posts.map((m) => m.type), ['end'], 'the start failed');
      assert.equal(FakeWorker.made.length, 3, 'the device, vCPU and compile workers');
      assert.ok(FakeWorker.made.every((w) => !w.terminated), 'left to its end: the page terminates it next');
    } finally {
      g.fetch = fetch0;
      delete g.self;
    }
  }));

test('no RAM scanner starts once the machine stops (review finding 7)', () =>
  inFakeWorker(async () => {
    const { inspectRam, stopRam } = await import('../web/app/worker-ram.ts');
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const vm = { memory, ram: 0, layout: [{ off: 0, size: 4096, pa: 0 }], spill: [] } as unknown as Vm;
    const q: InspectQuery = { kind: 'ram-surface', cells: 16 };
    void inspectRam(vm, q);
    assert.equal(FakeWorker.made.length, 1, 'the scanner');
    stopRam();
    assert.deepEqual(await inspectRam(vm, q), { kind: 'none' });
    assert.equal(FakeWorker.made.length, 1, 'none started in the stop window');
    assert.ok(!FakeWorker.made[0].terminated, 'left to the machine worker\'s end');
  }));

test("a machine closed before its vCPUs ran ends its warm workers as the close says (review finding 2)", async () => {
  // The introduction stopped while paused before its first run: its close is `{ ending: true }` (the page terminates
  // its worker next), and the warm workers not taken are left to that end (#330).
  const ends: unknown[] = [];
  const warm: WarmWorkers = {
    take: () => {
      throw new Error('take in Node');
    },
    end: (c) => void ends.push(c),
  };
  const kernel = readFileSync(new URL('baremetal/smp.bin', import.meta.url));
  const vm = await bootVm(wasm, { ramSize: 16 << 20, kernel, kernelOffset: 0, cmdline: '', ncpus: 2, parallel: true, realtime: true, idleLimitMs: 30_000, jit: 1, warm });
  await vm.close({ ending: true });
  assert.deepEqual(ends, [{ ending: true }]);
});
