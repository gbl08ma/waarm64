// The sound ring without a browser (docs/audio.md "How it fits together"): the realtime sink (web/snd.ts `ringSink`) on a
// fake clock, with the worklet's side played by hand or by the worklet itself (web/audio-worklet.ts, loaded with the
// AudioWorkletGlobalScope's names stubbed): frames converted into the ring in order and across its wrap, messages
// completed when the read index passes them (the worklet's, or the sink's own clock's), at most a buffer less a
// period at once, with the page's output latency; pause, release, mono; the worklet's gaps counted as underruns.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CAPACITY, DROPPED, DROPS, GAP_FRAMES, GAP_OPEN, LATENCY, QUANTA, RATE, READ, RUN, UNDERRUNS, WRITE, newRing, ringViews } from '../web/audio-ring.ts';
import { FMT_FLOAT, FMT_S16, type SndParams } from '../web/snd-proto.ts';
import { micSource, ringSink } from '../web/snd-realtime.ts';
import { flashProbe } from '../web/virgl-screen.ts';

const P: SndParams = { bufferBytes: 4 * 4096, periodBytes: 4096, channels: 2, format: FMT_S16, rate: 48000 };

/** A sink on a fake clock (ms) that the test pumps itself, and the ring's header and frames. */
function rig(params = P, untaken?: () => number, ran?: () => number) {
  let t = 1000;
  const sink = ringSink({ now: () => t, schedule: false, untaken, ran });
  const { h, data } = ringViews(sink.ring);
  const done: { n: number; latency: number }[] = [];
  let n = 0;
  /** A period of S16 stereo frames whose left samples count up from `from` (so the ring's order shows). */
  const period = (from: number, frames = params.periodBytes / (2 * params.channels)) => {
    const s = new Int16Array(frames * params.channels);
    for (let f = 0; f < frames; f++) for (let c = 0; c < params.channels; c++) s[f * params.channels + c] = c === 0 ? from + f : -1;
    return new Uint8Array(s.buffer);
  };
  const play = (frames: Uint8Array) => {
    const id = n++;
    sink.play(params, frames, (latency) => done.push({ n: id, latency }));
  };
  const at = (ms: number) => {
    t = ms;
    sink.pump();
  };
  return { sink, h, data, done, play, period, at, ids: () => done.map((d) => d.n) };
}

test('ring sink: frames go into the ring as f32 stereo in order; on its own clock they complete at the stream rate', () => {
  const r = rig();
  r.sink.start(P);
  assert.equal(Atomics.load(r.h, RUN), 1);
  assert.equal(Atomics.load(r.h, RATE), 48000);
  for (let k = 0; k < 4; k++) r.play(r.period(k * 1024));
  assert.equal(Atomics.load(r.h, WRITE), 4096);
  assert.equal(r.data[2 * 5], 5 / 32768);
  assert.equal(r.data[2 * 5 + 1], -1 / 32768);
  assert.equal(r.data[2 * 3000], 3000 / 32768);
  r.at(1000); // the clock starts here
  r.at(1000 + 21); // 1008 frames: not a period yet
  assert.deepEqual(r.ids(), []);
  r.at(1000 + 22); // 1056
  assert.deepEqual(r.ids(), [0]);
  assert.equal(r.done[0].latency, 0); // nothing after the ring on its own clock
  r.at(1000 + 86); // 4128 > 4096: all four played, the ring dry; three complete (a buffer less a period without a message)
  assert.deepEqual(r.ids(), [0, 1, 2]);
  r.at(1000 + 86 + 72); // not yet: the wait is half a buffer's time and 30 ms (72.7 ms) from when the core had taken the batch
  assert.deepEqual(r.ids(), [0, 1, 2]);
  r.at(1000 + 86 + 73); // the stream's end
  assert.deepEqual(r.ids(), [0, 1, 2, 3]);
  assert.equal(Atomics.load(r.h, READ), 4096);
  // Dry, the clock waits for the guest: frames that come later aren't consumed for the time it waited, and the wait
  // (from when the ring ran out, at 4096 frames: 1085.3 ms) is an underrun once sound comes again.
  r.at(2000);
  r.play(r.period(0));
  assert.equal(Atomics.load(r.h, UNDERRUNS), 0);
  r.at(2010);
  assert.equal(Atomics.load(r.h, READ), 4096 + 480);
  assert.deepEqual([Atomics.load(r.h, UNDERRUNS), Atomics.load(r.h, GAP_FRAMES)], [1, Math.round((2000 - 1000 - 4096 / 48) * 48)]);
  // Frames that come before the clock catches the ring's end are no gap.
  r.play(r.period(0));
  r.at(2040);
  r.play(r.period(0));
  r.at(2070);
  assert.equal(Atomics.load(r.h, UNDERRUNS), 1);
});

test('ring sink: while the worklet plays (its heartbeat moves), its read index completes messages, with the page latency', () => {
  const r = rig();
  r.sink.start(P);
  for (let k = 0; k < 4; k++) r.play(r.period(k * 1024));
  Atomics.store(r.h, LATENCY, 960); // 20 ms at 48 kHz
  // Its heartbeat moves every 40 ms for 2 s and its read index stays: the sink's clock would have played all of it.
  for (let t = 1000; t <= 3000; t += 40) {
    Atomics.add(r.h, QUANTA, 1);
    r.at(t);
  }
  assert.deepEqual([r.ids(), Atomics.load(r.h, READ)], [[], 0]);
  Atomics.store(r.h, READ, 1024);
  Atomics.add(r.h, QUANTA, 1);
  r.at(3002);
  assert.deepEqual(r.done, [{ n: 0, latency: 960 * 4 }]);
  // The worklet stops playing (no heartbeat for LIVE_MS): the sink's clock takes over from its last quantum, so the
  // 58 ms since are played at once, not lost.
  r.at(3060);
  assert.equal(Atomics.load(r.h, READ), 1024 + 58 * 48);
  assert.deepEqual(r.ids(), [0, 1, 2]);
  r.at(3100);
  assert.equal(Atomics.load(r.h, READ), 4096);
  assert.deepEqual(r.ids(), [0, 1, 2]);
  r.at(3133);
  assert.deepEqual(r.ids(), [0, 1, 2, 3]);
  assert.equal(Atomics.load(r.h, UNDERRUNS), 0);
});

test('ring sink: at most a buffer less a period completes since the guest last posted; the rest after it posts again, or after a wait', () => {
  const r = rig();
  r.sink.start(P);
  for (let k = 0; k < 4; k++) r.play(r.period(k * 1024));
  Atomics.store(r.h, READ, 4096); // the worklet played the whole buffer between pumps (the device worker stalled)
  Atomics.add(r.h, QUANTA, 1);
  r.at(1000);
  assert.deepEqual(r.ids(), [0, 1, 2]);
  Atomics.add(r.h, QUANTA, 1);
  r.at(1005);
  assert.deepEqual(r.ids(), [0, 1, 2]);
  r.play(r.period(0)); // the guest ran
  Atomics.add(r.h, QUANTA, 1);
  r.at(1006);
  assert.deepEqual(r.ids(), [0, 1, 2, 3]);
  // And by time alone.
  const s = rig();
  s.sink.start(P);
  for (let k = 0; k < 4; k++) s.play(s.period(k * 1024));
  Atomics.store(s.h, READ, 4096);
  Atomics.add(s.h, QUANTA, 1);
  s.at(1000);
  Atomics.add(s.h, QUANTA, 1);
  s.at(1085); // the first pump after the batch's first completion: the core has taken it (no untaken here)
  assert.deepEqual(s.ids(), [0, 1, 2]);
  Atomics.add(s.h, QUANTA, 1);
  s.at(1157);
  assert.deepEqual(s.ids(), [0, 1, 2]);
  Atomics.add(s.h, QUANTA, 1);
  s.at(1158); // 72.7 ms after that
  assert.deepEqual(s.ids(), [0, 1, 2, 3]);
  // Counted across pumps, not per pump: Linux reports progress from a work item that one run serves for any number of
  // completions, so a whole buffer completed before it runs reads as none (docs/audio.md "Linux driver behavior").
  const c = rig();
  c.sink.start(P);
  for (let k = 0; k < 4; k++) c.play(c.period(k * 1024));
  for (const [read, at, ids] of [[1024, 1000, [0]], [3072, 1001, [0, 1, 2]], [4096, 1002, [0, 1, 2]]] as const) {
    Atomics.store(c.h, READ, read);
    Atomics.add(c.h, QUANTA, 1);
    c.at(at);
    assert.deepEqual(c.ids(), ids);
  }
  // While the core hasn't taken the completions (no vCPU runs: a restored machine starting, a paused one), the wait
  // doesn't start; it does once they're taken.
  let untaken = 3;
  const u = rig(P, () => untaken);
  u.sink.start(P);
  for (let k = 0; k < 4; k++) u.play(u.period(k * 1024));
  Atomics.store(u.h, READ, 4096);
  for (let t = 1000; t <= 1200; t += 20) {
    Atomics.add(u.h, QUANTA, 1);
    u.at(t);
  }
  assert.deepEqual(u.ids(), [0, 1, 2]);
  untaken = 0;
  Atomics.add(u.h, QUANTA, 1);
  u.at(1205);
  assert.deepEqual(u.ids(), [0, 1, 2]);
  Atomics.add(u.h, QUANTA, 1);
  u.at(1277);
  assert.deepEqual(u.ids(), [0, 1, 2]);
  Atomics.add(u.h, QUANTA, 1);
  u.at(1278);
  assert.deepEqual(u.ids(), [0, 1, 2, 3]);
  // A restored machine: three held messages posted again, and the restored RAM may hold a completion the guest hasn't
  // seen (docs/audio.md "Linux driver behavior"): counted as a whole buffer in flight, two complete, the third after the guest posts.
  const z = rig();
  z.sink.start(P);
  for (let k = 0; k < 3; k++) z.play(z.period(k * 1024));
  z.sink.restored(P, 3 * 4096);
  Atomics.store(z.h, READ, 3072);
  Atomics.add(z.h, QUANTA, 1);
  z.at(1000);
  assert.deepEqual(z.ids(), [0, 1]);
  z.play(z.period(0));
  Atomics.add(z.h, QUANTA, 1);
  z.at(1001);
  assert.deepEqual(z.ids(), [0, 1, 2]);
});

test("ring sink: the wait for the last period of a buffer counts no take made while the guest's clock doesn't run (#202)", () => {
  // The core takes completions when a vCPU runs: `untaken` is what was given and not taken yet.
  let taken = 0;
  let done: unknown[] = [];
  const untaken = () => done.length - taken;
  const pumpTo = (r: ReturnType<typeof rig>, from: number, to: number) => {
    for (let t = from; t <= to; t += 5) {
      Atomics.add(r.h, QUANTA, 1);
      r.at(t);
    }
  };
  // A restored stream, three held messages posted again (one completion in the restored RAM, unseen): two complete,
  // and nothing takes them until the vCPUs start (at 1300 here). Before, nothing given read as all taken, the wait ran
  // from the restore and the third completed before the guest ran: a whole buffer, which it read as no progress.
  const z = rig(P, untaken);
  done = z.done;
  z.sink.start(P);
  for (let k = 0; k < 3; k++) z.play(z.period(k * 1024));
  z.sink.restored(P, 3 * 4096);
  Atomics.store(z.h, READ, 3072);
  pumpTo(z, 1000, 1295);
  assert.deepEqual(z.ids(), [0, 1]);
  taken = done.length; // the vCPUs run
  pumpTo(z, 1300, 1370);
  assert.deepEqual(z.ids(), [0, 1]);
  pumpTo(z, 1375, 1375); // 72.7 ms after the take was seen
  assert.deepEqual(z.ids(), [0, 1, 2]);
  // Paused for a snapshot: its drain takes the three completions with the vCPUs out, so after the resume there is no
  // take left to see; the wait starts once the vCPUs ran (their step count moved), not at the resume, whose message can
  // come before they leave the pause, or long before they get to run under load (review/sound-ending-console finding 6).
  taken = 0;
  let steps = 0;
  const s = rig(P, untaken, () => steps);
  done = s.done;
  s.sink.start(P);
  for (let k = 0; k < 4; k++) s.play(s.period(k * 1024));
  Atomics.store(s.h, READ, 4096);
  pumpTo(s, 1000, 1000);
  assert.deepEqual(s.ids(), [0, 1, 2]);
  s.sink.hold(true);
  taken = done.length; // the snapshot's drain
  pumpTo(s, 1005, 1500);
  assert.deepEqual(s.ids(), [0, 1, 2]);
  s.sink.hold(false);
  pumpTo(s, 1505, 1700);
  assert.deepEqual(s.ids(), [0, 1, 2], 'completed with no sign the guest ran since the resume');
  steps = 1000; // the vCPUs run
  pumpTo(s, 1705, 1775);
  assert.deepEqual(s.ids(), [0, 1, 2]);
  pumpTo(s, 1780, 1780); // 72.7 ms after they were seen to run
  assert.deepEqual(s.ids(), [0, 1, 2, 3]);
});

test('ring sink and microphone: while the vCPUs are paused nothing completes (their RAM stays); the ring plays on, and what it played completes at the resume; its own clock held for the microphone', () => {
  // review/sound-ending-console finding 5: a paused VM's RAM was written by the sink's and source's completions
  // (a status in each message, a captured period), from the device worker's timer, while a snapshot read it.
  const r = rig();
  r.sink.start(P);
  for (let k = 0; k < 4; k++) r.play(r.period(k * 1024));
  r.at(1000);
  r.sink.hold(true);
  r.at(1022);
  r.at(1050);
  assert.deepEqual(r.ids(), [], 'completed while paused');
  assert.equal(Atomics.load(r.h, READ), 50 * 48, 'the ring plays on');
  r.sink.hold(false);
  r.at(1051);
  assert.deepEqual(r.ids(), [0, 1]);
  let t = 1000;
  const src = micSource({ now: () => t, schedule: false });
  const got: number[] = [];
  for (let k = 0; k < 4; k++) src.record(P, 4096, () => got.push(k));
  src.start(P);
  src.hold(true);
  for (t = 1000; t <= 1050; t += 5) src.pump();
  assert.deepEqual(got, [], 'recorded into the RAM while paused');
  src.hold(false);
  src.pump();
  assert.deepEqual(got, [], "the microphone's own clock ran through the pause");
  t += 43; // 2064 frames since the resume
  src.pump();
  assert.deepEqual(got, [0, 1]);
});

test("ring sink: after a resume the last period's wait starts even if the vCPUs ran before the resume reached the device worker", () => {
  // review/sound-renew-overlay-asks finding 5: the resume wakes the vCPUs as it posts `paused(false)` to the device
  // worker (shared with the disks), so they may run, take what the snapshot's drain left and idle in WFI before
  // `hold(false)`. Its steps sampled then never moved again, and a drain's last period waited for an unrelated wakeup.
  let taken = 0;
  let steps = 0;
  const r = rig(P, () => r.done.length - taken, () => steps);
  r.sink.start(P);
  for (let k = 0; k < 4; k++) r.play(r.period(k * 1024));
  Atomics.store(r.h, READ, 4096);
  const pumpTo = (from: number, to: number) => {
    for (let t = from; t <= to; t += 5) {
      Atomics.add(r.h, QUANTA, 1);
      r.at(t);
    }
  };
  pumpTo(1000, 1000);
  assert.deepEqual(r.ids(), [0, 1, 2]);
  r.sink.hold(true);
  taken = r.done.length; // the snapshot's drain
  pumpTo(1005, 1500);
  steps = 1000; // resumed: the vCPUs ran (and went idle) before the device worker had the message
  r.sink.hold(false);
  pumpTo(1505, 1575);
  assert.deepEqual(r.ids(), [0, 1, 2]);
  pumpTo(1580, 1580); // 72.7 ms after the resume, the vCPUs having run since the pause
  assert.deepEqual(r.ids(), [0, 1, 2, 3], 'the last period waited for the steps to move again');
});

test("microphone: its own clock doesn't run while the vCPUs are paused, so a resume gives no burst of silence", () => {
  // review/sound-renew-overlay-asks finding 1: the clock counted through the pause (a snapshot holds the guest's clock),
  // and after it the guest got the whole pause's frames as fast as it posted again.
  let t = 1000;
  const src = micSource({ now: () => t, schedule: false });
  const frames = 1024;
  let got = 0;
  const post = () =>
    src.record(P, 4096, () => {
      got += frames;
      post(); // the guest posts each period again as it gets it
    });
  for (let k = 0; k < 4; k++) post();
  src.start(P);
  for (; t < 2000; t += 5) src.pump();
  src.hold(true);
  for (; t < 12000; t += 5) src.pump();
  src.hold(false);
  const before = got;
  for (; t < 13000; t += 5) src.pump();
  const second = got - before;
  assert.ok(second <= P.rate + 4 * frames, `${second} frames in the second after a 10 s pause (the stream's rate is ${P.rate})`);
  assert.ok(second >= P.rate - 4 * frames, `${second} frames in the second after the pause`);
});

test('ring sink: messages wait for room; the ring wraps', () => {
  const big: SndParams = { ...P, periodBytes: 16384 * 4, bufferBytes: 16384 * 4 * 8 }; // periods of 16384 frames
  const r = rig(big);
  r.sink.start(big);
  for (let k = 0; k < 6; k++) r.play(r.period(k)); // 98,304 frames for a ring of 65,536
  assert.equal(Atomics.load(r.h, WRITE), CAPACITY);
  Atomics.store(r.h, READ, 16384 * 2);
  Atomics.add(r.h, QUANTA, 1);
  r.at(1000);
  assert.deepEqual(r.ids(), [0, 1]);
  assert.equal(Atomics.load(r.h, WRITE), CAPACITY + 16384 * 2);
  assert.equal(r.data[0], 4 / 32768); // message 4's first frame, at the ring's start again
  assert.equal(r.data[2 * 16384], 5 / 32768);
});

test('ring sink: STOP pauses its clock and the worklet, START resumes; RELEASE drops the ring and completes nothing', () => {
  const r = rig();
  r.sink.start(P);
  for (let k = 0; k < 4; k++) r.play(r.period(k * 1024));
  r.at(1000);
  r.at(1022);
  assert.deepEqual(r.ids(), [0]);
  r.sink.stop();
  assert.equal(Atomics.load(r.h, RUN), 0);
  r.at(5000);
  assert.deepEqual(r.ids(), [0]);
  r.sink.start(P);
  r.at(5001);
  r.at(5023);
  assert.deepEqual(r.ids(), [0, 1]);
  r.sink.release();
  assert.equal(Atomics.load(r.h, READ), Atomics.load(r.h, WRITE));
  r.at(9000);
  assert.deepEqual(r.ids(), [0, 1]);
});

test('ring sink: a mono stream is written to both channels; FLOAT as it comes', () => {
  const mono: SndParams = { ...P, channels: 1, format: FMT_FLOAT, periodBytes: 512, bufferBytes: 2048 };
  const sink = ringSink({ schedule: false });
  const { h, data } = ringViews(sink.ring);
  sink.start(mono);
  sink.play(mono, new Uint8Array(new Float32Array([0.5, -0.25]).buffer), () => {});
  assert.equal(Atomics.load(h, WRITE), 2);
  assert.deepEqual([...data.subarray(0, 4)], [0.5, 0.5, -0.25, -0.25]);
});

type Proc = new (o: unknown) => { process(i: Float32Array[][], o: Float32Array[][]): boolean };
/** web/audio-worklet.ts's processor classes by name, under stubs of the AudioWorkletGlobalScope's names. */
const processors = new Map<string, Proc>();
async function processor(name = 'waarm64-snd') {
  const g = globalThis as unknown as Record<string, unknown>;
  g.sampleRate = 48000;
  g.AudioWorkletProcessor ??= class {};
  g.registerProcessor = (n: string, c: Proc) => { processors.set(n, c); };
  await import('../web/audio-worklet.ts');
  return processors.get(name)!;
}

test('worklet: plays the ring a quantum at a time while started at its rate; a gap in the sound is an underrun when it ends', async () => {
  const Proc = await processor();
  const ring = newRing();
  const { h, data } = ringViews(ring);
  const w = new Proc({ processorOptions: { ring } });
  const out = [new Float32Array(128), new Float32Array(128)];
  const quantum = () => w.process([], [out]);
  for (let k = 0; k < 300; k++) data[2 * k] = data[2 * k + 1] = k;
  Atomics.store(h, WRITE, 300);
  quantum(); // not started: silence, the ring untouched, no heartbeat
  assert.deepEqual([Atomics.load(h, READ), Atomics.load(h, QUANTA), out[0][5]], [0, 0, 0]);
  Atomics.store(h, RUN, 1);
  Atomics.store(h, RATE, 44100);
  quantum(); // another rate: not played
  assert.equal(Atomics.load(h, READ), 0);
  Atomics.store(h, RATE, 48000);
  quantum();
  assert.deepEqual([Atomics.load(h, READ), Atomics.load(h, QUANTA), out[0][5], out[1][127]], [128, 1, 5, 127]);
  quantum();
  quantum(); // 44 frames left, then dry
  assert.deepEqual([Atomics.load(h, READ), out[0][43], out[0][44]], [300, 299, 0]);
  quantum();
  assert.equal(Atomics.load(h, UNDERRUNS), 0); // not until the sound comes back
  Atomics.store(h, WRITE, 400);
  quantum();
  assert.deepEqual([Atomics.load(h, UNDERRUNS), Atomics.load(h, GAP_FRAMES)], [1, 84 + 128]);
  // The device worker's clock moved the read index under it: that quantum is silence, nothing is played twice.
  Atomics.store(h, WRITE, 1000);
  const r = Atomics.load(h, READ);
  const cas = Atomics.compareExchange;
  Atomics.compareExchange = ((a: Int32Array, i: number, e: number, v: number) => (Atomics.store(a, READ, r + 10), cas(a, i, e, v))) as typeof cas;
  try { quantum(); } finally { Atomics.compareExchange = cas; }
  assert.deepEqual([Atomics.load(h, READ), out[0][0]], [r + 10, 0]);
  // The ring had sound and the clock played it: no gap (review/sound-ending-console finding 10). The gap open is the
  // 28 frames the quantum before it lacked, and the next quantum's sound ends that one alone.
  assert.equal(Atomics.load(h, GAP_OPEN), 28, 'a lost quantum opened a gap');
  quantum();
  assert.deepEqual([Atomics.load(h, UNDERRUNS), Atomics.load(h, GAP_FRAMES)], [2, 84 + 128 + 28]);
});

test('sink and worklet: a gap across a hand-over between the sink clock and the worklet is counted once, whole (#55)', async () => {
  const Proc = await processor();
  const r = rig();
  const w = new Proc({ processorOptions: { ring: r.sink.ring } });
  const out = [new Float32Array(128), new Float32Array(128)];
  const quanta = (n: number) => { for (let k = 0; k < n; k++) w.process([], [out]); };
  const gaps = () => [Atomics.load(r.h, UNDERRUNS), Atomics.load(r.h, GAP_FRAMES)];
  r.sink.start(P);
  for (let k = 0; k < 4; k++) r.play(r.period(k * 1024));
  // No worklet yet (a restored machine's page, its context still starting): the sink's clock plays the buffer out,
  // and the ring is dry from 4096 frames (1085.3 ms) while the guest's vCPUs start.
  r.at(1000);
  r.at(1100);
  assert.equal(Atomics.load(r.h, READ), 4096);
  // The worklet plays a quantum that ends at 1150 (its heartbeat moves): the ring is still dry, 1024 frames of its
  // silence; then the guest writes again and the worklet plays it. One gap, from where the ring ran out to the sound's
  // return.
  quanta(1);
  r.at(1150);
  quanta(7); // 1024 frames of silence in all
  assert.deepEqual(gaps(), [0, 0]); // not until the sound comes back
  r.play(r.period(0));
  quanta(1);
  const first = Math.round((1150 - 128 / 48 - 1000 - 4096 / 48) * 48) + 1024; // 4000
  assert.deepEqual(gaps(), [1, first]);
  // And back: the worklet's gap in progress when it stops is the sink clock's to end. The sixteen quanta since 1150
  // (the silence, the period, then a quantum of silence) end at 1192.7, seen at 1200; the sink's clock goes on from
  // there at 1250.
  quanta(8);
  for (let t = 1200; t <= 1260; t += 5) r.at(t);
  r.play(r.period(0));
  r.at(1265);
  assert.deepEqual(gaps(), [2, first + 128 + Math.round((1260 - 1150 - (16 * 128) / 48) * 48)]);
});

test('sink and worklet: a pump that comes late places the hand-over by the quanta it sees, so the gap is the dry time, once (review finding 10)', async () => {
  const Proc = await processor();
  const gapsOf = (h: Int32Array) => [Atomics.load(h, UNDERRUNS), Atomics.load(h, GAP_FRAMES)];
  // The worklet takes over a dry ring: two quanta of its silence before a late pump sees them, 1144.7 to 1150. Before,
  // the sink's clock counted its wait up to that pump, the two quanta's time twice.
  const r = rig();
  const w = new Proc({ processorOptions: { ring: r.sink.ring } });
  const out = [new Float32Array(128), new Float32Array(128)];
  const quanta = (n: number) => { for (let k = 0; k < n; k++) w.process([], [out]); };
  r.sink.start(P);
  for (let k = 0; k < 4; k++) r.play(r.period(k * 1024));
  r.at(1000);
  r.at(1100); // the sink's clock played the buffer: dry from 4096 frames (1085.3 ms)
  r.at(1105);
  quanta(2);
  r.at(1150);
  r.play(r.period(0));
  quanta(1);
  assert.deepEqual(gapsOf(r.h), [1, Math.round((1150 - 1000 - 4096 / 48) * 48)]);
  // The worklet plays the buffer (a pump every two quanta), then two quanta of silence, and stops; the late pump that
  // sees its last four is at 1120. The sink's clock goes on from its last quantum (1090.7), not from that pump.
  const s = rig();
  const v = new Proc({ processorOptions: { ring: s.sink.ring } });
  const vq = (n: number) => { for (let k = 0; k < n; k++) v.process([], [out]); };
  s.sink.start(P);
  for (let k = 0; k < 4; k++) s.play(s.period(k * 1024));
  let t = 1000;
  for (let k = 0; k < 15; k++) {
    vq(2);
    s.at((t += 16 / 3));
  }
  vq(4);
  for (t = 1120; t <= 1175; t += 5) s.at(t); // the sink's clock from 1170; dry at 1175
  s.play(s.period(0));
  s.at(1180);
  assert.deepEqual(gapsOf(s.h), [1, Math.round((1175 - 1000 - 4096 / 48) * 48)]);
});

test("ring sink: a stream's stop says its time since START and, of that, the silence since its last frame", () => {
  const said: unknown[] = [];
  let t = 1000;
  const sink = ringSink({ now: () => t, schedule: false, port: { postMessage: (m: unknown) => said.push(m) } as unknown as MessagePort });
  sink.start(P);
  for (let k = 0; k < 4; k++) sink.play(P, new Uint8Array(4096), () => {});
  for (const at of [1000, 1100, 1150, 1200]) {
    t = at;
    sink.pump();
  }
  sink.stop(); // on its own clock, dry from 4096 frames (1085.3 ms)
  const stop = said.find((m) => (m as { type: string }).type === 'stop') as { ms: number; endMs: number };
  assert.equal(stop.ms, 200);
  assert.ok(Math.abs(stop.endMs - (1200 - 1000 - 4096 / 48)) < 0.1, `${stop.endMs}`);
});

test("A/V sync's picture end (?avprobe): a flash is a draw that turns the screen's centre bright, once until it's dark again", () => {
  const t: number[] = [];
  const probe = flashProbe((at) => t.push(at));
  for (const [r, g, b] of [[0, 0, 0], [255, 255, 255], [250, 250, 250], [128, 128, 128], [255, 255, 255], [10, 10, 10], [200, 200, 200], [255, 0, 0], [240, 240, 240]]) probe(r, g, b);
  assert.equal(t.length, 2); // the white after black, and the light grey after the dark; mid grey and red neither end nor start one
  assert.ok(t.every((x) => Math.abs(x - (performance.timeOrigin + performance.now())) < 1000));
});

test('microphone worklet: writes its input into the ring while asked at its rate, mono to both channels; drops and counts what doesn\'t fit', async () => {
  const Mic = await processor('waarm64-mic');
  const ring = newRing();
  const { h, data } = ringViews(ring);
  const m = new Mic({ processorOptions: { ring } });
  const input = (from: number) => Float32Array.from({ length: 128 }, (_, k) => (from + k) / 1024);
  m.process([[input(0), input(0).map((x) => -x)]], []);
  assert.deepEqual([Atomics.load(h, WRITE), Atomics.load(h, QUANTA)], [0, 0], 'not asked: nothing written');
  Atomics.store(h, RATE, 44100);
  Atomics.store(h, RUN, 1);
  m.process([[input(0)]], []);
  assert.equal(Atomics.load(h, WRITE), 0, 'another rate: nothing written');
  Atomics.store(h, RATE, 48000);
  m.process([[input(0), input(0).map((x) => -x)]], []);
  m.process([[input(128)]], []); // mono
  m.process([[]], []); // no input yet (the stream not connected): nothing, no heartbeat
  assert.deepEqual([Atomics.load(h, WRITE), Atomics.load(h, QUANTA)], [256, 2]);
  assert.deepEqual([data[2], data[3], data[2 * 129], data[2 * 129 + 1]], [1 / 1024, -1 / 1024, 129 / 1024, 129 / 1024]);
  // Full: the reader is CAPACITY - 64 frames behind; a quantum writes 64 and drops 64.
  Atomics.store(h, WRITE, CAPACITY - 64);
  Atomics.store(h, READ, 0);
  m.process([[input(0)]], []);
  assert.deepEqual([Atomics.load(h, WRITE), Atomics.load(h, DROPS), Atomics.load(h, DROPPED)], [CAPACITY, 1, 64]);
});


test("ring sink: a completion that throws in the worklet-wake loop is reported and the loop goes on, not silent for good", async () => {
  // review/sound-ending-console finding 3: the loop is async, so its throw was a rejection nothing heard, and with
  // `waiting` left set nothing pumped again: no more completions, the guest's next write an EIO.
  const faults: unknown[] = [];
  const sink = ringSink({ fault: (e) => faults.push(e) });
  const frames = new Uint8Array(P.periodBytes); // 1024 frames: ~21 ms at 48 kHz, on the sink's own clock
  const done: number[] = [];
  try {
    sink.start(P);
    sink.play(P, frames, () => {
      throw new Error('completion ring full');
    });
    sink.play(P, frames, () => done.push(1));
    for (const t0 = performance.now(); !done.length && performance.now() - t0 < 2000;) await new Promise((r) => setTimeout(r, 10));
    assert.equal(faults.length, 1);
    assert.match(String(faults[0]), /completion ring full/);
    assert.deepEqual(done, [1], 'the next message completes');
  } finally {
    sink.release();
  }
});
