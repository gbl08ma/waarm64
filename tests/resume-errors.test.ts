// A resume's failure (web/app/worker.ts `start`, docs/frontend.md "Suspend"): only what says the suspended copy can
// never be resumed boots instead (the copy dropped); anything else fails the start with the copy kept (`not-resumed`),
// its causes naming Resume rather than Retry (review/resume-snapcopy-x11 finding 1).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failure, notResumed, unusable } from '../web/app/worker-errors.ts';
import { MACHINES } from '../web/app/machine.ts';
import { msg, msgOf, MsgError } from '../web/msg.ts';
import { t } from '../web/i18n.ts';
import { CATALOGS } from '../web/messages/en/index.ts';
import { corrupt, SnapshotError } from '../web/snapshot-file.ts';
import { register } from 'node:module';
import type { Running } from '../web/app/worker-snapshot.ts';
import type { StartMessage } from '../web/app/worker-devices.ts';

// The machine worker's modules import Vite's virtual modules (the core's size): a stub, for the dynamic imports below.
register(
  'data:text/javascript,' +
    encodeURIComponent(
      `export async function resolve(s, c, next) {
        if (s.startsWith('virtual:')) return { url: 'data:text/javascript,export default 0', shortCircuit: true };
        return next(s, c);
      }`,
    ),
);

test('a resume boots instead only for a copy that can never be resumed', () => {
  assert.ok(unusable(new SnapshotError('snapshots:vm.otherVersion', { format: 1 }, 'other-version')), 'another core');
  assert.ok(unusable(corrupt(msg('snapshots:snapshot.damage.devices'))), 'a damaged file');
  assert.ok(unusable(failure('snapshot', msg('snapshots:worker-header.cpus', { name: 'x' }))), 'another machine');
  assert.ok(unusable(new MsgError('machine:worker-start.diskChanged')), 'its disk moved on');
  assert.ok(!unusable(new RangeError('WebAssembly.Memory.grow(): Unable to grow instance memory')), 'the RAM not had now');
  assert.ok(!unusable(new DOMException('The file could not be read', 'NotReadableError')), 'the file not read now');
  assert.ok(!unusable(failure('memory', msg('machine:worker-start.vulkanSplit', { machine: 'x' }))), 'a split not laid out with these settings');
});

test('a failed resume that keeps its copy says Resume, not Retry, under its words', () => {
  const at = { restoring: false, ramMiB: 256 };
  const e = notResumed(new RangeError('WebAssembly.Memory.grow(): Unable to grow instance memory'), MACHINES.buildroot, at);
  assert.equal((e as { problem?: string }).problem, 'not-resumed');
  const kept = e.cause as Error;
  assert.equal(msgOf(kept)?.key, 'machine:worker-errors.resumeFailed.cause');
  const why = kept.cause as Error;
  assert.equal(msgOf(why)?.key, 'machine:worker-errors.memory');
  assert.deepEqual(msgOf(why.cause), { key: 'machine:worker-errors.memory.resume.cause', params: { ram: 256 } });
  const held = notResumed(Object.assign(new Error('held'), { problem: 'overlay-in-use' }), MACHINES.buildroot, at);
  assert.equal(msgOf(((held.cause as Error).cause as Error).cause)?.key, 'machine:worker-errors.diskInUse.resume.cause');
});

/** The `<ui>…</ui>` buttons the words of `e` and its causes name (their messages as the catalog has them). */
function named(e: unknown): string[] {
  const out: string[] = [];
  for (let c = e, i = 0; c instanceof Error && i < 8; c = c.cause, i++) {
    const key = msgOf(c)?.key;
    if (!key) continue;
    const message = CATALOGS[key.slice(0, key.indexOf(':'))][key.slice(key.indexOf(':') + 1)].message;
    for (const [, label] of message.matchAll(/<ui>(.*?)<\/ui>/g)) out.push(label);
  }
  return out;
}

test("review/names-jithost-suspend finding 7: a failed resume's words name only the buttons its problem offers", () => {
  const at = { restoring: false, ramMiB: 256 };
  const offered = (problem: string) =>
    problem === 'not-resumed' ? [t('machine:problems.resume'), t('machine:problems.bootInstead')] : [t('machine:problems.bootInstead')];
  const cases: [string, unknown, string][] = [
    ['a merge into its stored disk under way', Object.assign(new Error('merging'), { problem: 'disk-merging' }), 'not-resumed'],
    ['a copy found unusable once the devices had the ports', new SnapshotError('snapshots:vm.otherHardware', {}, 'other-machine'), 'not-resumable'],
    ['the RAM not had now', new RangeError('WebAssembly.Memory.grow(): Unable to grow instance memory'), 'not-resumed'],
  ];
  for (const [what, err, problem] of cases) {
    const e = notResumed(err, MACHINES.buildroot, at);
    for (const label of named(e)) assert.ok(offered(problem).includes(label), `${what}: names ${label}, not one of its buttons`);
    assert.equal((e as { problem?: string }).problem, problem, what);
  }
  assert.ok(named(notResumed(cases[0][1], MACHINES.buildroot, at)).length, 'the check reads the buttons the words name');
});

test("review/device-errors-suspend-start finding 3: a resume over a disk whose changes are another image's offers the disk's reset, not Boot instead", () => {
  // A boot instead opens the same overlay with the same identity (both make the disk's spec from the start message:
  // web/app/worker-header.ts `fromHeader`, web/app/worker-start.ts `devicesOf`), so it fails the same way.
  const e = notResumed(Object.assign(new Error('mismatch'), { problem: 'overlay-mismatch' }), MACHINES.buildroot, { restoring: false, ramMiB: 256 });
  assert.equal((e as { problem?: string }).problem, 'disk-mismatch', 'the remedy is the disk\'s (Reset disk…, or Disks…)');
  assert.equal(msgOf(e)?.key, 'machine:worker.notResumed');
  assert.equal(msgOf(e.cause)?.key, 'machine:worker-errors.diskMismatch.resume.cause');
  assert.deepEqual(named(e), [], 'its words name no button it doesn\'t offer');
});

test('review/device-errors-suspend-start finding 2: a start from a snapshot replaces the suspended copy, as a boot does', async () => {
  const { replaces } = await import('../web/app/worker-start.ts');
  const m = (o: Partial<StartMessage>) => ({ resume: undefined, ...o }) as StartMessage;
  assert.ok(replaces(m({ snapshot: new File([], 's.waarm64') }), 'machines/1', undefined), 'a snapshot loaded onto the machine runs on its disks');
  assert.ok(replaces(m({ resume: false }), 'machines/1', undefined), 'Boot instead');
  assert.ok(replaces(m({}), 'machines/1', new Blob([])), 'a resume');
  assert.ok(!replaces(m({}), 'machines/1', undefined), 'a boot with no copy: nothing to drop');
  assert.ok(!replaces(m({ snapshot: new File([], 's.waarm64') }), undefined, undefined), 'no home: no copy');
});

test("review/device-errors-suspend-start finding 6: a suspend waits for the last copy's drop before it writes its own", async () => {
  // The drop runs beside the resumed machine (web/app/worker-start.ts `replaced`); one landing after a new copy was
  // written would delete it.
  const { dropping } = await import('../web/app/worker-saving.ts');
  const { suspend } = await import('../web/app/worker-snapshot.ts');
  const g = globalThis as Record<string, unknown>;
  const had = g.self;
  const posted: unknown[] = [];
  g.self = { postMessage: (m: unknown) => posted.push(m) };
  let land!: () => void;
  const was = dropping.settled;
  dropping.settled = new Promise<void>((r) => (land = r));
  let began = false;
  const r = {
    home: 'machines/1',
    codec: () => {
      began = true;
      return Promise.reject(new Error('the test ends the suspend here'));
    },
    vm: { resume() {}, release() {} },
  } as unknown as Running;
  try {
    const done = suspend(r, 1);
    for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
    assert.ok(!began, 'nothing written while the last drop is under way');
    land();
    await done;
    assert.ok(began, 'the suspend goes on once it landed');
  } finally {
    dropping.settled = was;
    g.self = had;
  }
});

test("review/names-pause-suspend finding P2: the suspended note names only the buttons the message bar offers then", () => {
  // web/app/run/problems.ts `suspended`: Resume and Boot instead.
  const offered = [t('machine:problems.resume'), t('machine:problems.bootInstead')];
  const labels = named(new MsgError('machine:worker-snapshot.suspended', { size: 1 }));
  assert.ok(labels.length, 'the check reads the buttons the words name');
  for (const label of labels) assert.ok(offered.includes(label), `names ${label}, not one of its buttons`);
});

test('review/names-pause-suspend finding P5: a save or a suspend asked during a suspend says a suspend is under way', async () => {
  const { dropping } = await import('../web/app/worker-saving.ts');
  const { saveSnapshot, suspend } = await import('../web/app/worker-snapshot.ts');
  const g = globalThis as Record<string, unknown>;
  const had = g.self;
  const posted: { type: string; id: number; error?: { msg?: { key: string }; cause?: { msg?: { key: string } } } }[] = [];
  g.self = { postMessage: (m: (typeof posted)[number]) => posted.push(m) };
  let land!: () => void;
  const was = dropping.settled;
  dropping.settled = new Promise<void>((r) => (land = r)); // the first suspend waits here, in progress
  const r = {
    home: 'machines/1',
    codec: () => Promise.reject(new Error('the test ends the suspend here')),
    vm: { resume() {}, release() {} },
  } as unknown as Running;
  const refusal = (id: number) => {
    const e = posted.find((m) => m.id === id && m.type === 'snapshot-error')?.error;
    return [e?.msg?.key, e?.cause?.msg?.key];
  };
  try {
    const first = suspend(r, 1);
    await suspend(r, 2);
    await saveSnapshot(r, 3);
    assert.deepEqual(refusal(2), ['machine:worker-snapshot.suspend.busy', 'machine:worker-snapshot.suspend.suspending.cause'], 'a second suspend');
    assert.deepEqual(refusal(3), ['snapshots:worker-snapshot.saving', 'snapshots:worker-snapshot.suspending.cause'], 'a snapshot');
    land();
    await first;
  } finally {
    dropping.settled = was;
    g.self = had;
  }
});
