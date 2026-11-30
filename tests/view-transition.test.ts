// The page's view transitions (web/app/view-transition.ts) with a document of the test's own: what names the moving
// elements (`html[data-vt]`) stays while its transition runs. Node.
import assert from 'node:assert/strict';
import { test } from 'node:test';

type Fake = { finished: Promise<void>; skip(): void; end(): void };

test('a second transition of one kind started before the first ends keeps its names until its own end (#150)', async () => {
  const root = { dataset: {} as Record<string, string> };
  const started: Fake[] = [];
  const g = globalThis as Record<string, unknown>;
  g.matchMedia = () => ({ matches: false });
  g.document = {
    documentElement: root,
    // As Chromium does: a new transition skips the one running (its `finished` settles), then runs its update.
    startViewTransition(update: () => void) {
      started.at(-1)?.skip();
      let settle!: (ok: boolean) => void;
      const finished = new Promise<void>((resolve, reject) => (settle = (ok) => (ok ? resolve() : reject(new Error('skipped')))));
      const done = Promise.resolve().then(update);
      const vt = { finished, updateCallbackDone: done, skip: () => settle(false), end: () => settle(true) };
      started.push(vt);
      return vt;
    },
  };
  try {
    const { transition } = await import('../web/app/view-transition.ts');
    await transition('launch', () => {});
    await transition('launch', () => {});
    await new Promise((resolve) => setTimeout(resolve, 0)); // the first's `finished` settled
    assert.equal(root.dataset.vt, 'launch', 'the first transition, skipped, took the second\'s names away');
    started[1].end();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(root.dataset.vt, undefined, 'the names outlived the transition');
  } finally {
    delete g.document;
    delete g.matchMedia;
  }
});
