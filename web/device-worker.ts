// The device worker (docs/devices.md): one per VM, holding
// every backend. On each DEVICE exit the vCPU rings the doorbell (word 0 of
// `bell`); the worker takes every device's events and requests, then writes
// the doorbell value it handled to word 1, which the vCPU waits on in
// deterministic mode. Console output goes to the owner as messages. If a
// backend throws, word 1 becomes -1 so the vCPU fails instead of waiting.
// `close` releases the backends' files (OPFS locks) and answers `closed`; the
// worker then ends with its owner, the machine worker (web/warm-workers.ts
// `endWithOwner`), not by itself.
import { CLOSE_MS, Devices, stateBuffers, type DevicesInit } from './devices.ts';
import { toWire, type Msg, type WireError } from './msg.ts';
import type { Hinted } from './balloon.ts';
import { answerBuffers, type InspectAnswer, type InspectQuery } from './surface.ts';
import { registerUsbOpener } from './usb.ts';
import { webHidOpener, type WebHidLike } from './webhid.ts';
import { webUsbOpener, type WebUsbLike } from './webusb.ts';

type Init = DevicesInit & { bell: number };

/**
 * Owner (web/device-host.ts `deviceHost`) → device worker. Every request but `init`, `release` and `close` has an id, which its
 * answer carries: `flushed`, `drained`, `saved`, `refusal`, or `disk` (`written` and `blocks`: a disk's changes for a
 * snapshot; `compact`, `hint` and `inspect`: a disk's surface, web/surface.ts).
 */
export type ToDeviceWorker =
  | ({ type: 'init' } & Init)
  | { type: 'flush'; id: number }
  | { type: 'drain'; id: number }
  | { type: 'save'; id: number }
  | { type: 'refusal'; id: number }
  | { type: 'written'; id: number; device: number }
  | { type: 'blocks'; id: number; device: number; blocks: Uint32Array }
  | { type: 'compact'; id: number; measure?: boolean }
  | { type: 'hint'; id: number; ms: number }
  | { type: 'inspect'; id: number; device: number; query: InspectQuery }
  | { type: 'release' }
  /** The vCPUs paused or resumed (`Devices.paused`): a `flush` after it answers once it's done. */
  | { type: 'paused'; on: boolean }
  | { type: 'close' };
/**
 * Device worker → owner: an `error` before `ready` is the start's, after it a backend's (`Devices.serve` threw: the
 * machine can't go on). A `fault` is a backend's error outside a request and outside `serve` (a timer's, a port's
 * handler, a rejection nothing handled): the backends serve on, and the owner tells the user. `unread`: a request
 * that couldn't be read (a `messageerror`), whose id is unknown.
 */
export type FromDeviceWorker =
  | { type: 'ready' }
  | { type: 'error'; message: string; error: WireError }
  | { type: 'fault'; error: WireError }
  | { type: 'unread' }
  | { type: 'console'; device: number; text: string }
  | { type: 'notice'; message: Msg }
  | DeviceAnswer
  | { type: 'closed'; stats?: unknown };
/** The answer to the request with the same id; `failed` when its handling threw (no backends, an answer not cloneable). */
export type DeviceAnswer =
  | { type: 'failed'; id: number; error: WireError }
  | { type: 'flushed'; id: number }
  | { type: 'drained'; id: number }
  | { type: 'saved'; id: number; state?: unknown[]; error?: string; wire?: WireError }
  | { type: 'refusal'; id: number; refused?: WireError }
  | {
      type: 'disk';
      id: number;
      written?: { blocks: Uint32Array; generation?: number };
      bytes?: Uint8Array;
      compacted?: { before: number; after: number };
      hinted?: Hinted;
      inspected?: InspectAnswer;
      error?: string;
    };

// The xHCI's real devices (docs/usb.md): WebUSB's and WebHID's, where this worker has them (the page grants them).
const nav = self.navigator as Navigator & { usb?: WebUsbLike; hid?: WebHidLike };
if (nav.usb) registerUsbOpener('usb', webUsbOpener(nav.usb));
if (nav.hid) registerUsbOpener('hid', webHidOpener(nav.hid));

let devices: Devices | undefined;
/** `init` came: a message that can't be read is a request's from then on, the start's before. */
let initialized = false;

const post = (m: FromDeviceWorker, transfer: Transferable[] = []) => self.postMessage(m, transfer);
const errorText = (err: unknown) => String(err instanceof Error ? err.message : err);
/**
 * Request `id`'s answer: `work`'s value through `answer`, or `failure` with the error if either throws or `work`
 * rejects (no backends yet, an answer that can't be cloned): every request is answered (docs/host-code.md §2.2).
 */
function reply<T>(
  id: number,
  work: () => T | Promise<T>,
  answer: (v: T) => void,
  failure: (err: unknown) => void = (err) => post({ type: 'failed', id, error: toWire(err) }),
) {
  let p: Promise<T>;
  try {
    p = Promise.resolve(work());
  } catch (err) {
    failure(err);
    return;
  }
  p.then(answer).catch(failure);
}
const diskError = (id: number) => (err: unknown) => post({ type: 'disk', id, error: errorText(err) });

self.onmessage = (e: MessageEvent<ToDeviceWorker>) => {
  const m = e.data;
  if (m.type === 'init') {
    initialized = true;
    start(m).catch((err: unknown) => post({ type: 'error', message: String(err), error: toWire(err) }));
  } else if (m.type === 'paused') devices?.paused(m.on);
  else if (m.type === 'flush')
    post({ type: 'flushed', id: m.id }); // after every earlier message
  else if (m.type === 'drain') {
    const id = m.id;
    reply(
      id,
      () => devices!.drain(),
      () => post({ type: 'drained', id }),
    );
  } else if (m.type === 'save') {
    // The backends' state for a snapshot (the owner has the devices quiet).
    const id = m.id;
    reply(
      id,
      () => devices!.save(),
      (state) => post({ type: 'saved', id, state }, stateBuffers(state)),
      (err) => post({ type: 'saved', id, error: errorText(err), wire: toWire(err) }),
    );
  } else if (m.type === 'refusal') {
    // Why a snapshot would be refused now, asked before it touches the machine (a failed ask refuses nothing: `save` decides).
    const id = m.id;
    reply(
      id,
      () => devices!.refusal(),
      (refused) => post({ type: 'refusal', id, refused }),
      () => post({ type: 'refusal', id }),
    );
  } else if (m.type === 'written') {
    // A disk's changes for a snapshot: the blocks its overlay holds, then their bytes in batches.
    const { id, device } = m;
    reply(
      id,
      () => devices!.written(device),
      (written) => post({ type: 'disk', id, written }),
      diskError(id),
    );
  } else if (m.type === 'blocks') {
    const { id, device, blocks } = m;
    reply(
      id,
      () => devices!.blocks(device, blocks),
      (bytes) => post({ type: 'disk', id, bytes }, [bytes.buffer]),
      diskError(id),
    );
  } else if (m.type === 'compact') {
    // The overlays compacted after a trim the page asked for (web/devices.ts `Devices.compact`).
    const { id, measure } = m;
    reply(
      id,
      () => devices!.compact(measure),
      (compacted) => post({ type: 'disk', id, compacted }),
      diskError(id),
    );
  } else if (m.type === 'hint') {
    // The balloon's free page hint before a snapshot (web/balloon.ts), answered when the guest said STOP or the wait ended.
    const { id, ms } = m;
    reply(
      id,
      () => devices!.hint(ms),
      (hinted) => post({ type: 'disk', id, hinted }),
      diskError(id),
    );
  } else if (m.type === 'inspect') {
    // A disk's surface or one of its ranges (web/surface.ts), from the maps in memory; the arrays transferred.
    const { id, device, query } = m;
    reply(
      id,
      () => devices!.inspect(device, query),
      (inspected) => post({ type: 'disk', id, inspected }, answerBuffers(inspected)),
      diskError(id),
    );
  } else if (m.type === 'release') devices?.release();
  else {
    // `close`. What the backends hold back (a shared folder's write sessions) lands first, and the USB devices are closed
    // meanwhile (the page lets go of their locks once this answers: web/app/usb-run-ports.ts `close`), bounded: a host
    // that doesn't answer doesn't keep the page (the workers' end closes the devices then).
    const usb = devices?.closeUsb();
    const drained = Promise.all([devices?.drain().catch(() => {}), usb]);
    void Promise.race([drained, new Promise((r) => setTimeout(r, CLOSE_MS))]).then(() => {
      const stats = devices?.stats(); // the blk devices' timers (spec `stats`), before close
      devices?.close();
      // No `self.close()`: a nested worker's own close goes through its owner, and Chromium strands it as it does a
      // `terminate` just before the owner's end (web/worker-end.ts `endWithOwner`). The owner's end ends this worker.
      post({ type: 'closed', stats });
    });
  }
};

// A request that can't be read (its clone failed: most likely memory): before `init` it is the start's (which then
// fails instead of waiting for good), after it the owner fails what it has in flight, not knowing which it was.
self.onmessageerror = () => {
  if (!initialized) {
    const err = new Error("device worker: its start couldn't be read");
    post({ type: 'error', message: String(err), error: toWire(err) });
  } else post({ type: 'unread' });
};

// A backend's error outside a request and outside `serve`: a timer's or an event handler's (an `error` event), or a
// rejection nothing handled (which no event of the owner's reports). Told to the owner, which tells the user; each
// error once (a timer that throws throws again), and not passed on as the owner's `error` event as well.
const told = new Set<string>();
const fault = (err: unknown) => {
  const key = errorText(err);
  if (told.has(key) || told.size >= 16) return;
  told.add(key);
  console.warn('waarm64: a device backend failed', err);
  post({ type: 'fault', error: toWire(err) });
};
self.addEventListener('error', (e: ErrorEvent) => {
  e.preventDefault();
  fault(e.error ?? e.message);
});
self.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
  e.preventDefault();
  fault(e.reason);
});

async function start(init: Init) {
  devices = await Devices.open(
    init,
    (device, text) => post({ type: 'console', device, text }),
    (message) => post({ type: 'notice', message }),
  );
  // The page's `?iostats` (bench/remote-disk): the blk timers whenever the page asks, between requests.
  if (init.specs.some((d) => d.type === 'blk' && d.stats))
    new BroadcastChannel('waarm64-iostats').onmessage = (e) => {
      if (e.data === 'ask') (e.target as BroadcastChannel).postMessage(devices!.stats());
    };
  post({ type: 'ready' });
  await devices.serve(new Int32Array(init.memory.buffer, init.bell, 2));
}
