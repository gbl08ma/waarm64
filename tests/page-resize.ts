// The Resize… dialog's harness (web/app/ResizeDisk.svelte) for tests/page-resize.test.ts (the smoke set's: the
// browser's Disks pane) and tests/page-resize-machine.test.ts (heavy in the disks' area: a machine's Disks tab, its
// machine started): the dev server and Chromium for the file, and the dialog's and the records' readers.
import { after, before } from 'node:test';
import { type Browser, type Page } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';

export const MiB = 2 ** 20;
export const GiB = 2 ** 30;

/** The dev server and a Chromium, started before the file's tests and closed after them. */
export function resizeBrowser() {
  const f = { browser: undefined as unknown as Browser, base: '' };
  let close: (() => void) | undefined;
  before(async () => {
    const server = await startServer();
    close = () => server.close();
    f.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    f.browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
  });
  after(async () => {
    await f.browser?.close();
    close?.();
  });
  return f;
}

export const modal = (page: Page) => page.locator('.machines');
export const dialog = (page: Page) => page.locator('#resize-disk');

/** The records' sizes and grow marks, by id (disks and overlays). */
export const records = (page: Page) => page.evaluate(async () => {
  const { Store } = await import('/web/app/store.ts' as string);
  const store = await Store.open();
  const out: Record<string, { size?: number; grow?: { from: number; to: number } | null }> = {};
  for (const r of [...await store.all('disks'), ...await store.all('overlays')]) out[r.id] = { size: r.size, grow: r.grow ?? null };
  store.close();
  return out;
});

/** Types a size into the open dialog (and its unit), and waits for what it says of it: a refusal, or the confirmation. */
export async function typeSize(page: Page, amount: string, unit: 'MiB' | 'GiB', expect: 'refusal' | 'new') {
  await dialog(page).locator('[data-field=resize-unit]').selectOption(unit);
  await dialog(page).locator('[data-field=resize-size]').fill(amount);
  await dialog(page).locator(expect === 'refusal' ? '[data-refusal]' : '[data-new]').waitFor();
  return (await dialog(page).locator(expect === 'refusal' ? '[data-refusal]' : '[data-new]').textContent())!;
}
