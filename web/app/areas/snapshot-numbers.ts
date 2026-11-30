// A save's numbers for tools (`#message[data-snapshot]`, web/app/areas/message-bar.svelte.ts): what the benchmarks and
// the page's tests read of the last snapshot or Suspend (web/app/areas/snapshot-actions.ts).
import type { FromWorker } from '../protocol.ts';
import { messageBar } from './message-bar.svelte.ts';

/** A snapshot's end, as the worker says it. */
export type Done = Extract<FromWorker, { type: 'snapshot-done' }>;

/**
 * A snapshot's (`kind`: to a file or kept): the file's bytes, the pause's ms (and the devices' state's), the 3D
 * contents' bytes, the balloon's hint, where the time went (protocol.ts `SaveTimes`); and `more` (a file's `staging`:
 * whether it went through a staging file; a kept one's `id`).
 */
export function snapshotNumbers(
  kind: 'file' | 'kept',
  done: Done,
  more: Partial<Pick<Done, 'staging'>> & { id?: string },
) {
  const { bytes, pausedMs, stateMs, blobBytes, hintMs, hinted, phases } = done;
  messageBar.snapshot = JSON.stringify({ kind, bytes, pausedMs, stateMs, blobBytes, hintMs, hinted, ...more, phases });
}

/** A Suspend's: the copy's bytes, the pause's ms, where the time went. */
export function suspendNumbers(m: Extract<FromWorker, { type: 'suspend-done' }>) {
  const { bytes, pausedMs, phases } = m;
  messageBar.snapshot = JSON.stringify({ kind: 'suspend', bytes, pausedMs, phases });
}
