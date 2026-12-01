// Machine definitions in and out (docs/machines.md §6; web/app/definitions.ts), in Chromium, without a guest: a
// machine with a URL disk, a file disk, a blank disk and a ramdisk exported from one fresh profile and imported through
// the modal into another comes back with the same shape; its file disk is picked again at its first start (the plain
// file input: the browser's picker stubbed out), taken without a question when its hash is the definition's though its
// date differs, and refused when its size or its hash isn't the disk's.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { t } from '../web/i18n.ts';
import { answerAsks } from './page-ask.ts';
import { words } from './words.ts';
import { openHome } from './page-home.ts';

let base: string;
let close: () => void;
let dir: string;
before(async () => {
  const server = await startServer();
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  dir = mkdtempSync(join(tmpdir(), 'waarm64-def-'));
});
after(async () => { close?.(); if (dir) rmSync(dir, { recursive: true }); });

/**
 * A fresh profile on disk: Chromium 153 crashes (SIGTRAP) reading a file handle back from IndexedDB in an
 * off-the-record context (https://github.com/gbl08ma/waarm64/issues/172), and the store keeps file disks' handles.
 */
const profile = () => chromium.launchPersistentContext(mkdtempSync(join(dir, 'profile-')), { executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });

const FIXTURE = new URL('qcow2/data.raw', import.meta.url).pathname;

test('a definition exported from one profile and imported into another: the same shape, file disks picked again (by hash when the date differs)', async () => {
  // Profile A: the machine, its file disk a file in OPFS (a handle the page keeps, as a picked file's).
  const a = await profile();
  const pa = await a.newPage();
  await pa.goto(`${base}/tests/browser/core.html`);
  const out = await pa.evaluate(async () => {
    const { Store } = await import('/web/app/store.ts' as string);
    const { createDisk, createMachine, attach, editAttachment } = await import('/web/app/machines.ts' as string);
    const { exportDefinition, hashFile } = await import('/web/app/definitions.ts' as string);
    const { currentShape } = await import('/web/app/snapshots.ts' as string);
    const store = await Store.open();
    const bytes = await (await fetch('/tests/qcow2/data.raw')).arrayBuffer();
    const h = await (await navigator.storage.getDirectory()).getFileHandle('data.raw', { create: true });
    const w = await h.createWritable();
    await w.write(bytes);
    await w.close();
    const file = await h.getFile();
    const m = await createMachine(store, { name: 'Portable', ncpus: 2, ramMiB: 1024, display: '2d' });
    await attach(store, m, await createDisk(store, { kind: 'url', url: '/tests/qcow2/deflate.qcow2', size: 1 << 20, bytes: 106496 }));
    const fd = await createDisk(store, { kind: 'file', file, handle: h, size: file.size });
    await store.put('disks', { ...fd, sha256: await hashFile(file) });
    await attach(store, m, fd);
    await attach(store, m, await createDisk(store, { kind: 'blank', size: 16 << 20 }));
    const swap = await attach(store, m, await createDisk(store, { kind: 'ramdisk', size: 8 << 20 }));
    await editAttachment(store, await store.get('machines', m.id), swap.id, { swap: true });
    const disks = new Map((await store.all('disks')).map((d: { id: string }) => [d.id, d]));
    const shape = await currentShape(await store.get('machines', m.id), (id: string) => disks.get(id), { display: '2d' });
    const def = await exportDefinition(store, m.id);
    store.close();
    return { def: JSON.stringify(def), hash: shape.hash };
  });
  await a.close();
  const defFile = join(dir, 'Portable.waarm64-machine.json');
  writeFileSync(defFile, out.def);
  const def = JSON.parse(out.def);
  assert.deepEqual(def.disks.map((d: { kind: string }) => d.kind), ['url', 'file', 'blank', 'ramdisk']);
  assert.deepEqual(def.disks.map((d: { swap?: boolean }) => !!d.swap), [false, false, false, true], 'the ramdisk as swap');
  assert.equal(readFileSync(defFile, 'utf8').includes('handle'), false, 'no handle in the file');

  // Profile B: imported through the Home page; the same shape.
  const b = await profile();
  const pb = await b.newPage();
  const dialogs: string[] = [];
  const errors: string[] = [];
  await answerAsks(pb, (q) => { dialogs.push(q.text); });
  pb.on('pageerror', (e) => errors.push(String(e)));
  // The plain file input (headless Chromium's file picker would cancel by itself; the one that keeps a handle is
  // tests/page-file-disk.test.ts's).
  await pb.addInitScript(() => { (window as unknown as { showOpenFilePicker: unknown }).showOpenFilePicker = undefined; });
  await pb.goto(`${base}/web/app/?autostart=1`);
  await openHome(pb);
  await pb.setInputFiles('.machines [data-field=import-definition]', defFile);
  await pb.locator('.machines .pick', { hasText: 'Portable' }).waitFor();
  const imported = await pb.evaluate(async () => {
    const { Store } = await import('/web/app/store.ts' as string);
    const { currentShape } = await import('/web/app/snapshots.ts' as string);
    const store = await Store.open();
    const m = (await store.all('machines'))[0];
    const disks = new Map((await store.all('disks')).map((d: { id: string }) => [d.id, d]));
    const shape = await currentShape(m, (id: string) => disks.get(id), { display: '2d' });
    store.close();
    return { id: m.id, hash: shape.hash, kinds: m.attachments.map((x: { disk: string }) => (disks.get(x.disk) as { kind: string }).kind), swap: m.attachments.map((x: { swap?: boolean }) => !!x.swap) };
  });
  assert.equal(imported.hash, out.hash, 'the same shape');
  assert.deepEqual(imported.kinds, ['url', 'file', 'blank', 'ramdisk']);
  assert.deepEqual(imported.swap, [false, false, false, true]);

  // Opened: its file disk is to be picked. The fixture's bytes under another date: the hash says it's the same file.
  await pb.locator('.machines .pick', { hasText: 'Portable' }).click();
  await pb.locator('.machines [data-action=open]').click();
  await pb.waitForFunction((src) => document.body.dataset.state === 'idle' && new RegExp(src).test((document.getElementById('message-text')?.textContent ?? '')), words('disks:problems.needsUser', { count: 1, names: 'data.raw' }).source, { timeout: 30_000 });
  const [chooser] = await Promise.all([pb.waitForEvent('filechooser'), pb.locator('#message-actions button', { hasText: t('disks:problems.pickAndStart') }).click()]);
  await chooser.setFiles(FIXTURE);
  await pb.waitForFunction(() => ['loading', 'booting', 'running'].includes(document.body.dataset.state!), null, { timeout: 30_000 });
  assert.equal(dialogs.filter((d) => words('disks:file-actions.otherFile').test(d)).length, 0, 'taken by its hash, without asking');

  // A file of another size, then one of its size with other bytes (its hash isn't the definition's): refused, said.
  const other = join(dir, 'data.raw');
  const size = readFileSync(FIXTURE).length;
  await pb.reload();
  for (const [bytes, key] of [[4096, 'disks:file-access.other.size'], [size, 'disks:file-access.other.hash']] as const) {
    writeFileSync(other, Buffer.alloc(bytes, 1));
    await pb.waitForFunction(() => document.body.dataset.state === 'idle', null, { timeout: 30_000 });
    const [chooser2] = await Promise.all([pb.waitForEvent('filechooser'), pb.locator('#message-actions button', { hasText: t('disks:problems.pickAndStart') }).click()]);
    await chooser2.setFiles(other);
    await pb.waitForFunction((src) => new RegExp(src).test(document.getElementById('message-details')?.textContent ?? ''), words(key, { size: bytes, bytes: size }).source, { timeout: 30_000 });
    assert.equal(await pb.evaluate(() => document.body.dataset.state), 'idle', 'not started');
  }
  assert.equal(dialogs.filter((d) => words('disks:file-actions.otherFile').test(d)).length, 0, 'never asked');
  assert.deepEqual(errors, []);
  await b.close();
});
