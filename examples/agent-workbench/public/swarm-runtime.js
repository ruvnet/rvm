import { createKernel } from "/kernel/web.mjs";
import { disksForBoot } from "./edge.js";
import { ensureWireguard } from "./guest-assets.js";
import { openKernelMesh } from "./swarm-transport.js";

const workerMemoryMiB = 256;
const nodeBin = "/opt/rvm/bin/node";
const rootEnv = {
  PATH: "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: "/root",
};
const guestEnv = {
  HOME: "/home/user",
  USER: "user",
  LOGNAME: "user",
  TERM: "xterm-256color",
  PATH: "/opt/rvm/bin:/usr/local/bin:/usr/bin:/bin",
};
const programs = ["swarm-peer.mjs", "swarm-harness.mjs"];
const labels = {
  leader: "Swarm leader",
  "worker-1": "Swarm worker 1",
  "worker-2": "Swarm worker 2",
};

// Every spawned resource registers with its owner before any following await.
// Wait for sibling operations to settle before tearing down a partial start.
async function together(operations) {
  const results = await Promise.allSettled(operations);
  const failure = results.find((item) => item.status === "rejected");
  if (failure) throw failure.reason;
  return results.map((item) => item.value);
}

async function exec(vm, file, args, options = {}) {
  const result = await vm.exec(file, args, {
    user: "root",
    env: rootEnv,
    maxBuffer: 256 * 1024,
    ...options,
  });
  if (result.exitCode !== 0)
    throw Error(
      String(
        result.stderr || result.stdout || file + " exited " + result.exitCode,
      )
        .trim()
        .slice(-750),
    );
  return result.stdout;
}

function unprivileged(program, ...args) {
  return [
    "/usr/bin/setpriv",
    "--reuid=1000",
    "--regid=1000",
    "--clear-groups",
    "--no-new-privs",
    "--bounding-set=-all",
    program,
    ...args,
  ];
}

function inside(node, program, ...args) {
  return ["netns", "exec", node.namespace, ...unprivileged(program, ...args)];
}

async function loadProgram(name, signal) {
  const res = await fetch(
    new URL("./guest-programs/" + name, import.meta.url),
    { signal },
  );
  if (!res.ok) throw Error("Could not load " + name);
  return [name, new Uint8Array(await res.arrayBuffer())];
}

function installProgram(vm, dir, [name, input], signal) {
  return exec(
    vm,
    "/bin/sh",
    ["-ec", 'umask 022; cat > "$1"', "install-swarm", dir + "/" + name],
    { input, signal },
  );
}

async function provision(vm, dir, sources, signal) {
  const run = (file, args, opts) => exec(vm, file, args, { ...opts, signal });
  await ensureWireguard(run);
  await run("/bin/mkdir", ["-m", "0755", dir]);
  for (const source of sources) await installProgram(vm, dir, source, signal);
}

// Progress and the final job share one ordered, bounded guest stdout stream.
async function readLines(stream, visit) {
  let rest = "";
  let size = 0;
  function accept(chunk) {
    size += chunk.length;
    if (size > 256 * 1024)
      throw Error("Swarm process output exceeded 256 KiB.");
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) if (line.trim()) visit(line);
  }
  await stream
    .pipeThrough(new TextDecoderStream())
    .pipeTo(new WritableStream({ write: accept }));
  if (rest.trim()) visit(rest);
}

async function runLeader(node, args, signal, onStatus, episode) {
  const proc = await node.vm.spawn(
    episode ? "/usr/bin/nsenter" : "/usr/sbin/ip",
    args,
    {
      pty: false,
      user: "root",
      env: guestEnv,
      signal,
    },
  );
  const abort = () => {
    proc.kill("KILL");
    void proc.close().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  let job,
    diagnostic = "";
  try {
    const [, , , end] = await Promise.all([
      readLines(proc.stdout, (line) => {
        const record = JSON.parse(line);
        if (record.stage === "dispatch" || record.stage === "receive") {
          if (!["worker-1", "worker-2"].includes(record.role))
            throw Error("Unknown swarm worker in progress event.");
          const action =
            record.stage === "dispatch"
              ? "Dispatched job to "
              : "Received shard result from ";
          onStatus(action + record.role + ".", record.stage, record.role);
        } else if (record.stage === "reduce") {
          onStatus(
            episode
              ? "Both workers checked the mounted results."
              : "Both shards verified. Merging their top results.",
            "reduce",
            "leader",
          );
        } else if (!job && record.jobId) {
          job = record;
        } else throw Error("Unexpected swarm process output.");
      }),
      readLines(proc.stderr, (line) => {
        diagnostic = line.slice(-750);
      }),
      proc.stdin.close(),
      proc.ended,
    ]);
    signal.throwIfAborted();
    if (end.type !== "exit" || end.code !== 0 || !job)
      throw Error(
        diagnostic || "The coordinator exited without a complete result.",
      );
    return job;
  } finally {
    signal.removeEventListener("abort", abort);
    // If a bounded reader rejects malformed output, terminate the guest job
    // before releasing its pipe. A completed process ignores this signal.
    proc.kill("KILL");
    await proc.close().catch(() => {});
  }
}

export function createSwarmRuntime({
  guest,
  sessions,
  onClosed = () => {},
  onPeerClosed,
}) {
  let active;

  async function setup(ctx, onStatus) {
    const { signal } = ctx.control;
    onStatus("Booting two independent Debian workers…", "boot");
    const began = performance.now();
    const images = await disksForBoot();
    const sources = await together(
      programs.map((name) => loadProgram(name, signal)),
    );
    signal.throwIfAborted();
    const all = [ctx.leader];
    await together(
      [1, 2].map(async (index) => {
        const vm = await createKernel({
          worker: true,
          cpus: 1,
          memoryMiB: workerMemoryMiB,
          distro: images.debian,
          disks: [
            {
              kind: "http",
              url: new URL(images.tools, location.href).href,
              readOnly: true,
              prefetch: false,
            },
          ],
        });
        ctx.workers.push(vm);
        all[index] = vm;
        signal.throwIfAborted();
        await exec(
          vm,
          "/bin/sh",
          [
            "-ec",
            "mkdir -p /opt/rvm && mount -t erofs -o ro /dev/wdb /opt/rvm",
          ],
          { signal },
        );
      }),
    );
    const workerBootMs = performance.now() - began;
    onStatus(
      "Installing verified WireGuard tools in the three kernels…",
      "provision",
    );
    await together(all.map((vm) => provision(vm, ctx.dir, sources, signal)));
    signal.throwIfAborted();
    ctx.mesh = await openKernelMesh(all, {
      signal,
      onStatus: (message) => onStatus(message, "wireguard"),
    });
    const nodes = ctx.mesh.nodes;
    if (nodes.length !== 3 || new Set(nodes.map((n) => n.bootId)).size !== 3)
      throw Error("Three distinct guest boot IDs are required.");
    const [leader, ...workers] = nodes;
    onStatus(
      "Checking worker identities across the encrypted tunnels…",
      "identity",
    );
    await together(
      workers.map(async (node) => {
        const process = await node.vm.spawn(
          "/usr/sbin/ip",
          inside(
            node,
            nodeBin,
            ctx.dir + "/swarm-peer.mjs",
            "serve",
            node.role,
          ),
          { user: "root", env: guestEnv, pty: false, signal },
        );
        ctx.services.push(process);
        void process.stdout.cancel().catch(() => {});
        void process.stderr.cancel().catch(() => {});
        const body = await exec(
          leader.vm,
          "/usr/sbin/ip",
          inside(
            leader,
            "/usr/bin/curl",
            "--noproxy",
            "*",
            "--retry",
            "6",
            "--retry-all-errors",
            "--retry-delay",
            "1",
            "--connect-timeout",
            "2",
            "--max-time",
            "4",
            "--retry-max-time",
            "16",
            "-fsS",
            "http://" + node.ip + ":8090/health",
          ),
          { signal },
        );
        const health = JSON.parse(body);
        node.servicePid = health.pid;
        if (
          health.role !== node.role ||
          health.bootId !== node.bootId ||
          health.uid !== 1000 ||
          health.source !== leader.ip
        )
          throw Error("Worker identity check failed for " + node.role);
      }),
    );
    for (const node of nodes) {
      signal.throwIfAborted();
      const id = await sessions.open(
        "/usr/sbin/ip",
        inside(node, "/bin/sh", "-i"),
        {
          vm: node.vm,
          label: labels[node.role],
          spawnOptions: { user: "root", env: guestEnv, cwd: "/home/user" },
          onClose: () => {
            if (!ctx.control.signal.aborted)
              void (onPeerClosed ?? stop)().catch(() => {});
          },
        },
      );
      ctx.tabs.push(id);
    }
    signal.throwIfAborted();
    return {
      nodes: nodes.map(({ role, ip, publicKey, bootId }, i) => ({
        role,
        ip,
        publicKey,
        bootId,
        terminalId: ctx.tabs[i],
      })),
      topology: "Three independent Debian kernels",
      workerMemoryMiB,
      workerBootMs,
      meshSetupMs: performance.now() - began - workerBootMs,
    };
  }

  async function execute(ctx, spec, onStatus) {
    const { seed, rowsPerShard, k, failRole } = spec;
    const episode = spec.kind === "mounted-episode";
    if (
      !episode &&
      (![seed, rowsPerShard, k].every(Number.isSafeInteger) ||
        seed < 0 ||
        seed > 2147483647 ||
        rowsPerShard < 16 ||
        rowsPerShard > 4096 ||
        k < 1 ||
        k > 16)
    )
      throw Error("Invalid swarm search parameters.");
    const [leader] = ctx.mesh.nodes;
    if (episode && !ctx.episodeReady) {
      const { signal } = ctx.control;
      const source = await loadProgram("swarm-episode.mjs", signal);
      await together(
        ctx.mesh.nodes.map((node) =>
          installProgram(node.vm, ctx.dir, source, signal),
        ),
      );
      ctx.episodeReady = true;
    }
    const before = await ctx.mesh.stats();
    if (failRole) {
      const node = ctx.mesh.nodes.find((peer) => peer.role === failRole);
      if (
        !["worker-1", "worker-2"].includes(failRole) ||
        !Number.isSafeInteger(node?.servicePid) ||
        node.servicePid <= 1
      )
        throw Error("Unknown worker service.");
      onStatus("Stopping the search service on " + failRole, "drill", failRole);
      await exec(
        node.vm,
        "/bin/sh",
        ["-c", 'kill -TERM "$1"', "drill", String(node.servicePid)],
        { signal: ctx.control.signal },
      );
    }
    const job = await runLeader(
      leader,
      // ip netns exec also clones the mount namespace. Keep the leader's
      // original mount IDs so the Rust adapter can verify the opened FUSE fd.
      episode
        ? [
            "--net=/run/netns/" + leader.namespace,
            "--",
            ...unprivileged(
              nodeBin,
              ctx.dir + "/swarm-peer.mjs",
              "episode",
              String(spec.mountId),
              spec.generation,
            ),
          ]
        : inside(
            leader,
            nodeBin,
            ctx.dir + "/swarm-peer.mjs",
            "run-flow",
            String(seed),
            String(rowsPerShard),
            String(k),
          ),
      ctx.control.signal,
      onStatus,
      episode,
    );
    onStatus(
      "Checking the receipt chain and each kernel’s WireGuard counters.",
      "verify",
      "leader",
    );
    const after = await ctx.mesh.stats();
    const network = after.map((node) => {
      const previous = before.find((row) => row.bootId === node.bootId);
      const rxBytes = node.rxBytes - previous.rxBytes;
      const txBytes = node.txBytes - previous.txBytes;
      const handshake = Math.min(...node.peers.map((peer) => peer.handshakeAt));
      if (!node.peers.length || !(rxBytes > 0 && txBytes > 0 && handshake > 0))
        throw Error(
          "Encrypted transfer could not be verified for " + node.role,
        );
      return { role: node.role, ip: node.ip, rxBytes, txBytes, handshake };
    });
    if (
      !job.verified ||
      job.workers.length !== 2 ||
      !job.workers.every((w) =>
        ctx.mesh.nodes.some((n) => n.role === w.role && n.bootId === w.bootId),
      )
    )
      throw Error("Peer receipt mismatch.");
    return { ...job, network };
  }

  async function cleanup(ctx) {
    ctx.control.abort();
    await Promise.allSettled([ctx.setup, ctx.run]);
    // A stopped worker releases all of its processes. Close PTYs and pipes first
    // so the host no longer waits on processes that are about to disappear.
    await Promise.allSettled(
      ctx.tabs.splice(0).map((id) => sessions.close(id)),
    );
    await Promise.allSettled(
      ctx.services.splice(0).map((service) => service.close()),
    );

    let meshError;
    if (ctx.mesh) {
      try {
        await ctx.mesh.close();
        ctx.mesh = undefined;
      } catch (e) {
        meshError = e;
      }
    }
    // While the leader is live, retain the VMs needed to retry namespace cleanup.
    // A whole-workspace shutdown destroys the leader as well as its workers.
    if (meshError && guest() === ctx.leader) throw meshError;
    const results = await Promise.allSettled(
      ctx.workers.map((vm) => vm.stop()),
    );
    ctx.workers = ctx.workers.filter(
      (_, i) => results[i].status === "rejected",
    );
    if (ctx.workers.length)
      throw Error("One or more swarm workers could not stop.");
    if (guest() === ctx.leader)
      await exec(ctx.leader, "/bin/rm", ["-rf", "--", ctx.dir]);
    if (active === ctx) active = undefined;
    onClosed();
  }
  function stop() {
    const ctx = active;
    if (!ctx) return Promise.resolve();
    ctx.closing ??= cleanup(ctx).catch((error) => {
      ctx.closing = undefined;
      throw error;
    });
    return ctx.closing;
  }
  return {
    async start(onStatus = () => {}) {
      if (active) throw Error("A swarm is already starting or running.");
      const leader = guest();
      if (!leader || sessions.available() < 3)
        throw Error("Boot the workspace and free three terminal slots.");
      const ctx = {
        leader,
        control: new AbortController(),
        workers: [],
        services: [],
        tabs: [],
        dir: "/run/rvm-swarm-app-" + crypto.randomUUID(),
      };
      active = ctx;
      ctx.setup = setup(ctx, onStatus);
      try {
        return await ctx.setup;
      } catch (error) {
        if (active === ctx) await stop();
        throw error;
      }
    },
    async run(spec, onStatus = () => {}) {
      const ctx = active;
      if (!ctx?.mesh || ctx.closing || ctx.run)
        throw Error("Wait for a ready swarm.");
      ctx.run = execute(ctx, spec, onStatus);
      try {
        return await ctx.run;
      } finally {
        ctx.run = undefined;
      }
    },
    stop,
  };
}
