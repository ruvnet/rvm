#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .cache/edge
scratch=$(mktemp -d .cache/profile.XXXXXXXX)
export RVM_TRACE="$PWD/$scratch/ranges.ndjson" RVM_PHASE="$PWD/$scratch/phase"
export PORT=4279
node --import ./cloudflare/profile-hook.mjs server.mjs >"$scratch/server.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; rm -rf "$scratch"' EXIT
for i in {1..50}; do
  kill -0 "$pid"
  if curl -fsS "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then break; fi
  sleep .2
done
RUNS=1 node cloudflare/bench.mjs "http://127.0.0.1:$PORT"
node cloudflare/profile-clients.mjs "http://127.0.0.1:$PORT"
node cloudflare/build.mjs "$RVM_TRACE"
