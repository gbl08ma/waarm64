#!/usr/bin/env bash
# one.sh <tag> <max s> <cmd...>: a command under a 6G cap in a named scope, sampled at 0.5 s; prints the scope's peak.
cd ~/Development/waarm64
D=${OUT:-bench/results/local/mem289}; mkdir -p $D; tag=$1; n=$2; shift 2; unit=m289-$tag
cg=/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/app.slice/$unit.scope
( for i in $(seq 200); do [ -d "$cg" ] && break; sleep 0.05; done; exec timeout $((n+30)) python3 bench/boot/results/fix13/sample.py "$cg" $D/$tag.jsonl 0.5 ) &
systemd-run --user --scope -q --unit=$unit -p MemoryMax=6G -p MemorySwapMax=0 -- timeout $n "$@" > $D/$tag.log 2>&1; rc=$?
wait
python3 - $D/$tag.jsonl $rc <<'P'
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
pk = max(rows, key=lambda r: r['cur'])
print(f"{sys.argv[1]}: rc {sys.argv[2]}, {rows[-1]['t']} s, max current {pk['cur']/2**30:.2f} GiB at {pk['t']} s (anon {pk['anon']/2**30:.2f}), memory.peak {rows[-1]['peak']/2**30:.2f}")
P
