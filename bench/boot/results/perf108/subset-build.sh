#!/bin/bash
# PERF loop 108: 27 page files with no in-page import (by grep), a dev server a file (dev) or the preview server over a
# build (build). The build arm needed a temporary line at the top of tools/serve.ts startServer, not committed:
#   if (root === ROOT && !dev && process.env.WAARM64_PERF108_DIST) root = process.env.WAARM64_PERF108_DIST;
# and DIST a writeDist copy (vulkan: false, hostAgent: true, intro: false) with a link `target` -> the repo's target/.
#   DIST=<dir> bench/boot/results/perf108/subset-build.sh dev|build <round>   (under an 11G memory cap)
cd "$(dirname "$0")/../../../.."
F="tests/page-osk.test.ts tests/page-local.test.ts tests/page-pointers.test.ts tests/page-connections.test.ts tests/page-intro-guest.test.ts tests/page-save.test.ts tests/page-statusbar.test.ts tests/page-machine.test.ts tests/page-net-buttons.test.ts tests/page-console.test.ts tests/page-cursor.test.ts tests/page-copy-edit.test.ts tests/page-about.test.ts tests/audio-browser.test.ts tests/page-ram.test.ts tests/page-network.test.ts tests/page-spill.test.ts tests/tailnet-idb-browser.test.ts tests/page-template.test.ts tests/page-usb-guest.test.ts tests/page-usb-gamepad.test.ts tests/page-disk.test.ts tests/page-clock.test.ts tests/page-agent.test.ts tests/page-demos-guest.test.ts tests/page-debian.test.ts tests/page-power.test.ts"
[ "$1" = build ] && export WAARM64_PERF108_DIST=$DIST
s=$(date +%s.%N)
node --disable-warning=ExperimentalWarning --test --test-timeout=600000 --test-reporter=./tools/test-timings.ts --test-reporter-destination=bench/results/local/perf108-subset-$1-$2.json --test-reporter=spec --test-reporter-destination=bench/results/local/perf108-subset-$1-$2.log $F
rc=$?
cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
echo "$1 round $2: rc $rc wall $(echo "$(date +%s.%N) - $s" | bc) s, peak $(( $(cat $cg/memory.peak) / 1048576 )) MiB"
