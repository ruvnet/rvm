// A bounded vector search across two fixed WireGuard peers. All scores are exact integers.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";

const leader = "10.78.0.1";
const workers = [
  { role: "worker-1", index: 0, address: "10.78.0.2" },
  { role: "worker-2", index: 1, address: "10.78.0.3" },
];
const port = 8090;
const dimension = 12;
const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const order = (left, right) => right.score - left.score || left.id - right.id;

function checkJob(spec) {
  if (
    !spec ||
    typeof spec !== "object" ||
    Array.isArray(spec) ||
    Object.keys(spec).sort().join(",") !== "k,rowsPerShard,seed"
  )
    throw Error("Expected seed, rowsPerShard and k.");
  for (const [name, low, high] of [
    ["seed", 0, 2147483647],
    ["rowsPerShard", 16, 4096],
    ["k", 1, 16],
  ]) {
    if (!Number.isInteger(spec[name]) || spec[name] < low || spec[name] > high)
      throw Error(
        name + " must be an integer from " + low + " to " + high + ".",
      );
  }
  return { seed: spec.seed, rowsPerShard: spec.rowsPerShard, k: spec.k };
}

function coordinate(seed, row, column) {
  let value =
    seed ^ Math.imul(row + 1, 0x9e3779b1) ^ Math.imul(column + 1, 0x85ebca77);
  value = Math.imul(value ^ (value >>> 16), 0x85ebca6b);
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35);
  return (((value ^ (value >>> 16)) >>> 0) % 257) - 128;
}

function scorer(seed) {
  const query = Array.from({ length: dimension }, (_, col) =>
    coordinate(seed, -1, col),
  );
  return (id) => {
    let score = 0;
    for (let col = 0; col < dimension; col++)
      score += query[col] * coordinate(seed, id, col);
    return { id, score };
  };
}

function searchShard(worker, spec) {
  const top = [];
  const score = scorer(spec.seed);
  const start = worker.index * spec.rowsPerShard;
  for (let id = start; id < start + spec.rowsPerShard; id++) {
    const row = score(id);
    if (top.length === spec.k && order(top.at(-1), row) <= 0) continue;
    let insert = top.length;
    while (insert && order(row, top[insert - 1]) < 0) insert--;
    top.splice(insert, 0, row);
    if (top.length > spec.k) top.pop();
  }
  return top;
}

function jobId(spec) {
  return digest([
    "rvm.vector-search.v1",
    spec.seed,
    spec.rowsPerShard,
    dimension,
    spec.k,
  ]);
}

function identity(worker, socket) {
  return {
    role: worker.role,
    address: socket.localAddress,
    source: socket.remoteAddress,
    uid: process.getuid(),
    pid: process.pid,
    bootId,
  };
}

async function readBounded(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw Error("Message exceeds limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function serve(worker) {
  const server = createServer(
    { requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 2048 },
    async (req, res) => {
      const reply = (status, value) => {
        res.writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
          connection: "close",
        });
        res.end(JSON.stringify(value));
      };
      if (
        req.socket.remoteAddress !== leader ||
        req.socket.localAddress !== worker.address
      )
        return reply(403, { error: "Only the swarm leader may submit a job." });
      try {
        const peer = identity(worker, req.socket);
        if (req.method === "GET" && req.url === "/health")
          return reply(200, peer);
        const episode =
          req.url === "/v1/episode/plan" || req.url === "/v1/episode/check";
        if (req.method !== "POST" || (req.url !== "/v1/search" && !episode))
          return reply(404, { error: "Unknown operation." });
        if (req.headers["content-type"] !== "application/json")
          return reply(415, { error: "Expected JSON." });
        if (episode) {
          const { workerEpisode } = await import("./swarm-episode.mjs");
          const data = await readBounded(req, 2048);
          return reply(200, {
            ...peer,
            ...workerEpisode(worker, req.url, data),
          });
        }
        const spec = checkJob(await readBounded(req, 512));
        return reply(200, {
          ...peer,
          jobId: jobId(spec),
          rows: spec.rowsPerShard,
          top: searchShard(worker, spec),
        });
      } catch (error) {
        return reply(400, { error: error.message });
      }
    },
  );
  server.maxConnections = 8;
  server.listen(port, worker.address);
}

function sendShard(worker, spec, path = "/v1/search") {
  const body = JSON.stringify(spec);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: worker.address,
        port,
        path,
        method: "POST",
        localAddress: leader,
        agent: false,
        signal: AbortSignal.timeout(10000),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      async (res) => {
        try {
          const answer = await readBounded(res, 8192);
          if (res.statusCode !== 200)
            throw Error(worker.role + " returned " + res.statusCode);
          resolve(answer);
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", (error) =>
      reject(Error(worker.role + " request failed: " + error.message)),
    );
    req.end(body);
  });
}

async function run(spec, progress) {
  const { runShardHarness } = await import("./swarm-harness.mjs");
  const id = jobId(spec);
  const score = scorer(spec.seed);
  const rows = workers.length * spec.rowsPerShard;
  // An exhaustive full sort checks both shard outputs and the global merge,
  // independently of the bounded insertion algorithm used on the peers.
  const ranked = Array.from({ length: rows }, (_, i) => score(i)).sort(order);
  const references = workers.map((worker) =>
    ranked
      .filter((r) => Math.floor(r.id / spec.rowsPerShard) === worker.index)
      .slice(0, spec.k),
  );
  const exact = (actual, expected) =>
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every(
      (r, i) => r?.id === expected[i].id && r.score === expected[i].score,
    );
  const shards = workers.map((worker) => ({ ...worker, ...spec }));
  const evidence = await runShardHarness({
    runId: id,
    shards,
    async executeShard(shard) {
      const response = sendShard(shard, spec);
      progress("dispatch", shard.role);
      const output = await response;
      progress("receive", shard.role);
      return output;
    },
    verifyShard: (shard, output) =>
      output?.role === shard.role &&
      output.address === shard.address &&
      output.source === leader &&
      output.uid === 1000 &&
      Number.isInteger(output.pid) &&
      output.pid > 0 &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(output.bootId) &&
      output.bootId !== bootId &&
      output.jobId === id &&
      output.rows === spec.rowsPerShard &&
      exact(output.top, references[shard.index]),
    reduce(outputs) {
      progress("reduce");
      return outputs
        .flatMap((worker) => worker.top)
        .sort(order)
        .slice(0, spec.k);
    },
    verifyResult: (result, outputs) =>
      new Set(outputs.map((w) => w.bootId)).size === workers.length &&
      exact(result, ranked.slice(0, spec.k)),
  });
  if (!evidence.success || !evidence.receiptsValid)
    throw Error("MetaHarness verification failed.");
  const { outputs, result: top, ...harness } = evidence;
  return {
    jobId: id,
    ...spec,
    rows,
    dimension,
    top,
    resultHash: digest(top),
    verified: true,
    leader: {
      role: "leader",
      address: leader,
      uid: process.getuid(),
      pid: process.pid,
      bootId,
    },
    workers: outputs,
    harness,
  };
}

try {
  if (process.getuid() !== 1000)
    throw Error("Swarm compute must run as guest UID 1000.");
  const [action, ...args] = process.argv.slice(2);
  if (action === "serve" && args.length === 1) {
    const worker = workers.find(({ role }) => role === args[0]);
    if (!worker) throw Error("Unknown worker role.");
    serve(worker);
  } else if (action === "episode" && args.length === 2) {
    const { runMountedEpisode } = await import("./swarm-episode.mjs");
    const { runShardHarness } = await import("./swarm-harness.mjs");
    const proof = await runMountedEpisode({
      mountId: args[0],
      generation: args[1],
      workers,
      leader: {
        role: "leader",
        address: leader,
        uid: process.getuid(),
        pid: process.pid,
        bootId,
      },
      send: sendShard,
      harness: runShardHarness,
      progress: (stage, role) => console.log(JSON.stringify({ stage, role })),
    });
    console.log(JSON.stringify(proof));
  } else if (
    (action === "run" || action === "run-flow") &&
    args.length === 3 &&
    args.every((arg) => /^\d+$/.test(arg))
  ) {
    const [seed, rowsPerShard, k] = args.map(Number);
    const progress = (stage, role) => {
      if (action === "run-flow") console.log(JSON.stringify({ stage, role }));
    };
    console.log(
      JSON.stringify(await run(checkJob({ seed, rowsPerShard, k }), progress)),
    );
  } else
    throw Error(
      "Expected serve <worker-role> or run <seed> <rowsPerShard> <k>.",
    );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
