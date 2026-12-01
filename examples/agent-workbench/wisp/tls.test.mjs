import assert from "node:assert/strict";
import test from "node:test";
import { MAX_HELLO, checkClientHello } from "./tls.mjs";

import { enc, ext, handshakeOf, hello, helloBody, record, sniExt } from "./tls-fixture.mjs";
const check = (bytes, host = "api.anthropic.com") => checkClientHello(bytes, host);

test("a ClientHello whose SNI is exactly the CONNECT host passes (ASCII case-insensitive)", () => {
  assert.equal(check(hello("api.anthropic.com")).status, "ok");
  assert.equal(check(hello("API.Anthropic.COM")).status, "ok");
  assert.equal(check(hello("chatgpt.com"), "chatgpt.com").status, "ok");
});

test("mismatched, absent, multiple, dotted and lookalike SNI fail closed", () => {
  const cases = [
    ["a different Cloudflare site", hello("example.com"), "sni-mismatch"],
    ["trailing dot", hello("api.anthropic.com."), "sni-mismatch"],
    ["subdomain", hello("x.api.anthropic.com"), "sni-mismatch"],
    ["parent", hello("anthropic.com"), "sni-mismatch"],
    ["lookalike", hello("api.anthropic.com.evil.com"), "sni-mismatch"],
    ["ip literal", hello("160.79.104.10"), "sni-mismatch"],
    ["no sni", hello(null), "no-sni"],
    ["two names", hello(["api.anthropic.com", "example.com"]), "multiple-sni"],
    ["non-ascii name", hello("api.anthropic.comé"), "sni-mismatch"],
  ];
  for (const [name, bytes, reason] of cases) {
    const v = check(bytes);
    assert.deepEqual([name, v.status, v.reason], [name, "bad", reason]);
  }
  assert.equal(check(hello("example.com"), "example.com").status, "ok"); // control
});

test("ECH (and old ESNI) fails closed, since the real name would be hidden", () => {
  assert.equal(check(hello("api.anthropic.com", { extra: ext(0xfe0d, [0, 0, 1, 2]) })).reason, "ech");
  assert.equal(check(hello("api.anthropic.com", { extra: ext(0xffce, [1]) })).reason, "ech");
});

test("non-TLS first bytes are refused immediately", () => {
  for (const [name, bytes] of [
    ["http", enc("GET / HTTP/1.1\r\nHost: api.anthropic.com\r\n\r\n")],
    ["ssh", enc("SSH-2.0-x\r\n")],
    ["alert record", Uint8Array.from(record([2, 40], 0x15))],
    ["app data record", Uint8Array.from(record([1, 2, 3, 4], 0x17))],
    ["sslv2 hello", Uint8Array.from([0x80, 0x2e, 1, 0, 2])],
    ["wrong version", Uint8Array.from([0x16, 9, 9, 0, 5, 1, 0, 0, 1, 0])],
    ["handshake but ServerHello", Uint8Array.from(record([2, 0, 0, 40, ...new Array(40).fill(0)]))],
    ["zero-length record", Uint8Array.from([0x16, 3, 1, 0, 0])],
    ["oversize record", Uint8Array.from([0x16, 3, 1, 0xff, 0xff])],
  ])
    assert.equal(check(bytes).status, "bad", name);
});

test("partial input asks for more; a bad first byte is decided at once", () => {
  const h = hello("api.anthropic.com");
  for (const n of [0, 1, 4, 5, 6, 9, 40, h.length - 1]) assert.equal(check(h.subarray(0, n)).status, "need-more", String(n));
  assert.equal(check(Uint8Array.of(0x47)).status, "bad");
  // a header that is already wrong inside a partial record is refused early
  assert.equal(check(Uint8Array.from([0x16, 3, 1, 0x02, 0x00, 2, 0, 0])).status, "bad");
});

test("a ClientHello split across several TLS records is reassembled", () => {
  const hs = handshakeOf(helloBody([...sniExt("api.anthropic.com"), ...ext(43, [2, 3, 4])]));
  const a = hs.slice(0, 7), b = hs.slice(7, 40), c = hs.slice(40);
  const wire = Uint8Array.from([...record(a), ...record(b), ...record(c)]);
  assert.equal(check(wire).status, "ok");
  assert.equal(check(wire.subarray(0, wire.length - 3)).status, "need-more");
  // mismatch is still caught when fragmented
  const hs2 = handshakeOf(helloBody(sniExt("example.com")));
  const w2 = Uint8Array.from([...record(hs2.slice(0, 20)), ...record(hs2.slice(20))]);
  assert.equal(check(w2).reason, "sni-mismatch");
  // a non-handshake record in the middle of the hello is refused
  const w3 = Uint8Array.from([...record(hs.slice(0, 20)), ...record(hs.slice(20), 0x17)]);
  assert.equal(check(w3).reason, "not-tls-handshake");
  // byte-by-byte arrival reaches the same verdict
  let verdict;
  for (let n = 1; n <= wire.length; n++) {
    verdict = check(wire.subarray(0, n));
    if (verdict.status !== "need-more") break;
  }
  assert.equal(verdict.status, "ok");
});

test("buffering is bounded: oversized hellos are refused", () => {
  const huge = Uint8Array.from(record(handshakeOf(helloBody(sniExt("api.anthropic.com"), MAX_HELLO))));
  assert.equal(check(huge).status, "bad");
  const header = Uint8Array.from([0x16, 3, 1, 0x40, 0, 1, 0xff, 0xff, 0xff]);
  assert.equal(check(header).reason, "bad-hello-length");
  assert.equal(check(new Uint8Array(40000).fill(0x16)).status, "bad");
});

test("malformed bodies are refused: truncated, extension overrun, duplicate extensions, trailing junk", () => {
  const good = hello("api.anthropic.com");
  const withLen = (body) => Uint8Array.from(record(handshakeOf(body)));
  const body = helloBody([...sniExt("api.anthropic.com")]);
  assert.equal(check(withLen(body.slice(0, 50))).status, "bad");
  assert.equal(check(withLen([...body, 0])).status, "bad", "extensions must end the message");
  assert.equal(check(withLen(helloBody([...sniExt("api.anthropic.com"), ...sniExt("api.anthropic.com")]))).reason, "malformed-hello");
  const lying = [...body];
  lying[lying.length - body.length + 2 + 32 + 1 + 32] = 0xff; // absurd cipher suite length
  assert.equal(check(withLen(lying)).status, "bad");
  assert.equal(check(good).status, "ok");
});
