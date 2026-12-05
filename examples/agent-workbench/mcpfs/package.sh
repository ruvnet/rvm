#!/usr/bin/env bash
# Run natively on Debian 13 arm64, or provide a locked cross build from the same revision.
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
readelf -h "$binary" | grep -q 'Machine:.*AArch64'
curl -fsSL --retry 2 https://deb.debian.org/debian/pool/main/f/fuse3/fuse3_3.17.2-3_arm64.deb -o "$stage/fuse.deb"
echo "713b5cb7d1a035a14d8267446796f4de02805381d657c2130cad25769b86894e  $stage/fuse.deb" | sha256sum -c -
dpkg-deb -x "$stage/fuse.deb" "$stage/debian"
mkdir -p "$stage/files"
install -m755 "$binary" "$stage/files/mcpfs-fusefs"
install -m755 "$stage/debian/usr/bin/fusermount3" "$stage/files/"
install -m644 mcpfs/fixture.mjs mcpfs/verify.mjs "$MCPFS_SOURCE/LICENSE" "$MCPFS_SOURCE/NOTICE" "$stage/files/"
install -m644 "$stage/debian/usr/share/doc/fuse3/copyright" "$stage/files/fuse3-copyright"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$stage/files" -cf - . | gzip -n > "$stage/bundle.gz"
sha=$(sha256sum "$stage/bundle.gz" | cut -d' ' -f1)
size=$(wc -c < "$stage/bundle.gz")
mv "$stage/bundle.gz" "$out/$sha.tar.gz"
printf '{"revision":"%s","sha256":"%s","bytes":%s}\n' "$rev" "$sha" "$size" > "$stage/manifest.json"
mv "$stage/manifest.json" "$out/manifest.json"
