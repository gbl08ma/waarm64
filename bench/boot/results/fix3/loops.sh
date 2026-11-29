#!/usr/bin/env bash
# loops.sh <copies> <n>: loop.ts copies at once, each with its protocol log (kept only on a stall).
cd ~/Development/waarm64
for ((c=0;c<$1;c++)); do
  ( DEBUG=pw:protocol,pw:browser,pw:error DEBUG_FILE=$PWD/bench/boot/results/fix3/loop-$c.pw.log timeout 1500 node --disable-warning=ExperimentalWarning bench/boot/results/fix3/loop.ts $2 > bench/boot/results/fix3/loop-$c.out 2>&1; echo "copy $c rc=$?" >> bench/boot/results/fix3/loops.txt ) &
done
wait; echo DONE >> bench/boot/results/fix3/loops.txt
