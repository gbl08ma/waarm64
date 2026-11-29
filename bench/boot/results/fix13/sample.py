#!/usr/bin/env python3
# Samples a cgroup's memory (memory.current, memory.stat's anon/file/shmem) and its processes' RSS/PSS every N s.
# usage: sample.py <cgroup dir> <out.jsonl> [interval]
import json, os, sys, time
cg, out = sys.argv[1], sys.argv[2]
iv = float(sys.argv[3]) if len(sys.argv) > 3 else 1.0
t0 = time.monotonic()
def procs(d):
    pids = []
    for root, dirs, files in os.walk(d):
        try:
            with open(os.path.join(root, 'cgroup.procs')) as f: pids += [int(x) for x in f.read().split()]
        except OSError: pass
    return pids
def rd(p):
    try:
        with open(p) as f: return f.read()
    except OSError: return None
with open(out, 'w') as o:
    while os.path.isdir(cg):
        cur = rd(cg + '/memory.current'); peak = rd(cg + '/memory.peak'); st = rd(cg + '/memory.stat')
        if cur is None: break
        stat = {}
        for line in (st or '').splitlines():
            k, v = line.split()
            if k in ('anon', 'file', 'shmem', 'kernel', 'file_mapped'): stat[k] = int(v)
        ps = []
        info = {}
        for pid in procs(cg):
            st_ = rd(f'/proc/{pid}/stat'); c = rd(f'/proc/{pid}/cmdline')
            if st_ and c is not None: info[pid] = (int(st_.rsplit(')', 1)[1].split()[1]), c.replace('\0', ' '))
        def owner(pid):
            import re
            for _ in range(20):
                if pid not in info: return None
                m = re.search(r'(tests/[\w./-]+\.test\.ts|target/\S+/deps/[\w-]+|target/\S+/out/[\w-]+)', info[pid][1])
                if m: return m.group(1)
                pid = info[pid][0]
        for pid in procs(cg):
            r = rd(f'/proc/{pid}/smaps_rollup'); c = rd(f'/proc/{pid}/cmdline')
            if not r or c is None: continue
            m = {}
            for line in r.splitlines()[1:]:
                parts = line.split()
                if parts[0] in ('Rss:', 'Pss:', 'Pss_Anon:', 'Pss_Shmem:'): m[parts[0][:-1]] = int(parts[1])
            if m.get('Rss', 0) < 50000: continue
            ps.append({'pid': pid, 'rss': m.get('Rss'), 'pss': m.get('Pss'), 'pssShmem': m.get('Pss_Shmem'), 'cmd': c.replace('\0', ' ')[:120], 'owner': owner(pid)})
        ps.sort(key=lambda p: -p['pss'])
        o.write(json.dumps({'t': round(time.monotonic() - t0, 1), 'cur': int(cur), 'peak': int(peak or 0), **stat, 'procs': ps[:15]}) + '\n'); o.flush()
        time.sleep(iv)
