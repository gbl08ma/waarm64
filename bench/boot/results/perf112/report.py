#!/usr/bin/env python3
"""PERF loop 112's diagnostic session (diag.patch: loop 111's slots 80-135, plus 136-271), labelled:
python3 report.py <jit.jsonl.gz> [--json out.json]. The last line of the JIT log is the session's totals, summed over
the vCPUs (web/vm.ts's `counter`)."""
import gzip, json, sys

path = sys.argv[1]
with gzip.open(path, 'rt') if path.endswith('.gz') else open(path) as f:
    last = [l for l in f if l.strip()][-1]
r = json.loads(last)
d = r['jit']['diag']
SLOW, ABORT, LK = 96, 112, 136
L = {}
for i, n in enumerate(['span calls', 'span instructions asked for', 'span instructions run', 'span calls with a TLB miss',
                       'TLB misses in spans', 'walks in spans', 'span calls stopped early', 'span calls of one instruction',
                       'helper calls outside a span', 'of those with a TLB miss', 'TLB misses in them', 'walks in them',
                       'of those that did not retire']):
    L[f'slow: {n}'] = d[SLOW + i]
L['slow: TLB misses in every helper instruction'] = d[SLOW + 15]
S = ['no data lookup', 'page-crossing access', 'miss, filled in memory 0 (fillable)', 'miss, filled a spill memory',
     'miss, a fault', 'miss, a device (MMIO)', 'miss, other (no fill, Device memory)', "a device's entry (MMIO, no walk)",
     "a spill memory's entry", 'a Device-memory entry', 'hits alone, one page']
for i, n in enumerate(S):
    L[f'single: {n}'] = d[LK + i]
P = ['a miss, every one fillable (one page, memory 0)', 'a miss, another', 'more than one page or a crossing access',
     "a spill memory's entry", "a device's or Device-memory entry", 'hits in one page, stopped early',
     'hits in one page, an SP base misaligned', 'hits in one page, otherwise']
for i, n in enumerate(P):
    L[f'span: {n}'] = d[LK + 11 + i]
L['span: no data lookup at all'] = d[LK + 19]
C = ['LDR/STR uimm', 'LDR/STR imm9', 'register offset', 'pair', 'literal', 'exclusive, acq/rel, CAS', 'LSE atomic',
     'RCpc (LDAPUR, STLUR)', 'SIMD structure', 'other load/store', 'ISB', 'DSB/DMB', 'MSR/MRS', 'SYS (DC, IC, TLBI, AT)',
     'hints, exceptions, ERET, other system', 'other (data processing, FP, branches)']
for t, base in [('single, no lookup', 20), ('single, fillable miss', 36), ('single, hits alone', 52),
                ('span, hits in one page otherwise (first word)', 68)]:
    for i, n in enumerate(C):
        if d[LK + base + i]:
            L[f'{t}: {n}'] = d[LK + base + i]
F = LK + 84
B = ['<500', '<1K', '<2K', '<3K', '<5K', '<10K', '<20K', '<50K', '>=50K']
for k, kn in enumerate(['translation', 'access flag', 'write permission, DBM page', 'write permission, other']):
    o = F + 11 * k
    L[f'EL0 abort {kn}: to the ERET'] = d[o]
    L[f'EL0 abort {kn}: steps summed'] = d[o + 1]
    L[f'EL0 abort {kn}: steps a fault (mean)'] = round(d[o + 1] / d[o]) if d[o] else 0
    L[f'EL0 abort {kn}: buckets {"/".join(B)}'] = d[o + 2:o + 11]
L['span over two pages: adjacent'] = d[LK + 132]
L['span over two pages: adjacent, read entries host-contiguous'] = d[LK + 133]
L['span over two pages: adjacent, read and write entries host-contiguous'] = d[LK + 134]
L['span over two pages: a member stores'] = d[LK + 135]
L['EL0 aborts lost (another EL0 exception first)'] = d[F + 44]
for e, ec in enumerate(['0x20 inst abort EL0', '0x21 inst abort EL1', '0x24 data abort EL0', '0x25 data abort EL1']):
    for k, cl in enumerate(['translation', 'access flag', 'permission (read)', 'permission (write)', 'other']):
        L[f'abort {ec}: {cl}'] = d[ABORT + 5 * e + k]
L['session steps'] = r['steps']
L['jit steps'] = r['jit']['steps']
L['interpreted steps (decSteps)'] = r['jit']['decSteps']
L['dispatches'] = r['jit']['dispatches']
for k, v in L.items():
    print(f'{k:80} {v:>16,}' if isinstance(v, int) else f'{k:80} {v}')
if '--json' in sys.argv:
    json.dump({'last': r, 'labelled': L}, open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
