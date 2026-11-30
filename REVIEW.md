# Review: a run's crash and close with saves in flight, the videodelay knob, the flicker detector, the spin test

Static review of origin/main at 5bd4a41c. Nothing was run. The findings are ranked by severity. Each one gives how
sure I am, the place, the sequence that triggers it, why it is wrong, and a test that would confirm it.

## 1. Snapshot and Suspend can race the start's USB attach: a device goes back on after the ports were emptied (medium)

**Where:** `web/app/areas/usb-attach.ts:161-183` (`attachAtStart`), `:93-97` (`attach`), `:143-158` (`syncKeyboard`);
`web/app/areas/snapshot-actions.ts:83-88` (`#emptied`), `:339-373` (`#suspend`); `web/app/main.ts:78` (`usb.running`).

**Sequence:** A stored machine has two *attach at start* devices, so the start's attach loop is still running when the
machine reaches `running` (it waits on `findDevices`, then on each attach in turn, and the device worker opening each
one takes a while). Snapshot and Suspend are enabled at `running`. The user presses Snapshot (or Suspend) at that point:
1. `#emptied` → `emptyPorts` asks about the devices attached so far and calls `detachAll()`.
2. `#keep`/`#saveFile`/`#suspend` set `power.saving`, hold the input and drop the caches.
3. `attachAtStart`'s loop goes on. It checks only `r.live()`, and `attach()` checks only `usb.running`, which is
   `!!machine.run?.usb && isLive(power.state)` (main.ts:78). Saving doesn't change `power.state`, so the next device is
   attached.
4. The worker's save finds a device plugged in. docs/usb.md "Snapshots" says `vm_snapshot_size` returns `u64::MAX` and
   `vm.snapshot()` says to detach it. The save fails and tells the user to detach a device, though the page has just
   detached everything. Or, if the attach lands after the save's own check, the guest gets a device plugged in during
   the save's pause.

There is a related case after a Suspend succeeds. The run stays the page's (`r.live()` is still true), so the loop's next
`attach()` throws `usb:usb-actions.stopped` because `usb.running` is false now. The `.catch` at usb-attach.ts:178 then
shows an error saying a device couldn't be attached, right after a clean Suspend. `syncKeyboard` has the same gap: a
`keyboard` message during the save's cache drop (while the guest still runs) plugs the built-in keyboard back in after
`emptyPorts` took it out.

**Why it's wrong:** docs/usb.md "Snapshot and Suspend" promises that the ports are empty for the save. Nothing on the
attach side knows that a save has emptied them. `#preparing` and `power.saving` gate only other saves and power actions.

**How sure:** High on the mechanism, since no check on the attach path looks at `power.saving`. Medium on how often it
happens: the window lasts as long as the start's attach loop does.

**Confirming test:** In tests/snapshot-ports.test.ts (or the faked-WebUSB page test), use two attach-at-start virtual
devices with the second one's attach held on a promise. Reach `running`, start a kept snapshot, and release the second
attach once `power.saving` is set. Assert that the ports stay empty until the save ends, and that the save succeeds.
Add a Suspend variant that asserts no error notice after `suspended`.

## 2. A machine that stops by itself gives up its lock before its worker has closed the machine; for a panic that is 2 s or more with the disks still open (medium)

**Where:** `web/app/run/runner.ts:345-356` (`ended`). Compare `#stopRun` at `:383-394`, which drops the lock only after
`await r.close()`.

**Sequence (panic):** The worker posts `crashed` with `problem: 'panic'` from `output()` (web/app/worker.ts:310-318)
while the VM still runs, because a panicked guest hangs and its disks stay open. `ended()` schedules `r.close()` for
`PANIC_TAIL_MS` (2 s) later, but calls `this.lock.drop()` and `this.d.folders.end()` immediately. For 2 s, plus up to
`CLOSE_MS` + 1.5 s while the worker's `stop` shuts the VM down (and `SAVE_STOP_MS` more if a staged file's copy is
still going), the machine's Web Lock is free while its overlays are open in the worker:
- `isRunning`/`needsOff` (web/app/machines.ts:29-50) read the lock alone. Home, in this tab or another, therefore
  allows Delete, a shape or disks edit, or a merge (web/app/merge.ts `holdMachines`).
- Another tab's Start passes `own()` and then finds the overlays held, or it waits.
- A merge's comment (merge.ts:49-51) relies on "a start owns its machine's lock … to its run's end". Here the run
  hasn't ended.

For `off`, `crashed` (an exit) and `suspended`, the worker has already closed the VM before it posts the state
(worker.ts:345 and the suspend's `r.close()`), so only the panic case, and probably `failed` (a start that failed
part-way through, its warm workers still ending), leave anything open.

**Why it's wrong:** The lock means "this machine runs here" (machine-lock.ts:1-3). It is released while the machine's
worker still has its disks, and its firmware flash is written later (`shutdown` → `keepFlash`).

**How sure:** High that the lock is free while a panicked VM's disks are open. Medium on how bad the consequences are,
which depend on how OPFS handles the other side's open or delete.

**Confirming test:** A page test with a guest that panics (Buildroot with `panic=0` and a sysrq crash). Right after the
`crashed` state, assert that `isRunning(id)` is still true until the worker has posted `stopped` (or count the
`waarm64-machine:` lock held through `navigator.locks.query()`). The fix is to drop the lock, and end the folders, after
`r.close()` resolves in `ended()`, as `#stopRun` does.

## 3. A flushed WebCodecs decoder resolves before its last copies are out, so a destroyed codec's last pictures are lost (medium; default path)

**Where:** `web/virgl-video.ts:803-856` (`webCodecsDecoder.flush` returns `d.flush()` and doesn't wait for `copies`);
the callers `retire` at `:692-707` and `drain` at `:457-481`; `delayedDecoder.flush` at `:785-788`.

**Sequence:** The guest destroys a codec with pictures pending (Firefox at a seek). `retire()` calls
`dec.flush().finally(() => { …; dec.close(); this.drop(q => q.codec === c && !q.pic) })`. `VideoDecoder.flush()`
resolves once its output callbacks have *run*, but each callback has only *started* `copyPicture` (an async
`VideoFrame.copyTo`). The `finally` then closes the decoder, which sets `closed`, so the copy's `.then` skips
`output()`. It removes `dec` from `c.retired`, so the outer handler would reject the picture anyway, and it drops the
codec's pending pictures. Any picture whose copy hasn't resolved by then is given up. The code itself says copies lag:
the error path (`:806-808`, docs/graphics.md "Out of the decoder") waits for `copies` because "a copy takes a task or
more" and "told at once, it lost up to all of them where copies lag the decoder". `flush` has the same lag but no wait.
This matters for a hardware decoder, whose GPU-backed frames read back asynchronously. A software frame's `copyTo` may
resolve within the same task, which would explain why `drain` (software only) hasn't shown it.

`delayedDecoder.flush` (`await d.flush(); await last`) inherits it: `last` covers only the outputs already handed to
the wrapper, not copies still in flight inside the inner decoder.

**Why it's wrong:** docs/graphics.md says "a destroyed codec's decoder is flushed (what it holds written) before it
closes" and that the drain is "without loss".

**How sure:** Medium. The ordering argument is solid. Whether Chromium's `copyTo` for a hardware frame always resolves
after `flush()` is the part I haven't run.

**Confirming test:** In tests/virgl-video.test.ts, give the fake `DecoderFactory` an output that, like
`webCodecsDecoder`, calls `output` one macrotask after the frame and a `flush()` that resolves before that. Retire a
codec with two pictures pending and assert that both are written. A Chromium version: in tests/virgl-browser.test.ts,
flush and close a real `webCodecsDecoder` with `prefer-hardware` and count the outputs. The fix is `flush: () =>
d.flush().catch(() => {}).then(() => copies)`.

## 4. Under `?gpu=videodelay=`, a decoder error overtakes the pictures held back, which are then dropped (low; knob only)

**Where:** `web/virgl-video.ts:767-796` (`delayedDecoder` passes `error` straight through); `:633-639` (the error
handler calls `closeCodec`, which closes the decoder and drops the codec's pending pictures).

**Sequence:** With `videodelay=40`, pictures decoded in the last 40 ms are waiting in the wrapper's timers. The inner
decoder reports an error, which `webCodecsDecoder` holds only until its *copies* are done, not until the wrapper's
delay. The error reaches the consumer at once. `closeCodec` → `dec.close()` sets the wrapper's `closed`, and every
picture still waiting is skipped and dropped. Without the knob, those pictures would have been written.

**Why it's wrong:** This is the loss `webCodecsDecoder` was changed to avoid. Under the knob, a decoder error loses up to
`ms` worth of good pictures, so the knob changes more than the latency it is meant to add. The knob has related
effects that docs/graphics.md doesn't mention: at 200 ms or more, every wait for a software H.264 picture passes the
drain's 200 ms, so the decoder is drained (a new decoder re-decodes the IDR period) on most waits; and at 1 s or more,
every picture passes the 1 s give-up. An exception thrown by `output()` would also reject `last` for good, and every
later picture would be skipped silently.

**How sure:** High for the error ordering. Medium for the drain and give-up thresholds, which I read in the docs and
`drain()` but didn't trace to their timers.

**Confirming test:** In tests/virgl-video.test.ts, wrap a fake factory in `delayedDecoder(f, 50)`, output two pictures,
then report an error at once. Assert that both pictures are written before the codec closes. The fix is to chain
`error` on `last` the same way.

The default path is unchanged. `videoDelayMs` is `undefined` without the knob, and `NaN` for a malformed value, which is
falsy, so gpu-worker.ts:111 passes `webCodecsDecoder` itself.

## 5. chromium-flicker: a frame without a capture timestamp sorts to the front, not "keeps its place"; warm-up frames leak into the phase (low)

**Where:** `bench/gpu/chromium-flicker.ts:147-150`, and `:113-117` with `:137`.

**Sequence:**
- **Missing timestamp.** `sort((x, y) => (x.ts ?? 0) - (y.ts ?? 0))` gives a frame without `metadata.timestamp` the
  key 0, so it moves to the start of `seen`. The comment says it keeps its place, which would need an index-based
  merge. If one late frame (a high A) lacks a timestamp, it becomes `seen[0]`, so `top` starts above every later
  frame. Every frame after it then counts as a step back (`back` close to the frame count) until A passes that value.
  Chromium does set the timestamp in practice, so this is latent, but the comment misleads anyone who relies on it.
- **Warm-up frames.** `frames.length = 0` empties the array, but the `decoding` chain still holds screencast frames
  that arrived before the reset and are decoded after it (the chain lags under load). They are pushed into the phase.
  Sorted by timestamp they come first, so they don't create false backs, but `counted` (last A − first A) grows, and a
  real step back during warm-up is counted in the phase.

**How sure:** High for both mechanisms. Low impact in practice.

**Confirming test:** A unit test of the analysis (pulled out into a function) with the frames `[{ts:1,a:10},
{ts:undefined,a:500}, {ts:2,a:11}, {ts:3,a:12}]`. Today it reports 3 backs; the expected answer is 0. To fix it, keep
the arrival index as a tiebreak and give an untimestamped frame its predecessor's timestamp. Stamp each frame with a
phase number taken when it arrives, not when it is pushed.

Also low: the page probe (`:87-108`) records nothing when `#screen.width !== GW`, for example when the guest's mode or
the canvas's size differs from the hard-coded 1376. In that case `pageBack` is 0, which looks like "the page never
stepped back". Only `pageSeen` (0) shows it, and nothing asserts on it. A `pageSeen === 0` check should fail the run.

What I checked and found fine: ordering by capture timestamp can't hide a real step back, because a stale picture shown
later is captured later and still falls below `top`. `reordered` ignores frames without a timestamp on both sides. The
probe's 1-row read is at row A's block centres in canvas pixels, which works when the canvas is the guest's size.

## 6. Spin test: nothing shows that the alias, calls and xpage shapes ran compiled, so their polls can go untested without a failure (low; test gap)

**Where:** `tests/spin.test.ts:44-49, 84-86, 98, 113-116` (the compiled-share bound) and `:120-123` (`inside`);
`tests/baremetal/spin.c:503-506`.

**Sequence:** A JIT change stops the xpage region from forming, or parks the by-VA-linked alias modules, so those
shapes run interpreted. The shapes exist to test the polls in that compiled code (the forward chain across a VA page,
by-VA links, host-call returns). Every assertion still passes:
- `compiled = cpu1.jit.steps / cpu1.steps` is one ratio over the whole run. It also counts the stop phase (shape 0
  compiled, spinning while the host polls with `sleep(1)` and through 8 pauses). An interpreted shape also runs fewer
  steps per ms than a compiled one. With the 11 alias, calls and xpage runs (of 32) interpreted at about 1/5 speed,
  the ratio stays near 90%, above the 80% bound. The 5 ms timer pass (fcfc3cdb) adds about 4 ms more of compiled
  spinning to each shape, so the margin is now larger.
- `inside >= ROUNDS / 2` doesn't tell compiled code from interpreted code. The same check passes in the block
  interpreter's run (`jit` 4, `check()` line 123 applies to it), so interpreted chunk ends also land inside the shape.
- The rtt, TLBI and timer bounds hold interpreted too (the block interpreter's run passes them).

The xpage comment (spin.c:302-304) already says the region forms in "about 2 runs of 3". Three variants guard against
that, but nothing reports whether *any* of the three formed.

**Why it matters:** The test can pass after losing the coverage it was written for. A missing poll in those paths would
be caught only if the shapes also ran compiled, and nothing checks that they do.

**How sure:** High for the arithmetic and for the `inside` check passing interpreted (the jit-4 run proves it). It takes
two regressions at once to let a real defect through, hence low.

**Confirming test:** Plant a change that keeps by-VA-linked blocks from installing (or skip region formation for
cross-page members). Under `jit` 1, the spin test still passes, which confirms the gap. To close it, read
`vm.cpuStats()[1]` at each shape's end (a host word the guest bumps per shape, or a per-shape counter the guest
prints) and bound the compiled share per shape for 5, 6 and 9-11. Or require that at least one xpage variant ran
mostly compiled.

## Checked and found fine

- **`Runner.crash` → `stop()` → `#stopRun` → `r.close()`**: the close is built synchronously while the jobs are still
  in the map, so its timer includes `SAVE_STOP_MS`. `failJobs` then runs after `machine.run` is cleared, so `#failed`,
  `#say`, `syncClock` and `plugBack` all see a run that isn't live. The saves' later messages are dropped by `guard`,
  which is fine since their jobs are already ended. `close`'s own `'stopped'` listener isn't guarded, so the worker
  still gets terminated.
- **`Run.save` after `close` began**: the save fails at once. `#suspend` checks `r.live()` after its cache drop, and the
  kept snapshot's `m.store.writing` gives up its lock on the rejection.
- **A user Stop or Restart during a save** is refused by `exclusively` (`power.busy`). During the save's preparation
  (dialogs, the picker), `#ready` and `#emptied` re-check and plug back.
- **Suspend's ordering**: `suspend-done` comes before the `suspended` state (worker-snapshot.ts:366-367), so the job
  is consumed before `ended()` → `close()` and isn't failed afterwards.
- **The worker's `stop` with a save queued behind `runGate`**: `stop` opens the gate after `saveSettled()` has sampled
  `inFlight`, and the queued save then finds `running()` refusing it.
- **`snapshot-check` and `snapshotBytes`** have timeouts (3 s and 1 s), so a crash while they wait doesn't leave
  `#preparing` stuck.
- **The worker's own `off` and exit `crashed`** close the VM before posting the state, so the early lock drop in
  `ended()` (finding 2) is harmless for them.
- **`copyPicture`'s `scratch`** is only temporary space, and each picture gets its own array, so holding pictures in
  `delayedDecoder` doesn't alias them.
- **spin.c's command words** (`TIMED` 0x800, `CMD_STOP` 0x1000, `CMD_END` 0x2000) don't collide with `(env << 8 |
  form) + 1`. Shape 8's stop test parses the right form (`-` binds before `&`). The timer is armed before `ack`, so
  "5 ms into the shape" holds. `LINES = 32` matches `runs()`.
