# FIX: the bug and flake backlog — handover

This file is all a new session needs to carry on the track: how it's worked, where it stands, what's next. A session
given this file as its prompt is the track's supervisor: read CLAUDE.md, the kickoff and this file, then start the
next loop of the queue. The brief
and its scope: [FIX-KICKOFF.md](FIX-KICKOFF.md). What a loop did is in its commit and its issue's closing comment
(and, for a loop that measured something worth keeping, a REPORT entry "FIX loop N" in the area's `bench/*/REPORT.md`).

## How the track is worked

**The session is a supervisor.** It runs **one subagent at a time** (general-purpose), in the **main checkout** (no
worktrees), each with **one row** of the queue below. It waits for the subagent to finish before starting the next,
so CI runs and load tests run alone. Before loop 1 and between loops, check that no other session works on the
machine (`~/.claude/sessions/*.json`, `ps -eo pcpu,etime,args --sort=-pcpu | head`): PERF's, VK4's and CI's
supervisors work this way too, and two on one machine break each other's load-sensitive runs. The user is often
away: work through the loops without check-ins and ask only what the kickoff lists.

**A loop's brief** (the subagent knows only what's in it; written fresh each time, neutral: the issue's own words and
evidence, never the supervisor's theory of the cause):
- Read CLAUDE.md first and follow it exactly (bounded runs with `timeout`; memory caps via `systemd-run` on every
  node and cargo run; CI scripts alone in the background under their cap and waited on **inside its turn**, Monitor
  or the completion notification, never a hand-back while waiting; no self-matching `pkill`; no complex guests under
  the interpreter). Then this file, docs/testing.md ("Waiting in tests", "A test file that never ends", the change
  table), and the docs page of the area.
- The row's issue(s) by link, to be read in full with `node tools/issue.ts show N --comments`, and anything since it
  was filed that bears on it (a later commit in the same code: `git log -S`/`git log -- <path>`).
- How to work it:
  1. **Reproduce first**, at the cheapest layer that shows it: a unit or bare-metal test, then the test file alone,
     then the file under load (`stress-ng` is not installed: load is the CI script the issue names, or N copies of
     the test at once). For a flake, a bounded loop of runs that gives a failure rate (e.g. 40 runs, or the issue's
     "1 in N" × 3). Say how long each step should take before running it.
  2. **Find the cause, don't assume it's in our code** (Chromium, Playwright, the guest's kernel, the host's load
     are all candidates); a cause upstream gets an `upstream` issue with a minimal reproduction, and a workaround
     here only when it's sound and commented with that issue's link.
  3. **Fix the cause** with a test that fails before it and passes after (for a flake: the rate before and after,
     same runs, same load). No retry, skip or raised timeout that hides a cause nobody named (the kickoff's
     "Decisions taken").
  4. **Not reproduced** after the bounded attempt (~1 h): add what would name the cause next time, comment the
     attempt (runs, load, rate 0 of N, the commit), leave the issue open, or close it as not reproducing when the
     evidence is strong; the next row.
  5. A fix that needs a redesign out of proportion to the bug: stop, comment the finding and a concrete follow-up.
- The page's rules when the fix is on the page: docs/frontend-code.md, docs/copy.md, words from the catalog
  (docs/i18n.md), a screenshot of a changed UI in the reply.
- The finish (below), and the reply: a short report with the cause, the fix, the confirming test, the rates or runs,
  the CI results, the commit hash; and any new issue filed.

**The finish of a loop** (the subagent does it, code or no code): the docs page describing what exists (and the
finding, if it's one worth not re-discovering); the issue closed (`Fixes #n` in the commit) or commented and reduced
to a concrete follow-up (`node tools/issue.ts edit`/`comment`); this file's queue row removed and the state line
updated (the handover stays lean: no loop history here); `cargo fmt --all`; the push tier for what it touched
(`scripts/ci.sh` and the topic scripts of docs/testing.md's change table; a change to docs only needs none); `git fetch`
and rebase onto origin/main, commit, push to origin main.

**The supervisor between loops:**
- Check the report against the repo (`git log`, the pushed commit, `git status` clean, the issue's state), and `ps`
  for leftovers (stray watchers outlive subagents; `/tmp` leftovers on the tmpfs).
- **A flake that a loop's CI hits** goes to the front of the queue (it's this track's work), unless the loop's own
  change caused it, in which case the loop fixes it before its commit.
- **Out-of-context reviews** (CLAUDE.md, docs/testing.md "Out-of-context reviews"): every ~3 loops, of the areas the
  last loops touched: a fresh agent with only the area and "find real defects", working statically, findings on a
  `review/<area>` branch. Its findings become rows (each fix with its confirming test failing first) or issues.
- Small supervisor fixes (wording, a doc) are done directly, between loops, never while a subagent works in the
  checkout (a commit would sweep its unfinished edits).
- New Bug or Flake issues filed meanwhile (by other tracks or the user) are triaged into the queue by the same
  order: flakes, then the user's priorities, then by area.

**The user's other requests mid-track**: as in PERF-HANDOVER.md "The user's other requests mid-track" (merging a
`claude/…` branch after the running loop; a bug to fix before the next loop as its own subagent, the user's report
quoted exactly).

## State (2026-12-01)

Loops 1-78 done (closed: #290, #284, #285, #138, #327, #328, #286, #329, #202, #55, #287, #289, #332, #273, #154, #268, #337, #338, #299, #339, #145, #146, #147, #150, #164, #41, #342, #343, #344, #345, #346, #333, #153, #8, #10, #68, #108;
loops 8, 11, 14, 16-23, 25, 26, 28-33, 36, 37, 39, 41, 45-49, 51, 52, 55, 56, 57, 59, 60, 61, 62, 63, 64, 67, 68, 69, 71, 72 and 75 fixed review findings): each loop's commit and its issue's comment hold the detail. Review
branches with rows left below (deleted when their rows are done):
`review/device-errors-suspend-start`, `review/names-pause-suspend`, `review/sound-renew-overlay-asks`, `review/console-renew-save-mic`, `review/apk-renew-save-ram`, `review/intro-close-errors`, `review/crash-videodelay-spin`, `review/usb-lock-flush-spin`, `review/usb-locks-suspend-clock`, `review/usbworker-locks-x11`, `review/usbclose-x11-chromium`, `review/align-jithost-serial`, `review/faults-vkqueries-idle`. #334 and #335 (JIT-stress's spin variants barely run compiled code;
ci-jit.sh at ~711 s) are Measurements, outside the track's scope. Next review after loop 81. Next: loop 79, row 1.

## The queue (the first is next)

Ordered: the flakes (the ones `ci.sh` hits first), then the bugs by the user's priority (Medium before Low), then by
area so that rows of one area share a CI topic script and can share a push tier. Rows on one line are one loop
(small, same code). Each row names its issues only: their text is on GitHub.

**Flakes**: none queued.

**Bugs, Medium**
1. `review/faults-vkqueries-idle` finding 1, a regression of loop 77 (`query_count`'s occlusion-set cut ending a pass part that began with `begin_pass(r, 0)`: DONT_CARE attachments (depth, MSAA) discarded mid-pass, part 2 loading them).
2. `review/faults-vkqueries-idle` finding 2 (SwiftShader under Venus: allocations between 1 GiB − 256 and the advertised 1 GiB refused into a 4-byte placeholder answering `VK_SUCCESS`).

**Bugs, Low: the CPU and platform** (ci-jit.sh where the JIT is touched)
3. `review/faults-vkqueries-idle` findings 3 and 4 (the idle limit's error comparing two threads' clocks that drift ~0.6 s a minute; the liveness pairs written in an order a reader can catch half-done).
4. #349 `worker_installs` counting the vCPU's own compiles (a host ABI change: the user allows ABI bumps for bug fixes).
5. #201 a guest suspend aborted after the devices' suspend.

**Bugs, Low: devices, firmware, USB, clipboard, shares**
6. `review/usbclose-x11-chromium` findings 1, 2, 3 and 7 (the device worker answering `closed` at `CLOSE_MS` before its USB close (`DETACH_WAIT`) ends, the lock let go while it holds the device; an old session's release or close reaching a re-opened device after `deviceTurns`' 3 s; a device unplugged while opening taken as a quiet attach; `UsbLocks.take` with a claim looping without Web Locks).
7. #181 UEFI serial's keys (EDK2's terminal driver, the PL011's buffer, GRUB's timeout, the variable store; not #153's cause).
8. `review/usbworker-locks-x11` findings 5 and 6 (`Locks.take` taking a held lock as granted whatever its mode, so a folder served writable under a shared lock; folders' `take` re-check matching by folder id, not run).
9. `review/intro-close-errors` finding 5 (Add a USB device: a saved device whose attach failed, two headlines, and picking it again closing the dialog without attaching).
10. `review/console-renew-save-mic` finding 3 (the live microphone handing the guest audio from the pause).
11. `review/device-errors-suspend-start` finding 5 (the doorbell's served word using -1 as its failure marker).
12. #253 xHCI's Stop Endpoint race in realtime mode (ci-usb.sh).
13. #265 two compositors for one user: the agent's wayland socket; #317 LEASE through NetworkManager.
14. #141 a host folder grant Chromium never answers (bound the page's wait; Chromium's side is #303's).

**Bugs, Low: machines and disks** (ci-machines.sh)
15. The agent's build differing from `images/SHA256SUMS` in `ci.sh` since loop 62 (a change to `agent/src/x11_test.rs` only): find why a test-only source moves the guest's binary, and record the hash or make the build not depend on it.
16. `review/usb-lock-flush-spin` finding 6 (Suspend and open for a machine deleted meanwhile: the suspended machine shown off, its Resume lost; `saveSettings`' blind `off`).
17. `review/apk-renew-save-ram` findings 2, 3 and 4 (the Alpine package store: an unresolvable pin leaving a new dated snapshot, an interrupted snapshot's `.tmp` directory read as stored, a package the ISO has fetched from the mirror) and 5 (a record holding one overlay's owed renewal: a second template restore overwriting the first's).
18. #32 overlays identifying their base by path and size only.
19. #173 several file disks re-granted one prompt each, with #176 `?display=simple`'s orphaned snapshots.
20. #178 growing a disk's leftovers.
21. #189, #190 the disk surface: a ramdisk in another tab, a URL disk's stale validator.
22. #159 the Alpine demo's command-not-found hook (an image change: rebuild, no deploy).

**Bugs, Low: the network** (ci-net.sh)
23. `review/usb-locks-suspend-clock` finding 6 (the names agent asking a due proof only once the wall clock reached it, so a lagging wall clock delays an ask by its pass timer's 30 s or more).
24. `review/sound-renew-overlay-asks` findings 6 and 7 (a first lookup's queued share rounds sent after its reply or end; a sync run whose `get` answers were dropped for room counted good).
25. #336 a names test failing on seed 13, with `review/names-pause-suspend` findings N3-N8 (names past the store's bound never resolving for the own guest, forged share replies, a failed run sending `have`, call backs outliving `gone`, a refused sync left unanswered, `stop()` keeping `synced`, `seal_bare`'s heads).
26. #218 `isPrivateRoom` on a public ID shaped like a private one.
27. #225 with #235: several adapters' routes (IPv6 overlap, gone adapters' routes, two default routes).
28. #239, #240, #241, #243 Tailscale's subnet routes, IPv6-only tailnet, IPv6 extension headers, exit-node DNS.

**Bugs, Low: the page and graphics**
29. `review/align-jithost-serial` finding 4 (the serial terminal's refit held off for good while a guest asks for its cursor position more than once a second).
30. `review/crash-videodelay-spin` findings 4 and 5, with `review/usb-lock-flush-spin` findings 3, 4 and 5 (`webCodecsDecoder` keeping an array per decoded frame for its life; `delayedDecoder` dropping the pictures before an error; a codec's later errors unreported after one picture's write threw; `delayedDecoder` passing an error ahead of held pictures, and long delays giving up every picture; `chromium-flicker.ts`'s untimed frame sorted first, warm-up frames leaking in, the page probe silent at another width).
31. `review/intro-close-errors` findings 4, 6 and 7 (the introduction: `reboot` said powered off, the tour swallowing the first key or leaving a multibyte key's tail, IntroPath's button changing both label and `aria-pressed`).
32. #340 errors still shown with a cause as their headline after #164's audit (untriaged; its list of places).
33. #200 Back from a connection's page.
34. #39 llvmpipe compositors' stale frames; #61 H.264 from a non-IDR picture; #64 mpv's paused frames (ci-graphics.sh).

**Not queued** (the kickoff's scope): the `vulkan` issues (VK4), `needs-human` and `upstream` ones (#35, #40, #42,
#45, #47, #50, #172, #234, #303–#313, #321, #322, #341, #347, #348, #350, #351), the cloud-only #36 and #280, Firefox's #168, and #320 (test-only machines: its follow-up is on the issue, for triage).
