// Each guest owns its installed package and at most one active FUSE mount.
const guests = new WeakMap();
const root = "/usr/local/lib/rvm-mcpfs";
const mount = "/mnt/cognitum";
const env = { PATH: root + ":/opt/rvm/bin:/usr/local/bin:/usr/bin:/bin", TOKIO_WORKER_THREADS: "2", LC_ALL: "C" };
const rootEnv = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" };
const revision = "48b359f59fb58b7d679594d42dadaa205fd2e62c";

async function exec(vm, file, args, options) {
  const result = await vm.exec(file, args, { env, ...options });
  if (result.exitCode !== 0)
    throw Error((result.stderr || result.stdout || file + " exited " + result.exitCode).slice(-1600));
  return result.stdout;
}

function rootShell(vm, command, args, input) {
  return exec(vm, "/bin/sh", ["-ec", command, "fixture", ...args], { user: "root", env: rootEnv, input });
}

async function install(vm) {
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
  const checksums = await rootShell(vm, `
    umask 022
    test ! -L "$1"
    install -d -m 0755 "$1"
    stage=$(mktemp -d "$1/.install.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    destination=$1
    cd "$stage"
    cat > bundle.tmp
    printf '%s  bundle.tmp\\n' "$2" | sha256sum -c - >/dev/null
    tar -xzf bundle.tmp --no-same-owner
    printf '%s  fixture.wasm\\n' "$3" | sha256sum -c - >/dev/null
    rm bundle.tmp
    chgrp user fusermount3
    chmod 4750 fusermount3
    set -- ./mcpfs-fusefs ./rvm-mcp-* ./fixture.wasm ./fusermount3
    if test -f SHA256SUMS; then
      for f in ./mcpfs-fusefs ./rvm-mcp-agent ./rvm-mcp-wasi ./rvm-mcp-verify ./fusermount3; do test -x "$f"; done
      expected=$(printf '%s\\n' "$@")
      listed=$(awk 'NF!=2 || length($1)!=64 || $1 !~ /^[0-9a-f]+$/ { exit 1 } { print $2 }' SHA256SUMS)
      test "$listed" = "$expected" || { echo "Incomplete package checksum list" >&2; exit 1; }
      cat SHA256SUMS
    else
      sha256sum "$@"
    fi
    for f in ./*; do mv -f -- "$f" "$destination/"; done
  `, [root, sha256, wasmSha256], archive);
  return { sha256, bytes, wasmSha256, checksums };
}

async function openFixture(vm, guest, ticket) {
  const start = performance.now();
  const before = Number((await rootShell(vm, `
    test -c /dev/fuse
    if test ! -e /etc/mtab && test ! -L /etc/mtab; then ln -s /proc/self/mounts /etc/mtab; fi
    awk -v p="$1" '$5==p { exit 1 }' /proc/self/mountinfo
    test ! -L "$1"
    if test -e "$1"; then test -d "$1" && test -z "$(ls -A "$1")" || exit 1; fi
    install -d -m 0700 -o user -g user "$1"
    awk '/^MemAvailable:/ { print $2 }' /proc/meminfo
  `, [mount])).trim());
  let packageReused = false;
  if (guest.installed) {
    // The expected file hashes came from the verified archive and are kept in
    // browser memory for this VM only. Repair missing or changed files on retry.
    const checked = await vm.exec("/bin/sh", ["-ec", 'cd "$1"; sha256sum --status -c -; test -u fusermount3; for f in mcpfs-fusefs rvm-mcp-* fusermount3; do test -x "$f"; done', "fixture", root],
      { user: "root", env: rootEnv, input: new TextEncoder().encode(guest.installed.checksums) });
    packageReused = checked.exitCode === 0;
  }
  if (!packageReused) guest.installed = await install(vm);
  const { bytes, sha256, wasmSha256 } = guest.installed;
  const generation = crypto.randomUUID();
  const proc = await vm.spawn(root + "/mcpfs-fusefs",
    ["mount", "stdio://", mount, "--", root + "/rvm-mcp-wasi"], { env, pty: false });
  let errors = "";
  proc.stdout.cancel().catch(() => {});
  proc.stderr.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
    write(chunk) { errors = (errors + chunk).slice(-1500); },
  })).catch(() => {});
  let exited = false;
  const ended = proc.ended.finally(() => { exited = true; });
  let mountId, childPid;

  async function unmount() {
    await exec(vm, "/bin/sh", ["-ec", `
      current=$(awk -v p="$1" '$5==p { print $1 }' /proc/self/mountinfo)
      if test -n "$current"; then
        test -z "$2" || test "$current" = "$2"
        timeout -k 1 5 fusermount3 -u -- "$1"
      fi
    `, "fixture", mount, mountId || ""]);
    let timer, status;
    try {
      status = await Promise.race([ended, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("MCPFS teardown timed out")), 6000);
      })]);
    } finally { clearTimeout(timer); }
    await rootShell(vm, `
      awk -v p="$1" '$5==p { exit 1 }' /proc/self/mountinfo && test ! -e "/proc/$2" && { test -z "$3" || test ! -e "/proc/$3"; } || exit 1
      if test -f "$4/current-generation" && test "$(cat "$4/current-generation")" = "$5"; then rm "$4/current-generation"; fi
    `, [mount, String(proc.pid), childPid || "", root, generation]);
    await proc.close();
    if (guest.current === ticket) guest.current = undefined;
    if (status.type !== "exit" || status.code !== 0) throw Error(errors || "MCPFS exited unexpectedly");
  }

  function close() {
    if (guest.current !== ticket) return Promise.resolve();
    ticket.closing ??= unmount().catch(error => {
      ticket.closing = undefined;
      throw error;
    });
    return ticket.closing;
  }

  try {
    const receipt = await Promise.race([
      exec(vm, "/usr/bin/timeout", ["-k", "1", "30", "/bin/sh", "-ec", `
        until mountpoint -q "$1"; do sleep 0.05; done
        test -x "$1/tools/read_episode"
        awk -v p="$1" '$5==p { print $1 }' /proc/self/mountinfo
        for f in /proc/"$2"/task/*/children; do
          for pid in $(cat "$f"); do if test "$(cat "/proc/$pid/comm")" = rvm-mcp-wasi; then echo "$pid"; fi; done
        done
        awk '/^MemAvailable:/ { print $2 }' /proc/meminfo
      `, "fixture", mount, String(proc.pid)]),
      ended.then(() => { throw Error(errors || "MCPFS exited before mounting"); }),
    ]);
    const lines = receipt.trim().split("\n");
    if (lines.length !== 3 || !lines.every(value => /^[1-9][0-9]*$/.test(value)))
      throw Error("Cannot identify the fixture mount and stdio process");
    [mountId, childPid] = lines;
    await rootShell(vm, `
      tmp=$(mktemp "$1/.generation.XXXXXXXX")
      trap 'rm -f -- "$tmp"' EXIT
      printf '%s\\n' "$2" > "$tmp"
      chmod 0644 "$tmp"
      mv -fT -- "$tmp" "$1/current-generation"
    `, [root, generation]);
    const startupMs = performance.now() - start;
    const deltaAvailableKiB = before - Number(lines[2]);
    ticket.expired = () => exited;
    ticket.close = close;
    const active = () => guest.current === ticket && !ticket.closing && !exited;
    return { close, generation, mountId, packageReused, startupMs, deltaAvailableKiB, bytes, sha256, wasmSha256,
      get active() { return active(); },
      async verify() {
        if (!active()) throw Error("The fixture mount is closed");
        const result = await exec(vm, "/usr/bin/timeout", ["-k", "2", "240", root + "/rvm-mcp-verify"]);
        if (!active()) throw Error("The fixture mount changed during verification");
        return JSON.parse(result);
      },
    };
  } catch (error) {
    await close().catch(() => proc.close());
    throw Error(errors || error.message);
  }
}

export function mountFixture(vm) {
  let guest = guests.get(vm);
  if (!guest) {
    guest = {};
    guests.set(vm, guest);
  }
  const current = guest.current;
  if (current?.closing) return current.closing.then(() => mountFixture(vm));
  if (current?.expired?.()) return current.close().catch(error => {
    if (guest.current === current) throw error;
  }).then(() => mountFixture(vm));
  if (current) return current.opening;
  const ticket = {};
  guest.current = ticket;
  ticket.opening = openFixture(vm, guest, ticket).catch(error => {
    if (guest.current === ticket) guest.current = undefined;
    throw error;
  });
  return ticket.opening;
}
