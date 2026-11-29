# review/names-pause-suspend: static review (origin/main dcdc0fc4)

Areas: the names servers in `net/ts`; pausing and resuming a machine (`web/vm.ts`, `web/coordinator.ts`, the device
host's `paused`, their callers); a start with a suspended copy and suspending (`web/app/worker-start.ts`,
`worker-saving.ts`, `worker.ts`, `web/device-host.ts`, `web/app/run/problems.ts`, `web/messages/en/machine.json`).
Read statically. Nothing was built or run. Line numbers are origin/main's. Each finding says whether it is certain or only possible.

## Ranking across both parts
1. N1 (high): a first lookup decides before its dissent has left the ask queue (member.rs).
2. P1 (high, possible timing): a snapshot or suspend during the restore's `loaded` wait starts the vCPUs before the page's record and the copy's drop (worker.ts, coordinator.ts).
3. N2 (medium): a partner that breaks protocol makes a new server's first round count as synced (server.rs `end_run`).
4. P2 (medium, certain): the suspended note tells the user to click a "Start" button that doesn't exist (machine.json).
5. N3 (medium-low): names dropped by the store's bound never resolve for a server's own guest.
6. P3 (low, latent): a resume during a pause still in flight leaves the backends paused while the vCPUs run.
7. N4–N7, P4, P5 (low): see below.

## The names servers (net/ts)

### N1. HIGH: a first lookup can decide before its `dissent` leaves the ask queue
- **Where:** member.rs `counted` (~l.2000–2010) sets `f.decide_at = now + DISSENT_WAIT` when the dissent is *queued* (`send_ask` puts it in `asks_out`). `flush_asks` (~l.1579) only moves `sent`/`sent_at` for `Share` asks. `firsts_tick` (~l.2068) runs `decide_first` at `decide_at` whether or not the dissent has gone out.
- **What goes wrong:** asks leave at `ASKS_PER_SECOND` = 4. The NAMES loop 6a fix timed rounds from when they left; the dissent wait never got that fix.
- **Scenario:** the guest resolves about 10 new names at once (a page loading several subdomains). That queues about 10 share asks plus their later rounds. Name X's first reply arrives and its dissent queues behind several seconds of asks. X is decided 0.7 s later on the share replies alone.
  - If the only replier in the share is a server holding another key's live chain for X (a younger competing claim), `decide_one` takes it. The honest holders, who would have dissented, never get asked in time.
  - Per names.md "What a member keeps", a first lookup keeps only a last entry, so a later run can't replace it on seniority. The wrong owner sticks.
  - If the dissent leaves more than `LATE_FOR` (3 s) after the decision, `end_first` has already dropped its nonce and the replies count as strays.
- **Certainty:** the mechanics are certain. Getting a wrong owner also needs a competing chain in the share.
- **Test:** a member test that fills `asks_out` past 4/s (several `first()`s), with one lying server in the first share and an honest holder outside it. Assert that `decide_first` runs before `Cmd::Ask { mode: Dissent }` is polled, or that the kept owner is the liar's. The fix would time `decide_at` from when the dissent left (track it like `sent_at`).

### N2. MEDIUM: a partner that breaks protocol makes a new server's first round count as synced
- **Where:** server.rs `end_run` (~l.2091), which does `self.round_ok |= !run.failed`. The breaches that end a run this way, in `on_sync_answer` (~l.2002):
  - a listing longer than `LIST_MAX`;
  - `Children` at depth ≥ 63;
  - `run_step` "past its bound".
- **What goes wrong:** the round-over block in `tick` (~l.1063) then takes `round_ended` → `synced = true`, although nothing was fetched. The rule from review/names finding 4 ("a first round whose every run failed doesn't count") is bypassed by failing loudly instead of silently.
- **Scenario:** a new server draws partner M, which holds a live name. M answers the root `sync` with a 65-entry listing. The run ends at once as ok and the server counts as synced holding only its own names. Until its next round (about 5 min, with no quick round because nothing came) it:
  - replies "none" to shares;
  - answers refreshes and the dialog's `ids` with nothing;
  - resolves its own guest's queries NXDOMAIN.
- **Certainty:** certain. M needs a registration and must be drawn.
- **Test:** a server_tests case where the only partner answers the first `sync` with `Listing` of `LIST_MAX + 1` entries. Assert that `synced` stays false and that the next round comes within `ASK_SOON`.

### N3. MEDIUM-LOW: names dropped by the bound never resolve for a server's own guest
- **Where:** server.rs `resolve` (~l.837) takes `&self` and returns `Answer::Nx` for anything not held once synced. It never calls `note_asked`. store.rs `bound` drops the youngest chains first, and those ids then sit in `dropped`, which sync skips for `DROPPED_FOR` (a day).
- **Scenario:** a server at `MAX_NAMES` or `MAX_BYTES` drops the newest registrations. Its own guest asks for one: NXDOMAIN. Sync won't fetch it for a day, and the server's node never asks the room, which a member would.
- **Certainty:** certain, but only in a room past 20,000 names or 128 MiB.
- **Test:** a server with `max_names` = N is given N+1 names, its guest resolves the dropped (youngest) one, and a sync round runs. It stays `Nx` and the id stays in `dropped`.

### N4. LOW: forged or double share replies inflate `share_count` and narrow `self.spread`
- **Where:** member.rs `counted` and `decide_first` (~l.2163).
- **What goes wrong:** `share_count += 1` counts every reply under the share nonce. The `server` field is self-declared, and an item plus its release from one server count twice. Any room member can read the asker's key from the ask, compute its reply tag and send many forged "none" replies. Past `REPLIES_FEW` that adds 3 to the spread, up to 15.
- **Effect:** later first lookups waste their first two rounds, costing about 1 s more each, until a lookup re-learns the spread. Correctness holds because of the dissent.
- **Certainty:** possible, low impact.
- **Test:** feed 9 forged `ReplyItem::None` with distinct `server` fields; `spread()` becomes `FIRST_SPREAD + 3`.

### N5. LOW: small leftovers after a run fails or a peer goes
- **A failed run still sends `have`:** when a request times out, `failed()` (~l.2208) clears `stack` and `gets`. When in-flight requests drain, `run_step`'s end (~l.2189) still sends `Have` for `run.have` to the partner that stopped answering. That is wasted, and it makes the other side issue `get`s.
- **Call backs outlive `gone(k)`:** `deferred` call backs (`CROSSED_WAIT`) aren't removed by `gone(k)` (~l.2224), so a call back can reopen a session to a peer the transport just forgot. The serve's transfer to it was already dropped by `xf.forget`.
- **Test:** a run whose partner never answers ends with no `Have` sent. A `Gone` during `CROSSED_WAIT` produces no `CallBack`.

### N6. LOW: a server's request refused for lack of proof gets no answer
- **Where:** server.rs `on_msg` server_only branch (~l.1786). It logs and returns without sending anything.
- **Effect:** the requester's run waits `REQUEST_TIMEOUT` (15 s) and fails. A server whose titles lapsed (so `proof_for` returns None) runs failing 15 s rounds every 5 minutes, and its first rounds burn `FAILED_ROUNDS` this way before it counts as synced holding nothing.
- **Certainty:** possible.
- **Test:** a server with no live title syncs with a partner: its run fails by timeout, not by an answer.

### N7. LOW: `stop()` keeps `synced`
- **Where:** server.rs `stop()` resets `failed_rounds`, `quick` and `nobody` so that "the next session's first rounds are its own", but keeps `synced`.
- **Effect:** a server that counted as synced only because nobody answered (alone), or through the `heard_unsynced` shortcut, answers questions and asks with "none" from the first instant of its next session, before that session's first round. This contradicts the comment's intent (`FAILED_ROUNDS` is dead after the first session); the effect is minor.
- **Test:** start alone (nobody answered, so synced), stop, start with a full partner present. Check whether a `share` is replied before the first round ends.

### N8. INFORMATIONAL: `seal_bare` heads are still 32 random bytes
- **Where:** lookup.rs `seal_bare` (~l.47). It seals names questions, asks and replies with a random head, so bit 255 is set in half of them. review/names finding 6 fixed only `Lookup::seal`.
- **Effect:** in practice none, since these events already differ from lookups by length and tag.

Checked and found sound (names):
- Transfers (resend schedule, windows, done list, buffer accounting).
- `drop_run_reqs` on run start and end.
- The ask-copy relay routing and dedup (`ask_copies`, `admit`, `replied` by nonce and key).
- Fetch prefix matching and contest bookkeeping.
- The deadline set: no spin found.
- `stop()` draining stale commands while there is no transport.
- Outside's fetch ids across `stop()`.
- The asker-life protection.


Checked and found sound (pausing): the coordinator's generation and release paths on an exit, an error and `close()` during a pause; STOP being checked before a released worker runs (so a close after a suspend runs no guest step); the pause's failure paths running the machine on; `failedResume`'s hand-over rule; the suspend's `dropping.settled` wait for drops begun before it.

## Pausing, resuming, a start with a suspended copy, suspending

### P1 (high, possible timing). A snapshot or suspend during the restore's `loaded` wait starts the vCPUs before the page's record and before the suspended copy's drop
`web/app/worker.ts:270-278`, `web/app/worker.ts:161-179`, `web/coordinator.ts:89-91` (`doPause`: `workers ??= start()`), `web/app/worker-snapshot.ts:165,184`.

`start()` posts `state('running')` in `booted()` (worker.ts:290), then waits in `postLoaded` for the page's `recorded` (the
invariant: "its vCPUs wait for the page's answer ... so the guest writes nothing before that record"), then calls
`replaced()` (the suspended copy's drop), then `run()`. But `running()` already returns a `Running` once `vm`, `session`
and `current` are set: it doesn't know the run hasn't begun. The toolbar enables Snapshot and Suspend on `running && !power.busy`
(web/app/Toolbar.svelte:56), so they are clickable in that window. A `snapshot` there calls `vm.pause()` ->
`coordinator.pause()` -> `doPause()`, whose `workers ??= start()` spawns the vCPU workers (they park at once), and
`pausedWrite`'s `finally { v.resume() }` then lets them run the guest, still before `recorded` and `replaced()`.

Scenarios:
- Load a snapshot with records onto a stored machine (the page's `restoreLoaded` writes IndexedDB before it answers), click
  Snapshot in that window: the guest runs and writes its disks before the restore is recorded. If the record is then
  refused (storage full: `restore-loaded.ts` stops the run), the restore is no longer "one that never loaded, undone
  whole": the disks have the guest's writes.
- Resume a suspended copy and suspend in that window (the window is short: `restoreLoadedOn` returns at once for a resume,
  but an automated client, e.g. the agent link, can hit it): `suspend` awaited `dropping.settled` *before* `replaced()` sets
  the drop of the old copy, so the drop (`dropSuspend(home)`, the same `suspend` file) runs while or after the new copy is
  written. Landing after the write's close it deletes the new copy while the page says "suspended, memory kept"; landing
  during it, removeEntry likely fails on the open handle (swallowed) and the copy survives. Which happens is timing; data
  loss is possible, not certain.
- Also: `run()` hasn't started, so nobody drains the console or posts status while the guest runs.

Test: a page test that loads a snapshot, holds the page's `recorded` answer (a stub `x.loaded`), sends `snapshot`, and
checks the steps counter stays 0 (it moves today). Fix direction: `running()` returns undefined (snapshot/suspend refused
with "not running yet") until `run()` begins, or the save awaits the start's run.

### P2 (medium, certain). The suspended note names a button that isn't there
`web/messages/en/machine.json` `worker-snapshot.suspended`: "... <ui>Start</ui> resumes it where it was. <ui>Boot instead</ui> ...".
Its own note says the markers frame the message bar's buttons (`machine:problems.resume`, `machine:problems.bootInstead`).
The bar's buttons are `Problems.suspended` = [Resume, Boot instead] (web/app/run/problems.ts:58), and the toolbar's start
button reads Resume while suspended (Toolbar.svelte `startAsOf`, `toolbar:Toolbar.resume`). No button says Start, so the
user is told to click a button that doesn't exist. Test: a `wording:` case that the suspended note's `<ui>` words are
among the bar's actions' labels (or fix the string to "Resume").

### P3 (low, certain but latent). A resume during a pause in flight leaves the backends paused with the vCPUs running, and `pause()` resolves true while running
`web/coordinator.ts:118-128,207-218`, `web/vm.ts:833-838,1226-1237`.
`vm.resume()` sends `devices.paused(false)` at once, and `coordinator.resume()` with state `pausing` only sets
`wantResume`. `doPause` then ends with `state = 'paused'; if (wantResume) resume();` and returns true, so `vm.pause()`
goes on to send `devices.paused(true)` *after* the earlier `paused(false)`. Result: vCPUs running, the backends held
(the only `Backend.paused` today is virtio-snd's: `snd-realtime.ts` `hold(true)` stops noting the core's takes, so a
batch that waits for one never gets its timeout) with no later `paused(false)`, and the caller is told "paused" while the
guest runs. Only the introduction does pause-then-resume without awaiting (guest-worker.ts:138-147), and it has no
backends, so nothing shows today; any future caller (or a device added to the intro) hits it.
Test: a Node test on a parallel VM with a stub backend recording `paused(on)`: `void vm.pause(); vm.resume();` -> the
last call recorded is `paused(true)` and `vm.paused().held` is false. Fix: `vm.pause()` re-checks `par.held()` before
`devices.paused(true)` (or the coordinator's wantResume path resolves false).

### P4 (low, certain). The introduction stopped while paused before its first run spawns fresh vCPU and compile workers after the close
`web/app/intro/guest-worker.ts:102-104,122-127`, `web/coordinator.ts:184-187`.
Pause arrives while the intro boots (vm undefined: no `vm.pause()`), so the loop waits at `await paused` with no vCPU
workers started. `stop()` calls `unpause()` then synchronously `vm.close()` (coordinator `closed`, `workers` undefined,
warm workers ended). The loop's continuation then calls `runAsync` -> `par.wait` -> `workers ??= start()`: new vCPU and
compile workers (`warm.take` hands out new ones after `end`) are spawned on the closed VM; `close()`'s loop over
`workers` already ran, so they are never ended with `endWithOwner`; the loop spins `runAsync` for ~50 ms (STOP exits don't
set `end`). They die with the intro worker when the page ends it, so this is waste plus exactly the late-worker pattern
#330's handling tries to avoid. Test: intro guest-worker test: start, pause before boot ends, stop; count Worker
constructions after `stopped` (expect 0). Fix: `if (stopped()) return;` after `await paused`, or `wait` refuses after close.

### P5 (low, certain). A second save during a suspend is told "A snapshot is being saved"
`web/app/worker-snapshot.ts:333-336` and `snapshots:worker-snapshot.saving` (`cantSave`, line 298): `snapshotting()` is
true for a suspend too (`begin()` in `suspend`), so a suspend asked during a suspend says "A snapshot is being saved.
Suspend the machine once it's done." (and a snapshot during a suspend says a snapshot is being written). The toolbar
disables both while `power.saving`, so this needs the agent link or a race. Test: worker unit test with two `suspend`
messages; assert the second's cause key.
