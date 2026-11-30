// images/apk-store.sh, the store Alpine's packages come from in images/build.sh (docs/images.md "Alpine's packages",
// #299): a pin the live repositories no longer have still installs from the store, in the container and staged into a
// root for chroot; a package missing from both the store and the mirror, and a pin no index lists, fail by name.
// Hermetic: the store is made of the release ISO's repository (signed by Alpine, as a mirror's index is), the mirror
// is unreachable. In Alpine's container (Podman), with the ISO that images/build.sh alpine unpacks; skipped without.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';

const ROOT = new URL('..', import.meta.url).pathname;
const build = readFileSync(join(ROOT, 'images/build.sh'), 'utf8');
const pin = (name: string) => build.match(new RegExp(`^${name}=(\\S+)`, 'm'))?.[1] ?? '';
const container = pin('USERLAND_CONTAINER');
const iso = join(ROOT, `target/images/dl/alpine-${pin('ALPINE')}-iso/apks`);
const e2fsprogs = pin('USERLAND_TOOLS').replace(/^"/, '').split(' ')[0]; // e2fsprogs=<the ISO's version>
const branch = `v${pin('ALPINE').split('.').slice(0, 2).join('.')}`;

function why(): string | undefined {
  if (spawnSync('podman', ['--version']).status !== 0) return 'no Podman';
  if (!existsSync(join(iso, 'aarch64/APKINDEX.tar.gz'))) return `no ${iso}: run images/build.sh alpine`;
  if (spawnSync('podman', ['image', 'exists', container]).status !== 0) return `no ${container} image: run images/build.sh alpine`;
  return undefined;
}
const skip = why();

// A store of one dated directory whose main repository is the ISO's (hard links: target/ is one filesystem).
const store = skip ? '' : mkdtempSync(join(ROOT, 'target/apk-store-test-'));
after(() => store && rmSync(store, { recursive: true, force: true }));
if (store) {
  const d = join(store, branch, '20260101T000000Z/main/aarch64');
  mkdirSync(d, { recursive: true });
  for (const f of readdirSync(join(iso, 'aarch64'))) linkSync(join(iso, 'aarch64', f), join(d, f));
}

/** The script in Alpine's container from the repository's root, the store at $APK_STORE and no mirror. */
function run(script: string) {
  const r = spawnSync('timeout', ['120', 'podman', 'run', '--rm', '-v', `${ROOT}:${ROOT}:z`, '-w', ROOT, '-e', `APK_STORE=${store}`,
    '-e', `APK_STORE_MIRROR=http://127.0.0.1:9/alpine/${branch}`, container, 'sh', '-euc', script], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('a pin the live repositories dropped installs from the store, in the container and staged for chroot', { skip }, () => {
  const r = run(`
    # As the builds did before the store: apk add against the mirror, which no longer has it.
    echo "http://127.0.0.1:9/alpine/${branch}/main" > /tmp/mirror
    if apk add -q --no-cache --repositories-file /tmp/mirror ${e2fsprogs} 2>/dev/null; then echo "live: installed"; else echo "live: failed"; fi
    . images/apk-store.sh
    apk_add ${e2fsprogs}
    mke2fs -V 2>&1 | head -1
    mkdir /tmp/r && cp -a /bin /etc /lib /sbin /usr /var /tmp/r/ && mkdir /tmp/r/tmp /tmp/r/dev /tmp/r/proc
    apk_stage /tmp/r tmp/apk-stage ${e2fsprogs.replace('e2fsprogs', 'e2fsprogs-extra')}
    chroot /tmp/r apk --no-network --no-cache -q --repositories-file /tmp/apk-stage/repositories add ${e2fsprogs.replace('e2fsprogs', 'e2fsprogs-extra')}
    chroot /tmp/r e2freefrag -h 2>&1 | head -1 || true
    [ -x /tmp/r/usr/sbin/e2freefrag ] && echo "staged: installed"
  `);
  assert.equal(r.status, 0, r.out.slice(-2000));
  assert.match(r.out, /live: failed/, 'the old way fails with the mirror gone');
  assert.match(r.out, new RegExp(`mke2fs ${e2fsprogs.split('=')[1].split('-')[0]}`), 'installed from the store');
  assert.match(r.out, /staged: installed/);
});

test('a package in neither the store nor on the mirror, and a pin no index lists, fail by name', { skip }, () => {
  const lib = join(store, branch, '20260101T000000Z/main/aarch64', readdirSync(join(iso, 'aarch64')).find((f) => f.startsWith('libcom_err-'))!);
  rmSync(lib);
  const r = run(`. images/apk-store.sh; apk_add ${e2fsprogs} && echo installed || echo failed`);
  assert.match(r.out, /apk-store: libcom_err-\S+\.apk is in the store's index but neither in the store nor on the mirror/);
  assert.match(r.out, /^failed$/m);
  const p = run(`. images/apk-store.sh; apk_add e2fsprogs=0-r0 && echo installed || echo failed`);
  assert.match(p.out, /apk-store: no index from http:\/\/127\.0\.0\.1:9/, 'the live index tried once');
  assert.match(p.out, /^failed$/m);
});
