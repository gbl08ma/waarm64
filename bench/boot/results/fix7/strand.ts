// FIX loop 7 (#286), Chromium stranding a worker, minimal: a page's module worker (the parent) starts a nested module
// worker (a graph of MODS imports), terminates it D ms later (random below MAXD) and says so; the page terminates the
// parent at once. A parent whose termination never completes stays among the browser's targets, answers nothing, and
// keeps two DedicatedWorker threads (its own and the nested one's) until the page goes. Run it beside load (arm3.sh:
// four copies and four busy loops); alone, on an idle host, it rarely strands. Knobs: N, MODS, MAXD, FETCH (the
// parent HEADs a 404 first), BIG (it starts two large fetches and cancels their bodies), DETACHED (the page opened over
// raw CDP, which Playwright doesn't attach to: no DevTools session on it or its workers), UNROUTE, NEWPAGE, CHROMIUM,
// and those below.
import http from 'node:http';
import { readdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

/** The renderers' threads named DedicatedWorker (a worker's thread lives until its termination completes). */
async function workerThreads(cdp: { send(m: string): Promise<unknown> }) {
  const { processInfo } = (await cdp.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
  let n = 0;
  for (const p of processInfo.filter((p) => p.type === 'renderer'))
    for (const t of readdirSync(`/proc/${p.id}/task`)) {
      try {
        if (readFileSync(`/proc/${p.id}/task/${t}/comm`, 'utf8').startsWith('DedicatedWorker')) n++;
      } catch {}
    }
  return n;
}

const N = Number(process.env.N ?? 100);
const MODS = Number(process.env.MODS ?? 40);
const MAXD = Number(process.env.MAXD ?? 400);
const FETCH = process.env.FETCH !== '0';
const BIG = process.env.BIG !== '0';
// NEST=0: no nested worker.
const NEST = process.env.NEST !== '0';
// NTERM=0: the parent leaves its nested worker running (the page's terminate of the parent ends both).
const NTERM = process.env.NTERM !== '0';
// LATER: ms between the parent's word and the page's terminate of it.
const LATER = Number(process.env.LATER ?? 0);
// SETTLE=1: before ending it, the parent waits for the nested worker's answer to a ping (its module graph evaluated).
const SETTLE = process.env.SETTLE === '1';
// SELFCLOSE=1: the parent closes itself (self.close()) after its word, instead of the page terminating it.
const SELFCLOSE = process.env.SELFCLOSE === '1';
const UNROUTE = process.env.UNROUTE === '1';
// COI: every response cross-origin isolates (COOP same-origin, COEP require-corp), as the app's server does.
const COI = process.env.COI !== '0';
const coi = COI ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } : {};
const js = { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store', ...coi };
const server = http.createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  if (u.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html', ...coi });
    res.end(`<script>
window.run = (d) => new Promise((done) => {
  const w = new Worker('/parent.js', { type: 'module' });
  w.onmessage = () => setTimeout(() => { ${SELFCLOSE ? '' : 'w.terminate();'} done(); }, ${LATER});
  w.postMessage(d);
});
if (location.search.startsWith('?self=')) (async () => {
  const n = Number(location.search.slice(6));
  for (let i = 0; i < n; i++) await run(Math.floor(Math.random() * ${MAXD}));
  document.title = 'done';
})();
</script>`);
  } else if (u.pathname === '/parent.js') {
    res.writeHead(200, js);
    res.end(`self.onmessage = async (e) => {
  ${NEST ? "const n = new Worker('/nested.js', { type: 'module' });" : ''}
  ${BIG ? "const big = [fetch('/big1'), fetch('/big2')];" : ''}
  ${FETCH ? "await fetch('/missing', { method: 'HEAD' });" : ''}
  ${BIG ? 'for (const b of big) b.then((r) => r.body.cancel()).catch(() => {});' : ''}
  await new Promise((f) => setTimeout(f, e.data));
  ${NEST && SETTLE ? "await new Promise((f) => { n.onmessage = f; n.postMessage('ping'); });" : ''}
  ${NEST && NTERM ? 'n.terminate();' : ''}
  postMessage('done');
  ${SELFCLOSE ? 'self.close();' : ''}
};`);
  } else if (u.pathname === '/nested.js') {
    res.writeHead(200, js);
    res.end(Array.from({ length: MODS }, (_, i) => `import '/m${i}.js';`).join('\n') + '\nself.onmessage = () => postMessage(\'pong\');');
  } else if (u.pathname.startsWith('/big')) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', ...coi });
    let k = 0;
    const t = setInterval(() => {
      res.write(Buffer.alloc(65536));
      if (++k > 100) {
        clearInterval(t);
        res.end();
      }
    }, 2);
    res.on('close', () => clearInterval(t));
  } else if (u.pathname.startsWith('/m')) {
    setTimeout(() => {
      res.writeHead(200, js);
      res.end(`export const x = ${JSON.stringify('y'.repeat(20000))};`);
    }, Math.random() * 20);
  } else {
    res.writeHead(404, coi);
    res.end();
  }
});
await new Promise<void>((f) => server.listen(0, '127.0.0.1', f));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
const cdp = await browser.newBrowserCDPSession();
if (process.env.DETACHED === '1') {
  // DETACHED: the page opened by a raw Target.createTarget in the browser's default context, which Playwright
  // doesn't attach to: no DevTools session on the page or its workers. The page runs N times by itself.
  await cdp.send('Target.createTarget', { url: `${base}/?self=${N}` });
  const t0 = Date.now();
  type T = { targetInfos: { type: string; url: string; title: string; attached: boolean }[] };
  let targets: T['targetInfos'] = [];
  while (Date.now() - t0 < 200_000) {
    targets = ((await cdp.send('Target.getTargets')) as T).targetInfos;
    if (targets.some((t) => t.type === 'page' && t.title === 'done')) break;
    await new Promise((f) => setTimeout(f, 500));
  }
  await new Promise((f) => setTimeout(f, 2000));
  targets = ((await cdp.send('Target.getTargets')) as T).targetInfos;
  const page = targets.find((t) => t.type === 'page' && t.url.startsWith(base));
  const left = targets.filter((t) => t.type === 'worker');
  console.log(`${process.env.LABEL ?? ''} detached page (attached: ${page?.attached}, title ${page?.title}): ${left.length} workers left after ${N} parents terminated, attached: ${left.map((t) => t.attached).join(' ')}; DedicatedWorker threads: ${await workerThreads(cdp)}`);
  await Promise.race([browser.close(), new Promise((f) => setTimeout(f, 10_000))]);
  server.close();
  process.exit(0);
}
// NEWPAGE: a page of its own for each run (opened, its route added, loaded, closed), as the app's test does.
const NEWPAGE = process.env.NEWPAGE === '1';
let page = await browser.newPage();
await page.goto(base + '/');
let stalls = 0;
for (let i = 0; i < N; i++) {
  if (NEWPAGE && i) {
    await Promise.race([page.close(), new Promise((f) => setTimeout(f, 5000))]);
    page = await browser.newPage();
  }
  // The page's only route added before each run; with UNROUTE removed after it (Playwright then sends
  // Network.setCacheDisabled and Fetch.disable to every session of the page, the terminating parent's among them).
  if (UNROUTE) await page.route('**/missing', (r) => r.fulfill({ status: 404 }));
  if (NEWPAGE && i) await page.goto(base + '/');
  const ran = await Promise.race([page.evaluate((d) => (window as any).run(d), Math.floor(Math.random() * MAXD)).then(() => true), new Promise<false>((f) => setTimeout(() => f(false), 10_000))]);
  if (!ran) console.log(`${process.env.LABEL ?? ''} run ${i}: the run did not end in 10 s`);
  if (UNROUTE && !(await Promise.race([page.unroute('**/missing').then(() => true), new Promise<false>((f) => setTimeout(() => f(false), 5000))]))) {
    stalls++;
    console.log(`${process.env.LABEL ?? ''} run ${i}: unroute stalled`);
  }
  if (i % 20 === 0) console.log(`${process.env.LABEL ?? ''} at ${i}`);
}
if (UNROUTE) console.log(`${stalls} unroutes stalled`);
await new Promise((f) => setTimeout(f, 2000));
const { targetInfos } = (await cdp.send('Target.getTargets')) as { targetInfos: { type: string; url: string }[] };
const left = targetInfos.filter((t) => t.type === 'worker');
console.log(`${process.env.LABEL ?? ''} DedicatedWorker threads: ${await workerThreads(cdp)}; ${left.length} workers left after ${N} parents terminated (MODS=${MODS} MAXD=${MAXD} FETCH=${FETCH} BIG=${BIG} COI=${COI} NEST=${NEST} NTERM=${NTERM} LATER=${LATER} SETTLE=${SETTLE} SELFCLOSE=${SELFCLOSE}): ${left.map((t) => t.url.replace(base, '')).join(' ')}`);
await Promise.race([browser.close(), new Promise((f) => setTimeout(f, 10_000))]);
server.close();
process.exit(0);
