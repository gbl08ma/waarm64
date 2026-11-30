# Static review: sound's lifecycle, a machine's owed renewal, the overlays' tidy and USB on save, the names asks

Reviewed on origin/main at bba7e3ec. Read only: no build, no tests run. Findings are ranked by severity. Each one says
whether it is certain from the code or only possible.

## 1. Medium (certain): the microphone's own clock keeps running while the VM is paused, so a resume gives a burst of silence

`web/snd-realtime.ts` `micSource`: `hold: (on) => bound.hold(on)` (line 609) holds only the completion bound. The own
clock, `ran(t) = before + (t - startedAt) * rate` (line 536), keeps counting through the pause. While paused,
`bound.allows` is false (line 162), so `given` stays where it was. On the resume every waiting message passes
`given + frames <= ran(t)` (line 572). The bound lets through a buffer less a period at a time, and each message the
guest posts again resets it (`posted`), so the guest takes those messages as fast as it can repost them until `given`
catches up with the clock.

The ring sink doesn't do this: its own clock moves `READ` only over frames that are in the ring, and `base` resets
whenever the ring runs dry. The source's own comment says the clock starts afresh "at each switch and START so neither
side makes a burst". A VM pause is not covered.

**Scenario:** `arecord` runs on a machine without a page microphone (own clock). The user takes a snapshot, which
pauses the VM for about 3 s. Right after the resume the guest receives about 3 s of extra silent frames within a few
hundred ms. The pause is also not guest time, because the page sets the guest clock again afterwards. So the recording
gains 3 s that never happened, and the capture's timing runs ahead of the guest's clock. This happens on every
snapshot or Suspend that fails while capture is running.

**Test:** `micSource({ schedule: false, now: fake })`, then `start`, and post a buffer of messages. Pump and repost
each completion as a guest would. Call `hold(true)`, advance the fake time 10 s with pumps, then `hold(false)`. Count
the frames completed in the next 1 s of fake time. Expect about `rate`. The current code completes about `11 * rate`,
bounded only by how fast the test reposts.

**Fix direction:** at `hold(false)`, restart the clock from what was given: `[before, startedAt] = [given, now()]`, as
`start` and the live switch already do.

## 2. Medium (certain in code, reachable on a transient page): every transient machine shares one owed-renewal key, so a later disk gets RENEW

`web/app/renew-owed.ts`: `recordMark.key()` is `''` for every machine that isn't stored (line 74). `RenewOwed.#known` is
a `Map` that lives as long as the page (line 25). `loaded()` writes `#known.set('', true)` after a template's restore.
Nothing clears that entry when the page's transient machine changes: `m.chosen` is set again in
`web/app/areas/disk-actions.ts:209/274`, and a snapshot file can replace the transient machine
(`snapshot-restore.ts` "a transient machine replaced by the one the file holds"). Only an agent RENEWED clears it.

**Scenario:** on a page with no stored machine, the user loads a template snapshot file. They stop it before the
agent's RENEWED: the first seconds, a guest that never comes up, or Off. They then open another disk image as the root
disk and start it. `begin()` finds `owes()` true through `#known.get('')` and calls `link.renew()`. The agent of that
unrelated guest then renews its identity: new `/etc/machine-id`, new random seed, regenerated SSH host keys, and a
SIGHUP to sshd. A save of that guest is also flagged as a template (`owesRenew`). The same leak happens the other way:
a RENEWED on one transient run clears the debt that a later template load is owed.

**Test:** in `tests/agent.test.ts` (`RenewOwed`), use a mark whose `key()` returns `''` and whose `read()` returns
false. Call `restored(true, linkA)`, then `await loaded()`, then `begin(linkB)`. Today `linkB.owesRenew` is true.
**Fix direction:** keep a transient machine's debt only for the run or disk choice it belongs to. For example, key it by
the transient choice, or clear `''` when the transient machine changes.

## 3. Low-medium (certain): a Suspend that fails after its pause leaves the guest clock behind

`web/app/areas/snapshot-actions.ts`: on a successful snapshot the machine runs again through `#resumed` (line 141),
which calls `this.#d.agent.syncClock()` because "its clock, held during the pause, is set". Suspend's `error` callback
(lines 364-372) releases the input, `power.paused` and the USB ports, but never syncs the clock. In the worker,
`suspend` resumes the VM after a failed write (`web/app/worker-snapshot.ts:369`, `r.vm.resume()`), so the machine runs
on with a clock held still for the whole pause. A Suspend writes all of RAM, which can take many seconds. The page's
sleep check (`AgentActions` `SLEEP_GAP_MS`) doesn't notice, because the host's wall-clock offset didn't move.

**Scenario:** the user presses Suspend, the storage fills partway (`suspend.failed`), and the machine runs on. The
guest's clock now lags by the pause, and TLS, `make` and cron timing are off until the next sync.

**Test:** in the page's template or renew tests, use the tests' agent end and force a Suspend failure after the pause
(for example a storage-full staging write). Assert that a TIME frame is sent after the `suspend` error, as happens after
a snapshot. **Fix:** call `if (r.live()) this.#d.agent.syncClock()` in that error path.

## 4. Low-medium (possible): two saves can start at once; the loser plugs USB devices back in during the winner's save

`web/app/areas/snapshot-actions.ts`: `save`, `keep` and `suspend` check `power.busy` only on entry. `power.saving` is
set only after `#refused` (a worker round trip of up to 3 s), `#graphicsOk` (up to 1 s, or a dialog) and `#emptied`. A
second toolbar press or shortcut during that window (`keep` and `keep`, or `keep` and `suspend`) gets past the entry
check too. Both then call `emptyPorts`, which runs `p.detachAll()` on the same attached set. The first to resolve finds
`#ready` true and sets `saving`. The second finds `#ready` false (`busy`), and `#emptied` calls `plugBack(r, unplugged)`
with the devices it detached (lines 73-75). Depending on how the two `detachAll` calls interleave, that list can be the
real one, so the devices go back in while the winner is pausing or writing. The winner's own `plugBack` then has an
empty list.

**Scenario:** a double-click on Snapshot with a USB stick attached. The save is refused for USB in use, or it holds a
device the guest later sees disappear. After it, the devices are attached or not depending on which call won.

**Test:** in a unit test with fake deps, have `refusal` resolve after a tick and `emptyPorts` return a list after a
tick. Call `keep('a')` and `keep('b')` without awaiting either, then assert that `plugBack` with a non-empty list isn't
called while `power.saving` is true. **Fix direction:** set a "preparing" busy flag at entry, before the first await.

## 5. Low (possible): after a resume, the sound's completion bound can miss the vCPUs' running and stall a drain's last period

`web/vm.ts:837-843`: `resume()` posts `devices.paused(false)` to the device worker, then wakes the vCPUs at once
(`par.resume()`). `completionBound.hold(false)` (`web/snd-realtime.ts:141`) samples `resumedAt = ran()` whenever the
device worker handles that message. That worker is shared with the disks, so the message can arrive milliseconds
late. By then the vCPUs may have run, taken the completions the snapshot's drain left, and gone idle. `look` then
waits for the step count to move again (line 155) before it starts the wait that lets the period completing a whole
buffer through. A guest that is draining posts nothing and sits in WFI, so `takenAt` stays unset until some other
interrupt wakes a vCPU.

**Scenario:** `aplay` is draining when the user takes a snapshot. After the resume, its last period completes only at
the guest's next unrelated timer wakeup (up to seconds with NO_HZ), or the drain times out.

**Test:** unit-test `ringSink` with fake `ran`/`untaken`/`now`. Fill one buffer and pump until capped. Call
`hold(true)`, advance `ran` (the vCPUs ran after the resume), then call `hold(false)` with `ran` no longer moving and
`untaken() === 0`. The last item never completes. **Fix direction:** record the steps at `hold(true)`. Steps can't move
during the pause, so any later change means the vCPUs ran after the resume, however late the message came.

## 6. Low (certain, under load): a first lookup's queued share rounds outlive its first reply and its end, and still go out

`net/ts/src/room/names/member.rs`: `firsts_tick` queues the next share round once `round_due` passes (lines 2093-2098).
When many names are asked at once, that round waits in `asks_out` behind the rate. If the previous round's reply
arrives meanwhile, `counted` sets `first` (line 2040). The lookup then decides on the dissent's schedule and later
`end_first` (line 2173) removes it. Neither step removes its rounds still in `asks_out`, and `flush_asks` (line 1600)
removes only `Fetch` asks of ended contests. The stale round still leaves: it takes one of `ASKS_PER_SECOND`, delaying
live lookups' rounds and dissents. Because it is a wider round, it also makes every server reply from our tag's
budget. That spends the budget that live lookups' replies need, which `silence` then reads as the room's load
(SERVFAIL). The reply is dropped as "not ours, not a stray", so nothing shows it.

**Test:** a member test that asks for more names than fit in one second of asks. Answer one name's round 1 while its
round 2 is queued, then run to its decision and end. Assert that no `Cmd::Ask` with that nonce is emitted afterwards.
**Fix direction:** in `counted` (on `first`) drop that lookup's `Share` asks that are still queued, and in `end_first`
drop its asks of every mode.

## 7. Low (possible): a sync run whose `get` answers were dropped for room still counts as a good round

`net/ts/src/room/names/server.rs` `on_answer` (lines 1969-1990): items of a `Get(true, _)` answer that don't fit the
queue are dropped (`job_room`, `job_bytes_room`) and logged. The run then goes on with `run_done`, and its end in
`run_step` (line 2203) sets `round_ok |= !run.failed`. `run_step` sizes the `get`s it sends by job count only
(`job_room - waiting`), not by bytes. Each answer may also carry two items, since an 8-byte prefix can match two ids.
So items can be dropped even from a run that kept within its own room. A first round counts as synced, and those
names are never fetched again until a later round's sync finds the difference. Meanwhile the server answers as if it
didn't have them, which is the "answers NXDOMAIN for what it never fetched" problem the `failed_rounds` logic exists to
prevent.

**Test:** a server test whose partner answers a run's `get`s with items whose total exceeds `JOB_BYTES_PER_PEER`. Then
assert that the run is marked failed, or that the dropped ids go back to `run.gets`, rather than `synced` becoming true.

## Checked and found sound (for the record, not findings)

- `dropCutFill`/`dropCutFills` (`web/overlay.ts:1320`, `web/app/store.ts:389`). The import (`web/stored.ts`
  `importImage`) marks under the disk worker's lock and clears the mark (`endFill`) before the lock goes and before
  the record is written, so an import under way is never removed and an import that finished is never marked. A
  restore's fork that is cut off keeps its record and stays. An unreadable meta is taken as marked and decided under
  the lock.
- The ring hand-over: the worklet's copy-then-CAS and the sink's own-clock CAS can't both play the same frames. A frame
  that `fill` overwrote after an own-clock advance is never played, because the worklet's CAS fails and it plays
  silence. `release` moving `READ` under a running worklet is covered the same way.
- `ringSink`'s wake loop: `close` notifies `WAKE`, so the loop ends. A `start` within 5 ms of a `stop` reuses the loop
  that is still running (`waiting`).
- `vm.ts` `pause`/`resume` counting: a resume that comes during a pause wins and the backends aren't told, as
  documented. Overlapping pauses resolve together and each tells the backends `paused(true)`.
- `flush_asks`/`next_ask`/`deadline`: each pass removes or sends an ask, or stops. A `Fetch` waiting for `ready` is
  skipped, not stuck. `deadline` asks for a tick when the rate frees.
