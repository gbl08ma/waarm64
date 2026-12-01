# Review: the device worker's USB attach and detach, the page's locks and folders, the X11 harness, native snapshot budgets

Static review of origin/main at 42ec9fa9. Nothing was run. Findings are ranked by severity. Each gives the place, the
sequence that triggers it, why it's wrong, how sure I am, and a test that would confirm it.

## 1. Stopping a run lets go of its USB device locks before the device worker has closed the devices (medium)

**Where:** `web/app/usb-run-ports.ts:322-334` (`UsbPorts.close` → `free` → `locks.drop`), called from
`web/app/run/runner.ts:350` (`ended`) and `web/app/run/runner.ts:393` (`#stopRun`, before `await r.close()`). The device
worker lets go of its devices only in `Devices.close` (`web/devices.ts:938` → `Usb.close`, `web/usb.ts:575`), which runs
when the machine worker stops. `Usb.close` calls `dev.detach()` and does not wait for `closing`.

**Sequence:**
- Tab A's machine has a WebUSB device attached.
- The user presses Stop, or the guest powers off, or the guest panics. `UsbPorts.close()` runs at once and drops every
  device lock.
- After a panic, the machine worker keeps running for `PANIC_TAIL_MS` (2 s) before `r.close()` even asks it to stop,
  and the device stays opened and claimed in A's device worker. After a Stop, the device is held until the machine
  worker reaches `Devices.close` and the WebUSB release and close end, which nothing waits for.
- Tab B's USB tab (`entryStates`) shows the device as plugged in and not held, and B attaches it. B's worker opens it,
  and `claimInterface` fails because A's handle still holds the interfaces (on Linux, usbfs answers EBUSY to a
  second handle). B reports claim-failed problems or an attach that failed.

**Why it's wrong:** docs/usb.md "A detach is answered once the device is let go of" says the page drops a device's lock
only after the worker has released and closed the device, so that another tab's open can't find the interfaces still
claimed. The page detach path keeps that rule. Stopping the run breaks it. The runner already keeps the *machine's*
lock and folders until the worker has closed the run (`ended` → `closed.then(#letGo)`). The USB locks should wait for
the same point, or for `Usb.close` to await each device's `closing`, bounded by `DETACH_WAIT`.

**Sure:** high that the lock goes before the device worker closes (from reading the code). Medium on the claim conflict
itself, which depends on Chromium and the host OS.

**Test:** in `tests/snapshot-ports.test.ts` style, build a Run with a fake worker that never says `stopped`, and real
`UsbPorts` with one claimed WebUSB identity. Call `runner.ended(run, { problem: 'panic' })` and query
`navigator.locks`: the device's lock should still be held until `stopped`. It is gone today.

## 2. A second detach of a connector that is already detaching frees it and drops its lock before the worker's answer (medium-low)

**Where:** `web/app/usb-run-ports.ts:178-182` (`request` resolves the pending request it replaces) together with
`web/app/usb-run-ports.ts:285-290` (`detach`'s `finally` frees the connector when its promise settles).

**Sequence:**
- The user detaches a WebUSB device. Detach D1 is pending, and the worker holds its answer for up to 5 s while the
  device releases and closes.
- During that window a second detach of the same connector starts. This can be a Snapshot or Suspend (`detachAll`,
  line 303, calls `detach(i)` for every connector that has a record, the detaching ones included), another tab's
  "Detach it there" (`web/app/areas/usb-attach.ts:158`), or a second click.
- D2's `request` finds D1 pending and calls `was.resolve()`. D1's `await` returns, and its `finally` sees
  `connectors[connector] === c` and calls `free`. That drops the device's lock and empties the connector, while the
  worker is still closing the device and D2 is still waiting for its answer.

**Why it's wrong:** this is the same early lock drop as finding 1, the hazard the worker's late answer exists to
prevent: another tab can take the device while this worker still has it claimed. The connector also looks free on the
page before the worker is done with it. A detach that finds a detach already pending should wait on that request's
answer, not cancel it.

**Sure:** high (from reading the code).

**Test:** a unit test of `UsbPorts` over a `MessageChannel` with a fake worker that answers `usb-detach` only when told.
Attach and answer `attached`, call `detach(0)`, then call `detachAll()`. Assert that `locks.mine(lock)` is still true
and `connectors[0]` is still set before the fake worker answers. Both are false today.

## 3. The X11 tests' `ONE` mutex serializes nothing under cargo-nextest; the display-less test can attach to another test process's Xvfb (medium: flaky, and it disturbs the other test)

**Where:** `agent/src/x11_test.rs:29-30` (`static ONE`, whose comment says "each one's child takes any display of the
user's it finds (another test's too)"), and `agent/src/x11_test.rs:577-633`
(`a_compositor_without_data_control_gives_way_to_x11`, `display: None` at line 609). `x11::displays`
(`agent/src/x11.rs:435`) with no hint takes every display that one of the user's processes names, lowest first.
`.config/nextest.toml` runs each test in its own process, all at once, with no test group.

**Sequence:** under `scripts/ci.sh` or `ci-fast.sh` (nextest), `shares_the_x_servers_clipboard_both_ways` (for
example) runs its own Xvfb on display :n1 in process P1. At the same time, the nodc test in process P2 starts its Xvfb
on :n2 > n1. Each process has its own `ONE`, so neither waits. P2's child scans `/proc`, finds both Xvfbs, and
connects to :n1 first (it has the cookie through that server's `-auth` file). It says SESSION, so the test's first
check passes. Then `x.copy(..)` on :n2 never reaches the child, and "an OFFER" panics after 5 s. Meanwhile the child
has taken :n1's clipboard (`host_offer(..., "back")`), which can break P1's paste assertions.

**Why it's wrong:** the mutex was written for threads in one `cargo test` process. CI uses one process per test, so
the case it guards against happens. The display numbers are pid-derived and spread over about 800, so which test loses
is random. The result is a flake that depends on timing.

**Sure:** high about the mechanism. Medium about how often it happens, which depends on how nextest schedules the
agent's tests together.

**Test:** run `cargo nextest run -p <agent crate> x11_test` with `--test-threads 8` in a loop, or start an Xvfb on a
low display by hand (`Xvfb :50 -auth <file>`) while the nodc test runs. The nodc test fails on "an OFFER". Fixes: a
nextest `test-group` with `max-threads = 1` for `x11_test::`, or give the nodc test a fake `/proc` or a private
`x11` directory so that only its own server is found.

## 4. The panic-tail case on Playwright's clock passes a page that closes a panicked run at once, without its tail (low-medium)

**Where:** `tests/snapshot-ports.test.ts:410-490`. The fake worker's `postMessage` is a noop (line 437), and every
assertion is about the lock and `folders.end`.

**Sequence:** change `Runner.ended` (`web/app/run/runner.ts:347-348`) so that a panic closes at once
(`const closed = r.close()`):
- `panic`: `justAfter` is held (no `stopped` yet), `tail` is held, and `closed` is gone after `stopped()`. Passes.
- `panic-then-start`: `stop()` shares the same `#closed`, `stopped()` resolves it, `#letGo` runs once, and `own()`
  succeeds. `ended`'s `closed.then` sees `r.live()` false. `afterTail` is `{ running: true, foldersEnded: 1 }`. Passes.

**Why it's wrong:** the panic tail is there so that the rest of the panic's trace reaches the terminal. A page that
stops the worker at once loses that trace, and this case doesn't notice. Nothing observes *when* the worker is told
`stop`. The fast-forward only matters for a page that has the tail. The commit says the planted bugs were "the tail's
close letting go without `stopped`" and "the tail's end dropping the next start's lock". Neither is "no tail".

**Sure:** high (I traced both cases by hand).

**Test:** record the fake worker's `postMessage` calls. Assert that no `{type: 'stop'}` was posted at `justAfter` in
the `panic` case, and that one was posted after the fast-forward. Plant `closed = r.close()` and check that the case
fails.

## 5. `Locks.take` grants a lock already held whatever its mode, and `useHere` keeps a lock across a failed `take`: a writer can serve under a shared lock (low)

**Where:** `web/app/locks.ts:51` (`if (this.held.has(lock)) return true`, the same for shared and exclusive), and
`web/app/folders-live.ts:323-330` (`useHere`: `takeFrom` gets the lock, then `take(a)` can return early with
`permission`, `unanswered` or `missing` and never drop it), `:282-289` (`setReadOnly` is refused only while `served`),
`:199`.

**Sequence:**
1. Folder F is attached read-only and held elsewhere. The user picks Use it here: `takeFrom(lock, { shared: true })`
   succeeds.
2. `take(a)` → the host grant's query answers "no" → `permission`. The shared lock stays held, and F isn't served.
3. The user turns Read-only off for the attachment. That is allowed because F isn't served, and `this.attached` is
   updated.
4. Allow access… → `take(a, true)` → `write` → `locks.take(lock, { shared: false })` → `held.has` → true. F is served
   writable while the page holds only a *shared* Web Lock.

Another tab's read-only machine can then take the shared lock and read F while this machine writes to it, which breaks
the one-writer rule the lock enforces (docs/shares.md). In the opposite direction (exclusive held, read-only wanted) it
only shuts readers out.

**Sure:** medium-high (from reading the code). It needs that sequence of user steps.

**Test:** tests/folders.test.ts over a memory store with a fake `FolderAccess` whose `query` answers false and then
true. Run `useHere`, `setReadOnly(false)` and `allow`, then `navigator.locks.query()`. The held mode for F's lock is
`shared` while F is served writable.

## 6. `take`'s re-check is by folder id, not by the run that asked: a take from a stopped run lands in the next run (low)

**Where:** `web/app/folders-live.ts:199-204` (and `begin`'s loop at `:159`, which iterates the array it started with).

**Sequence:** run 1's `begin` is in `take(a)`, waiting up to `grantWaitMs` for a host grant's query. The user stops
(`end`: `attached = []`, locks dropped) and starts the same machine again before the query answers. Run 2's `begin`
sets `attached` to the same attachments. Run 1's `take` resumes and passes the re-check (`a.id` is in run 2's list).
It writes `served` and `problems` for run 2. On a `directory()` failure it calls `locks.drop(lock)`, which can drop the
lock run 2's own `take` has just got and served under. Run 1's `begin` then also overwrites `this.names` and calls
`changed()`.

**Why it's wrong:** the loop-64 re-check is meant to catch "the machine stopped while the browser answered". It does
that only when the next run doesn't attach the same folder, and restarting the same machine is the common case.

**Sure:** medium. The window is the grant query (up to `GRANT_WAIT_MS`), and the harm needs a failure or a mode
change in that window.

**Test:** over a memory store, with a `query` that resolves only when told: `begin(m)`, then `end()`, then
`begin(m)` again (its query answering at once), then release the first query with a `directory` that throws. Run 2's
folder is then served without its lock.

## 7. After `DETACH_WAIT` gives up on a hung open, a new attach of the same device in the same worker races the old open, and can be closed under it (low)

**Where:** `web/usb.ts:303-306` and `:326-334` (the detach removes its entry from `attaching` after the bounded wait),
`web/webusb.ts:893-933` (`webUsbOpener` orders an open only behind a *detached* device's close, the `closing`
WeakMap), and `web/webusb.ts:348` (`if (!dev.opened) await dev.open()`).

**Sequence:**
1. Attach A's `open` is slow: `dev.open()` or `init`'s control transfers take more than 5 s. WebUSB has no deadline.
2. The page's detach cancels A. After 5 s the detach answers anyway and removes its entry, and the page drops the lock.
3. The page attaches the same device again on that connector (or on another). B finds no `before` and calls the
   opener. With nothing in `closing` for the device, B opens the device that A is still opening: either `open()` fails
   with "operation in progress", or B sees `opened` and runs `init` alongside A.
4. A's open then finishes. `ended(A)` → `letGo` → A's `detach` releases the interfaces and calls `dev.close()` on the
   USBDevice that B is using. B's transfers then fail with `InvalidStateError`. That isn't `NotFoundError`, so `gone`
   never fires, and the guest keeps a dead device that the page shows as attached.

**Sure:** medium. It needs an open that takes longer than 5 s.

**Test:** in `tests/usb*.test.ts`, a fake `WebUsbLike` whose first `open()` resolves only when told: attach, detach
(wait more than 5 s, or lower `DETACH_WAIT` for the test), attach again, then resolve the first open. Assert that the
second device's `dev.close` was not called while it is plugged.

## 8. WebHID's opener waits for a device's last close without a bound (low)

**Where:** `web/webhid.ts:325` (`await closing.get(dev)`), unlike WebUSB's `CLOSE_WAIT` (`web/webusb.ts:899-906`).
The comment on `DETACH_WAIT` (`web/usb.ts:104-107`) assumes the opener's wait is bounded at 3 s.

**Sequence:** a `HIDDevice.close()` that never settles (a wedged device or browser) makes every later attach of that
device in this worker wait forever. Each one times out on the page after 30 s, the page detaches, and that detach
answers after 5 s. The device can't be attached again until the machine restarts.

**Sure:** high about the code. Low about how often it happens.

**Test:** a fake `WebHidLike` whose `close()` never resolves: attach, detach, attach again. The second attach never
answers.

## 9. Native snapshot runs: a DEVICE exit exactly at a snapshot's step skips a pump the unbroken run makes (low; not sure it can happen)

**Where:** `core/tests/common/mod.rs:1100-1101` and `:1127` (the continuation's first pump is skipped when `cut`),
`:1141-1147`.

**Sequence:** in the unbroken run, a DEVICE exit in the middle of a budget is followed by `backends.poll` and a loop
iteration that pumps queued console input. If the snapshot's step is exactly where `vm.run` returns DEVICE with
`retired == budget - ran`, the cut run polls, breaks with BUDGET, takes the snapshot, and its continuation skips the
pump (`first && cut`). With bytes still queued (the RX ring was full), the unbroken run moves them at that step and the
cut run doesn't move them until later. `deliveries` and the guest's timing then differ.

**Sure:** low. It depends on whether the core can report DEVICE with the budget spent exactly. If it can't, this
cannot happen.

**Test:** a snapshot test whose snapshot step is a step where a DEVICE exit happens (find one by logging
`steps + ran` at DEVICE exits in an unbroken run), with input queued past the RX ring's size. Compare `deliveries`.

## 10. `Server::stop`'s kill path can remove another server's fresh lock and socket (low)

**Where:** `agent/src/x11_test.rs:285-289`.

**Sequence:** our server ignores SIGTERM for 5 s and is killed. Then `locked_by(n)` still reads our pid. Before the
two `remove_file`s, another test process's server judges our lock stale, replaces it and binds its socket. We then
delete its lock and socket. The read-then-remove is not atomic, which is the hazard docs/clipboard.md says `free()`
avoids.

**Sure:** high about the race. It is rare: it needs a server that hangs on SIGTERM.

**Test:** hard to make deterministic. A fix is to remove the files only if their inode or mtime is unchanged since a
read taken before the kill.

## Checked and found fine

- `web/usb.ts`: one attach or detach in flight per connector, in order. A detach cancels the latest attach, whether
  it is waiting for an earlier one or opening. A cancelled attach answers nothing and lets go of a device that opened.
  `gone` is a no-op once its attach is over. A detach's answer waits at most `DETACH_WAIT` even through chains (each
  wait is bounded and runs in parallel). A detach with nothing to wait for answers at once. Stale TDs are dropped by
  generation. TD tags are a 24-bit rolling counter in the core, so a late `done` can't complete a reused tag in
  practice.
- `UsbDevice.closing` in WebUSB (queued behind the device's `serial` chain, bounded by the glue) and WebHID.
  `webUsbOpener`'s `disconnect` listener is removed on every path.
- The page's timed-out attach (`usb-run-ports.ts:185-193`): the late answer is dropped by its `req`, and the connector
  and lock are kept until the detach that follows is answered. `byItself` during a pending detach waits for the
  detach's own answer.
- `Locks.holder`: concurrent asks each get the answer, the sets are cleaned up, and a stale set is never deleted.
  `UsbLocks.take`'s retry loop: it would spin without Web Locks, but the page needs cross-origin isolation (a secure
  context), so Web Locks are always there, and Node 26 has them too.
- The X11 harness's `free()`, `start_from`'s retry on a lost display, `TestDir` cleanup on a panic (field drop order
  in `Xvfb`), and the stale-lock test.
- The native harness's `rest` after a cut, with input and USB events at budget ends, TX_FULL and two snapshots in one
  budget (apart from finding 9).
