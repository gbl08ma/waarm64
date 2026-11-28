#!/bin/bash
# PERF loop 108: 21 page files with in-page imports, a dev server a file (dev) or one for the run (shared: what
# tests/dev-server.ts now gives scripts/ci.sh; the measured arm was an equivalent ad-hoc server, warmed first, ~3 s).
#   bench/boot/results/perf108/subset-shared.sh dev|shared <round>   (under an 11G memory cap)
cd "$(dirname "$0")/../../../.."
F="tests/page-domains.test.ts tests/page-snapshot.test.ts tests/page-run.test.ts tests/page-template-first.test.ts tests/page-clipboard-ui.test.ts tests/page-home-levels.test.ts tests/page-layout.test.ts tests/page-surface.test.ts tests/page-snapshot-stage.test.ts tests/page-open.test.ts tests/page-resize.test.ts tests/page-overrides.test.ts tests/page-file-disk.test.ts tests/chunked.test.ts tests/page-unrestorable.test.ts tests/page-usb.test.ts tests/page-folders.test.ts tests/page-disks.test.ts tests/page-definitions.test.ts tests/page-ask.test.ts tests/storage-full.test.ts"
setup=(); [ "$1" = shared ] && setup=(--test-global-setup=./tests/dev-server.ts)
s=$(date +%s.%N)
node --disable-warning=ExperimentalWarning --test "${setup[@]}" --test-timeout=600000 --test-reporter=./tools/test-timings.ts --test-reporter-destination=bench/results/local/perf108-subset2-$1-$2.json --test-reporter=spec --test-reporter-destination=bench/results/local/perf108-subset2-$1-$2.log $F
rc=$?
cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
echo "$1 round $2: rc $rc wall $(echo "$(date +%s.%N) - $s" | bc) s, peak $(( $(cat $cg/memory.peak) / 1048576 )) MiB"
