# Review: the MMU's fault order, compiled bare-metal tests, Vulkan limits and queries, the idle limit's state

Static, read-only review of origin/main at 9e81f0a1. Scope: `core/src/mmu.rs` (`Mmu::miss`, `span`, `q_aligned`,
`host_aligned`, `misaligned_all`), the `// compiled` marker in `tests/boot-node-suite.ts` with
`tests/baremetal/devalign.c` and `fpundef.c`, `vk/driver/wg_caps.c` / `wg_device.c` (buffer limits, address regions),
`query_count` in `vk/driver/wg_cmd.c`, and `web/liveness.ts` / `web/vcpu-worker.ts` / `web/vm.ts` (the idle limit's
error). Ranked by severity. Nothing was run.

## 1. The occlusion-set cut ends a render pass begun with its own store ops, so DONT_CARE attachments are discarded mid-pass (High; sure)

**Where:** `vk/driver/wg_cmd.c:3745-3754` (`query_count`'s cut, `begin_pass(r, 2)`), against
`vk/driver/wg_cmd.c:5857-5858` (the render pass's first `begin_pass`), `vk/driver/wg_cmd.c:594-596` (`store_op`),
`web/venus-gpu.ts:728` (`keepOps`).

**Sequence:**
1. A Vulkan render pass with occlusion queries and none of the other things that cut a pass: no input attachments
   (`r->atts.count` 0), no barrier with shadows (`r->cuts` false), no dst reads, no vertex-stage stores, no byte-count
   draw (`reads` false). Its depth attachment (or an MSAA colour attachment with a resolve) has
   `VK_ATTACHMENT_STORE_OP_DONT_CARE`, which is the common case for depth.
2. At OP_PASS the pass is begun with `begin_pass(r, 0)` (line 5858: `atts.count || cuts || reads ? 1 : 0`), so the
   WebGPU pass carries the JSON's ops, and `store_op` made DONT_CARE into `"discard"`.
3. The pass takes more than 4,096 occlusion slots. Each query begin takes one, and so does each carry-on after a clear,
   feedback, vs-prepass or byte-count cut. `query_count` then calls `gpu_pass_end()`. That ends part 1 with
   `storeOp: "discard"`, and the depth (or multisampled colour) contents are thrown away.
4. Part 2 is `begin_pass(r, 2)`: `loadOp: "load"` of the texture part 1 just discarded.

**Why it's wrong:** every other mid-pass cut (`feedback_copies`, `dst_copies`, `scope_cut`, `vs_prepass`,
`byte_count_cut`) is predicted by the scan at OP_PASS (`atts.count`, `cuts`, `pass_reads_dst`, `pass_vs_stores`,
`pass_byte_count_cut`), and the pass is then begun with `keep = 1` so that part 1 stores everything. The query cut
added in loop 77 has no such prediction. After the cut:
- the depth test runs against discarded (zeroed or undefined) depth, which changes both the rendering and the
  occlusion counts the cut was added to keep;
- an MSAA colour attachment that resolves and discards loses part 1's samples, and the final resolve writes an image
  without part 1's draws.

Before loop 77 such a pass reported the queries past 4,096 as passing, which was imprecise but drew correctly. Now it
corrupts the image. `pass_queries` already scans the pass. A fix: begin with `keep = 1` whenever `qpass` (one store
per attachment), or count an upper bound of the slots the pass can take (query begins plus anything that carries
one on) and use `keep = 1` only when that bound can reach `WG_QUERY_SET_MAX`.

**Confirming test:** wg_test.c `wgt_pass` 8's 4,200-clear scenario, with the depth attachment (or an MSAA colour
attachment with a resolve target) at `STORE_OP_DONT_CARE`, no input attachments, depth test on. Draw a quad before the
4,096th slot that occludes a second quad drawn after it. The second quad's query should count 0, and the resolved
colour should hold the first quad. Today the second quad passes the depth test against discarded depth. In
`tests/venus-driver.test.ts` beside "occlusion queries cut by 4,200 clears".

## 2. On SwiftShader, an allocation between 1 GiB − 256 and the advertised 1 GiB becomes a silent empty memory under Venus (Medium; sure of the path, the reach depends on programs)

**Where:** `vk/driver/wg_caps.c:410` and `:575-576` (`maxMemoryAllocationSize` and `maxBufferSize` are the adapter's
1 GiB), `vk/driver/wg_device.c:948` (refused past the cut `wg_limits.max_buffer_size`, 1 GiB − 256),
`vk/driver/wg_device.c:875-892` (`memory_refused`), `vk/glue.c:105` (`wg_unwaited_allocations = true` on the real
Venus path).

**Sequence:** a guest program on Google's adapter (SwiftShader) allocates `maxMemoryAllocationSize` bytes, or anything
in (1 GiB − 256, 1 GiB], within its heap. It's within every advertised limit. `wg_AllocateMemory` refuses it as past
the largest GPUBuffer. Venus's guest doesn't wait for the result, so `memory_refused` returns `VK_SUCCESS` with a
4-byte placeholder memory (`mem->placeholder`), and says so once on stderr. A buffer bound to it "loses its submit",
and maps read zeros that go nowhere.

**Why it's wrong:** `memory_refused`'s own comment says "a program that keeps to its budget doesn't meet it". That held
while the advertised limit was the cut (loop 76). Loop 77 put the adapter's 1 GiB back in the limits, which dEQP's
limits validation needs. Now a program that keeps to `maxMemoryAllocationSize` does meet it, and on the Venus path it
gets no `VK_ERROR_OUT_OF_DEVICE_MEMORY`, only silent corruption. The "fails out of device memory, as Vulkan lets it"
in vk/README.md ("…an allocation past that fails out of device memory") holds only for the waited path
(`wg_unwaited_allocations` false, i.e. wg_test.c). Allocating exactly the advertised maximum is a pattern real
programs and CTS cases use when probing.

Possible fixes:
- Treat a size in (cut, advertised] differently from one past the heap. For example, back it with a memory whose
  GPUBuffer is the cut size, with the tail unbacked, since a binding can't reach past `maxStorageBufferBindingSize` on
  that adapter anyway.
- Or advertise the cut where Vulkan's 1 GiB floor isn't binding, and document the trade-off.

At the least, vk/README.md should say that under Venus this window is an empty memory, not an error.

**Confirming test:** wg_test.c with `wg_unwaited_allocations = true` and the vendor set to 0x1ae0 with
`max_buffer_size` 1 GiB: allocate `props.maxMemoryAllocationSize`, bind a buffer at offset 1 MiB, fill and read it
back. Expect the bytes. Today the result is `VK_SUCCESS`, `placeholder` is set, and the bytes are lost.

## 3. The idle limit's error compares times from two threads' `performance.timeOrigin`, which drift apart (Medium for the diagnostic; sure of the mechanism, the size depends on page age)

**Where:** `web/liveness.ts:25` (`epochMs = performance.timeOrigin + performance.now()`), `:31` and `:102`
(`livenessWriter` and `readLiveness` default to it), `web/vcpu-worker.ts:105` (`livenessWriter(j.live, j.cpu)`, which
ignores the `clock` the worker measured), `web/coordinator.ts:214`, `web/vm.ts:740-752` (`stuck`).

**Sequence:** the worker writes `ENTERED`, `RETURNED` and the new `IDLE_END = left + ms` with its own timeOrigin. The
coordinator reads them as `IDLE_END - now()` with its own. docs/platform.md ("Parallel SMP", the clock paragraph)
records that Chromium derives a new context's timeOrigin from a wall clock that drifted ~1 % from the monotonic clock
in the dev VM: "a worker started a minute into a page ran ~0.6 s behind the VM's creator". That is why the core's
clock uses `clockOffset`. The liveness block doesn't use it, even though the worker has the measured clock in hand
(`run(j, clock)`). The skew grows with the time between the creator's context and the vCPU worker's start. The #139
hunt runs many boots in one page (`smp_*` with `rounds=R`; ~490 boots in loop 74), so later boots start their workers
minutes into the page, which means seconds of skew.

**What goes wrong:** with seconds of skew, `idleLeftMs` reads "deadline in N ms" for a wait that is past its deadline,
or "N ms past its deadline" for one that isn't. That is exactly the distinction loop 74 added the slots to draw, for
the stuck-WFI case it is meant to name. `runningMs` and `sinceReturnMs` ("in N ms, out N ms") are off by the same
amount and can come out negative. The liveness.ts header ("comparable across threads") states the opposite of what
the platform doc measured. The cost on the hot path is fine: one extra store per chunk (`leave(kind)`), two per IDLE
exit, and the deadline still counts from `back`.

**Fix:** pass `() => clock + performance.now()` (the creator's clock, as `clockOffset` measured it) to
`livenessWriter`, and read with the creator's own `performance.timeOrigin + now()`. Or store `ms` and the worker's
`performance.now()` deltas instead of epochs.

**Confirming test:** tests/liveness.test.ts: `livenessWriter(block, 0, () => 1_000_000 + performance.now())` (a
worker whose origin is 1 s behind), `leave(Exit.IDLE)`, `idle(5000, 0)`, then
`readLiveness(block, () => 1_001_000 + performance.now())`. Expect `idleLeftMs` ≈ 5000 and `sinceReturnMs` ≈ 0. A
writer and reader that take the clock from one source pass. Today's defaults can't express the offset, which is the
defect: the test should pin that both sides use the measured clock.

## 4. Minor: liveness slots written in an order a reader can tear (Low; sure, harmless in practice)

**Where:** `web/liveness.ts:39-44` (`leave`: `CHUNKS++` before `KIND`), `:56-58` (`idle`: `IDLE_END` before
`IDLE_WAKE`), `:102-120` (`readLiveness`).

**Sequence:** the reader runs on another thread with no ordering. A read between the two stores sees `chunks` 1 with
`KIND` still 0 (an exit kind 0 named for the first chunk), or a new `IDLE_END` with the previous wait's `IDLE_WAKE`.
The idle limit reads after 30 s of no progress, when the slots are stable, so this matters only for the profiler
timeline (`liveBlock`). Write `KIND` before `CHUNKS`, and `IDLE_WAKE` before `IDLE_END`. Not worth a test of its own.

## Checked and found fine

- **`Mmu::miss`**: walk faults, then Device alignment, then permission, as in `AArch64.S1Translate`
  (`S1HasAlignmentFault` before `S1HasPermissionsFault`). The TLB-hit branch for Device or spill entries checks
  alignment before its Bus/OK, and its entries exist only for permitted (EL, use) pairs, so it can't skip a
  permission fault. The DEVICE bit's polarity is right: `fill` XORs it, so 0 means Device. Instruction fetches and
  maintenance are unchecked; maintenance fills the data arrays as Device.
- **`span`**: `SCTLR_EL1.A` → alignment before translation, regardless of PA range. With the MMU off and A clear in
  a VM, `misaligned_all` gives an address size fault past 40 bits, else alignment. A misaligned access straddling the
  PA boundary starts below it, so alignment is right there too (the per-byte `MemSingle` path faults on the first
  byte's alignment). For a page-crossing part, the second half's alignment fault is re-addressed to `va`.
- **`q_aligned`**: an aligned Q returns early. With the MMU off or A set, `checks_all` and `misaligned_all` apply.
  With the MMU on and A clear, only the 16-byte span's alignment fault is taken, and other faults are left to the
  halves. That covers a 16-byte element straddling into a Device page. Its extra translation can record a watched
  page with no store after it, which only over-marks (conservative).
- **`host_aligned`**: atomics' natural-alignment check comes before translation, as `UnalignedAccessFaults` has it.
  `DC ZVA` with the MMU off in a VM goes to `misaligned_all` with A masked out (A doesn't apply to ZVA). With the MMU
  on, `split = true` makes a Device page fault at any alignment. A Bus result becomes Align in `sys.rs`.
- **The JIT's flat Device guard** (`emit.rs` `Bus::Flat { device }`): `align = len.isolate_lowest_one() - 1` is never
  looser than the element size for n ∈ {1,2,3,4} elements. Groups are TLB-only. Device entries never match the fast
  compare or the spill arms' compare (DEVICE bit), so they reach the helper.
- **`// compiled`**: `Config::STRESS` has `threshold: 0`, so every block compiles on first sight. The skip expression
  runs JIT-stress in ci.sh for marked files and compares it with the interpreter's summary (steps included).
  devalign.c's MMU-off cases (Q at 8, `DC ZVA`, past the PA size) and fpundef.c's inline AdvSIMD add under FPEN=0
  each fail if the guard they name is planted out.
- **`fp_guard`**: dynamic per block entry, and an MSR ends a block.
- **`wg_address_regions` / `address_place`**: growth is clamped to `address_most()`, which uses the cut. MiB rounding
  keeps one region on SwiftShader. `wg_memory_pad` keeps a memory plus pad within the cut.
- **`query_count`'s callers**: none has a WebGPU occlusion query open when it cuts. `resolve_queries` runs with
  `r->pass = NONE`, so `query_passing` writes directly. A cut query's base count is copied in the first resolve and
  its carry-on added in the next, in GPU order. Timestamps' parts take a fresh `ts_part` slot in `begin_pass`, the
  same as the other cuts.
- **Uncertain, not filed:** with the MMU off, `misaligned_all` and `flat_fault` test `va >> 40` without TBI. Recent
  Arm pseudocode for `S1DisabledOutput` may check `va<AddrTop:PAMax>`, honouring `TCR_ELx.TBI` even with stage 1
  off. If so, a tagged, misaligned MMU-off access with TBI0 set would be an alignment fault rather than an address
  size fault. This is pre-existing and rare; check against the ARM ARM before acting.
