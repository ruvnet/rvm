// Pure helpers for the rvm.guest.v1 postMessage contract. No DOM access.
import { TOKEN_RE } from "./net-config.js";
export const BRIDGE_AGENTS = ["shell", "claude", "codex", "copilot", "ruflo"];
export const MAX_INPUT = 65536;
// Input budget per rolling second; excess messages are dropped.
export const RATE = { messages: 200, chars: 262144, windowMs: 1000 };

const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const size = (m) =>
  int(m.cols, 20, 400) && int(m.rows, 5, 200)
    ? { cols: m.cols, rows: m.rows }
    : null;

// Only an http(s) origin of the direct parent is ever trusted.
export function parentOriginOf(win) {
  if (win.parent === win) return null;
  const origin = win.location.ancestorOrigins?.[0];
  if (typeof origin !== "string" || !/^https?:\/\/[^/]+$/.test(origin))
    return null;
  return origin;
}

export function acceptsEvent(event, win, origin) {
  return !!origin && event.source === win.parent && event.origin === origin;
}

// Returns a normalized command or null. Unknown keys are never read.
export function parseCommand(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (
    Object.getPrototypeOf(data) !== Object.prototype &&
    data.constructor?.name !== "Object"
  )
    return null;
  if (data.v !== 1 || typeof data.type !== "string") return null;
  switch (data.type) {
    case "ping":
    case "stop":
      return { type: data.type };
    case "boot": {
      const s = size(data);
      if (!s) return null;
      if (data.net === undefined) return { type: "boot", ...s };
      // Opt-in network: the parent supplies a session token only, never a URL.
      // Anything under net that is not exactly {token: <well-formed token>} is
      // dropped and the guest boots offline (state.net says "off").
      const net = data.net;
      const plain =
        net && typeof net === "object" && !Array.isArray(net) &&
        Object.getPrototypeOf(net) === Object.prototype;
      return plain && typeof net.token === "string" && TOKEN_RE.test(net.token)
        ? { type: "boot", ...s, net: { token: net.token } }
        : { type: "boot", ...s };
    }
    case "resize": {
      const s = size(data);
      return s && { type: "resize", ...s };
    }
    case "ack":
      return int(data.bytes, 1, 2 ** 31)
        ? { type: "ack", bytes: data.bytes }
        : null;
    case "launch":
      return BRIDGE_AGENTS.includes(data.agent)
        ? { type: "launch", agent: data.agent }
        : null;
    case "input":
      return typeof data.data === "string" &&
        data.data.length > 0 &&
        data.data.length <= MAX_INPUT
        ? { type: "input", data: data.data }
        : null;
    default:
      return null;
  }
}

export function createRateLimiter(
  limits = RATE,
  now = () => performance.now(),
) {
  let start = 0,
    messages = 0,
    chars = 0;
  return (length) => {
    const t = now();
    if (t - start >= limits.windowMs) {
      start = t;
      messages = chars = 0;
    }
    if (messages + 1 > limits.messages || chars + length > limits.chars)
      return false;
    messages++;
    chars += length;
    return true;
  };
}
