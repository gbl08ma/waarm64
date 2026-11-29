#!/usr/bin/env python3
"""PERF loop 114's diagnostic session, labelled: python3 report.py <jit.jsonl.gz> [--json out.json].
The slots of diag.patch (core/src/tally.rs G, KD, RB, RS; interp::block::dg); the JIT log's last line is the session's
totals, summed over the vCPUs."""
import gzip, json, sys

path = sys.argv[1]
with gzip.open(path, 'rt') if path.endswith('.gz') else open(path) as f:
    last = [l for l in f if l.strip()][-1]
r = json.loads(last)
j = r['jit']
d = j['diag']
G, KD, RB, RS = 80, 144, 208, 240
NAMES = ['ICALL', 'HOT_LEAN', 'HOT_RICH', 'R_STOP', 'R_SLOW', 'R_NEXT', 'R_SWITCH', 'ENTRY_BLOCKS', 'CH_SAME',
         'CH_OTHER', 'CH_COMPILED', 'CH_SLOTMISS', 'CH_QUOTA', 'CH_NOKEY', 'CH_REST', 'IN_JC', 'IN_NOCOUNT', 'IN_ENTER',
         'IN_NOKEY', 'IN_SLOWEND', 'CO_CALLS', 'CO_BACK', 'CO_NOMAP', 'CO_REFUSED', 'MISS_CALLS', 'MISS_MAP',
         'MISS_EMPTY', 'DECODED', 'DECODED_EMPTY', 'REDECODED', 'DEC_UOPS', 'CLEARS', 'CLEARED_KEYS', 'IC_KEYS',
         'IC_PAGES', 'EVICT', 'EN_SLOT', 'EN_OUT', 'EN_MISS', 'JM_NEW', 'JM_KNOWN', 'JM_EMPTY', 'STRETCHES',
         'STRETCH_UOPS', 'HOT_STEPS', 'ENTRY_STEPS', 'EN_JC', 'GET_SLOT', 'SLOT_MAPHIT_STEPS', 'DECODE_STEPS']
KINDS = ('Generic Nop AddI64 AddI32 AddsI SubsI AddR SubsR AddX MovI Movk Mov LogI LogR Ubfm Sbfm ShiftV Csel Ccmp '
         'Madd Adr Adrp B Bl Bcond Cbz Tbz Br Blr Ld St LdO StO Ldp Stp Maddl Extr Bit1 Fp Lse Ldx Stx Dmb Zva Cas Adc '
         'Div Mulh Bfm LdLit Mrs Msr VImm Fsel Fcmp Farith FmovG VLog VAdd DupG Cvtf Fabs Fcvt').split()
g = {n: d[G + i] for i, n in enumerate(NAMES)}
out = {'session': {k: (j[k] if k in j else r.get(k)) for k in ['steps', 'decSteps', 'dispatches', 'decoded',
                                                               'decClears', 'decBytes', 'modules', 'bytes']},
       'counts': g}
out['session']['steps'] = r['steps']
print(f"session steps {r['steps']:,}  decSteps {j['decSteps']:,}  dispatches {j['dispatches']:,}  decoded "
      f"{j['decoded']:,}  decClears {j['decClears']}  decBytes {j['decBytes']:,}  modules {j['modules']}")
for n in NAMES:
    print(f'{n:18} {g[n]:>16,}')
kd = {KINDS[i]: d[KD + i] for i in range(len(KINDS))}
tot = sum(kd.values())
out['dispatchesByKind'] = kd
print(f'\nhot dispatches {tot:,} ({tot / j["decSteps"]:.3f} a step)')
for k, v in sorted(kd.items(), key=lambda x: -x[1]):
    if v:
        print(f'{k:8} {v:>15,} {v / tot:7.2%}')
rb = d[RB:RB + 32]
rs = d[RS:RS + 32]
out['reuse'] = {'entries': rb, 'steps': rs}
print('\nblock entries by the table\'s steps since the block\'s last entry (bucket b: < 2^(b-1); 0 first since decoded)')
te, ts = sum(rb), sum(rs)
acc = 0
for b in range(32):
    if rb[b] or rs[b]:
        acc += rs[b]
        lab = 'first' if b == 0 else f'<2^{b - 1}'
        print(f'{lab:>8} entries {rb[b]:>14,} {rb[b] / te:6.1%}  steps {rs[b]:>15,} {rs[b] / ts:6.1%}  cum {acc / ts:6.1%}')
if '--json' in sys.argv:
    json.dump(out, open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
