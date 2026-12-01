// tools/serve.ts: Vite's dev server over the repository, as the tests and benchmarks use it: cross-origin isolation,
// HTTP range requests on files (the virtio-blk HTTP backend reads disks with them), web/'s TypeScript and Svelte
// compiled, and `/` the page; and a run's shared dev server (tests/dev-server.ts). One test in Chromium.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { chromium } from '../tools/chromium.ts';
import { ROOT, SHARED_SERVER, sharedValue, startServer } from '../tools/serve.ts';

let base: string;
let close: () => void;
before(async () => {
  const server = await startServer();
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => close?.());

test('ranges over HTTP', async () => {
  const path = '/tests/dtb/waarm64.dts';
  const whole = readFileSync(new URL('.' + path, new URL('..', import.meta.url)));
  const r = await fetch(base + path, { headers: { Range: 'bytes=10-19' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), `bytes 10-19/${whole.length}`);
  assert.equal(r.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal(Buffer.compare(Buffer.from(await r.arrayBuffer()), whole.subarray(10, 20)), 0);
  const head = await fetch(base + path, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), String(whole.length));
  assert.equal((await fetch(base + path, { headers: { Range: `bytes=${whole.length}-` } })).status, 416);
  assert.equal(Buffer.compare(Buffer.from(await (await fetch(base + path)).arrayBuffer()), whole), 0);
});

test("a HEAD under target/ is answered from the file's stat, not by reading it", async () => {
  // sirv answers a HEAD as a GET, reading the whole file into a body Node drops (~1.9 s for a 2.2 GB disk image).
  const dir = new URL(`../target/serve-test-${process.pid}/`, import.meta.url);
  mkdirSync(dir, { recursive: true });
  const file = new URL('disk.img', dir);
  try {
    writeFileSync(file, new Uint8Array(100_003));
    const path = `/target/serve-test-${process.pid}/disk.img`;
    const get = await fetch(base + path);
    await get.arrayBuffer();
    const head = await fetch(base + path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    for (const h of ['content-length', 'last-modified', 'cross-origin-embedder-policy', 'cross-origin-opener-policy', 'cache-control'])
      assert.equal(head.headers.get(h), get.headers.get(h), h);
    assert.equal(head.headers.get('content-length'), '100003');
    // A file that can't be read still has its size: only a stat answers that.
    chmodSync(file, 0);
    const blind = await fetch(base + path, { method: 'HEAD', signal: AbortSignal.timeout(10_000) }); // sirv's never answers
    assert.equal([blind.status, blind.headers.get('content-length')].join(' '), '200 100003');
    // Its GET fails at once, in this request: a read error is no exception in the server's process (the run's, when
    // shared: the request would hang and the error land in the runner, unattributed).
    const read = await fetch(base + path, { signal: AbortSignal.timeout(10_000) }).then((r) => r.arrayBuffer().then(() => `${r.status}`), (e: Error) => e.name);
    assert.notEqual(read, 'TimeoutError', 'the GET of an unreadable file hung');
    assert.notEqual(read, '200', 'an unreadable file was served');
    assert.equal((await fetch(`${base}/target/serve-test-${process.pid}/none.img`, { method: 'HEAD' })).status, 404);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the page, its modules compiled, `/` sending the browser to it', async () => {
  const root = await fetch(base + '/?disk=https://h/d.json', { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/web/app/?disk=https://h/d.json');
  const page = await fetch(base + '/web/app/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.match(await page.text(), /<meta name="waarm64-build" content="[0-9a-f]{12} \(/);
  const ts = await fetch(base + '/web/app/protocol.ts');
  assert.match(ts.headers.get('content-type') ?? '', /javascript/);
  assert.doesNotMatch(await ts.text(), /export type ToWorker/);
  const component = await (await fetch(base + '/web/app/ui/Icon.svelte')).text();
  assert.match(component, /from "\/node_modules\/[^"]*svelte\/src\/internal\/client\/index\.js/);
  assert.doesNotMatch(component, /<script/);
});

test("a run's shared dev server: startServer() is it, and its close leaves it serving", async () => {
  const outer = process.env[SHARED_SERVER];
  delete process.env[SHARED_SERVER];
  const own = await startServer();
  const port = (own.address() as { port: number }).port;
  try {
    // Another tree's tools/serve.ts (bench/ab.ts's arms) is not served by this run's server.
    process.env[SHARED_SERVER] = `${port}:${ROOT}elsewhere/`;
    const elsewhere = await startServer();
    await new Promise<void>((done) => elsewhere.close(() => done()));
    assert.notEqual((elsewhere.address() as { port: number } | null)?.port, port, "another tree's startServer() was the run's server");
    process.env[SHARED_SERVER] = sharedValue(port);
    const file = await startServer();
    await new Promise<void>((done) => file.close(() => done())); // closed first: a server of its own would hold the file
    assert.equal((file.address() as { port: number }).port, port);
    assert.equal((await fetch(`http://127.0.0.1:${port}/tests/dtb/waarm64.dts`, { signal: AbortSignal.timeout(10_000) })).status, 200, "a file's close closed the run's server");
    // Another port, a host or the hot-reloading server is a server of its own.
    const other = await startServer(0, '127.0.0.1', undefined, { dev: true });
    try {
      assert.notEqual((other.address() as { port: number }).port, port);
    } finally {
      await new Promise<void>((done) => other.close(() => done()));
    }
  } finally {
    if (outer === undefined) delete process.env[SHARED_SERVER];
    else process.env[SHARED_SERVER] = outer;
    await new Promise<void>((done) => own.close(() => done()));
  }
});

test("an error in one page's module puts no overlay over the server's other pages", async () => {
  // Vite sends a failed transform to every page its server has (the run's shared one: every file's); its client's
  // error overlay would cover them, and their clicks and screenshots fail in files the error has nothing to do with.
  const outer = process.env[SHARED_SERVER];
  delete process.env[SHARED_SERVER]; // a server of its own: the error reaches only this test's page
  const dir = `bench/results/local/serve-test-${process.pid}`;
  mkdirSync(`${ROOT}${dir}`, { recursive: true });
  writeFileSync(`${ROOT}${dir}/page.html`, '<!doctype html><title>page</title><p>page</p>');
  writeFileSync(`${ROOT}${dir}/broken.js`, "import './missing.js';\n");
  let own: Server | undefined;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
  try {
    own = await startServer();
    const at = `http://127.0.0.1:${(own.address() as { port: number }).port}/${dir}`;
    const page = await browser.newPage();
    const connected = page.waitForEvent('console', { predicate: (m) => /\[vite\] connected/.test(m.text()), timeout: 10_000 });
    await page.goto(`${at}/page.html`);
    await connected;
    const told = page.waitForEvent('console', { predicate: (m) => /Internal Server Error/.test(m.text()), timeout: 10_000 }).catch(() => undefined);
    assert.equal((await fetch(`${at}/broken.js`)).status, 500);
    const overlay = page.locator('vite-error-overlay').waitFor({ state: 'attached', timeout: 10_000 }).then(() => true, () => false);
    assert.equal(await Promise.race([overlay, told.then(() => false)]), false, 'the error overlay covers the page');
    assert.equal(await page.locator('vite-error-overlay').count(), 0);
  } finally {
    await browser.close();
    if (own) await new Promise<void>((done) => own!.close(() => done()));
    rmSync(`${ROOT}${dir}`, { recursive: true, force: true });
    if (outer !== undefined) process.env[SHARED_SERVER] = outer;
  }
});
