// #286: the page test's image-404 section repeated (newPage, route, goto, failed, unroute bounded at 20 s, close).
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { startServer } from '../../../../tools/serve.ts';
import { probeStall } from '../../../../tests/pw-stall-probe.ts';
const N = Number(process.env.N ?? 50);
const server = await startServer();
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium', args: process.env.NOSANDBOX ? ['--no-sandbox'] : [] });
let ctx = await browser.newContext();
let stalls = 0;
const end = Date.now() + Number(process.env.SECS ?? 400) * 1000;
let i = 0;
for (; i < N && Date.now() < end; i++) {
  if (i % 8 === 7) { await Promise.race([ctx.close().catch(() => {}), new Promise((f) => setTimeout(f, 20_000))]); ctx = await browser.newContext(); }
  if (i % 10 === 0) console.log(`at ${i}`);
  const page = await ctx.newPage();
  await page.route('**/buildroot/rootfs.ext4', (r) => r.fulfill({ status: 404 }));
  await page.goto(`${base}/web/app/?autostart=1&machine=buildroot&ncpus=1`);
  await page.waitForFunction(() => document.body.dataset.state === 'failed', null, { timeout: 30_000, polling: 50 });
  const ok = await Promise.race([page.unroute('**/buildroot/rootfs.ext4').then(() => true), new Promise<false>((f) => setTimeout(() => f(false), 20_000))]);
  if (!ok) { stalls++; console.log(`run ${i}: unroute stalled`); if (stalls === 1) console.log(await probeStall(browser));
    if (process.env.NOSANDBOX) {
      const cdp = await browser.newBrowserCDPSession();
      const info = (await cdp.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
      for (const p of info.processInfo.filter((p) => p.type === 'renderer')) {
        try { console.log(`gdb ${p.id}:\n` + execFileSync('gdb', ['-p', String(p.id), '-batch', '-ex', 'info threads', '-ex', 'thread apply all bt 40'], { encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 26 })); } catch (e) { console.log(`gdb ${p.id} failed: ${(e as Error).message.slice(0, 300)}`); }
      }
    }
    await Promise.race([ctx.close().catch(() => {}), new Promise((f) => setTimeout(f, 20_000))]); ctx = await browser.newContext(); continue; }
  await Promise.race([page.close(), new Promise((f) => setTimeout(f, 20_000))]);
}
console.log(`${stalls} stalls in ${i}`);
await browser.close().catch(() => {});
server.close();
process.exit(0);
