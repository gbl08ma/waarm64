// tools/dist.ts: the page as a static copy, Vite's build. It is a few bundled files, and in Chromium, served as plain
// files (Vite's preview server over the copy, tools/serve.ts: headers and ranges), the page is installable, opens
// idle and boots Buildroot (its images linked into the copy for the test: the copy itself has none).
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { type Browser } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { BINARIES, hostAgentProblem, INTRO_FILES, VULKAN, writeDist } from '../tools/dist.ts';
import { ROOT, startServer } from '../tools/serve.ts';
import { PAGE_QUERY } from './page-query.ts';
import { t } from '../web/i18n.ts';
import { newEmptyMachine, openHome } from './page-home.ts';

const skipCopy = BINARIES.some((f) => !existsSync(join(ROOT, f))) && 'SKIPPED: npm start --prepare-only builds the binaries';
const buildroot = existsSync(join(ROOT, 'target/images/buildroot/rootfs.ext4')) && existsSync(join(ROOT, 'target/images/linux/Image'));
const skip = skipCopy || (!buildroot && 'SKIPPED: run images/build.sh');
/** The introduction's machine is built (images/build.sh intro): the copy has it and its licences. */
const introGuest = INTRO_FILES.every((f) => existsSync(join(ROOT, f)));
/** Vulkan's renderer is built (vk/build.sh): the copy has it and its licences. */
const vulkan = VULKAN.every((f) => existsSync(join(ROOT, f)));

let out: string;
let browser: Browser;
let base: string;
let close: () => void;
before(async () => {
  if (skipCopy) return;
  out = mkdtempSync(join(tmpdir(), 'waarm64-dist-'));
  await writeDist(out, { vulkan: false, hostAgent: true, intro: false });
  // The page's direct-boot machines find their images at target/images/ under the root (web/app/machine.ts).
  mkdirSync(join(out, 'target/images'), { recursive: true });
  if (buildroot) for (const d of ['linux', 'buildroot']) symlinkSync(join(ROOT, 'target/images', d), join(out, 'target/images', d));
  const server = await startServer(0, '127.0.0.1', out);
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
});
after(async () => { await browser?.close(); close?.(); if (out) rmSync(out, { recursive: true, force: true }); });

test('the static copy is the page bundled: a few hashed files, its binaries among them, no source', { skip: skipCopy }, async () => {
  const files = readdirSync(out, { recursive: true, encoding: 'utf8' }).filter((f) => statSync(join(out, f)).isFile()).map((f) => f.split(sep).join('/'));
  assert.ok(!files.some((f) => /\.(?:ts|svelte)$/.test(f)), `source in the copy: ${files.filter((f) => /\.(?:ts|svelte)$/.test(f)).join(', ')}`);
  for (const f of ['index.html', 'web/app/index.html', '_headers', '.htaccess', '.nojekyll', 'LICENSE', 'THIRD-PARTY-LICENSES.md', 'EDK2-LICENSES.txt']) assert.ok(files.includes(f), `${f} is missing`);
  // A shared link's preview: the head names the picture and the icon, which are in the copy under those names, and
  // each page its own address.
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  for (const f of ['social-card.png', 'apple-touch-icon.png']) assert.ok(files.includes(f) && html.includes(`/${f}"`), `${f} is missing, or the page doesn't name it`);
  assert.match(html, /<meta name="description" content="[^"]{50,}">/);
  for (const [f, url] of [['index.html', ''], ['demos.html', 'demos'], ['intro.html', 'intro']]) {
    assert.ok(readFileSync(join(out, f), 'utf8').includes(`<meta property="og:url" content="https://waarm64.com/${url}">`), `${f}'s og:url`);
  }
  for (const name of ['index', 'worker', 'vcpu-worker', 'device-worker', 'jit-compile-worker', 'gpu-worker', 'audio-worklet', 'waarm64_core', 'ts', 'QEMU_EFI']) {
    assert.ok(files.some((f) => new RegExp(`^assets/${name}-[\\w-]{8}\\.(?:js|wasm|fd)$`).test(f)), `no assets/${name}-<hash>`);
  }
  // Clipboard sharing's guest agent, which the worker fetches by its hashed name (web/app/guest-agent.ts).
  const agent = files.find((f) => /^assets\/waarm64-agent-[\w-]{8}\.gz$/.test(f));
  assert.ok(agent, 'no assets/waarm64-agent-<hash>.gz');
  assert.equal(Buffer.compare(gunzipSync(readFileSync(join(out, agent))).subarray(0, 4), Buffer.from('\x7fELF', 'latin1')), 0, 'the agent is a gzipped ELF file');
  // Served as the bytes it is (vite.config.ts `plainGzip`): no Content-Encoding, which would have the browser decode it.
  const served = await fetch(`${base}/${agent}`, { headers: { 'accept-encoding': 'gzip' } });
  assert.deepEqual([served.headers.get('content-encoding'), served.headers.get('content-type')], [null, 'application/gzip']);
  assert.equal(Buffer.compare(Buffer.from(await served.arrayBuffer()), readFileSync(join(out, agent))), 0, "the agent's gzip as it is");
  assert.ok(files.some((f) => /^assets\/worker-[\w-]{8}\.js$/.test(f) && readFileSync(join(out, f), 'utf8').includes(agent.slice('assets/'.length))), "the worker doesn't name the agent's asset");
  // The introduction's machine, where it is built: its gzip as it is (the page gunzips it), its licences beside the page.
  const guest = files.find((f) => /^assets\/intro\.img-[\w-]{8}\.gz$/.test(f));
  assert.equal(!!guest, introGuest, introGuest ? 'no assets/intro.img-<hash>.gz' : "the introduction's machine in a copy without its build");
  assert.equal(files.includes('INTRO-LICENSES.txt'), introGuest);
  if (guest) {
    const sent = await fetch(`${base}/${guest}`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(sent.headers.get('content-encoding'), null, "the machine's gzip was sent as an encoding: the browser would decode it");
    assert.equal(Buffer.compare(gunzipSync(Buffer.from(await sent.arrayBuffer())).subarray(0x38, 0x3c), Buffer.from('ARMd', 'latin1')), 0, "the introduction's machine is a gzipped arm64 Image");
    assert.match(readFileSync(join(out, 'INTRO-LICENSES.txt'), 'utf8'), /GNU GENERAL PUBLIC LICENSE[^]*Version 2, June 1991/);
  }
  const scripts = files.filter((f) => f.endsWith('.js'));
  assert.ok(scripts.length < 45, `${scripts.length} scripts: the page isn't bundled`);
  assert.match(readFileSync(join(out, 'THIRD-PARTY-LICENSES.md'), 'utf8'), /@xterm\/xterm[\s\S]*svelte/);
  // Vulkan's renderer where it is built (`npm run dist` and `npm start` build it; this copy takes it if there), its
  // licences beside it; the GPU worker fetches it by its hashed name.
  assert.equal(files.some((f) => /^assets\/venus-[\w-]{8}\.wasm$/.test(f)), vulkan, 'assets/venus-<hash>.wasm');
  assert.equal(files.includes('VENUS-LICENSES.txt'), vulkan, 'VENUS-LICENSES.txt');
  if (vulkan) {
    assert.match(readFileSync(join(out, 'VENUS-LICENSES.txt'), 'utf8'), /virglrenderer: COPYING[\s\S]*Mesa: docs\/license\.rst[\s\S]*SoftFloat[\s\S]*Apache License[\s\S]*LLVM Exceptions/);
    const worker = files.find((f) => /^assets\/gpu-worker-[\w-]{8}\.js$/.test(f))!;
    assert.match(readFileSync(join(out, worker), 'utf8'), /venus-[\w-]{8}\.wasm/);
  }
});

test("npm run dist refuses a guest agent the host's cargo built (its HOST-BUILD marker); npm start and the tests take it", () => {
  const root = mkdtempSync(join(tmpdir(), 'waarm64-dist-agent-'));
  try {
    assert.equal(hostAgentProblem(`${root}/`), undefined, 'no marker: the build in Podman');
    mkdirSync(join(root, 'target/images/agent'), { recursive: true });
    writeFileSync(join(root, 'target/images/agent/HOST-BUILD'), 'host\n');
    assert.match(hostAgentProblem(`${root}/`) ?? '', /HOST-BUILD.*for tests only.*images\/build\.sh agent/s);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the static copy's page logs its commit and opens the Machines modal", { skip: skipCopy }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const logs: string[] = [];
  page.on('console', (m) => logs.push(m.text()));
  await page.goto(`${base}/`);
  await page.waitForFunction(() => document.body.dataset.state === 'idle', null, { timeout: 10_000 });
  // The commit the copy was built from, on the console (tools/stamp.ts `buildStamp`).
  const head = execFileSync('git', ['-C', ROOT, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.ok(logs.some((l) => l.startsWith(`waarm64: built from ${head} (`)), `no "waarm64: built from ${head}" on the console`);
  await openHome(page);
  await newEmptyMachine(page);
  await page.locator('.machines section.machine[data-selected]').waitFor();
  assert.deepEqual(errors, []);
  await context.close();
});

test('the static copy installs as an app: Chromium reads its manifest, finds no installability error, and its icons are as named', { skip: skipCopy }, async () => {
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.webmanifest'), 'utf8')) as {
    icons: { src: string; sizes: string; purpose: string }[];
    file_handlers: { action: string; accept: Record<string, string[]> }[];
    launch_handler: { client_mode: string };
  };
  // Each icon a PNG of its size (its IHDR's width and height), and a maskable one among them.
  for (const icon of manifest.icons) {
    const png = readFileSync(join(out, icon.src));
    const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
    assert.equal(size, icon.sizes, `${icon.src} is ${size}`);
  }
  assert.ok(manifest.icons.some((i) => i.purpose === 'maskable'), 'no maskable icon');
  // The files the OS may open with it: what Open disk… takes, and a snapshot (web/app/launch.ts).
  const extensions = manifest.file_handlers.flatMap((h) => Object.values(h.accept).flat()).sort();
  assert.deepEqual(extensions, ['.img', '.iso', '.qcow2', '.raw', '.waarm64snap']);
  assert.equal(manifest.launch_handler.client_mode, 'focus-existing');

  // An on-disk profile: off the record, Chromium installs nothing (`in-incognito`).
  const profile = mkdtempSync(join(tmpdir(), 'waarm64-dist-profile-'));
  const context = await chromium.launchPersistentContext(profile, { executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`${base}/`);
    await page.waitForFunction(() => document.body.dataset.state === 'idle', null, { timeout: 10_000 });
    const cdp = await context.newCDPSession(page);
    const read = (await cdp.send('Page.getAppManifest')) as { url: string; errors: { message: string }[] };
    assert.equal(read.url, `${base}/manifest.webmanifest`);
    assert.deepEqual(read.errors, [], "the manifest's errors");
    const { installabilityErrors } = (await cdp.send('Page.getInstallabilityErrors')) as { installabilityErrors: { errorId: string }[] };
    assert.deepEqual(installabilityErrors.map((e) => e.errorId), [], 'not installable');
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('the static copy opens idle and boots Buildroot in Chromium', { skip }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // The page is the root; web/app/, where it was, redirects there with the query and fragment (`?disk=<url>`).
  await page.goto(`${base}/web/app/?probe=1#here`);
  await page.waitForURL(`${base}/?probe=1#here`);
  await page.goto(`${base}/`);
  await page.waitForFunction((said) => document.body.dataset.state === 'idle' && (document.getElementById('message-text')?.textContent ?? '').includes(said), t('machine:power-actions.openDisk.prompt'), { timeout: 10_000 });
  await page.goto(`${base}/?${PAGE_QUERY}machine=buildroot&ncpus=1`);
  await page.waitForFunction(() => document.body.dataset.state === 'running', null, { timeout: 60_000, polling: 250 });
  assert.deepEqual(errors, []);
  await context.close();
});
