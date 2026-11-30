# Review: the apk store, a template's owed renewal, saving a machine, the RAM map's live test

Static review of origin/main at 3ac9076b. I ran nothing: no tests, builds or guests. Findings are ranked by severity.
Each one says how sure I am. Line numbers are origin/main's.

## 1. A file save or a kept snapshot that reaches `#write` after its run has closed never settles, and the page stays "saving" until it is reloaded (high)

**Where:** `web/app/areas/snapshot-actions.ts:254` (`#saveFile` → `#write`), `:301` (`#keep` → `#write`), `:138-147`;
`web/app/run/run.ts:89-114` (`close`, `save`); `web/app/run/runner.ts:362-389` (`crash` → `stop` → `#stopRun`).

**Sequence (crash during the cache drop):**
1. The user saves to a file, or keeps a snapshot. `power.saving = true` is set, the input is held, and `#dropCaches()`
   waits for the agent's DROPPED (up to `DROP_WAIT_MS`, 15 s).
2. The machine worker fails (`worker.onerror`), or the GPU worker does. `Runner.crash` calls `r.failJobs`, but the map
   holds no jobs yet. It then calls `stop()`, and `#stopRun` awaits `r.close()`. The dead worker never says `stopped`,
   so `close` finishes after `CLOSE_MS + 1.5 s` (about 4 s): it terminates the worker and calls `failJobs` again, still
   on an empty map. `#closed` is now settled.
3. Only after that does `#stopRun` call `agent.end()`. `link.close()` settles the DROP wait with `'gone'`.
4. `#saveFile` goes on to `#write`, and `r.save()` adds a job to `#jobs` and posts to the terminated worker. Nothing
   will ever call that job's `done` or `error`: `close` has already run `failJobs`, and `#closed` stays settled.

**Result:** the `#write` promise never settles, so the `finally` in `#saveFile` or `#keep` never runs:
- `power.saving` and `power.paused` stay true, so `power.busy` stays true.
- Start, Restart and Retry refuse: `PowerActions.exclusively` returns false and `busy()` says "a save is under way".
- `DiskActions` loops forever at `disk-actions.ts:130` (`while (power.saving)`), and so does
  `PowerActions.rebooted` (`:120`).
- `#preparing` stays true, so every later save is silently ignored.
- For `#keep` the hang happens inside `m.store.writing(...)`. That callback holds the shared `WRITE_LOCK` forever, and
  `Store.sweep` (exclusive, `ifAvailable`) does nothing in any tab until this one closes.

This contradicts docs/frontend.md ("a save still in progress when the workers end fails … so the toolbar doesn't stay
saving").

**A second way in, without a crash:** the guest powers off or reboots by itself (`Runner.ended`, which closes the run
but leaves it the page's) while the save awaits something other than the DROP. For a file save that is
`dropDownload()` or `holdStaging()` (OPFS and Web Locks). For a kept snapshot it is `m.about()`, `askPersist()` or
waiting for `store.writing`'s lock. If `stopped` is handled before `r.save` posts, the result is the same hang. With
DROP the ordering happens to be safe: `ended` calls `agent.end()` synchronously, so the job is posted before
`stopped` arrives. `#suspend` re-checks `r.live()` after the DROP, which covers the crash case there, but `#saveFile`
and `#keep` re-check nothing between `#emptied` and `#write`.

**How sure:** high for the crash path; I traced every step above in the code. The window is real: about the first 11 s
of a 15 s DROP wait when the machine worker dies.

**Suggested fix and confirming test:** `Run.save` fails the job at once when `#closed` is set, and `#saveFile` and
`#keep` check `r.live()` or closed after their awaits. Test in Node: a `Run` over a fake worker; `close()` settles
(post `stopped`), then `save(..., job)`. Expect `job.error` to be called; today it never is. At the
`SnapshotActions` level: fake deps whose `agent.dropCaches()` resolves only after `r.close()` has settled. Assert that
`save({toFile: true})` settles and that `power.saving` is false afterwards.

## 2. A pin that resolves neither from the store nor from the live indexes still leaves a new dated snapshot, which moves every image's unpinned dependencies (medium)

**Where:** `images/apk-store.sh:64-68` (and `_apk_store_snapshot`, `:37-47`).

**Sequence:** any `apk_add` or `apk_stage` whose plan fails with `unable to select` takes the live indexes into a new
`$APK_STORE/<branch>/<now>/` directory (line 66). That happens for a typo'd pin, a pin newer than the live index, or a
conflict between pins, and not only for a pin that left the repositories. The second `_apk_store_plan` (line 67) then
fails and the build stops, but the new directory stays in the store. From then on every Alpine-built image resolves its
unpinned dependencies against that newest index. So a failed attempt to build image A changes what images B, C and D
get the next time they are rebuilt, with their pins and `.inputs` unchanged. Each further failed attempt adds yet
another dated directory.

**Why it's wrong:** docs/images.md promises that unpinned deps "follow the newest stored index, which moves only when a
pin is bumped". Here the store also moves on a pin that failed, and on a conflict the store's indexes could have
answered. This is the drift the store exists to end: images coming out different from `images/SHA256SUMS` with their
pins unchanged. The cause is also hard to find afterwards, because nothing records which build added the directory.

**How sure:** high about the code path. That a dependency actually changes depends on what the live index has moved by
then.

**Suggested fix and confirming test:** take the snapshot into `.tmp`, run the second plan against it, and keep it only
if that plan succeeds. Test in `tests/apk-store.test.ts`: serve a mirror from the container (for example busybox
`httpd` over a copy of the ISO's repository) whose index lacks the pin. Run `apk_add e2fsprogs=0-r0`, then assert that
`$APK_STORE/<branch>/` still holds only `20260101T000000Z`. Today it also holds the new directory. (The existing "a pin
no index lists" case can't show this: its unreachable mirror makes the snapshot fail before its `mv`.)

## 3. An interrupted snapshot leaves a `<time>.tmp/` directory that the store then uses as a repository, for good (medium-low)

**Where:** `images/apk-store.sh:30` (the `"$_as_dir"/*/main` glob) and `:38-45`.

**Sequence:** `_apk_store_snapshot` downloads into `$_s.tmp/` and renames it only at the end. A build killed in between
leaves `20261130T101500Z.tmp/main/aarch64/APKINDEX.tar.gz`, complete or truncated. Causes include Ctrl-C, a
`timeout`, `podman stop`, or the VM's OOM killer. The cleanup `rm -rf "$_s.tmp"` (line 39) only removes a `.tmp` of the
same second.
- `_apk_store_repos`'s glob matches `*.tmp/main` like any dated directory, so the next builds list it as a repository.
- A complete index there is treated as the newest snapshot, with the drift of finding 2, and packages are fetched into
  `.tmp/`.
- A truncated index makes apk warn about or fail on that repository on every later build. That failure is not
  `unable to select`, so `_apk_store_ensure` prints the plan and returns 1. The build fails, with no hint that it is the
  store's own leftover.

**How sure:** high that the glob matches `.tmp` directories and that nothing removes them. Medium on exactly how apk
reacts to a truncated local index.

**Suggested fix and confirming test:** skip names ending in `.tmp` in the glob, or remove stale `*.tmp` directories at
the start. Test: create `$store/<branch>/20260102T000000Z.tmp/main/aarch64/APKINDEX.tar.gz`, either as a truncated copy
of the ISO's index or as an index of a different version. Then `apk_add ${e2fsprogs}`: it should install exactly as
without the leftover, and `/tmp/apk-store.repositories` should not name the `.tmp` directory.

## 4. A package the ISO's repository (`-X`) provides is still fetched from the mirror when a stored index lists the same version, and the build fails if the mirror has dropped it (medium-low)

**Where:** `images/apk-store.sh:71-86` (`_apk_store_ensure`'s loop), `:54-58` (`_apk_store_where`).

**Sequence:** take `alpine-user`, `alpine-demo` or `alpine-user`'s `apk_stage`, which call
`apk_add -X "$iso/apks" $USERLAND_TOOLS`.
1. Each planned package is looked up with `_apk_store_where`. For every store directory whose index lists that version,
   the file must be in the store, or it is downloaded from the mirror (line 81).
2. Suppose a stored snapshot was taken while e2fsprogs 1.47.4-r0 (the ISO's version) was still live, and no build had
   fetched that `.apk` into that directory. For example, `linux`'s build took the snapshot for `KERNEL_TOOLS`.
3. After Alpine bumps e2fsprogs, the first build that needs it through the store fails with "is in the store's index
   but neither in the store nor on the mirror". The `-X` repository has exactly that file.

**Why it's wrong:** the ISO is "frozen with the release" and is meant to be the first source (build.sh: "the other
images take what they can from the ISO's repository first"). The store makes such builds depend on the live mirror
again, which is what it exists to prevent. Even when the mirror still has the file, the download is needless and
copies ISO packages into the store.

**How sure:** high that the mirror is asked first and that its failure returns 1 before apk runs. Which repository apk
itself would take the file from when both list it, I can't tell statically. A fix that skips the download must make
sure apk takes the `-X` copy (for example, `apk fetch --simulate` or the plan's own repository).

**Confirming test:** the existing store of the ISO's index with `libcom_err-*.apk` removed and an unreachable mirror,
but with `apk_add -X "$iso" ${e2fsprogs}`. Expected: it installs (the ISO has libcom_err). Today: the "neither in the
store nor on the mirror" error.

## 5. The record keeps one overlay's debt: a second template restore overwrites the first one's, and choosing the first overlay again owes nothing (low)

**Where:** `web/app/renew-owed.ts:92-95` (`recordMark`'s `write`, with `owed: true`), `:99-102` (`read`).

**Sequence:**
1. A stored machine is restored from a template onto overlay o1. Its record says `renewOwed: 'overlays/o1'`, and no
   agent has renewed yet (none installed, an agent without `CAP.RENEW`, or simply not booted again yet).
2. The user restores a template snapshot again. The commit forks o3, and at `loaded` `write(r, 'overlays/o3', true)`
   replaces the record's `'overlays/o1'` with `'overlays/o3'`. Only the "not owed" branch keeps "another overlay's" mark.
3. The user picks o1 again (the Overlays dialog). `read()` compares `'overlays/o3'` with `'overlays/o1'` and returns
   false. After a reload no `#known` entry remains either.

**Why it's wrong:** o1 still holds the template's identity, but the run's agent isn't asked to RENEW, and a save of it
isn't flagged as a template's. Restoring that save on another machine then gives two machines the same machine id and
SSH host keys. The module's header promises the opposite: "the same one chosen again owes it still".

**How sure:** high about the logic; the sequence needs two template restores without a renewal in between.

**Confirming test** (tests/agent.test.ts, `storedMark`): record `{ id: 'm1', renewOwed: 'overlays/o1' }`, disk
`'overlays/o3'`. Call `restored(true, undefined)` and `await loaded()`, then switch the disk to `'overlays/o1'`.
`new RenewOwed(mark).owes()` should be true; today it is false. A fix can keep a set of overlays, or skip the write
when another overlay already owes and keep both.

## 6. The RAM map test's allowance for pages that still hold data (`kept`) leaves out free blocks the guest hasn't reported yet, and those are the ones the kernel hands out first (low-medium: a flake)

**Where:** `tests/page-ram.test.ts:135-149` (the `kept` count and the "64 MiB written counted" wait), `:161` (the
"cleared" wait).

**What the test assumes:** the only free memory that still holds old data is in buddy orders below
`page_reporting_order` plus the per-CPU lists. So the write's pages can land on at most `kept + 1024` pages that already
had data.

**Why that undercounts (Linux's free page reporting):**
- It reports a block of order ≥ r only about 2 s after a free notifies it, and each pass handles only part of a free
  list (its budget).
- Blocks of order ≥ r freed or merged recently are therefore still unreported and keep their old bytes. The test's own
  `ok(...)` runs (`awk`, `cat`, the shell's subshells), the guest's churn, and the per-CPU lists draining into the buddy
  all produce them.
- `__putback_isolated_page` puts reported blocks back at the free list's tail (FPI_TO_TAIL), so the allocator takes the
  unreported ones at the head first.
- None of them are in `kept`.

So `v.data >= before.data + 16_384 - kept - 1_024` can stay false for the whole 60 s, and the test fails with "64 MiB
written counted …" on a guest that is behaving correctly. #339's case, where the wait asked for 14,000 more pages and
only about 13,568 came, is the same mechanism.

**Related assumptions, less likely to bite:**
- `kept < 16_384` (line 141) fails the test outright on a guest whose free memory happens to be fragmented, rather
  than adapting.
- The "cleared" wait asks for a fixed 8,000 fewer pages, whatever `kept` was. Write pages that came out of sub-order-r
  fragments may not merge back to order r, so they are never reported.
- If `/sys/module/page_reporting/parameters/page_reporting_order` is missing, `cat` fails inside the `{ … }` while the
  command's status stays awk's 0. `r` is then empty and `kept` silently counts only the per-CPU lists.

**How sure:** medium. The kernel's behaviour is as I remember mm/page_reporting.c and mm/page_alloc.c. How often
unreported blocks exceed the 1,024 slack in this guest I can't measure statically.

**Confirming test:** log the shortfall `before.data + 16_384 - written.data` beside `kept` over about 10 runs (or run
the guest with `page_reporting.page_reporting_order` lowered). A shortfall above `kept + 1024` confirms the gap. A
sturdier check would not model the allocator at all. One option is to count the write's own pages: the `changed`
layer's sum, which the test already gathers as `moved`, is independent of where the pages land. Another is to have the
guest zero-fill and drop its free memory first (`echo 1 > /proc/sys/vm/compact_memory` and waiting for reporting).

## Checked and found fine

- `apk-store.sh`'s plan parsing (Installing, Upgrading and Replacing with `a -> b`), `_apk_store_where`'s awk (exact
  string match on the version line, store directories only), `apk_stage`'s copies, the `-X` handling (`apk_x` reset per
  call), and the hard links between snapshots of the same file.
- `RenewOwed`: `#set` updates `#known` synchronously and its write is awaited before `recorded`, so RENEWED can't race
  ahead of the restore's own write. `begin` resets `#restored` and runs synchronously at `Runner.start`, before any
  worker message. A restore that never loads (refused, storage full) leaves no debt, as its undo expects. `saveMachine`
  keeps `cur.renewOwed`, and the other whole-record writers create new records. `duplicateMachine` keeps `renewOwed`
  together with the same overlays.
- `SnapshotActions`:
  - `#alone` blocks a double press.
  - `#emptied` plugs back what it detached when the run moved on during the question.
  - `#resumed` runs once.
  - `#say` and `#failed` don't claim "still running" for a machine that stopped by itself.
  - A suspend after a crash during the DROP returns (`r.live()`), and its error path restores the input, the clock
    and the ports.
  - `dropDownload` and `release` swallow their errors, so `power.saving` isn't stranded before the `try`.
- `page-ram.test.ts`'s `ok()` markers (the echoed command can't match `<n<…>\d+>n>`), and its waits for looks (all
  bounded, keyed on `answers`).
