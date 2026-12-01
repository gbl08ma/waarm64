// Parallel SMP's polled code (PERF loop 31; docs/jit.md "Preemption", docs/testing.md "Spin tests"): a vCPU looping in
// compiled code with no exits takes its timer's IRQ, another vCPU's IPI and TLBI IS, and stops for the host's pause,
// each in bounded time. tests/baremetal/spin.c spins CPU 1 in twelve shapes (one block, a 20-block chain, BR, the transfer
// cache's miss function, a by-VA link, VA aliases, nested calls, the debug interpreter, a loop with no memory access,
// one page at successive VAs whose region edge goes down in PA, three times) at EL1 with the MMU off and on and at EL0, and prints the medians it timed; this
// file pauses the machine while CPU 1 spins and holds the numbers to bounds, and measures each shape's share run compiled
// before its pings (a shape that ran interpreted would leave its polls untested). Each JIT mode (JIT; JIT-stress and JIT-check in scripts/ci-jit.sh) runs twice: with the default
// chunk (the timer's bound is the chunk's steps, as before the stop word), and with chunks of 2^30 steps
// (`vm_set_chunk`), where only the stop word's setters end one early, so a missing setter shows as milliseconds (a
// `vm_run_cpu` call's 100M steps) instead of microseconds. A missing poll hangs the shape: the run fails at `MAX_MS`.
// Alone (`WAARM64_SPIN_TESTS=1`: scripts/ci.sh's and the fast lane's step after their concurrent files, and
// scripts/ci-jit.sh's): the bounds hold only while both vCPU threads have a core. An IPI's two legs are busy-waits
// (spin.c's CPU 0 in its WAIT loop, CPU 1 in its shape), so on a host with more runnable threads than cores each leg
// waits for its thread's next turn on a core: ~1 ms where a thread that wakes each millisecond shares it (Node's 1 ms
// timers, this file's own poll among them), the 4 ms tick otherwise. Among ci.sh's concurrent files the round trips
// clustered at 2.1 ms (#138; docs/testing.md "Spin tests"); a TLBI IS stayed fast, its DSB sleeping off the core.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { jitVariantSkip } from './jit-variants.ts';
import type { BootOptions, Vm } from '../web/vm.ts';
import { runToPowerOff } from '../web/test-guests.ts';
import { Exit, PSCI_SYSTEM_OFF } from '../web/core.ts';

// `WAARM64_CORE` (a path from the repo's root): another core (an A/B's base, say).
const WASM = readFileSync(new URL(`../${process.env.WAARM64_CORE ?? 'target/wasm32-unknown-unknown/release/waarm64_core.wasm'}`, import.meta.url));
const KERNEL = readFileSync(new URL('baremetal/spin.bin', import.meta.url));
/**
 * spin.c's host words (guest PA 0x40a0_0000: the phase, the host's hello, the release, a host is here, which this
 * file sets before the guest runs: the guest then waits for the hello however late it comes, and the shape to measure
 * and the host's answer, below) and its phase's value.
 */
const HOST = 0xa0_0000, PHASE_STOP = 0x5709n;
const PAUSES = 8;
/** spin.c's pings a shape. */
const ROUNDS = 8;
/**
 * The medians' bounds (µs): the median over the shapes' runs (`LINES`), and each one's (spin.c's median of `ROUNDS`),
 * JIT-stress's looser (its shapes run interpreted, below). In 20 runs of each variant in the dev VM (FIX loop 16) the
 * medians were at most 324 µs, the worst shape 1.65 ms (the debug interpreter's) and 4.07 ms under JIT-stress. A
 * missing setter costs a shape with long chunks up to a `vm_run_cpu` call's 100M steps: a TLBI's setter planted out
 * for a third of the shapes took 3.8-162 ms there, past `SHAPE_US` in each but one; the median and the old worst bound
 * (50 ms) let up to 15 such shapes through on a fast host.
 */
const MEDIAN_US = 1000, SHAPE_US = 5000, STRESS_SHAPE_US = 10_000;
/**
 * Each shape's compiled share, measured before CPU 0 pings it (`HOST` words 4 and 5: spin.c asks, the host answers):
 * the host pauses the machine at a window's ends (a pause publishes CPU 1's counters whole) and reads the share of the
 * steps CPU 1 ran in the window, in the shape alone, that it ran compiled. While the share is under `COMPILED` (the
 * shape's modules on their way: in 1 of 60 JIT-check runs the first four shapes were still interpreted ~3 ms in), it
 * measures another window, for `WARM_MS` at most. One ratio over the whole run couldn't tell: the stop phase and the
 * timer's pass spin compiled code, and an interpreted shape runs fewer steps, so with the alias, calls and xpage shapes
 * kept from compiling (a planted change) CPU 1 still ran 90% of its steps compiled (FIX loop 49).
 */
const WINDOW_MS = 3, WARM_MS = 1000;
/**
 * The share of a shape's steps run compiled, at least, under the JIT and JIT-check (every shape but the debug
 * interpreter's, never compiled). In 30 runs a window measured after the pings found at least 95.5% (the JIT's
 * `alias`), 99.4% under JIT-check; the shapes kept from compiling ran 0-0.45%. JIT-stress's 4-region cache, flushed
 * ~25,000 times a run by the two vCPUs' compiles, leaves CPU 1 interpreting (#334): only its whole run is asked for
 * some compiled steps.
 */
const COMPILED = 0.8;
/** spin.c's debug interpreter's shape (`form`). */
const DEBUG = 7;
/** The pauses' (ms): the median of `PAUSES`. */
const PAUSE_MS = 5;
/** spin.c's shapes: 12 forms at 3 ELs and MMU settings, but the aliases (shapes 5 and 9-11) with the MMU off. */
const LINES = 12 * 3 - 4;
const MAX_MS = Number(process.env.WAARM64_SPIN_MAX_MS ?? 60_000);

/** spin.c's shapes' names (`FORM`), by form, and its modes' (`ENV`), by env. */
const FORMS = ['loop', 'chain', 'br', 'miss', 'byva', 'alias', 'calls', 'debug', 'pure', 'xpage', 'xpage', 'xpage'];
const ENVS = ['el1-off', 'el1-on', 'el0-on'];
/** spin.c's exit code in words: its `E_*` and, a shape's, `E_SHAPE(K_*, env, form)`. */
function exitWhy(code: bigint): string {
  const c = Number(code);
  const fixed: Record<number, string> = { 0: 'passed', 2: "CPU 1 didn't start", 3: 'the stop phase: CPU 1 never spun in it', 4: 'the stop phase: CPU 1 never left it', 5: 'CPU 1 never ended', 6: 'an IRQ nothing sent' };
  if (fixed[c]) return `exit ${c}: ${fixed[c]}`;
  if (c >= 16 && c < 32) return `exit ${c}: an exception nothing caused, at vector ${c - 16}`;
  const kinds: Record<number, string> = { 2: 'CPU 1 never spun in the shape', 3: "the shape's laps never reached their count", 4: "the host's answer didn't come in 30 s", 5: 'the host failed', 6: "the ping's answer never came", 7: "CPU 1's own timer never came", 8: 'CPU 1 never left the shape' };
  const [kind, env, form] = [Math.floor(c / 64), (c >> 4) & 3, c & 15];
  return kinds[kind] && env < ENVS.length && form < FORMS.length ? `exit ${c}: ${kinds[kind]} (${ENVS[env]} shape ${form}, ${FORMS[form]})` : `exit ${c}: not one of spin.c's codes`;
}
/**
 * How the guest's run ended, in words: spin.c's exit code (x1) only where it powered off (PSCI SYSTEM_OFF); any other
 * end (a core's `UNIMPLEMENTED`, another PSCI call) leaves x1 whatever the guest had there.
 */
function ending(r: { kind: number; x: bigint[]; pc: bigint }): { off: boolean; why: string } {
  if (r.kind === Exit.PSCI && r.x[0] === PSCI_SYSTEM_OFF) return { off: true, why: exitWhy(r.x[1]) };
  const kind = Object.entries(Exit).find(([, v]) => v === r.kind)?.[0] ?? `exit kind ${r.kind}`;
  const hex = (v: bigint) => `0x${v.toString(16)}`;
  return { off: false, why: `the run ended in ${kind}, not PSCI SYSTEM_OFF (x0 ${hex(r.x[0])}, x1 ${hex(r.x[1])}, pc ${hex(r.pc)})` };
}

type Line = { env: string; form: string; rtt: number; ping: number; tlbi: number; timer: number; inside: number; share: Share };

const opts = (jit: 1 | 2 | 3 | 4): BootOptions => ({ ramSize: 16 << 20, kernel: KERNEL, kernelOffset: 0, cmdline: '', ncpus: 2, parallel: true, idleLimitMs: 30_000, jit });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** A shape's last window: CPU 1's steps, those run compiled, and the windows it took. */
type Share = { steps: number; jit: number; windows: number };

async function run(jit: 1 | 2 | 3 | 4, long: boolean) {
  let host!: Promise<{ ms: number[]; cpu1: ReturnType<Vm["stats"]>; shapes: Map<number, Share> }>;
  // The host's error, which the test reports before the guest's exit (`HOST` word 3 cleared: spin.c's K_HOST_GONE).
  let failed: Error | undefined;
  let ended = false;
  const r = await runToPowerOff(WASM, opts(jit), 1e12, (vm) => {
    if (long) vm.setChunk(2 ** 30);
    const words = () => new BigUint64Array(vm.memory.buffer, vm.ram + HOST, 6);
    Atomics.store(words(), 3, 1n);
    const counts = async () => {
      assert.equal(await vm.pause(), true);
      const s = vm.cpuStats()[1];
      vm.resume();
      return { steps: s.steps, jit: s.jit.steps };
    };
    // The host's side: measure each shape it's asked to (`WINDOW_MS`); in the stop phase, say hello, time the pauses
    // while CPU 1 spins, release it.
    host = (async () => {
      const t0 = performance.now();
      const shapes = new Map<number, Share>();
      while (Atomics.load(words(), 0) !== PHASE_STOP) {
        if (ended) throw new Error('the guest powered off before its stop phase');
        if (performance.now() - t0 > MAX_MS) throw new Error('no stop phase');
        const cmd = Atomics.load(words(), 4);
        if (cmd !== 0n && !shapes.has(Number(cmd))) {
          // Windows until the shape ran compiled (its modules may still be on their way), for `WARM_MS` at most; one
          // for the debug interpreter's shape, never compiled, and where no share is asked. A window in which CPU 1
          // ran no step (its thread off its core, say) says nothing: another one (`check` fails a shape left at 0).
          const least = jit === 1 || jit === 3 ? COMPILED : 0;
          const once = least === 0 || ((Number(cmd) - 1) & 0xff) === DEBUG;
          const t = performance.now();
          let b = await counts(), share: Share, n = 0;
          do {
            const a = b;
            await sleep(WINDOW_MS);
            b = await counts();
            share = { steps: b.steps - a.steps, jit: b.jit - a.jit, windows: ++n };
          } while ((share.steps === 0 || (!once && share.jit < least * share.steps)) && performance.now() - t < WARM_MS);
          shapes.set(Number(cmd), share);
          Atomics.store(words(), 5, cmd);
          continue;
        }
        await sleep(1);
      }
      Atomics.store(words(), 1, 1n);
      const ms: number[] = [];
      for (let i = 0; i < PAUSES; i++) {
        await sleep(2);
        const t = performance.now();
        assert.equal(await vm.pause(), true);
        ms.push(performance.now() - t);
        vm.resume();
      }
      // CPU 1's counters once it has spun every shape (it spins on until the release).
      const cpu1 = vm.cpuStats()[1];
      Atomics.store(words(), 2, 1n);
      return { ms, cpu1, shapes };
    })();
    // A host that failed says so to the guest, which powers off at once (or, in the stop phase, moves on) instead of
    // waiting 30 s for an answer; one that fails once the run ended (the guest failed first) reports nothing.
    host.catch((e: Error) => {
      if (ended) return;
      failed = e;
      Atomics.store(words(), 3, 0n);
      Atomics.store(words(), 2, 1n);
    });
  }, undefined, MAX_MS).finally(() => (ended = true));
  const end = ending(r);
  if (failed) assert.fail(`the host's side failed (the guest's ${end.why}): ${failed.stack}\n${r.console}`);
  assert.ok(end.off, `${end.why}\n${r.console}`);
  assert.equal(r.x[1], 0n, `${end.why}\n${r.console}`);
  // The pauses were timed while CPU 1 spun: the guest heard the hello before it moved on.
  assert.match(r.console, /^spin stop hello$/m, r.console);
  const { ms: pauses, cpu1, shapes } = await host;
  const lines: Line[] = [...r.console.matchAll(/^spin (\S+) (\S+) rtt (\d+) ping (\d+) tlbi (\d+) timer (\d+) inside (\d+)/gm)].map((m) => ({ env: m[1], form: m[2], rtt: +m[3], ping: +m[4], tlbi: +m[5], timer: +m[6], inside: +m[7], share: { steps: 0, jit: 0, windows: 0 } }));
  assert.equal(lines.length, LINES, r.console);
  // The lines come in spin.c's order (`runs`), each shape's command `(env << 8 | form) + 1`.
  const cmds = [...shapes.keys()].sort((a, b) => a - b);
  assert.equal(cmds.length, LINES, `shapes measured: ${cmds.length}`);
  lines.forEach((l, i) => (l.share = shapes.get(cmds[i])!));
  return { lines, pauses, compiled: cpu1.jit.steps / cpu1.steps };
}

function bounded(what: string, lines: Line[], x: (l: Line) => number, all: string, shape = SHAPE_US) {
  const xs = lines.map(x);
  const worst = lines.reduce((a, l) => (x(l) > x(a) ? l : a));
  assert.ok(median(xs) <= MEDIAN_US && x(worst) <= shape, `${what}: median ${median(xs)} µs, worst ${x(worst)} µs (${worst.env} ${worst.form}; bounds ${MEDIAN_US}, ${shape} a shape)\n${all}`);
}

/** The bounds on one run's numbers. */
function check({ lines, pauses, compiled }: { lines: Line[]; pauses: number[]; compiled: number }, jit: 1 | 2 | 3 | 4, long: boolean) {
  const pct = (x: number) => (100 * x).toFixed(2);
  const all = lines.map((l) => `${l.env} ${l.form}: rtt ${l.rtt} (ping ${l.ping}) tlbi ${l.tlbi} timer ${l.timer} inside ${l.inside} compiled ${pct(l.share.jit / l.share.steps)}% of ${l.share.steps} (window ${l.share.windows})`).join('\n') + `\npauses (ms): ${pauses.map((p) => p.toFixed(2)).join(' ')}\nCPU 1 compiled: ${pct(compiled)}% of its steps`;
  if (process.env.WAARM64_SPIN_PRINT) console.log(all);
  // The JITs ran the shapes compiled (the bounds alone hold interpreted too: the block interpreter's run, below): a JIT
  // off, a shape's modules parked or its blocks never compiled would leave its polls untested.
  for (const l of lines) assert.ok(l.share.steps > 0, `${l.env} ${l.form}: CPU 1 ran no step in its ${l.share.windows} windows\n${all}`);
  if (jit === 2) assert.ok(compiled > 0, `CPU 1 ran no step compiled\n${all}`);
  else if (jit !== 4) {
    for (const l of lines.filter((l) => l.form !== 'debug')) assert.ok(l.share.jit >= COMPILED * l.share.steps, `${l.env} ${l.form}: ${pct(l.share.jit / l.share.steps)}% of its ${l.share.steps} steps compiled in its window ${l.share.windows} (bound ${pct(COMPILED)}%)\n${all}`);
  }
  const shape = jit === 2 ? STRESS_SHAPE_US : SHAPE_US;
  bounded('IPI round trip', lines, (l) => l.rtt, all, shape);
  bounded('TLBI IS + DSB', lines, (l) => l.tlbi, all, shape);
  // Where the pings were taken in the aliases and the nested calls: at polls along the way, not only at their laps'
  // checks (a forward by-VA link, a callee's return, a region's edge to a lower PA in the next VA page, that didn't
  // poll).
  for (const l of lines.filter((l) => l.form === 'alias' || l.form === 'calls' || l.form === 'xpage')) assert.ok(l.inside >= ROUNDS / 2, `${l.env} ${l.form}: ${l.inside} of ${ROUNDS} pings taken inside the shape\n${all}`);
  // The timer has no setter: its bound is the chunk's steps (with long chunks, spin.c's ping after 50 ms), whose
  // time JIT-check's checker (a hash at every transfer) stretches to milliseconds. It comes due 5 ms into the shape,
  // past CPU 1's own JIT work there (#342; docs/testing.md "Spin tests").
  if (!long && jit === 1) bounded("the spinner's own timer, late (CPU 1's chunk when it came due ran long: its own JIT work, or the host took its core)", lines, (l) => l.timer, all);
  assert.ok(median(pauses) <= PAUSE_MS, `pause: median ${median(pauses).toFixed(2)} ms (bound ${PAUSE_MS})\n${all}`);
}

/** Outside its step alone, every test skips (above). */
const crowdSkip = process.env.WAARM64_SPIN_TESTS !== '1' && 'SKIPPED: runs alone, after the concurrent files (WAARM64_SPIN_TESTS=1: scripts/ci.sh, ci-fast.sh, ci-jit.sh)';

// The block interpreter alone (`VmConfig.jit` 4: the dispatcher never compiles) in scripts/ci-jit.sh too: interpreted
// code reads no stop word, so the dispatcher interprets at most a default chunk's steps between its looks at it.
for (const [mode, jit] of [['JIT', 1], ['JIT-stress', 2], ['JIT-check', 3], ['the block interpreter', 4]] as const) {
  for (const long of [false, true]) {
    test(`spin: a looping vCPU takes its IRQs, answers TLBI IS and pauses (${mode}${long ? ', 2^30-step chunks' : ''})`, { skip: crowdSkip || (jit !== 1 && jitVariantSkip) }, async () => {
      check(await run(jit, long), jit, long);
    });
  }
}
