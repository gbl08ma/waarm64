// The chunked image's fixture (web/chunked.ts, tools/chunk-image.ts) for tests/chunked.test.ts (the smoke set's) and
// tests/chunked-reads.test.ts (heavy in the disks' area): a 4.5 MiB image cut into 1 MiB pieces, and a host serving it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before } from 'node:test';
import type { SyncGet } from '../web/chunked.ts';

export const MiB = 1 << 20;
export const TOOL = new URL('../tools/chunk-image.ts', import.meta.url).pathname;
export const cut = (image: string, out: string, mib = 1) => execFileSync(process.execPath, [TOOL, image, out, String(mib)], { stdio: 'pipe' });

/** A host serving `dir` at http://h/: ranges answered with 206, or (`ranges` false) every GET with the whole file. */
export const host = (dir: string, ranges: boolean) => {
  const gets: { path: string; range?: string }[] = [];
  const get: SyncGet = (url, range) => {
    const path = new URL(url).pathname;
    gets.push({ path, range });
    const file = join(dir, path);
    if (!existsSync(file)) return { status: 404 };
    const b = new Uint8Array(readFileSync(file));
    const m = ranges && range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
    return m ? { status: 206, body: b.slice(+m[1], +m[2] + 1) } : { status: 200, body: b };
  };
  return { get, gets };
};

/**
 * The file's image, made before its tests and removed after them: `tmp` holds it as `disk.img` and cut as `out/`;
 * `image` is its bytes (4.5 MiB: pseudo-random, but its second and fourth MiB zeros, one piece file for both); `same`
 * asserts that a read is the image's bytes at `off`.
 */
export function chunkedImage() {
  const f = {
    tmp: '',
    image: new Uint8Array(0),
    same: (a: Uint8Array | undefined, off: number, len: number, what: string) =>
      assert.ok(a && Buffer.compare(a, f.image.subarray(off, off + len)) === 0, `${what}: ${off}+${len} differs`),
  };
  before(() => {
    f.tmp = mkdtempSync(join(tmpdir(), 'chunked-'));
    const image = new Uint8Array(4.5 * MiB);
    let x = 1;
    for (let i = 0; i < image.length; i++) image[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
    image.fill(0, MiB, 2 * MiB).fill(0, 3 * MiB, 4 * MiB);
    f.image = image;
    writeFileSync(join(f.tmp, 'disk.img'), image);
    cut(join(f.tmp, 'disk.img'), join(f.tmp, 'out'));
  });
  after(() => f.tmp && rmSync(f.tmp, { recursive: true, force: true }));
  return f;
}
