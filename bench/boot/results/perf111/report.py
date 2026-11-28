#!/usr/bin/env python3
"""The diagnostic session's slots (diag.patch), labelled: python3 report.py <jit.jsonl.gz> [--json out.json].
The last line of the JIT log is the session's totals, summed over the vCPUs (web/vm.ts's `counter`)."""
import gzip, json, sys

path = sys.argv[1]
with gzip.open(path, 'rt') if path.endswith('.gz') else open(path) as f:
    last = [l for l in f if l.strip()][-1]
r = json.loads(last)
d = r['jit']['diag']
DISP, SLOW, ABORT = 80, 96, 112
L = {}
for i, n in enumerate(['after an exit', "after a chunk's end", 'after the interpreter stopped before a compiled block',
                       'after the interpreter otherwise', 'after a compiled block, its successor in the jump cache',
                       'after a compiled block, the successor found through Jit::miss', 'with a jump-cache hit at all',
                       'compiled block then interpreted code', 'interpreted runs', 'exits after a compiled block',
                       'exits after interpreted code', 'chunk ends', "chunk ends after a compiled block",
                       'stops by the word at the dispatcher', 'of those, after a compiled block']):
    L[f'dispatch: {n}'] = d[DISP + i]
for i, n in enumerate(['span calls', 'span instructions asked for', 'span instructions run', 'span calls with a TLB miss',
                       'TLB misses in spans', 'walks in spans', 'span calls stopped early', 'span calls of one instruction',
                       'helper calls outside a span', 'of those with a TLB miss', 'TLB misses in them', 'walks in them',
                       'of those that did not retire']):
    L[f'slow: {n}'] = d[SLOW + i]
L['slow: TLB walks in every helper instruction'] = d[SLOW + 14]
L['slow: TLB misses in every helper instruction'] = d[SLOW + 15]
for e, ec in enumerate(['0x20 inst abort EL0', '0x21 inst abort EL1', '0x24 data abort EL0', '0x25 data abort EL1']):
    for k, cl in enumerate(['translation', 'access flag', 'permission (read)', 'permission (write)', 'other']):
        L[f'abort {ec}: {cl}'] = d[ABORT + 5 * e + k]
L['exceptions taken by the parallel run loop'] = d[ABORT + 20]
L['session steps'] = r['steps']
L['jit steps'] = r['jit']['steps']
L['interpreted steps (decSteps)'] = r['jit']['decSteps']
L['dispatches'] = r['jit']['dispatches']
L['tally: END by kind (16-30)'] = d[16:31]
for k, v in L.items():
    print(f'{k:70} {v:>16,}' if isinstance(v, int) else f'{k:70} {v}')
if '--json' in sys.argv:
    json.dump({'last': r, 'labelled': L}, open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
