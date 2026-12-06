#!/bin/sh
set -eu
dir=$(dirname "$0")
out=${1:-"$dir/rolling.wasm"}
rustc --edition=2021 --crate-type=cdylib --target=wasm32-unknown-unknown \
  -C opt-level=3 -C panic=abort -C strip=symbols "$dir/rolling.rs" -o "$out"
