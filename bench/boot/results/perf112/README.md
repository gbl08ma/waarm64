# PERF loop 112: the slow arms, the dispatcher and FEAT_HAFDBS counted (2026-11-29)

The data behind `bench/boot/REPORT.md` "PERF loop 112". Core: 3685730f (ABI 74). M4, Chrome for Testing 158; Firefox's
pages session from `target/snapbench/pages.waarm64snap` (`bench/gpu/ab-mac.sh <dir> 1 <arm>=<core>`), three sessions.

- `diag.patch` (applies to 3685730f; `CARGO_TARGET_DIR=target/diag scripts/build-wasm.sh --features diag`, with the
  patch's web/ part in the tree for the session): PERF loop 111's `diag.patch` (slots 80-135) plus slots 136-271
  (`core/src/tally.rs`'s `LK` and on): the TLB records each data lookup of a helper instruction (`Tlb::dlook`: a hit,
  a spill memory's, a device's or Device memory's entry, a miss and what its walk did, a page-crossing part, a second
  page), and the helpers tally single calls and spans by those outcomes, with tables by instruction class (`wclass`);
  the run loop counts each EL0 data abort's guest steps to the ERET back to EL0 by kind (translation, access flag, a
  write on a page whose leaf has DBM set, another write), an ERET then going to the run loop rather than `Vm::fast`
  so the steps are exact; and a span over two pages is checked for adjacent, host-contiguous entries (slots 268-271,
  the second session only).
- `report.py <jit.jsonl.gz>`: the slots labelled; `counts1/report.txt` and `counts2/report.txt` are the two diagnostic
  sessions (the second with the contiguity slots; the first session met 28.5 M single-call misses, the second 21.1 M,
  as loop 111's 22.0 M: the sessions' pages differ that much).
- `prof43.patch`: the profiled core of row 43 (the normal core with `key`, `Jit::fresh`, `Jit::enter`, `Tlb::xc_fill`,
  the transfer cache's generation check and the block call `#[inline(never)]`), run under V8's `--prof`
  (`CHROMIUM_JS_FLAGS=--prof CHROMIUM_ARGS=--no-sandbox`); `prof/attr.txt` and `attr.json` are
  `../perf111/prof-attr.mjs.txt --top 60 --incl` over its isolate logs (moved back from the Mac's mirror root with
  `rsync --remove-source-files`; not kept: ~120 MB, the patch remakes them).
