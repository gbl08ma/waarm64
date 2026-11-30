// virtio-snd's realtime ends (web/snd.ts; docs/audio.md "How it fits together"): the sink that writes into the page's
// ring (web/audio-ring.ts) and completes once the AudioWorklet played, the source that fills from the microphone's
// ring, the bound on their completions (`completionBound`), the sample conversions, and what they say on the page's
// port.
import {
  CAPACITY,
  GAP_OPEN,
  LATENCY,
  PLAYED,
  QUANTA,
  QUANTUM,
  RATE,
  READ,
  RUN,
  UNTAKEN,
  WAKE,
  WRITE,
  endGap,
  newRing,
  ringViews,
} from './audio-ring.ts';
import {
  FMT_FLOAT,
  FMT_S16,
  FMT_S32,
  SAMPLE_BYTES,
  type SndMixer,
  type SndParams,
  type SndSink,
  type SndSource,
} from './snd-proto.ts';

/** Reads sample `k` of raw frames as f32 in [-1, 1]. */
type SampleReader = (v: DataView, k: number) => number;
const readS16: SampleReader = (v, k) => v.getInt16(2 * k, true) / 32768;
const readS32: SampleReader = (v, k) => v.getInt32(4 * k, true) / 2147483648;
const readFloat: SampleReader = (v, k) => v.getFloat32(4 * k, true);
function sampleReader(format: number) {
  if (format === FMT_S16) return readS16;
  if (format === FMT_S32) return readS32;
  if (format === FMT_FLOAT) return readFloat;
  throw new Error(`no conversion from sample format ${format}`);
}

/** Samples of `frames` (raw, in `format`) as f32 in [-1, 1], interleaved as they come. */
export function toF32(
  frames: Uint8Array,
  format: number,
  out = new Float32Array(frames.length / SAMPLE_BYTES[format]),
) {
  const read = sampleReader(format);
  const v = new DataView(frames.buffer, frames.byteOffset, frames.byteLength);
  const n = out.length;
  for (let k = 0; k < n; k++) out[k] = read(v, k);
  return out;
}

/** What the page hears from a realtime sink on its port (web/audio.ts). */
export type SndToPage =
  | { type: 'start'; rate: number }
  /** The input stream started (the page opens the microphone at `rate`) or stopped (it closes it). */
  | { type: 'capture-start'; rate: number }
  | { type: 'capture-stop' }
  /**
   * `ms`: the time since the stream's START (a stream that ran: what the ring paced, the gaps included); `endMs`: of
   * that, the silence since its last frame played (a drained stream's end: the guest's STOP comes after its last
   * completion, which waits on the bound).
   */
  | { type: 'stop'; ms?: number; endMs?: number }
  /** Once a second with `stats`: the completions' timing (docs/audio.md "Measurements"). */
  | { type: 'stats'; stats: SndStats }
  /** The guest set its Master volume or switch (past its boot: web/snd.ts `booting`): the page's menu follows and keeps it. */
  | ({ type: 'mixer' } & SndMixer);
/** What the device hears from the page on the same port: the Sound menu changed (the guest is told). */
export type SndFromPage = { type: 'mixer' } & SndMixer;
/**
 * A second of a realtime sink: messages completed, the spread of the intervals between completions around a
 * period's length (ms: percentiles of |interval − period|), the pumps run, the ms they took, and how many of those
 * seconds' completions were on its own clock (no worklet playing).
 */
export type SndStats = {
  completions: number;
  jitterP50: number;
  jitterP99: number;
  jitterMax: number;
  pumps: number;
  busyMs: number;
  ownClock: number;
  capped: number;
};

/** How a realtime sink is woken to complete what was played: a timer, or the worklet's `WAKE` notify (with a timer's period as the wait's timeout). */
export type SndWake = 'timer' | 'worklet';

/** The pump's period, ms (the timer's, and the worklet wait's timeout). */
const PUMP_MS = 5;
/** The worklet counts as playing while its heartbeat moved this recently, ms. */
const LIVE_MS = 50;
const CAP_WAIT_MS = 10;
/** Two of a 100 Hz guest's ticks and a third for rounding: ALSA's check needs one tick past half the buffer's. */
const JIFFY_MARGIN_MS = 30;

/**
 * The bound on a realtime stream's completions (docs/audio.md "Linux driver behavior"): at most a buffer less a period since the
 * guest's last message. Linux's driver adds each completion to its position modulo the buffer and reports progress
 * from a work item that one run serves for any number of completions, so a whole buffer completed before that work
 * runs reads as none; only ALSA's jiffies check takes it for a full wrap, when more than half a buffer of the guest's
 * time passed since its last look (more than half its buffer's jiffies and one). So the period that would make a
 * whole buffer since the last message (a stream's end: a drain posts nothing more) waits until half a buffer's time
 * and `JIFFY_MARGIN_MS` (at least `CAP_WAIT_MS`) after the core had taken the batch's first completion: the guest was
 * running by then (the core takes completions when a vCPU runs), so its clock ran that long between its last look
 * (before the batch) and this completion, and the check holds even if its work runs late (under load, a restored
 * machine whose vCPUs start late). A drain's last period comes about that late anyway with four periods or more.
 * Takes made while the guest's clock doesn't run don't count (#202; each left a whole buffer completed that the guest
 * read as no progress, and its next write failed): none while nothing of the batch was given (a restored stream before
 * its vCPUs start, when there is nothing to take), and none while the vCPUs are paused (`hold`: a snapshot's own drain
 * takes them with the vCPUs out, then holds the clock). After a resume the wait starts once the vCPUs ran (`ran`, their
 * step count, moved since the pause): the drain may have taken every completion, so no take is left to see, and a
 * resume's message can come before the vCPUs leave the pause, or after they ran and went idle (the resume wakes them
 * as it posts the message, and this worker is shared with the disks), so the steps are taken at the pause, when they
 * can't move. While paused nothing completes at all: a paused VM's RAM stays as the pause left it (docs/platform.md
 * "Pausing a VM").
 */
function completionBound(untaken?: () => number, ran?: () => number) {
  /** Bytes completed since the guest's last message. */
  let since = 0;
  /** When the core was first seen to have taken this batch's completions, the vCPUs running. */
  let takenAt: number | undefined;
  let held = false;
  /** Completions given in this batch: the core can be seen to have taken some only once there are. */
  let given = 0;
  /** The vCPUs are paused (`hold`): what the core takes meanwhile isn't the guest's. */
  let paused = false;
  /** The vCPUs' steps at the pause (they don't move while paused). */
  let pausedAt: number | undefined;
  /** After a resume, the vCPUs' steps at the pause, until they moved: no take counts before. */
  let resumedAt: number | undefined;
  return {
    /** The guest posted a message: it saw what completed before. */
    posted() {
      [since, takenAt, held, given] = [0, undefined, false, 0];
    },
    /** The vCPUs paused (true) or resumed (false): the wait counts from a take seen after the resume. */
    hold(on: boolean) {
      if (on) [pausedAt, resumedAt] = [ran?.(), undefined];
      else [resumedAt, pausedAt] = [pausedAt ?? ran?.(), undefined];
      [paused, takenAt] = [on, undefined];
    },
    /**
     * A restored machine's stream: its held messages were posted again (`bytes` of them), and completions the old
     * device made may be in the restored RAM, not yet seen by the guest (a snapshot is taken with every completion the
     * core had: docs/audio.md "Linux driver behavior"). Counted as if the guest had had a whole buffer in flight.
     */
    restored(p: SndParams, bytes: number) {
      [since, takenAt, held, given] = [Math.max(0, p.bufferBytes - bytes), undefined, false, 0];
    },
    /** A pump at `t`: notes when the core has taken the batch's completions. */
    look(t: number) {
      if (paused) return;
      if (resumedAt !== undefined) {
        if (ran?.() === resumedAt) return;
        resumedAt = undefined;
      }
      if (given > 0 && takenAt === undefined && (untaken?.() ?? 0) === 0) takenAt = t;
    },
    /** Whether a message of `bytes` may complete at `t` (never while paused); true the first time it waits (for the stats). */
    allows(t: number, p: SndParams, bytes: number): [boolean, boolean] {
      if (paused) return [false, false];
      if (since === 0 || since + bytes <= p.bufferBytes - p.periodBytes) return [true, false];
      const wait = Math.max(
        CAP_WAIT_MS,
        (500 * p.bufferBytes) / (p.channels * SAMPLE_BYTES[p.format] * p.rate) + JIFFY_MARGIN_MS,
      );
      if (takenAt !== undefined && t - takenAt >= wait) {
        [since, takenAt, held, given] = [0, undefined, false, 0]; // a new batch
        return [true, false];
      }
      const first = !held;
      held = true;
      return [false, first];
    },
    /** A message of `bytes` completed. */
    done(bytes: number) {
      since += bytes;
      given++;
    },
  };
}

/**
 * The realtime sink (docs/audio.md "How it fits together"): a message's frames go into the ring (as f32 stereo) as soon as there's
 * room, and the message completes once the ring's read index passed its last frame, with `latency_bytes` the
 * browser's output latency (Linux makes it ALSA's `delay`: what's still to be heard after a period completes,
 * which is what A/V sync reads). The read index is the worklet's while it plays; else this sink's own clock moves
 * it at the stream's rate (a machine without a page, a page whose context waits for a click), so a guest never
 * stalls for want of a listener. Completions are made by `pump`, which runs on a timer or when the worklet notifies
 * (`wake`), never more than a buffer less a period at once (docs/audio.md "Linux driver behavior"): the rest waits for the guest's next
 * message (`completionBound`, counted across pumps, with `untaken` the core's completions not taken yet and `ran` the
 * vCPUs' step count). `close` ends it for good (the machine's close: no pump runs after it). `now` and
 * `schedule: false` are for tests (which call `pump` themselves).
 */
export function ringSink(
  o: {
    ring?: SharedArrayBuffer;
    port?: MessagePort;
    wake?: SndWake;
    stats?: boolean;
    now?: () => number;
    schedule?: boolean;
    untaken?: () => number;
    ran?: () => number;
    fault?: (e: unknown) => void;
  } = {},
) {
  const ring = o.ring ?? newRing();
  // A pump's error in the wake loop: reported as an uncaught error is (the device worker tells its owner, which tells
  // the user: web/device-worker.ts), and the loop goes on. `fault` is for tests.
  const fault =
    o.fault ??
    ((e: unknown) =>
      setTimeout(() => {
        throw e;
      }));
  const { h, data } = ringViews(ring);
  const now = o.now ?? (() => performance.now());
  const post = (m: SndToPage) => o.port?.postMessage(m);
  /**
   * A message: its raw frames (the device's copy, kept until they're all in the ring, where `fill` converts them to f32
   * stereo), how many are in the ring, and the ring position after its last (once all are).
   */
  type Item = {
    raw: DataView;
    read: SampleReader;
    mono: boolean;
    frames: number;
    at: number;
    end?: number;
    bytes: number;
    done: (latencyBytes: number) => void;
  };
  let items: Item[] = [];
  let p: SndParams | undefined;
  let running = false;
  /** The own clock: the read index it counts from, and when. */
  let base = { read: 0, t: 0 };
  let ownClock = true;
  /** When the stream started. */
  let startedAt = 0;
  /** On the own clock, dry: when the wait for the guest was last added to the ring's open gap (`GAP_OPEN`). */
  let dryFrom: number | undefined;
  let lastQuanta = Atomics.load(h, QUANTA);
  /** When a pump last saw the heartbeat move (the worklet is live for `LIVE_MS` after). */
  let quantaAt = -Infinity;
  /** The last pump's time: the quanta a pump sees were played after it. */
  let seenAt = 0;
  /**
   * When the worklet's last quantum seen ended, and (taking over) its first one began: the worklet plays in real time,
   * so a pump that comes late (the device worker is shared with the disks) places its quanta by their count, not by
   * when it saw them.
   */
  let quantaEnd = -Infinity;
  let quantaFrom = 0;
  const bound = completionBound(o.untaken, o.ran);
  // Stats (with `stats`): the second being counted.
  const st = { completions: 0, pumps: 0, busyMs: 0, ownClock: 0, capped: 0, dev: [] as number[], lastDone: -1 };
  let statsAt = now();
  let timer: ReturnType<typeof setInterval> | undefined;
  let waiting = false;

  const frameBytes = () => p!.channels * SAMPLE_BYTES[p!.format];
  /** `n` of `it`'s frames from its frame `from` into the ring's frames from `to`, as f32 stereo (a mono frame to both channels). */
  const put = (it: Item, from: number, n: number, to: number) => {
    const { raw, read } = it;
    if (it.mono) for (let f = 0; f < n; f++) data[2 * (to + f)] = data[2 * (to + f) + 1] = read(raw, from + f);
    else for (let k = 0; k < 2 * n; k++) data[2 * to + k] = read(raw, 2 * from + k);
  };
  /** Writes what fits of the messages not yet in the ring. */
  const fill = () => {
    let w = Atomics.load(h, WRITE) >>> 0;
    let room = CAPACITY - ((w - Atomics.load(h, READ)) >>> 0);
    for (const it of items) {
      if (it.end !== undefined) continue;
      const n = Math.min(room, it.frames - it.at);
      if (n === 0) break;
      const at = w % CAPACITY;
      const first = Math.min(n, CAPACITY - at);
      put(it, it.at, first, at);
      if (first < n) put(it, it.at + first, n - first, 0);
      it.at += n;
      w = (w + n) >>> 0;
      room -= n;
      if (it.at === it.frames) it.end = w;
    }
    Atomics.store(h, WRITE, w | 0);
  };
  const pump = () => {
    const t = now();
    const t0 = performance.now();
    if (running && p) {
      const q = Atomics.load(h, QUANTA);
      if (q !== lastQuanta) {
        const ms = (((q - lastQuanta) | 0) * QUANTUM * 1000) / p.rate;
        const after = Math.max(seenAt, startedAt);
        // A worklet that starts: its quanta end now, so the first began their time ago. One that played on: they go on
        // from its last (and stopped after them, if they took less than the time since).
        if (ownClock) [quantaFrom, quantaEnd] = [Math.max(after, t - ms), t];
        else quantaEnd = Math.min(t, Math.max(quantaEnd, after) + ms);
        [lastQuanta, quantaAt] = [q, t];
      }
      seenAt = t;
      const own = t - quantaAt >= LIVE_MS;
      const r = Atomics.load(h, READ);
      const avail = (Atomics.load(h, WRITE) - r) >>> 0;
      // A dry ring after sound was played is a gap, open in the ring's header (`GAP_OPEN`) so that a hand-over between
      // this clock and the worklet goes on with it: its wait from where the ring ran out (`base`'s timeline) to `to`.
      const wait = (to: number) => {
        const from = dryFrom ?? Math.min(to, base.t + (((r - base.read) | 0) * 1000) / p!.rate);
        Atomics.add(h, GAP_OPEN, Math.max(0, Math.round(((to - from) * p!.rate) / 1000)));
        dryFrom = to;
      };
      const played = Atomics.load(h, PLAYED) !== 0;
      if (own) {
        // Taking over from the worklet: from the end of its last quantum (or the start), so its silence since isn't
        // lost time (and a gap it had open goes on from there).
        if (!ownClock) base = { read: r >>> 0, t: Math.max(quantaEnd, startedAt) };
        else if (avail === 0) {
          // Dry: the clock waits for the guest from where the ring ran out; the wait is the open gap's.
          if (played) wait(t);
          base = { read: r >>> 0, t };
        }
        const adv = Math.min(avail, Math.max(0, (base.read + Math.floor(((t - base.t) * p.rate) / 1000) - r) | 0));
        if (adv > 0 && Atomics.compareExchange(h, READ, r, (r + adv) | 0) === r) {
          Atomics.store(h, PLAYED, 1);
          endGap(h);
          dryFrom = undefined;
        }
      } else {
        // The worklet took over (from its first quantum): a wait of this clock's goes on as the worklet's gap, which
        // counts its own quanta of silence from there.
        if (ownClock && avail === 0 && played) wait(Math.max(quantaFrom, base.t));
        dryFrom = undefined;
      }
      ownClock = own;
      // Completions: what the read index passed, within the bound.
      bound.look(t);
      const read = Atomics.load(h, READ);
      const latency = own ? 0 : Atomics.load(h, LATENCY) * frameBytes();
      while (items.length && items[0].end !== undefined && ((read - items[0].end) | 0) >= 0) {
        const it = items[0];
        const [ok, first] = bound.allows(t, p, it.bytes);
        if (first) st.capped++;
        if (!ok) break;
        items.shift();
        bound.done(it.bytes);
        if (o.stats) {
          st.completions++;
          if (own) st.ownClock++;
          if (st.lastDone >= 0) st.dev.push(Math.abs(t - st.lastDone - (it.frames * 1000) / p.rate));
          st.lastDone = t;
        }
        it.done(latency);
      }
    }
    fill();
    if (o.untaken) Atomics.store(h, UNTAKEN, o.untaken());
    if (o.stats) {
      st.pumps++;
      st.busyMs += performance.now() - t0;
      if (t - statsAt >= 1000) {
        const d = st.dev.sort((a, b) => a - b);
        const pc = (f: number) => (d.length ? +d[Math.min(d.length - 1, Math.floor(f * d.length))].toFixed(2) : 0);
        post({
          type: 'stats',
          stats: {
            completions: st.completions,
            jitterP50: pc(0.5),
            jitterP99: pc(0.99),
            jitterMax: d.length ? +d[d.length - 1].toFixed(2) : 0,
            pumps: st.pumps,
            busyMs: +st.busyMs.toFixed(2),
            ownClock: st.ownClock,
            capped: st.capped,
          },
        });
        Object.assign(st, { completions: 0, pumps: 0, busyMs: 0, ownClock: 0, capped: 0, dev: [] });
        statsAt = t;
      }
    }
  };
  /** Pumps while the stream runs: every PUMP_MS, or at the worklet's notify (PUMP_MS at most apart). */
  const schedule = () => {
    if (o.schedule === false || !running) return;
    if ((o.wake ?? 'worklet') === 'timer') {
      timer ??= setInterval(pump, PUMP_MS);
      return;
    }
    if (waiting) return;
    waiting = true;
    // An async loop: a throw in it would be a rejection nothing hears, ending it with `waiting` set, so that nothing
    // pumped again (no completion, the guest's next write an EIO). A pump that throws is reported, and the next goes on.
    void (async () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- stop() clears it while the loop waits
        while (running) {
          const w = Atomics.waitAsync(h, WAKE, Atomics.load(h, WAKE), PUMP_MS);
          if (w.async) await w.value;
          try {
            if (running) pump(); // eslint-disable-line @typescript-eslint/no-unnecessary-condition -- as above
          } catch (e) {
            fault(e);
          }
        }
      } finally {
        waiting = false;
      }
    })();
  };
  /** Stops consuming; the time since START if the stream ran. */
  const halt = () => {
    const t = now();
    const ms = running ? t - startedAt : undefined;
    // The gap open at the stop (the ring dry since its last frame), with the own clock's wait since its last pump.
    const open = Atomics.load(h, GAP_OPEN) / (p?.rate ?? 1);
    const endMs = running ? 1000 * open + (ownClock && dryFrom !== undefined ? t - dryFrom : 0) : undefined;
    running = false;
    Atomics.store(h, RUN, 0);
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    st.lastDone = -1;
    return { ms, endMs };
  };
  return {
    ring,
    pump,
    play(params: SndParams, frames: Uint8Array, done: (latencyBytes: number) => void) {
      p = params;
      // The frames are the device's own copy (web/snd.ts `gather`s them): kept, not copied again.
      const read = sampleReader(params.format);
      const samples = Math.trunc(frames.length / SAMPLE_BYTES[params.format]);
      const mono = params.channels === 1;
      const raw = new DataView(frames.buffer, frames.byteOffset, frames.byteLength);
      items.push({ raw, read, mono, frames: mono ? samples : samples / 2, at: 0, bytes: frames.length, done });
      bound.posted();
      fill();
    },
    start(params: SndParams) {
      p = params;
      running = true;
      Atomics.store(h, RATE, params.rate);
      // A new start: nothing played yet, no gap (a stream's end, or its pause, isn't one).
      Atomics.store(h, PLAYED, 0);
      Atomics.store(h, GAP_OPEN, 0);
      Atomics.store(h, RUN, 1);
      ownClock = false; // the next pump on its own clock starts it afresh, from now
      startedAt = now();
      quantaEnd = -Infinity;
      dryFrom = undefined;
      post({ type: 'start', rate: params.rate });
      schedule();
    },
    stop() {
      post({ type: 'stop', ...halt() });
    },
    release() {
      const ran = halt();
      items = [];
      bound.posted();
      Atomics.store(h, READ, Atomics.load(h, WRITE)); // what the ring held is dropped
      post({ type: 'stop', ...ran });
    },
    restored: (params: SndParams, bytes: number) => bound.restored(params, bytes),
    hold: (on: boolean) => bound.hold(on),
    close() {
      halt();
      items = [];
      Atomics.notify(h, WAKE); // the wake loop's wait ends now, and the loop with it
    },
    save: () => null,
  } satisfies SndSink & Record<string, unknown>;
}

/** Interleaved stereo f32 frames as `p`'s frames (a mono stream gets their mean), clamped to the format's range. */
export function fromF32(f32: Float32Array, p: SndParams) {
  const frames = f32.length / 2;
  const out = new Uint8Array(frames * p.channels * SAMPLE_BYTES[p.format]);
  writeFrames(f32, 0, frames, p, new DataView(out.buffer), 0);
  return out;
}

/** `n` interleaved stereo f32 frames of `f32` from its frame `from`, as `p`'s frames into `v` from its frame `to` (as `fromF32`). */
function writeFrames(f32: Float32Array, from: number, n: number, p: SndParams, v: DataView, to: number) {
  const size = SAMPLE_BYTES[p.format];
  for (let f = 0; f < n; f++) {
    const s = 2 * (from + f);
    for (let c = 0; c < p.channels; c++) {
      const x = Math.max(-1, Math.min(1, p.channels === 1 ? (f32[s] + f32[s + 1]) / 2 : f32[s + c]));
      const at = ((to + f) * p.channels + c) * size;
      if (p.format === FMT_S16) v.setInt16(at, Math.round(x * 32767), true);
      else if (p.format === FMT_S32) v.setInt32(at, Math.round(x * 2147483647), true);
      else v.setFloat32(at, x, true);
    }
  }
}

/**
 * The realtime source with the page's microphone (audio S4, docs/audio.md "How it fits together"): while the page's `waarm64-mic` worklet
 * fills the microphone's ring (its heartbeat moved in the last `LIVE_MS`), a message completes once the ring has its
 * frames, at most a buffer behind (older frames are skipped: latency, not a backlog, after a stall); otherwise (no
 * page, no permission yet or refused, the microphone turned off) silence at the stream's rate by the clock (paused
 * while stopped), the clock starting afresh at each switch, START and resume of the vCPUs (`hold(false)`: a snapshot
 * holds the guest's clock) so neither side makes a burst. Both under `completionBound`.
 * START and its stop are said on `port` (the page opens and closes the microphone). `close` ends it for good. `now` and
 * `schedule: false` are for tests.
 */
export function micSource(
  o: {
    ring?: SharedArrayBuffer;
    port?: MessagePort;
    now?: () => number;
    schedule?: boolean;
    untaken?: () => number;
    ran?: () => number;
  } = {},
) {
  const ring = o.ring ?? newRing();
  const { h, data } = ringViews(ring);
  const now = o.now ?? (() => performance.now());
  const post = (m: SndToPage) => o.port?.postMessage(m);
  let items: { bytes: number; frames: number; done: (data: Uint8Array, latencyBytes: number) => void }[] = [];
  let p: SndParams | undefined;
  let running = false;
  /** The own clock: frames it had counted before `startedAt`, and those given to messages since START. */
  let before = 0;
  let startedAt = 0;
  let given = 0;
  let live = false;
  let lastQuanta = Atomics.load(h, QUANTA);
  let quantaAt = -Infinity;
  const bound = completionBound(o.untaken, o.ran);
  let timer: ReturnType<typeof setInterval> | undefined;
  /** The clock's silence, one zeroed buffer given to every such message (receivers read it, never write it). */
  let silence = new Uint8Array(0);
  const ran = (t: number) => before + Math.floor(((t - startedAt) * p!.rate) / 1000);
  const pump = () => {
    if (!running || !p) return;
    const t = now();
    const q = Atomics.load(h, QUANTA);
    if (q !== lastQuanta) [lastQuanta, quantaAt] = [q, t];
    const nowLive = t - quantaAt < LIVE_MS;
    if (nowLive !== live) {
      [live, before, startedAt] = [nowLive, given, t]; // the clock goes on from what was given, from now
      if (live) Atomics.store(h, READ, Atomics.load(h, WRITE)); // what the ring held from before is stale
    }
    bound.look(t);
    const bufferFrames = p.bufferBytes / (p.channels * SAMPLE_BYTES[p.format]);
    if (live) {
      const w = Atomics.load(h, WRITE);
      let r = Atomics.load(h, READ);
      const behind = (w - r) >>> 0;
      if (behind > bufferFrames) r = (w - bufferFrames) | 0; // at most a buffer behind
      while (items.length && (w - r) >>> 0 >= items[0].frames) {
        const it = items[0];
        if (!bound.allows(t, p, it.bytes)[0]) break;
        items.shift();
        // Its own bytes, converted straight from the ring: the receiver may keep them.
        const out = new Uint8Array(it.frames * p.channels * SAMPLE_BYTES[p.format]);
        const v = new DataView(out.buffer);
        const at = (r >>> 0) % CAPACITY;
        const first = Math.min(it.frames, CAPACITY - at);
        writeFrames(data, at, first, p, v, 0);
        if (first < it.frames) writeFrames(data, 0, it.frames - first, p, v, first);
        r = (r + it.frames) | 0;
        given += it.frames;
        bound.done(it.bytes);
        it.done(out, 0);
      }
      Atomics.store(h, READ, r);
    } else {
      while (items.length && given + items[0].frames <= ran(t)) {
        const it = items[0];
        if (!bound.allows(t, p, it.bytes)[0]) break;
        items.shift();
        given += it.frames;
        bound.done(it.bytes);
        if (silence.length < it.bytes) silence = new Uint8Array(it.bytes);
        it.done(silence.subarray(0, it.bytes), 0);
      }
    }
  };
  const halt = () => {
    if (running) post({ type: 'capture-stop' });
    running = false;
    Atomics.store(h, RUN, 0);
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  return {
    ring,
    pump,
    record(params: SndParams, bytes: number, done: (data: Uint8Array, latencyBytes: number) => void) {
      p = params;
      items.push({ bytes, frames: bytes / (params.channels * SAMPLE_BYTES[params.format]), done });
      bound.posted();
    },
    start(params: SndParams) {
      p = params;
      running = true;
      [before, startedAt, live] = [given, now(), false];
      Atomics.store(h, RATE, params.rate);
      Atomics.store(h, RUN, 1);
      post({ type: 'capture-start', rate: params.rate });
      if (o.schedule !== false) timer ??= setInterval(pump, PUMP_MS);
    },
    stop: halt,
    restored: (params: SndParams, bytes: number) => bound.restored(params, bytes),
    hold(on: boolean) {
      bound.hold(on);
      // The pause wasn't the guest's time: the clock goes on from what was given, from now.
      if (!on) [before, startedAt] = [given, now()];
    },
    release() {
      halt();
      items = [];
      [before, given] = [0, 0];
      Atomics.store(h, READ, Atomics.load(h, WRITE));
      bound.posted();
    },
    close() {
      halt();
      items = [];
    },
  } satisfies SndSource & Record<string, unknown>;
}
