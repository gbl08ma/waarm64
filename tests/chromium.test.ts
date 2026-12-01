// tools/chromium.ts: each Chromium the tests launch gets a TMPDIR of its own, which Chromium uses and which is gone once
// the browser (or persistent context) closes, so nothing Chromium leaves in it outlives the launch (issue 333: empty
// url_fetcher directories piling up in /tmp). Two short Chromium launches.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
