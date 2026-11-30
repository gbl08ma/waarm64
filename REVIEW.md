# Review: USB ports across a save, a run's end and its lock, the decoders' flush, the spin test's measure

Static review of origin/main at e9559092 (read-only; nothing was run). Areas: `UsbPorts` / `UsbRun` and their callers
in `snapshot-actions.ts`; `Runner.ended` / `#stopRun` / `#letGo` / `crash`, `Run.close`, `switchMachine` and
`saveSettings` after a stop; `webCodecsDecoder` / `delayedDecoder` and `VideoContext`'s flushes; `spin.c` / `spin.test.ts`'s
per-shape compiled measure. Findings are ranked by severity, most severe first. Each says how sure I am.

## 1. A save that starts while the last save's `plugBack` is still re-attaching loses the devices not yet back (medium)

**Where:** `web/app/areas/snapshot-actions.ts:153-165` (`#resumed` / `#over`: `void this.#d.plugBack(r, unplugged)`),
`:65-73` (`#alone` ends when the save does, not when its plugBack does); `web/app/areas/usb-attach.ts:232-259`
(`plugBack`, `#again`); `web/app/usb-live.ts:340-348` (`detachAll`).

**Sequence:**
1. Two or more real devices are attached. Snapshot (kept, or to a file) empties the ports, saves, and `#over` runs
   `plugBack` without awaiting it. `#alone` releases `#preparing` and `power.saving` goes false at once.
2. `plugBack` re-attaches the `was` devices one at a time (`await this.#again(...)`). Each WebUSB/WebHID open takes
   tens to hundreds of ms, up to the 30 s attach timeout.
3. During that, the user presses Snapshot again (the toolbar's "panic button", or its shortcut), or Suspend, or
   "Suspend and open" from Home. `#ready` is true and `power.busy` is false.
4. `emptyPorts` names only the devices on the ports now: the one being attached (state `attaching`) and those already
   back. `detachAll` sets `emptied` and returns only those.
5. The first `plugBack`'s loop goes on. Its next `#again` → `UsbPorts.attach` throws `UsbEmptiedError`, and
   `attachFailed(..., again=true)` shows "Couldn't attach X again: The machine is being saved…". The device is in
   neither save's `was`, so the second save's `plugBack` never attaches it again. It stays off until the user
   re-attaches it by hand. After a Suspend, it isn't attached at the next start either, unless it is *attach at start*.

**Why it's wrong:** docs/usb.md "Snapshot and Suspend" says the page "detaches them, saves, and attaches them again".
Here devices are lost, with an error that tells the user to retry later, though nothing will retry. The quiet
`later` entries survive (they are re-deferred into `#later`), but the `was` devices go through `#again`, which isn't
quiet and isn't deferred. This is fairly certain from the code. The window is as long as the re-attaches take.

**Confirming test:** in `tests/snapshot-ports.test.ts`, use a fake device worker that answers `usb-attach` for
connector 1 only after a delay (e.g. 300 ms). Attach two devices, take a kept snapshot, and start a second kept snapshot
as soon as the first's `power.saving` goes false. After both, both devices must be attached again, with no
`attachFailed.again` notice. Today the second device stays detached. Fix idea: keep the plugBack's promise and have
`emptyPorts`/`#alone` await it, or have `detachAll` fold the not-yet-re-attached `was` entries into its result.

## 2. A device another tab took during the save fails to come back with the raw text "held" (low-medium)

**Where:** `web/app/areas/usb-attach.ts:253-258` (`#again` calls `r.usb.attach` directly, not through `takeHeld`);
`web/app/usb-live.ts:249-252` (`free` drops the device's Web Lock at the detach), `:297` (`throw new UsbHeldError()`,
message `'held'`); `usb-attach.ts:29-42` (`whyNotAttached` / `attachFailed`).

**Sequence:** a device is attached here. Snapshot empties the ports, which drops the device's lock. During the save
(seconds, for a large guest), another tab attaches the same device; its `locks.take` succeeds, with no question. The
save ends and `plugBack` → `#again` → `UsbPorts.attach` → `locks.take` returns false → `UsbHeldError`. `attachFailed`
gets an error that is not a `MsgError`. `whyNotAttached` returns it unchanged, and `usbDetails` → `errorLines` →
`describe` renders its `message`: the message bar says "Couldn't attach X again" with the detail line `held`, shown as
a developer's text.

**Why it's wrong:** the user gets a non-catalog word (CLAUDE.md: words the user reads come from the catalog). They are
told neither which machine has the device nor what to do. The ordinary attach path (`UsbRun.#attach` → `takeHeld`)
names the holder (`held.left` / `held.confirm`). Sure of the rendering path. Whether a device should be grabbable during
a save at all is a design question; the wording is the defect either way.

**Confirming test:** in `tests/usb-page.test.ts`, use two Stores on one channel, as the locks case does. Port A attaches
a device, then `detachAll`. Port B takes the device's lock. A `refill` + `plugBack` then reports an error whose rendered
text contains `held`. Expected: the `held.left` words (or an offer to take it).

## 3. `webCodecsDecoder`'s `copies` keeps one nested array per decoded frame for the decoder's life (low-medium)

**Where:** `web/virgl-video.ts:826` (`copies = Promise.all([copies, copy]);`).

**Sequence:** each output frame replaces `copies` with `Promise.all([copies, copy])`. This promise is fulfilled with
`[valueOf(previous copies), undefined]`, and the previous value is itself the array from the frame before. The fulfilled
value of the latest `copies` is therefore a linked list of 2-element arrays, one per frame decoded since the decoder
was made. Nothing frees it until the decoder is dropped. A hardware decoder lives for a whole video: a seek reuses the
codec, and only a size change, an error or a destroy makes a new one.

**Why it's wrong:** this is unbounded growth in the GPU worker, about 50-70 bytes a frame in V8: a two-hour 30 fps
film is ~216k frames, roughly 10-15 MB, and 60 fps doubles that. Only the settledness of `copies` is ever used, not its
value. Certain about the retention. The size estimate is approximate.

**Confirming test:** a Node test with a fake `VideoDecoder` / `copyPicture` and `--expose-gc`. Output 200k frames
through `webCodecsDecoder`, then measure `process.memoryUsage().heapUsed` after `gc()`: it grows linearly. Cheaper: after
N outputs, `await` the internal `copies` (export it under test) and check the depth of the fulfilled value. Fix idea:
`copies = Promise.all([copies, copy]).then(() => undefined)`, or count the copies out.

## 4. Under `?gpu=videodelay=`, a decoder error still drops the pictures the decoder output before it (low)

**Where:** `web/virgl-video.ts:767-800` (`delayedDecoder` passes `error` through undelayed: line 781), `:828-833`
(`webCodecsDecoder` holds its error until `copies` settles), `:636-643` (`VideoContext`'s error handler:
`closeCodec` drops the codec's pending pictures and closes the decoder, which sets the delayed wrapper's `closed`).

**Sequence:** with `videodelay=50`, the decoder outputs frames 1-3, then reports an error (a damaged chunk). The copies
of 1-3 finish, and each calls the wrapper's output, which only queues it on `last` behind a 50 ms timer. Then
`webCodecsDecoder` calls `error`, and the wrapper passes it straight on. `closeCodec` drops 1-3 from `pending` and closes
the wrapper (`closed = true`). The delayed outputs then fire and are discarded.

**Why it's wrong:** docs/graphics.md "Where a picture goes" says a decoder error drops the pending pictures "once the
frames the decoder output before it are copied out and written". `webCodecsDecoder` does this on purpose. The delay
knob silently undoes it, so an experiment with the knob loses up to all the pictures in flight at an error. That is
the behaviour the comment says was fixed, and it distorts exactly the runs the knob exists for. Certain. The low
severity is because it affects the experiment knob only.

**Confirming test:** in Node, wrap a fake factory with `delayedDecoder(fake, 20)`. The fake outputs ts 0 and 1, then
calls `error` at once. Drive it through a `VideoContext` with two pending pictures: both must be written (`env.write`
twice) before the codec is closed. Today neither is written. Fix: chain the error on `last` too.

## 5. One throwing `output` call poisons `copies`, so the decoder's later error is never reported (low; trigger uncertain)

**Where:** `web/virgl-video.ts:812-833`.

**Sequence:** `copy` is `copyPicture(...).then(ok, fail).finally(close)`. If `ok`, which runs `output(ts, p)` →
`VideoContext.put` → `env.write` → `VirglRenderer.writePicture` (GL uploads, `padPlane`), throws once, `copy` rejects.
`copies = Promise.all([copies, copy])` then rejects, and so does every later `copies`, since each is a `Promise.all`
over the rejected one. From then on:
- `error: void copies.then(() => error(...))` never calls `error`. A decoder that fails later is never reported or
  closed, `decode` returns early (`failed`), and its pictures wait for the 1 s give-up each.
- `flush()` rejects at `await copies`. `retire` / `drain` still close the decoder in their `.finally`, so this part is
  harmless.

**Why it's wrong:** an exception in one picture's write silently turns off error handling for the codec's life. I
found no certain way for `writePicture` to throw today (`settled` defers to a microtask), hence "uncertain". The
`.then(ok, fail)` shape does show the intent that nothing gets past it.

**Confirming test:** in Node, use a factory whose `output` throws once, then have the fake `VideoDecoder` raise
`error`. The `error` callback must still be called. Fix: catch around `output`, or make `copies` settle-only
(`.then(noop, noop)`), which also fixes finding 3.

## 6. "Suspend and open" for a machine deleted meanwhile leaves the suspended machine said "off" (low)

**Where:** `web/app/areas/disk-actions.ts:144-155` (`switchMachine`: `setState('off')` on `loadStored`'s failure);
compare `web/app/run/power-actions.ts:256-268` (`#waitStopped`).

**Sequence:** machine A runs. The user picks machine B on Home → Start → In this tab → "Suspend and open". A suspends
(state `suspended`, with its message bar's actions). Meanwhile another tab deletes B. Then `stopCleanly` → `stop`,
`loadStored(B)` throws, and the catch sets the state to `off`.

**Why it's wrong:** A has a suspended copy. `#waitStopped` would say `suspended` with `later.suspended()` (Resume, boot
instead). The page instead says the machine is off, and the suspended note and its "boot instead" action are gone.
Start still resumes it (`resume` defaults to true), so nothing is lost, but the state misleads. Sure of the code path.
The same blind `'off'` is in `saveSettings` (`web/app/run/size-actions.ts:122-131`). It is reachable there only while
`MachineEdit.running` (the lock) is still true after a suspend; since FIX loop 47, the lock is held until the worker
closed the machine.

**Confirming test:** in `tests/page-modal.test.ts`, next to "the switch with the other deleted", choose "Suspend and
open" instead of Power off. After the failure, the state must be `suspended` (the toolbar says Resume). Today it says
`off`.

## 7. The spin test's compiled-share check passes a window in which CPU 1 ran no steps (low)

**Where:** `tests/spin.test.ts:106-113` (loop condition `share.jit < least * share.steps`), `:164` (the check
`l.share.jit >= COMPILED * l.share.steps`).

**Sequence:** a window has `steps == 0`: CPU 1's thread was off its core for the 3 ms on a loaded host, or a shape
stalled (waiting on something that doesn't count steps). The loop ends at once (`0 < 0` is false), and the check
passes (`0 >= 0`). The shape is recorded as compiled without a single compiled step.

**Why it's wrong:** the measure exists to fail a shape that never ran compiled (FIX loop 49). With a zero-step window it
says nothing, yet it passes, and it doesn't even take a second window. Unlikely under `WAARM64_SPIN_TESTS=1` (run
alone), but it is a false pass, not just noise. Certain about the arithmetic.

**Confirming test:** a unit check of the loop with a stubbed `counts()` that returns the same counters twice: it must
take another window, and `check` must fail a line with `share.steps === 0`. Fix: loop while
`share.steps === 0 || share.jit < least * share.steps`, and assert `share.steps > 0`.

## 8. A failure on the spin test's host side is swallowed: the test reports the guest's 30 s timeout instead (low)

**Where:** `tests/spin.test.ts:87` (`assert.equal(await vm.pause(), true)` inside `counts`), `:98` (`throw` on
`MAX_MS`), `:133` (`host.catch(() => {})`), `:136` (`assert.equal(r.x[1], 0n, r.console)` first);
`tests/baremetal/spin.c:511-516` (the guest waits 30 s for `host[5]`, then exits 70+form).

**Sequence:** `vm.pause()` returns false while a shape is measured (the regression class this test exists for). The
host promise rejects and nothing answers `host[5]`. The guest spins for 30 s of its counter and powers off with code
70+form. The test fails on `r.x[1]` with the console, and the host's assertion, which says what actually went wrong,
is never shown. Each such failure also costs 30 s.

**Why it's wrong:** this is a diagnostics defect. The failure is real, but its cause is hidden, and exit code 70+n looks
like the guest's own problem. Sure.

**Confirming test:** stub `vm.pause` to return false at the first measure. The test's failure message should contain
the host's assertion, not only `x[1]`. Fix: after `runToPowerOff`, `await host` (or race it) before asserting `r.x[1]`,
or have the host write a failure word the guest exits on at once.

## 9. Devices attached while Snapshot's question is open are detached without being named (low)

**Where:** `web/app/areas/usb-attach.ts:208-227` (`emptyPorts` lists `p.attached()` before `ask.confirm` and calls
`detachAll` after it).

**Sequence:** while the machine boots, the *attach at start* loop (`attachAtStart`) is still attaching. The user presses
Snapshot, and the question names device A. While it is open, the loop attaches device B, or a plugged-in *attach at
start* entry goes on. On OK, `detachAll` detaches A and B. B is attached again after, but the guest saw it unplugged
without the user being told.

**Why it's wrong:** docs/usb.md says Snapshot and Suspend "ask once, naming the devices". A small gap, sure from the
code. Fix: empty the ports (or hold attaches) before asking, or ask again if `attached()` changed.

**Confirming test:** in `tests/snapshot-ports.test.ts`, attach a device after `ask.confirm` is shown and before it
resolves. Expect the question to list it, or a second question.

## Checked and found fine

- `UsbPorts.attach`'s re-check of `emptied` after the lock's wait. A lock taken there is dropped on both refusals.
- `detachAll` on a connector the user is already detaching: the second `request` settles the first, the worker's one
  `detached` answers it, and it isn't counted in `was`.
- A detach while an attach is still opening: the attach resolves, the worker cancels the open and replies nothing for
  it, and the next attach on that connector waits for the cancelled open (`web/usb.ts` `attach`/`detach`).
- Two attaches of the same entry at once (the start's loop and a `plugBack` `later`): `#attach`'s `connectorOf` guard
  and the lock make one of them lose. Neither drops the other's lock.
- `#emptied`'s plugBack when the run stopped or moved on during the question: it refills closed ports, and `on()` stops
  it at once.
- `Runner.ended` → `Run.close` → `#letGo` only while the run is still the page's. Every start path checked calls
  `runner.stop()` first (restart, `switchMachine` via `stopCleanly`, restores, disk changes, disk export, reset), and
  `stop()` clears `machine.run` synchronously, so a tail's `#letGo` never drops a later start's lock.
- `crash`: `stop()` reaches `Run.close` synchronously before `failJobs`, so the close's timer counts the save.
  `Run.save` after close began fails at once.
- `UsbPorts.close` called twice (by `ended`, then by `#stopRun`) is harmless.
- `webCodecsDecoder.flush` reads `copies` after `VideoDecoder.flush` resolves, so it covers every output before it.
  `delayedDecoder.flush` reads `last` after the inner flush, by which time every delayed output is queued.
- `VideoContext.retire` / `drain` keep a retired decoder's outputs counted (`retired`) until its flush ends, and
  `closeCodec` closes them on an error.
- spin.c's `host[4]`/`host[5]` handshake: commands are unique per shape (`(env << 8 | form) + 1`, never with `TIMED`).
  The guest clears the words but not `host[3]`. The test maps the sorted commands onto the lines in spin.c's
  env-major order (32 lines).
