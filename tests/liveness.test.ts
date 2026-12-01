// The per-vCPU liveness block (web/liveness.ts): the writer's bookkeeping against a fake clock,
// and a real parallel run (bare-metal smp.bin, 4 vCPUs, JIT) whose workers fill it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { livenessWriter, newLiveness, readLiveness } from '../web/liveness.ts';
import type { Vm } from '../web/vm.ts';
import { runToPowerOff } from '../web/test-guests.ts';

test('a chunk, its host work and a stall in progress', () => {
  let t = 1000;
  const block = newLiveness(2);
  const w0 = livenessWriter(block, 0, () => t);
  w0.enter();
  t += 30;
  w0.leave();
  t += 5;
  w0.handled();
  w0.enter();
  t += 12;
  w0.leave();
  t += 2;
  w0.handled();
  w0.enter(); // stuck inside the third chunk
  t += 2500;
  const [a, b] = readLiveness(block, () => t);
  assert.deepEqual([a.chunks, a.maxRunMs, a.maxRunAt, a.maxHostMs, a.maxHostAt, a.runningMs], [2, 30, 1030, 5, 1030, 2500]);
  assert.equal(a.sinceReturnMs, 2500 + 2);
  assert.deepEqual([b.chunks, b.runningMs, b.sinceReturnMs, b.maxRunMs], [0, 0, 0, 0]); // vCPU 1 never ran
});

test('parallel: every vCPU worker reports its chunks', async () => {
  let vm: Vm | undefined;
  const wasm = readFileSync(new URL('../target/wasm32-unknown-unknown/release/waarm64_core.wasm', import.meta.url));
  const kernel = readFileSync(new URL('baremetal/smp.bin', import.meta.url));
  await runToPowerOff(wasm, { ramSize: 16 << 20, kernel, kernelOffset: 0, cmdline: '', ncpus: 4, parallel: true, realtime: true, idleLimitMs: 30_000, jit: 1 }, 1e12, (v) => { vm = v; });
  const live = vm!.liveness();
  assert.equal(live.length, 4);
  for (const l of live) {
    assert.ok(l.chunks > 0, `vCPU ${l.cpu} ran no chunk`);
    assert.ok(l.maxRunMs > 0 && l.maxRunMs < 10_000, `vCPU ${l.cpu}'s longest chunk: ${l.maxRunMs} ms`);
  }
});

test("an IDLE exit's wait: its deadline, the wake word's value and the last exit's kind", () => {
  let t = 1000;
  const block = newLiveness(1);
  const w = livenessWriter(block, 0, () => t);
  assert.equal(readLiveness(block, () => t)[0].exit, -1);
  w.enter();
  t += 3;
  w.leave(2);
  w.idle(40, 7);
  t += 10;
  let [l] = readLiveness(block, () => t);
  assert.deepEqual([l.exit, l.idleLeftMs, l.idleWake], [2, 30, 7]);
  t += 50; // still waiting, past the deadline
  assert.equal(readLiveness(block, () => t)[0].idleLeftMs, -20);
  w.idled();
  [l] = readLiveness(block, () => t);
  assert.deepEqual([l.idleLeftMs, l.idleWake], [undefined, undefined]);
  w.enter();
  w.leave(2);
  w.idle(undefined, 8); // no deadline
  assert.equal(readLiveness(block, () => t)[0].idleLeftMs, Infinity);
});

test("the idle limit's error says where the only vCPU waits: in WFI with no deadline, its wake word unmoved", async () => {
  // WFI; B .-4 at the entry, no timer set: nothing ever wakes the vCPU.
  const kernel = new Uint8Array(new Uint32Array([0xd503207f, 0x17ffffff]).buffer);
  const wasm = readFileSync(new URL('../target/wasm32-unknown-unknown/release/waarm64_core.wasm', import.meta.url));
  const o = { ramSize: 16 << 20, kernel, kernelOffset: 0, cmdline: '', ncpus: 1, parallel: true, realtime: true, idleLimitMs: 300, jit: 1 as const };
  await assert.rejects(runToPowerOff(wasm, o, 1e12, undefined, undefined, 10_000), (e: Error) => {
    const m = /exit IDLE, idle \(no deadline, wake word (-?\d+), waits on (-?\d+)\); signal 0x/.exec(e.message);
    assert.ok(m, e.message);
    assert.equal(m[1], m[2], e.message);
    return true;
  });
});
