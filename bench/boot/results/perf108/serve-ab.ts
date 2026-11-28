// PERF loop 108 (#169): what a page test file pays for its server, the dev server (mode test, as the tests start it:
// one per test file, cold) against Vite's preview server over a build (`writeDist`, as tests/dist.test.ts makes it).
// Each sample is a fresh process, as a test file is: start the server, launch Chromium, load the page to `idle`
// twice (cold, then warm, new contexts), start Buildroot to `running` twice; the process's CPU and RSS, Chromium's
// CPU and PSS (its processes, read from /proc before it closes).
//   node bench/boot/results/perf108/serve-ab.ts [rounds]      -> bench/results/local/perf108-serve-ab.json
//   node bench/boot/results/perf108/serve-ab.ts --one dev|<dir>  (one sample, JSON on stdout: what the rounds run)
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { ROOT, startServer } from '../../../../tools/serve.ts';

const TICK = 100; // USER_HZ

/** Every descendant of `pid` (from /proc's ppids). */
function tree(pid: number): number[] {
  const kids = new Map<number, number[]>();
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
      (kids.get(ppid) ?? kids.set(ppid, []).get(ppid)!).push(Number(d));
    } catch { /* gone */ }
  }
  const out: number[] = [];
  const walk = (p: number) => { for (const k of kids.get(p) ?? []) { out.push(k); walk(k); } };
  walk(pid);
  return out;
}

/** CPU ms (utime+stime, their reaped children's too) and PSS MiB of processes. */
function usage(pids: number[]) {
  let cpu = 0;
  let pss = 0;
  for (const p of pids) {
    try {
      const f = readFileSync(`/proc/${p}/stat`, 'utf8').slice(0).split(') ')[1].split(' ');
      cpu += (Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14])) * (1000 / TICK);
      const m = /Pss:\s+(\d+)/.exec(readFileSync(`/proc/${p}/smaps_rollup`, 'utf8'));
      if (m) pss += Number(m[1]) / 1024;
    } catch { /* gone */ }
  }
  return { cpu, pss };
}

async function one(which: string) {
  const t0 = performance.now();
  // `http://…`: a dev server another process runs and has warmed (the run's one shared server, loop 108's bound).
  const shared = which.startsWith('http');
  const server = shared ? undefined : which === 'dev' ? await startServer() : await startServer(0, '127.0.0.1', which);
  const serverMs = performance.now() - t0;
  const base = shared ? which : `http://127.0.0.1:${(server!.address() as { port: number }).port}${which === 'dev' ? '/web/app/' : '/'}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
  const state = (page: Page, s: string, ms: number) => page.waitForFunction((s) => document.body.dataset.state === s, s, { timeout: ms, polling: 20 });
  const loads: { ms: number; requests: number }[] = [];
  for (let i = 0; i < 2; i++) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    let requests = 0;
    page.on('request', () => requests++);
    const t = performance.now();
    await page.goto(`${base}?clocksync=0`);
    await state(page, 'idle', 30_000);
    loads.push({ ms: performance.now() - t, requests });
    await ctx.close();
  }
  const starts: number[] = [];
  for (let i = 0; i < 2; i++) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const t = performance.now();
    await page.goto(`${base}?clocksync=0&machine=buildroot&ncpus=1&view=terminal`);
    await state(page, 'running', 60_000);
    starts.push(performance.now() - t);
    await ctx.close();
  }
  const pids = tree(process.pid);
  const chrome = usage(pids);
  const self = process.resourceUsage();
  const node = { cpu: (self.userCPUTime + self.systemCPUTime) / 1000, maxRssMiB: Number(/VmHWM:\s+(\d+)/.exec(readFileSync('/proc/self/status', 'utf8'))![1]) / 1024, rssMiB: process.memoryUsage().rss / 2 ** 20 };
  await browser.close();
  server?.close();
  return { serverMs, loads, starts, node, chrome };
}

if (process.argv[2] === '--one') {
  console.log(JSON.stringify(await one(process.argv[3])));
  process.exit(0);
}

const rounds = Number(process.argv[2] ?? 6);
const out = mkdtempSync(join(tmpdir(), 'waarm64-perf108-'));
const { writeDist } = await import('../../../../tools/dist.ts');
const builds: number[] = [];
for (let i = 0; i < 3; i++) {
  rmSync(out, { recursive: true, force: true });
  const t = performance.now();
  await writeDist(out, { vulkan: false, hostAgent: true, intro: false });
  builds.push(performance.now() - t);
}
mkdirSync(join(out, 'target/images'), { recursive: true });
for (const d of ['linux', 'buildroot']) symlinkSync(join(ROOT, 'target/images', d), join(out, 'target/images', d));
console.log(`build (in-process writeDist, 3 runs): ${builds.map((b) => b.toFixed(0)).join(', ')} ms`);
// The shared arm: one dev server in this process, warmed by one load and one start, its CPU counted per sample.
const warm = await startServer();
const sharedUrl = `http://127.0.0.1:${(warm.address() as { port: number }).port}/web/app/`;
await new Promise((res, rej) => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', import.meta.filename, '--one', sharedUrl], { timeout: 120_000 }, (e) => (e ? rej(e) : res(0))));
const results: Record<string, unknown[]> = { dev: [], build: [], shared: [] };
const arms = ['dev', 'build', 'shared'];
for (let r = 0; r < rounds; r++) {
  for (const arm of r % 2 ? [...arms].reverse() : arms) {
    const before = process.cpuUsage();
    // execFileSync blocks this thread, so the shared server answers from a child of its own: run it async.
    const json = await new Promise<string>((res, rej) => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', import.meta.filename, '--one', arm === 'dev' ? 'dev' : arm === 'shared' ? sharedUrl : out], { encoding: 'utf8', timeout: 120_000 }, (e, o) => (e ? rej(e) : res(o))));
    const used = process.cpuUsage(before);
    const s = JSON.parse(json.trim().split('\n').at(-1)!);
    if (arm === 'shared') s.serverCpu = (used.user + used.system) / 1000;
    results[arm].push(s);
    console.log(`round ${r} ${arm}: server ${s.serverMs.toFixed(0)} ms${s.serverCpu ? ` (its CPU ${s.serverCpu.toFixed(0)} ms)` : ''}, idle ${s.loads.map((l: { ms: number; requests: number }) => `${l.ms.toFixed(0)} (${l.requests} req)`).join(' / ')}, running ${s.starts.map((x: number) => x.toFixed(0)).join(' / ')}; node ${s.node.cpu.toFixed(0)} ms CPU, ${s.node.maxRssMiB.toFixed(0)} MiB max RSS; chrome ${s.chrome.cpu.toFixed(0)} ms CPU, ${s.chrome.pss.toFixed(0)} MiB PSS`);
  }
}
warm.close();
rmSync(out, { recursive: true, force: true });
mkdirSync(join(ROOT, 'bench/results/local'), { recursive: true });
writeFileSync(join(ROOT, 'bench/results/local/perf108-serve-ab.json'), JSON.stringify({ date: new Date().toISOString(), chromium: execFileSync(process.env.CHROMIUM ?? '/usr/bin/chromium', ['--version'], { encoding: 'utf8' }).trim(), rounds, builds, results }, null, 1));
