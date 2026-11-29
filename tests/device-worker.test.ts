// The device worker itself (web/device-worker.ts), loaded into a fake worker scope: every request is answered, a
// handler that throws included; a backend's error outside a request (a timer's, an unhandled rejection) is told to the
// owner; a message it can't read is told too (docs/host-code.md §2.2).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FromDeviceWorker, ToDeviceWorker } from '../web/device-worker.ts';
import type { DevicesInit } from '../web/devices.ts';

type Listener = (e: unknown) => void;
const posted: FromDeviceWorker[] = [];
const listeners = new Map<string, Listener>();
/** The next post of a `saved` with a state throws as an uncloneable one does (a `DataCloneError`). */
let cloneFails = false;
const scope = {
  navigator: {},
  onmessage: null as ((e: { data: ToDeviceWorker }) => void) | null,
  onmessageerror: null as ((e: unknown) => void) | null,
  postMessage(m: FromDeviceWorker) {
    if (cloneFails && m.type === 'saved' && m.state) {
      cloneFails = false;
      throw new DOMException('could not be cloned', 'DataCloneError');
    }
    posted.push(m);
  },
  addEventListener(type: string, f: Listener) {
    listeners.set(type, f);
  },
};
(globalThis as Record<string, unknown>).self = scope;
await import('../web/device-worker.ts');

const send = (m: ToDeviceWorker) => scope.onmessage!({ data: m });
/** The worker's next post that `f` picks, within a bound. */
async function next(f: (m: FromDeviceWorker) => boolean, ms = 2000) {
  for (const t0 = performance.now(); performance.now() - t0 < ms;) {
    const i = posted.findIndex(f);
    if (i >= 0) return posted.splice(i, 1)[0];
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`no such post within ${ms} ms (posted: ${JSON.stringify(posted.map((m) => m.type))})`);
}
const answerTo = (id: number) => (m: FromDeviceWorker) => 'id' in m && m.id === id;

test("a message it can't read before its start fails the start", async () => {
  scope.onmessageerror!({});
  const m = await next((m) => m.type === 'error');
  assert.ok(m.type === 'error' && /couldn't be read/.test(m.message), JSON.stringify(m));
});

test('a request whose handling throws (no backends yet) is answered with its error, not left unanswered', async () => {
  send({ type: 'drain', id: 1 });
  send({ type: 'save', id: 2 });
  send({ type: 'refusal', id: 3 });
  for (const id of [1, 2, 3]) {
    const m = await next(answerTo(id));
    // A save's failure keeps its own shape, a refusal's is "nothing refused" (a save decides); the rest are `failed`.
    assert.ok(
      m.type === 'failed' || (m.type === 'saved' && m.wire !== undefined) || (m.type === 'refusal' && !m.refused),
      JSON.stringify(m),
    );
  }
});

test("a save whose answer can't be posted, a backend's uncaught error and an unhandled rejection are each told", async () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const init: DevicesInit & { bell: number } = { memory, shared: [0], ram: 4096, ramSize: 0, signal: 0, specs: [{ type: 'rng' }], deterministic: false, bell: 64 };
  send({ type: 'init', ...init });
  await next((m) => m.type === 'ready');
  cloneFails = true;
  send({ type: 'save', id: 10 });
  const m = await next(answerTo(10));
  assert.ok(m.type === 'saved' && !m.state && /cloned/.test(m.error ?? ''), JSON.stringify(m));
  // A timer's throw (an `error` event) and a rejection nothing handles: told once each, and not passed on as well.
  let prevented = 0;
  const event = (e: object) => ({ ...e, preventDefault: () => prevented++ });
  listeners.get('error')!(event({ error: new Error('pump: completion ring full'), message: 'Uncaught Error: pump: completion ring full' }));
  listeners.get('error')!(event({ error: new Error('pump: completion ring full'), message: 'Uncaught Error: pump: completion ring full' }));
  listeners.get('unhandledrejection')!(event({ reason: new Error('loop: boom') }));
  const f1 = await next((m) => m.type === 'fault');
  const f2 = await next((m) => m.type === 'fault');
  assert.ok(f1.type === 'fault' && /completion ring full/.test(f1.error.text), JSON.stringify(f1));
  assert.ok(f2.type === 'fault' && /loop: boom/.test(f2.error.text), JSON.stringify(f2));
  await assert.rejects(next((m) => m.type === 'fault', 100), /no such post/, 'the same error again is told once');
  assert.equal(prevented, 3);
  // A request it can't read once started: the owner fails what's in flight.
  scope.onmessageerror!({});
  await next((m) => m.type === 'unread');
  send({ type: 'close' });
  await next((m) => m.type === 'closed');
});
