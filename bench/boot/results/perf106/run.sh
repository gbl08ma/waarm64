#!/usr/bin/env bash
# PERF loop 106's runs: loads.ts per arm and guest; base = web/ at 5dc048d0 (web.patch, today's web/ against it, taken
# out), new = today's tree. Usage: run.sh <arm> <guest> <outdir> <tag>
set -uo pipefail
cd /home/gabriel.guest/Development/waarm64
arm=$1; guest=$2; out=$3; tag=$4
patch=bench/boot/results/perf106/web.patch
mkdir -p "$out"
trap 'git apply --check "$patch" 2>/dev/null && git apply "$patch"' EXIT
[ "$arm" = base ] && git apply -R "$patch"
GUEST=$guest LOADS=${LOADS:-8} systemd-run --user --scope -q -p MemoryMax=11G -p MemorySwapMax=0 -- timeout 560 \
  node bench/boot/results/perf106/loads.ts "$out/$guest-$arm-$tag.json" > "$out/$guest-$arm-$tag.log" 2>&1
echo "rc=$?"
