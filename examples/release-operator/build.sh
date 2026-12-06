#!/bin/sh
set -eu
cd "$(dirname "$0")"
rustc --edition=2021 --crate-type=cdylib --target=wasm32-unknown-unknown -C opt-level=s -C panic=abort -C strip=symbols policy.rs -o policy.wasm
