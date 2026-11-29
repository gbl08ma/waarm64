# PERF: the performance backlog — handover

This file is all a new session needs to carry on the track: what it is, how it's worked, where it stands, what's next.
What each loop did is in the REPORT entries named "PERF loop N" (bench/boot/REPORT.md for the JIT, the ISA and the
devices; bench/interp/REPORT.md for the block interpreter; bench/gpu/REPORT.md for the query poll).

## The brief

The user's (2026-11-10): go through every performance entry of the backlog (now the issues of type Performance:
[docs/issues.md](docs/issues.md)) that the dev VM or the Mac host can try
(skip what needs an x86_64 CPU and leave those entries as they are). For each: try it, measure it, then keep it, or drop
it and write down why, so the backlog shrinks to what's still open. New ideas found along the way are welcome. ISA
extensions count as performance work: measure them with representative workloads and implement new instructions through
to inline JIT code (not helper calls) where it makes sense; no half-implemented features. An idea that doesn't pan out,
or that the platform doesn't allow, is a finding for the REPORT and the docs, not a backlog item: the backlog holds
only doable to-dos.

## How the track is worked

**The session is a supervisor.** It runs **one subagent at a time** (general-purpose), in the **main checkout** (no
worktrees: the supervisor works alone on the machine), each with **one entry** of the queue below. It waits for the
subagent to finish before starting the next, so A/Bs and CI runs alone. The user is often away: work through the
loops without check-ins, settle choices by measurement, and ask only what can't be measured.

**A loop's brief** (the subagent knows only what's in it; write it fresh each time, neutral, never the supervisor's
theory of the answer):
- Read CLAUDE.md first and follow it exactly (bounded runs with `timeout`, Mac runs bounded on the Mac side too:
  `bench/run-mac.sh`'s `MAC_TIMEOUT`; memory caps via `systemd-run` on every node and cargo run; CI scripts alone in
  the background and waited on **inside its turn**, Monitor or the completion notification, never a hand-back while
  waiting; no self-matching `pkill`). Then this file, docs/benchmarking.md, docs/v8.md, and the docs page of the area.
- The entry, quoted with its issue's link, and the files it touches; anything new since it was written
  that bears on it (e.g. a later loop's change that could interact).
- How to decide: counts from a diagnostic build first, bounding the gain before building; build only what the counts
  justify; if it needs a redesign out of proportion to the measured gain, stop and write the finding.
- The measurement rules (below), the correctness rules (below), and the finish (below).
- The reply: a short report with the counts, what was built or why not, the numbers (medians, rounds), memory, tests
  and planted bugs, CI results, the commit hash.

**Measurement** (docs/benchmarking.md; bench/interp/REPORT.md "The block interpreter on the Mac, loops 1-5"):
- Rank on the **Mac** (the VM distorts code size and bounds checks). Tiers, so no one decision takes 70 minutes:
  1. counts from a diagnostic build, wherever they can decide;
  2. `bench/ab-mac.sh <outdir> base=<core.wasm> new=<core.wasm>` (docs/benchmarking.md "The paired A/B"; in the
     background, alone; it stops by itself with a verdict to ±0.5%, at 12 pairs at most): on `node`, its default, to
     rank the change for the browser (4-10 min), with a short multi-vCPU measure beside it (the parallel boots, until
     the paired command has a multi-vCPU workload); several arms in one run when a row has variants; `AA=1` when a
     result looks like noise; plus `jit_fp_mips` (`bench/interp/ab-mac.sh`) when FP is touched. `WORKLOADS=user,boot`
     (the one-vCPU gates) comes last, after tier 3, only for the arm about to be kept (a gate-only win keeps
     nothing; docs/benchmarking.md "Screening an A/B"). Read time: the renderer's cycles and instructions are all its
     threads' and have pointed the wrong way;
  3. Firefox's pages session on the Mac (`bench/gpu/ab-mac.sh`, docs/benchmarking.md "Starting from a snapshot";
     ~4 min a session, `PAGES=wiki,mdn` under 2; from `target/snapbench/pages.waarm64snap`, which
     `bench/gpu/warm-snapshots.sh firefox` makes again when the machine's state layout changes) to confirm what
     passed tier 2, and for what tier 2 can't see: parallel SMP, the run loop, cache flushes; `@<tree>` for a base
     of another ABI.
- The paired command's verdict is the rule for tier 2 (`LOWER`/`HIGHER`: a difference; `same`: within ±0.5%). On
  the pages session a difference counts past ~1% when the arms' rounds don't overlap; **alternate which arm runs
  first** there: the session's first boot is an outlier either way (loop 25).
- Track the compile-side counters too (`emitNs`, `compileNs`, wasm bytes): an emitter's bookkeeping can cost the
  gates without changing the code (loop 24's eager table, +12 ms `emitNs`).
- `bench/gpu/mac-leftovers.sh` after every Mac run (`--kill` allowed); a killed run can leave its node harness behind:
  find it with `ps`, kill it by PID.
- A loop creates no new directory on the Mac (or removes it at its end), and after its Mac runs the disk report of
  `bench/gpu/mac-leftovers.sh` shows no per-run output left (docs/devenv.md "The Mac host").
- Check each arm by a changed function's size (`tools/wasm-sizes.ts`), not `cmp`. `../waarm64-base` (a detached side
  checkout for base arms) shares `target/`: touch a core source after building there.
- State the memory cost next to every speedup; ask the user before anything past a few tens of MiB.
- A micro-op entry (one device read, one instruction form) is judged by its own micro-benchmark, before and after, with
  the gate screen only showing no regression (loop 21's MMIO).
- Feature A/Bs: `SCRIPT=../imgdecode/codecs.ts ROUNDS=3 MAC_TIMEOUT=2700 bench/gpu/sway-mac.sh <feature>,<mode>
  target/arch/desktop.qcow2 <name>` (modes `codecs`, `kernels`, `fp16k`, `bf16k`).

**Batching** (the user, 2026-11-24): rows that start with a count on the same workloads share one diagnostic core
and one pass of those workloads (one run each: counts need no rounds), and their loop reports a bound a row; a row
under the floor closes as a finding there, with no A/B. A/Bs are for what the counts leave standing, several arms in
one paired run. One push tier (`ci.sh` and the topic scripts) for a batch of kept changes, targeted tests while
iterating; a loop that changes only docs, REPORTs and results needs none. Before a long run, check the REPORTs for a
number that already answers it.

**Correctness:** new behavior gets a test at the cheapest layer (bare-metal tests in tests/baremetal/ for JIT and MMU
paths; golden corpus for instruction semantics); each new rule gets a planted bug that a test must catch, then the
source is restored and the wasm rebuilt. `cargo fmt --all`, then `scripts/ci.sh`, plus the topic scripts for what the
change touches: `ci-jit.sh` for the JIT, `ci-fp.sh` for floating point, `ci-debian.sh` for devices and guest-visible
changes, `ci-usb.sh` for USB and device-exit paths (a device-exit bug was caught only by its testusb). `interp::block::hot`
makes no calls (tests/core-wasm.test.ts). Step counts (tests/steps.txt) move only for a guest-visible change,
pre-approved for performance, once, in its commit.

**The finish of a loop** (the subagent does it, code or no code): a REPORT entry "PERF loop N" with its results JSON
committed behind it; the docs page describing what exists (and the finding, so it isn't re-discovered); its issue
closed (`Fixes #n` in the commit) or reduced to a concrete doable follow-up (`node tools/issue.ts edit`, docs/issues.md); this file's queue row and state updated; `git fetch` and
rebase onto origin/main, commit, push to origin main.

**The supervisor between loops:**
- Check the report against the repo (`git log`, the pushed commit, `git status` clean), and `ps` for leftovers
  (stray `tail -F`/`ugrep` watchers outlive subagents).
- Triage: a kept change within the floor is fine when the counts bounded it there and it's small and tested; say so to
  the user. A loop's consistent small slowdown in every round is noted; if loops stack them, run a cumulative A/B
  (loop 25 did 21-24).
- **Out-of-context reviews**: after a loop that adds a subsystem or a new state form (loop 21's device path, loop 23's
  scalar shadows), and otherwise every ~3 loops: a fresh agent with only the area and "find real defects", never the
  loop's theories; it works statically (another job may use the machine), writes ranked findings to
  `review/<area>.md` on a `review/<area>` branch through a scratch worktree it removes. The next loop fixes them,
  each with its confirming test failing first, and deletes the branch on origin.
- A flaky test found by a loop's CI is fixed (wait on the condition, not a fixed time), not filed; `ci.sh` must pass.
- Small supervisor fixes (a flake, wording) are done directly, with their CI.
- Never edit or commit in the checkout while a subagent works there (a commit would sweep its unfinished edits):
  queue the user's small requests and do them between loops.

**The user's other requests mid-track** (they come in while loops run):
- **Merging a remote branch** (`claude/…`, from the user's cloud sessions): wait for the running loop to finish; read
  its log and diff; `git merge --no-edit origin/<branch>`; check that merged changes agree with each other (two
  branches fixing the same behavior can leave docs describing each other's old state); run the CI scripts the
  branch's author names plus what CLAUDE.md requires for what it touches, combined once for all branches merged
  together, one at a time; push only when all pass.
- **A bug to fix before the next loop**: a subagent of its own with the user's report quoted exactly (by-eye numbers
  marked as such), the commit that fixed it before if any, and "find the cause, don't assume it's in our code".
- **Waiting for another session to go idle**: `~/.claude/sessions/<pid>.json`'s `status` (`idle` vs `busy`/`shell`);
  its MCP servers stay as child processes for the session's life, so count only shells and tool runs. A watcher logs
  what it waits on at each check; one that demanded zero children cost a night.

## Preemption without the budget (done, loops 30-35)

The user's block of 2026-11-16: parallel SMP's compiled code without the step budget, polling a per-vCPU stop word.
Done; what exists is in docs/jit.md "Preemption (parallel SMP's polled code)", docs/platform.md "Parallel SMP" and
docs/abi.md "PERF: the stop word", the decision in docs/decisions.md "JIT", the numbers in bench/boot/REPORT.md "PERF
loop 30" to "PERF loop 35" (Firefox's pages session −4.7%, busy MIPS +3.4%, DSB waits −83%). What still binds PERF
loops that touch it: deterministic and realtime round-robin keep the counted code byte for byte and
`tests/steps.txt` doesn't move (if something moves it, stop and ask); a loop that changes compiled code gives the x64
static counts (`bench/jit/codestats.ts`) beside the Mac's; the spin tests and the polled differential test
(`scripts/ci-jit.sh`) cover a new poll point or setter, each with its planted bug. Its follow-up, `acc`'s
replacement, was built in loop 55 and reverted in loop 57 (docs/jit.md "Tried and lost: polled code without `acc`").

## State (2026-11-29, after loop 115)

**The track resumed 2026-11-28 (paused after loop 86).** Loops 88-90: round-robin's chunk ends (row 22), the three
sweeps closed by their counts (row 23), the review of loop 88 fixed (bench/boot/REPORT.md "PERF loop 88" to "PERF loop
90"). Loop 91 did row 24 (bench/gpu/REPORT.md "PERF loop 91"): virgl's joins, the import read ahead, the checksum, the
poll. Loop 92 closed row 25 by its counts, nothing built (bench/boot/REPORT.md "PERF loop 92"). The queue was refilled after loop 92 (rows 26-34). Loop 93 fixed the review of loop 91 (row 26; bench/gpu/REPORT.md "PERF loop 93": four low findings, all held). Loop 94 did row 27 (bench/boot/REPORT.md "PERF loop 94"): the settling emissions emit only the members whose entry states changed, modules byte for byte the same, `emitNs` −11% on `node` (its commit passed `ci.sh` and `ci-jit.sh`). Loop 95 closed row 28 by its counts, nothing built (bench/boot/REPORT.md "PERF loop 95"; #315 closed). Loop 96 fixed the review of loop 94's emission (bench/boot/REPORT.md "PERF loop 96"): real kernel regions through the debug checks natively, the unfit-edge fallback in release, the prologue's `bad`, `redo`'s doc; modules byte for byte the same. Loop 97 closed row 29 by its counts, nothing built (bench/boot/REPORT.md "PERF loop 97"; #316 closed). Loop 98 did row 30 (bench/boot/REPORT.md "PERF loop 98"; #134 closed): an idle vCPU stops polling after 8 idles in a row a poll didn't end (web/idle-wait.ts `pollRule`, `?vmiss=`), an idle guest's host CPU −1.1 points, the pages session's renderer CPU −1.2%, hand-offs as fast (web/ only; its commit passed `ci.sh`, `ci-jit.sh` and `ci-debian.sh`). Loop 99 did row 31 (bench/boot/REPORT.md "PERF loop 99"; #209, #210, #211 closed): a snapshot's load reads the file once (the memories made ahead, `readSnapshot`'s `ram`), eight pieces ahead, a piece waiting for any worker, the BLOB frames unpacked on the pool; a save's BLOB and DISK frames as the pool's `bytes` jobs. The desktop's load 1,012 → 639 ms (Mac 796 → 466), its pause 898 → 790; web/ only, the state layout unchanged (`pages.waarm64snap` still loads). `bench/snapz/probe.ts` takes `DIST=<dir>` (a build; `MODE=transient`). Its commit passed `ci.sh`, `ci-machines.sh`, `ci-debian.sh` and `ci-graphics.sh`. Loop 100 fixed the review of loop 98's idle wait (bench/boot/REPORT.md "PERF loop 100"; five findings, all held): an off vCPU leaves the device and RX signals to the on ones, a vCPU leaving the core with maintenance queued wakes the DSB waiters, TX_FULL waits on the TX ring's tail (the drain notifies it), and the poll rule counts a catch only when a poll ended the idle (unpolled: woken within the poll's length) and probes one idle in 16 once stopped; the hand-offs, the idle guest and the parallel boots unchanged, the pages session's instructions −2%. Its commit passed `ci.sh`, `ci-jit.sh`, `ci-debian.sh` and `ci-usb.sh`. Loop 101 fixed the review of loop 99's snapshot load and save (bench/boot/REPORT.md "PERF loop 101"; four findings, all held): a save pool's ending close leaves its workers to the thread's end (it had terminated them since ee143186), a refused pass's pieces still out are given up rather than redone on the machine worker, the one pass's own refusals wait for the frames before them, a BLOB chunk twice is refused, and neither `bootVm` nor the worker's start keeps the restore for the machine's life; the load and the pause unchanged (three alternated sets). Its commit passed `ci.sh`, `ci-machines.sh` and `ci-debian.sh`. Loop 102 did row 32 (bench/remote-disk/REPORT.md "PERF loop 102"; #28, #29 closed): the remote disk's prefetch goes to its ceiling (128) once the guest has read 16 blocks of its list, over the store (the desktop's first boot at 47 ms and 20 MB/s 65.3 → 61.6 s, the menu's bytes unchanged), and stays at 16 without the store (90.4 → 78.4 s, 906 → 684 MiB); the widening rule is gone. web/blockcache.ts only; the Desktop Demo is served locally from `target/images/remote/desktop` (a link to `target/disks/desktop`). Its commit passed `ci.sh`, `ci-machines.sh` and `ci-debian.sh`. Loop 103 closed row 33 by its counts, nothing built (bench/boot/REPORT.md "PERF loop 103"; #272, #264, #266 closed): pointer events' nested arrays kept (`bench/io/pointer.ts`), the agent's restarts and the clipboard's copies and dropped answers under the floor, the dropped answer no defect. Loop 104 did row 34 (bench/gpu/REPORT.md "PERF loop 104"; #56, #46 closed): the flush pacing answers 75 a second (`PACE_HZ`, `?gpu=pace<N>`), since a desktop guest on its own vblank had every flush held and its queue full up to 112 ms a second at 60; the pages session's times unchanged, a flooding console still held. #46 a finding: on the Mac a hardware frame's fences wait 0.84-0.90 ms against 0.18-0.20, nothing dropped, the read-back not avoidable exactly. web/ only; its commit passed `ci.sh`, `ci-graphics.sh` and `ci-debian.sh`. The queue was refilled after loop 104 (rows 35-38). Loop 105 fixed the review of loop 102's block cache (bench/remote-disk/REPORT.md "PERF loop 105"; nine findings, all held): the prefetch's place is the count of list blocks read and no trace runs on a restore, a whole file's ranges must carry the HEAD's validator, the store's key has its block size, `close` aborts the fetches, short slots are forgotten, the stats count what was held, a waited-on prefetch fetch goes with the guest's, the surface reads what's kept directly, the FIFO's next slot is kept; loop 102's numbers stand, its kept arm 61.0 → 61.4 s (rounds overlapping, the same). Its commit passed `ci.sh`, `ci-debian.sh` and `ci-machines.sh`. Loop 106 re-tested the stranded worker (row 36; bench/boot/REPORT.md "PERF loop 106"; #214 closed as not reproducing here): runs of 8 loads, Debian and the desktop guest, 5dc048d0's web/ and today's, 0 of 8 stranded in each of the four, the base included, so loop 101's fix isn't confirmed or refuted here (the strandings were the cloud's Chrome for Testing 158); docs and results only. Loop 107 did row 37 (bench/boot/REPORT.md "PERF loop 107"; #279 fixed, #286 open): #279 was Chromium (155) dropping a collected Storage Bucket's call in flight, the cache test's `getDirectory()` never settling (5 of 160 runs before, 0 of 380 after), now held until given (web/diskcache.ts `directoryOf`) with a GC test; #286 not reproduced in 132 runs (three and six at a time, busy loops), its target-level calls now noted. Its commit passed `ci.sh` and `ci-machines.sh`. Loop 108 did row 38 (bench/boot/REPORT.md "PERF loop 108"; #169 closed): the page tests on the build measured under the floor (~1.5% of `ci.sh`: 61 of the 92 server files need in-page imports or harness pages), and one dev server a run built instead (`tests/dev-server.ts`, the global setup of `ci.sh`, `ci-fast.sh` and `npm test`), `ci.sh` 747/738 → 706/702 s and its peak 8.9-9.1 → 7.6-7.7 GiB, every test still on the dev server; its commit passed `ci.sh` (the tier its areas name). Loop 109 fixed the second review of the block cache (bench/remote-disk/REPORT.md "PERF loop 109"; seven findings, six held and one in part): a partial write whose remote base can't be read no longer empties the stores as "storage full", a guest's read after a failed prefetch fetch fetches itself, a manifest's unsound `prefetch` is dropped, the stats count a read once, reads past the cache abort at close, dropped map entries are flushed at the opening, and a second disk of one image or a Clear during an opening no longer waits out the lock; no prefetch change on the measured path, loop 105's numbers stand. Its commit passed `ci.sh`, `ci-debian.sh` and `ci-machines.sh`. Loop 110 fixed the review of loop 108's shared dev server (bench/boot/REPORT.md "PERF loop 110"; four findings, three held, one answered): no error overlay in mode `test`, a read error under `target/` fails its own request instead of hanging it in the runner, and `WAARM64_DEV_SERVER` carries its root so another checkout's `startServer()` starts its own; the mixed modules of a tree edited mid-run answered (CI runs in a tree nobody edits); `ci.sh` 717 s, peak 7.4 GiB, loop 108's gain kept. Its commit passed `ci.sh` and `ci-fast.sh`. Loop 111 did row 40 (bench/boot/REPORT.md "PERF loop 111"): Firefox's pages session attributed again on today's tree, the split as loop 54's within ~2 points (TurboFan 45.4%, the interpreter 18.0% for 3.5% of the steps, entries 11.2%), row 41's helpers counted (23.2 M missed calls, ≤ ~0.8%) and rows 43-44 added; docs and results only. Loop 112 closed rows 41, 43, 44 and 42 by their counts, nothing built (bench/boot/REPORT.md "PERF loop 112"): the fillable misses 0.4-0.8%, the span calls crossing a page 87% of them but ≤1.2% and only 7% host-contiguous, no dispatcher part past ~1% split out, FEAT_HAFDBS ~0.3% (110 K access-flag faults at ~2.3 K steps, 338 writable-clean write faults); docs and results only. Loop 113 closed row 45 by its counts, nothing built (bench/boot/REPORT.md "PERF loop 113"): 92% of the pages session's interpreted steps run at blocks below the threshold (~72% never reaching it, lukewarm EL0 code a compile at ~14 µs a block can't pay back), every other state ≤0.55%; docs and results only. Loop 114 closed row 46 by its counts, nothing built (bench/interp/REPORT.md "PERF loop 114"): the interpreter's 18.0% split (`hot` 14.6%, its entry and exit ~1.8%, decoding 1.44%, slots 0.85%), no part but the handlers past ~1%, the 4-5× a dispatch against `dec_mips` the blocks' coldness (half the steps at blocks last entered >16 K steps before); docs and results only. Loop 115 closed row 47 by its counts, nothing built (bench/boot/REPORT.md "PERF loop 115"): compiled lukewarm code (a 1-in-8 sample of EL0 blocks compiled alone at 20 dispatches) costs 15-26 ns a step against the interpreter's 11.8, and V8's lazy Liftoff compile ~40 µs a block besides our ~15-18, so no cheap compile tier through V8 pays; docs and results only.

**The rule since 2026-11-24 (the user): spend as little time in benchmarks and CI as the answers allow
("Batching", above).** Loop 75's notes still hold: `bench/boot/results/perf75/diag.patch` applies to 3a08fdf3; loop
67's warm-up is not landed (local branches `perf67-warmup`, `perf-smp-warm`, unpushed); `../waarm64-base` is detached
at 545bf283. Loop 83's `diag.patch` (wake tallies) applies to 0c7707e7. Loop 85 did row 20 (bench/boot/REPORT.md
"PERF loop 85"): the 3D read-back reads levels straight into the saved bytes (the desktop's pause −12%), one HEAD a
remote disk a start, the start message no longer waits for the GPU worker (under the floor on the dev server: the
machine worker's own module load ran beside it). Its marks: `bench/boot/results/perf85/diag-new.py` (today's start).
The snapshot probe runs on the Mac too (`bench/snapz/probe-mac.sh`; `pages.waarm64snap` loads with 3D off there, its
caps being SwiftShader's), and the read-back alone on both (`bench/snapz/readback.ts`, `readback-mac.sh`).
Loop 86 fixed the out-of-context review of loop 84 (bench/io/REPORT.md "PERF loop 86"). `target/snapbench/pages.waarm64snap` loads into the current state layout;
`target/archarm/desktop.qcow2` is ab-mac.sh's default disk. The ABI is 74.

What every loop kept, dropped and found is in its REPORT entry (bench/boot/REPORT.md "PERF loop 36" to "PERF loop
66" for this session) and the docs pages it names; the out-of-context reviews (after loops 8, 19, 21, 23, 28, 32, 34,
36, 42, 47, 50, 55, 58, 71, 73, 74, 76, 77, 78, 79, 80, 82, 84, 88, 91, 94, 98, 99, 102, 105 (the block cache's second) and 108) were fixed in loops 9, 20, 22, 24, 29, 33, 35, 37, 43, 48, 56, 60, 72,
75, 77, 78, 80, 81, 82, 84, 86, 90, 93, 96, 100, 101, 105, 109 and 110 (50's: comments only), 73's in its own commit while paused. Built but off by default (measured slower): I8MM, FCMA,
FP16, FHM, BF16. The ABI is 74.

## Still open (the queue: the first is next; by expected gain, highest first)

Refilled by the supervisor on 2026-11-23 (after loop 63) from the backlog (now issues), from four static surveys of the code
(the JIT, the core outside its emitters, the host's devices and workers, the tunables and the old verdicts) and from
the user's two prompts: measurements taken against an earlier design may not hold, and constants nobody swept may be
worth as much as `block::REGION` 16 → 64 was (0793f714, 2026-11-22: the gates 4-5% faster, no memory). What bears on
every row:
- **Every count and A/B up to loop 57 was taken with 16-block regions**, and the compile policy's constants were last
  swept in the dev VM in October. A row marked *sweep* is a constant's A/B on the Mac (the gates, the parallel boots
  `smp_alpine_jit` and `smp_user_jit_4`, one pages session; `bench/boot/results/region64/gates2.sh` and its
  `pages-ab.sh`, `summary.py`), watching `planNs`, `emitNs`, the wasm's bytes, modules, flushes and RSS. A row marked
  *re-count* runs an old diagnostic on today's tree before anything is built.
- The rows are the surveys' reading of the code, nothing run: each row's figures are a bound to check, its count
  comes first, and a count that leaves a row under the floor closes it as a finding (the REPORT, the docs).
- A row from the backlog names its entry (now an issue: search for it with `node tools/issue.ts search`); the others have none (their finish writes the docs and the REPORT only).
- Rows 3-4 changed which blocks a region gets (on regions of 64 blocks: loop 64; batches of 50K steps: loop 65; `REGION_AFTER` 1000: loop 66): run them one at a time, each on the last one's winner; the compile threshold was re-checked after them (loop 69:
  1000/2000 stays).

Refilled on 2026-11-28 (after loop 109) from the review of loop 108's shared dev server and a static survey of the
code (the core outside the emitters, the host's I/O, start-up, memory, the ISA); each row's figures are the survey's
reading of the code and the REPORTs, nothing run: a bound to check, its count first.
Re-ranked after loop 111 by its fresh attribution of the pages session (bench/boot/REPORT.md "PERF loop 111"; the
shares since are today's, not loop 54's): rows 41, 43, 44 and 42 in that order, rows 41 and 44 sharing one diagnostic core.

Refilled after loop 112 (rows 41-44 closed by their counts) from loop 111's attribution: the block interpreter is the
largest share outside compiled code.

(Empty since loop 115.)

**Paused after loop 115 (2026-11-29), for the user, the queue empty.** The surveys, the issues and loops 111-115's
counts leave no doable row past the floor. Loop 115 closed the last lead, a compile tier cheap enough for lukewarm code
(loops 113-114: ~2.44 G of the pages session's 3.38 G interpreted steps at blocks run 17-271 times, cold in the host's
caches): compiled, that code costs 15-26 ns a step, more than the interpreter's 11.8, its code being cold where the
interpreter's is only its data, and V8's lazy Liftoff compile is ~40 µs a block before our emission, so no emitter's
speed makes it pay (bench/boot/REPORT.md "PERF loop 115"). What's next is the user's call.

Not queued: Vulkan's (the VK4 track's, several on NVIDIA), `needs-human` ones (#5, #73-#75, #132, #185), #13 (only if
FP16 is advertised), #6 (only if a debugged program's speed matters), the page's and demos' (#144, #157, #163, #191,
#192, #194: product calls or deploys), #30 (hosted images), #60 (only if transcoding matters), #78 (Venus's), and the larger designs (#175, #212, #222, #246,
#33).

Swept, measured or counted on the Mac recently, not to redo: compiled lukewarm code (loop 115, the pages session, a 1-in-8 sample of EL0 keys compiled alone at 20 dispatches, in modules of 64, unlinked, until today's threshold took them: 79,455 blocks, 637 B of wasm and 2.58 KB of Liftoff code each, 0.23-0.39 G steps at 15-26 ns a step, the first instruction ~40 ns an entry, against the interpreter's 11.8; ours ~15-18 µs a block, V8's lazy Liftoff ~40 µs, 16 µs a KB of its code, TurboFan never; busy time +10.9%, normal compiled code 1.40 → 1.50 ns a step, Firefox's loads +16%, the renderer +0.85 GB), the block interpreter's own cost split (loop 114, the pages session: `hot` 14.6% at 9.6 ns a dispatch, 3.05 G dispatches, the memory handlers 4.7% at 8.6 ns, the chain step ~1.0-1.3% over 503 M chains, entry and exit with `jit::interpret` ~1.8% over 190 M `hot` calls (130 M STOP, 27 M NEXT, 22 M SLOW, 11 M SWITCH), decoding 1.44% at ~257 ns over 11.25 M decodes, 58% re-decodes after 12 arena clears (9.18 M keys dropped), slots 0.85% over 43 M `count_out` calls, 22 M slot misses in `hot`; half the steps at blocks last entered >16 K table steps before, a quarter >256 K), the interpreted steps by their block's state (loop 113, the pages session: below the threshold 92% of 3.38 G, ~2.44 G of them at blocks never reaching it, mostly EL0 run 17-271 times; a compiled block ~14 µs of emission, planning, install and worker, ~46 ns saved a dispatch, paying back after ~300; queued 87.5 M steps, a mean 46 ms wait, ≤0.55%; members with no function 78.5 M, ≤0.54%; inside an uncompiled block 72 M, ≤0.37%; inside a compiled one 13 M, ≤0.09%; the compile worker's delay 12.4 M, ≤0.07%; lock skips 11 M; another regime's key none), the slow arms and the dispatcher (loop 112: single-call misses 97% fillable, 21-29 M a session, 0.4-0.8%; span calls 87% across two adjacent pages in the TLB, 7% of the pairs host-contiguous; why the other single calls are made; `jit::steps` split by `#[inline(never)]`, no part past ~1%; EL0 aborts' steps to the ERET: access flag ~2.3 K, copy-on-write ~4.5 K, translation ~6 K), the pages session's attribution (loop 111: TurboFan 45.4%, the interpreter 18.0% at 10.6 ns a step, entries 11.2%, the dispatcher 4.7% at 31 ns a dispatch, helpers 4.1% at 51 ns an instruction, a helper's TLB miss and walk 72 ns; spans 96 ns a call, single helper calls 101 ns; aborts by fault status), the flush pacing and a hardware frame's fences (loop 104: Linux 7.2's flushes 16.15-17.09 ms apart p10-p90, every one held at a pace of 60, 0-3 a second at 75, the pages session's times the same; Debian 6.12's console flood 20-21/21-22/19 `dmesg` runs in 10 s at 60/75/unpaced; VideoToolbox's frames' fences 0.84-0.90 ms against software's 0.18-0.20, no drops, 24/60 frames a second, the pace no factor there), the host's small items (loop 103: a tablet's move ~4.0 µs from the listener to the guest's buffers nested, ~2.4 as a transferred flat `Int32Array`, the sender no cheaper, at ≤ one `pointermove` an animation frame ≤0.04% of a thread at 240 Hz; the agent restarts only after an abort or a kill, ~65 ms each, 0.05% of a vCPU at the unit's limit; `splice` saves only copies at 7-21 GB/s, ~0.1-0.2 ms a 1.58 MB paste; a dropped answer's ≤256 KiB already posted under `WINDOW`, the stale DATA dropped by id), the remote disk's prefetch window (loop 102, the local server at 47 ms and 20 MB/s: the ceiling from the start 58.4 s but ~50 MiB at the menu, past the menu 61.6, paced-widening 65.3; without the store 8/16/held-ahead bounds, 16 kept, a replay through the LRU in agreement; the rest without the store is memory's 256 MiB), a snapshot's load and save (loop 99: pieces 4/8/16 ahead, 8 kept, 16 no better; the BLOB frames on the pool only pay with the any-worker gate; a frame index not needed, the pass bound by the workers' RAM work; the start's worker modules 16-26 ms and the vCPU workers 17-18 on a build, 64-66 and 25-39 on the dev server; the 3D state's `load` not on the path to `running`; the preview server's HEAD reads a disk whole, ~380 ms for Debian's, a bench artifact), the idle poll's rules (loop 98: by the idle's deadline nothing separates the catches; streaks of 1-64 misses and "a catch within 1-100 ms" simulated on the pages session, the boots, an idle guest and the pingpong, `bench/boot/results/perf98/rules-out.txt`; 1 and 4 slow the pingpong in the dev VM, 8 kept; a wake-up through the wait is ~36 µs later than the poll's there, ~16 on the Mac), per-ASID stashes of nG TLB entries (loop 97: a strict stash, restored at the switch back, serves 38.5% of the pages session's nG refills, ≤1.16-1.26% of busy time before its copying, its TLBI-by-VA lookups and parallel SMP's drain before a restore; ≤0.36% on `smp`, ≤0.2% on the gates and `node`; uncapped 55%, ~4,400 entries a switch to restore; ASIDE1 of another ASID dropping the current one's entries ≤0.28%), the block ends at the system instructions (loop 95: the other MSRs, TLBI, DC, IC, YIELD/SEVL together 0.025-0.037 out-ends a 1000 steps on the gates, `node`, `smp` and the pages session, ≤0.33% of busy time at an exit's 130 ns, ≤0.18% not exiting anyway; CLREX, AT and the other SYS ops never ran), the regions that never settle (loop 94: 20-31% of the
regions of several blocks, 62-71% of the members emitted; 64-70% would settle in eight emissions, 90-96% in
sixteen, so fewer or more iterations change the code; the partial emissions cut 20-21% of the instructions emitted
and `emitNs` 9-11%, the rest of an emission being the region's fixed costs; kept), late-compiled successors, SP's guard and `refresh` (loop
92: jump-cache tails 3.3 a 1000 steps on the pages session, a reserved slot ≤0.6-1.9% and polled-only behind an ABI
change; SP's guard dropped outright −0.35% on `node`, a sound fold ~0.1-0.2% and needing a nonzero empty TLB tag;
`refresh`'s unchanged swaps 0.09%), the host's per-event costs (loop 91: virgl joins 15-171 a second on Firefox's pages, 76-100% of the upload bytes, now into a kept buffer; an import is of a `File`, never from a server, and reads ahead past 2 chunks gain nothing; the checksum and the poll's parse by their micro-benchmarks, bench/net/csum.ts and bench/io/poll.ts), `PRESSURE_KNEE`, `VCPU_YIELD_MS` and the table's
growth (loop 89, by counts: a knee of 0-1 is loop 69's declined 2000 on part of each workload, 3+ only touches a
session past 120 MiB live, 4-5 min into a real one, 98-99.5% compiled there, for ~90-170 MiB; a yield 5-25 µs, ≤ 10 a
second, the stalls already gone at 100 ms; the table's grows ~0.5 µs each, ≤ 4 ms a Firefox hour, pre-growing ~8 MiB
a vCPU), round-robin's chunk ends (loop 88: a full publication
~41 ns, ~0.5% of the gates alone and under the floor on the Mac; after the in-place completions the userspace gate's
0.72 M ends are the chunks' steps 0.34 M and the GIC's IAR/EOIR exits 0.34 M, two an IRQ), a key's glyph on each screen (loop 87: every virtio-gpu screen 26-29 ms, the simple framebuffer 35-37, VM and Mac; the 2D presenter's upper quartile ~8 ms over the GPU worker's on the Mac, not worth a device worker with animation frames), the start message's wait for the GPU worker (loop 85: hidden behind the machine worker's own module load on the dev server, −7 ms on the VM and −10 ms on the Mac's load once removed; a fresh browser's first WebGL2 context on the Mac's GPU 27-178 ms), device completions and host signals waking every vCPU (loop 83: ~300 empty `IDLE` exits a second on the pages session, ≤1.7% of a core, none in an idle guest; one taker or no poll after them not built), the idle poll's `SPIN_MS` 0/10/20/50/100 µs (loop 83: 20 kept, renderer CPU −2.8%; 0 slows futex hand-offs 2.5×; made adaptive in loop 98), virgl's GL calls a draw (loop 79: 79 before a draw, 80% repeats; the framebuffer's points and draw buffers, the vertex arrays and the uniforms now kept; the rest, global state ~0.5 µs a draw, left: bench/gpu/REPORT.md "PERF loop 79"), the blk path on a persistent profile (loop 76: `ORDERED`'s flushes, the copies, the bulk writes), probes a region's earlier block already made, the translation memo and X registers sharing locals at 64 blocks (loop 75: closed under the floor), what entries cost a loop through another page (loop 75: ≤ 0.2%), entries at every member of the head's page and the helper's one decode (loop 74: kept; left without entries: loop regions' members and other pages', ~0.3% of the page at most), the jump cache's size (loop 73: `JC` 131,072 and 262,144), the sibling fill over another page's entry (loop 73: it thrashes a copy between two pages of one index), loop 72's closed counts (the transfer cache at 65,536 entries and a per-ASID generation, `TLB_ENTRIES` 32,768 and 65,536, a last-level table cache, a fill of the neighbour's PTE, `NG_SLOTS`, a longer TLBI queue, the interpreter under live host frames, the helper histogram: nothing to inline, FlagM never runs), the repeated last emission (loop 71: kept), XZR's write sink (kept) and one probe for an LdO/StO pair (loop 70), the compile threshold (loop 69: 500/1000 to 4000/8000), region sizes 16/32/64 and 96/128/256 (loop 64), the decoded blocks' budget and slots (loops 1, 38), the block map's constants (loop
41), the parallel chunk (loop 32), `BATCH_STEPS` (loop 65), `REGION_AFTER` (loop 66), the compile worker's warm-up (loops 67, 67b), `WARM` with `REPORT` (loop 68), the 320 MiB budget (loop 63), the idle wait's constants (loops 53, 58, 60), a
function's size as such (2026-11-05, loop 13), the dispatcher's entries and the signature check (loop 54), lazy NZCV
at a loop's head (loop 42), and the features off by default (I8MM, FCMA, FP16, FHM, BF16: host-op counts, which
nothing since has changed).

Left as they are: x86-only (DotProd/JSCVT tuning, `relaxed_trunc`), the OpenSSL MIDR (the user, 2026-11-10: keep
ours for now), bug watches (Firefox's first page, the lost Firefox process), parallel `make` (needs a harness), the
default vCPU count (settings, not a measurement), FEAT_FP16's scalar forms in the f32 shadows (only if FP16 is ever
advertised), CoreMark's gap (don't fit the design to it), Buildroot's warm-boot IQR (a check guest, not a target),
memory 2's accesses on a Vulkan machine past ~4.5 GiB (the user's call), Vulkan's entries (VK4's).
