# PERF loop 113: why the pages session's interpreted steps aren't compiled (2026-11-29)

The data behind `bench/boot/REPORT.md` "PERF loop 113". Core: b412798f (ABI 74). M4, Chrome for Testing 158; Firefox's
pages session from `target/snapbench/pages.waarm64snap` (`bench/gpu/ab-mac.sh <dir> 1 diag=<core>`), one session.

- `diag.patch` (applies to b412798f; `CARGO_TARGET_DIR=target/diag scripts/build-wasm.sh --features diag`, with the
  patch's web/ part in the tree for the session): `core/src/tally.rs` grown from 80 to 224 words. Each decoded block
  (`interp::block::Cache`'s slot and map entry) carries the state the JIT cache found for its key at its last report
  (`jit::dst`: below the threshold by the dispatches seen, 1-16, 17-271, 272 on; queued; compiled and not installed in
  this table; compiled; a member of a compiled region with no function; a PC inside a compiled block or member; inside
  an uncompiled block; compiled once and dropped; compiled in another regime; never reported, the lock skipped), and
  every prefix the block interpreter enters adds its steps to its state's slot (`hot`'s chaining and `jit::interpret`'s
  entries), by EL (IST, 80-111). Interpreted runs are counted by their first block's state (IRUN, 112-143), and those
  right after an exit (IRUN_X, 144-175); the dispatcher's one-instruction path by reason (ONE, 176-191); the compile
  queue (QW, 192-222): keys queued and the hits × length they had then (the steps they ran below the threshold), each
  queued key's wall-clock wait to its batch in buckets, lock skips, batches. QW + 17 ("tier-ups at batches") reads the
  tier-up queue after `emit_batch` took it, so it is always 0: the session's `tierUps` counter has them (3,553).
- `report.py <jit.jsonl.gz> [--json out]`: the slots labelled, each state's bound at loop 111's unit costs.
  `counts/report.txt` and `counts/report.json` are it over `counts/jit.jsonl.gz` (the session's JIT log, its last line
  the totals summed over the vCPUs); `counts/results.json.gz`, `counts.json`, `wall.txt` as `ab-mac.sh` left them.
