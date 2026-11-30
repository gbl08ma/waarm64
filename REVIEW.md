# Static review: the tests' console reader, a machine's owed renewal, saving, sound across a pause

Reviewed on origin/main at 923a69c3, read-only (nothing was built or run). Findings are ranked by severity. Line numbers
are origin/main's. A finding marked "possible" relies on a failure the code doesn't rule out but that I couldn't show
happens.

## 1. A save made in a run without an agent erases the machine's owed renewal (medium)

`web/app/areas/agent-actions.ts:194` `owesRenew()` returns `!!this.#link?.owesRenew`: the debt as **the run's link** has it.
`web/app/areas/snapshot-actions.ts:138` (`#write`) and `:348` (`#suspend`) take that value as the save's `template` flag.
The debt itself belongs to the machine (`web/app/renew-owed.ts` `RenewOwed.owes()`, the record's `renewOwed`). When the run
has no link (the machine's agent is off: `web/app/run/config.ts:159`, `record.agent === false` or `?agent=0`), `begin(undefined)`
returns early, so nothing owes on the run and `owesRenew()` is false. The machine still owes.

Scenario: a template is restored into a stored machine (`renewOwed: true` written at `loaded`). The machine is turned Off
before the agent's RENEWED. The user turns its guest agent off and starts it, which boots it, still owing. They Suspend it
(or keep a snapshot of it), and the copy is flagged `template: false`. The resume (or the snapshot's restore) posts
`restored(false)`, and `RenewOwed.loaded()` runs `#set(key, false)`, which clears `renewOwed` in the record. Then they
turn the agent back on. No run ever sends RENEW again, so the template's machine id, random seed and SSH host keys stay
for good. This is the outcome the debt is there to prevent ("The debt is the machine's, not the run's").

A fix could flag a save from `RenewOwed.owes()` (or from the link's debt or'd with it).

Test: in `tests/agent.test.ts`, use `RenewOwed` with a mark that reads `true`. Call `begin(undefined)`, then build an
`AgentActions` with that `RenewOwed` and no link. Its `owesRenew()` (the save's flag) should be true, and today it's
false. A page test could do the same with Buildroot and `?agent=0` (tests/page-template-renew.test.ts's rig).

## 2. A save that fails after the machine stopped by itself says "The machine is still running" (medium-low, wrong words)

In `web/app/areas/snapshot-actions.ts:185-189`, `#failed` checks only `r.live()`. The Suspend error path at `:357-366`
does the same (`if (r.live())`). A run that ended by itself (the guest powered off, the worker crashed or failed)
**stays the page's run until the next stop** (`web/app/run/runner.ts` `ended`'s comment), so `r.live()` is still true.
`#saved` (`:168`) also checks `isLive(power.state)`; these two paths don't.

Scenario: the user presses Snapshot (to a file, or kept) or Suspend while the guest is shutting down, for example
seconds after typing `poweroff`. The save waits in `#dropCaches` (up to `DROP_WAIT_MS` = 15 s) or in its pause, and the
guest reaches power-off meanwhile. The worker says `off`, `ended` closes the run, and the job fails (`failJobs` / the
worker's `snapshot-error`). `#failed` then calls `messages.setState(power.state)`, which replaces the `off` state's
message and actions with a bare one. Next it notifies "…  The machine is still running, and no file was saved."
(`snapshots:snapshot-actions.runsOn.noFile` / `.nothingKept`; for Suspend, `machine:snapshot-actions.runsOn`) while the
machine is off. The Suspend path also calls `syncClock()`, which does nothing there.

Test: a unit test of `SnapshotActions` with a fake `Run` (`live()` true) and `power.state = 'off'` set before the
job's `error`. It should notify no `runsOn` words and not call `setState` over the stopped state.

## 3. The live microphone hands the guest audio from the pause, up to a buffer at once (low-medium)

In `web/snd-realtime.ts:616-620`, `micSource.hold(false)` restarts only the **clock's** count (`[before, startedAt]`). During a
pause the page's `waarm64-mic` worklet goes on filling the ring (nothing stops it: `RUN` stays 1), and `pump`'s live
branch (`:556-576`) completes nothing while `bound` is paused. At the first pump after the resume, `behind` is
`min(pause, ring)` worth of frames. The clamp `r = w - bufferFrames` (`:560`) keeps the **last buffer recorded during
the pause**, and the loop completes messages from it straight away, as many as `completionBound` lets through (a buffer
less a period). A switch to live drops what the ring held as stale (`:552`, `READ := WRITE`), but a resume doesn't.
docs/audio.md says "the microphone's own clock is held through a pause too (it restarts at the resume)", and the
function's comment says "so neither side makes a burst". The live side does make one.

Scenario: `arecord` runs with the microphone live and a 500 ms buffer, and a snapshot pauses the VM for 2 s. After the
resume the guest gets up to about 400 ms of audio recorded while it was paused, delivered in one burst, instead of
audio from the resume on.

Test: `micSource` with `now`, `schedule: false`, a ring whose `QUANTA` moves (live). `record` a few periods, call
`hold(true)`, write 2 s of frames into the ring while advancing `now`, then `hold(false)` and `pump`. It should
complete no message from frames written while held, nor more than the clock's worth right after the resume.

## 4. A Suspend that fails while closing the machine says it runs on (low, possible)

In `web/app/worker-snapshot.ts:364-371`, once `closing = true`, a rejection from `await r.close()` (`shutdown`:
`v.close()`, whose `devices.close` is the device worker's, plus `keepFlash`) lands in the `catch`. The machine is neither
resumed nor released, which is right because its vCPUs are closed. But the code posts `snapshot-error` with
`machine:worker-snapshot.suspend.failed` ("Couldn't suspend the machine", whose note says it runs on). The page's Suspend
error path (`snapshot-actions.ts:357-366`) then clears `saving`/`paused`, releases the input, syncs the clock and says
"The machine is still running." No state message follows (no `suspended`, no `off`), so the page shows a running
machine whose vCPUs are gone. `closed` is memoized as a rejected promise, so a later Stop's `await shutdown(v)` in the
worker's `stop` handler throws inside its IIFE and `stopped` is never posted. The page then waits out its close
timeout. The suspended copy, written and closed, stays beside the overlays. I couldn't find a path that makes
`v.close` reject today, hence "possible".

Test: a worker-level test with a `Running` whose `close` rejects. It should post a stopped state (or a failure that
doesn't say the machine runs on), and a following `stop` should still post `stopped`.

## 5. A restore that posts `restored` and then boots instead keeps the restore's debt on the run (low)

In `web/app/renew-owed.ts:52-55`, `restored(template, link)` sets **the link's** debt at once (`link?.renew(template)`) and
makes it the machine's only at `loaded`. In `web/app/worker.ts:238`/`:255`, a suspended copy whose `bootVm` fails after
`fromSnapshot` posted `restored` boots instead, in the same run with the same link, and `loaded` never comes. If that
copy was `template: false` while the machine owes, the fallback boot neither sends RENEW nor flags this run's saves
(`owesRenew()` false), and a snapshot kept in it then clears the debt at its restore (as in finding 1). Getting a
`template: false` copy of a machine that owes needs finding 1 or a failed record write, so this mostly amplifies
finding 1. A fix could have the `state: 'booting'` that follows set the link back from `owes()`, or apply the
`restored` debt to the link only at `loaded`.

Test: in `tests/agent.test.ts`, make the mark owe, then call `begin(link)`, `restored(false, link)` and a second
`begin`-less boot, and expect `link.owesRenew` to be true.

## 6. RENEWED that reports failures still ends the debt (low; maybe by design)

In `web/app/agent-renew.ts:34-38`, `done()` clears `owes` and calls `onRenewed` whatever RENEWED's `failed` bits say, and
`renew-owed.ts` then writes `renewOwed: undefined`. Scenario: `ssh-keygen` fails (the disk full, or a unit without
`ReadWritePaths` for `/etc/ssh`). RENEWED carries `failed & 8`, the debt is gone, the template's host keys stay, and later
saves aren't flagged. If this is the intended behavior, docs/devices.md could say so. Otherwise keep the debt while a
part the guest has (machine id, host keys) failed.

## 7. A stored machine's debt doesn't follow its disk (low; the docs call the result harmless)

In `web/app/renew-owed.ts:85`, a stored machine is keyed by its record id, so `renewOwed` survives a change of its
boot disk (Disks tab: a new empty overlay, another machine's overlay chosen, a disk replaced). docs/devices.md says "a
disk reset or replaced meanwhile renews once more, which is harmless". That doesn't hold for a disk brought in from
another machine (an overlay chosen from the Disks tab): its SSH host keys and machine id are replaced at the next
boot, and ssh clients of that guest then see a changed host key. A transient machine is keyed by its overlay, so
another disk owes nothing there. The stored case could drop the debt when the boot attachment's overlay changes.

## 8. The tests' console reader: no defect found; two gaps in what its test covers (low)

`tests/serial-console.ts` `run`/`commandOutput` (unique markers, the subshell with stdin from /dev/null, `stty -echo`, the
prompt cut) is sound for the callers in `tests/net-*.test.ts`, `bench/net/` and `loginRoot`. None of them relies on
`cd`, variables or `$!` carried between calls, and the servers they start are detached with their output redirected.
Gaps:
- `tests/serial-console.test.ts:35` runs bash with `TERM=dumb`, where readline turns bracketed paste off. Debian's
  serial bash (TERM `vt220` in the harness pages) writes `ESC[?2004h` after each prompt and `ESC[?2004l\r` after each
  line read. `run` strips those, but the pty test never produces them, so a regression in that stripping wouldn't fail
  the test. `TERM=vt220` in that test would cover it.
- `commandOutput` strips only CSI sequences (`serial-console.ts:49`). A prompt that sets the window title (an OSC
  `ESC]0;…BEL`, as many distributions' skeleton `.bashrc` does for `xterm*` terminals, and the page's machines get
  `TERM=xterm-256color` from `SERIAL_TERM`) would leave the OSC in every answer, and an empty answer would read as
  non-empty (#287's class of bug). Root on the Debian harness guests has no such PS1, so this is latent only.
