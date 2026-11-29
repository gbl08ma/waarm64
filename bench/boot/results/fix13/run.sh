#!/usr/bin/env bash
# run.sh <tag>: ci.sh under its 11G cap in a named scope, sampled at 1 s.
cd ~/Development/waarm64
D=${OUT:-bench/results/local/mem289}; mkdir -p $D; tag=$1; unit=ci289-$tag
cg=/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/app.slice/$unit.scope
( for i in $(seq 100); do [ -d "$cg" ] && break; sleep 0.1; done; exec timeout 1500 python3 bench/boot/results/fix13/sample.py "$cg" $D/$tag.jsonl 1 ) &
systemd-run --user --scope -q --unit=$unit -p MemoryMax=11G -p MemorySwapMax=0 -- timeout 1400 scripts/ci.sh > $D/$tag.log 2>&1
echo "ci rc=$?" >> $D/$tag.log
wait
