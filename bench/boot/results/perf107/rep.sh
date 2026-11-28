#!/usr/bin/env bash
# rep.sh <tag> <iterations> <parallel> <file> <pattern> [per-run timeout]  (PERF loop 107; DBG=1: Playwright protocol logs, FAILRE: output that also fails a run)
# Runs one test repeatedly, P at a time; writes pass/fail per run to runs/<tag>.txt, failures' output to runs/<tag>-fail-N.log
S=${OUT:-$(cd "$(dirname "$0")" && pwd)/runs}; mkdir -p "$S"
tag=$1 n=$2 p=$3 file=$4 pat=$5 to=${6:-120}
cd "$(dirname "$0")/../../../.."
: > $S/$tag.txt
one() {
  local i=$1 t0=$SECONDS out
  local dbg=$S/$tag-dbg-$i.log
  out=$(${DBG:+env DEBUG=pw:protocol,pw:browser DEBUG_FILE=$dbg} timeout $to node --disable-warning=ExperimentalWarning --test --test-name-pattern="$pat" "$file" 2>&1); rc=$?
  if [ $rc = 0 ] && grep -q "^ℹ pass 1" <<<"$out" && ! { [ -n "$FAILRE" ] && grep -qE "$FAILRE" <<<"$out"; }; then echo "$i pass $((SECONDS-t0))" >> $S/$tag.txt; rm -f $dbg
  else echo "$i FAIL rc=$rc $((SECONDS-t0))" >> $S/$tag.txt; printf '%s\n' "$out" > $S/$tag-fail-$i.log; fi
}
for ((i=0;i<n;i++)); do
  one $i &
  while (( $(jobs -rp | wc -l) >= p )); do wait -n; done
done
wait
echo "$tag: $(grep -c pass $S/$tag.txt) pass, $(grep -c FAIL $S/$tag.txt) fail"
