# Review: USB locks and connectors, Suspend during a save, the names tests' clock, spin's exit codes

A static review of origin/main at 4b127728. I ran nothing. Findings are ranked by severity, and each was checked
against the code. The last section lists what was checked and found fine.

## 1. A closed run's `UsbPorts` still accept an attach: a stale timer later drops the lock a new run holds (medium)

**Where:** `web/app/usb-live.ts:310-334` (`attach`), `:389-400` (`close`), `:263-282` (`request`'s timer), `:257-261`
(`free`). `web/app/areas/usb-attach.ts:117-146` (`#attach` captures `p` before the question).

**Sequence:**
1. The machine runs. The user clicks Attach on entry X, which another tab's machine holds (`UsbHeldError`), and
   the "Detach it there?" question opens. `#attach` has already captured `p = this.#m.run?.usb`.
2. While the question is open, the user stops the machine. `Runner.ended` calls `r.usb.close()`, which clears
   `pending`, `reserved` and `connectors`, sets `port.onmessage = null` and closes the port. It does **not** mark the
   ports closed, and `emptied` stays false.
3. The user answers yes. `takeFrom` asks the other tab, which detaches X and says "taken". This page takes the lock,
   then calls `p.attach(...)` on the closed ports. Every check passes: not emptied, connector empty, nothing reserved,
   and `locks.take` returns true. `connectors[c]` is set, and `request` posts to the closed port, which silently drops
   the message. A 30 s timer starts.
4. Within those 30 s the user starts the machine again. `attachAtStart` attaches X on the new run's ports, and
   `locks.take(X)` returns true at once (`held.has`: the `Locks` object is the page's, shared across runs).
5. The old ports' timer fires. `pending.get(c)` is still its own entry, so it runs `free(c)`, then
   `locks.drop(usbLock(X))`. **The lock is released while the new run has X attached.** Another tab's attach of X now
   takes the lock with no question asked, and both machines open the device. In any case, the user also sees "no
   answer" (`usb:usb-live.noAnswer`) 30 s after the stop, and the other tab lost X for nothing.

The same happens without the question whenever `close()` lands while an attach awaits `locks.take`, but that window
is only a few ms.

**Why it's wrong:** `free()` drops a lock by name, not the hold that this `UsbPorts` took. A `UsbPorts` that outlives
its run keeps acting on the page-wide `Locks`.

**Confirming test** (tests/usb-page.test.ts, Node has `navigator.locks` there):
1. Make a `UsbPorts` on a `MessageChannel` with `UsbLocks` A, then `close()` it.
2. Call `ports.attach(0, pico, 'e', 200)` and ignore its rejection.
3. Make a second `UsbPorts` on the same `locksA`, with the fake worker, and `attach(0, pico)` there.
4. Wait 300 ms, then assert that `locksB.take(usbLock(pico))` is still false.

It fails today. A fix: a `closed` flag that `attach` refuses on (with `refuse`) after each await, plus a per-attach
token, so that a stale `free` drops only a hold its own attach took.

## 2. "Detach it there" takes the device from the other tab before checking that this machine can take it (medium-low)

**Where:** `web/app/areas/usb-attach.ts:139-145` (`takeHeld`'s take: `locks.takeFrom`, then `attach()`), and
`web/app/usb-live.ts:321-329` (the refusals, checked only inside `attach`).

**Sequence:**
1. The user's Attach of X is refused with `UsbHeldError`, and the question opens.
2. Meanwhile the ports become unable to take X. Any of these does it:
   - a Snapshot or Suspend empties them (`detachAll`, so `emptied`);
   - another device lands on X's connector (the start's loop, a plugged-in entry);
   - the connector is reserved for a device a save brings back;
   - the run stops (finding 1).
3. The user answers "Detach it there". `takeFrom` sends `usb-release`, and the other tab's `letGo` detaches X from
   its running guest and says "taken".
4. Only then does `UsbPorts.attach` refuse (`UsbEmptiedError`, `connectorTaken` or `connectorInUse`) and drop the
   lock again (the FIX loop 55 change).

X ends up attached to neither machine. The other machine's guest lost a device it was using, and the user is told
"The machine is being saved. Try again…" or "Connector N is in use".

**Why it's wrong:** the release is irreversible and is asked for before the cheap, local refusals are checked.
docs/usb.md "Device locks" covers the lock being let go but not the other machine losing the device.

**Confirming test** (tests/snapshot-ports.test.ts style, two Stores):
1. Hold X in tab B.
2. Start tab A's Attach and keep the confirm open.
3. Run `ports.detachAll()` in A, then answer yes.
4. Assert that B still has X attached (today B's release callback ran).

A fix: run the refusals (emptied, busy, `inUse`, closed) before `takeFrom`, for example with a
`UsbPorts.canAttach(connector, device)` called in the take step.

## 3. A detach can be settled by the attach's answer that was already on its way (low-medium)

**Where:** `web/app/usb-live.ts:220-239` (`stateHeard`), `:263-282` (`request`), `:347-358` (`detach`), `:364-372`
(`detachAll`). Worker side: `web/usb.ts` `attach` / `detach`.

**Sequence:**
1. An attach is in flight. For a virtual device (the built-in keyboard at the start's `syncKeyboard`, a game pad,
   Gadget Zero) the worker opens it synchronously and posts `usb-state attached` at once.
2. Before the page has received that message, `detach(c)` runs (Snapshot's `detachAll`, or the user's toggle off).
   `request` resolves the attach's pending, installs the detach's pending, and posts `usb-detach`.
3. The page receives the stale `attached`. `stateHeard` takes `pending.get(c)`, which is now **the detach's**, and
   resolves it. It also does `Object.assign(c, { state: 'attached' })` on the detaching connector.
4. `detach`'s `finally` frees the connector and drops the lock. `detachAll` returns, and the save goes on. All of
   this happens before the worker's `detached` (the real answer) arrives. That answer then finds no connector and no
   pending, and is ignored.

The worker already guards the mirror case: "A cancelled attach was answered by the detach: a reply now would be
taken for a later request's" (web/usb.ts). The page has no matching guard, because `usb-state` carries no request id
and `stateHeard` doesn't check that the state matches the request kind.

**Effects:**
- A save can start while the device worker still has the device plugged. The core refuses a save with a plugged
  port, as the planted test in docs/usb.md shows.
- The lock is dropped one message early.
- The connector briefly reads "attached" while it's being detached.

The window is one message hop, so this is rare. It is a real ordering hole, though, and the docs name exactly this
interleaving: Snapshot pressed during the start's attach loop.

**Confirming test** (tests/usb-page.test.ts):
1. Give the fake worker a mode that answers `attached` to an attach but delays that answer until after it has seen
   the following `usb-detach`. It then posts `attached`, then `detached`.
2. Call `attach(0, zero)` without awaiting it, then `detach(0)`.
3. Assert that `detach` resolves only after the `detached` message.

A fix: settle a detach's pending only on `detached` or `error`, and drop an `attached` that arrives while a detach is
pending.

## 4. Two attaches of the same host device in one page: the loser is told another tab holds it (low)

**Where:** `web/app/locks.ts:39-56` (`take`: `held.has` is set only after the Web Lock is granted),
`web/app/usb-live.ts:325`, `web/app/areas/usb-attach.ts:139-145` and `:287-302` (`#again`).

**Sequence:**
1. While a save's devices come back, `#again(X)` calls `ports.attach(c, X)` and awaits `locks.take(X)`. The Web Lock
   request is pending and the connector isn't set yet.
2. The user clicks Attach on X's entry in the USB tab. `connectorOf(e.id)` is −1, so `ports.attach(c, X)` runs too.
   Its `locks.take(X)` also finds `held` empty and issues a second `ifAvailable` request. That request gets `null`,
   because this page's own first request holds the lock.
3. The loser throws `UsbHeldError`:
   - **If the user's attach loses**, the user is asked "X is used by another machine (unknown): Detach it there?".
     A yes runs `takeFrom` (nobody answers), then `attach`, which fails with `connectorTaken` naming X itself.
   - **If `#again` loses**, it says "X was left attached to … in another tab" (`held.left.unknown`), while X is
     attached here.

The same race applies to any two page paths that attach one device, such as the `connect` event and an offer taken
at once.

**Why it's wrong:** `Locks.take` doesn't de-duplicate its own in-flight requests, so a page can contend with itself.
The window is the Web Lock grant latency (sub-ms to a few ms), so this is cosmetic but confusing.

**Confirming test:** call `locksA.take(l)` twice in the same tick and assert that both resolve true. Today the
second resolves false. A fix: keep the in-flight request's promise in `Locks` and return it to a second `take` of
the same lock.

## 5. spin.test.ts decodes x1 as spin.c's exit code without checking the run ended in PSCI SYSTEM_OFF (low)

**Where:** `tests/spin.test.ts:160-161` (`exitWhy(r.x[1])`, `assert.equal(r.x[1], 0n, …)`), `web/test-guests.ts:93-159`
(`runToPowerOff` returns on any exit other than BUDGET, TX_FULL or DEVICE, with x0–x3 of the vCPU that exited).

**Sequence:** a JIT or core regression ends the run with `Exit.UNIMPLEMENTED`, or with a PSCI call other than
SYSTEM_OFF (a stray SYSTEM_RESET, for instance). `runToPowerOff` returns normally (maxSteps is 1e12), and `r.x[1]` is
whatever the guest had in x1. Two things follow:
- If x1 happens to be a value like 0x25, the failure reads "exit 37: CPU 1 never spun in the shape (shape 5, alias)".
  That is a confident, wrong diagnosis.
- If x1 is 0, the exit assertion passes. The test then fails later on `spin stop hello` or the line count, with no
  word about the real exit.

Other power-off tests check `[r.kind, r.x[0]]` against `[Exit.PSCI, PSCI_SYSTEM_OFF]` first (tests/snapshot.test.ts
`poweredOff`, heap, hoststall).

A smaller diagnostic gap: `E_SHAPE(kind, form)` drops the env (EL1 MMU off, EL1 MMU on, EL0), and every shape but
the aliases and xpage runs in all three. A failure at "shape 0" doesn't say which of them. The console has no
per-shape output before the end, so the env isn't recoverable.

**Confirming test:** plant an `hvc` with x0 = SYSTEM_RESET (0x84000009) and x1 = 0x25 in spin.c's shape loop and
build it. The test reports a K_START failure of shape 5 instead of the reset. The fix asserts kind and x0 before
`exitWhy`, and could fold the env into the code (for example `((kind * 3 + env) << 4) | form`: x1 is 64-bit, so the code needs no byte limit).

## 6. The names agent asks a due proof only when the wall clock has reached it, and waits at least 30 s otherwise; `steadyClock` keeps the tests from seeing this, and its comment misstates the cost (low)

**Where:**
- `tests/net/names-agent.ts:97-108` (`steadyClock` and its comment: "a step there delays an ask by its size").
- `web/names.ts:631` (a pending proof is asked only when `collect.next <= Date.now()`).
- `web/names.ts:675` and `:683` (the same pattern).
- `web/names.ts:487-498` (`start`'s timer is `Math.max(wait, 30_000)`, where `wait = next - Date.now()`).

**Sequence (production):**
1. The pass timer is set for `next - Date.now()` ms. `setTimeout` runs on the monotonic clock, and `next` is wall
   clock.
2. If the wall clock moved back, or ran slower than monotonic, between scheduling and firing, `Date.now()` is still
   short of `next` when the timer fires. Examples: an NTP step or slew, or a VM's guest-agent time sync (the dev VM
   steps back about 110 ms a minute and drifts about 1% against monotonic).
3. The ask is skipped, and the next timer is `max(remaining, 30 s)`, which is 30 s.

So the delay is at least 30 s, not "its size" as the comment says. With `retryMs` 0 in the tests the same skip left
claims Reserved (#344). `steadyClock` makes `Date.now` monotonic for the whole test process, so no test exercises a
wall clock that lags the timers. The tests restore `Date.now` to the steady function each time, and the wasm's WASI
realtime reads `Date.now` too, so the tests' own timing is consistent: I found nothing it breaks.

**Why it matters:** the impact is small (a 30 s delay against proofs that take minutes). But the agent's "is it due"
check has no tolerance, the test rig now guarantees that path is never taken, and the comment tells the next reader
that production is fine for the wrong reason.

**Confirming test:** in tests/names-agent.test.ts, run `agent.start()` with `retryMs` 1000 and a `Date.now` that lags
the steady clock by 50 ms from the stamp on. Assert that the collect happens within about 2 s. Today it comes about
30 s later. A fix: compare with a slack (`next <= Date.now() + 1000`), or let the timer's own firing count as due.

## Checked and found fine

- **`UsbPorts.attach`'s refusals:**
  - `refuse` drops the lock only when the device is on no connector, so a device attached elsewhere in the page
    keeps its lock.
  - The post-lock re-check catches a `detachAll` or a `refill` reservation that came while the lock was awaited.
  - `reserved.delete` happens only once the device is placed.
- **`refill(back)`, `unreserve`, `isFree` and `#plugBackIn`:**
  - The connectors are reserved per device key, the keyboard is excluded, and each one is released after its
    `#again`.
  - All are released in `#plugBack`'s `finally`, including on an early return.
  - Gadget Zero and pad toggles pick an `isFree` connector other than the keyboard's. A pad toggled on during
    plug-back makes `#again` skip it (`has`, the same JSON key).
- **`#back`:** it is assigned synchronously in every `plugBack` caller, including `#resumed`, `#over` and Suspend's
  error handler, so a following save's `emptyPorts` waits for it.
- **`#later`:** it is keyed by the ports object and consumed only for the same ports.
- **`SnapshotActions.suspend()`, `#alone` and `#kind`:**
  - A Suspend during a preparing or running save is refused and said.
  - `#kind` can be overwritten only when no save prepares or runs, because `save()` checks `power.busy` before
    `keep`'s `#alone`.
  - Every path that sets `power.saving` in `#suspend` clears it: the `!r.live()` branch, the job's error (including
    `Run.save` on a closed run and `failJobs`), and the `suspended` state.
- **Home's `#suspended`:** its poll ends on every such path.
- **spin.c's codes:**
  - Each code is distinct: 2–6, 16 + vector (0–15), and kind × 16 + form for kinds 2–8 and forms 0–11, so 32–139.
  - `exitWhy`'s tables match the C enums.
  - The host-gone path reports the host's error before the guest's code.
