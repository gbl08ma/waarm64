# Review: the intro's controls, saves on a closing run, errors' headlines, the RAM map's test

A static review of origin/main at 0ab5e343. Nothing was run. The findings are ranked, most severe first. Issue #340's items are not repeated.

## 1. A crash during a Suspend runs the suspend's "it runs on" path on a run that is being stopped (medium)

**Where:** web/app/run/runner.ts:363-368 (`crash`), web/app/run/run.ts:144-147 (`failJobs`), web/app/areas/snapshot-actions.ts:365-371 (the suspend job's `error`).

**Sequence:** A stored machine with a USB device attached. The user clicks Suspend, and the device is unplugged for the save. During the suspend, the machine worker or the GPU worker fails (`worker.onerror` or `gpu.onerror`), and `crash(r, err)` runs:
1. `r.failJobs(error)` calls the suspend job's `error` **synchronously**. `#write`'s snapshot jobs are not affected: they reject a promise, which runs later. At this point `r.live()` is still true and `power.state` is still `running`, because neither `setState('crashed')` nor `stop()` has run yet. So the handler:
   - calls `agent.syncClock()` on the dying run;
   - calls `#failed`, which runs `setState(power.state)` (that is, `running` again) and then `notify(withNote(err, "The machine is still running."))`. The note is false;
   - calls `plugBack(r, unplugged)`. Its first check (`r.live() && usb.running`) passes, so `r.usb.attach(...)` starts and awaits `locks.take`.
2. `crash` then calls `setState('crashed')` and `stop()`. `#stopRun` closes `r.usb` synchronously, before `locks.take` resolves. `UsbPorts.close` finds no pending request to reject.
3. The attach then continues. It marks the connector `attaching`, posts to the closed port (a no-op), and its 30 s timer rejects with `usb-live.noAnswer`. `plugBack`'s catch then calls `notify(attachFailed(name, err, true), 'error')`. About 30 s after the crash, the message bar shows "Couldn't attach X again" over the crash's own message and its actions. The device's Web Lock is held until that timeout.

**Why it's wrong:** `crash` reports the jobs' failure before it marks the run as crashed and stopped. Only the suspend's handler acts synchronously on that window. The snapshot paths escape only because their rejection is asynchronous.

**Confidence:** high for the ordering and the false "still running" call. Medium for the late USB error, which depends on `locks.take` resolving after the synchronous part of `#stopRun` (an `await` on Web Locks makes that very likely).

**Confirming test:** a unit test with a fake `Run`, its `usb` and `messages`. Start a suspend with one device in `unplugged`, then call `runner.crash(r, err)`. Assert that `syncClock` and `plugBack` were not called and that no notice carries `machine:snapshot-actions.runsOn`. A simpler fix to test for: in `crash`, mark the run stopped (`machine.run = undefined`) before calling `failJobs`.

## 2. A crash during a save makes the run's close terminate the worker before its stop lands the disks and folders (medium-low)

**Where:** web/app/run/runner.ts:365-367, web/app/run/run.ts:102-113 (the close timer), web/app/worker.ts:99-108 (`stop` awaits `saveSettled()`).

**Sequence:** A 3D machine takes a snapshot to a file (staged, so the copy goes on after the resume) or keeps one. The GPU worker fails (`gpu.onerror`), and the machine worker stays healthy. `crash` calls `r.failJobs(error)`, which empties `#jobs`, and then `stop()` calls `r.close()`. `close` sets its timer to `CLOSE_MS + 1500 + (this.#jobs.size ? SAVE_STOP_MS : 0)`, which is 4 s because `#jobs` is now empty. The worker's `stop` first awaits `saveSettled()`: up to 60 s for the save still running, or for one waiting on the dead GPU worker's state. The page then terminates the worker at 4 s, before `shutdown(v)` runs. Backends are not released, shared folders don't land what they hold, and the device worker's overlay is not closed cleanly.

**Why it's wrong:** run.ts documents that "the run's close waits that much longer for it" while a save is in progress, and `crash` promises a stop "as a stop does (the worker lands its disks if it still can)". Clearing the jobs first takes the extension away in exactly the case where a save is in progress.

**Confidence:** high for the mechanism. The impact depends on what `shutdown` would have landed.

**Confirming test:** extend tests/run-close.test.ts. Register a save with `r.save(...)`, call `r.failJobs(e)`, then `r.close()`, with a fake worker that answers `stopped` only after `CLOSE_MS + 2000`. Assert that the worker is not terminated before `stopped`. Today it is terminated at 4 s. A fix could take the extension from a flag set by `save` and cleared by its end, rather than from `#jobs.size`.

## 3. Opening another machine whose record fails to load leaves the page saying the stopped machine is running (low-medium)

**Where:** web/app/areas/disk-actions.ts:145-158 (`switchMachine`); the same pattern is in web/app/run/size-actions.ts:118-127 (`saveSettings`).

**Sequence:** Machine A runs on the page. The user opens machine B (Home, or a demo's Open). Meanwhile another tab deletes B, or a disk of B. The user takes the hard stop ("Power off now", or no agent). `stopCleanly` calls `runner.stop()`, which never calls `setState`. Then `failsAs(cantOpen, () => loadStored(...))` throws. The error is shown under "Couldn't open the machine". But `power.state` stays `running`: the toolbar and the state words say A is running, with no run, and the screen keeps A's last frame. Snapshot, Suspend and similar actions become no-ops, because `m.run` is undefined. The same happens in `saveSettings` when `updateMachine` throws after the stop (storage error, or `needsOff('shape')` finding the page's own lock: unlike `reloadStored`, it doesn't wait for `runner.lock.settled()`). There the machine also isn't started again.

**Why it's wrong:** the page shows a state that isn't true. Only a guest that powered itself off (the `clean` result) gets its `off` state from the worker, and that message is dropped once the run isn't live.

**Confidence:** high for `switchMachine`'s path. Medium that `saveSettings` can hit the lock race in practice.

**Confirming test:** a page test, or a unit test of `switchMachine` with a store whose `loadStored(id)` rejects, after a hard stop. Assert that `document.body.dataset.state` is `off` (or `failed`), not `running`.

## 4. The introduction's guest shows `reboot` as "The machine powered itself off." (low)

**Where:** web/app/intro/guest-control.ts:55-60; the init sets up a reboot at images/intro/init:26.

**Sequence:** At the intro's shell, the visitor types `reboot`. BusyBox sends SIGTERM to PID 1, the trap runs `reboot -f`, and the kernel issues PSCI SYSTEM_RESET. `runAsync` returns `Exit.PSCI`, and the control posts `state: r.kind === Exit.PSCI ? 'off' : 'failed'` without looking at `r.x[0]`. web/app/worker.ts:349 does look at it (`PSCI_SYSTEM_OFF` gives `off`, anything else gives `rebooting`). The page disposes the terminal, says "The machine powered itself off." and offers "Start it again".

**Why it's wrong:** the guest asked to restart, and the init deliberately traps the signal so it can. The caption is false, and nothing restarts.

**Confidence:** high.

**Confirming test:** in tests/intro-guest-control.test.ts, have the fake machine's `runAsync` return `{ kind: Exit.PSCI, x: [0x84000009n] }`. Assert that the run isn't reported as `off`. Either a new `reset` end that `GuestRun` turns into a fresh start, or at least a different caption.

## 5. Add a USB device says "Couldn't add the device" for a device it added, and a second try then does nothing (low)

**Where:** web/app/areas/usb-actions.ts:231 (`usbAdd` wraps all of `#add`), web/app/areas/usb-actions.ts:211-224 (`#add`), web/app/AddUsb.svelte:39-44.

**Sequence:** The machine runs. The user adds a WebUSB device that the host's driver holds, so the attach is refused. `#add` saves the entry first (`entries.edit`) and then `this.#run.attach(e)` throws. `failsAs(usb-actions.addFailed)` heads it, so the dialog shows "Couldn't add the device", then "Couldn't attach X", then why. But the device is remembered: the Home page's USB tab lists it. The user then frees the device and picks it again in the same dialog. `entryOf(have, identity)` finds the entry and does `continue`, with no attach, so the dialog closes as a success and the device is not attached.

**Why it's wrong:** the headline says the wrong action failed (the add worked, the attach didn't), and it stacks two headlines. The retry it invites silently skips the attach.

**Confidence:** high for the flow. The catalog's note for `addFailed` lists "an attach's error" as a possible cause, so the double headline was accepted, but the false "couldn't add" and the dead retry were not considered.

**Confirming test:** in tests/usb-page.test.ts, use an attach that fails once and then works. `usbAdd` once (it rejects), then `usbAdd` again with the same device. Assert that the device ends up attached, or that the first error's headline is the attach's alone.

## 6. The intro's tour swallows the first key typed, and leaves a multibyte key's tail on the shell's line (low)

**Where:** images/intro/tour:10-19 (`rest`).

**Sequence:**
- (a) During the tour, the visitor clicks the terminal and types `top` quickly. `read -n 1` takes `t` to end the tour, and `op` reaches the shell. The visitor sees `op: not found` (possibly echoed twice: once by the tty in canonical mode before ash's line editor takes the tty, and once by ash).
- (b) The first key is a non-ASCII character such as `é` (two UTF-8 bytes). `read -n 1` (BusyBox counts bytes) takes the first byte. Only an Esc gets the drain loop, so the continuation byte is left on the shell's line as garbage.

**Why it's wrong:** docs/frontend.md says "a key of several bytes … whole", but that holds only for escape sequences. Losing the first keystroke is surprising when the caption invites typing.

**Confidence:** medium. (b) depends on BusyBox's `read -n` counting bytes; (a) is certain.

**Confirming test:** boot the intro image in Node (tests/intro-guest-control-style harness, or the image's test). Send `top\r` as one write during `rest 8` and check the shell runs `top`. Send `\xc3\xa9` and check the next prompt line is clean. A fix: drain any bytes that came with the key whatever its value, and push printable ones back (e.g. have the tour exit and let init start the shell with them, or use a pty).

## 7. The How it works path's play button flips both its label and `aria-pressed` (low, accessibility)

**Where:** web/app/intro/IntroPath.svelte:41-49.

**Sequence:** While stepping, a screen reader announces the button as "Pause, toggle button, pressed". That reads as "paused", but the path is playing. While paused, it announces "Step through by itself, not pressed".

**Why it's wrong:** a toggle button's label must stay the same when its state changes (WAI-ARIA APG, button pattern). Changing both inverts the meaning.

**Confidence:** high.

**Confirming test:** a component test asserting that the `aria-label` is constant while `aria-pressed` toggles, or that there is no `aria-pressed` when the label changes.

---

## Checked and found fine

- **guest-control.ts and coordinator `wait`:**
  - A pause during the boot (no `vm` yet), then a resume or a stop. The stop while paused before the first run: `close` sets `closed`, the loop returns before `runAsync`, and `wait`'s guard is never hit.
  - A pause and resume racing a coordinator pause (`wantResume`).
  - Pause, resume, pause while the loop awaits the first promise: harmless, because the vCPUs are parked and `runAsync` returns BUDGET.
  - A stop during the fetch, during `bootVm`, and after the boot: `Ending.settle(true)` and `close({ending: true})` leave the workers to the thread's end.
  - A pause after the run ended (`par.pause` resolves false).
  - `stats` while paused.
- **guest.ts and guest-run.svelte.ts:**
  - Messages after `stop` are dropped. `onerror` after a stop is ignored.
  - "Start it again" gets fresh canvas and terminal elements (`{#key guest.run}`).
  - `#paused` is replayed to a new run, and the effects' order at the first view (start, then pause(false)) is harmless.
- **autoplay.svelte.ts:** the interval is tracked on playing, inView and tabShown, and cleaned up.
- **view-transition.ts:** a transition started while another runs keeps its names, and a skipped transition still applies the change.
- **run.ts:**
  - `save` after `close` began fails at once.
  - The order of `suspend-done` and the `suspended` state in the worker is right, so the suspend job isn't failed by the `ended` close.
  - Snapshot and keep jobs failed by `crash` say nothing, because the run is no longer live when their rejection runs.
  - Every page stop other than `crash` is behind `exclusively`, which `power.saving` blocks, so a save's done and chunk messages aren't dropped by `guard`.
  - The worker's chunk sink never waits for spare buffers.
- **failsAs callers:**
  - Folders: attach, detach, move, Read-only, rename, delete, add, copy and empty, including the pickers' Cancel, which is caught before `withFolder` or passed as an `AbortError`.
  - Domains: Save and Let it go. The names fetch's timeout is a `TimeoutError`, not swallowed as a Cancel.
  - USB: allow, edit, forget, the game pad and Gadget Zero attach.
  - Network attach's refusals are headed (`net-live.notConnected`, `attachFailed`). The resize's write is headed once.
- **tests/page-ram.test.ts:**
  - `ok()`'s markers can't match the echoed command line, because `$((n*1))` hides the literal.
  - Each wait is bounded and counts looks rather than time.
  - The 64 MiB file is zero-filled and counted after two looks, so its pages start as "no data". The churn adds back only pages cleared since `ahead`.
  - The `changed` layer exists only from the second pass, so `second` waits for it.
  - /dev/shm's default size (half of 1 GiB) holds the file.
  - No defect found. The test's assumptions (free page reporting zeroes about half of the freed 64 MiB within 90 s, and no THP or KSM on /dev/shm) match Debian's defaults.
