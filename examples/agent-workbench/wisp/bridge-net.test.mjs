import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseCommand } from "../public/bridge-protocol.js";
import { TOKEN_RE, WISP_HOST, wispUrl } from "../public/net-config.js";
import { signToken } from "./gate.mjs";

const { token } = await signToken("k".repeat(40));
const boot = { v: 1, type: "boot", cols: 80, rows: 24 };

test("boot without net is unchanged (offline by default)", () => {
  assert.deepEqual(parseCommand(boot), { type: "boot", cols: 80, rows: 24 });
});

test("boot accepts only a well-formed token under net, and keeps nothing else", () => {
  assert.deepEqual(parseCommand({ ...boot, net: { token } }), {
    type: "boot", cols: 80, rows: 24, net: { token },
  });
  assert.deepEqual(parseCommand({ ...boot, net: { token, url: "wss://evil.example/", host: "evil" } }).net, { token });
});

test("any other net value is dropped: the boot proceeds offline, nothing partial is kept", () => {
  const bad = [
    null, true, 1, "", token, "wss://evil.example.com/wisp", ["x"], [token], {}, { token: "" },
    { token: token + "x" }, { token: token.slice(1) }, { token: " " + token }, { token: token + "\n" },
    { token: 5 }, { token: { toString: () => token } }, { url: "wss://evil.example.com/wisp" },
    { token: "v1.1.2.3" }, { token: token.replace("v1", "v2") },
    Object.create({ token }), Object.assign(Object.create(null), { token }),
  ];
  for (const net of bad)
    assert.deepEqual(parseCommand({ ...boot, net }), { type: "boot", cols: 80, rows: 24 }, JSON.stringify(net));
  // a bad size still wins over a good net
  assert.equal(parseCommand({ ...boot, cols: 10, net: { token } }), null);
});

test("the token format is one regex shared by the bridge and the service", () => {
  assert.match(token, TOKEN_RE);
});

test("wispUrl builds only wss://<configured host>/wisp?t=<token>", () => {
  assert.equal(wispUrl(token, "wisp.example.com"), "wss://wisp.example.com/wisp?t=" + token);
  assert.equal(wispUrl("junk", "wisp.example.com"), "");
  assert.equal(wispUrl(token, ""), "");
  for (const host of ["wisp.example.com/x", "wisp.example.com:8080", "u@wisp.example.com", "wisp.example.com?x=", "WISP.example.com", "localhost", "-", "a b.example.com"])
    assert.equal(wispUrl(token, host), "", host);
});

test("shipped default: no Wisp host, so a build that is not configured stays offline", () => {
  assert.equal(WISP_HOST, "");
  assert.equal(wispUrl(token), "");
});

test("bridge.js builds the URL only through wispUrl and reports net on hello and state", async () => {
  const src = await readFile(new URL("../public/bridge.js", import.meta.url), "utf8");
  assert.match(src, /netUrl = cmd\.net \? wispUrl\(cmd\.net\.token\) : ""/);
  assert.match(src, /createGuest\(\{ images, netUrl,/);
  assert.doesNotMatch(src, /netUrl:\s*["'`]wss?:/);
  assert.match(src, /net: WISP_HOST \? "on" : "off"/);
  assert.match(src, /type: "state", state, net: netNow\(\)/);
});
