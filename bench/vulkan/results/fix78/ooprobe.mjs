// FIX loop 78 (#108): the smallest WebGPU reproduction of the M4's lost device, no emulator. A compute pass that
// dispatches with no timestamps, then a compute pass whose only timestamp is its end write (crbug.com/448394568: a
// macOS 26 Apple GPU driver bug, "kIOGPUCommandBufferCallbackErrorOutOfMemory"). Each arm on a device of its own:
// SUBMITS submits of PAIRS such pairs each. Arms: endOnly (the bug's shape), beginEnd (a beginning write too),
// render (the end write an empty render pass's, which clears a 1x1 texture), alone (the end-only pass with no
// unsampled compute pass before it).
//   CHROMIUM=<chrome> node ooprobe.mjs [arms, comma-separated]    (playwright-core; prints JSON)
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
const arms = (process.argv[2] ?? 'endOnly,beginEnd,render,alone').split(',');
const SUBMITS = Number(process.env.SUBMITS ?? 200), PAIRS = Number(process.env.PAIRS ?? 32);
// A secure context for WebGPU: an empty page from localhost.
const server = createServer((_, r) => r.end('<!doctype html><title>ooprobe</title>')).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: (process.env.CHROMIUM_ARGS ?? '').split(' ').filter(Boolean) });
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${server.address().port}/`);
const res = { chrome: browser.version(), submits: SUBMITS, pairs: PAIRS };
for (const arm of arms) {
  res[arm] = await page.evaluate(async ({ arm, SUBMITS, PAIRS }) => {
    const d = await (await navigator.gpu.requestAdapter()).requestDevice({ requiredFeatures: ['timestamp-query'] });
    const errs = [];
    d.addEventListener('uncapturederror', (e) => errs.push(e.error.message));
    let lost = null;
    d.lost.then((i) => { lost = i.message; });
    const m = d.createShaderModule({ code: '@group(0) @binding(0) var<storage, read_write> b: array<u32>; @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) { b[g.x] += 1u; }' });
    const pl = d.createComputePipeline({ layout: 'auto', compute: { module: m, entryPoint: 'main' } });
    const buf = d.createBuffer({ size: 4096 * 4, usage: GPUBufferUsage.STORAGE });
    const bg = d.createBindGroup({ layout: pl.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
    const tex = d.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    const n = 2 * PAIRS;
    const set = d.createQuerySet({ type: 'timestamp', count: n });
    const rb = d.createBuffer({ size: n * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const st = d.createBuffer({ size: n * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const dispatch = (p) => { p.setPipeline(pl); p.setBindGroup(0, bg); p.dispatchWorkgroups(64); };
    let done = 0, first = null, last = null;
    const t0 = performance.now();
    for (let s = 0; s < SUBMITS && !lost; s++) {
      const enc = d.createCommandEncoder();
      for (let i = 0; i < PAIRS; i++) {
        if (arm !== 'alone') { const p = enc.beginComputePass(); dispatch(p); p.end(); }
        if (arm === 'render') {
          enc.beginRenderPass({ colorAttachments: [{ view: tex.createView(), loadOp: 'clear', storeOp: 'discard' }], timestampWrites: { querySet: set, endOfPassWriteIndex: 2 * i + 1 } }).end();
        } else {
          const p = enc.beginComputePass({ timestampWrites: { querySet: set, endOfPassWriteIndex: 2 * i + 1, ...(arm === 'beginEnd' ? { beginningOfPassWriteIndex: 2 * i } : {}) } });
          dispatch(p);
          p.end();
        }
      }
      enc.resolveQuerySet(set, 0, n, rb, 0);
      enc.copyBufferToBuffer(rb, 0, st, 0, n * 8);
      d.queue.submit([enc.finish()]);
      try {
        await st.mapAsync(GPUMapMode.READ);
        const t = new BigUint64Array(st.getMappedRange().slice(0));
        first ??= String(t[1]);
        last = String(t[n - 1]);
        st.unmap();
        done++;
      } catch (e) { errs.push(String(e)); break; }
    }
    await new Promise((r) => setTimeout(r, 200));
    const out = { done, lost, errs: errs.slice(0, 3), first, last, ms: Math.round(performance.now() - t0) };
    d.destroy();
    return out;
  }, { arm, SUBMITS, PAIRS });
}
console.log(JSON.stringify(res));
await browser.close();
server.close();
