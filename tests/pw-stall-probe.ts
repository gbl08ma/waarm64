// What Chromium was doing when a Playwright call stalled (#286): the protocol log (tests/pw-protocol-log.ts) names the
// command with no reply and the target it went to, not why that target didn't answer. This probe asks each page and
// worker target again through a fresh browser-level CDP session (does it still run JavaScript?), and reads the
// renderers' threads from /proc twice a second apart (name, state, CPU ticks, wait channel: a spinning thread's ticks
// climb; a blocked one sleeps). Every step is bounded, so a stalled browser doesn't stall the probe.
import { readdirSync, readFileSync } from 'node:fs';
import type { Browser } from 'playwright-core';

const within = <T>(ms: number, p: Promise<T>): Promise<T | 'no answer'> =>
  Promise.race([p, new Promise<'no answer'>((r) => setTimeout(() => r('no answer'), ms).unref())]);

type Proc = { type: string; id: number };
type Target = { targetId: string; type: string; url: string; title: string };

/** Each thread of process `pid`: `tid name state ticks wchan` (ticks: utime + stime). */
function threads(pid: number) {
  const out = new Map<string, { name: string; state: string; ticks: number; wchan: string }>();
  let tids: string[];
  try {
    tids = readdirSync(`/proc/${pid}/task`);
  } catch {
    return out;
  }
  for (const tid of tids) {
    const read = (f: string) => {
      try {
        return readFileSync(`/proc/${pid}/task/${tid}/${f}`, 'utf8').trim();
      } catch {
        return '?';
      }
    };
    const stat = read('stat');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    out.set(tid, { name: read('comm'), state: f[0] ?? '?', ticks: Number(f[11]) + Number(f[12]), wchan: read('wchan') });
  }
  return out;
}

type Cdp = Awaited<ReturnType<Browser['newBrowserCDPSession']>>;

/**
 * `1 + 1` evaluated in target `targetId` through a session of its own (not flattened: its messages go through the
 * browser session's `Target.sendMessageToTarget`, so Playwright's sessions are left alone); what came back.
 */
async function evaluateIn(cdp: Cdp, targetId: string) {
  const { sessionId } = (await cdp.send('Target.attachToTarget', { targetId, flatten: false })) as { sessionId: string };
  try {
    return await new Promise<string>((resolve) => {
      const heard = (e: { sessionId: string; message: string }) => {
        if (e.sessionId !== sessionId) return;
        const m = JSON.parse(e.message) as { id?: number; result?: { result?: { value?: unknown } }; error?: { message: string } };
        if (m.id !== 1) return;
        cdp.off('Target.receivedMessageFromTarget', heard);
        resolve(m.error ? `error ${m.error.message}` : `answered ${String(m.result?.result?.value)}`);
      };
      cdp.on('Target.receivedMessageFromTarget', heard);
      void cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1 + 1' } }) });
    });
  } finally {
    void cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  }
}

/** The probe's report, one line per page and worker target, and per renderer main thread, worker thread and thread that ran. */
export async function probeStall(browser: Browser): Promise<string> {
  const lines: string[] = [];
  const cdp = await within(5000, browser.newBrowserCDPSession());
  if (cdp === 'no answer') return 'probe: no browser CDP session in 5 s';
  try {
    const targets = await within(5000, cdp.send('Target.getTargets') as Promise<{ targetInfos: Target[] }>);
    if (targets === 'no answer') lines.push('probe: Target.getTargets: no answer in 5 s');
    else
      for (const t of targets.targetInfos.filter((t) => t.type === 'page' || t.type === 'worker')) {
        const t0 = performance.now();
        const answer = await within(5000, evaluateIn(cdp, t.targetId));
        const ms = Math.round(performance.now() - t0);
        lines.push(`probe: ${t.type} ${t.targetId} ${t.url.slice(0, 100)}: ${answer === 'no answer' ? 'no answer to Runtime.evaluate in 5 s' : `${answer} in ${ms} ms`}`);
      }
    const procs = await within(5000, cdp.send('SystemInfo.getProcessInfo') as Promise<{ processInfo: Proc[] }>);
    if (procs === 'no answer') lines.push('probe: SystemInfo.getProcessInfo: no answer in 5 s');
    else {
      const renderers = procs.processInfo.filter((p) => p.type === 'renderer');
      const before = renderers.map((p) => threads(p.id));
      await new Promise((r) => setTimeout(r, 1000));
      renderers.forEach((p, i) => {
        for (const [tid, t] of threads(p.id)) {
          const was = before[i].get(tid);
          const ticks = was ? t.ticks - was.ticks : t.ticks;
          // The renderer's main thread and its workers, and any thread that ran in the second.
          if (!ticks && t.name !== 'chrome' && !t.name.startsWith('DedicatedWorker')) continue;
          lines.push(`probe: renderer ${p.id} thread ${tid} ${t.name} ${t.state} +${ticks} ticks/s ${t.wchan}`);
        }
      });
    }
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  return lines.join('\n');
}
