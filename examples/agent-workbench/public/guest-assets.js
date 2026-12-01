import { guestPackages } from "./guest-packages.js";

async function install(run, artifact, installScript) {
  const root = "/usr/local/lib/rvm";
  const target = root + "/" + artifact.sha256;
  const shell = (command, args, options = {}) =>
    run("/bin/sh", ["-ec", command, "rvm-installer", ...args], {
      user: "root",
      env: {
        PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
        HOME: "/root",
        LC_ALL: "C",
      },
      ...options,
    });
  if (
    (await shell('if test -f "$1/installed"; then printf ready; fi', [
      target,
    ])) === "ready"
  )
    return;
  const url = new URL("./guest-packages/" + artifact.name, import.meta.url);
  const response = await fetch(url);
  if (!response.ok)
    throw Error("Cannot fetch verified guest package: " + artifact.name);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const sha = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  if (bytes.length !== artifact.bytes || sha !== artifact.sha256)
    throw Error("Guest package integrity mismatch: " + artifact.name);
  // Publish a complete, root-owned tree atomically. Concurrent installations
  // stage independently, then converge on the identical content-addressed tree.
  await shell(
    `
    umask 022
    mkdir -p /usr/local/bin "$1"
    stage=$(mktemp -d "$1/.install.XXXXXX")
    trap 'rm -rf "$stage"' EXIT
    cat > "$stage/archive"
    cd "$stage"
    printf '%s  archive\\n' "$3" | sha256sum -c - >/dev/null
    ${installScript.unpack}
    rm archive
    chmod 0755 "$stage"
    cd "$1"
    if ! mv -T -- "$stage" "$2" 2>/dev/null; then test -d "$2"; fi
    ${installScript.link}
    touch "$2/installed"
  `,
    [root, target, artifact.sha256],
    { input: bytes },
  );
}

export async function ensureNpx(run) {
  await install(run, guestPackages.npm, {
    unpack: "tar -xzf archive",
    link: 'ln -sfn "$2/package/bin/npm-cli.js" /usr/local/bin/npm; ln -sfn "$2/package/bin/npx-cli.js" /usr/local/bin/npx',
  });
}

export async function ensureWireguard(run) {
  for (const [artifact, bin] of [
    [guestPackages.wg, "wg"],
    [guestPackages.wgGo, "wireguard-go"],
  ]) {
    await install(run, artifact, {
      unpack: "dpkg-deb -x archive .",
      link: 'ln -sfn "$2/usr/bin/' + bin + '" /usr/local/bin/' + bin,
    });
  }
}
