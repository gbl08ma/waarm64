// The introduction's guest worker's control (web/app/intro/guest-control.ts) with a machine of the test's own: what
// a pause, a resume and a stop do to its run loop, in the orders the page can send them. Node, no core.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Exit } from '../web/core.ts';
import { guestControl, type Booted, type GuestVm } from '../web/app/intro/guest-control.ts';
import type { FromGuest, GuestStart } from '../web/app/intro/guest-protocol.ts';

const START = { type: 'start' } as unknown as GuestStart;
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A machine that runs (each `runAsync` a short budget) and records what was asked of it; `pause` as `paused` says. */
function machine(paused: () => Promise<boolean> = async () => true) {
  const calls = { runs: 0, pauses: 0, resumes: 0, closes: 0 };
  const vm = {
    pause: () => {
      calls.pauses++;
      return paused();
    },
    resume: () => void calls.resumes++,
    runAsync: async () => {
      calls.runs++;
      await tick();
      return { kind: Exit.BUDGET, steps: 1, value: 0n, x: [] };
    },
    drain: () => '',
    stats: () => ({ steps: calls.runs, jit: { blocks: 0 } }),
    close: async () => void calls.closes++,
  } as unknown as GuestVm;
  return { vm, calls };
}

/** The control with a boot the test ends (`boot.resolve`), and what it posted. */
function control(vm: GuestVm) {
  const posted: FromGuest[] = [];
  let booted: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => (booted = resolve));
  const screen = { starts: 0, stops: 0, start: () => void screen.starts++, stop: () => void screen.stops++ };
  const send = guestControl(
    (m) => posted.push(m),
    async () => {
      await ready;
      return { vm, screen } satisfies Booted;
    },
  );
  return { send, posted, screen, boot: () => booted!() };
}

test("stopped while paused before its first run: the loop asks the closed machine for no run (review/names-pause-suspend P4)", async () => {
  const { vm, calls } = machine();
  const c = control(vm);
  c.send(START);
  c.send({ type: 'pause' }); // the frame out of view while it boots
  c.boot();
  await tick();
  assert.equal(calls.runs, 0, 'a run while paused');
  c.send({ type: 'stop' });
  await tick();
  await tick();
  assert.deepEqual(
    c.posted.filter((m) => m.type !== 'stats').map((m) => m.type),
    ['stopped'],
  );
  assert.equal(calls.closes, 1);
  assert.equal(calls.runs, 0, 'the loop ran the machine after its close (its vCPU workers spawned anew)');
});

test('a pause that fails is the run\'s end: the page is told, and nothing shows it paused while the guest runs on', async () => {
  const { vm, calls } = machine(async () => {
    throw new Error('planted: the pause failed');
  });
  const c = control(vm);
  c.send(START);
  c.boot();
  await tick();
  assert.ok(calls.runs > 0, 'it never ran');
  c.send({ type: 'pause' });
  await tick();
  await tick();
  assert.equal(calls.pauses, 1);
  const end = c.posted.find((m) => m.type === 'end');
  assert.ok(end, `the failed pause wasn't told: ${c.posted.map((m) => m.type).join(', ')}`);
  assert.equal(end.type === 'end' && end.state, 'failed');
  assert.match(end.type === 'end' ? (end.detail ?? '') : '', /planted: the pause failed/);
  c.send({ type: 'stop' });
  await tick();
});

test('a pause and its resume: no run between them, the screen stopped and started again, the machine told both', async () => {
  const { vm, calls } = machine();
  const c = control(vm);
  c.send(START);
  c.boot();
  await tick();
  c.send({ type: 'pause' });
  await tick();
  await tick();
  const runs = calls.runs;
  await tick();
  assert.equal(calls.runs, runs, 'it ran while paused');
  c.send({ type: 'resume' });
  await tick();
  await tick();
  assert.ok(calls.runs > runs, 'no run after the resume');
  assert.deepEqual([calls.pauses, calls.resumes], [1, 1]);
  assert.deepEqual([c.screen.starts, c.screen.stops], [2, 1]);
  c.send({ type: 'stop' });
  await tick();
  assert.equal(c.posted.at(-1)?.type, 'stopped');
});

test('stopped while it boots: no run, and the machine the boot made is closed', async () => {
  const { vm, calls } = machine();
  const c = control(vm);
  c.send(START);
  c.send({ type: 'stop' });
  await tick();
  c.boot();
  await tick();
  await tick();
  assert.equal(calls.runs, 0, 'a run after the stop');
  assert.equal(calls.closes, 1, 'the machine booted after the stop was never closed');
  assert.deepEqual(
    c.posted.map((m) => m.type),
    ['stopped'],
  );
});
