# PERF loop 115: what compiled lukewarm code costs a step (2026-11-29)

The data behind `bench/boot/REPORT.md` "PERF loop 115". Core: 110bf09d (ABI 74) with `diag.patch`. M4, macOS 26.6.2,
Chrome for Testing 158.0.8127.88; Firefox's pages session from `target/snapbench/pages.waarm64snap`
(`CHROMIUM_JS_FLAGS=--prof CHROMIUM_ARGS=--no-sandbox RSSLOG=1 bench/gpu/ab-mac.sh <dir> 1 <arm>=<core>`), one session
each arm, both under V8's `--prof`. The isolate logs land in the Mac mirror's root (`~/waarm64-gpu-bench.noindex/`)
and were moved back after each session with `rsync --remove-source-files`; none is left there.

- `diag.patch` (applies to 110bf09d): a feature `early` beside `diag` (`--features diag,early`; with it `diag`'s
  counting code in compiled code, `emit::dbump`, is left out, so compiled code is the normal build's). Built twice:
  `WAARM64_EARLY=1 cargo build --release --target wasm32-unknown-unknown -Zbuild-std=panic_abort,std -p waarm64-core
  --features diag,early --target-dir target/early-on` for the early arm, the same without `WAARM64_EARLY` (the
  mechanism compiled in, off) for the base; the patch's web/ part (112 diag words) in the tree for the sessions. In
  the early arm an EL0 key in a 1-in-8 sample by its hash that reaches 20 dispatches is compiled alone, early, in a
  module of 64 such blocks, with no links (its successors through the jump cache), named `<va>_pa<pa>_e`; its hot word
  counts its entries down from 245, each count adding 245 to the key's dispatches, so the key is still queued at
  today's threshold (1000/2000) and compiled as any key is; once that function is installed in a table, the early one
  redirects there (an entry: goes quiet) and the table's jump cache takes it. The early modules don't count toward the
  byte budget or the threshold's pressure; slots 2^20 in both arms; self-looping blocks are left out (a loop inside
  one function isn't counted by its entries). The early steps are the counts × the blocks' lengths (`firedSteps` +
  `partialSteps`, the arms in progress scanned every 2^27 steps of a table).
- `prof-attr.mjs.txt` (rename `.mjs`): `../perf111/prof-attr.mjs.txt` with the `_e` functions as categories of their
  own, their stacks inclusive, the shared-library pcs by their stack's first resolved frame (`nativeBy`: under the
  dispatcher or a guest function it is V8's runtime called from wasm, Liftoff's lazy compile among it, whose builtin
  frame the profile doesn't show), the guest functions' code-creation events counted, and each log's tick span.
- `report.py <jit.jsonl.gz>`: the early tallies (`jit::ed`, diag words 80-111) labelled.
- `compare.py <base-dir> <early-dir>`: each kind of code's seconds (busy ticks × the isolates' tick, ~1.51 ms) and its
  cost a step; `compare.txt`, `compare.json` are it over the two sessions.
- `base/`, `early/`: each session's `attr.txt`/`attr.json` (`--incl --json`, the early one `--windows 20` too),
  `report.txt`/`report.json`, `jit.jsonl.gz` (the last line the totals over the vCPUs), `counts.json`,
  `results.json.gz`, `wall.txt`, `mac.rss` (`bench/gpu/mac-rss.sh`: the largest renderer's RSS, KiB, every 5 s), and
  `logs/` the four vCPU isolates' `--prof` logs (xz), which re-derive `attr.json`.
