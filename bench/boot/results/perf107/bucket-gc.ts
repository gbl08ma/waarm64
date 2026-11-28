// PERF loop 107 (#279): a StorageBucket collected while its getDirectory() is in flight leaves the promise unsettled.
// N calls, each followed by a precise major GC (`gc` exposed); KEEP=1 holds every bucket. Chromium headless.
//   node bench/boot/results/perf107/bucket-gc.ts          # Chromium 155: 50 of 50 never settle
//   KEEP=1 node bench/boot/results/perf107/bucket-gc.ts   # 0 of 50
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';

const KEEP = !!process.env.KEEP;
const N = Number(process.env.N ?? 50);
const srv = createServer((_, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>x</title>'));
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium', args: ['--js-flags=--expose-gc'] });
const page = await (await browser.newContext()).newPage();
await page.goto(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/`);
const hung = await page.evaluate(
  async ({ KEEP, N }) => {
    type Bucket = { getDirectory(): Promise<unknown> };
    const sb = (navigator as unknown as { storageBuckets: { open(n: string): Promise<Bucket> } }).storageBuckets;
    const gc = (globalThis as unknown as { gc(o: object): Promise<void> }).gc;
    const kept: Bucket[] = [];
    let hung = 0;
    for (let i = 0; i < N; i++) {
      let b: Bucket | undefined = await sb.open('remote-cache');
      if (KEEP) kept.push(b);
      const p = b.getDirectory();
      b = undefined;
      await gc({ type: 'major', execution: 'async' });
      const got = await Promise.race([p.then(() => 'ok', () => 'error'), new Promise((r) => setTimeout(() => r('hung'), 2000))]);
      if (got === 'hung') hung++;
    }
    return hung;
  },
  { KEEP, N },
);
console.log(`KEEP=${KEEP}: ${hung} of ${N} getDirectory() calls never settled (${browser.version()})`);
await browser.close();
srv.close();
