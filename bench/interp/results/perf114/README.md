# PERF loop 114: the block interpreter's own cost a step on the pages session, split (2026-11-29)

The data behind `bench/interp/REPORT.md` "PERF loop 114". M4, macOS 26.6.2, Chrome for Testing 158.0.8127.88.

- `interp-split.mjs`: the block interpreter's busy ticks in V8 `--prof` isolate logs, by the pc's function and
  inclusive under `jit::interpret`, and `hot`'s ticks by offset (`--hot N`, `--json`). Run over PERF loop 111's logs
  (`../../../boot/results/perf111/prof/logs/`, `xz -d` them first): `prof111-split.txt`, `prof111-split.json`.
- `hot-lean-node26-mac.asm.gz`: V8's code for `hot`'s lean copy over the MMU (function 105 of 65035483's core, the
  same core as loop 111's b3eb4541), from Node 26.10 (V8 14.6) on the Mac (`--no-liftoff --no-wasm-lazy-compilation
  --print-wasm-code-function-index=105`): 16,432 bytes against Chrome 158's 16,384 (its body 16,416 bytes, as in the
  profile; Chrome's release build prints no disassembly). `hot-regions.mjs <asm> prof111-split.json 'Kb0_'` places
  the profile's offsets on it: the kinds' handlers by the dispatch's jump table, the dispatch head, the chain step, the
  exits, with Chrome's offsets shifted by 0-48 bytes (`hot-regions.txt`; `TOP=45` prints the top offsets with the
  instructions there).
- `diag.patch` (applies to 65035483; `CARGO_TARGET_DIR=target/diag scripts/build-wasm.sh --features diag`, with the
  patch's web/ part in the tree for the session): `core/src/tally.rs` grown to 272 words: `G` (80-143) the counts of
  `interp::block::dg` (`jit::interpret`'s calls, `hot`'s calls and returns, its chains and why they stop, the NEXT
  path, `count_out`, `Cache::miss`, decodes and re-decodes by a 2^26-bit set of the keys decoded, clears and the keys
  they dropped, IC drops, evictions, the dispatcher's `enter` by path, `Jit::miss`'s decodes), `KD` (144-207) `hot`'s
  dispatches by micro-op kind, `RB`/`RS` (208-271) block entries and their steps by the table's steps since the
  block's last entry, in powers of two. A diagnostic core's emission tests (`jit::block::tests`) fail by design.
- `counts/`: the diagnostic session (`bench/gpu/ab-mac.sh <dir> 1 diag=<core>`); `report.txt` and `report.json` are
  `report.py` over its `jit.jsonl.gz` (the last line: the session's totals summed over the vCPUs).
- `summary.json`: each part's share, count and unit cost (loop 111's ~201 busy vCPU-seconds).
