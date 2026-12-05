// The leader's mount stays private. Workers ask for a fixed projection over
// WireGuard and independently check the bytes and their assigned tool result.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

const episodeUri = "episode://fixture/demo";
const skillUri = "skill://fixture/inspect/SKILL.md";
const episodeText = "RVM fixture episode 1\n";
const skillText = "# Inspect a fixture episode\n";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const fingerprint = (value) => createHash("sha256").update(value).digest("hex");

function plan(jobId, worker) {
  if (typeof jobId !== "string" || !uuid.test(jobId))
    throw Error("Invalid episode job ID.");
  const sequence = 2 * (parseInt(jobId.slice(0, 4), 16) % 50) + worker.index;
  return {
    jobId,
    episodeUri,
    skillUri,
    tool: "read_episode",
    id: "demo",
    sequence,
  };
}

export function workerEpisode(worker, path, body) {
  const expected = plan(body?.jobId, worker);
  if (path === "/v1/episode/plan") return expected;
  if (
    path !== "/v1/episode/check" ||
    body.episode !== episodeText ||
    body.skill !== skillText ||
    body.output !== "episode:demo:" + expected.sequence
  )
    throw Error(
      "Mounted episode, skill or tool receipt differs from the fixture.",
    );
  return {
    jobId: expected.jobId,
    sequence: expected.sequence,
    output: body.output,
    episodeSha256: fingerprint(body.episode),
    skillSha256: fingerprint(body.skill),
  };
}

async function readMount(mountId, generation, plans) {
  if (!/^[1-9]\d{0,15}$/.test(mountId) || !uuid.test(generation))
    throw Error("Invalid mount session.");
  const call = (id, sequence) => [
    "tools/call",
    { name: "read_episode", arguments: { id, sequence } },
  ];
  const frames = [
    [
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "rvm-swarm", version: "1" },
      },
    ],
    ["notifications/initialized", {}],
    ["resources/read", { uri: episodeUri }],
    ["resources/read", { uri: skillUri }],
    ...plans.map(({ sequence }) => call("demo", sequence)),
    call("private", 0),
  ];
  const input =
    frames
      .map(([method, params], i) =>
        JSON.stringify({
          jsonrpc: "2.0",
          ...(i !== 1 && { id: i }),
          method,
          params,
        }),
      )
      .join("\n") + "\n";
  // One process, two cached immutable resource reads and one scoped call per
  // peer. Closing stdin ends the native adapter even if its coordinator exits.
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/local/lib/rvm-mcpfs/rvm-mcp-agent",
      [mountId, generation],
      {
        timeout: 45000,
        killSignal: "SIGKILL",
        maxBuffer: 32 * 1024,
        encoding: "utf8",
      },
      (error, output) => (error ? reject(error) : resolve(output)),
    );
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
  const replies = stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const failed = replies.find((r) => r.error);
  if (failed)
    throw Error(
      "Mounted MCP request " +
        failed.id +
        " failed: " +
        (failed.error.message ?? "Invalid response"),
    );
  const ids = [0, 2, 3, 4, 5, 6];
  if (
    replies.length !== ids.length ||
    !replies.every((r, i) => r.jsonrpc === "2.0" && r.id === ids[i] && r.result)
  )
    throw Error(
      "Mounted MCP adapter returned an incomplete or expired session.",
    );
  const [init, episode, skill, first, second, denial] = replies.map(
    (r) => r.result,
  );
  if (
    init.serverInfo?.name !== "rvm-mounted-fixture" ||
    episode.contents?.[0]?.uri !== episodeUri ||
    skill.contents?.[0]?.uri !== skillUri ||
    first.isError ||
    second.isError ||
    denial.isError !== true ||
    denial.content?.[0]?.text !== "DENIED_FIXTURE_SCOPE"
  )
    throw Error("Mounted MCP scope or resource verification failed.");
  return {
    episode: episode.contents[0].text,
    skill: skill.contents[0].text,
    outputs: [first.content?.[0]?.text, second.content?.[0]?.text],
  };
}

export async function runMountedEpisode({
  mountId,
  generation,
  workers,
  leader,
  send,
  harness,
  progress,
}) {
  const jobId = randomUUID();
  const shards = workers.map((worker) => ({
    ...worker,
    ...plan(jobId, worker),
    mountId,
    generation,
  }));
  function matchesPeer(reply, shard) {
    return (
      reply?.role === shard.role &&
      reply.address === shard.address &&
      reply.source === leader.address &&
      reply.uid === 1000 &&
      Number.isInteger(reply.pid) &&
      reply.pid > 0 &&
      uuid.test(reply.bootId) &&
      reply.bootId !== leader.bootId
    );
  }
  // Admit only this fixed schema and the sequence independently derived from
  // each peer's identity; worker-provided command names and URIs never execute.
  const plans = await Promise.all(
    shards.map(async (shard) => {
      progress("dispatch", shard.role);
      const reply = await send(shard, { jobId }, "/v1/episode/plan");
      const expected = plan(jobId, shard);
      if (
        !matchesPeer(reply, shard) ||
        !Object.entries(expected).every(([key, value]) => reply[key] === value)
      )
        throw Error("Invalid mounted episode request from " + shard.role);
      return reply;
    }),
  );
  const batch = await readMount(mountId, generation, plans);
  const evidence = await harness({
    runId: jobId,
    shards,
    workerKind: "check-mounted-episode",
    reduceKind: "verify-mounted-peers",
    async executeShard(shard) {
      const reply = await send(
        shard,
        {
          jobId,
          episode: batch.episode,
          skill: batch.skill,
          output: batch.outputs[shard.index],
        },
        "/v1/episode/check",
      );
      progress("receive", shard.role);
      return reply;
    },
    verifyShard(shard, reply) {
      const expected = workerEpisode(shard, "/v1/episode/check", {
        jobId,
        episode: episodeText,
        skill: skillText,
        output: "episode:demo:" + shard.sequence,
      });
      return (
        matchesPeer(reply, shard) &&
        reply.bootId === plans[shard.index].bootId &&
        Object.entries(expected).every(([key, value]) => reply[key] === value)
      );
    },
    reduce(outputs) {
      progress("reduce");
      return outputs.map(({ role, sequence, output }) => ({
        role,
        sequence,
        output,
      }));
    },
    verifyResult(result, outputs) {
      return (
        result.length === 2 &&
        new Set(result.map((r) => r.sequence)).size === 2 &&
        new Set(outputs.map((r) => r.bootId)).size === 2
      );
    },
  });
  const { outputs, result, ...proof } = evidence;
  return {
    kind: "mounted-episode",
    jobId,
    mountId,
    generation,
    leader,
    workers: outputs,
    result,
    denied: true,
    verified: proof.success && proof.receiptsValid,
    harness: proof,
  };
}
