// Mounted only on explicit request. Every call captures the owning guest.
const root = "/usr/local/lib/rvm-mcpfs";
const mount = "/mnt/cognitum";
const env = { PATH: root + ":/opt/rvm/bin:/usr/local/bin:/usr/bin:/bin", TOKIO_WORKER_THREADS: "2", LC_ALL: "C" };
const revision = "48b359f59fb58b7d679594d42dadaa205fd2e62c";

async function exec(vm, file, args, options) {
  const result = await vm.exec(file, args, { env, ...options });
  if (result.exitCode !== 0)
    throw Error((result.stderr || result.stdout || file + " exited " + result.exitCode).slice(-1600));
  return result.stdout;
}
async function available(vm) {
  return Number((await exec(vm, "/bin/sh", ["-ec", "awk '/^MemAvailable:/ { print $2 }' /proc/meminfo"])).trim());
}

export async function mountFixture(vm) {
  const start = performance.now();
  const before = await available(vm);
  const base = new URL("./mcpfs/", import.meta.url);
  const manifest = await fetch(new URL("manifest.json", base));
  if (!manifest.ok) throw Error("The fixture package is unavailable in this release.");
  const { revision: rev, sha256, bytes, runtime, wasmSha256 } = await manifest.json();
  if (rev !== revision || runtime !== "rust-wasmi-wasip1" || !/^[a-f0-9]{64}$/.test(wasmSha256) || !/^[a-f0-9]{64}$/.test(sha256) ||
      !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 16 * 1024 * 1024)
    throw Error("Invalid MCPFS package manifest");
  const response = await fetch(new URL(sha256 + ".tar.gz", base));
  if (!response.ok) throw Error("MCPFS package download failed");
  const archive = new Uint8Array(await response.arrayBuffer());
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", archive));
  if (archive.length !== bytes || Array.from(hash, x => x.toString(16).padStart(2, "0")).join("") !== sha256)
    throw Error("MCPFS package integrity mismatch");
  // The parent is root owned. The setuid helper is available only to the guest user group.
  await exec(vm, "/bin/sh", ["-ec", `
    test -c /dev/fuse
    if test ! -e /etc/mtab && test ! -L /etc/mtab; then ln -s /proc/self/mounts /etc/mtab; fi
    ! mountpoint -q "$2" || exit 1
    if test -e "$2"; then test -d "$2" && test ! -L "$2" && test -z "$(ls -A "$2")" || exit 1; fi
    install -d -m 0700 -o user -g user "$2"
    install -d -m 0755 "$1"
    cd "$1"
    cat > bundle.tmp
    printf '%s  bundle.tmp\\n' "$3" | sha256sum -c - >/dev/null
    tar -xzf bundle.tmp --no-same-owner
    printf '%s  fixture.wasm\\n' "$4" | sha256sum -c - >/dev/null
    rm bundle.tmp
    chgrp user fusermount3
    chmod 4750 fusermount3
  `, "fixture", root, mount, sha256, wasmSha256], { user: "root", input: archive });
  const proc = await vm.spawn(root + "/mcpfs-fusefs",
    ["mount", "stdio://", mount, "--", root + "/rvm-mcp-wasi"], { env, pty: false });
  let errors = "";
  proc.stdout.cancel().catch(() => {});
  proc.stderr.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
    write(chunk) { errors = (errors + chunk).slice(-1500); },
  })).catch(() => {});
  const ended = proc.ended;
  let childPid;
  let closing;
  async function unmount() {
    await exec(vm, "/bin/sh", ["-ec", 'if mountpoint -q "$1"; then timeout -k 1 5 fusermount3 -u -- "$1"; fi', "fixture", mount]);
    let timer;
    try {
      const status = await Promise.race([ended, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("MCPFS teardown timed out")), 6000);
      })]);
      if (status.type !== "exit" || status.code !== 0) throw Error(errors || "MCPFS exited unexpectedly");
    } finally { clearTimeout(timer); }
    await exec(vm, "/bin/sh", ["-ec",
      '! mountpoint -q "$1" && test ! -e "/proc/$2" && { test -z "$3" || test ! -e "/proc/$3"; }',
      "fixture", mount, String(proc.pid), childPid || ""]);
    await proc.close();
  }
  function close() {
    closing ??= unmount().catch(error => { closing = undefined; throw error; });
    return closing;
  }
  try {
    await Promise.race([
      exec(vm, "/usr/bin/timeout", ["-k", "1", "30", "/bin/sh", "-ec",
        'until mountpoint -q "$1"; do sleep 0.1; done; test -x "$1/tools/read_episode"', "fixture", mount]),
      ended.then(() => { throw Error(errors || "MCPFS exited before mounting"); }),
    ]);
    childPid = (await exec(vm, "/bin/sh", ["-ec",
      'for f in /proc/"$1"/task/*/children; do for pid in $(cat "$f"); do if test "$(cat "/proc/$pid/comm")" = rvm-mcp-wasi; then echo "$pid"; fi; done; done',
      "fixture", String(proc.pid)])).trim();
    if (!/^[1-9][0-9]*$/.test(childPid)) throw Error("Cannot identify the fixture stdio process");
    const startupMs = performance.now() - start;
    const deltaAvailableKiB = before - await available(vm);
    return { close, startupMs, deltaAvailableKiB, bytes, sha256, wasmSha256,
      verify: async () => JSON.parse(await exec(vm, "/usr/bin/timeout",
        ["-k", "2", "240", root + "/rvm-mcp-verify"])),
    };
  } catch (e) {
    await close().catch(() => proc.close());
    throw Error(errors || e.message);
  }
}
