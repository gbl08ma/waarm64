#!/usr/bin/env bash
# drive.sh <first> <last>: rounds, each capped like ci.sh (11G) and bounded at 15 min.
cd "$(dirname "$0")"
for ((i=$1;i<=$2;i++)); do
  t0=$SECONDS
  systemd-run --user --scope -q -p MemoryMax=${CAP:-11G} -p MemorySwapMax=0 -- timeout 900 ./round.sh "$PWD/r$i"; rc=$?
  b=$(cat r$i/*.log | grep -cE "did not close in 20 s"); f=$(grep -hE "^ℹ fail" r$i/js.log r$i/extra.log 2>/dev/null | tr '\n' ' ')
  ok=$(grep -hE "✖ the page says what's wrong" r$i/*.log | head -1)
  echo "round $i rc=$rc $((SECONDS-t0))s closeNotes=$b $f stall=${ok:+yes}" | tee -a rounds.txt
  if [ "$b" = 0 ] && [ -z "$ok" ]; then rm -f r$i/pw-*.log; fi
done
echo DONE
