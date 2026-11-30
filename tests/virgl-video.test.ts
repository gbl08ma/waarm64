// Video over virgl in Node (docs/graphics.md "Video"): the caps' video entries as Mesa reads them, a restore's check that the
// browser still has the decoders the guest was told of, the codec and buffer tables the video commands keep, the
// pictures through a fake decoder into their planes, and the GPU worker's queue holding what follows a picture.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeCaps } from '../web/virgl.ts';
import { capsBacked, capsFromGl, withVideo } from '../web/virgl-caps.ts';
import { CallQueue, type WorkerCall } from '../web/virgl-host.ts';
import { VirglRenderer } from '../web/virgl-renderer.ts';
import { decodeVideoCaps, delayedDecoder, webCodecsDecoder, encodeVideoCaps, FORMAT_NV12, fillEdges, padPlane, PROFILE, probeVideo, VideoContext, videoStats, type DecodedPicture, type DecoderConfig, type DecoderFactory, type PictureShape, type VideoStats } from '../web/virgl-video.ts';
import { mockGl } from './virgl-mock-gl.ts';

const H264 = { profile: PROFILE.AVC_HIGH, maxLevel: 51, maxWidth: 4096, maxHeight: 2304 };
const VP9 = { profile: PROFILE.VP9_PROFILE0, maxLevel: 0, maxWidth: 4096, maxHeight: 2304 };

test('video caps: struct virgl_video_caps bit fields, in the v2 caps after num_video_caps', () => {
  const words = encodeVideoCaps([H264, VP9]);
  assert.equal(words.length, 8);
  // profile:8 entrypoint:8 max_level:8 stacked_frames:8 | max_width:16 max_height:16 | prefered_format:16
  // max_macroblocks:16 | npot_texture:1 supports_progressive:1 supports_interlaced:1 ...
  assert.equal(words[0], PROFILE.AVC_HIGH | (1 << 8) | (51 << 16));
  assert.equal(words[1], 4096 | (2304 << 16));
  assert.equal(words[2] & 0xffff, FORMAT_NV12);
  assert.equal(words[2] >>> 16, (4096 / 16) * (2304 / 16));
  assert.equal(words[3], 0b11);
  assert.deepEqual(decodeVideoCaps(words, 2), [H264, VP9]);

  const caps = withVideo(capsFromGl(mockGl({})), [H264, VP9]);
  const v = decodeCaps(caps);
  assert.equal(v.num_video_caps, 2);
  assert.deepEqual((v.video_caps as number[]).slice(0, 8), words);
  // Mesa's struct virgl_caps_v2: num_video_caps at dword 214, video_caps[32] (4 dwords each), then max_uniform_block_size.
  const dv = new DataView(caps.buffer, caps.byteOffset);
  assert.equal(dv.getUint32(214 * 4, true), 2);
  assert.equal(dv.getUint32(215 * 4, true), words[0]);
  assert.equal(dv.getUint32(343 * 4, true), v.max_uniform_block_size);
});

test('capsBacked: a restore needs every decoder the guest was told of', () => {
  const base = capsFromGl(mockGl({}));
  assert.equal(capsBacked(withVideo(base, [H264]), withVideo(base, [H264, VP9])), null);
  assert.equal(capsBacked(withVideo(base, []), withVideo(base, [VP9])), null);
  assert.match(capsBacked(withVideo(base, [H264, VP9]), withVideo(base, [H264]))!, /no video decoder for profile 24/);
  assert.match(capsBacked(withVideo(base, [H264]), withVideo(base, [{ ...H264, maxWidth: 1920 }]))!, /profile 11/);
});

test('probeVideo: what the browser decodes is offered, and what it decodes in hardware noted', async () => {
  const probe = async (hw: (codec: string) => boolean, o?: { software?: boolean }) => {
    const g = globalThis as { VideoDecoder?: unknown };
    g.VideoDecoder = { isConfigSupported: async (c: VideoDecoderConfig) => ({ supported: c.hardwareAcceleration !== 'prefer-hardware' || hw(c.codec) }) };
    try {
      const r = await probeVideo(o);
      return { caps: r.caps.map((c) => c.profile), hardware: r.hardware };
    } finally {
      delete g.VideoDecoder;
    }
  };
  const h264 = [PROFILE.AVC_CONSTRAINED_BASELINE, PROFILE.AVC_MAIN, PROFILE.AVC_HIGH];
  const all = [...h264, PROFILE.VP9_PROFILE0, PROFILE.AV1_MAIN];
  assert.deepEqual(await probe(() => false), { caps: all, hardware: [] });
  assert.deepEqual(await probe(() => true), { caps: all, hardware: all });
  assert.deepEqual(await probe((c) => c.startsWith('avc1')), { caps: all, hardware: h264 });
  assert.deepEqual(await probe(() => true, { software: true }), { caps: all, hardware: [] });
});

test('VideoContext: codecs, buffers and a picture\'s parameters and data, read from the staging buffers', () => {
  const stats: VideoStats = videoStats();
  const errors: string[] = [];
  const staging = new Map([[7, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])], [8, new Uint8Array(32).fill(9)]]);
  const v = new VideoContext({
    read: (res, len) => staging.get(res)?.slice(0, len) ?? null, // the reader's own bytes (VideoEnv)
    size: (res) => staging.get(res)?.length ?? 0,
    error: (m) => errors.push(m),
  }, stats);
  const cmd = (c: number, ...p: number[]) => v.command(c, new Uint32Array(p));
  cmd(53, 100, PROFILE.AVC_HIGH, 1, 1, 41, 864, 480, 16); // CREATE_VIDEO_CODEC (864: Mesa aligns H.264 to macroblocks)
  cmd(55, 200, FORMAT_NV12, 864, 480, 31, 32); // CREATE_VIDEO_BUFFER: two planes
  assert.deepEqual(stats, { ...videoStats(), codecs: 1, buffers: 1, created: 1 });
  assert.deepEqual(v.buffers.get(200)?.planes, [31, 32]);
  cmd(57, 100, 200); // BEGIN_FRAME
  cmd(59, 100, 200, 8, 7, 5); // DECODE_BITSTREAM: desc in 8, data in 7 (5 bytes)
  cmd(61, 100, 200); // END_FRAME
  assert.equal(stats.frames, 1);
  assert.equal(stats.bitstreamBytes, 5);
  // Unknown handles are errors, and a picture on another target doesn't end.
  cmd(57, 101, 200);
  cmd(61, 100, 201);
  assert.equal(stats.frames, 1);
  assert.equal(stats.errors, 1);
  assert.deepEqual(errors, ['video: no codec 101']);
  cmd(60, 100, 200, 0, 0, 0);
  assert.match(errors[1], /encoding/);
  cmd(56, 200);
  cmd(54, 100);
  assert.deepEqual({ codecs: stats.codecs, buffers: stats.buffers }, { codecs: 0, buffers: 0 });
});

/** A decoder that keeps its chunks; the test outputs pictures (`out`) or fails it (`fail`). */
/** A fake decoder: what it was given; `out` outputs a picture, `fail` errs, `flushed` ends the last flush. */
type Fake = { config: DecoderConfig; chunks: { data: Uint8Array; key: boolean; ts: number }[]; flushes: number; closed: boolean; shape(ts: number): PictureShape | undefined; out(ts: number, pic?: DecodedPicture): void; fail(m: string): void; flushed?: () => void };
function fakeDecoders() {
  const made: Fake[] = [];
  const factory: DecoderFactory = (config, output, error, shape) => {
    const f: Fake = { config, chunks: [], flushes: 0, closed: false, shape: (ts) => shape?.(ts), out: (ts, pic) => output(ts, pic ?? picture(ts)), fail: error };
    made.push(f);
    return {
      decode: (data, key, ts) => void f.chunks.push({ data: data.slice(), key, ts }),
      flush: () => {
        f.flushes++;
        return new Promise<void>((ok) => (f.flushed = ok));
      },
      close: () => void (f.closed = true),
    };
  };
  return { made, factory };
}
/** A 4×2 picture whose bytes say which one it is. */
const picture = (ts: number): DecodedPicture => ({ width: 4, height: 2, y: new Uint8Array(8).fill(ts), uv: new Uint8Array(4).fill(100 + ts) });

/** A context with a fake decoder, one codec (handle 1) and 8 NV12 buffers (handles 2-9, planes 31 and 32, 33 and 34, …),
 * used in turn as the guest's surfaces are (a buffer is decoded into again once released). */
function video(profile: number, o: { hardware?: number[]; order?: () => number; mayWrite?: (planes: readonly number[], order: number) => boolean } = {}) {
  const stats: VideoStats = videoStats();
  const errors: string[] = [], written: { planes: number[]; ts: number }[] = [];
  let settled = 0;
  const staging = new Map<number, Uint8Array>();
  const { made, factory } = fakeDecoders();
  const v = new VideoContext({
    read: (res, len) => staging.get(res)?.slice(0, len) ?? null, // the reader's own bytes (VideoEnv)
    size: (res) => staging.get(res)?.length ?? 0,
    error: (m) => errors.push(m),
    decoders: factory,
    hardware: o.hardware,
    write: (planes, pic) => written.push({ planes, ts: pic.y[0] }),
    settled: () => settled++,
    order: o.order,
    mayWrite: o.mayWrite,
  }, stats);
  const cmd = (c: number, ...p: number[]) => v.command(c, new Uint32Array(p));
  cmd(53, 1, profile, 1, 1, 30, 864, 480, 4);
  for (let k = 0; k < 8; k++) cmd(55, 2 + k, FORMAT_NV12, 864, 480, 31 + 2 * k, 32 + 2 * k);
  /** One picture into the next buffer (or `target`): its desc and data put in staging buffers 107 and 108, then
   * BEGIN_FRAME, DECODE_BITSTREAM, END_FRAME. */
  let next = 0;
  const frame = (desc: Uint8Array, bits: Uint8Array, target = 2 + (next++ % 8)) => {
    staging.set(107, desc);
    staging.set(108, bits);
    cmd(57, 1, target);
    cmd(59, 1, target, 107, 108, bits.length);
    cmd(61, 1, target);
  };
  return { v, stats, errors, written, made, frame, settledCount: () => settled };
}
/** A VP9 picture desc (Mesa's `virgl_vp9_picture_desc`): a key frame or not, shown or not (picture fields, byte 332). */
const vp9 = (key: boolean, shown = true) => {
  const d = new Uint8Array(400);
  d[332] = (key ? 0 : 4) | (shown ? 8 : 0);
  return d;
};

test('VideoContext: VP9 pictures through the decoder into their planes; a hidden frame waits for nothing', () => {
  const t = video(PROFILE.VP9_PROFILE0);
  t.frame(vp9(true), new Uint8Array([1, 2, 3]));
  t.frame(vp9(false, false), new Uint8Array([4]));
  t.frame(vp9(false), new Uint8Array([5, 6]));
  assert.equal(t.made.length, 1);
  assert.equal(t.made[0].config.codec, 'vp09.00.51.08');
  assert.equal(t.made[0].config.hardware, false);
  assert.deepEqual(t.made[0].chunks.map((c) => [c.ts, c.key, [...c.data]]), [[0, true, [1, 2, 3]], [1, false, [4]], [2, false, [5, 6]]]);
  // The hidden frame (1) gives no output and isn't waited for.
  assert.equal(t.v.waiting, 2);
  t.made[0].out(0);
  assert.equal(t.v.waiting, 1);
  t.made[0].out(2);
  assert.equal(t.v.waiting, 0);
  assert.deepEqual(t.written, [{ planes: [31, 32], ts: 0 }, { planes: [35, 36], ts: 2 }]);
  assert.equal(t.settledCount(), 2);
  assert.deepEqual({ frames: t.stats.frames, decoded: t.stats.decoded, dropped: t.stats.dropped, errors: t.stats.errors }, { frames: 3, decoded: 2, dropped: 0, errors: 0 });
  assert.ok(t.stats.latencyMaxMs <= t.stats.latencyMs && t.stats.writeMs <= t.stats.latencyMs, 'the pictures\' times: each within the total, the writes within the wait');
});

test('VideoContext: a buffer destroyed between BEGIN_FRAME and END_FRAME: the picture is decoded and waited for by nothing (found by fuzzing)', () => {
  const t = video(PROFILE.VP9_PROFILE0);
  const cmd = (c: number, ...p: number[]) => t.v.command(c, new Uint32Array(p));
  t.frame(vp9(true), new Uint8Array([1]));
  cmd(57, 1, 3);
  cmd(56, 3);
  cmd(61, 1, 3);
  assert.equal(t.made[0].chunks.length, 1, 'only the first: the second had no data');
  t.frame(vp9(false), new Uint8Array([2]), 4);
  cmd(57, 1, 5);
  t.v.command(59, new Uint32Array([1, 5, 107, 108, 1]));
  cmd(56, 5);
  cmd(61, 1, 5);
  assert.equal(t.made[0].chunks.length, 3, 'decoded: a later picture may refer to it');
  assert.equal(t.v.waiting, 2, 'the first two pictures only');
});

test('VideoContext: a decoder error loses its pictures, and a new decoder starts at the next key picture', () => {
  const t = video(PROFILE.VP9_PROFILE0);
  t.frame(vp9(false), new Uint8Array([9])); // no key yet: dropped, nothing sent
  assert.deepEqual(t.made[0].chunks, []);
  t.frame(vp9(true), new Uint8Array([1]));
  t.frame(vp9(false), new Uint8Array([2]));
  assert.equal(t.v.waiting, 2);
  t.made[0].fail('EncodingError: boom');
  assert.ok(t.made[0].closed);
  assert.equal(t.v.waiting, 0);
  assert.match(t.errors[0], /boom/);
  t.made[0].out(1); // a late output of the old decoder: ignored
  t.frame(vp9(false), new Uint8Array([3])); // a new decoder, but no key: dropped
  t.frame(vp9(true), new Uint8Array([4]));
  assert.equal(t.made.length, 2);
  assert.deepEqual(t.made[1].chunks.map((c) => [c.key, [...c.data]]), [[true, [4]]]);
  t.made[1].out(t.made[1].chunks[0].ts);
  assert.deepEqual(t.written.map((w) => w.ts), [t.made[1].chunks[0].ts]);
  assert.deepEqual({ decoded: t.stats.decoded, dropped: t.stats.dropped, errors: t.stats.errors }, { decoded: 1, dropped: 4, errors: 1 });
});

test('VideoContext: its streams (the page\'s status bar): made, opened at the first picture, counted, closed by an error, gone when destroyed', () => {
  const t = video(PROFILE.VP9_PROFILE0, { hardware: [PROFILE.VP9_PROFILE0] });
  const one = { id: 1, profile: 'VP9', codec: 'vp09.00.51.08', width: 864, height: 480, hardware: true };
  assert.deepEqual(t.v.streams([]), [{ ...one, open: false, decoded: 0 }]);
  t.frame(vp9(true), new Uint8Array([1]));
  t.frame(vp9(false), new Uint8Array([2]));
  t.made[0].out(t.made[0].chunks[0].ts);
  assert.deepEqual(t.v.streams([]), [{ ...one, open: true, decoded: 1 }]);
  t.made[0].fail('EncodingError: boom');
  assert.deepEqual(t.v.streams([]), [{ ...one, open: false, decoded: 1 }]);
  assert.deepEqual({ errors: t.stats.errors, decoderErrors: t.stats.decoderErrors }, { errors: 1, decoderErrors: 1 });
  t.v.command(53, new Uint32Array([5, PROFILE.AVC_HIGH, 1, 1, 41, 1920, 1088, 4])); // a second codec, H.264 in software
  assert.deepEqual(t.v.streams([]).map((s) => [s.id, s.profile, s.codec, s.hardware]), [[1, 'VP9', 'vp09.00.51.08', true], [2, 'H.264 High', 'avc1.640029', false]]);
  t.v.command(54, new Uint32Array([1])); // DESTROY_VIDEO_CODEC
  assert.deepEqual(t.v.streams([]).map((s) => s.id), [2]);
  assert.deepEqual({ codecs: t.stats.codecs, created: t.stats.created }, { codecs: 1, created: 2 });
});

/** An H.264 desc (High, frame pictures only) and an IDR picture's one slice (I, first_mb 0, PPS 0). */
const h264Desc = () => {
  const d = new Uint8Array(2624);
  new DataView(d.buffer).setUint16(0, PROFILE.AVC_HIGH, true);
  d[264 + 1] = 1; // chroma_format_idc
  d[264 + 1526] = 1; // frame_mbs_only_flag
  return d;
};
const idr = new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84, ...new Array(24).fill(0xff)]);

test('VideoContext: H.264 in software is drained when it holds pictures, and decoded again from the IDR; in hardware it never is', async () => {
  /** A picture's desc (4 references) with its POC; a non-IDR picture's slice. */
  const at = (poc: number) => {
    const d = h264Desc();
    d[264 + 1525] = 4;
    new DataView(d.buffer).setInt32(2308, poc, true);
    new DataView(d.buffer).setInt32(2312, poc, true);
    return d;
  };
  const slice = new Uint8Array(idr);
  slice[4] = 0x41;
  const sw = video(PROFILE.AVC_HIGH);
  sw.frame(at(0), idr);
  const c = sw.made[0];
  assert.equal(c.config.codec, 'avc1.64001E');
  assert.equal(c.config.hardware, false);
  // The chunk: SPS, PPS, then the slice.
  assert.deepEqual([...c.chunks[0].data.subarray(0, 5)], [0, 0, 0, 1, 0x67]);
  assert.ok(c.chunks[0].key);
  // Three more; the decoder holds them all, and the guest waits for the first (POC 0).
  for (const poc of [6, 4, 2]) sw.frame(at(poc), slice);
  sw.v.drain();
  assert.equal(c.flushes, 1);
  // A new decoder takes the IDR period again, from the IDR (its parameter sets first).
  assert.equal(sw.made.length, 2);
  const d = sw.made[1];
  assert.deepEqual(d.chunks.map((x) => [x.ts, x.key]), [[0, true], [1, false], [2, false], [3, false]]);
  assert.deepEqual([...d.chunks[0].data.subarray(0, 5)], [0, 0, 0, 1, 0x67]);
  // The drained decoder's output still counts; the new one's of a picture already written doesn't; while both output,
  // nothing is passed over.
  c.out(0);
  c.out(3); // the drained decoder ahead of the new one
  d.out(0);
  d.out(1);
  assert.deepEqual(sw.written.map((w) => w.ts), [0, 3, 1]);
  assert.equal(sw.v.waiting, 1);
  c.flushed!();
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(c.closed);
  // The next picture goes to the new decoder; nothing was lost.
  sw.frame(at(8), slice);
  assert.deepEqual(d.chunks.at(-1)!.ts, 4);
  assert.equal(sw.stats.dropped, 0);

  const hw = video(PROFILE.AVC_HIGH, { hardware: [PROFILE.AVC_HIGH] });
  hw.frame(h264Desc(), idr);
  assert.equal(hw.made[0].config.hardware, true);
  hw.v.drain();
  assert.equal(hw.made[0].flushes, 0);
});

test('VideoContext: a picture a software H.264 decoder passes over is given up when a later one comes out', () => {
  /** A picture's desc with its POC; a non-IDR picture's slice. */
  const at = (poc: number) => {
    const d = h264Desc();
    new DataView(d.buffer).setInt32(2308, poc, true);
    new DataView(d.buffer).setInt32(2312, poc, true);
    return d;
  };
  const slice = new Uint8Array(idr);
  slice[4] = 0x41;
  for (const hardware of [false, true]) {
    const t = video(PROFILE.AVC_HIGH, { hardware: hardware ? [PROFILE.AVC_HIGH] : [] });
    t.frame(at(0), idr);
    t.frame(at(6), slice);
    t.frame(at(4), slice);
    t.frame(at(2), slice);
    const c = t.made[0];
    assert.deepEqual(c.chunks.map((x) => x.ts), [0, 1, 2, 3]);
    c.out(0);
    c.out(3); // POC 2: nothing before it pending
    assert.equal(t.v.waiting, 2);
    c.out(1); // POC 6 with POC 4 still pending: in software, 4 never comes (in hardware, output is decode order)
    assert.equal(t.v.waiting, hardware ? 1 : 0);
    assert.equal(t.stats.dropped, hardware ? 0 : 1);
    assert.deepEqual(t.written.map((w) => w.ts), [0, 3, 1]);
  }
});

test('VideoContext: pending pictures given up; a destroyed buffer\'s still written, a destroyed codec\'s flushed out', async () => {
  const t = video(PROFILE.VP9_PROFILE0);
  t.frame(vp9(true), new Uint8Array([1]));
  t.v.giveUp();
  assert.equal(t.v.waiting, 0);
  assert.match(t.errors[0], /1 picture\(s\) never came out/);
  t.made[0].out(0); // too late: not written
  assert.equal(t.written.length, 0);
  // The guest took a picture as decoded at END_FRAME and may show it after letting go of its buffer (Firefox's
  // decoder process at a seek; the planes live on in the compositor's context): still written, into its planes.
  t.frame(vp9(false), new Uint8Array([2]));
  t.v.command(56, new Uint32Array([3])); // DESTROY_VIDEO_BUFFER
  assert.equal(t.v.waiting, 1);
  t.made[0].out(1);
  assert.deepEqual(t.written, [{ planes: [33, 34], ts: 1 }]);
  // A destroyed codec: its decoder is flushed and what it holds still written; what never came out is dropped.
  t.frame(vp9(false), new Uint8Array([3]));
  t.frame(vp9(false), new Uint8Array([4]));
  t.v.command(54, new Uint32Array([1])); // DESTROY_VIDEO_CODEC
  assert.equal(t.made[0].flushes, 1);
  assert.equal(t.made[0].closed, false);
  t.made[0].out(2);
  assert.deepEqual(t.written.map((w) => w.ts), [1, 2]);
  t.made[0].flushed!();
  await new Promise((ok) => setTimeout(ok, 0));
  assert.ok(t.made[0].closed);
  assert.equal(t.v.waiting, 0);
  assert.deepEqual({ decoded: t.stats.decoded, dropped: t.stats.dropped }, { decoded: 2, dropped: 2 });
});

test('VideoContext: a picture is never written over a later one in the same planes', () => {
  // Possible when two decoders output (a drained one and its successor, or a destroyed codec's): the guest decoded into
  // the buffer again, and the older picture's content is gone for it.
  const t = video(PROFILE.VP9_PROFILE0);
  t.frame(vp9(true), new Uint8Array([1]), 2);
  t.frame(vp9(false), new Uint8Array([2]), 2);
  t.made[0].out(1);
  t.made[0].out(0);
  assert.deepEqual(t.written, [{ planes: [31, 32], ts: 1 }]);
  assert.equal(t.v.waiting, 0);
  assert.deepEqual({ decoded: t.stats.decoded, dropped: t.stats.dropped }, { decoded: 1, dropped: 1 });
});

test('VirglRenderer: a picture\'s desc and data whose backings span entries are both read whole (PERF loop 91: a join the reader keeps)', () => {
  // DECODE_BITSTREAM reads the desc, then the data, then keeps both: each a join of entries out of order, so a join
  // into the renderer's kept buffer would leave the desc overwritten by the data.
  const gl = mockGl();
  const ram = new Uint8Array(8192), errors: string[] = [];
  const { made, factory } = fakeDecoders();
  const r = new VirglRenderer(gl, { ram: () => [ram], log: (m) => errors.push(m), video: { decoders: factory, hardware: [] } });
  r.createContext(1);
  const res = (id: number, format: number, width: number, height: number, target = 2) => {
    r.createResource({ id, target, format, bind: target ? 0xa : 0x20000, width, height, depth: 1, arraySize: 1, lastLevel: 0, samples: 0, flags: 0 });
    r.attach(1, id);
  };
  res(10, 64, 6, 4);
  res(11, 65, 3, 2);
  res(7, 64, 400, 1, 0);
  res(8, 64, 400, 1, 0);
  // The desc's 400 bytes: 200 at 4096, then 200 at 0; the data's 400 (all 4: byte 332 of a desc, a hidden inter
  // frame): 2 at 3000, then 398 at 2000.
  r.attachBacking(7, [{ off: 4096, len: 200, mem: 0 }, { off: 0, len: 200, mem: 0 }]);
  r.attachBacking(8, [{ off: 3000, len: 2, mem: 0 }, { off: 2000, len: 398, mem: 0 }]);
  const desc = vp9(true);
  ram.set(desc.subarray(0, 200), 4096);
  ram.set(desc.subarray(200, 400), 0);
  ram.fill(4, 3000, 3002);
  ram.fill(4, 2000, 2398);
  const words: number[] = [];
  const cmd = (c: number, ...p: number[]) => words.push(c | p.length << 16, ...p);
  cmd(53, 1, PROFILE.VP9_PROFILE0, 1, 1, 0, 4, 2);
  cmd(55, 2, FORMAT_NV12, 4, 2, 10, 11);
  cmd(57, 1, 2);
  cmd(59, 1, 2, 7, 8, 400);
  cmd(61, 1, 2);
  r.submit(1, new Uint32Array(words));
  assert.deepEqual(errors, []);
  assert.equal(made.length, 1);
  assert.equal(made[0].chunks.length, 1);
  assert.equal(made[0].chunks[0].key, true, 'the desc as the guest wrote it: a key frame');
  const data = made[0].chunks[0].data;
  assert.ok(data.length === 400 && data.every((b) => b === 4), 'the data read whole');
  assert.equal(r.stats.joins, 2);
});

test('VirglRenderer: the video path reads a backing into bytes of its own, inside one entry too (PERF loop 93: a decoder may hold them past the command)', () => {
  const ram = new Uint8Array(4096).fill(5);
  const r = new VirglRenderer(mockGl(), { ram: () => [ram], log: () => {} });
  r.createContext(1);
  r.createResource({ id: 7, target: 0, format: 64, bind: 0x20000, width: 64, height: 1, depth: 1, arraySize: 1, lastLevel: 0, samples: 0, flags: 0 });
  r.attach(1, 7);
  r.attachBacking(7, [{ off: 1024, len: 64, mem: 0 }]);
  const priv = r as unknown as { contexts: Map<number, unknown>; videoContext(c: unknown): { env: { read(res: number, len: number): Uint8Array | null } } };
  const env = priv.videoContext(priv.contexts.get(1)).env;
  const got = env.read(7, 64)!;
  ram.fill(6, 1024, 1088); // the guest reuses its staging buffer once the command completed
  assert.ok(got.length === 64 && got.every((b) => b === 5), 'the bytes as read, not guest RAM');
  assert.equal(r.stats.joins, 0);
});

test('VirglRenderer: a picture is written into its planes after the decoding context let go of them', () => {
  // Firefox's decoder process at a seek: END_FRAME, then its surfaces' resources detached (the compositor still shows
  // them), and only then does the decoder output the picture (a software one holds it).
  const gl = mockGl();
  gl.keepLog = true;
  const ram = new Uint8Array(4096), errors: string[] = [];
  const { made, factory } = fakeDecoders();
  const r = new VirglRenderer(gl, { ram: () => [ram], log: (m) => errors.push(m), video: { decoders: factory, hardware: [] } });
  r.createContext(1);
  const res = (id: number, format: number, width: number, height: number, target = 2) => {
    r.createResource({ id, target, format, bind: target ? 0xa : 0x20000, width, height, depth: 1, arraySize: 1, lastLevel: 0, samples: 0, flags: 0 });
    r.attach(1, id);
  };
  res(10, 64, 6, 4); // R8_UNORM luma, wider and taller than the 4×2 picture (coded size: whole blocks)
  res(11, 65, 3, 2); // R8G8_UNORM chroma
  res(7, 64, 400, 1, 0); // the picture's desc
  res(8, 64, 16, 1, 0); // its data
  r.attachBacking(7, [{ off: 0, len: 400, mem: 0 }]);
  r.attachBacking(8, [{ off: 1024, len: 16, mem: 0 }]);
  ram.set(vp9(true), 0);
  ram.set([1, 2, 3], 1024);
  const words: number[] = [];
  const cmd = (c: number, ...p: number[]) => words.push(c | p.length << 16, ...p);
  cmd(53, 1, PROFILE.VP9_PROFILE0, 1, 1, 0, 4, 2); // CREATE_VIDEO_CODEC
  cmd(55, 2, FORMAT_NV12, 4, 2, 10, 11); // CREATE_VIDEO_BUFFER
  cmd(57, 1, 2);
  cmd(59, 1, 2, 7, 8, 3);
  cmd(61, 1, 2);
  r.submit(1, new Uint32Array(words));
  assert.deepEqual([...made[0].chunks[0].data], [1, 2, 3]);
  r.detach(1, 10);
  r.detach(1, 11);
  let from = gl.log.length;
  // The decoder is told the planes' shape while the picture is awaited, to copy it out that way (`copyPicture`).
  assert.deepEqual(made[0].shape(0), { w: 6, h: 4, cw: 3, ch: 2, planar: false });
  made[0].out(0);
  assert.equal(made[0].shape(0), undefined, 'nothing takes a picture that is out');
  assert.deepEqual(errors, []);
  // Each plane whole (its padding the picture's edges, not what the texture held), uploaded once, then the picture
  // alone copied from it on the GPU into a texture of its size (what draws sample: players import the plane at the
  // picture's size): x, y, width, height.
  const puts = () => gl.log.slice(from).filter(([n]) => n === 'texSubImage2D' || n === 'copyTexSubImage2D').map(([n, a]) => [n, ...(a as number[]).slice(n === 'texSubImage2D' ? 2 : 4, n === 'texSubImage2D' ? 6 : 8)]);
  const expected = [['texSubImage2D', 0, 0, 6, 4], ['copyTexSubImage2D', 0, 0, 4, 2], ['texSubImage2D', 0, 0, 3, 2], ['copyTexSubImage2D', 0, 0, 2, 1]];
  assert.deepEqual(puts(), expected);
  assert.deepEqual(gl.log.filter(([n]) => n === 'texStorage2D').slice(-2).map(([, a]) => (a as number[]).slice(3)), [[4, 2], [2, 1]]);
  assert.equal(r.videoStats.decoded, 1);
  // A picture already in its planes' shape (rows of the plane's width) is uploaded from its own arrays, not a copy.
  cmd(57, 1, 2);
  cmd(59, 1, 2, 7, 8, 3);
  cmd(61, 1, 2);
  r.submit(1, new Uint32Array(words.slice(-12)));
  const shaped: DecodedPicture = { width: 4, height: 2, y: new Uint8Array(24).fill(7), uv: new Uint8Array(12).fill(8), stride: 6, rows: 4, cstride: 3, crows: 2, planar: false };
  const planes: Uint8Array[] = [];
  r.onPlane = (_res, data) => planes.push(data);
  from = gl.log.length;
  made[0].out(1, shaped);
  assert.deepEqual(errors, []);
  assert.deepEqual(planes, [shaped.y, shaped.uv]);
  assert.ok(planes[0] === shaped.y && planes[1] === shaped.uv, 'the arrays themselves');
  assert.deepEqual(puts(), expected);
  r.onPlane = undefined;
  // Anything else written into a plane drops its picture: the plane is sampled again.
  r.attachBacking(10, [{ off: 2048, len: 24, mem: 0 }]);
  const deleted = gl.calls.get('deleteTexture') ?? 0;
  assert.ok(r.transfer(1, 10, 0, { x: 0, y: 0, z: 0, w: 6, h: 4, d: 1 }, 0, 0, 0, true));
  assert.equal((gl.calls.get('deleteTexture') ?? 0) - deleted, 1, 'the luma picture dropped');
  assert.deepEqual(errors, []);
});

/** An AV1 desc (Mesa's `virgl_av1_picture_desc`): a 64x64 frame, one 4-byte tile at 0, the guest's reference map. */
function av1Desc(type: number, map: number[], orderHint: number) {
  const d = new Uint8Array(5132), v = new DataView(d.buffer);
  map.forEach((s, k) => v.setUint32(264 + 4 * k, s, true));
  d[333] = 6; // order_hint_bits_minus_1
  v.setUint32(336, 1 << 6, true); // enable_order_hint
  for (const at of [344, 346, 348, 350]) v.setUint16(at, 64, true);
  d[359] = 7; // primary_ref_frame: none
  d[360] = orderHint;
  d[664] = 1; d[665] = 1; // one tile
  v.setUint16(1188, 1, true); v.setUint16(1316, 1, true);
  v.setUint32(1448, type | 4 | (1 << 14), true); // shown, uniform tiles
  d[1469] = 100;
  v.setUint32(1800, 4, true);
  v.setUint16(5128, 1, true);
  return d;
}

test('VideoContext: an AV1 frame waiting for the next one\'s map goes out when the guest waits on it, or destroys the codec', async () => {
  const t = video(PROFILE.AV1_MAIN);
  for (let k = 0; k < 4; k++) t.v.command(55, new Uint32Array([10 + k, FORMAT_NV12, 64, 64, 61 + 2 * k, 62 + 2 * k]));
  const tile = new Uint8Array([1, 2, 3, 4]);
  t.frame(av1Desc(0, [], 0), tile, 2); // a key frame into buffer 2
  const map = [2, 2, 2, 2, 2, 2, 2, 2];
  for (let k = 1; k <= 7; k++) {
    t.frame(av1Desc(1, map, k), tile, 2 + k);
    map[k] = 2 + k;
  }
  const dec = t.made[0];
  assert.equal(dec.chunks.length, 8);
  // Eight distinct pictures in the guest's map: the next frame (buffer 10) waits, pending.
  t.frame(av1Desc(1, map, 8), tile, 10);
  assert.equal(dec.chunks.length, 8);
  assert.equal(t.v.waiting, 9);
  for (let k = 0; k < 8; k++) dec.out(dec.chunks[k].ts);
  assert.equal(t.v.waiting, 1);
  // The guest waits on it (the queue's nudge): sent, written into buffer 10's planes.
  t.v.nudge();
  assert.equal(dec.chunks.length, 9);
  dec.out(dec.chunks[8].ts);
  assert.deepEqual(t.written.at(-1)!.planes, [61, 62]);
  // Another waits (buffer 11); the guest destroys the codec (Firefox at a seek): sent before the flush, still written.
  t.frame(av1Desc(1, map, 9), tile, 11);
  assert.equal(dec.chunks.length, 9);
  t.v.command(54, new Uint32Array([1]));
  assert.equal(dec.chunks.length, 10);
  assert.equal(dec.flushes, 1);
  dec.out(dec.chunks[9].ts);
  assert.deepEqual(t.written.at(-1)!.planes, [63, 64]);
  dec.flushed!();
  await new Promise((ok) => setTimeout(ok, 0));
  assert.ok(dec.closed);
  assert.deepEqual({ decoded: t.stats.decoded, dropped: t.stats.dropped, errors: t.stats.errors }, { decoded: 10, dropped: 0, errors: 0 });
});

/** A submit of `ctx` with these commands (each with one parameter word). */
const submit = (ctx: number, ...cmds: number[]): WorkerCall => ({ t: 'submit', ctx, words: new Uint32Array(cmds.flatMap((c) => [(1 << 16) | c, 0])) });
const name = (m: WorkerCall) => m.t === 'submit' ? `${m.ctx}:${[...m.words].filter((_, k) => !(k & 1)).map((w) => w & 0xff).join(',')}` : m.t === 'fence' ? `fence${m.id}` : m.t;

/** The queue's view of a renderer whose pending pictures' planes are `pending`, with what each context has attached. */
const pendingOf = (pending: Set<number>, attached: Map<number, Set<number>>) => ({
  ctx: (id: number) => [...attached.get(id) ?? []].some((r) => pending.has(r)),
  res: (id: number) => pending.has(id),
  shared: (a: number, b: number) => [...attached.get(a) ?? []].some((r) => attached.get(b)?.has(r)),
  holds: (ctx: number, res: number) => !!attached.get(ctx)?.has(res),
});

test('delayedDecoder (?gpu=videodelay=): pictures come out later, in order; flush waits for them; none after close', async () => {
  const inner: DecoderFactory = (_c, output) => ({ decode: (_d, _k, ts) => output(ts, {} as DecodedPicture), flush: async () => {}, close: () => {} });
  const got: number[] = [];
  const d = delayedDecoder(inner, 30)({ codec: 'vp09', hardware: false, width: 16, height: 16 }, (ts) => void got.push(ts), () => {});
  const t0 = performance.now();
  d.decode(new Uint8Array(1), true, 1);
  d.decode(new Uint8Array(1), false, 2);
  assert.deepEqual(got, [], 'nothing at once');
  await d.flush();
  assert.deepEqual(got, [1, 2]);
  assert.ok(performance.now() - t0 >= 29, 'out after the delay');
  d.decode(new Uint8Array(1), false, 3);
  d.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(got, [1, 2], 'a picture due after close is dropped');
});

test('webCodecsDecoder: flush resolves after the copies of the frames it output, alone and under delayedDecoder (review/crash-videodelay-spin finding 3)', async () => {
  // A stand-in for WebCodecs: flush outputs what the decoder holds and resolves, while each frame's copyTo resolves a
  // task or more later (a hardware frame's readback). A destroyed codec's decoder is closed once its flush resolves.
  const g = globalThis as Record<string, unknown>;
  const saved = { VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk };
  g.EncodedVideoChunk = class {
    timestamp: number;
    constructor(i: { timestamp: number }) {
      this.timestamp = i.timestamp;
    }
  };
  g.VideoDecoder = class {
    state = 'configured';
    held: number[] = [];
    out: (f: unknown) => void;
    constructor(i: { output: (f: unknown) => void }) {
      this.out = i.output;
    }
    configure() {}
    decode(c: { timestamp: number }) {
      this.held.push(c.timestamp);
    }
    flush() {
      for (const ts of this.held.splice(0))
        this.out({
          timestamp: ts,
          format: 'I420',
          visibleRect: { width: 2, height: 2 },
          copyTo: (_b: Uint8Array, o: { layout: { offset: number; stride: number }[] }) =>
            new Promise((r) => setTimeout(() => r(o.layout), 5)),
          close() {},
        });
      return Promise.resolve();
    }
    close() {
      this.state = 'closed';
    }
  };
  try {
    for (const f of [webCodecsDecoder, delayedDecoder(webCodecsDecoder, 1)]) {
      const got: number[] = [];
      const d = f({ codec: 'vp09', hardware: true, width: 2, height: 2 }, (ts) => void got.push(ts), (e) => assert.fail(e));
      d.decode(new Uint8Array(1), true, 1);
      d.decode(new Uint8Array(1), false, 2);
      await d.flush();
      d.close();
      assert.deepEqual(got, [1, 2], 'what the decoder held is out when its flush resolves');
    }
  } finally {
    Object.assign(g, saved);
  }
});

test('CallQueue: a call waits only if it could see a pending picture; the rest runs, in order', () => {
  // The renderer as the queue sees it: the pending pictures' planes, and what each context has attached (as calls ran).
  const pending = new Set<number>(), attached = new Map<number, Set<number>>();
  const ran: string[] = [];
  let drains = 0, giveUps = 0, nudges = 0;
  const run = (m: WorkerCall) => {
    if (m.t === 'ctxres') {
      const a = attached.get(m.ctx) ?? new Set<number>();
      if (m.attach) a.add(m.res);
      else a.delete(m.res);
      attached.set(m.ctx, a);
    }
    ran.push(m.t === 'ctxres' ? `${m.attach ? 'attach' : 'detach'}${m.ctx}:${m.res}` : m.t === 'transfer' || m.t === 'read' ? `${m.t}${m.res}` : name(m));
  };
  const q = new CallQueue<WorkerCall>({
    run,
    pending: pendingOf(pending, attached),
    nudge: () => nudges++,
    drain: () => drains++,
    giveUp: () => { giveUps++; pending.clear(); },
  });
  const attach = (ctx: number, res: number, on = true): WorkerCall => ({ t: 'ctxres', ctx, res, attach: on });
  // The decoder's context (1) has a buffer's planes (31, 32) attached; a picture goes into them and is pending.
  q.push(attach(1, 31), 0);
  q.push(attach(1, 32), 0);
  q.push(submit(1, 57, 59, 61), 0);
  pending.add(31).add(32);
  q.push(submit(2, 8), 0); // a draw of a context without the planes: runs
  q.push({ t: 'fence', id: 1, at: 0 }, 0); // nothing waits before it: runs
  q.push(submit(1, 57, 59, 61), 0); // the next picture: runs
  q.push(submit(1, 8), 1); // the decoder's context reads its planes (a blit): waits
  q.push(submit(1, 57, 59, 61), 1); // a picture behind its own context's waiting draw: runs too (what it writes waits: `sees`)
  assert.deepEqual(ran, ['attach1:31', 'attach1:32', '1:57,59,61', '2:8', 'fence1', '1:57,59,61', '1:57,59,61']);
  // The compositor (2) attaches a plane to show it: its draws wait from there on; another context's run ahead.
  q.push(attach(2, 31), 2);
  q.push(submit(2, 8), 2);
  q.push(submit(3, 8), 2);
  q.push({ t: 'fence', id: 2, at: 2 }, 2); // after waiting calls: waits, and doesn't hold back what follows
  q.push(submit(3, 9), 2);
  q.push({ t: 'transfer', ctx: 3, res: 31, level: 0, box: { x: 0, y: 0, z: 0, w: 1, h: 1, d: 1 }, offset: 0, stride: 0, layerStride: 0, toHost: false }, 2); // names a plane: waits
  q.push({ t: 'transfer', ctx: 4, res: 40, level: 0, box: { x: 0, y: 0, z: 0, w: 1, h: 1, d: 1 }, offset: 0, stride: 0, layerStride: 0, toHost: true }, 2); // another resource: runs
  q.push(submit(3, 10), 2); // behind its context's waiting transfer: waits
  q.push({ t: 'read', id: 3, res: 40 }, 2); // a read waits for every waiting call, and nothing passes it
  q.push(submit(4, 8), 2);
  assert.deepEqual(ran.slice(7), ['attach2:31', '3:8', '3:9', 'transfer40']);
  assert.ok(q.stalled);
  assert.equal(q.ahead, 5);
  // The picture comes out: the rest in order.
  pending.clear();
  q.progress(7);
  assert.deepEqual(ran.slice(11), ['1:8', '2:8', 'fence2', 'transfer31', '3:10', 'read40', '4:8']);
  assert.ok(!q.stalled);
  assert.equal(q.maxWaitMs, 6);

  // The compositor lets the plane go (detach): its draws run again while a new picture is pending.
  q.push(attach(2, 31, false), 10);
  q.push(submit(1, 57, 59, 61), 10);
  pending.add(31).add(32);
  q.push(submit(2, 8), 10);
  assert.deepEqual(ran.slice(18), ['detach2:31', '1:57,59,61', '2:8']);
  // A new resource, its backing and its attachment run ahead of a waiting call; an unref waits and holds back all after it.
  const res = (id: number): WorkerCall => ({ t: 'res', desc: { id, target: 0, format: 0, bind: 0, width: 1, height: 1, depth: 1, arraySize: 1, lastLevel: 0, samples: 0, flags: 0 } });
  q.push(submit(1, 8), 10);
  q.push(res(9), 10);
  q.push({ t: 'backing', id: 9, backing: [{ off: 0, len: 4, mem: 0 }] }, 10);
  q.push(attach(5, 9), 10);
  q.push({ t: 'unref', id: 9 }, 10);
  q.push(submit(5, 8), 10);
  assert.deepEqual(ran.slice(21), ['res', 'backing', 'attach5:9']);
  // Nothing comes out: nudged once at 30 ms (frames held for the next one sent), drained once at 200 ms, given up at 1 s.
  q.tick(39);
  assert.equal(nudges, 0);
  q.tick(40);
  q.tick(60);
  assert.equal(nudges, 1);
  q.tick(209);
  assert.equal(drains, 0);
  q.tick(210);
  q.tick(250);
  assert.equal(drains, 1);
  assert.equal(giveUps, 0);
  q.tick(1010);
  assert.equal(giveUps, 1);
  assert.equal(nudges, 1);
  assert.deepEqual(ran.slice(24), ['1:8', 'unref', '5:8']);
  assert.ok(!q.stalled);
});

test('CallQueue: a picture that never comes out while later ones do is given up after oldMs (it held every fence)', () => {
  const pending = new Map<number, number>(), attached = new Map<number, Set<number>>([[1, new Set([31])], [2, new Set([31])]]);
  const planes = new Set<number>();
  const ran: string[] = [];
  const q = new CallQueue<WorkerCall>({
    run: (m) => void ran.push(name(m)),
    pending: pendingOf(planes, attached),
    drain: () => {}, giveUp: () => {},
    giveUpOld: (before) => { for (const [ts, at] of pending) if (at < before) pending.delete(ts); if (!pending.size) planes.clear(); },
  });
  // Picture 0 never comes out; the compositor (2), sharing its plane, waits, and so does a fence after it.
  pending.set(0, 0);
  planes.add(31);
  q.push(submit(2, 8), 0);
  q.push({ t: 'fence', id: 1, at: 0 }, 0);
  // Later pictures come out every 400 ms (each a progress: the idle give-up never comes).
  for (let t = 400; t < 3000; t += 400) { q.progress(t); q.tick(t + 20); }
  assert.deepEqual(ran, [], 'held while picture 0 is younger than 3 s');
  q.progress(3000);
  q.tick(3020);
  assert.deepEqual(ran, ['2:8', 'fence1']);
  assert.equal(pending.size, 0);
});

test('CallQueue: a context sharing a resource with a waiting one waits behind it (a compositor sampling a client)', () => {
  // The decoder (1) and the browser's compositor (2) share a picture's plane (31); the compositor draws into its window
  // buffer (50), which the desktop's compositor (6) samples. Context 7 shares nothing.
  const pending = new Set<number>(), attached = new Map<number, Set<number>>([[1, new Set([31])], [2, new Set([31, 50])], [6, new Set([50, 60])], [7, new Set([70])]]);
  const ran: string[] = [];
  const q = new CallQueue<WorkerCall>({
    run: (m) => void ran.push(m.t === 'transfer' ? `transfer${m.res}` : name(m)),
    pending: pendingOf(pending, attached),
    drain: () => {}, giveUp: () => {},
  });
  const transfer = (ctx: number, res: number): WorkerCall => ({ t: 'transfer', ctx, res, level: 0, box: { x: 0, y: 0, z: 0, w: 1, h: 1, d: 1 }, offset: 0, stride: 0, layerStride: 0, toHost: true });
  pending.add(31);
  q.push(submit(2, 8), 0); // the browser draws the picture into its window buffer: waits
  q.push(submit(6, 8), 0); // the desktop samples that buffer: must not see it before the browser's draw
  q.push(submit(7, 8), 0); // an unrelated context: runs ahead
  q.push(transfer(7, 50), 0); // a transfer of the browser's buffer: waits
  q.push(transfer(7, 70), 0); // behind its context's waiting transfer: waits
  q.push(submit(1, 57, 59, 61), 0); // the decoder's next picture: runs, though it shares the plane
  q.push(submit(1, 8), 0); // the decoder's context drawing: waits (it has the pending plane)
  assert.deepEqual(ran, ['7:8', '1:57,59,61']);
  pending.clear();
  q.progress(5);
  assert.deepEqual(ran.slice(2), ['2:8', '6:8', 'transfer50', 'transfer70', '1:8']);
  assert.ok(!q.stalled);
});

test('CallQueue: in a context that decodes and draws (Chromium\'s GPU process), decodes and attaches pass its waiting draw, which waits only for pictures decoded before it', () => {
  // The pictures by the place of the call that decoded them; each decode takes the next buffer's planes (31,32, 33,34, 35,36).
  const pictures = new Map<number, number[]>(), attached = new Map<number, Set<number>>([[1, new Set([31, 32, 33, 34, 35, 36])]]);
  const ran: string[] = [];
  let buffer = 0;
  const before = (n: number) => [...pictures].filter(([k]) => k < n).flatMap(([, p]) => p);
  const q = new CallQueue<WorkerCall>({
    run: (m, n) => {
      if (m.t === 'submit' && [...m.words].some((w) => (w & 0xff) === 61)) pictures.set(n, [31 + 2 * buffer, 32 + 2 * (buffer++)]);
      if (m.t === 'ctxres') attached.get(m.ctx)![m.attach ? 'add' : 'delete'](m.res);
      ran.push(m.t === 'ctxres' ? `${m.attach ? 'attach' : 'detach'}${m.res}` : m.t === 'transfer' ? `transfer${m.res}` : name(m));
    },
    pending: {
      ctx: (id, n) => before(n).some((r) => attached.get(id)?.has(r)),
      res: (id, n) => before(n).includes(id),
      shared: () => false,
      holds: (ctx, res) => !!attached.get(ctx)?.has(res),
    },
    drain: () => {}, giveUp: () => {},
  });
  const transfer = (res: number): WorkerCall => ({ t: 'transfer', ctx: 1, res, level: 0, box: { x: 0, y: 0, z: 0, w: 1, h: 1, d: 1 }, offset: 0, stride: 0, layerStride: 0, toHost: true });
  q.push(submit(1, 57, 59, 61), 0); // picture A (31, 32)
  q.push(submit(1, 8), 0); // a draw: waits for A
  q.push(submit(1, 57, 59, 61), 0); // picture B (33, 34): passes the draw, so the decoder gets it
  q.push({ t: 'ctxres', ctx: 1, res: 50, attach: true }, 0); // the next picture's import: passes too
  q.push(submit(1, 9), 0); // the next draw: behind the first
  assert.deepEqual(ran, ['1:57,59,61', '1:57,59,61', 'attach50']);
  // A comes out: the first draw runs (B was decoded after it), the second waits for B.
  pictures.delete(0);
  q.progress(1);
  assert.deepEqual(ran.slice(3), ['1:8']);
  // A transfer and a detach of the context wait behind its draw, and a decode doesn't pass them (it may read what they bring).
  q.push(transfer(40), 1);
  q.push(submit(1, 57, 59, 61), 1);
  assert.deepEqual(ran.slice(4), []);
  pictures.delete(2);
  q.progress(2);
  assert.deepEqual(ran.slice(4), ['1:9', 'transfer40', '1:57,59,61']);
  q.push(submit(1, 8), 2); // waits for C
  q.push({ t: 'ctxres', ctx: 1, res: 50, attach: false }, 2);
  q.push(submit(1, 57, 59, 61), 2);
  assert.deepEqual(ran.slice(7), []);
  pictures.clear();
  q.progress(3);
  assert.deepEqual(ran.slice(7), ['1:8', 'detach50', '1:57,59,61']);
  // A decode that destroys a sub-context doesn't pass the context's waiting draw (which may use it); one that doesn't, does.
  buffer = 0;
  q.push(submit(1, 57, 59, 61), 3);
  q.push(submit(1, 8), 3);
  q.push(submit(1, 30, 54), 3);
  q.push(submit(2, 57, 59, 61), 3);
  assert.deepEqual(ran.slice(10), ['1:57,59,61', '2:57,59,61']);
  pictures.clear();
  q.progress(4);
  assert.deepEqual(ran.slice(12), ['1:8', '1:30,54']);
});

test('CallQueue.sees: a picture decoded ahead of a waiting call that could see its planes is written after that call', () => {
  // The queue's side: whether a call before a picture's place still waits and could see its planes.
  const attached = new Map<number, Set<number>>([[1, new Set([31, 32, 33, 34])], [2, new Set([60])]]);
  let pending = true;
  const ran: string[] = [];
  const q = new CallQueue<WorkerCall>({
    run: (m) => void ran.push(name(m)),
    pending: { ctx: (id) => pending && id === 1, res: () => false, shared: () => false, holds: (ctx, res) => !!attached.get(ctx)?.has(res) },
    drain: () => {}, giveUp: () => {},
  });
  q.push(submit(1, 8), 0); // place 0: waits
  q.push(submit(2, 8), 0); // place 1: another context's, runs
  assert.ok(q.sees([33, 34], 2), 'the waiting draw (place 0) has the planes attached');
  assert.ok(!q.sees([33, 34], 0), 'nothing before place 0 waits');
  assert.ok(!q.sees([70], 2), 'planes nobody waiting has');
  pending = false;
  q.progress(1);
  assert.ok(!q.sees([33, 34], 2));

  // The context's side: a picture that may not be written yet stays pending, decoded, until `land`.
  let may = false, order = 0;
  const t = video(PROFILE.VP9_PROFILE0, { order: () => order, mayWrite: () => may });
  order = 5;
  t.frame(vp9(true), new Uint8Array([1]));
  t.made[0].out(0);
  assert.deepEqual(t.written, []);
  assert.equal(t.v.waiting, 1);
  assert.deepEqual(t.v.pendingPlanes(5), [], 'a call before the picture doesn\'t wait for it');
  assert.deepEqual(t.v.pendingPlanes(6), [31, 32]);
  t.v.land();
  assert.deepEqual(t.written, []);
  may = true;
  t.v.land();
  assert.deepEqual(t.written, [{ planes: [31, 32], ts: 0 }]);
  assert.equal(t.v.waiting, 0);
});

test('VirglRenderer.submitTouches: what a submit binds, names and has bound; undefined for a command it doesn\'t know', () => {
  const gl = mockGl();
  const errors: string[] = [];
  const r = new VirglRenderer(gl, { ram: () => [new Uint8Array(4096)], log: (m) => errors.push(m) });
  r.createContext(1);
  for (const id of [10, 11, 12]) {
    r.createResource({ id, target: 2, format: 64, bind: 0xa, width: 4, height: 4, depth: 1, arraySize: 1, lastLevel: 0, samples: 0, flags: 0 });
    r.attach(1, id);
  }
  const cmds = (...c: number[][]) => new Uint32Array(c.flat());
  const cmd = (c: number, obj: number, ...p: number[]) => [c | (obj << 8) | (p.length << 16), ...p];
  const view = (h: number, res: number) => cmd(1, 6, h, res, 64 | (2 << 24), 0, 0, 0x688); // CREATE_OBJECT: SAMPLER_VIEW
  const bind = (...h: number[]) => cmd(10, 0, 1, 0, ...h); // SET_SAMPLER_VIEWS: fragment, slot 0
  const draw = cmd(8, 0, 0, 3, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0); // DRAW_VBO
  assert.deepEqual([...r.submitTouches(1, cmds(view(5, 10), bind(5), draw))!], [10]);
  assert.deepEqual([...r.submitTouches(1, cmds(cmd(28, 0, 0), draw))!], [], 'nothing bound yet');
  r.submit(1, cmds(view(5, 10), view(6, 11), bind(5)));
  assert.deepEqual([...r.submitTouches(1, cmds(draw))!], [10], 'what is bound');
  assert.deepEqual([...r.submitTouches(1, cmds(bind(6), draw))!].sort(), [10, 11], 'bound before and bound by it');
  assert.deepEqual([...r.submitTouches(1, cmds(cmd(17, 0, 12, 0, 0, 0, 0, 11, 0, 0, 0, 0, 4, 4, 1)))!].sort(), [10, 11, 12], 'a copy names its two');
  assert.equal(r.submitTouches(1, cmds(cmd(99, 0))), undefined);
  assert.equal(r.videoPending.submit(1, cmds(draw)), false, 'no picture pending');
  assert.deepEqual(errors, []);
});

test('CallQueue: Venus\'s calls that make things run past waiting calls (its ring, polled, may import a resource now); those that end things wait', () => {
  // The decoder's context (1) draws from its pending plane (31): it waits. Meanwhile mpv's Venus context (5) is made,
  // the plane attached to it (the kernel's attach for the guest's dma-buf import, which Venus's ring names next), and
  // its ring's submit sent: none of them waits for the picture.
  const pending = new Set<number>([31]), attached = new Map<number, Set<number>>([[1, new Set([31])]]);
  const ran: string[] = [];
  const q = new CallQueue<WorkerCall>({
    run: (m) => void ran.push(m.t === 'vctx' ? `vctx${m.id}${m.create ? '+' : '-'}` : m.t === 'blob-ctx' ? `blob-ctx${m.ctx}:${m.res}${m.attach ? '+' : '-'}` : name(m)),
    pending: pendingOf(pending, attached),
    drain: () => {}, giveUp: () => {},
  });
  q.push(submit(1, 8), 0);
  q.push({ t: 'vctx', id: 5, create: true, name: 'mpv' }, 0);
  q.push({ t: 'blob', ctx: 5, res: 40, mem: 0, flags: 0, blobId: 1n, size: 4096 }, 0);
  q.push({ t: 'blob-map', res: 40, offset: 0, size: 4096 }, 0);
  q.push({ t: 'blob-ctx', ctx: 5, res: 31, attach: true, size: 4096 }, 0);
  q.push({ t: 'vsubmit', ctx: 5, bytes: new Uint8Array(4) }, 0);
  assert.deepEqual(ran, ['vctx5+', 'blob', 'blob-map', 'blob-ctx5:31+', 'vsubmit']);
  // A detach waits (in the guest's order, after what came before it), and holds back what follows, Venus's too.
  q.push({ t: 'blob-ctx', ctx: 5, res: 31, attach: false, size: 4096 }, 0);
  q.push({ t: 'blob-ctx', ctx: 5, res: 31, attach: true, size: 4096 }, 0);
  q.push({ t: 'vctx', id: 5, create: false }, 0);
  q.push({ t: 'vctx', id: 6, create: true }, 0);
  assert.equal(ran.length, 5);
  pending.clear();
  q.progress(5);
  assert.deepEqual(ran.slice(5), ['1:8', 'blob-ctx5:31-', 'blob-ctx5:31+', 'vctx5-', 'vctx6+']);
});

test('padPlane: a picture widened to its plane, the last column and row repeated', () => {
  // 3×2 luma into a 5×3 plane.
  const y = padPlane(new Uint8Array([1, 2, 3, 4, 5, 6]), 3, 2, 1, 5, 3);
  assert.deepEqual({ w: y.w, h: y.h, data: [...y.data] }, { w: 5, h: 3, data: [1, 2, 3, 3, 3, 4, 5, 6, 6, 6, 4, 5, 6, 6, 6] });
  // Interleaved chroma (2 bytes a texel): 2×1 into 3×2.
  const uv = padPlane(new Uint8Array([10, 20, 30, 40]), 2, 1, 2, 3, 2);
  assert.deepEqual([...uv.data], [10, 20, 30, 40, 30, 40, 10, 20, 30, 40, 30, 40]);
  // Already the plane's size, or larger: as it was.
  const same = new Uint8Array(4);
  assert.equal(padPlane(same, 2, 2, 1, 2, 2).data, same);
  assert.equal(padPlane(same, 2, 2, 1, 1, 1).data, same);
  // From an array with longer rows (4 texels a row, the picture 3×2): its rows alone are taken.
  const wide = padPlane(new Uint8Array([1, 2, 3, 0, 4, 5, 6, 0]), 3, 2, 1, 5, 3, 4, 2);
  assert.deepEqual({ w: wide.w, h: wide.h, data: [...wide.data] }, { w: 5, h: 3, data: [1, 2, 3, 3, 3, 4, 5, 6, 6, 6, 4, 5, 6, 6, 6] });
  // An array of the plane's size already (the picture in its corner) is returned, with its size.
  const big = new Uint8Array(15);
  assert.deepEqual(padPlane(big, 3, 2, 1, 5, 3, 5, 3), { data: big, w: 5, h: 3 });
});

test('fillEdges: a picture\'s last column and row repeated out to its array\'s size, in place', () => {
  const y = new Uint8Array([1, 2, 3, 0, 0, 4, 5, 6, 0, 0, 0, 0, 0, 0, 0]);
  fillEdges(y, 3, 2, 1, 5, 3);
  assert.deepEqual([...y], [1, 2, 3, 3, 3, 4, 5, 6, 6, 6, 4, 5, 6, 6, 6]);
  const uv = new Uint8Array([10, 20, 30, 40, 0, 0, 0, 0, 0, 0, 0, 0]);
  fillEdges(uv, 2, 1, 2, 3, 2);
  assert.deepEqual([...uv], [10, 20, 30, 40, 30, 40, 10, 20, 30, 40, 30, 40]);
  // Nothing to fill: untouched.
  const same = new Uint8Array([1, 2, 3, 4]);
  fillEdges(same, 2, 2, 1, 2, 2);
  assert.deepEqual([...same], [1, 2, 3, 4]);
});
