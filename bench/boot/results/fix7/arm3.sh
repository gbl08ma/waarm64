#!/bin/sh
# arm3.sh <label> [VAR=value...]: four repro3.ts copies (N=${N3:-60}) beside four busy loops; each copy's last line.
label=$1; shift
cd ~/Development/waarm64
for i in 1 2 3 4; do timeout 280 sh -c 'while :; do :; done' & done
for i in 1 2 3 4; do systemd-run --user --scope -q -p MemoryMax=2G -p MemorySwapMax=0 -- timeout 270 env N=${N3:-60} LABEL=$label "$@" node bench/boot/results/fix7/strand.ts > $OUT/$label-$i.txt 2>&1 & done
wait
cat $OUT/$label-?.txt | grep -v '^$'
