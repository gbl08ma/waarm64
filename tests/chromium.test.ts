// tools/chromium.ts: each Chromium the tests launch gets a TMPDIR of its own, which Chromium uses and which is gone once
// the browser (or persistent context) closes, so nothing Chromium leaves in it outlives the launch (issue 333: empty
// url_fetcher directories piling up in /tmp). Two short Chromium launches.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { chromium, liveTmpDirs } from '../tools/chromium.ts';

const executablePath = process.env.CHROMIUM ?? '/usr/bin/chromium';
const profiles = mkdtempSync(join(tmpdir(), 'waarm64-chromium-test-'));
after(() => rmSync(profiles, { recursive: true, force: true }));

/** The one TMPDIR open, after checking that Chromium put its own files there. */
function usedTmp() {
  const dirs = liveTmpDirs();
  assert.equal(dirs.length, 1);
  const names = readdirSync(dirs[0]);
  assert.ok(names.some((n) => n.startsWith('org.chromium.Chromium.')), `Chromium's files in its TMPDIR: ${names.join(', ')}`);
  return dirs[0];
}

test('a launch has its own TMPDIR, removed when the browser closes', async () => {
  const browser = await chromium.launch({ executablePath });
  let dir: string;
  try {
    dir = usedTmp();
    await (await browser.newPage()).goto('about:blank');
  } finally {
    await browser.close();
  }
  assert.equal(existsSync(dir), false);
  assert.deepEqual(liveTmpDirs(), []);
});

test('a persistent context has its own TMPDIR, removed when it closes', async () => {
  const context = await chromium.launchPersistentContext(join(profiles, 'profile'), { executablePath });
  let dir: string;
  try {
    dir = usedTmp();
  } finally {
    await context.close();
  }
  assert.equal(existsSync(dir), false);
  assert.deepEqual(liveTmpDirs(), []);
});

test('a launch that fails leaves no TMPDIR', async () => {
  await assert.rejects(chromium.launch({ executablePath: join(profiles, 'no-chromium') }));
  assert.deepEqual(liveTmpDirs(), []);
});

/** The pids of the processes whose environment has `TMPDIR=dir` (a launch's Chromium's helpers: the browser's own
 * environment reads garbled, its title written over it). */
function inTmp(dir: string) {
  const want = `TMPDIR=${dir}`;
  return readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
    try {
      return readFileSync(`/proc/${p}/environ`, 'latin1').split('\0').includes(want);
    } catch {
      return false;
    }
  });
}

/** Whether process `pid` runs (a zombie doesn't). */
function runs(pid: number) {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'latin1').split(') ')[1][0] !== 'Z';
  } catch {
    return false;
  }
}

test("a process that exits with a browser open kills it, even when its TMPDIR can't be removed", async () => {
  // The child holds a directory in the browser's TMPDIR that it can't remove (read-only, with a file in it), so the
  // exit hook's removal throws; Playwright's own exit hook must still kill the browser. The browser (the child's own
  // child) is stopped (SIGSTOP) before the exit, so that only that kill ends it: Chromium would end by itself once
  // its pipe closes. Its other processes end once it has.
  const script = `
    import { mkdirSync, writeFileSync, chmodSync, readdirSync, readFileSync } from 'node:fs';
    const { chromium, liveTmpDirs } = await import(${JSON.stringify(new URL('../tools/chromium.ts', import.meta.url).href)});
    await chromium.launch({ executablePath: ${JSON.stringify(executablePath)} });
    const [dir] = liveTmpDirs();
    mkdirSync(dir + '/held');
    writeFileSync(dir + '/held/file', '');
    chmodSync(dir + '/held', 0o500);
    const browser = readdirSync('/proc').filter((p) => /^\\d+$/.test(p)).map(Number).filter((p) => {
      try {
        return Number(readFileSync('/proc/' + p + '/stat', 'latin1').split(') ')[1].split(' ')[1]) === process.pid;
      } catch {
        return false;
      }
    });
    for (const p of browser) process.kill(p, 'SIGSTOP');
    console.log(JSON.stringify({ dir, browser }));
    process.exit(0);`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60_000 });
  const out = JSON.parse(run.stdout.trim().split('\n').at(-1) || '{}') as { dir?: string; browser?: number[] };
  assert.ok(out.dir?.includes('waarm64-chr-') && out.browser?.length === 1, `the child's TMPDIR and browser: ${run.stdout} ${run.stderr}`);
  const { dir, browser } = out as { dir: string; browser: number[] };
  const left = () => [...browser.filter(runs), ...inTmp(dir).map(Number)];
  try {
    assert.equal(run.status, 0, `the child's exit (${run.signal ?? ''}): ${run.stderr.slice(-2000)}`);
    const end = Date.now() + 5000;
    while (left().length && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(left(), [], 'the browser left running (stopped), or its processes');
  } finally {
    for (const p of left()) process.kill(p, 'SIGKILL');
    if (existsSync(`${dir}/held`)) chmodSync(`${dir}/held`, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
