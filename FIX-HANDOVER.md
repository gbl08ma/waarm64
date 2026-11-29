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

## State (2026-11-29)

Loops 1-24 done (closed: #290, #284, #285, #138, #327, #328, #286, #329, #202, #55, #287, #289, #332, #273, #154, #268;
loops 8, 11, 14, 16-23 fixed review findings): each loop's commit and its issue's comment hold the detail. Review
branches with rows left below (deleted when their rows are done): `review/sound-ending-console`,
`review/resume-snapcopy-x11`, `review/names-jithost-suspend`, `review/device-errors-suspend-start`,
`review/names-pause-suspend` (after loop 24). #334 and #335 (JIT-stress's spin variants barely run compiled code;
ci-jit.sh at ~711 s) are Measurements, outside the track's scope. Next review after loop 27. Next: loop 25, row 1.

## The queue (the first is next)

Ordered: the flakes (the ones `ci.sh` hits first), then the bugs by the user's priority (Medium before Low), then by
area so that rows of one area share a CI topic script and can share a push tier. Rows on one line are one loop
(small, same code). Each row names its issues only: their text is on GitHub.

**Bugs, Medium**
1. `review/names-pause-suspend` findings P1, P2 and P5 (Snapshot and Suspend enabled before a restore is `recorded`, a pause in that window letting the guest run; Suspend's words naming a Start button; a save asked during a suspend told "A snapshot is being saved") (ci-machines.sh).
2. `review/names-pause-suspend` findings N1 and N2 (a first lookup's decision time set when its `dissent` is queued, not sent; a run ended by a partner's protocol breach counted ok) (ci-net.sh).
3. `review/sound-ending-console` findings 4-6, 9 and 10 (the sound path's lifecycle: no backend `close`, RAM written while paused, a credited take after a snapshot's drain, `resume()` during a pending pause, gaps placed at a hand-over) (ci-audio.sh).
4. `review/sound-ending-console` findings 7, 8 and 11 (the tests' console reader: a late end marker from an earlier command, a command swallowing the end line, bash's job notices in an answer).
5. #320 the page's own disk, Import changes and transient restores still filling in place.
6. #299 Alpine's package pins breaking when the live repository drops them.
7. #146, #147 the introduction's Pause and its shell by keyboard alone, with #145, #150 its small fixes; and the intro's guest worker swallowing a failed `vm.pause()` (`web/app/intro/guest-worker.ts`: shown paused while the guest runs on; loop 22's report), with `review/names-pause-suspend` findings P3 and P4 (a resume during a pause in flight; an introduction stopped while paused spawning workers after `close()`).
8. #164 the audit of thrown `MsgError`s that are only a cause.
9. #41 Chromium in the guest stepping back one frame on 3D (SwiftShader first; the Mac's GPU if it needs one).

**Bugs, Low: the tests**
10. `review/resume-snapcopy-x11` findings 3-5 (the agent's X11 harness: two processes racing for a display, `free()` removing a fresh lock, `start_with`'s directory before its guard, the stale-lock rule untested) and 6 (a native snapshot run's input points after a cut budget).
11. #333 the tests' Chromium runs leaving empty `org.chromium.Chromium.*url_fetcher*` directories in `/tmp`.

**Bugs, Low: the CPU and platform** (ci-jit.sh where the JIT is touched)
12. `review/names-jithost-suspend` findings 8, 9 and 10 (jit-host: an idle machine's modules never pruned, `gone` moving backwards on modules out of order, local compiles counted in `worker_installs`).
13. #8 alignment faults for Device memory (MMU off, DC ZVA), with #10 reserved AdvSIMD/FP encodings and FPEN 0.
14. #139 the parallel boot's only vCPU asleep in WFI 30 s with `vyield=1`.
15. #201 a guest suspend aborted after the devices' suspend.

**Bugs, Low: devices, firmware, USB, clipboard, shares**
16. `review/device-errors-suspend-start` finding 5 (the doorbell's served word using -1 as its failure marker).
17. #153 a serial login's lines written over in the boot's last seconds, with #181 UEFI serial's keys.
18. #253 xHCI's Stop Endpoint race in realtime mode (ci-usb.sh).
19. #265 two compositors for one user: the agent's wayland socket; #317 LEASE through NetworkManager.
20. #141 a host folder grant Chromium never answers (bound the page's wait; Chromium's side is #303's).

**Bugs, Low: machines and disks** (ci-machines.sh)
21. #32 overlays identifying their base by path and size only.
22. #173 several file disks re-granted one prompt each, with #176 `?display=simple`'s orphaned snapshots.
23. #178 growing a disk's leftovers.
24. #189, #190 the disk surface: a ramdisk in another tab, a URL disk's stale validator.
25. #159 the Alpine demo's command-not-found hook (an image change: rebuild, no deploy).

**Bugs, Low: the network** (ci-net.sh)
26. `review/names-pause-suspend` findings N3-N8 (names past the store's bound never resolving for the own guest, forged share replies, a failed run sending `have`, call backs outliving `gone`, a refused sync left unanswered, `stop()` keeping `synced`, `seal_bare`'s heads).
27. #218 `isPrivateRoom` on a public ID shaped like a private one.
28. #225 with #235: several adapters' routes (IPv6 overlap, gone adapters' routes, two default routes).
29. #239, #240, #241, #243 Tailscale's subnet routes, IPv6-only tailnet, IPv6 extension headers, exit-node DNS.

**Bugs, Low: the page and graphics**
30. #200 Back from a connection's page.
31. #39 llvmpipe compositors' stale frames; #61 H.264 from a non-IDR picture; #64 mpv's paused frames (ci-graphics.sh).

**Not queued** (the kickoff's scope): the `vulkan` issues (VK4), `needs-human` and `upstream` ones (#35, #40, #42,
#45, #47, #50, #172, #234, #303–#313, #321, #322), the cloud-only #36 and #280, Firefox's #168.
