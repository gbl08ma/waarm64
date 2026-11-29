#!/usr/bin/env python3
"""PERF loop 113's diagnostic session, labelled: python3 report.py <jit.jsonl.gz> [--json out.json].
The slots of diag.patch (core/src/tally.rs IST, IRUN, IRUN_X, ONE, QW); the last line of the JIT log is the session's
totals, summed over the vCPUs. Bounds at loop 111's unit costs: an interpreted step 10.6 ns against 1.3 compiled, a
dispatch 31 ns, ~201 busy vCPU-seconds."""
import gzip, json, sys

path = sys.argv[1]
with gzip.open(path, 'rt') if path.endswith('.gz') else open(path) as f:
    last = [l for l in f if l.strip()][-1]
r = json.loads(last)
d = r['jit']['diag']
IST, IRUN, IRUN_X, ONE, QW = 80, 112, 144, 176, 192
STATES = ['never reported (lock skipped)', 'below, <=16 dispatches seen', 'below, 17-271', 'below, 272-threshold',
          'queued (pending batch)', 'compiled, not installed here', 'compiled and installed',
          'member without a function', 'inside a compiled block', 'compiled once, dropped', 'another regime compiled',
          'inside an uncompiled block', 'no key after the miss', 'no instructions', 'other']
BUSY, NS_I, NS_C, NS_D = 201.0, 10.6, 1.3, 31.0
dec = r['jit']['decSteps']
tot_steps = sum(d[IST:IST + 32])
tot_runs = sum(d[IRUN:IRUN + 32])
out = {'states': [], 'one': [], 'queue': {}}
print(f"session steps {r['steps']:,}  jit steps {r['jit']['steps']:,}  decSteps {dec:,}  dispatches {r['jit']['dispatches']:,}")
print(f"attributed steps {tot_steps:,} ({tot_steps / dec:.3f} of decSteps)  runs {tot_runs:,}")
print(f"{'state':34} {'EL0 steps':>14} {'EL1 steps':>14} {'share':>7} {'runs':>13} {'after exit':>12} {'bound %':>8}")
for s, name in enumerate(STATES):
    st0, st1 = d[IST + 2 * s], d[IST + 2 * s + 1]
    ru = d[IRUN + 2 * s] + d[IRUN + 2 * s + 1]
    rx = d[IRUN_X + 2 * s] + d[IRUN_X + 2 * s + 1]
    st = st0 + st1
    if st == 0 and ru == 0:
        continue
    # Compiled, the steps would save (10.6 - 1.3) ns each, and each run its round trip's two dispatches.
    bound = (st * (NS_I - NS_C) + ru * 2 * NS_D) * 1e-9 / BUSY * 100
    print(f'{name:34} {st0:>14,} {st1:>14,} {st / tot_steps:>7.2%} {ru:>13,} {rx:>12,} {bound:>8.2f}')
    out['states'].append({'state': name, 'el0': st0, 'el1': st1, 'runs': ru, 'runsAfterExit': rx, 'boundPct': bound})
for i, why in enumerate(['misaligned PC', 'interpreter only (SCTLR.A, debug)', 'fetch faults', 'no instructions',
                         'other']):
    if d[ONE + i] or d[ONE + 8 + i]:
        print(f'one instruction, {why:40} steps {d[ONE + i]:>14,} runs {d[ONE + 8 + i]:>12,}')
        out['one'].append({'why': why, 'steps': d[ONE + i], 'runs': d[ONE + 8 + i]})
q = d[QW:QW + 31]
buckets = ['<0.5 ms', '<1', '<2', '<4', '<8', '<16', '<32', '<64', '<128', '>=128']
Q = {'keys queued': q[0], 'steps below the threshold of the keys queued (hits x len)': q[1],
     'waits timed': q[2], 'wait ns summed': q[3], 'mean wait ms': q[3] / max(q[2], 1) / 1e6,
     'waits by bucket': dict(zip(buckets, q[4:14])), 'lock skipped': q[14], 'batches': q[15],
     'pending keys at batches': q[16], 'tier-ups at batches': q[17], 'interior checks': q[19]}
for k, v in Q.items():
    print(f'queue: {k:60} {v:,.3f}' if isinstance(v, float) else f'queue: {k:60} {v}')
out['queue'] = Q
out['totals'] = {'steps': r['steps'], 'jitSteps': r['jit']['steps'], 'decSteps': dec,
                 'dispatches': r['jit']['dispatches'], 'attributed': tot_steps, 'runs': tot_runs}
if '--json' in sys.argv:
    json.dump(out, open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
