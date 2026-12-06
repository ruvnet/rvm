import { createSocket } from "node:dgram";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ServiceRegistry } from "./registry.mjs";

// Administratively scoped, one-hop discovery, with no response to datagrams.
const group = "239.255.77.86";
const port = 44771;
const maxPacket = 4096;
const maxPackets = 256;

function privateIPv4(ip) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

export function selectInterface(ip) {
  if (!privateIPv4(ip))
    throw Error("Specify a private IPv4 address assigned to this machine");
  const addresses = Object.values(networkInterfaces()).flat();
  if (
    !addresses.some(
      (entry) =>
        entry.family === "IPv4" && !entry.internal && entry.address === ip,
    )
  )
    throw Error("Requested interface is not assigned to this machine");
  return { ip, loopback: false };
}

function transport(ip, database) {
  if (
    ip !== "127.0.0.1" &&
    (typeof database !== "string" ||
      !database.trim() ||
      database === ":memory:" ||
      /^file:/i.test(database))
  )
    throw Error(
      "Set RVM_MESH_REGISTRY_DB to a persistent SQLite file before LAN discovery",
    );
  return ip === "127.0.0.1" ? { ip, loopback: true } : selectInterface(ip);
}

function checkedPort(value, loopback) {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > 65535 ||
    (!loopback && value !== port)
  )
    throw Error("Use the fixed discovery port on LAN");
}

export async function announce(
  ip,
  enrollment,
  announcement,
  discoveryPort = port,
  database = ":memory:",
  loopbackMulticast = false,
) {
  if (loopbackMulticast && ip !== "127.0.0.1")
    throw Error("Local multicast test requires loopback");
  const { loopback } = transport(ip, database);
  const multicast = !loopback || loopbackMulticast;
  checkedPort(discoveryPort, loopback);
  if (discoveryPort === 0) throw Error("A destination port is required");
  const payload = Buffer.from(JSON.stringify(announcement));
  if (payload.length > maxPacket) throw Error("Announcement too large");
  const registry = new ServiceRegistry(enrollment, { database });
  try {
    registry.accept(announcement, Math.floor(Date.now() / 1000));
  } finally {
    registry.close();
  }
  const socket = createSocket("udp4");
  try {
    const ready = once(socket, "listening");
    socket.bind(0, ip);
    await ready;
    if (multicast) {
      socket.setMulticastInterface(ip);
      socket.setMulticastTTL(loopback ? 0 : 1);
      if (loopback) socket.setMulticastLoopback(true);
    }
    await new Promise((ok, fail) =>
      socket.send(payload, discoveryPort, multicast ? group : ip, (error) =>
        error ? fail(error) : ok(),
      ),
    );
  } finally {
    socket.close();
  }
}

export async function listen(
  ip,
  enrollment,
  {
    discoveryPort = port,
    durationMs = 5000,
    database = ":memory:",
    loopbackMulticast = false,
  } = {},
) {
  if (loopbackMulticast && ip !== "127.0.0.1")
    throw Error("Local multicast test requires loopback");
  const { loopback } = transport(ip, database);
  const multicast = !loopback || loopbackMulticast;
  checkedPort(discoveryPort, loopback);
  if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 30000)
    throw Error("Listen for at most 30 seconds");
  const registry = new ServiceRegistry(enrollment, { database });
  const socket = createSocket({ type: "udp4", reuseAddr: multicast });
  let packets = 0,
    rejected = 0;
  let timer;
  const complete = Promise.withResolvers();
  function stop() {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    socket.close();
  }
  try {
    const ready = once(socket, "listening");
    // Bind the group (not INADDR_ANY) so this does not also accept WAN unicast.
    socket.bind(discoveryPort, multicast ? group : ip);
    await ready;
    if (multicast) socket.addMembership(group, ip);
  } catch (error) {
    registry.close();
    socket.close();
    throw error;
  }
  socket.on("error", (error) => {
    complete.reject(error);
    stop();
  });
  socket.once("close", () => {
    try {
      complete.resolve({
        packets,
        rejected,
        peers: registry.list(Math.floor(Date.now() / 1000)),
      });
    } catch (error) {
      complete.reject(error);
    } finally {
      registry.close();
    }
  });
  socket.on("message", (data, sender) => {
    if (!timer) return;
    packets++;
    try {
      if (
        data.length > maxPacket ||
        (loopback ? sender.address !== ip : !privateIPv4(sender.address))
      )
        throw Error("Unexpected packet");
      registry.accept(
        JSON.parse(data.toString("utf8")),
        Math.floor(Date.now() / 1000),
      );
    } catch {
      rejected++;
    }
    if (packets >= maxPackets) stop();
  });
  timer = setTimeout(stop, durationMs);
  return { port: socket.address().port, stop, done: complete.promise };
}

async function jsonFile(path, limit) {
  if ((await stat(path)).size > limit) throw Error("Input file too large");
  return JSON.parse(await readFile(path, "utf8"));
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [action, ip, file, arg, ...rest] = process.argv.slice(2);
  if (!ip || !file || rest.length || !["announce", "listen"].includes(action))
    throw Error(
      "Usage: node lan.mjs announce PRIVATE_IPV4 ENROLLMENT.json ANNOUNCEMENT.json | listen PRIVATE_IPV4 ENROLLMENT.json [SECONDS]",
    );
  const enrollment = await jsonFile(file, 1024 * 1024);
  const database = process.env.RVM_MESH_REGISTRY_DB;
  if (action === "announce") {
    if (!arg) throw Error("Missing signed announcement file");
    await announce(
      ip,
      enrollment,
      await jsonFile(arg, maxPacket),
      port,
      database,
    );
  } else {
    const receiver = await listen(ip, enrollment, {
      durationMs: Number(arg ?? 5) * 1000,
      database,
    });
    console.log(JSON.stringify(await receiver.done));
  }
}
