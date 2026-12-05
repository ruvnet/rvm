#!/usr/bin/env bash
# Build on Debian 13 ARM64, or use Cargo target-specific cross settings.
set -euo pipefail
cd "$(dirname "$0")/.."
rev=48b359f59fb58b7d679594d42dadaa205fd2e62c
out=public/mcpfs
mkdir -p .cache "$out"
stage=$(mktemp -d .cache/mcpfs.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
if [[ -z ${MCPFS_SOURCE:-} ]]; then
  git init -q "$stage/source"
  git -C "$stage/source" fetch -q --depth=1 https://github.com/openai/mcpfs.git "$rev"
  git -C "$stage/source" checkout -q --detach FETCH_HEAD
  MCPFS_SOURCE="$stage/source"
fi
test "$(git -C "$MCPFS_SOURCE" rev-parse HEAD)" = "$rev"
git -C "$MCPFS_SOURCE" diff --quiet HEAD --
target=aarch64-unknown-linux-gnu
CARGO_PROFILE_RELEASE_STRIP=symbols cargo build --manifest-path "$MCPFS_SOURCE/Cargo.toml" --target "$target" --locked --release -p mcpfs-fusefs
binary="${CARGO_TARGET_DIR:-$MCPFS_SOURCE/target}/$target/release/mcpfs-fusefs"
cargo rustc --manifest-path mcpfs/Cargo.toml --target wasm32-wasip1 --release --locked --bin fixture -- -C link-arg=--max-memory=16777216
cargo build --manifest-path mcpfs/Cargo.toml --target "$target" --release --locked --bin rvm-mcp-wasi --bin rvm-mcp-verify --bin rvm-mcp-agent
pilot_target=${CARGO_TARGET_DIR:-mcpfs/target}
readelf -h "$binary" | grep -q 'Machine:.*AArch64'
curl -fsSL --retry 2 https://deb.debian.org/debian/pool/main/f/fuse3/fuse3_3.17.2-3_arm64.deb -o "$stage/fuse.deb"
echo "713b5cb7d1a035a14d8267446796f4de02805381d657c2130cad25769b86894e  $stage/fuse.deb" | sha256sum -c -
dpkg-deb -x "$stage/fuse.deb" "$stage/debian"
mkdir -p "$stage/files"
install -m755 "$binary" "$stage/files/mcpfs-fusefs"
install -m755 "$stage/debian/usr/bin/fusermount3" "$stage/files/"
install -m755 "$pilot_target/$target/release/rvm-mcp-wasi" "$pilot_target/$target/release/rvm-mcp-verify" "$pilot_target/$target/release/rvm-mcp-agent" "$stage/files/"
install -m644 "$pilot_target/wasm32-wasip1/release/fixture.wasm" "$MCPFS_SOURCE/LICENSE" "$MCPFS_SOURCE/NOTICE" "$stage/files/"
wasm_sha=$(sha256sum "$stage/files/fixture.wasm" | cut -d' ' -f1)
install -m644 "$stage/debian/usr/share/doc/fuse3/copyright" "$stage/files/fuse3-copyright"
(cd "$stage/files" && sha256sum ./mcpfs-fusefs ./rvm-mcp-* ./fixture.wasm ./fusermount3 > SHA256SUMS)
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$stage/files" -cf - . | gzip -n > "$stage/bundle.gz"
sha=$(sha256sum "$stage/bundle.gz" | cut -d' ' -f1)
size=$(wc -c < "$stage/bundle.gz")
mv "$stage/bundle.gz" "$out/$sha.tar.gz"
printf '{"runtime":"rust-wasmi-wasip1","revision":"%s","sha256":"%s","bytes":%s,"wasmSha256":"%s"}\n' "$rev" "$sha" "$size" "$wasm_sha" > "$stage/manifest.json"
mv "$stage/manifest.json" "$out/manifest.json"
