// A browser-local star of three independently booted kernels. The host carries
// only framed WireGuard UDP messages; private keys and TCP endpoints stay in Linux.
const topology = [
  { role: "leader", namespace: "rvm-swarm-leader", ip: "10.78.0.1" },
  { role: "worker-1", namespace: "rvm-swarm-w1", ip: "10.78.0.2" },
  { role: "worker-2", namespace: "rvm-swarm-w2", ip: "10.78.0.3" },
];
const keyPattern = /^[A-Za-z0-9+/]{43}=$/;
const lifetimes = new WeakMap();
function kernelLifetime(vm) {
  let lifetime = lifetimes.get(vm);
  if (!lifetime) {
    lifetime = { stopped: false };
    const ended = () => {
      lifetime.stopped = true;
    };
    vm.exited.then(ended, ended);
    lifetimes.set(vm, lifetime);
  }
  return lifetime;
}
async function asset(path) {
  const r = await fetch(new URL(path, import.meta.url));
  if (!r.ok)
    throw Error("Could not load the WireGuard transport (" + r.status + ")");
  return r.text();
}
// Wait for all mutating operations before attempting rollback of a partial mesh.
async function complete(operations) {
  const done = await Promise.allSettled(operations);
  const failed = done.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((r) => r.value);
}
async function ready(process) {
  const reader = process.stderr.getReader();
  const decoder = new TextDecoder();
  let timer;
  const read = async () => {
    let line = "";
    while (!line.includes("\n") && line.length < 512) {
      const { done, value } = await reader.read();
      if (done) break;
      line += decoder.decode(value, { stream: true });
    }
    if (line.trim() !== "ready")
      throw Error("WireGuard datagram relay did not bind its port");
  };
  try {
    await Promise.race([
      read(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("Timed out starting WireGuard datagram relay")),
          20000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // A quiet relay can run indefinitely; discard stderr after the ready line.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function sample(node, text) {
  const [handshakes, traffic] = text.trim().split(/\n\s*\n/);
  const transfers = new Map(
    (traffic || "")
      .split("\n")
      .filter(Boolean)
      .map((row) => {
        const [key, rx, tx] = row.trim().split(/\s+/);
        return [key, [Number(rx), Number(tx)]];
      }),
  );
  const peers = (handshakes || "")
    .split("\n")
    .filter(Boolean)
    .map((row) => {
      const [publicKey, timestamp] = row.trim().split(/\s+/);
      const [rxBytes, txBytes] = transfers.get(publicKey) || [];
      const handshakeAt = Number(timestamp);
      if (
        !keyPattern.test(publicKey) ||
        ![handshakeAt, rxBytes, txBytes].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        )
      )
        throw Error("Invalid WireGuard counters");
      return { publicKey, handshakeAt, rxBytes, txBytes };
    });
  const { role, ip, bootId, publicKey } = node;
  return {
    role,
    ip,
    bootId,
    publicKey,
    peers,
    rxBytes: peers.reduce((n, p) => n + p.rxBytes, 0),
    txBytes: peers.reduce((n, p) => n + p.txBytes, 0),
  };
}

export async function openKernelMesh(vms, { signal, onStatus } = {}) {
  if (vms.length !== 3 || new Set(vms).size !== 3)
    throw Error("The swarm requires three independent Unkernel guests");
  const owner = crypto.randomUUID();
  const nodes = topology.map((node, i) => ({ ...node, vm: vms[i] }));
  const [setup, relay] = await Promise.all([
    asset("./swarm-transport.sh"),
    asset("./guest-programs/swarm-transport.mjs"),
  ]);
  const processes = [];
  const pipes = [];
  const pendingDown = new Map(
    nodes.map((node) => [node, kernelLifetime(node.vm)]),
  );
  let closed = false,
    drain,
    cleanup,
    relayError;
  signal?.throwIfAborted();
  async function command(node, action, ...extra) {
    const r = await node.vm.exec(
      "/bin/sh",
      ["-ec", setup, "mesh", action, owner, node.role, ...extra],
      {
        user: "root",
        env: {
          PATH: "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          HOME: "/root",
        },
        ...(action !== "down" && { signal }),
      },
    );
    if (r.exitCode !== 0)
      throw Error(
        node.role +
          ": " +
          String(r.stderr || r.stdout || action + " failed").slice(-600),
      );
    return r.stdout;
  }
  async function spawnRelay(node, port) {
    const proc = await node.vm.spawn(
      "/usr/sbin/ip",
      [
        "netns",
        "exec",
        node.namespace,
        "/usr/bin/setpriv",
        "--reuid=1000",
        "--regid=1000",
        "--clear-groups",
        "--no-new-privs",
        "--bounding-set=-all",
        "/opt/rvm/bin/node",
        "--input-type=module",
        "--eval",
        relay,
        "--",
        String(port),
      ],
      {
        user: "root",
        pty: false,
        signal,
        cwd: "/home/user",
        env: { HOME: "/home/user", PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
      },
    );
    processes.push(proc);
    proc.ended.then(
      () => {
        if (!closed) relayError = Error("WireGuard datagram relay exited");
      },
      () => {
        if (!closed)
          relayError = Error("WireGuard datagram relay disconnected");
      },
    );
    await ready(proc);
    return proc;
  }
  function pump(from, to) {
    pipes.push(
      from.stdout.pipeTo(to.stdin).catch(() => {
        if (!closed) relayError = Error("WireGuard ciphertext pipe closed");
      }),
    );
  }
  function close() {
    if (cleanup) return cleanup;
    closed = true;
    signal?.removeEventListener("abort", abort);
    drain ??= (async () => {
      await Promise.allSettled(processes.map((p) => p.close()));
      await Promise.allSettled(pipes);
    })();
    cleanup = drain
      .then(() =>
        complete(
          [...pendingDown].map(async ([node, lifetime]) => {
            try {
              if (!lifetime.stopped) await command(node, "down");
            } catch (error) {
              // Exiting the guest also destroys its namespaces and devices.
              if (!lifetime.stopped) throw error;
            }
            pendingDown.delete(node);
          }),
        ),
      )
      .catch((error) => {
        cleanup = undefined;
        throw error;
      });
    return cleanup;
  }
  function abort() {
    void close().catch(() => {});
  }
  async function stats() {
    if (closed || relayError)
      throw relayError || Error("WireGuard swarm is closed");
    const snapshots = await complete(
      nodes.map(async (node) => sample(node, await command(node, "stats"))),
    );
    for (const [i, snapshot] of snapshots.entries()) {
      const expected = i === 0 ? nodes.slice(1) : [nodes[0]];
      if (
        snapshot.peers.length !== expected.length ||
        !expected.every((node) =>
          snapshot.peers.some((peer) => peer.publicKey === node.publicKey),
        )
      )
        throw Error("WireGuard peer identity changed on " + snapshot.role);
    }
    return snapshots;
  }
  try {
    onStatus?.("Creating WireGuard interfaces inside three kernels");
    await complete(
      nodes.map(async (node) => {
        const [bootId, publicKey] = (await command(node, "setup"))
          .trim()
          .split("\n");
        if (
          !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(bootId) ||
          !keyPattern.test(publicKey)
        )
          throw Error("Invalid kernel or WireGuard identity for " + node.role);
        Object.assign(node, { bootId, publicKey });
      }),
    );
    if (
      new Set(nodes.map((n) => n.bootId)).size !== 3 ||
      new Set(nodes.map((n) => n.publicKey)).size !== 3
    )
      throw Error("Kernel and peer identities must be unique");
    signal?.throwIfAborted();
    onStatus?.("Connecting the two private WireGuard links");
    const [leader, ...workers] = nodes;
    await complete(
      workers.map(async (worker, i) => {
        const [hub, spoke] = await complete([
          spawnRelay(leader, 51831 + i),
          spawnRelay(worker, 51831),
        ]);
        pump(hub, spoke);
        pump(spoke, hub);
        await complete([
          command(leader, "join", worker.role, worker.publicKey),
          command(worker, "join", leader.role, leader.publicKey),
        ]);
      }),
    );
    await complete(workers.map((node) => command(node, "probe")));
    const deadline = Date.now() + 18000;
    let paired = false;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const samples = await stats();
      paired = samples.every((s) =>
        s.peers.every(
          (p) => p.handshakeAt > 0 && p.rxBytes > 0 && p.txBytes > 0,
        ),
      );
      if (paired) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!paired) throw Error("WireGuard handshake between kernels timed out");
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort, { once: true });
    return { nodes, stats, close };
  } catch (error) {
    try {
      await close();
    } catch (failure) {
      throw new AggregateError(
        [error, failure],
        error.message + "; mesh cleanup failed",
      );
    }
    throw error;
  }
}
