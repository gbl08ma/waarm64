#!/usr/bin/env bash
# round.sh <dir>: ci.sh's JS step (every test file, one shared dev server) beside the native image tests, with the
# protocol log kept for tests/browser.test.ts (FIX loop 3, #286).
dir=$1; mkdir -p "$dir"; cd ~/Development/waarm64
export WAARM64_LONG_TESTS=1 WAARM64_DISTROS=${WAARM64_DISTROS-alpine}
native() {
  cargo test -q --release --test boot -- --ignored
  scripts/tsan.sh
  for t in kvm_unit_tests litmus ltp firmware gpu_guest snd_guest usb_guest; do cargo test -q --release --test $t -- --ignored; done
  cargo test -q --release --test distros -- --ignored alpine
}
native > "$dir/native.log" 2>&1 &
np=$!
if [ -n "$EXTRA" ]; then FIX3_DIR=$dir NODE_OPTIONS="--import=$PWD/bench/boot/results/fix3/preload.mjs" node --disable-warning=ExperimentalWarning --test --test-timeout=600000 --test-reporter=spec tests/browser.test.ts > "$dir/extra.log" 2>&1 & fi
FIX3_DIR=$dir NODE_OPTIONS="--import=$PWD/bench/boot/results/fix3/preload.mjs" node --disable-warning=ExperimentalWarning --test --test-global-setup=./tests/dev-server.ts --test-timeout=600000 --test-reporter=spec 'tests/**/*.test.ts' > "$dir/js.log" 2>&1
echo "js rc=$?" >> "$dir/js.log"
wait $np; echo "native rc=$?" >> "$dir/native.log"
