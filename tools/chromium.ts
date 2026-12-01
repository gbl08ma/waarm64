// Playwright's `chromium` for the tests, tools and benchmarks, with one change: each launch gets a temporary directory
// of its own (Chromium's TMPDIR), removed when that browser closes or its process ends, or when this process exits.
// Chromium leaves an empty `org.chromium.Chromium.chromium_chrome_url_fetcher_.*` directory in its TMPDIR whenever it
// closes while its on-demand component download (the optimization guide's model manifest, fetched by every fresh
// profile despite `--disable-component-update`) is running, which a short test's browser often does: thousands of
// them piled up in the dev VM's /tmp (a RAM tmpfs). Chromium's side: https://github.com/gbl08ma/waarm64/issues/347.
// docs/testing.md "Chromium's temporary files".
//   import { chromium } from '../tools/chromium.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium as playwright, type Browser, type BrowserContext, type LaunchOptions } from 'playwright-core';

type PersistentOptions = NonNullable<Parameters<typeof playwright.launchPersistentContext>[1]>;

const live = new Set<string>();

/** A directory removed; a busy one (a dying browser's last writes) retried a few times. */
const remove = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });

/** At this process's exit, the open launches' directories removed. It must run after Playwright's own exit hook, which
 * kills the browsers still open (it's added at a launch while none is open), and never throw: a throw would stop the
 * listeners after it. */
function removeAll() {
  for (const d of live) {
    try {
      remove(d);
    } catch {
      // Left behind (as a killed process leaves them): the browsers' kill matters more.
    }
  }
}

/** `removeAll` made the last `exit` listener, after the one Playwright adds at a launch. */
function lastExitHook() {
  process.off('exit', removeAll);
  process.on('exit', removeAll);
}

/** A new directory for one launch's TMPDIR. Short: Chromium's singleton socket goes under it (108 bytes at most). */
function ownTmp() {
  const dir = mkdtempSync(join(tmpdir(), 'waarm64-chr-'));
  live.add(dir);
  lastExitHook();
  return dir;
}

/** The TMPDIRs of this process's launches still open (for tests/chromium.test.ts). */
export const liveTmpDirs = () => [...live];

function drop(dir: string) {
  if (live.delete(dir)) remove(dir);
}

/** `options` with TMPDIR set to `dir` in the environment Chromium gets (the given one, or this process's). */
function withTmp<T extends { env?: LaunchOptions['env'] }>(options: T | undefined, dir: string): T {
  return { ...options, env: { ...(options?.env ?? process.env), TMPDIR: dir } } as unknown as T;
}

export const chromium = {
  /** Playwright's `chromium.launch`, with a TMPDIR of its own removed once the browser disconnects. */
  async launch(options?: LaunchOptions): Promise<Browser> {
    const dir = ownTmp();
    try {
      const browser = await playwright.launch(withTmp(options, dir));
      lastExitHook();
      browser.on('disconnected', () => drop(dir));
      return browser;
    } catch (e) {
      drop(dir);
      throw e;
    }
  },
  /** Playwright's `chromium.launchPersistentContext`, with a TMPDIR of its own removed once the context closes. */
  async launchPersistentContext(userDataDir: string, options?: PersistentOptions): Promise<BrowserContext> {
    const dir = ownTmp();
    try {
      const context = await playwright.launchPersistentContext(userDataDir, withTmp(options, dir));
      lastExitHook();
      context.on('close', () => drop(dir));
      return context;
    } catch (e) {
      drop(dir);
      throw e;
    }
  },
  /** Playwright's own: a browser started elsewhere has its own TMPDIR. */
  connectOverCDP: playwright.connectOverCDP.bind(playwright),
};
