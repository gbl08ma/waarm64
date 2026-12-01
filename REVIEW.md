# Review: a run's end and its USB devices, the X11 harness, Chromium's launcher, native snapshot pumps

A static, read-only review of origin/main at 46a9685f. Nothing was run. The findings are ranked by severity, and each
says how sure I am. The main areas came out mostly sound: the defects below are narrow windows or silent paths, and
none is a common-path break. "Checked and found fine" at the end lists what I traced without finding a defect.

## 1. A run's end can let go of a device's lock before its device worker has closed the device: `CLOSE_MS` (2.5 s) cuts the USB close, whose own bound is 5 s (medium-low)

**Where:** `web/device-worker.ts:186-195` (`close`: `Promise.race([drained, CLOSE_MS])` with `drained` including
`devices.closeUsb()`), `web/devices.ts:345` (`CLOSE_MS = 2500`), `web/usb.ts:108` (`DETACH_WAIT = 5000`) and
`web/usb.ts:582-597` (`Usb.close`: each `letGo` and each attach under way is `bounded(…, DETACH_WAIT)`),
`web/webusb.ts:892` (`CLOSE_WAIT = 3000`, an open's wait for the device's last session).

**Sequence:**
1. A WebUSB device is attached, and its close takes 2.5-5 s. Two ways this happens: the close is queued in the
   passthrough's `serial` chain behind a slow device-wide operation (a `reset`, `selectConfiguration` or
   `selectAlternateInterface` on a slow device), or an attach is still under way at the stop. In the second case its
   opener may wait up to 3 s in `deviceTurns`, then opens and claims the device, and only after that sees
   `ended(me)` and lets it go.
2. The machine stops. The device worker's `close` waits for `drained` or `CLOSE_MS`, whichever comes first. At 2.5 s
   it posts `closed` while `Usb.close` is still waiting on the device's release and close.
3. The machine worker then says `stopped`, and `Run.close` resolves. `UsbPorts.close(closed)` →
   `UsbLocks.dropAfter` lets go of the lock.
4. Another tab's "Detach it there" (or its plain attach) takes the lock and opens the device. Whether the old worker
   still holds its interfaces now depends on how fast Chromium tears down a terminated nested worker's WebUSB
   connection. The worker is left to its owner's end (`endWithOwner(worker, endingClose)`), not terminated
   directly.

**Why it's wrong:** docs/usb.md "The ports' states" ("A run's end") says the claims go once "the machine worker said
`stopped` after its device worker closed the devices, or the page ended the workers". The device worker's own comment
says the USB close is "bounded" by `CLOSE_MS`. But `Devices.closeUsb` documents a bound of `DETACH_WAIT` (5 s), so
on a slow close `closed` comes before the devices are closed. The lock is "the hazard's only guard" (docs/usb.md),
and it now rests on how fast the worker is torn down, not on the close. The three constants (2.5 s, 3 s and 5 s)
don't nest the way the comments assume.

**Sure:** high about the timing (the constants and the race are in the code). Medium about the impact, which
depends on how quickly Chromium closes a dying worker's device.

**Confirming test:** a Node test of `Devices`/`Usb` with a fake opener whose device's `closing` resolves after 4 s.
Send the device worker's `close` and record when `closed` is posted and when the fake close resolves. It should fail
today: `closed` is posted at ~2.5 s, before the close. A second variant: an attach whose opener resolves after 3 s,
with the stop at 0.5 s.

## 2. When a re-open takes over a device whose last close is already running, that close still closes (and releases) the device under the new session (low)

**Where:** `web/webusb.ts:687-698` (`WebUsbPassthrough.detach`: `mine()` is checked once, before the release loop
and `dev.close()`), `web/webusb.ts:909-930` (`deviceTurns`: the new session is the device's after `wait` ms, whether
or not the old close has started), `web/webusb.ts:353` (`if (!dev.opened) await dev.open()`),
`web/webhid.ts:287` (WebHID: the same check, once, before `dev.close()`).

**Sequence:** session A is detached. Its serial task runs, `mine()` is still true, and it enters
`releaseInterface(…)`/`dev.close()`, which takes longer than `CLOSE_WAIT` (3 s): a wedged device, or Chromium busy.
Session B's open (the page's attach after A's detach answer, which `DETACH_WAIT` lets come at 5 s) waits 3 s in
`deviceTurns` and takes over. In the same worker `getDevices()` returns the same `USBDevice`, and it is still
`opened`, so B skips `open()`, runs `init()` and claims the interfaces. A's close then completes and closes the
device, or A's later `releaseInterface(n)` releases B's claim on interface n (one object, one set of claims). B's
transfers then fail with "device not opened" or "interface not claimed", so the guest sees a device that stops
answering.

**Why it's wrong:** the `deviceTurns` contract is that "the new session's device isn't released or closed under it".
That holds only if the old session hasn't started its release or close yet.

**Sure:** medium. It needs a close slower than 3 s, but that is the case `CLOSE_WAIT` exists for.

**Confirming test:** in `tests/` (Node, fake `WebUsbDeviceLike`): a device whose `close()` resolves after 4 s and sets
`opened = false` then. Open session A, detach it, then open session B through the same `webUsbOpener` (closeWait
3000). After A's close resolves, B's device should still be `opened` and its interfaces claimed. Today it isn't.

## 3. An attach whose device is unplugged while it opens resolves as if it had succeeded: no error and no `onGone` (low)

**Where:** `web/app/usb-run-ports.ts:136-155` (`byItself`: with an attach pending, `p.resolve()` and the
connector freed, with no `onGone`), against docs/usb.md:923.

**Sequence:** the user clicks Attach. The device worker's opener is under way when the host device disconnects.
`ctx.gone` → `Usb.detach(connector, 'unplugged')` cancels the attach (no answer for it) and posts `usb-state`
detached without a `req`. On the page, `byItself` finds the pending attach on a connector in state `attaching`,
resolves the attach and frees the connector. `UsbRun.#attach` therefore resolves normally: no message bar entry, no
"gone" offer. The device just never shows as attached.

**Why it's wrong:** docs/usb.md says a `usb-state` without an id "frees the connector and goes to `onGone`, unless a
detach is already waiting for its answer". Here no detach is waiting, yet `onGone` isn't called. A user's Attach (and
a quiet attach at start) fails with no word.

**Sure:** high about the code path. Low impact.

**Confirming test:** a Node test of `UsbPorts` over a `MessageChannel` with a fake worker end. Call `attach(0, usbId)`,
and on the `usb-attach` message reply `{ type: 'usb-state', connector: 0, state: 'detached', reason: 'unplugged' }`
with no `req`. Expect the attach to reject, or `onGone` to be called. Today it resolves and `onGone` isn't called.

## 4. The stale-lock test's cleanup can remove another test process's live X server's lock and socket (low)

**Where:** `agent/src/x11_test.rs:1247-1291` (`a_stale_lock_is_free_for_the_server_to_take_and_a_live_one_is_not`:
`unused(700 + pid % 200)`, `plant`, `clean`).

**Sequence:** under cargo-nextest every test is its own process, so `ONE` serializes nothing across them, and the
displays overlap: `start_with` starts at `100 + (pid % 400) * 2 + {0,1}` (up to 899), and this test at 700-899.
Process P1 runs this test on display n. After its first `clean()` (line ~1263) the display has no lock. Process P2's
`start_from` finds n `free` and starts an Xvfb there.
- If P1's `plant(dead_pid())` lands first, P2's server finds the lock stale and replaces it. P1's `free(n)` is then
  false (P2's pid is alive), and the `if !stale || !kept { clean() }` branch removes **P2's live lock and socket**.
  P2's clients can no longer connect, and P2's test fails.
- If P2's server lands first, `plant` overwrites its lock with a dead pid. `fs::write` on the socket path also fails
  (ENXIO on a socket) and panics, leaving P2's display marked stale for a third process to take.

**Why it's wrong:** `free()`'s own doc says a removal after a check "could hit another process's server's fresh
ones", and the test does that removal itself. `ONE`'s doc claims "nothing depends on it across processes".

**Sure:** high about the mechanism. The window is small (microseconds to a server's start-up), so this is a rare
cross-test flake.

**Confirming test:** hard to hit by chance. Deterministically: run this test's body with `between` hooks, starting a
real `Xvfb` on n between `clean()` and `plant()`, then check that the started server's lock and socket survive. Or
fix by planting with `O_EXCL` (`create_new`) and cleaning only files whose content is what was planted.

## 5. `Server::stop` reaps a server that died by itself before `kill` can remove its files under the zombie guarantee (low)

**Where:** `agent/src/x11_test.rs:276-287` (`stop`: `if let Ok(None) = self.child.try_wait()` reaps an exited child),
`agent/src/x11_test.rs:294-312` (`kill`: removes the files only while the child is an unreaped zombie).

**Sequence:** a test's Xvfb or Xorg is SIGKILLed by something else, such as the OOM killer under the dev VM's
`MemoryMax` caps, or a human. It leaves `/tmp/.X{n}-lock` and `/tmp/.X11-unix/X{n}`. When the test ends (or fails),
`Server::drop` → `stop()` → `try_wait()` returns `Ok(Some(_))` and reaps it. `kill()`'s `waitid(NOWAIT)` then gets
ECHILD, `zombie` is false, and the files are left in /tmp.

**Why it's wrong:** `kill` was built to remove a dead server's files safely while its pid is held as a zombie. `stop`
throws that window away by reaping first. The files a killed server leaves are exactly what #332 ("a test that fails
leaves nothing in /tmp") is about. The next server on n replaces them only if one ever takes that number.

**Sure:** high about the code path. Rare trigger (graceful exits and the X server's own fatal-error path remove the
files themselves).

**Confirming test:** start an `Xvfb`, `kill -9` its pid from the test without reaping, drop the `Xvfb`, and assert the
lock and socket are gone. Today both are left. Fix: probe with `waitid(EXITED|NOWAIT|NOHANG)` in `stop` before any
`try_wait`, and go to `kill` when the child has already exited.

## 6. `tools/chromium.ts`'s exit hook runs before Playwright's and can stop it: a throw there skips Playwright's kill of the browsers (low)

**Where:** `tools/chromium.ts:23-26` (`process.once('exit', …rmSync…)`, registered in `ownTmp()` before the first
`playwright.launch`). Playwright's processLauncher registers its own `exit` handler (`exitHandler`: kills every
launched browser) inside `launchProcess`, so it comes after ours.

**Sequence:** a test or tool process exits with a browser still open (a failed test whose `after` never closed it,
or a bench script's `process.exit`). Our listener runs first and calls `rmSync(dir, { recursive, force })` on a
TMPDIR that live Chromium processes are writing to (the url_fetcher directory this helper exists for, the singleton
socket). A concurrent create makes the recursive removal fail with ENOTEMPTY (`force` covers only ENOENT; `maxRetries`
is 0). The exception escapes the `exit` listener: `emit` stops, so Playwright's `exitHandler` never runs and the
browsers aren't killed. The exit code changes too. Without the throw the order is harmless.

**Sure:** medium about the mechanism (listener order and emit semantics), low about how often the throw happens.

**Confirming test:** a Node test that launches through `chromium.launch`, then stubs `rmSync`'s target by making a
directory inside the live TMPDIR read-only (`chmod 0500` on a subdirectory with a file in it), and exits with the
browser open in a child process. Check that the browser's pid is gone afterwards. Fix: wrap the hook's `rmSync` in
`try`/`catch` (with `maxRetries`), and register it after the launch, or kill before removing.

## 7. `UsbLocks.take` with a claim loops forever where there are no Web Locks, the mode `Locks` documents as "every take succeeds" (low, latent)

**Where:** `web/app/usb-live.ts:134-144` and `web/app/locks.ts:50-53`.

**Sequence:** with no `navigator.locks`, `Locks.take` returns `true` without putting the lock in `held`.
`UsbLocks.take(lock, { by })` then finds `!this.mine(lock)` and `continue`s. Each turn awaits an already-resolved
promise, so the loop is a microtask spin that never yields to timers or events: the page (or a Node test) hangs at
100% CPU.

**Why it's wrong:** `locks.ts` explicitly supports the no-Web-Locks mode ("Node's tests may lack them"), and the
subclass's "let go between the grant and here" check turns that mode into a hang. Today it isn't reachable: Node ≥ 26
(the `engines` floor) has `navigator.locks`, and WebUSB/WebHID need the same secure context as Web Locks. A test
harness that stubs `navigator`, or a future runtime without the API, would hang rather than fail.

**Sure:** high (straight-line code).

**Confirming test:** in Node, `delete globalThis.navigator.locks` (or run with a stub `navigator`), then race
`new UsbLocks(store, () => 'm', () => {}).take('x', { by: {} })` against a 1 s timer from a worker thread or a child
process: it never settles. Fix: treat "no Web Locks" as held (record it in `held`), or skip the `mine` check when
`navigator.locks` is absent.

## Checked and found fine

- **`UsbPorts.close`:** pending requests are rejected before the connectors empty. A detach under way then finds its
  record gone in its `finally`, so it doesn't free or drop early, and its claim goes with `dropAfter`. A second close
  (a stop during a panic's tail) adds a `dropAfter` with the sooner `closed`. The first to settle drops the claim, and
  the later one finds no claim. An attach whose lock take ends after the close sees `closed` in `refusal(true)` and
  drops only its own claim.
- **`UsbLocks.dropAfter`/`closing`:** the chain via `Promise.all` makes `closing` wait for the latest close, at most
  the panic tail's 2 s past the stop's close. That is inside `takeFrom`'s 8 s.
- **`UsbRun.letGo`:** a lock with no current connector waits for `closing` and then drops without a claim (the other
  tab takes it). An attach caught between the grant and its claim retries through `mine()`.
- **Same-page restarts:** `power-actions.restart`, `snapshot-restore` and the disk actions all
  `await runner.stop()`, and `#stopRun` awaits `r.close()` (the same promise as `ended`'s), so a new run's worker
  doesn't open a device the old worker still holds. A Restart during a panic tail starts the close at once, and the
  tail's later `r.close()` is the same promise. `#letGo` is guarded by `r.live()`.
- **The `detaches` WeakMap:** a second detach of the same record (a save's `detachAll`, another tab's ask, a timed-out
  attach's own detach) shares the first's promise. A record is never placed again after its detach, so a settled
  entry can't be returned for a new attach.
- **The worker's `Usb.detach`/`attach` ordering:** an attach after a detach waits for the detach's `me.done`. A
  detach waits for the cancelled attach (bounded). `Usb.close` waits for both kinds (bounded) and is idempotent.
- **The X11 harness's `Server::kill`:** the lock is checked against the zombie's pid before removal. No other
  server judges a zombie's lock stale. A server that lost its display in `Server::on` is reaped by `try_wait` and its
  rival's files aren't touched. The sockets directory in `a_compositor_without_data_control_gives_way_to_x11` holds
  only the test's server's socket.
- **`tools/chromium.ts`:** each launch's TMPDIR is removed on `disconnected` (launch), on `close` (persistent
  context, which also fires on crash) and on a failed launch. Every launch in `tests/`, `tools/` and `bench/` (outside
  the `results/` archives) imports the helper. `tests/chromium.test.ts` checks the three paths.
- **The native snapshot harness (`core/tests/common/mod.rs:1086-1190`):** a cut budget's continuation runs the rest of
  the unbroken budget (`rest`, nested cuts included). It skips its first pump unless the cut part ended on a DEVICE
  exit, which is where the unbroken run pumps after polling. That holds also when the core reports the budget end
  first and the DEVICE exit at the continuation's step 0, since it polls and pumps at the same step. The input's
  arrival, the USB events and TX_FULL all fall on the unbroken run's boundaries. A snapshot that meets a TX_FULL exit
  is taken late, at the next budget end, which changes no delivery. `console_input_past_a_budget_survives_snapshots`
  covers cuts within and across budgets and at mid-budget deliveries.
