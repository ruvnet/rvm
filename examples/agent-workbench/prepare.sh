#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
command -v mkfs.erofs >/dev/null || { echo "Install erofs-utils first." >&2; exit 1; }
mkdir -p .cache/packs .cache/images
stage=$(mktemp -d .cache/build.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
chmod 755 "$stage"
mkdir -p "$stage/bin" "$stage/codex"
npm ci --prefix guest --cpu=arm64 --os=linux --libc=glibc --ignore-scripts --no-audit
cp -a guest/node_modules "$stage/"
pack() {
  npm pack "$1" --pack-destination .cache/packs --silent >/dev/null
}
pack node-linux-arm64@22.16.0
pack @openai/codex@0.172.0-linux-arm64
pack @anthropic-ai/claude-code-linux-arm64@2.1.333
pack @github/copilot-linux-arm64@1.0.112
(cd .cache/packs && sha256sum -c ../../guest/archives.sha256)
tar xzf .cache/packs/node-linux-arm64-22.16.0.tgz -C "$stage/bin" --strip-components=2 package/bin/node
tar xzf .cache/packs/openai-codex-0.172.0-linux-arm64.tgz -C "$stage/codex" --strip-components=3 package/vendor/aarch64-unknown-linux-musl
tar xzf .cache/packs/anthropic-ai-claude-code-linux-arm64-2.1.333.tgz -C "$stage/bin" --strip-components=1 package/claude
tar xzf .cache/packs/github-copilot-linux-arm64-1.0.112.tgz -C "$stage/bin" --strip-components=1 package/copilot
ln -s ../codex/bin/codex "$stage/bin/codex"
ln -s ../node_modules/ruflo/bin/ruflo.js "$stage/bin/ruflo"
cp probe.mjs "$stage/"
# Compressed EROFS reads can require noncontiguous kernel mappings for ELF pages.
# Keep this disk uncompressed and let HTTP range requests load it on demand.
mkfs.erofs --all-root "$stage.erofs" "$stage" >/dev/null
mv "$stage.erofs" .cache/images/tools.erofs
node --input-type=module -e 'import {fetchDistro} from "unkernel/node"; import {copyFile} from "node:fs/promises"; await copyFile(await fetchDistro("debian"), ".cache/images/debian.tmp")'
mv .cache/images/debian.tmp .cache/images/debian.erofs
