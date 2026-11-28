// The remote disk's block cache (web/blockcache.ts): the bytes of any read match the source's, and the requests are
// what the cache promises (one per run of missing blocks, none for blocks held).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cachedSource } from '../web/blockcache.ts';
import type { Source } from '../web/disk-sources.ts';

const SIZE = 10 * 4096 + 1234; // a partial last block
const bytes = Uint8Array.from({ length: SIZE }, (_, i) => (i * 2654435761) >>> 24);
const source = () => {
  const reads: [number, number][] = [];
  const src: Source = { size: SIZE, read: (off, len) => (reads.push([off, len]), off + len <= SIZE ? bytes.slice(off, off + len) : undefined) };
  return { src, reads };
};
const same = (a: Uint8Array | undefined, off: number, len: number, what: string) =>
  assert.ok(a && Buffer.compare(a, bytes.subarray(off, off + len)) === 0, `${what}: ${off}+${len} differs`);

test('reads match the source, the cache full or not', () => {
  for (const cacheBlocks of [1, 3, 64]) {
    const { src } = source();
    const c = cachedSource(src, { block: 4096, bytes: cacheBlocks * 4096 });
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
    for (let i = 0; i < 2000; i++) {
      const off = rnd(SIZE);
      const len = Math.min(SIZE - off, rnd(3 * 4096) + 1);
      same(c.read(off, len), off, len, `cache of ${cacheBlocks}`);
    }
    assert.equal(c.read(SIZE - 10, 20), undefined);
    assert.equal(c.read(0, 0)?.length, 0);
  }
});

test('one request per run of missing blocks, none for blocks held', () => {
  const { src, reads } = source();
  const c = cachedSource(src, { block: 4096, bytes: 64 * 4096 });
  same(c.read(100, 10), 100, 10, 'first');
  assert.deepEqual(reads, [[0, 4096]]);
  same(c.read(4096 * 2 + 5, 4096 * 2), 4096 * 2 + 5, 4096 * 2, 'two blocks after a gap');
  assert.deepEqual(reads.at(-1), [8192, 3 * 4096]); // blocks 2..4 in one request
  same(c.read(0, 5 * 4096), 0, 5 * 4096, 'blocks 0..4');
  assert.deepEqual(reads.at(-1), [4096, 4096]); // only block 1 was missing
  const n = reads.length;
  same(c.read(10, 4 * 4096), 10, 4 * 4096, 'held');
  assert.equal(reads.length, n);
  same(c.read(SIZE - 100, 100), SIZE - 100, 100, 'the partial last block');
  assert.deepEqual(reads.at(-1), [10 * 4096, 1234]);
  assert.deepEqual(c.stats.requests, reads.length);
});

test('a read larger than the cache goes past it', () => {
  const { src, reads } = source();
  const c = cachedSource(src, { block: 4096, bytes: 2 * 4096 });
  same(c.read(0, 3 * 4096), 0, 3 * 4096, 'three blocks');
  assert.deepEqual(reads, [[0, 3 * 4096]]);
});

test('over a store (web/diskcache.ts), a second cache reads what the first fetched without a request', async () => {
  const { blockStore } = await import('../web/diskcache.ts');
  const { memFile } = await import('../web/overlay.ts');
  const [data, map] = [memFile(), memFile()];
  const first = source();
  const a = cachedSource(first.src, { block: 4096, bytes: 8 * 4096 }, blockStore(data, map, SIZE, 4096, 64));
  same(a.read(5000, 3 * 4096), 5000, 3 * 4096, 'fetched');
  same(a.read(SIZE - 50, 50), SIZE - 50, 50, 'the last block');
  a.close?.();
  const second = source();
  const b = cachedSource(second.src, { block: 4096, bytes: 8 * 4096 }, blockStore(data, map, SIZE, 4096, 64));
  same(b.read(5000, 3 * 4096), 5000, 3 * 4096, 'kept');
  same(b.read(SIZE - 50, 50), SIZE - 50, 50, 'the last block, kept');
  assert.deepEqual([second.reads.length, b.stats.store?.hits], [0, 5]);
  same(b.read(0, 100), 0, 100, 'not kept');
  assert.deepEqual(second.reads, [[0, 4096]]);
});

test('readAsync: concurrent reads match the source, and a block being fetched is fetched once', async () => {
  const { src, reads } = source();
  let seed = 9;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
  let inFlight = 0, most = 0;
  const asyncSrc = { ...src, readAsync: async (off: number, len: number) => {
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, rnd(4)));
    inFlight--;
    return src.read(off, len);
  } };
  const c = cachedSource(asyncSrc, { block: 4096, bytes: 64 * 4096 });
  await Promise.all(Array.from({ length: 200 }, () => {
    const off = rnd(SIZE);
    const len = Math.min(SIZE - off, rnd(3 * 4096) + 1);
    return c.readAsync!(off, len).then((got) => same(got, off, len, 'async'));
  }));
  // Every block once (the cache holds them all), in requests that overlap none.
  const fetched = reads.flatMap(([off, len]) => Array.from({ length: Math.ceil(len / 4096) }, (_, k) => off / 4096 + k));
  assert.equal(new Set(fetched).size, fetched.length, 'a block fetched twice');
  assert.ok(most > 1 && most <= 8, `${most} at once`);
  // A small cache: blocks evicted while a read waits are fetched again, and the bytes still match.
  const small = cachedSource(asyncSrc, { block: 4096, bytes: 3 * 4096 });
  await Promise.all(Array.from({ length: 100 }, () => {
    const off = rnd(SIZE);
    const len = Math.min(SIZE - off, rnd(2 * 4096) + 1);
    return small.readAsync!(off, len).then((got) => same(got, off, len, 'async, small'));
  }));
});

test("prefetch: the list fetched ahead in the background, within its window, the guest's reads first", async () => {
  const BIG = 64 * 4096;
  const bytes = Uint8Array.from({ length: BIG }, (_, i) => (i * 13 + 5) & 0xff);
  const fetches: { off: number; len: number; at: number }[] = [];
  let inFlight = 0, most = 0;
  const src = { size: BIG, read: (off: number, len: number) => bytes.slice(off, off + len), readAsync: async (off: number, len: number) => {
    fetches.push({ off, len, at: inFlight });
    most = Math.max(most, ++inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    return bytes.slice(off, off + len);
  } };
  const c = cachedSource(src, { block: 4096, bytes: 16 * 4096 }); // no store: a window of 8 blocks
  const list = [0, 1, 2, 3, 10, 11, 12, 40, 41, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 50, 51, 52, 53];
  const running = c.prefetch(list);
  await new Promise((r) => setTimeout(r, 30));
  // The guest has read nothing: the prefetch stops a window (8 entries) and a run past the start.
  const early = fetches.reduce((n, f) => n + f.len / 4096, 0);
  assert.ok(early >= 8 && early <= 16, `${early} blocks before the guest read`);
  // The guest reads the list in order: each read's bytes right, most found already fetched.
  for (const b of list) {
    const got = await c.readAsync!(b * 4096 + 100, 200);
    assert.ok(got && Buffer.compare(got, bytes.subarray(b * 4096 + 100, b * 4096 + 300)) === 0, `block ${b}`);
  }
  await running;
  const p = c.stats.prefetch!;
  assert.equal(p.done, true);
  assert.ok(p.used >= list.length / 2, `${p.used} of ${list.length} prefetched blocks used`);
  assert.ok(most <= 8, `${most} fetches at once`);
  c.close?.();
});

test('prefetch: over a large store it runs a window ahead while the guest is at its menu, then as far as it may', async () => {
  const { AHEAD_START, AHEAD_MAX, EAGER_AFTER } = await import('../web/blockcache.ts');
  const { blockStore } = await import('../web/diskcache.ts');
  const { memFile } = await import('../web/overlay.ts');
  const N = 1024, B = 4096;
  const bytes = Uint8Array.from({ length: N * B }, (_, i) => (i * 7 + 3) & 0xff);
  const make = (ms: number) => {
    let blocks = 0;
    const src = { size: N * B, read: (off: number, len: number) => bytes.slice(off, off + len), readAsync: async (off: number, len: number) => {
      blocks += len / B;
      await new Promise((r) => setTimeout(r, ms));
      return bytes.slice(off, off + len);
    } };
    const c = cachedSource(src, { block: B, bytes: 16 * B }, blockStore(memFile(), memFile(), N * B, B, N));
    return { c, fetched: () => blocks };
  };
  const list = Array.from({ length: N }, (_, i) => i);
  const settle = () => new Promise((r) => setTimeout(r, 60));
  const read = async (c: ReturnType<typeof make>['c'], b: number) => {
    const got = await c.readAsync!(b * B + 10, 20);
    assert.ok(got && Buffer.compare(got, bytes.subarray(b * B + 10, b * B + 30)) === 0, `block ${b}`);
  };
  // The guest reads nothing (a boot menu): a window and a run past it, of 1024 the store could hold.
  {
    const { c, fetched } = make(1);
    void c.prefetch(list);
    await settle();
    assert.ok(fetched() >= AHEAD_START && fetched() <= AHEAD_START + 8, `${fetched()} blocks fetched with the guest idle`);
    assert.equal(c.stats.prefetch!.window, AHEAD_START);
    c.close?.();
  }
  // The guest reads the list's first blocks, short of EAGER_AFTER (the firmware, the menu): still a window ahead.
  {
    const { c, fetched } = make(1);
    void c.prefetch(list);
    for (let b = 0; b < EAGER_AFTER - 1; b++) await read(c, b);
    await settle();
    assert.equal(c.stats.prefetch!.window, AHEAD_START);
    assert.ok(fetched() <= EAGER_AFTER - 1 + AHEAD_START + 8, `${fetched()} blocks fetched, the guest at ${EAGER_AFTER - 1}`);
    c.close?.();
  }
  // Past EAGER_AFTER (the boot under way): as far ahead as it may, AHEAD_MAX (the store holds 1024), and no further.
  {
    const { c, fetched } = make(1);
    void c.prefetch(list);
    for (let b = 0; b <= EAGER_AFTER; b++) await read(c, b);
    await settle();
    const p = c.stats.prefetch!;
    assert.equal(p.window, AHEAD_MAX);
    assert.ok(fetched() > EAGER_AFTER + AHEAD_START + 8, `${fetched()} blocks fetched, the guest at ${EAGER_AFTER}: not eager`);
    assert.ok(fetched() <= EAGER_AFTER + AHEAD_MAX + 8, `${fetched()} blocks fetched, the guest at ${EAGER_AFTER}, a window of ${AHEAD_MAX}`);
    for (let b = EAGER_AFTER + 1; b < 400; b++) await read(c, b);
    c.close?.();
  }
});

test('prefetch: concurrent reads out of the list\'s order all complete while it runs (no read waits on a fetch that never starts)', async () => {
  const BIG = 256 * 4096;
  const bytes = Uint8Array.from({ length: BIG }, (_, i) => (i * 7 + 1) & 0xff);
  let seed = 21;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
  const src = { size: BIG, read: (off: number, len: number) => bytes.slice(off, off + len), readAsync: async (off: number, len: number) => {
    await new Promise((r) => setTimeout(r, rnd(3)));
    return bytes.slice(off, off + len);
  } };
  for (let round = 0; round < 5; round++) {
    const c = cachedSource(src, { block: 4096, bytes: 16 * 4096 });
    const list = Array.from({ length: 200 }, () => rnd(256));
    void c.prefetch(list);
    const reads = Array.from({ length: 120 }, async (_, i) => {
      await new Promise((r) => setTimeout(r, rnd(20)));
      const b = list[Math.min(list.length - 1, i + rnd(30))];
      const got = await c.readAsync!(b * 4096, Math.min(BIG - b * 4096, 4096 * (1 + rnd(3))));
      assert.ok(got && Buffer.compare(got, bytes.subarray(b * 4096, b * 4096 + got.length)) === 0, `block ${b}`);
    });
    const deadline = new Promise((_, no) => setTimeout(() => no(new Error(`round ${round}: reads still waiting after 5 s`)), 5000));
    await Promise.race([Promise.all(reads), deadline]);
    c.close?.();
  }
});

test('a synchronous read of a block the prefetch is fetching fetches it itself (the image\'s opening can\'t wait)', async () => {
  const BIG = 32 * 4096;
  const bytes = Uint8Array.from({ length: BIG }, (_, i) => (i * 3) & 0xff);
  const src = { size: BIG, read: (off: number, len: number) => bytes.slice(off, off + len), readAsync: async (off: number, len: number) => {
    await new Promise((r) => setTimeout(r, 20));
    return bytes.slice(off, off + len);
  } };
  const c = cachedSource(src, { block: 4096, bytes: 16 * 4096 });
  void c.prefetch([0, 1, 2, 3]);
  const got = c.read(4096 + 10, 100); // block 1: the prefetch's, still in flight
  assert.ok(got && Buffer.compare(got, bytes.subarray(4096 + 10, 4096 + 110)) === 0);
  c.close?.();
});

test("a block kept from a run doesn't keep the run's buffer: what the cache holds is its budget", async () => {
  // A run of 8 blocks fetched in one read, then 7 of them pushed out while the first stays: the run's buffer must go.
  const { setFlagsFromString } = await import('node:v8');
  const { runInNewContext } = await import('node:vm');
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const image = new Uint8Array(32 * 4096).map((_, i) => i >> 12);
  let run: WeakRef<ArrayBuffer> | undefined;
  const src: Source = {
    size: image.length,
    read: (off, len) => {
      const b = image.slice(off, off + len);
      if (len === 8 * 4096) run = new WeakRef(b.buffer);
      return b;
    },
  };
  const c = cachedSource(src, { block: 4096, bytes: 8 * 4096 });
  assert.equal(c.read(0, 8 * 4096)?.[5 * 4096], 5, 'the run');
  assert.equal(c.read(0, 10)?.[0], 0, 'its first block, held');
  for (let b = 8; b < 15; b++) assert.equal(c.read(b * 4096, 10)?.[0], b, `block ${b}, one at a time`);
  await new Promise((r) => setImmediate(r));
  gc();
  assert.ok(run, 'one read of the run');
  assert.equal(run.deref(), undefined, "the run's buffer is gone");
  assert.equal(c.read(0, 10)?.[0], 0, 'block 0 still held');
});

test("prefetch without a store: it stays a window ahead past the menu, so it never pushes out of memory what the guest hasn't read yet", async () => {
  // Pieces of two blocks (a chunked image's: `span`), the list every piece's first block, so each fetch brings a sibling
  // the guest never reads; the guest reads the list in order and blocks of its own (off the list) between.
  const { AHEAD_START, EAGER_AFTER } = await import('../web/blockcache.ts');
  const N = 1024, B = 4096, MAX = 64;
  const bytes = Uint8Array.from({ length: N * B }, (_, i) => (i * 5 + 1) & 0xff);
  const times = new Map<number, number>(); // block -> times fetched
  const src: Source = {
    size: N * B,
    read: (off, len) => bytes.slice(off, off + len),
    span: (off, len) => [Math.floor(off / (2 * B)) * 2 * B, Math.min(N * B, Math.ceil((off + len) / (2 * B)) * 2 * B)],
    readAsync: async (off, len) => {
      for (let k = off / B; k < (off + len) / B; k++) times.set(k, (times.get(k) ?? 0) + 1);
      await new Promise((r) => setTimeout(r, 1));
      return bytes.slice(off, off + len);
    },
  };
  const c = cachedSource(src, { block: B, bytes: MAX * B });
  const list = Array.from({ length: 200 }, (_, i) => 2 * i);
  void c.prefetch(list);
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const got = await c.readAsync!(b * B + 10, 20);
    assert.ok(got && Buffer.compare(got, bytes.subarray(b * B + 10, b * B + 30)) === 0, `block ${b}`);
    if (i % 2) await c.readAsync!((600 + (i % 8) * 2) * B, 10); // the guest's own, off the list
    if (i === EAGER_AFTER + 20) {
      await new Promise((r) => setTimeout(r, 40)); // the guest busy: the prefetch runs as far as it may
      const p = c.stats.prefetch!;
      assert.equal(p.window, AHEAD_START);
      // Blocks: each list entry's piece is two.
      assert.ok(p.fetched <= 2 * (i + 1 + AHEAD_START + 8), `${p.fetched} blocks of the list's pieces fetched, the guest at ${i}`);
    }
    await new Promise((r) => setTimeout(r, 1));
  }
  const twice = list.filter((b) => (times.get(b) ?? 0) > 1);
  assert.equal(twice.length, 0, `blocks of the list fetched again: ${twice.slice(0, 8).join(', ')}`);
  c.close?.();
});

/** A source whose fetches end when the test says (`next()`: the oldest one waiting), each logged as it starts. */
function heldSource(size: number, bytes: Uint8Array) {
  const started: { off: number; len: number; signal?: AbortSignal }[] = [];
  const waiting: (() => void)[] = [];
  const src: Source = {
    size,
    read: (off, len) => bytes.slice(off, off + len),
    readAsync: async (off, len, signal) => {
      started.push({ off, len, signal });
      await new Promise<void>((go) => waiting.push(go));
      return bytes.slice(off, off + len);
    },
  };
  const tick = () => new Promise((r) => setTimeout(r, 1));
  return { src, started, next: async () => (waiting.shift()?.(), await tick(), await tick()), tick };
}

test("prefetch: the guest's place is how many blocks of the list it read, so one read far down it moves the window by one", async () => {
  // A restored guest's first reads, or a boot that differs from the traced one, can be of a block late in the list:
  // the window mustn't open to all the list before it.
  const { AHEAD_START } = await import('../web/blockcache.ts');
  const { blockStore } = await import('../web/diskcache.ts');
  const { memFile } = await import('../web/overlay.ts');
  const N = 1024, B = 4096;
  const bytes = Uint8Array.from({ length: N * B }, (_, i) => (i * 7 + 3) & 0xff);
  let blocks = 0;
  const src: Source = { size: N * B, read: (off, len) => bytes.slice(off, off + len), readAsync: async (off, len) => {
    blocks += len / B;
    await new Promise((r) => setTimeout(r, 1));
    return bytes.slice(off, off + len);
  } };
  const c = cachedSource(src, { block: B, bytes: 16 * B }, blockStore(memFile(), memFile(), N * B, B, N));
  void c.prefetch(Array.from({ length: 500 }, (_, i) => i));
  await new Promise((r) => setTimeout(r, 40));
  const got = await c.readAsync!(400 * B, 10); // list index 400
  assert.ok(got && Buffer.compare(got, bytes.subarray(400 * B, 400 * B + 10)) === 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(blocks <= 1 + AHEAD_START + 8, `${blocks} blocks fetched after one read at the list's 400th block`);
  assert.equal(c.stats.prefetch!.window, AHEAD_START);
  c.close?.();
});

test("prefetch's stats: a block pushed out before the guest read it isn't used, and needed the network; blocks, not list entries", async () => {
  const B = 4096, N = 64;
  const bytes = Uint8Array.from({ length: N * B }, (_, i) => (i * 11 + 1) & 0xff);
  const src: Source = { size: N * B, read: (off, len) => bytes.slice(off, off + len), readAsync: async (off, len) => {
    await new Promise((r) => setTimeout(r, 1));
    return bytes.slice(off, off + len);
  } };
  const c = cachedSource(src, { block: B, bytes: 8 * B });
  await c.prefetch([0, 2, 4, 6]);
  await new Promise((r) => setTimeout(r, 20));
  for (let b = 10; b < 18; b++) await c.readAsync!(b * B, 10); // off the list: the four pushed out
  const before = c.stats.requests;
  for (const b of [0, 2, 4, 6]) await c.readAsync!(b * B, 10);
  assert.equal(c.stats.requests - before, 4, 'all four fetched again');
  const p = c.stats.prefetch!;
  assert.deepEqual([p.fetched, p.used, p.late], [4, 0, 4]);
  c.close?.();
  // A piece of two blocks (`span`): one list entry fetches two.
  const wide = cachedSource({ ...src, span: (off, len) => [Math.floor(off / (2 * B)) * 2 * B, Math.ceil((off + len) / (2 * B)) * 2 * B] }, { block: B, bytes: 8 * B });
  await wide.prefetch([4]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wide.stats.prefetch!.fetched, 2);
  wide.close?.();
});

test("a guest's read of a block the prefetch has queued goes before the guest's fetches queued after it", async () => {
  const B = 4096, N = 512;
  const bytes = Uint8Array.from({ length: N * B }, (_, i) => (i * 3 + 7) & 0xff);
  const h = heldSource(N * B, bytes);
  const c = cachedSource(h.src, { block: B, bytes: 64 * B });
  const reads: Promise<unknown>[] = [];
  for (let b = 200; b < 208; b++) reads.push(c.readAsync!(b * B, 10)); // every fetch slot the guest's
  await h.tick();
  void c.prefetch([0, 10, 20, 30]); // queued behind them
  await h.tick();
  for (const b of [300, 302, 304]) reads.push(c.readAsync!(b * B, 10)); // the guest's, queued
  await h.tick();
  const zero = c.readAsync!(10, 10); // block 0: the prefetch's, queued
  await h.tick();
  assert.equal(h.started.length, 8);
  await h.next(); // a slot frees
  assert.equal(h.started[8].off, 0, `the 9th fetch is of block ${h.started[8].off / B}, not the waited-on block 0`);
  for (let i = 0; i < 20; i++) await h.next();
  assert.ok(await zero);
  await Promise.all(reads);
  c.close?.();
});

test("close aborts the cache's fetches, and what they bring after it goes nowhere (no write to the closed store, no rejection)", async () => {
  const { blockStore } = await import('../web/diskcache.ts');
  const { memFile } = await import('../web/overlay.ts');
  const B = 4096, N = 256;
  const bytes = Uint8Array.from({ length: N * B }, (_, i) => (i * 5 + 3) & 0xff);
  const h = heldSource(N * B, bytes);
  // The store's files refuse every call once closed, as a closed sync handle does.
  let shut = false, refused = 0;
  const guard = (f: ReturnType<typeof memFile>) => {
    const on = <T extends unknown[], R>(g: (...a: T) => R) => (...a: T) => {
      if (shut) {
        refused++;
        throw new DOMException('closed', 'InvalidStateError');
      }
      return g(...a);
    };
    return { read: on(f.read), write: on(f.write), getSize: on(f.getSize), truncate: on(f.truncate), flush: on(f.flush) };
  };
  const store = blockStore(guard(memFile()), guard(memFile()), N * B, B, N, () => (shut = true));
  const c = cachedSource(h.src, { block: B, bytes: 16 * B }, store);
  const rejected: unknown[] = [];
  const onRejection = (e: unknown) => rejected.push(e);
  process.on('unhandledRejection', onRejection);
  try {
    void c.prefetch([0, 10, 20, 30, 40]);
    await h.tick();
    assert.equal(h.started.length, 4);
    c.close?.();
    assert.ok(h.started.every((f) => f.signal?.aborted), 'the fetches in flight aborted');
    for (let i = 0; i < 6; i++) await h.next();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.started.length, 4, 'nothing fetched after the close');
    assert.deepEqual(rejected, []);
    assert.equal(refused, 0, 'nothing written to the closed store');
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test("a guest's read that waited on the prefetch's fetch, which failed, fetches the blocks itself", async () => {
  const B = 4096, N = 32;
  const bytes = Uint8Array.from({ length: N * B }, (_, i) => (i * 13 + 5) & 0xff);
  const asked: [number, number][] = [];
  const src: Source = { size: N * B, read: (off, len) => bytes.slice(off, off + len), readAsync: async (off, len) => {
    asked.push([off, len]);
    await new Promise((r) => setTimeout(r, 2));
    return asked.length === 1 ? undefined : bytes.slice(off, off + len); // the first (the prefetch's) fails
  } };
  const c = cachedSource(src, { block: B, bytes: 16 * B });
  void c.prefetch([9]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(asked.length, 1, "the prefetch's fetch in flight");
  const got = await c.readAsync!(9 * B + 10, 20);
  assert.ok(got && Buffer.compare(got, bytes.subarray(9 * B + 10, 9 * B + 30)) === 0, 'the read got its bytes');
  assert.deepEqual(asked, [[9 * B, B], [9 * B, B]], 'and asked for them itself');
  assert.equal(c.stats.misses, 1, 'one read, one miss');
  // A guest fetch of its own that fails fails the read (the source tried already): no retry of it.
  const once: Source = { ...src, readAsync: async (off, len) => (asked.push([off, len]), undefined) };
  const d = cachedSource(once, { block: B, bytes: 16 * B });
  asked.length = 0;
  assert.equal(await d.readAsync!(3 * B, 10), undefined);
  assert.equal(asked.length, 1);
  c.close?.();
  d.close?.();
});

test("the stats count a read's blocks once, whatever it waited on; the prefetch is done only at its list's end; the surface's reads count nothing", async () => {
  const { blockStore } = await import('../web/diskcache.ts');
  const { memFile } = await import('../web/overlay.ts');
  const B = 4096, N = 64;
  const bytes = Uint8Array.from({ length: N * B }, (_, i) => (i * 17 + 1) & 0xff);
  const h = heldSource(N * B, bytes);
  const store = blockStore(memFile(), memFile(), N * B, B, N);
  const c = cachedSource(h.src, { block: B, bytes: 16 * B }, store);
  void c.prefetch([5, 6, 7]);
  await h.tick();
  const r = c.readAsync!(5 * B, 10); // waits on the prefetch's fetch, then finds the block in the store
  await h.tick();
  await h.next();
  assert.ok(await r);
  assert.deepEqual([c.stats.hits, c.stats.misses, c.stats.store!.hits], [0, 1, 0], 'one miss, no hit, no store hit');
  // The surface reads what's kept without counting, in the cache's stats or the store's.
  const reads = store.stats().reads;
  assert.ok(c.kept.read!(6 * B, 10)); // in the store alone
  assert.deepEqual([c.stats.hits, c.stats.misses, c.stats.store!.hits, store.stats().reads], [0, 1, 0, reads]);
  c.close?.();
  // A prefetch that stops because the store gave up, or the cache closed, isn't done.
  for (const stop of ['giveUp', 'close'] as const) {
    const g = heldSource(N * B, bytes);
    const s = blockStore(memFile(), memFile(), N * B, B, N);
    const x = cachedSource(g.src, { block: B, bytes: 16 * B }, s);
    const run = x.prefetch(Array.from({ length: 40 }, (_, i) => i * 2)); // 40 runs of one block: past one window
    await g.tick();
    if (stop === 'giveUp') s.giveUp();
    else x.close?.();
    for (let i = 0; i < 8; i++) await g.next();
    await run;
    assert.equal(x.stats.prefetch!.done, false, stop);
    x.close?.();
  }
  // At the list's end: done.
  const e = cachedSource({ ...h.src, readAsync: async (off, len) => bytes.slice(off, off + len) }, { block: B, bytes: 16 * B });
  await e.prefetch([1, 2]);
  assert.equal(e.stats.prefetch!.done, true);
  e.close?.();
});

test('a read past the cache (larger than it) is aborted at close too', async () => {
  const B = 4096, N = 64;
  const bytes = new Uint8Array(N * B);
  const h = heldSource(N * B, bytes);
  const c = cachedSource(h.src, { block: B, bytes: 2 * B });
  const r = c.readAsync!(0, 8 * B);
  await h.tick();
  assert.equal(h.started.length, 1);
  c.close?.();
  assert.equal(h.started[0].signal?.aborted, true, 'its fetch aborted');
  await h.next();
  await r;
});
