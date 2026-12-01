#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CLOUDFLARE_ACCOUNT_ID:?Set the deployment account ID}"
: "${CLOUDFLARE_API_TOKEN:?Set the Workers deployment token}"
: "${AWS_ACCESS_KEY_ID:?Set an R2 access key scoped to this bucket}"
: "${AWS_SECRET_ACCESS_KEY:?Set its R2 secret}"
test -s .cache/edge/files.json && test -s cloudflare/assets.json || { echo "Build the release with bash cloudflare/profile.sh first." >&2; exit 1; }
export AWS_DEFAULT_REGION=auto
endpoint="https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com"
# Upload immutable objects first. Deploying the manifest switches releases.
while IFS=$'\t' read -r sha file; do
  if ! aws --endpoint-url "$endpoint" s3api head-object --bucket rvm-agent-workbench --key "objects/$sha" >/dev/null 2>&1; then
    aws --endpoint-url "$endpoint" s3 cp "$file" "s3://rvm-agent-workbench/objects/$sha" --only-show-errors
  fi
done < <(node --input-type=module -e 'import fs from "node:fs"; for (const [sha,file] of Object.entries(JSON.parse(fs.readFileSync(".cache/edge/files.json")))) console.log(sha+"\t"+file)')
# Keep the release index so open tabs can resolve their modules after an update.
node --input-type=module -e 'import fs from "node:fs";for(const [key,file] of Object.entries(JSON.parse(fs.readFileSync(".cache/edge/ui-upload.json")))) if(key.startsWith("ui-releases/")) console.log(key+"\t"+file)' |
  while IFS=$'\t' read -r key file; do
    aws --endpoint-url "$endpoint" s3 cp "$file" "s3://rvm-agent-workbench/$key" --only-show-errors
  done
# EMBED_ORIGIN (space/comma list of origins allowed to frame / and /bridge) is optional.
# The FIRST entry is the only origin the bridge talks to unless BRIDGE_PARENT is set.
npx --yes wrangler@4.169.1 deploy --config cloudflare/wrangler.jsonc ${EMBED_ORIGIN:+--var "EMBED_ORIGIN:$EMBED_ORIGIN"} ${BRIDGE_PARENT:+--var "BRIDGE_PARENT:$BRIDGE_PARENT"}
