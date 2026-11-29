#!/usr/bin/env python3
"""PERF loop 115: a session's early-tier tallies and the counters they're read against.
python3 report.py <jit.jsonl.gz> [--json out.json]
The last line of the JIT log is the session's totals summed over the vCPUs; `jit.diag[80:112]` are diag.patch's
`jit::ed` words (core/src/tally.rs EW). KEYS_LIVE and EARLY_BYTES are the cache's gauges (table 0's)."""
import gzip, json, sys

NAMES = ['queued', 'blocks', 'modules', 'bytes', 'emitNs', 'planNs', 'installNs', 'installs', 'fires', 'firedSteps',
         'partialSteps', 'redirects', 'quiets', 'toNormal', 'noInfo', 'selfLoops', 'refused', 'insns', 'waits',
         'jcGiven', 'epochLost', 'keysLive', 'earlyBytes', 'normalEmitNs', 'normalInstallNs', 'normalInstalls',
         'scans']
path = sys.argv[1]
with gzip.open(path, 'rt') if path.endswith('.gz') else open(path) as f:
    last = [l for l in f if l.strip()][-1]
r = json.loads(last)
j = r['jit']
d = dict(zip(NAMES, j['diag'][80:80 + len(NAMES)]))
early_steps = d['firedSteps'] + d['partialSteps']
out = {
    'steps': r['steps'], 'jitSteps': j['steps'], 'decSteps': j['decSteps'], 'dispatches': j['dispatches'],
    'modules': j['modules'], 'bytes': j['bytes'], 'blocks': j['regionBlocks'], 'emitNs': j['emitNs'],
    'planNs': j['planNs'], 'compileNs': j['compileNs'], 'flushes': j['flushes'], 'prunes': j['prunes'],
    'tierUps': j['tierUps'], 'cw': r.get('cw', {}), 'early': d, 'earlySteps': early_steps,
    'normalSteps': j['steps'] - early_steps,
}
for k, v in out.items():
    if k != 'early':
        print(f'{k:12} {v}')
for k, v in d.items():
    print(f'early.{k:16} {v:,}')
b = max(d['blocks'], 1)
print(f"early steps {early_steps:,} ({early_steps / r['steps']:.2%} of the session), "
      f"{early_steps / max(d['insns'], 1):.0f} a compiled instruction, "
      f"{early_steps / b / max(d['insns'] / b, 1):.0f} entries a block")
print(f"per early block: emit {d['emitNs'] / b / 1e3:.2f} us, plan {d['planNs'] / b / 1e3:.2f} us, "
      f"wasm {d['bytes'] / b:.0f} B, {d['insns'] / b:.2f} instructions; per early module: {d['blocks'] / max(d['modules'], 1):.1f} "
      f"blocks, a table's install {d['installNs'] / max(d['installs'], 1) / 1e3:.0f} us "
      f"(normal {d['normalInstallNs'] / max(d['normalInstalls'], 1) / 1e3:.0f} us)")
if '--json' in sys.argv:
    json.dump(out, open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
