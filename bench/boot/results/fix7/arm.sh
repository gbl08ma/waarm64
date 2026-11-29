#!/bin/sh
# arm.sh <name> <secs>: four image404.ts loops beside four busy loops; each copy's tail in $OUT/<name>-<i>.txt
cd ~/Development/waarm64
for i in 1 2 3 4; do timeout $(($2 + 20)) sh -c 'while :; do :; done' & done
for i in 1 2 3 4; do systemd-run --user --scope -q -p MemoryMax=3G -p MemorySwapMax=0 -- timeout $(($2 + 60)) env N=100000 SECS=$2 node bench/boot/results/fix7/image404.ts > $OUT/$1-$i.txt 2>&1 & done
wait
for f in $OUT/$1-?.txt; do tail -1 $f; done
