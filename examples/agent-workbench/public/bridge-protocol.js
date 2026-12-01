// Pure helpers for the rvm.guest.v1 postMessage contract. No DOM access.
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

// The origins this deployment lets drive the bridge, from its own
// /bridge-parents.json. Anything unreachable or malformed means nobody.
const ORIGIN_RE = /^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*(:\d+)?$/;
export function parseParents(body) {
  const list = body && typeof body === "object" ? body.parents : null;
  if (body?.v !== 1 || !Array.isArray(list) || list.length > 4) return [];
  return list.every((o) => typeof o === "string" && ORIGIN_RE.test(o))
    ? list
    : [];
}

// The direct parent, but only when this deployment names it. A same-origin
// parent is always allowed: it could read this page anyway.
export function pinnedParentOf(win, parents) {
  const origin = parentOriginOf(win);
  if (!origin) return null;
  return origin === win.location.origin || parents.includes(origin)
    ? origin
    : null;
}

export async function loadParents(fetcher = fetch) {
  try {
    const res = await fetcher("/bridge-parents.json", {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    return res.ok ? parseParents(await res.json()) : [];
  } catch {
    return [];
  }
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
      return s && { type: "boot", ...s };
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
