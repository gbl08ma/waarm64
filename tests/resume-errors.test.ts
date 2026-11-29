// A resume's failure (web/app/worker.ts `start`, docs/frontend.md "Suspend"): only what says the suspended copy can
// never be resumed boots instead (the copy dropped); anything else fails the start with the copy kept (`not-resumed`),
// its causes naming Resume rather than Retry (review/resume-snapcopy-x11 finding 1).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failure, notResumed, unusable } from '../web/app/worker-errors.ts';
import { MACHINES } from '../web/app/machine.ts';
import { msg, msgOf, MsgError } from '../web/msg.ts';
import { corrupt, SnapshotError } from '../web/snapshot-file.ts';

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
