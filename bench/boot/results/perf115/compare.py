#!/usr/bin/env python3
"""PERF loop 115: the base and early sessions side by side, each step's cost by kind of code.
python3 compare.py <base-dir> <early-dir> [--json out.json]
Each dir as bench/gpu/ab-mac.sh leaves it, plus `attr.json` (prof-attr.mjs.txt --incl --json over its vCPU isolate
logs). A tick's length is its isolate's: the ticks' span over their count (~1.5 ms under --prof here)."""
import gzip, json, sys


def load(d):
    a = json.load(open(f'{d}/attr.json'))
    with gzip.open(f'{d}/jit.jsonl.gz', 'rt') as f:
        last = json.loads([l for l in f if l.strip()][-1])
    vc = [l for l in a['logs'] if l['guest'] >= 100]
    tick = sum(l['spanUs'] for l in vc) / sum(l['ticks'] for l in vc) * 1e-6
    cat = a['categories']
    s = lambda pred: sum(v for k, v in cat.items() if pred(k)) * tick
    j = last['jit']
    dg = j['diag'][80:112]
    early_steps = dg[9] + dg[10]
    incl = {k: v['ticks'] * tick for k, v in a['inclusive'].items()}
    nat = {k: v * tick for k, v in a['nativeBy'].items()}
    return {
        'tick_ms': tick * 1e3,
        'busy_s': a['busy'] * tick,
        'steps': last['steps'], 'decSteps': j['decSteps'], 'jitSteps': j['steps'], 'earlySteps': early_steps,
        'normalSteps': j['steps'] - early_steps, 'dispatches': j['dispatches'],
        'interp_s': s(lambda k: k == 'core: block interpreter'),
        'early_s': s(lambda k: k.startswith('early code')),
        'early_entry_s': s(lambda k: k.startswith('early code: entry')),
        'early_incl_s': incl.get('an early function on the stack (any frame)', 0),
        'normal_s': s(lambda k: k.startswith('guest code')),
        'normal_entry_s': s(lambda k: k.startswith('guest code: entry')),
        'normal_user_s': s(lambda k: k.startswith('guest code') and 'user' in k),
        'normal_kernel_s': s(lambda k: k.startswith('guest code') and 'kernel' in k),
        'liftoff_s': s(lambda k: k.startswith('guest code: body') and 'liftoff' in k),
        'dispatcher_s': s(lambda k: k == 'core: dispatcher, Jit::miss, xmiss'),
        'compile_s': s(lambda k: k == 'core: compile, install, sync'),
        'helpers_s': incl.get('any helper export (jit_exec_*)', 0),
        'jit_hot_s': incl.get('jit_hot (hot words reaching 0)', 0),
        'v8_from_wasm_s': nat.get('the dispatcher (jit::steps)', 0) + nat.get('a guest function', 0)
        + nat.get('an early function', 0),
        'v8_under_early_s': nat.get('an early function', 0),
        'v8_installs_s': nat.get('jit-host.ts (installs)', 0),
        'native_other_s': nat.get('other', 0),
        'created': a['created'], 'createdBytes': a['createdBytes'],
        'modules': j['modules'], 'bytes': j['bytes'], 'emitNs': j['emitNs'], 'planNs': j['planNs'],
        'compileNs': j['compileNs'], 'cw': last.get('cw', {}), 'flushes': j['flushes'], 'prunes': j['prunes'],
        'dg': dg,
    }


b, e = load(sys.argv[1]), load(sys.argv[2])
ns = lambda sec, n: sec / max(n, 1) * 1e9
rows = [
    ('tick ms', b['tick_ms'], e['tick_ms']),
    ('busy vCPU s', b['busy_s'], e['busy_s']),
    ('session steps G', b['steps'] / 1e9, e['steps'] / 1e9),
    ('interpreted steps G', b['decSteps'] / 1e9, e['decSteps'] / 1e9),
    ('early steps G', b['earlySteps'] / 1e9, e['earlySteps'] / 1e9),
    ('normal compiled steps G', b['normalSteps'] / 1e9, e['normalSteps'] / 1e9),
    ('interpreter s', b['interp_s'], e['interp_s']),
    ('  ns an interpreted step', ns(b['interp_s'], b['decSteps']), ns(e['interp_s'], e['decSteps'])),
    ('early code s (pc)', b['early_s'], e['early_s']),
    ('  of it at the first instruction s', b['early_entry_s'], e['early_entry_s']),
    ('  ns an early step (pc)', 0, ns(e['early_s'], e['earlySteps'])),
    ('early on the stack s (inclusive)', b['early_incl_s'], e['early_incl_s']),
    ('  ns an early step (inclusive)', 0, ns(e['early_incl_s'], e['earlySteps'])),
    ('normal compiled code s (pc)', b['normal_s'], e['normal_s']),
    ('  ns a normal compiled step', ns(b['normal_s'], b['normalSteps']), ns(e['normal_s'], e['normalSteps'])),
    ('  entries s', b['normal_entry_s'], e['normal_entry_s']),
    ('  user s / kernel s', f"{b['normal_user_s']:.1f} / {b['normal_kernel_s']:.1f}",
     f"{e['normal_user_s']:.1f} / {e['normal_kernel_s']:.1f}"),
    ('  Liftoff bodies s', b['liftoff_s'], e['liftoff_s']),
    ('dispatcher s', b['dispatcher_s'], e['dispatcher_s']),
    ('  ns a dispatch', ns(b['dispatcher_s'], b['dispatches']), ns(e['dispatcher_s'], e['dispatches'])),
    ('dispatches M', b['dispatches'] / 1e6, e['dispatches'] / 1e6),
    ('helpers s (inclusive)', b['helpers_s'], e['helpers_s']),
    ('core compile, install, sync s', b['compile_s'], e['compile_s']),
    ('jit_hot s (inclusive)', b['jit_hot_s'], e['jit_hot_s']),
    ('V8 runtime from wasm s (lazy compile, tier-up, interrupts)', b['v8_from_wasm_s'], e['v8_from_wasm_s']),
    ('  under an early function s', b['v8_under_early_s'], e['v8_under_early_s']),
    ('V8 under the installs s', b['v8_installs_s'], e['v8_installs_s']),
    ('native, other s', b['native_other_s'], e['native_other_s']),
    ('modules', b['modules'], e['modules']),
    ('wasm MB', b['bytes'] / 1e6, e['bytes'] / 1e6),
    ('emitNs s / planNs s / compileNs s', f"{b['emitNs']/1e9:.2f} / {b['planNs']/1e9:.2f} / {b['compileNs']/1e9:.2f}",
     f"{e['emitNs']/1e9:.2f} / {e['planNs']/1e9:.2f} / {e['compileNs']/1e9:.2f}"),
    ('compile worker busy s / modules', f"{b['cw'].get('busyMs', 0)/1e3:.2f} / {b['cw'].get('compiled')}",
     f"{e['cw'].get('busyMs', 0)/1e3:.2f} / {e['cw'].get('compiled')}"),
    ('flushes / prunes', f"{b['flushes']} / {b['prunes']}", f"{e['flushes']} / {e['prunes']}"),
    ('code created (vCPU isolates)', json.dumps(b['created']), json.dumps(e['created'])),
]
for name, x, y in rows:
    f = lambda v: f'{v:,.3f}' if isinstance(v, float) else str(v)
    print(f'{name:60} {f(x):>24} {f(y):>24}')
if '--json' in sys.argv:
    json.dump({'base': b, 'early': e}, open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
