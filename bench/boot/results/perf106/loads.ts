// PERF loop 106 (#214): results/stranded/loads.ts again, launched through Playwright (headless, the dev VM's
// Chromium) rather than by hand, for Debian and the desktop guest. The guest boots on the page's transient machine
// (the snapshot probe's URLs, bench/snapz/probe.ts), then LOADS loads of its warm snapshot
// (target/snapbench/debian-go.waarm64snap or pages.waarm64snap); after each, SETTLE_S seconds on, the page's renderer's
// RSS and anonymous memory (MiB), its `DedicatedWorker` threads and the browser's worker targets by script.
//   GUEST=debian|desktop [LOADS=8] [SETTLE_S=10] [PORT=8233] node bench/boot/results/perf106/loads.ts [out.json]
// Run from the checkout whose web/ is measured (the dev server serves its own tree).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { startServer } from '../../../../tools/serve.ts';
import { chromiumEnv } from '../../../../tools/nosme.ts';
import { credentialsQuery } from '../../../../tests/debian-unattended.ts';

const ROOT = resolve(new URL('../../../..', import.meta.url).pathname);
const GUEST = process.env.GUEST ?? 'debian';
const LOADS = Number(process.env.LOADS ?? 8);
const SETTLE_S = Number(process.env.SETTLE_S ?? 10);
const G = {
  debian: {
    snap: 'target/snapbench/debian-go.waarm64snap',
    url: `machine=debian&ncpus=4&view=terminal&clocksync=0&${credentialsQuery()}&disk2=%2Ftarget%2Fimages%2Fstress%2Fgoroot.ext4`,
  },
  desktop: {
    snap: 'target/snapbench/pages.waarm64snap',
    url: 'ncpus=4&ram=2560&gpu=virgl&view=both&clocksync=0&disk=/target/archarm/desktop.qcow2&disk2=%2Ftarget%2Fffpages%2Fpages.ext4',
  },
}[GUEST]!;
const TAG = `--waarm64-loads=${process.pid}`;
const server = await startServer(Number(process.env.PORT ?? 8233));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const exe = process.env.CHROMIUM ?? '/usr/bin/chromium';
const browser = await chromium.launch({ executablePath: exe, headless: true, env: chromiumEnv(), args: [TAG] });
const page = await (await browser.newContext({ viewport: { width: 1400, height: 1300 } })).newPage();
const cdp = await browser.newBrowserCDPSession();
await page.addInitScript(() => {
  (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = undefined;
  const tick = () => {
    const d = document.getElementById('ask') as HTMLDialogElement | null;
    if (!d?.open || d.dataset.answered === d.dataset.serial) return;
    d.dataset.answered = d.dataset.serial;
    (d.querySelector('[data-answer=ok]') as HTMLElement | null)?.click();
  };
  new MutationObserver(tick).observe(document, { subtree: true, childList: true, attributes: true });
});
page.on('pageerror', (e) => console.log('[page error]', String(e).slice(0, 300)));
const until = (s: string[], ms = 600_000) => page.waitForFunction((x) => x.includes(document.body.dataset.state!), s, { timeout: ms, polling: 200 });

/** The browser's processes: those whose command line has TAG, and their descendants. */
function ours(): number[] {
  const parent = new Map<number, number>();
  const tagged: number[] = [];
  for (const p of readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number)) {
    try {
      const st = readFileSync(`/proc/${p}/stat`, 'utf8');
      parent.set(p, Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]));
      if (readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(TAG)) tagged.push(p);
    } catch { /* gone */ }
  }
  const pids = [...tagged];
  for (let i = 0; i < pids.length; i++) for (const [p, pp] of parent) if (pp === pids[i] && !pids.includes(p)) pids.push(p);
  return pids;
}
/** The largest renderer (the page's): RSS and anonymous MiB, and its DedicatedWorker threads. */
function renderer() {
  let best = { rss: 0, anon: 0, threads: 0 };
  for (const p of ours()) {
    try {
      if (!readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('--type=renderer')) continue;
      const r = readFileSync(`/proc/${p}/smaps_rollup`, 'utf8');
      const g = (k: string) => Math.round(Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(r)?.[1] ?? 0) / 1024);
      if (g('Rss') <= best.rss) continue;
      const threads = readdirSync(`/proc/${p}/task`).filter((t) => { try { return readFileSync(`/proc/${p}/task/${t}/comm`, 'utf8').startsWith('DedicatedWorker'); } catch { return false; } }).length;
      best = { rss: g('Rss'), anon: g('Anonymous'), threads };
    } catch { /* gone */ }
  }
  return best;
}
async function workers() {
  const t = (await cdp.send('Target.getTargets')).targetInfos;
  const c: Record<string, number> = {};
  for (const x of t.filter((x) => x.type === 'worker')) { const k = x.url.split('/').pop()!.split('?')[0]; c[k] = (c[k] ?? 0) + 1; }
  return c;
}
const settle = () => new Promise((r) => setTimeout(r, SETTLE_S * 1000));

await page.goto(`${base}/web/app/?${G.url}`);
await until(['booting', 'running'], 300_000);
await until(['running'], 300_000);
await settle();
const before = { ...renderer(), workers: await workers() };
console.log('before', JSON.stringify(before));
const loads = [];
for (let k = 0; k < LOADS; k++) {
  const t0 = performance.now();
  await page.setInputFiles('#load-snapshot-input', resolve(ROOT, G.snap));
  await page.waitForFunction(() => document.body.dataset.state === 'loading', null, { timeout: 60_000, polling: 20 });
  await until(['running', 'failed', 'crashed', 'off']);
  const state = await page.evaluate(() => document.body.dataset.state);
  if (state !== 'running') throw new Error(`load ${k}: ${state}`);
  const ms = Math.round(performance.now() - t0);
  await settle();
  const r = { load: k, ms, ...renderer(), workers: await workers() };
  console.log(JSON.stringify(r));
  loads.push(r);
}
const chromiumVersion = execFileSync(exe, ['--version'], { encoding: 'utf8' }).trim();
const out = { guest: GUEST, tree: execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(), chromium: chromiumVersion, settleS: SETTLE_S, before, loads };
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(out, null, 1) + '\n');
await browser.close();
server.close();
process.exit(0);
