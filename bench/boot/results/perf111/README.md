# PERF loop 111: Firefox's pages session attributed again on today's tree (2026-11-28)

The data behind `bench/boot/REPORT.md` "PERF loop 111". Core: b3eb4541 (ABI 74). M4, macOS 26.6.2, Chrome for Testing
158.0.8127.88; Firefox's pages session from `target/snapbench/pages.waarm64snap` (`bench/gpu/ab-mac.sh <dir> 1
<arm>=<core>`), one session each. PERF loop 54's method (`../perf54/`): one session with the normal core under V8's
`--prof`, one with a diagnostic core for the counts.

- `prof/`: the session with the normal core under `--prof` (`CHROMIUM_JS_FLAGS=--prof CHROMIUM_ARGS=--no-sandbox`).
  The isolate logs land in the Mac mirror's root (`~/waarm64-gpu-bench.noindex/isolate-*-v8.log`, the renderer's
  cwd), outside the runs' output directories: they were moved back with `rsync --remove-source-files` and none is
  left there. `prof/logs/` keeps the four vCPU isolates' logs (xz; the other isolates have no guest code and the
  attribution skips them), which is all `attr.txt` needs: `xz -d` them and run `prof-attr.mjs.txt` (renamed `.mjs`)
  `--top 30 --windows 20 --incl` over them. `results.json`, `jit.jsonl.gz`, `counts.json`, `stalls.json`, `summary.txt`
  (`bench/gpu/ab-summary.ts`) as `ab-mac.sh` leaves them.
- `prof-attr.mjs.txt`: `../perf54/prof-attr.mjs.txt` with its categories unchanged (loop 54's logs give loop 54's
  `attr.txt` to the tenth), plus `--incl` (busy ticks with a named function anywhere on the sampled stack, by the
  pc's category: the span helper, single helper calls, `Mmu::miss`, the exception entry, the dispatcher and the
  interpreter inclusive) and `--json <file>` (`attr.json`).
- `split.json`: loop 54's and today's categories, grouped as the REPORT's table, the unit costs (ns) and the bounds'
  inputs.
- `diag.patch` (applies to b3eb4541; `CARGO_TARGET_DIR=target/diag scripts/build-wasm.sh --features diag`, with the
  patch's web/ part in the tree for the session): `core/src/tally.rs` grown from 80 to 136 words. 80-95 are loop 54's
  dispatcher slots (`../perf54/dispatch-counts.patch`, ported to today's `steps`, the
  slots the same); 96-111 the slow arms' helpers (`jit_exec_span`: calls, instructions asked for and run, calls with a TLB
  miss, the misses and walks, calls stopped early, calls of one instruction; `jit_exec_mmu` outside a span: calls,
  with a miss, misses, walks, calls that didn't retire; 110-111 misses and walks in every helper instruction; 109 is
  the "in a span" flag, not a count); 112-132 the aborts the parallel run loop took (`exception_par`), by EC 0x20,
  0x21, 0x24, 0x25 and fault status (translation, access flag, permission on a read, on a write, other), and every
  exception it took. Published per vCPU as loop 54's were (`publish_cpu`), summed in `__status.stats.jit.diag`.
- `counts/`: the diagnostic session; `report.txt` is `report.py` over its `jit.jsonl.gz` (the last line: the
  session's totals).
