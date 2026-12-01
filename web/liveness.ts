// Per-vCPU liveness (BUG1's stress test, bench/stress): each vCPU worker
// (web/vcpu-worker.ts) times its `vm_run_cpu` calls into a small shared block,
// and the coordinator (or anything holding the block) reads it to tell a vCPU
// that is slow or stalled from one that is idle or busy. Host-side only: no
// core ABI. Times are epoch milliseconds (`performance.timeOrigin + now()`),
// comparable across threads.

/**
 * Doubles per vCPU: chunks, enteredAt, lastReturn, maxRunMs, maxRunAt, maxHostMs, maxHostAt, the last exit's kind, and
 * while the worker waits out an IDLE exit, the wait's deadline (epoch ms; Infinity: the vCPU has none) and the wake
 * word's value it waits to leave.
 */
export const SLOTS = 10;
export const CHUNKS = 0,
  ENTERED = 1,
  RETURNED = 2,
  MAX_RUN = 3,
  MAX_RUN_AT = 4,
  MAX_HOST = 5,
  MAX_HOST_AT = 6,
  KIND = 7,
  IDLE_END = 8,
  IDLE_WAKE = 9;

export const epochMs = () => performance.timeOrigin + performance.now();

/** A block for `ncpus` vCPUs, on a SharedArrayBuffer (posted to the workers). */
export const newLiveness = (ncpus: number) => new Float64Array(new SharedArrayBuffer(ncpus * SLOTS * 8));

/** One vCPU's view of the block, for its worker. `enter`/`leave` bracket `vm_run_cpu`; `handled` ends the host work after it. */
export function livenessWriter(block: Float64Array, cpu: number, now = epochMs) {
  const at = cpu * SLOTS;
  let left = 0;
  return {
    enter() {
      block[at + ENTERED] = now();
    },
    /** `vm_run_cpu` returned, with an exit of `kind`. */
    leave(kind = -1) {
      const t = now();
      const run = t - block[at + ENTERED];
      block[at + CHUNKS]++;
      block[at + KIND] = kind;
      block[at + ENTERED] = 0;
      block[at + RETURNED] = t;
      left = t;
      if (run > block[at + MAX_RUN]) {
        block[at + MAX_RUN] = run;
        block[at + MAX_RUN_AT] = t;
      }
    },
    /**
     * An IDLE exit's wait starts: until `ms` past the exit (none: the vCPU has no deadline) or the wake word leaving
     * `wake`. `idled` ends it.
     */
    idle(ms: number | undefined, wake: number) {
      block[at + IDLE_END] = ms === undefined ? Infinity : left + ms;
      block[at + IDLE_WAKE] = wake;
    },
    idled() {
      block[at + IDLE_END] = 0;
    },
    /**
     * The worker finished what the exit asked (a doorbell, a console drain), not counting an idle wait:
     * the time since `leave` is the host's own, and a long one is a stall outside the core.
     */
    handled() {
      const host = now() - left;
      if (host > block[at + MAX_HOST]) {
        block[at + MAX_HOST] = host;
        block[at + MAX_HOST_AT] = left;
      }
    },
  };
}

export type VcpuLiveness = {
  cpu: number;
  /** `vm_run_cpu` calls returned so far. */
  chunks: number;
  /** ms the vCPU has been inside its current `vm_run_cpu` call (0 while outside it: idle, or handling an exit). */
  runningMs: number;
  /** ms since its last return (0 before the first chunk). */
  sinceReturnMs: number;
  /** The longest call so far, and when it ended (epoch ms). */
  maxRunMs: number;
  maxRunAt: number;
  /** The longest host-side handling of a non-idle exit, and when it started. */
  maxHostMs: number;
  maxHostAt: number;
  /** The last exit's kind (web/core.ts `Exit`; -1 before the first). */
  exit: number;
  /**
   * While the worker waits out an IDLE exit: the ms left to the wait's deadline (negative: past it, still waiting;
   * Infinity: the vCPU has none) and the wake word's value it waits to leave. Undefined otherwise.
   */
  idleLeftMs?: number;
  idleWake?: number;
};

/** Reads the block (any thread). */
export function readLiveness(block: Float64Array, now = epochMs): VcpuLiveness[] {
  const t = now();
  return Array.from({ length: block.length / SLOTS }, (_, cpu) => {
    const at = cpu * SLOTS;
    const entered = block[at + ENTERED];
    const returned = block[at + RETURNED];
    return {
      cpu,
      chunks: block[at + CHUNKS],
      runningMs: entered ? t - entered : 0,
      sinceReturnMs: returned ? t - returned : 0,
      maxRunMs: block[at + MAX_RUN],
      maxRunAt: block[at + MAX_RUN_AT],
      maxHostMs: block[at + MAX_HOST],
      maxHostAt: block[at + MAX_HOST_AT],
      exit: block[at + CHUNKS] ? block[at + KIND] : -1,
      ...(block[at + IDLE_END] ? { idleLeftMs: block[at + IDLE_END] - t, idleWake: block[at + IDLE_WAKE] } : {}),
    };
  });
}
