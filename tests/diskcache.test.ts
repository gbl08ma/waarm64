// The remote disk's blocks kept in OPFS (web/diskcache.ts), over memory files: blocks come back as kept, across a
// reopening; a full store reuses its slots in the order they were filled; a crash at any write leaves no block
// mapped to another block's bytes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockStore, cacheKey } from '../web/diskcache.ts';
import { memFile, type SyncFile } from '../web/overlay.ts';

const BLOCK = 4096;
const SIZE = 20 * BLOCK + 100; // a short last block
const blockOf = (b: number) => Uint8Array.from({ length: Math.min(BLOCK, SIZE - b * BLOCK) }, (_, i) => (b * 31 + i * 7) & 0xff);
const sameBlock = (got: Uint8Array | undefined, b: number) => assert.ok(got && Buffer.compare(got, blockOf(b)) === 0, `block ${b}`);

test('blocks come back as kept, after a reopening too', () => {
  const [data, map] = [memFile(), memFile()];
  const s = blockStore(data, map, SIZE, BLOCK, 64);
  for (const b of [3, 0, 20, 7]) s.put(b, blockOf(b));
  for (const b of [3, 0, 20, 7]) sameBlock(s.get(b), b);
  assert.equal(s.get(5), undefined);
  s.put(5, new Uint8Array(10)); // a wrong length: not kept
  assert.equal(s.get(5), undefined);
  s.close();
  const again = blockStore(data, map, SIZE, BLOCK, 64);
  for (const b of [3, 0, 20, 7]) sameBlock(again.get(b), b);
  assert.equal(again.stats().held, 4);
});

test('a full store reuses its slots, oldest first, and a smaller budget drops what lies past it', () => {
  const [data, map] = [memFile(), memFile()];
  const s = blockStore(data, map, SIZE, BLOCK, 4);
  for (let b = 0; b < 6; b++) s.put(b, blockOf(b));
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((b) => s.get(b) !== undefined), [false, false, true, true, true, true]);
  for (let b = 2; b < 6; b++) sameBlock(s.get(b), b);
  // Reopened with room for two: the blocks in slots 2 and 3 are dropped.
  const small = blockStore(data, map, SIZE, BLOCK, 2);
  assert.equal(small.stats().held, 2);
  for (let b = 0; b < 6; b++) { const got = small.get(b); if (got) sameBlock(got, b); }
});

test('a crash after any write leaves every mapped block with its own bytes', () => {
  // Every write and flush logged; a crash keeps what was flushed, plus any prefix of the unflushed writes.
  type Op = { file: 'data' | 'map'; at: number; bytes: Uint8Array } | { file: 'data' | 'map'; flush: true };
  const ops: Op[] = [];
  const logged = (name: 'data' | 'map', f: SyncFile): SyncFile => ({
    ...f,
    read: f.read.bind(f), getSize: f.getSize.bind(f), truncate: f.truncate.bind(f),
    write: (buf, o) => (ops.push({ file: name, at: o.at, bytes: buf.slice() }), f.write(buf, o)),
    flush: () => (ops.push({ file: name, flush: true }), f.flush()),
  });
  const s = blockStore(logged('data', memFile()), logged('map', memFile()), SIZE, BLOCK, 3);
  for (const b of [1, 4, 9, 4, 12, 15, 2, 1]) s.put(b, blockOf(b));
  for (let k = 0; k <= ops.length; k++) {
    // The state after the first k operations, every write landed (the worst case: a map entry with its data or not).
    const [data, map] = [memFile(), memFile()];
    for (const op of ops.slice(0, k)) if ('at' in op) (op.file === 'data' ? data : map).write(op.bytes, { at: op.at });
    const r = blockStore(data, map, SIZE, BLOCK, 3);
    for (let b = 0; b <= 20; b++) { const got = r.get(b); if (got) sameBlock(got, b); }
  }
});

test('a short write (the storage full) gives up: nothing kept, its space given back; releaseStores empties the open ones', async () => {
  const { releaseStores } = await import('../web/diskcache.ts');
  // A data file that takes 3 blocks, then answers short, as Chromium's sync handles do at the quota.
  const full = memFile();
  let room = 3 * BLOCK;
  const data: SyncFile = { ...full, read: full.read.bind(full), getSize: full.getSize.bind(full), truncate: full.truncate.bind(full), flush: full.flush.bind(full),
    write: (buf, o) => { if (buf.length > room) return 0xfffffff8; room -= buf.length; return full.write(buf, o); } };
  const map = memFile();
  const s = blockStore(data, map, SIZE, BLOCK, 64);
  for (const b of [0, 1, 2]) s.put(b, blockOf(b));
  sameBlock(s.get(1), 1);
  s.put(3, blockOf(3)); // no room
  assert.deepEqual([s.get(1), s.get(3), s.stats().gaveUp, full.getSize(), map.getSize()], [undefined, undefined, true, 0, 0]);
  s.put(4, blockOf(4)); // a store that gave up keeps nothing more
  assert.equal(s.get(4), undefined);
  s.close();
  // A write that throws QuotaExceededError instead (Chromium's sync handles in an on-disk profile): the same, and the
  // put that met it doesn't throw (it's in a guest's read).
  const thrown = memFile();
  const quota: SyncFile = { ...thrown, read: thrown.read.bind(thrown), getSize: thrown.getSize.bind(thrown), truncate: thrown.truncate.bind(thrown), flush: thrown.flush.bind(thrown),
    write: (buf, o) => { if (thrown.getSize() + buf.length > 2 * BLOCK) throw new DOMException('No space available for this operation', 'QuotaExceededError'); return thrown.write(buf, o); } };
  const t = blockStore(quota, memFile(), SIZE, BLOCK, 64);
  t.put(0, blockOf(0));
  t.put(1, blockOf(1));
  t.put(2, blockOf(2));
  assert.deepEqual([t.get(0), t.stats().gaveUp, thrown.getSize()], [undefined, true, 0]);
  t.close();
  // Two open stores: releasing them frees what one holds; again, nothing is left to free.
  const [a, b] = [blockStore(memFile(), memFile(), SIZE, BLOCK, 8), blockStore(memFile(), memFile(), SIZE, BLOCK, 8)];
  a.put(5, blockOf(5));
  assert.equal(releaseStores(), true);
  assert.deepEqual([a.get(5), a.stats().gaveUp, b.stats().gaveUp], [undefined, true, true]);
  assert.equal(releaseStores(), false);
  a.close();
  b.close();
});

// In Chromium, on OPFS (a worker's sync access handles): kept across an opening, one opener at a time, and Clear
// empties an image a machine reads too (it gives its store up).
test('on OPFS: kept across an opening, one opener at a time, Clear empties the open one too', async () => {
  const { chromium } = await import('../tools/chromium.ts');
  const { startServer } = await import('../tools/serve.ts');
  const server = await startServer();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/tests/browser/core.html`);
    const r = await page.evaluate(async () => {
      const src = `
        import { openBlockStore, clearCaches, cacheBytes, cacheKey } from '${location.origin}/web/diskcache.ts';
        const B = 65536, SIZE = 10 * B;
        const block = (b) => Uint8Array.from({ length: B }, (_, i) => (b + i) & 255);
        const key = await cacheKey('an image', B), other = await cacheKey('another', B);
        const a = await openBlockStore(key, SIZE, B);
        a.put(2, block(2)); a.put(7, block(7));
        const t0 = performance.now();
        const second = await openBlockStore(key, SIZE, B); // held by a, in this worker: none, at once (not after 2 s)
        const waited = performance.now() - t0;
        a.close();
        const b = await openBlockStore(key, SIZE, B);
        const back = [2, 7, 3].map((k) => { const x = b.get(k); return x ? x[5] === ((k + 5) & 255) : null; });
        const o = await openBlockStore(other, SIZE, B);
        o.put(0, block(0)); o.close();
        await new Promise((r) => setTimeout(r, 50));
        const before = await cacheBytes();
        await clearCaches(); // the other image's goes; b, open, gives its space back
        const after = await cacheBytes();
        b.close();
        postMessage({ second: second === undefined, waited, back, before, after, held: b.stats().held, active: b.active() });`;
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })), { type: 'module' });
      return await new Promise((resolve, reject) => { w.onmessage = (e) => resolve(e.data); w.onerror = (e) => reject(new Error(e.message)); });
    }) as { second: boolean; waited: number; back: (boolean | null)[]; before: number; after: number; held: number; active: boolean };
    assert.deepEqual([r.second, r.back, r.held, r.active], [true, [true, true, null], 0, false]);
    assert.ok(r.waited < 1000, `the second opening waited ${r.waited} ms for its own worker's lock`);
    assert.ok(r.before >= 3 * 65536 && r.after === 0, `${r.before} → ${r.after}`);
  } finally {
    await browser.close();
    server.close();
  }
});

test("a slot claimed twice in the map file (damage) is mended in the file at the opening: the loser never claims it again", () => {
  const [data, map] = [memFile(), memFile()];
  const s = blockStore(data, map, SIZE, BLOCK, 4);
  for (const b of [5, 9]) s.put(b, blockOf(b));
  s.close();
  // Block 12's entry names block 9's slot too.
  const entries = new Uint32Array(map.bytes().slice().buffer);
  map.write(new Uint8Array(Uint32Array.of(entries[9]).buffer), { at: 12 * 4 });
  const again = blockStore(data, map, SIZE, BLOCK, 4);
  assert.equal(again.get(12), undefined, 'block 12 not held: the first claimant in block order wins');
  // 9's slot reused (the store full, oldest first) by a block after 12, then a reopening.
  for (let b = 13; b <= 18; b++) again.put(b, blockOf(b));
  again.close();
  const third = blockStore(data, map, SIZE, BLOCK, 4);
  for (let b = 0; b < 21; b++) {
    const got = third.get(b);
    if (got) sameBlock(got, b);
  }
});

test("a store's directory is named by its block size too: a store written in other blocks is never read in these", async () => {
  // Its map's slots are offsets in blocks of the size it was written with.
  assert.notEqual(await cacheKey('an image', 1 << 20), await cacheKey('an image', 1 << 21));
  assert.equal(await cacheKey('an image', 1 << 20), await cacheKey('an image', 1 << 20));
  assert.notEqual(await cacheKey('an image', 1 << 20), await cacheKey('another', 1 << 20));
});

test('a mapped slot past the data file is dropped at the opening, and one that reads short is fetched and kept again', () => {
  const [data, map] = [memFile(), memFile()];
  const s = blockStore(data, map, SIZE, BLOCK, 8);
  for (const b of [1, 2, 3]) s.put(b, blockOf(b));
  s.close();
  data.truncate(2 * BLOCK + 10); // block 3's slot (2) cut short
  const again = blockStore(data, map, SIZE, BLOCK, 8);
  assert.deepEqual([again.has(1), again.has(2), again.has(3)], [true, true, false], 'past the data: not held');
  again.put(3, blockOf(3));
  sameBlock(again.get(3), 3);
  // The data cut short while open (or a read of it falls short): the block is fetched, and what's fetched kept.
  data.truncate(BLOCK + 10);
  assert.equal(again.get(2), undefined);
  assert.equal(again.has(2), false, 'not held once it read short');
  again.put(2, blockOf(2));
  sameBlock(again.get(2), 2);
});

test('a full store reuses its slots in the order they were filled across openings too, and gives back what a smaller budget left', () => {
  const [data, map] = [memFile(), memFile()];
  const s = blockStore(data, map, SIZE, BLOCK, 4);
  for (let b = 0; b < 6; b++) s.put(b, blockOf(b)); // 4 and 5 in slots 0 and 1
  s.close();
  const again = blockStore(data, map, SIZE, BLOCK, 4);
  again.put(6, blockOf(6)); // slot 2, the oldest: block 2's
  assert.deepEqual([2, 3, 4, 5, 6].map((b) => again.has(b)), [false, true, true, true, true]);
  for (const b of [3, 4, 5, 6]) sameBlock(again.get(b), b);
  again.close();
  const small = blockStore(data, map, SIZE, BLOCK, 2);
  assert.equal(data.getSize(), 2 * BLOCK, 'the slots past the budget cut off');
  for (let b = 0; b < 7; b++) { const got = small.get(b); if (got) sameBlock(got, b); }
});

test("a store's file that throws (not the quota) gives the store up, never throws into a read", () => {
  const f = memFile();
  let fail = false;
  const data: SyncFile = { ...f, getSize: f.getSize.bind(f), truncate: f.truncate.bind(f), flush: f.flush.bind(f),
    read: (buf, o) => { if (fail) throw new DOMException('gone', 'NotReadableError'); return f.read(buf, o); },
    write: (buf, o) => { if (fail) throw new DOMException('closed', 'InvalidStateError'); return f.write(buf, o); } };
  const s = blockStore(data, memFile(), SIZE, BLOCK, 8);
  s.put(1, blockOf(1));
  fail = true;
  assert.equal(s.get(1), undefined);
  assert.equal(s.stats().gaveUp, true);
  const t = blockStore(data, memFile(), SIZE, BLOCK, 8);
  t.put(2, blockOf(2));
  assert.equal(t.stats().gaveUp, true);
});

test('a power loss keeps only what was flushed: an entry dropped at the opening is durable before its slot is filled again', () => {
  /** A memory file whose flushed bytes are what a power loss leaves (`lost`). */
  const durable = () => {
    const f = memFile();
    let saved = new Uint8Array(0);
    const file: SyncFile = { read: f.read.bind(f), write: f.write.bind(f), getSize: f.getSize.bind(f), truncate: f.truncate.bind(f),
      flush: () => { f.flush(); saved = f.bytes().slice(0, f.getSize()); } };
    const lost = () => { const g = memFile(); g.write(saved, { at: 0 }); return g; };
    return { file, lost };
  };
  const [data, map] = [durable(), durable()];
  // Block 0 in slot 0; block 2's entry names slot 1, past the data (a smaller budget's, cut off): both flushed.
  data.file.write(blockOf(0), { at: 0 });
  data.file.flush();
  const entries = new Uint32Array(21);
  entries[0] = 1;
  entries[2] = 2;
  map.file.write(new Uint8Array(entries.buffer), { at: 0 });
  map.file.flush();
  const s = blockStore(data.file, map.file, SIZE, BLOCK, 4);
  assert.equal(s.get(2), undefined, 'block 2 dropped');
  s.put(5, blockOf(5)); // slot 1, its data flushed
  // The power goes: the files as flushed.
  const after = blockStore(data.lost(), map.lost(), SIZE, BLOCK, 4);
  for (let b = 0; b < 21; b++) { const got = after.get(b); if (got) sameBlock(got, b); }
});

test("on OPFS: Clear while a store is opening (its lock still waited for) empties it too, and counts it", async () => {
  const { chromium } = await import('../tools/chromium.ts');
  const { startServer } = await import('../tools/serve.ts');
  const server = await startServer();
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/tests/browser/core.html`);
    const r = await page.evaluate(async () => {
      const src = `
        import { openBlockStore, clearCaches, cacheBytes, cacheKey } from '${location.origin}/web/diskcache.ts';
        const B = 65536, SIZE = 10 * B;
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const key = await cacheKey('an opening image', B);
        const first = await openBlockStore(key, SIZE, B);
        first.put(1, Uint8Array.from({ length: B }, (_, i) => i & 255));
        first.close();
        // The image's previous reader (a machine's old device worker) lets go 300 ms on.
        let letGo;
        void navigator.locks.request('waarm64-cache:' + key, () => new Promise((r) => (letGo = r)));
        await sleep(20);
        const opening = openBlockStore(key, SIZE, B);
        await sleep(100);
        const t0 = performance.now();
        const clearing = clearCaches();
        await sleep(200);
        letGo();
        const s = await opening;
        const freed = await clearing;
        const took = performance.now() - t0;
        const after = await cacheBytes();
        s?.close();
        postMessage({ opened: !!s, active: s?.active(), freed, took, after });`;
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })), { type: 'module' });
      return await new Promise((resolve, reject) => { w.onmessage = (e) => resolve(e.data); w.onerror = (e) => reject(new Error(e.message)); });
    }) as { opened: boolean; active: boolean; freed: number; took: number; after: number };
    assert.deepEqual([r.opened, r.active], [true, false], 'the store opened, and gave up for the Clear');
    assert.ok(r.freed >= 65536 && r.after < 65536, `freed ${r.freed}, ${r.after} left`);
    assert.ok(r.took < 1500, `the Clear took ${r.took} ms`);
  } finally {
    await browser.close();
    server.close();
  }
});
