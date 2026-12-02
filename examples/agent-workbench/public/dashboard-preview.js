import { createKernel, checkSupport } from "./kernel/web.mjs";
import { disksForBoot } from "./edge.js";

const protocol = "rvm.dashboard-preview.v1";
const parentOrigin = readParentOrigin();
const probe = `
  mask=$1; count=0
  while [ "$mask" -gt 0 ]; do
    count=$((count + (mask & 1))); mask=$((mask >> 1))
  done
  columns=$2
  [ "$count" -ge "$columns" ] || columns=$count
  printf '%s %s %s\\n' "$count" "$(( (count + columns - 1) / columns ))" "$3"
`;

function readParentOrigin() {
  if (window.parent === window) return null;
  const input = new URLSearchParams(location.search).get("parent");
  try {
    const url = new URL(input);
    if (input !== url.origin || url.origin === location.origin) return null;
    if (url.protocol === "https:" || url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname)) return url.origin;
  } catch {
    return null;
  }
  return null;
}

function validRequest(message) {
  if (!message || Object.getPrototypeOf(message) !== Object.prototype ||
      Object.keys(message).length !== 6) return false;
  return message.protocol === protocol && message.type === "check" &&
    typeof message.id === "string" && /^[0-9a-f]{32}$/.test(message.id) &&
    Number.isInteger(message.mask) && message.mask >= 1 && message.mask <= 15 &&
    [1, 2].includes(message.columns) && [1, 4].includes(message.weeks);
}

async function run(event) {
  if (event.source !== window.parent || event.origin !== parentOrigin || !validRequest(event.data)) return;
  window.removeEventListener("message", run);
  const { id, mask, columns, weeks } = event.data;
  const post = message => window.parent.postMessage({ protocol, id, ...message }, parentOrigin);
  let vm;
  try {
    if (!crossOriginIsolated || !(await checkSupport()).ok) throw Error("Guest unavailable");
    const { debian } = await disksForBoot();
    // One disposable Debian guest. It needs neither the agent disk nor any network backend.
    vm = await createKernel({ worker: true, memoryMiB: 512, distro: debian });
    const result = await vm.exec("/bin/sh", ["-ec", probe, "dashboard-check", String(mask), String(columns), String(weeks)], {
      user: "nobody", maxBuffer: 128, signal: AbortSignal.timeout(8000)
    });
    if (result.exitCode !== 0 || typeof result.stdout !== "string" || !/^[1-4] [1-4] [14]\n$/.test(result.stdout)) {
      throw Error("Guest result unavailable");
    }
    const [widgets, rows, periods] = result.stdout.trim().split(" ").map(Number);
    await vm.stop();
    vm = null;
    post({ type: "result", widgets, rows, weeks: periods });
  } catch {
    post({ type: "unavailable" });
  } finally {
    if (vm) await vm.stop().catch(() => {});
  }
}

if (parentOrigin) {
  window.addEventListener("message", run);
  window.parent.postMessage({ protocol, type: "ready" }, parentOrigin);
}
