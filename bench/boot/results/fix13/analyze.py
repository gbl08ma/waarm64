#!/usr/bin/env python3
# analyze.py <tag.jsonl>: the scope's peak, what ran at it, each process kind's peak PSS, a 20 s timeline.
import json, re, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
G = 2**30
def kind(c, o=None):
    if o: return o.split('/')[-1] + ('' if o in c else ' > ' + kind(c))
    m = re.search(r'(tests/[\w./-]+\.test\.ts)', c)
    if m: return m.group(1)
    if 'chrom' in c.lower() or 'headless_shell' in c:
        t = re.search(r'--type=(\S+)', c); return 'chromium ' + (t.group(1) if t else 'browser')
    m = re.search(r'target/\S*/deps/([\w-]+?)-[0-9a-f]{16}', c)
    if m: return 'native ' + m.group(1) + (' ' + c.split()[-1] if len(c.split()) > 1 else '')
    return c[:90]
pk = max(rows, key=lambda r: r['cur'])
print(f"samples {len(rows)}, {rows[-1]['t']} s; memory.peak {rows[-1]['peak']/G:.2f} GiB; max sampled current {pk['cur']/G:.2f} GiB at {pk['t']} s (anon {pk.get('anon',0)/G:.2f}, file {pk.get('file',0)/G:.2f}, shmem {pk.get('shmem',0)/G:.2f})")
for p in pk['procs'][:12]: print(f"   {p['pss']/2**20:6.2f} GiB pss  {kind(p['cmd'], p.get('owner'))}")
peaks = {}
for r in rows:
    for p in r['procs']:
        k = kind(p['cmd'], p.get('owner')); 
        if p['pss'] > peaks.get(k, (0,))[0]: peaks[k] = (p['pss'], r['t'])
print('per-kind peak PSS:')
for k, (v, t) in sorted(peaks.items(), key=lambda x: -x[1][0])[:20]: print(f"   {v/2**20:6.2f} GiB at {t:6.0f} s  {k}")
print('timeline (max in each 20 s):')
b = {}
for r in rows: b.setdefault(int(r['t']//20), []).append(r)
for i, rs in sorted(b.items()):
    m = max(rs, key=lambda r: r['cur'])
    top = ', '.join(f"{kind(p['cmd'], p.get('owner'))[:40]} {p['pss']/2**20:.1f}" for p in m['procs'][:3])
    print(f"  {i*20:5d}s {m['cur']/G:5.2f} (shm {m.get('shmem',0)/G:.2f} file {m.get('file',0)/G:.2f})  {top}")
