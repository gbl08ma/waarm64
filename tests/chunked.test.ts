// Chunked images (web/chunked.ts, tools/chunk-image.ts): an image cut into content-addressed pieces reads back as the
// file under the block cache, from a host with byte ranges and from one that answers a range with the whole piece (a
// Cloudflare Worker's static assets, as Pages did); the manifest's id follows the content; nothing is taken on the
// host's word; a boot trace is fetched ahead and checked. The reads without the cache and Buildroot's boot on a chunked
// image in Chromium are tests/chunked-reads.test.ts's (heavy in the disks' area).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { cachedSource } from '../web/blockcache.ts';
import { checkManifest, chunkedSource, contentId, type Manifest } from '../web/chunked.ts';
import { sha256Hex } from '../web/sha256.ts';
import { createHash } from 'node:crypto';
import { msgOf } from '../web/msg.ts';
import { chunkedImage, cut, host, MiB, TOOL } from './chunked.ts';

const fx = chunkedImage();
const same = fx.same;
let tmp: string;
let image: Uint8Array;
before(() => ({ tmp, image } = fx));

test('the tool cuts content-addressed pieces and a manifest', () => {
  const m = JSON.parse(readFileSync(join(tmp, 'out/manifest.json'), 'utf8')) as Manifest;
  assert.deepEqual([m.size, m.piece, m.hashes.length], [image.length, MiB, 5]);
  assert.equal(m.hashes[1], m.hashes[3]); // the zero pieces
  assert.equal(readdirSync(join(tmp, 'out/pieces')).length, 4);
  // The id follows the content: one byte changed, another id; the same bytes cut again, the same id.
  cut(join(tmp, 'disk.img'), join(tmp, 'again'));
  assert.equal((JSON.parse(readFileSync(join(tmp, 'again/manifest.json'), 'utf8')) as Manifest).id, m.id);
  const changed = image.slice();
  changed[3 * MiB + 5] = 1;
  writeFileSync(join(tmp, 'changed.img'), changed);
  cut(join(tmp, 'changed.img'), join(tmp, 'changed'));
  assert.notEqual((JSON.parse(readFileSync(join(tmp, 'changed/manifest.json'), 'utf8')) as Manifest).id, m.id);
  // The name the page shows: the image's file name, or `--name`'s (the id doesn't change).
  assert.equal(m.name, 'disk.img');
  execFileSync(process.execPath, [TOOL, join(tmp, 'disk.img'), join(tmp, 'named'), '1', '--name', 'Desktop Demo'], { stdio: 'pipe' });
  const named = JSON.parse(readFileSync(join(tmp, 'named/manifest.json'), 'utf8')) as Manifest;
  assert.deepEqual([named.name, named.id], ['Desktop Demo', m.id]);
});

test('without ranges, the block cache above takes whole pieces: each fetched once', () => {
  const h = host(join(tmp, 'out'), false);
  const c = cachedSource(chunkedSource('http://h/manifest.json', h.get), { block: MiB / 4, bytes: 8 * MiB });
  let seed = 5;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
  for (let i = 0; i < 300; i++) {
    const off = rnd(image.length);
    const len = Math.min(image.length - off, rnd(MiB) + 1);
    same(c.read(off, len), off, len, 'cached, no ranges');
  }
  const pieces = h.gets.filter((g) => g.path.endsWith('.bin'));
  assert.equal(pieces.length, 5, `${pieces.length} piece fetches`); // five pieces, each once
});

test('the block cache over a chunked image', () => {
  const h = host(join(tmp, 'out'), true);
  const c = cachedSource(chunkedSource('http://h/manifest.json', h.get), { block: MiB / 4, bytes: 2 * MiB });
  for (let off = 0; off + 70_000 <= image.length; off += 33_333) same(c.read(off, 70_000), off, 70_000, 'cached');
  assert.equal(c.stats.fetched, image.length - 0); // every block once: the reads go forward
});

test('tools/disk-trace.ts: a run\'s reads, up to a mark, as 1 MiB blocks in first-read order, the id unchanged', () => {
  // t (ms), offset, length, ms: reads at 3.5 MiB, 0, 3.9 MiB (over two blocks), 0 again, then after the mark.
  const run = { marks: { login: 50, painted: 100 }, io: { trace: [1, 3.5 * MiB, 100, 1, 2, 0, 512, 1, 3, 3.9 * MiB, 0.2 * MiB, 1, 4, 10, 10, 1, 120, 2 * MiB, 10, 1] } };
  writeFileSync(join(tmp, 'run.json'), JSON.stringify(run));
  const tool = new URL('../tools/disk-trace.ts', import.meta.url).pathname;
  execFileSync(process.execPath, [tool, join(tmp, 'run.json'), join(tmp, 'out/manifest.json'), join(tmp, 'out/prefetch.json')], { stdio: 'pipe' });
  const m = JSON.parse(readFileSync(join(tmp, 'out/manifest.json'), 'utf8')) as Manifest;
  const p = JSON.parse(readFileSync(join(tmp, 'out/prefetch.json'), 'utf8')) as Manifest;
  assert.deepEqual([p.id, p.prefetch], [m.id, { block: MiB, blocks: [3, 0, 4] }]);
  execFileSync(process.execPath, [tool, join(tmp, 'run.json'), join(tmp, 'out/manifest.json'), join(tmp, 'out/early.json'), '--until', 'login'], { stdio: 'pipe' });
  assert.deepEqual((JSON.parse(readFileSync(join(tmp, 'out/early.json'), 'utf8')) as Manifest).prefetch!.blocks, [3, 0, 4]);
  // Past the mark: the read at 120 ms (block 2) is left out either way; with no `--until`, the last mark (100) bounds it.
});

test('a malformed manifest or a missing piece is refused', () => {
  const h = host(join(tmp, 'out'), true);
  writeFileSync(join(tmp, 'out/bad.json'), JSON.stringify({ format: 'waarm64-chunked-1', size: 10, piece: MiB, pieces: 'x', hashes: [] }));
  assert.throws(() => chunkedSource('http://h/bad.json', h.get), (e) => msgOf(e)?.key === 'disks:chunked.malformed');
  writeFileSync(join(tmp, 'out/other.json'), JSON.stringify({ format: 'something' }));
  assert.throws(() => chunkedSource('http://h/other.json', h.get), (e) => msgOf(e)?.key === 'disks:chunked.notManifest');
  const m = JSON.parse(readFileSync(join(tmp, 'out/manifest.json'), 'utf8')) as Manifest;
  const hashes = m.hashes.map((x, i) => (i === 2 ? '0'.repeat(64) : x));
  writeFileSync(join(tmp, 'out/gone.json'), JSON.stringify({ ...m, hashes, id: contentId(hashes) }));
  const src = chunkedSource('http://h/gone.json', h.get);
  assert.equal(src.read(2 * MiB + 10, 100), undefined);
  same(src.read(10, 100), 10, 100, 'a piece that is there');
});

// REVIEW.md (review/demo-page) R1: nothing a disk reads is taken on the host's word.
test('a manifest whose id is not its hashes\', or whose hashes are not hex, is refused; one of another id than the disk was added as too', () => {
  const m = JSON.parse(readFileSync(join(tmp, 'out/manifest.json'), 'utf8')) as Manifest;
  assert.equal(contentId(m.hashes), m.id, "the tool's id is the hashes'");
  const refused = (x: unknown) => assert.throws(() => checkManifest(x), (e) => msgOf(e)?.key === 'disks:chunked.malformed', JSON.stringify(x).slice(0, 80));
  refused({ ...m, id: 'ab'.repeat(32) });
  refused({ ...m, hashes: m.hashes.map((x, i) => (i === 0 ? '../../etc' : x)), id: contentId(m.hashes.map((x, i) => (i === 0 ? '../../etc' : x))) });
  refused({ ...m, hashes: m.hashes.map((x) => x.toUpperCase()), id: contentId(m.hashes.map((x) => x.toUpperCase())) });
  const h = host(join(tmp, 'out'), true);
  assert.throws(() => chunkedSource('http://h/manifest.json', h.get, 'cd'.repeat(32)), (e) => msgOf(e)?.key === 'disks:chunked.otherImage');
  assert.equal(chunkedSource('http://h/manifest.json', h.get, m.id).size, image.length);
});

test("a piece whose bytes aren't its hash's reads as a failed read, synchronously or not", async () => {
  const dir = join(tmp, 'planted');
  cut(join(tmp, 'disk.img'), dir);
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const file = join(dir, 'pieces', `${m.hashes[2]}.bin`);
  const bytes = readFileSync(file);
  bytes[7] ^= 1;
  writeFileSync(file, bytes);
  const src = chunkedSource('http://h/manifest.json', host(dir, true).get);
  assert.equal(src.read(2 * MiB + 10, 100), undefined, 'a planted piece was read');
  same(src.read(10, 100), 10, 100, 'a piece that is its hash\'s');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL | Request) => {
    const r = host(dir, false).get(String(u));
    return new Response(r.body ? (r.body as BodyInit) : null, { status: r.status });
  }) as typeof fetch;
  try {
    assert.equal(await src.readAsync!(2 * MiB + 10, 100), undefined, 'a planted piece was read (async)');
    const ok = await src.readAsync!(3 * MiB, 100);
    same(ok, 3 * MiB, 100, 'async, a piece that is its hash\'s');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('web/sha256.ts is SHA-256', () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000, 100_003]) {
    const b = new Uint8Array(n).map((_, i) => (i * 31 + 7) & 255);
    assert.equal(sha256Hex(b), createHash('sha256').update(b).digest('hex'), `${n} bytes`);
  }
  assert.equal(sha256Hex('a\nb'), createHash('sha256').update('a\nb').digest('hex'));
});

test("a chunked image's boot trace is fetched ahead from a boot, never on a restore (the restored guest isn't where it starts)", async () => {
  const { remoteSource } = await import('../web/disk-sources.ts');
  const dir = join(tmp, 'out');
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest;
  writeFileSync(join(dir, 'prefetch.json'), JSON.stringify({ ...m, prefetch: { block: MiB, blocks: [0, 2, 4] } }));
  const h = host(dir, false);
  const g = globalThis as { XMLHttpRequest?: unknown };
  g.XMLHttpRequest = class {
    status = 0;
    response: ArrayBuffer | null = null;
    responseType = '';
    timeout = 0;
    url = '';
    open(_m: string, url: string) {
      this.url = url;
    }
    setRequestHeader() {}
    send() {
      const r = h.get(this.url);
      this.status = r.status;
      this.response = r.body ? r.body.slice().buffer : null;
    }
  };
  const realFetch = globalThis.fetch;
  let pieces = 0;
  globalThis.fetch = (async (u: string | URL | Request) => {
    pieces++;
    const r = h.get(String(u));
    return new Response(r.body ? (r.body as BodyInit) : null, { status: r.status });
  }) as typeof fetch;
  try {
    for (const restored of [true, false]) {
      pieces = 0;
      const src = await remoteSource('http://h/prefetch.json', false, { realtime: true, restored }, m.id);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(pieces > 0, !restored, `${pieces} pieces fetched ahead, ${restored ? 'restored' : 'a boot'}`);
      src.close?.();
    }
  } finally {
    globalThis.fetch = realFetch;
    delete g.XMLHttpRequest;
  }
});

test("a manifest's boot trace is taken only when it's sound (its block a power of two, its entries blocks of the image); else dropped, the image read without it", () => {
  const m = JSON.parse(readFileSync(join(tmp, 'out/manifest.json'), 'utf8')) as Manifest;
  const blocks = Math.ceil(m.size / MiB);
  const kept = (prefetch: unknown) => checkManifest({ ...m, prefetch }).prefetch;
  assert.deepEqual(kept({ block: MiB, blocks: [3, 0, blocks - 1] }), { block: MiB, blocks: [3, 0, blocks - 1] });
  assert.deepEqual(kept({ block: 4096, blocks: [5, 1] }), { block: 4096, blocks: [5, 1] });
  for (const bad of [
    { block: 2 * MiB }, // no blocks
    { block: MiB, blocks: 'x' },
    { block: 3 * MiB, blocks: [0] }, // not a power of two
    { block: 1e15, blocks: [0] }, // huge
    { block: 256, blocks: [0] }, // under a sector
    { block: MiB, blocks: [1.5] },
    { block: MiB, blocks: [-1] },
    { block: MiB, blocks: [blocks] }, // past the image
    { block: MiB, blocks: [0, '1'] },
    { block: MiB, blocks: Array.from({ length: blocks + 1 }, () => 0) }, // longer than the image's blocks
    'x',
  ])
    assert.equal(kept(bad), undefined, JSON.stringify(bad).slice(0, 60));
});
