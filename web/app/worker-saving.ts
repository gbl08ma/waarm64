// The machine worker's save in progress (a snapshot's or a suspend's: web/app/worker-snapshot.ts): one at a time, and
// the worker's `stop` waits for it (web/app/worker.ts); and the gate a save asked before the machine's run waits at.
import { SAVE_STOP_MS } from './run/run.ts';

/** The save in progress: a snapshot's or a suspend's (none: none is). */
let saving: 'snapshot' | 'suspend' | undefined;
/** The save or suspend in progress ends: resolves then. */
let inFlight: Promise<void> = Promise.resolve();

/** A save (`what`: a snapshot's or a suspend's) starts: in progress until the returned call. */
export function begin(what: 'snapshot' | 'suspend') {
  saving = what;
  let end!: () => void;
  inFlight = new Promise((r) => (end = r));
  return () => {
    saving = undefined;
    end();
  };
}

/** The save in progress, a snapshot's or a suspend's, or none. */
export const snapshotting = () => saving;

/**
 * Resolves once the save or suspend in progress has ended (at once without one), or after `ms`: the worker's `stop`
 * waits for it, so a guest that powers off while a staged file is still copied after the resume doesn't cut it off.
 */
export async function saveSettled(ms = SAVE_STOP_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([inFlight, new Promise((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

/**
 * The suspended copy's drop under way (web/app/worker-start.ts `replaced`): a stop waits for it before the worker says
 * it stopped, and a suspend before it writes its own copy (a drop landing after that write would delete it).
 */
export const dropping = { settled: Promise.resolve() };

let opened!: () => void;
/**
 * The machine's run (web/app/worker.ts `run`): a restore's vCPUs start only once the page recorded it (`postLoaded`),
 * but the page enables Snapshot and Suspend at `running`, which comes before. A save, a suspend or their check asked
 * before the run waits for `begun`, which resolves too when the start ends or the machine is stopped without one.
 */
export const runGate = {
  /** The run has begun: a save may pause the machine. */
  runs: false,
  begun: new Promise<void>((r) => (opened = r)),
  /** The run begins (`runs`), or the start or the machine ended without one. */
  open(runs = false) {
    if (runs) this.runs = true;
    opened();
  },
};
