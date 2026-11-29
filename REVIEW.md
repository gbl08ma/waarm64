# Static review: the device worker's errors, and a start with a suspended copy

Scope: origin/main at e9f47ee7. Files: web/device-worker.ts, web/device-host.ts, web/vm.ts (run loops, pause/resume),
web/coordinator.ts, web/vcpu-worker.ts, web/snd-realtime.ts (the sink's wake loop), web/app/worker-start.ts,
web/app/worker.ts, web/app/run/power-actions.ts, web/app/run/problems.ts, web/app/protocol.ts,
web/messages/en/machine.json, plus web/app/worker-snapshot.ts and web/app/worker-errors.ts where those paths lead.
I only read the code. Nothing was built or run.

Ranked by severity.

---

## 1. A pause that fails after the vCPUs parked never releases them, so the machine freezes (medium-high)

**Where:** web/coordinator.ts `doPause` (lines 83-106) and `pause` (218-230); web/vm.ts `pause` (≈1213-1223);
the callers in web/app/worker-snapshot.ts `pausedWrite` (≈160-186) and `suspend` (≈349-380).

**What goes wrong (two variants):**

A. In `doPause`, once every worker has parked (`pword` odd) and STOP is cleared, `await c.quiesce()` runs. If it
rejects, `pause()`'s `.finally` resets `state` from `'pausing'` to `'running'` but leaves `pword` odd. The workers wait
on `while (Atomics.load(pause, 0) === gen) Atomics.wait(...)`. `resume()` does nothing when `state !== 'paused'`, and
nothing else makes the word even, so every vCPU stays parked. The run loop (web/app/worker.ts `run`) keeps getting
`BUDGET` from `runAsync` with no steps, the status shows a running machine, and the guest is frozen. A second pause
(a retried snapshot) adds 1 to `pword`, which turns it even, then raises STOP. The parked workers wake, see STOP with an
even word and end their runs with `Exit.STOP`. `doPause` then returns false ("snapshots:worker-snapshot.ended"). An
all-STOP end never sets `end`, so `wait()` never reports the run's end, and the machine is dead with no message.

B. In `Vm.pause`, `par.pause()` resolves true (`state = 'paused'`) and then `await devices.paused(true)` rejects.
`Vm.pause` rejects. `pausedWrite` awaits `v.pause()` outside its `try { … } finally { v.resume() }`, and `suspend` only
resumes when `paused` is set, which never happened. The vCPUs stay held until something else calls `resume`. A later
snapshot heals it, because its `par.pause()` finds `'paused'` and its `finally` resumes. Until then the machine is frozen.

**Triggers that leave the machine otherwise alive:** the device worker's `quiesce` → `ask({type:'drain'})` or the
`paused` → `ask({type:'flush'})` rejected by `lost()` (a `messageerror` on either side: web/device-host.ts 247-252,
267), or a `failed` answer to `drain` (a backend's `flush()` rejecting; `Devices.drain`). The words make it worse:
`machine:device-host.unread` says "The machine runs on", but here it doesn't. When the backends themselves failed
(`failed`, doorbell -1) the machine is dead anyway, so that trigger doesn't matter.

**Scenario:** under memory pressure, one answer from the device worker fails to deserialize while a snapshot pauses
the machine. The snapshot fails with "a message … couldn't be read … The machine runs on", and the guest never runs
again.

**Test:** in Node, a parallel VM (any small guest) whose `devices.quiesce` (or the `drain` ask, through a fake device
worker that answers `drain` with `failed` or posts `unread`) rejects once. Call `vm.pause()` and expect the rejection,
then call `runAsync` a few times: `Counter.STEPS` must keep moving. Today it stays put, and the parked words equal the
odd `pword`. A second test for variant B makes `devices.paused(true)` reject and then calls `pausedWrite`/`suspend`.

**Fix direction:** on any failure after parking, `doPause` should make `pword` even and notify (as `release()` does)
before it rethrows. `Vm.pause` should `par.resume()` if `devices.paused(true)` throws. Alternatively, the callers could
resume on a rejected pause.

---

## 2. Loading a snapshot onto a machine with a suspended copy leaves the copy, now stale (medium)

**Where:** web/app/worker-start.ts `suspendedCopy` (307-316) and `replaces` (346-347); web/app/worker.ts `start`
(215-217, 276).

**What goes wrong:** with `m.snapshot` set, `suspendedCopy` returns undefined and `replaces` returns false, so
`replaced` never drops the `suspend` file. The restored machine then runs on the machine's disks: the restore replaces
or forks the overlays, and the guest writes. The suspend file stays beside them. The doc comment at 301-305 says the
copy "is dropped just before a machine runs on the disk … which is what keeps a suspended machine and its disk
together", and this path breaks that. Nothing in web/app/areas/snapshot-restore.ts or the runner drops or checks the
copy either (the only `dropSuspend` caller is `replaced`).

**Scenario:** the user suspends machine M, then uses Load snapshot… on M (or a template restore lands on it), uses the
restored machine, and powers off. Next visit: `PowerActions.#waitStopped` finds the copy and shows M as **suspended**,
with Resume and Boot instead. Resume reads the copy, and `sameOverlays` throws `diskChanged` (the overlay moved on, or
its path changed for a fork). `unusable`, before the hand-over, then boots instead, with the note "Couldn't resume the
suspended machine. Its suspended memory was discarded…". The state the user sees is false, and so is the message (they
never chose to resume anything stale). If the restored machine was stopped before any disk write moved a generation,
Resume restores the old suspended RAM onto a disk the user had replaced with the snapshot's. The disk is consistent with
that RAM, but it's not what the user expects.

**Test:** in Chromium (tests/page-run.test.ts style): suspend a machine, start it from a snapshot file, stop it, then
call `suspended(machineDir(id))`. It should be undefined, and today it is the old file.

---

## 3. `not-resumable` for a disk written over another image offers only Boot instead, which can't succeed (low-medium, likely)

**Where:** web/app/worker-errors.ts `notResumed` (107-120: `never` includes `overlay-mismatch`); web/app/run/problems.ts
70; web/messages/en/machine.json `worker-errors.resumeNever.cause`.

**What goes wrong:** `overlay-mismatch` means the overlay's recorded base (web/overlay.ts 1210-1215) isn't the disk the
machine now names. A boot from that disk opens the same overlay against the same `want`, so it most likely fails the
same way, as `disk-mismatch`, whose only action is Reset disk. The copy is then still there, because it is dropped only
once a machine runs. The words say "Its suspended memory is kept until you boot the machine from its disk instead", so
they promise a way out that fails. The real remedy (Reset disk) is one failure further away and isn't named. This
depends on the resume's specs (from web/app/worker-header.ts `fromHeader`) carrying the same base identity a boot would
use. I didn't trace that all the way, hence "likely".

**Test:** a unit test in tests/resume-errors.test.ts style is not enough. A Chromium test needs a suspended machine
whose disk source changed underneath. Click Boot instead and check whether it reaches a running machine or
`disk-mismatch`.

---

## 4. `Vm.resume` drops a rejected `devices.paused(false)` unhandled (low)

**Where:** web/vm.ts `resume` (≈1225-1228): `void devices.paused(false)`.

**What goes wrong:** with the device worker `failed`, or a `messageerror` failing the `flush` ask, the promise rejects
and nothing handles it. In the machine worker, nothing listens for `unhandledrejection` (only web/app/main.ts and
web/device-worker.ts do), so the error is only a console line. Also, the backends may never get `paused(false)`
(`Backend.paused` stays on), and the page isn't told. Two consequences are possible: the sound or a video backend stays
in its paused mode after a snapshot that hit an `unread`.

**Test:** a fake device worker that answers `flush` with `failed` after a pause. Assert that `vm.resume()` doesn't
produce an unhandled rejection (Node's `process.on('unhandledrejection')`).

---

## 5. A served doorbell value of -1 reads as "backends failed" (low, rare)

**Where:** web/virtio.ts `ring` (111-113), web/device-host.ts `ringAsync` (38-39) and `backendsFailure` (72);
web/devices.ts `serve` (1103).

**What goes wrong:** word 1 holds the last served ring count, an int32 that wraps, and -1 is also the failure marker.
After 2^32-1 rings, `serve` legitimately stores -1. If the next ring is a waiting one (a config-space write on a vCPU,
or a pause's `quiesce`), it sees `a === -1` and throws "device backends failed". The vCPU run then ends with an error
and the machine crashes. A busy guest rings at 10^4-10^5 per second, so the wrap comes after about half a day to five
days. Hitting the window also needs a waiting ring to come next, so it is very rare, but it is possible on long-running
machines.

**Test:** a unit test that seeds `bell[0] = bell[1] = -2` and serves one ring (word 1 becomes -1), then calls
`ring(bell, true)` while the next is being served. Today it throws.

**Fix direction:** a separate failure word or flag, or skip -1 in `serve`.

---

## 6. A new suspend doesn't wait for the previous copy's drop (low, timing)

**Where:** web/app/worker-start.ts `replaced` (339-343: `dropping.settled` not awaited by the run); web/app/worker-snapshot.ts
`suspend` (≈349-380); web/overlay.ts `fileWriter` (writes `suspend` in place).

**What goes wrong:** after a resume, the old `suspend` file's `removeEntry` runs beside the machine. Only `stop` awaits
`dropping.settled`, and `suspend` doesn't. If a suspend's `fileWriter` writes and closes the new `suspend` file before
the old drop's `removeEntry` lands (OPFS slow or contended), that removal deletes the new copy. The machine is closed,
the page says suspended, and the RAM is gone. While the new file's sync handle is open, `removeEntry` fails and the
failure is swallowed, so only a drop that lands after `close()` does damage. That is very unlikely, given the hint and
pause before the write.

**Test:** stub `dropSuspend` with a delay longer than a suspend's write, resume, suspend at once, and check that the
`suspend` file exists.

**Fix:** `await dropping.settled` at the start of `suspend`.

---

## 7. A synchronous `postMessage(init)` failure leaks the device worker and marks the ports handed (low)

**Where:** web/device-host.ts 282-296.

**What goes wrong:** `handed?.()` runs first, then `worker.postMessage(init, transfer)`. If that throws (a
DataCloneError: a non-cloneable spec, or a port already detached), `deviceHost` throws before `await ready.catch(...)`.
The worker, possibly a warm one, is never ended, and `ready`'s handlers stay attached. `handOver.done` is true although
nothing was transferred, because transfer is all-or-nothing on a clone failure. So a resume that fails this way is
reported `not-resumed` instead of booting instead. Possible only with a malformed spec.

**Test:** in tests/device-host.test.ts, a spec carrying a function (not cloneable). Assert that the worker is
terminated or ended and that `handed` isn't called.

---

## Checked and found sound

- device-worker `reply`: every id'd request gets an answer on a throw or a rejection, including a clone failure in
  `answer`. `flush` answering in order, `close` bounded by `CLOSE_MS`, and `messageerror` before or after `init` are
  handled as documented.
- device-host `ask` after `failed` or `ended`, the `closed` path, and the close timer: no hang found.
- vm.ts `run`/`runAsync` throw `broken()` and map a vCPU's "device backends failed" to the backends' own error.
- The vCPU workers' and the coordinator's `messageerror` and `error` paths end the run with an error. A lost job or
  clock answer leaves the other vCPUs in the start barrier, but `close` ends them.
- snd-realtime's sink loop: the `finally` reset of `waiting` and the stop→start-while-waiting case are fine.
- worker.ts `stop` against `start` and `bootInstead`: every await is followed by a `stopped()` check before
  `bootVm`, and `replaced` has no await between its check and `run`. Retry after a failed Boot instead
  (`runner.again`) is set after `runner.start` clears it, so the order is right.
