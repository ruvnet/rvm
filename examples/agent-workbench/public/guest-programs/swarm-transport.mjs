// Both directions carry WireGuard packets only. The browser connects this
// program's pipes to its counterpart in another kernel, retaining backpressure.
import dgram from "node:dgram";
import { once } from "node:events";

const port = Number(process.argv[1]);
if (process.getuid() !== 1000 || ![51831, 51832].includes(port))
  process.exit(2);
const wireguardPort = 51820;
const maxPacket = 2048;
const socket = dgram.createSocket("udp4");

function wireguardPacket(packet) {
  if (packet.length < 32 || packet.length > maxPacket) return false;
  const type = packet.readUInt32LE();
  if (type === 4) return packet.length % 16 === 0;
  return packet.length === [0, 148, 92, 64][type];
}

let congested = false;
socket.on("message", (packet, sender) => {
  if (
    congested ||
    sender.address !== "127.0.0.1" ||
    sender.port !== wireguardPort ||
    !wireguardPacket(packet)
  )
    return;
  const framed = Buffer.allocUnsafe(2 + packet.length);
  framed.writeUInt16BE(packet.length);
  packet.copy(framed, 2);
  if (!process.stdout.write(framed)) {
    // UDP permits packet loss. Bound buffering when a tab is suspended.
    congested = true;
    process.stdout.once("drain", () => {
      congested = false;
    });
  }
});
socket.bind(port, "127.0.0.1");
await once(socket, "listening");
process.stderr.write("ready\n");
let pending = Buffer.alloc(0);
try {
  for await (const chunk of process.stdin) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 2) {
      const length = pending.readUInt16BE();
      if (length < 32 || length > maxPacket)
        throw Error("Invalid WireGuard frame size");
      if (pending.length < length + 2) break;
      const packet = pending.subarray(2, length + 2);
      if (!wireguardPacket(packet)) throw Error("Invalid WireGuard frame");
      await new Promise((resolve, reject) =>
        socket.send(packet, wireguardPort, "127.0.0.1", (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      pending = pending.subarray(2 + length);
    }
  }
} finally {
  socket.close();
}
