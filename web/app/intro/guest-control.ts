// What the introduction's guest worker does with the page's messages (intro/guest-worker.ts is its thread and its
// boot; docs/frontend.md "The introduction"): the run loop, a pause, a resume and the stop. Apart from the worker so
// that Node's tests drive it with a machine of their own (tests/intro-guest-control.test.ts).
import { Exit } from '../../core.ts';
import type { Vm } from '../../vm.ts';
import type { FromGuest, GuestStart, ToGuest } from './guest-protocol.ts';

/** What the loop uses of the machine. */
export type GuestVm = Pick<Vm, 'pause' | 'resume' | 'runAsync' | 'drain' | 'stats' | 'close'>;
/** The machine booted, and its framebuffer's drawing (stopped while paused, started again by a resume). */
export type Booted = { vm: GuestVm; screen: { start(): void; stop(): void } };
/** Boots the machine for `m`; undefined when a stop came meanwhile (what it made is left to the worker's end). */
export type Boot = (m: GuestStart, stopped: () => boolean) => Promise<Booted | undefined>;

/** The worker's message handler: `post` answers the page. */
export function guestControl(post: (m: FromGuest) => void, boot: Boot): (m: ToGuest) => void {
  let vm: GuestVm | undefined;
  let stopping = false;
  /** Whether a stop came (a function: the checker doesn't follow a variable another handler sets). */
  const stopped = () => stopping;
  /** Held while paused: the loop waits on it. */
  let paused: Promise<void> | undefined;
  let unpause: (() => void) | undefined;
  let screen: Booted['screen'] | undefined;
  /** The run can't go on: said once, and not of a run told to stop. */
  const fail = (err: unknown) => {
    if (!stopping)
      post({ type: 'end', state: 'failed', detail: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  };

  async function run(m: GuestStart) {
    const booted = await boot(m, stopped);
    if (!booted) return;
    const v = (vm = booted.vm);
    // A stop while it booted found no machine to close.
    if (stopped()) return v.close({ ending: true });
    screen = booted.screen;
    if (!paused) screen.start();
    // Paused too: the counters then stand still because the vCPU does, not because nobody reads them.
    const timer = setInterval(() => {
      const s = v.stats();
      post({ type: 'stats', stats: { steps: s.steps, blocks: s.jit.blocks } });
    }, 1000);
    try {
      for (;;) {
        if (paused) await paused;
        // A stop while paused (review/names-pause-suspend P4): the machine is closed, and a run would start its vCPU
        // workers anew.
        if (stopped()) return;
        const r = await v.runAsync(1e9);
        if (stopped()) return;
        const text = v.drain();
        if (text) post({ type: 'output', text });
        if (r.kind === Exit.BUDGET || r.kind === Exit.TX_FULL) continue;
        post({
          type: 'end',
          state: r.kind === Exit.PSCI ? 'off' : 'failed',
          detail: r.kind === Exit.PSCI ? undefined : `exit ${r.kind}`,
        });
        return;
      }
    } finally {
      clearInterval(timer);
      screen.stop();
    }
  }

  /** Frees what the start took: the vCPU's and the devices' workers, then (the page ends this worker) the memory. */
  async function stop() {
    stopping = true;
    unpause?.();
    screen?.stop();
    await vm?.close({ ending: true }); // the page ends this worker next (web/worker-end.ts `endWithOwner`)
    vm = undefined;
    post({ type: 'stopped' });
  }

  return (m) => {
    if (m.type === 'start') {
      run(m).catch(fail);
    } else if (m.type === 'pause' && !paused && !stopping) {
      paused = new Promise((resolve) => (unpause = resolve));
      screen?.stop();
      // A machine that ended meanwhile has nothing to pause (false): its end is said where the run loop sees it. A
      // pause that failed left the guest running (web/vm.ts `pause`) or broken, while the page shows it paused: the
      // run ends there, as a failure (the page stops it).
      vm?.pause().catch(fail);
    } else if (m.type === 'resume' && paused) {
      paused = undefined;
      vm?.resume();
      screen?.start();
      unpause?.();
    } else if (m.type === 'stop') {
      void stop();
    }
  };
}
