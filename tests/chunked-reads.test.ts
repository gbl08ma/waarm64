// Chunked images (web/chunked.ts) the costly way, beside tests/chunked.test.ts (the smoke set's): random reads without
// a cache (each piece fetched and hashed again, from a host with byte ranges and from one without), and in Chromium,
// Buildroot booting with its root on a chunked image in the whole file's exact steps and the URL check taking a
// manifest. Heavy in the disks' area (tests/areas.ts).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type Browser } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { chunkedSource, type Manifest } from '../web/chunked.ts';
import { chunkedImage, cut, host, MiB } from './chunked.ts';
import { STEPS } from './steps.ts';

const fx = chunkedImage();
const same = fx.same;
let tmp: string;
let image: Uint8Array;
before(() => ({ tmp, image } = fx));

for (const ranges of [true, false]) {
  test(`a chunked image reads as its file, from a host ${ranges ? 'with' : 'without'} byte ranges`, () => {
    const h = host(join(tmp, 'out'), ranges);
    const src = chunkedSource('http://h/manifest.json', h.get);
    assert.equal(src.size, image.length);
    let seed = 3;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
    for (let i = 0; i < 300; i++) {
      const off = rnd(image.length);
      const len = Math.min(image.length - off, rnd(1.5 * MiB) + 1); // across pieces too
      same(src.read(off, len), off, len, 'direct');
    }
    same(src.read(0, image.length), 0, image.length, 'the whole file');
    assert.equal(src.read(image.length - 10, 20), undefined);
    assert.ok(h.gets.every((g) => !g.range), 'pieces are fetched whole (a range of one couldn\'t be checked)');
  });
}

// Chromium: a deterministic boot with its root on the chunked Buildroot rootfs, and the URL check of a manifest.
const ROOTFS = new URL('../target/images/buildroot/rootfs.ext4', import.meta.url).pathname;
const CHUNKED = new URL('../target/images/chunked-buildroot/', import.meta.url).pathname;
let browser: Browser | undefined;
let base = '';
let close = () => {};
after(async () => { await browser?.close(); close(); });
const chromiumReady = async () => {
  if (browser) return;
  rmSync(CHUNKED, { recursive: true, force: true });
  cut(ROOTFS, CHUNKED);
  const server = await startServer();
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
};

test('Linux boots with its root on a chunked image, in the whole file\'s steps (JIT, deterministic)', { skip: !existsSync(ROOTFS) && 'SKIPPED: run images/build.sh' }, async () => {
  await chromiumReady();
  const page = await browser!.newPage();
  await page.goto(`${base}/tests/browser/boot.html?jit=1&disk=chunked-buildroot/manifest.json`);
  const h = await page.waitForFunction(() => (window as never)['result'], null, { timeout: 10 * 60_000, polling: 1000 });
  const r = (await h.jsonValue()) as { error?: string; kind: number; x0: string; steps: number; console: string };
  await page.close();
  assert.equal(r.error, undefined);
  assert.deepEqual([r.kind, r.x0, r.steps], [1, '0x84000008', STEPS.buildroot], r.console);
  assert.match(r.console.replaceAll('\r\n', '\n'), /vda magic: 53ef\nwaarm64: test ok\n/);
});

test('the URL check takes a chunked image\'s manifest, with its id as the identity', { skip: !existsSync(ROOTFS) && 'SKIPPED: run images/build.sh' }, async () => {
  await chromiumReady();
  const page = await browser!.newPage();
  await page.goto(`${base}/tests/browser/core.html`);
  const r = await page.evaluate(async (url) => {
    const { checkUrl } = await import('/web/app/urlcheck.ts' as string);
    const c = await checkUrl(url);
    return { ok: c.ok, problems: c.problems, bytes: c.bytes, chunked: c.chunked, etag: c.etag, head: c.head?.length };
  }, `${base}/target/images/chunked-buildroot/manifest.json`);
  const m = JSON.parse(readFileSync(join(CHUNKED, 'manifest.json'), 'utf8')) as Manifest;
  assert.deepEqual(r, { ok: true, problems: [], bytes: m.size, chunked: m.id, etag: undefined, head: 512 });
  await page.close();
});
