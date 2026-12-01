// Network egress configuration for the /bridge page. Pure, no DOM access.
//
// WISP_HOST is the ONE host the bridge will ever open a Wisp WebSocket to.
// It is a source constant, set by a reviewed commit at deploy time, never read
// from the URL, the parent or the guest. Empty means the guest is always
// offline and any `net` field in a boot message is refused.
export const WISP_HOST = "";
export const WISP_PATH = "/wisp";

// Session token minted by the Wisp service (wisp/token.mjs):
// v1.<expiry unix seconds>.<16 random bytes hex>.<HMAC-SHA256 base64url>.
export const TOKEN_RE = /^v1\.\d{10}\.[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/;

// The only URL shape ever produced: wss://<WISP_HOST>/wisp?t=<token>. The
// parent supplies a token, never a URL; a malformed token or an unset host
// gives "" (offline).
export function wispUrl(token, host = WISP_HOST) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return "";
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return "";
  return "wss://" + host + WISP_PATH + "?t=" + token;
}
