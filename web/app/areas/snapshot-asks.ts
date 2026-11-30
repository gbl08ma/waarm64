// What a save (web/app/areas/snapshot-actions.ts) asks the run's workers first: whether a device refuses it now (the
// machine worker's `snapshot-check`), and how many bytes the 3D state would add (the GPU worker's `snapshotBytes`).
import type { ToGpuWorker } from '../../gpu-messages.ts';
import { fromWire } from '../../msg.ts';
import type { FromWorker, ToWorker } from '../protocol.ts';
import type { Replies } from '../run/replies.ts';
import type { SnapshotDeps } from './snapshot-actions.ts';

/**
 * `refusal` through the run's worker (`snapshot-check`): its device's reason as an error, or none; unanswered in time,
 * nothing is refused (the save decides).
 */
export const workerRefusal =
  (replies: Replies<FromWorker>): SnapshotDeps['refusal'] =>
  async (r, what) => {
    const post = (id: number) => r.worker.postMessage({ type: 'snapshot-check', id, what } satisfies ToWorker);
    const m = await replies.ask(post, { ms: 3000, fallback: { type: 'snapshot-check', id: 0 } });
    return m.type === 'snapshot-check' && m.refused ? fromWire(m.refused) : undefined;
  };

/** `askBytes` through the run's GPU worker (none: no 3D, nothing); unanswered within a second, none. */
export const gpuBytes =
  (replies: Replies<number>): SnapshotDeps['askBytes'] =>
  (r) => {
    const gpu = r.gpu;
    const post = (id: number) => gpu?.postMessage({ type: 'snapshotBytes', id } satisfies ToGpuWorker);
    return gpu ? replies.ask(post, { ms: 1000, fallback: 0 }) : Promise.resolve(0);
  };
