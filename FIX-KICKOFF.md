# FIX: the bug and flake backlog — kickoff

Drafted 2026-11-29 from the user's request ("a loop similar to PERF's, over the issues tagged as bugs or test
flakes"); **awaiting the user's confirmation** before loop 1. How it's worked and the queue: [FIX-HANDOVER.md](FIX-HANDOVER.md).

## Goal

Work through the open issues of type **Flake** and **Bug** that the dev VM (or the Mac host, for what needs a real
GPU) can reproduce and fix, one issue (or one small batch of one area) a loop, so the backlog shrinks to what is
waiting on someone else. Flakes come first: each one taxes every CI run and every loop after it.

For each issue: reproduce it, find the cause (not assuming it's in our code), fix it with a test that fails first,
and close it; or, when it can't be reproduced within a bounded attempt, leave what would catch it next time and
record the attempt on the issue. A cause in another project becomes an `upstream` issue with a minimal reproduction,
and a workaround here when one is sound.

## Scope

General-purpose: every area except those below. Not in scope (another track's, or not doable here):
- **Vulkan** (`vulkan` label): the VK4 track's.
- **`needs-human`** and **`upstream`** reports (#304–#313, #321, #322 and the like): they wait on a person or another
  project. A loop may *file* an upstream report; it doesn't work through the existing ones.
- **Cloud-only failures** (#36, #280): they reproduce only in a cloud session; a cloud session can take them.
- **Firefox** (#168 and the `browser-compat` issues): never blockers.

## Decisions taken

- A **fix is a fix of the cause**: no raised timeout, retry or skip that hides a flake without knowing why it fails.
  A test that waits waits on its condition (docs/testing.md "Waiting in tests"). A timeout may grow only when the
  cause is known to be the host's load and the test's bound was wrong for it, said so in the commit.
- **A flake's fix is shown by rates**: its failure rate before and after under the load that triggers it (many runs,
  bounded), in the issue's closing comment.
- **Can't reproduce**: a bounded attempt (about an hour of runs, under load where the issue says so), then the
  instrumentation that would name the cause next time (an assertion's message, a log line on failure), a comment
  with the attempt, and the issue left open, or closed as not reproducing when the attempt is strong evidence (loop
  106 of PERF closed #214 that way).
- **Guest-visible fixes and step counts**: a bug fix that is guest-visible (a fault taken correctly, an encoding made
  UNDEFINED) is pre-approved, as PERF's were; `tests/steps.txt` moves once, in its commit, with the reason.
- An issue whose fix turns out to be a design out of proportion to the bug stops there: the finding on the issue, a
  concrete follow-up, the next row.

## Needs the user's OK

Deploys, dependencies, host ABI changes (a design note in docs/abi.md first), changes to the label set, a kickoff
change. Everything else is the supervisor's call, reported in the loop's line.

## Validation

Each loop: its confirming test (failing before, passing after), the push tier for what it touched (`scripts/ci.sh`
plus the topic scripts of docs/testing.md's change table), green. A batch of small loops may share one push tier.
Out-of-context reviews of the touched areas every ~3 loops (CLAUDE.md).

## The end

The queue empty: every in-scope Bug and Flake closed, or reduced to a doable follow-up, or left open with its bounded
attempt recorded. Then the whole CI set green, the docs updated, PLAN.md's row set to done, this file and the
handover deleted.
