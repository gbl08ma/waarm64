#!/usr/bin/env python3
# summary.py <tag>...: each sampled run's peak, anon peak, step times and the native binaries' peak PSS, as JSON.
import json, re, sys
D = sys.argv[1]; out = {}
for tag in sys.argv[2:]:
    rows = [json.loads(l) for l in open(f'{D}/{tag}.jsonl')]
    G = 2**30; r = lambda x: round(x / G, 2)
    pk = max(rows, key=lambda x: x['cur'])
    e = {'seconds': rows[-1]['t'], 'memoryPeakGiB': r(rows[-1]['peak']), 'maxSampledGiB': r(pk['cur']), 'atS': pk['t'],
         'anonMaxGiB': r(max(x.get('anon', 0) for x in rows)),
         'atPeak': [{'what': (p.get('owner') or p['cmd'])[-70:], 'pssGiB': round(p['pss'] / 2**20, 2)} for p in pk['procs'][:8]]}
    nat = {}
    for x in rows:
        for p in x['procs']:
            m = re.search(r'/out/(\w+)-[0-9a-f]{16}', p['cmd'])
            if m:
                k = ('tsan ' if '/tsan/' in p['cmd'] else '') + m.group(1)
                nat[k] = max(nat.get(k, 0), round(p['pss'] / 2**20, 2))
    e['nativePeakPssGiB'] = nat
    try:
        log = open(f'{D}/{tag}.log').read()
        e['steps'] = {m[0]: int(m[1]) for m in re.findall(r'^== (.+?) \(at (\d+) s\)', log, re.M)}
        e['ci'] = re.search(r'CI (OK|FAILED)[^\n]*', log).group(0) if 'CI ' in log else None
    except OSError: pass
    out[tag] = e
print(json.dumps(out, indent=1))
