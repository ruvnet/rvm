import assert from "node:assert/strict";
import test from "node:test";
import {
  ALLOWED_HOSTS,
  ALLOWED_PORTS,
  REASON,
  checkTarget,
  decodeHost,
  isBlockedAddress,
  vetResolved,
} from "./policy.mjs";

const bytes = (s) => new TextEncoder().encode(s);
const check = (host, port = 443) => checkTarget(bytes(host), port);

test("every allowlisted host is admitted on 443 and nothing else is on the list", () => {
  assert.deepEqual(ALLOWED_PORTS, [443]);
  for (const h of ALLOWED_HOSTS) {
    assert.ok(Object.isFrozen(ALLOWED_HOSTS));
    assert.deepEqual(check(h), { ok: true, host: h }, h);
    assert.match(h, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "plain lowercase hostnames only");
    assert.ok(!h.startsWith("*"), "no wildcards");
  }
  assert.equal(new Set(ALLOWED_HOSTS).size, ALLOWED_HOSTS.length);
});

// Each row: [what it is, host bytes as sent in the CONNECT packet].
const hostile = [
  ["IPv4 literal", "93.184.216.34"],
  ["loopback", "127.0.0.1"],
  ["metadata", "169.254.169.254"],
  ["rfc1918 10/8", "10.0.0.1"],
  ["rfc1918 192.168", "192.168.1.1"],
  ["rfc1918 172.16", "172.16.0.1"],
  ["cgnat", "100.64.0.1"],
  ["decimal ip of 127.0.0.1", "2130706433"],
  ["decimal ip of 169.254.169.254", "2852039166"],
  ["hex ip", "0x7f000001"],
  ["hex dotted ip", "0x7f.0x0.0x0.0x1"],
  ["octal ip", "0177.0.0.1"],
  ["octal ip 2", "017700000001"],
  ["short ip", "127.1"],
  ["ipv6 loopback", "::1"],
  ["bracketed ipv6 loopback", "[::1]"],
  ["v4-mapped private", "[::ffff:10.0.0.1]"],
  ["v4-mapped private bare", "::ffff:10.0.0.1"],
  ["v4-mapped hex", "::ffff:a00:1"],
  ["ULA", "fd00::1"],
  ["link-local v6", "fe80::1"],
  ["trailing dot", "api.anthropic.com."],
  ["double trailing dot", "api.anthropic.com.."],
  ["leading dot", ".api.anthropic.com"],
  ["userinfo prefix", "api.anthropic.com@evil.com"],
  ["userinfo suffix", "evil.com@api.anthropic.com"],
  ["userinfo with colon", "api.anthropic.com:443@evil.com"],
  ["host with port inside", "api.anthropic.com:443"],
  ["host with path", "api.anthropic.com/"],
  ["host with query", "api.anthropic.com?x"],
  ["host with backslash", "api.anthropic.com\\@evil.com"],
  ["host with space", "api.anthropic.com evil.com"],
  ["host with tab", "api.anthropic.com\t"],
  ["host with NUL", "api.anthropic.com\0.evil.com"],
  ["host with newline", "api.anthropic.com\n"],
  ["subdomain of allowed", "evil.api.anthropic.com"],
  ["subdomain of allowed 2", "x.github.com"],
  ["subdomain of allowed 3", "gist.github.com"],
  ["parent domain", "anthropic.com"],
  ["lookalike suffix", "api.anthropic.com.evil.com"],
  ["lookalike prefix", "evilapi.anthropic.com"],
  ["lookalike hyphen", "api-anthropic.com"],
  ["lookalike typo", "api.anthropic.co"],
  ["lookalike tld", "api.anthropic.com.au"],
  ["lookalike openai", "api.openai.com.evil.com"],
  ["lookalike github", "github.com.evil.com"],
  ["idn homoglyph (cyrillic a)", "аpi.anthropic.com"],
  ["idn fullwidth dots", "api．anthropic．com"],
  ["idn ideographic dot", "api。anthropic。com"],
  ["idn soft hyphen", "api.anthro­pic.com"],
  ["idn zero width", "api.anthropic.com​"],
  ["punycode lookalike", "xn--pi-7ma.anthropic.com"],
  ["empty label", "api..anthropic.com"],
  ["percent encoded dot", "api%2eanthropic.com"],
  ["percent encoded host", "%61pi.anthropic.com"],
  ["localhost", "localhost"],
  ["localhost subdomain", "evil.localhost"],
  ["internal name", "metadata.google.internal"],
  ["wildcard", "*.anthropic.com"],
  ["empty", ""],
  ["ip-like dotted trailing", "1.2.3.4."],
];

test("hostile hosts are refused", () => {
  for (const [name, host] of hostile) {
    const v = check(host);
    assert.equal(v.ok, false, `${name}: ${JSON.stringify(host)} must be refused`);
  }
});

test("IP literals get the ip-literal reason, malformed bytes the malformed reason", () => {
  assert.equal(check("127.0.0.1").reason, REASON.ipLiteral);
  assert.equal(check("[::ffff:10.0.0.1]").reason, REASON.ipLiteral);
  assert.equal(check("0x7f000001").reason, REASON.ipLiteral);
  assert.equal(check("2130706433").reason, REASON.ipLiteral);
  assert.equal(check("evil.com").reason, REASON.notAllowed);
  assert.equal(check("").reason, REASON.malformed);
  assert.equal(checkTarget(Uint8Array.of(0xff, 0xfe), 443).reason, REASON.malformed);
  assert.equal(checkTarget(new Uint8Array(254).fill(97), 443).reason, REASON.malformed);
  assert.equal(checkTarget(null, 443).reason, REASON.malformed);
  assert.equal(checkTarget(undefined, 443).reason, REASON.malformed);
});

test("ASCII case folding is the only normalization", () => {
  assert.equal(check("API.Anthropic.COM").ok, true);
  assert.equal(check("API.ANTHROPIC.COM").host, "api.anthropic.com");
  // Turkish dotless i and Kelvin sign must not fold into ASCII letters.
  assert.equal(check("api.anthropic.com".replace("i", "ı")).ok, false);
  assert.equal(checkTarget("\u212a.test", 443, ["k.test"]).ok, false);
  assert.equal(check("gıthub.com").ok, false);
});

test("only port 443 is admitted", () => {
  for (const port of [0, 1, 22, 25, 53, 80, 444, 8080, 8443, 65535, 65536, -1, 443.5, NaN, "443", null, undefined])
    assert.equal(checkTarget("api.anthropic.com", port).ok, false, String(port));
  assert.equal(checkTarget("api.anthropic.com", 443).ok, true);
});

test("a custom list (test seam) is exact membership too", () => {
  assert.equal(checkTarget("echo.test", 443, ["echo.test"]).ok, true);
  assert.equal(checkTarget("x.echo.test", 443, ["echo.test"]).ok, false);
  assert.equal(checkTarget("api.anthropic.com", 443, ["echo.test"]).ok, false);
});

test("decodeHost rejects non-ASCII, control bytes and bad UTF-8", () => {
  assert.equal(decodeHost(bytes("api.anthropic.com")), "api.anthropic.com");
  for (const b of [bytes("é.com"), bytes("a b"), Uint8Array.of(0x61, 0x00), Uint8Array.of(0xc3, 0x28), new Uint8Array(0)])
    assert.equal(decodeHost(b), null);
  assert.equal(decodeHost("string"), null);
});

const blockedAddrs = [
  "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255",
  "127.0.0.1", "127.255.255.254", "169.254.169.254", "169.254.0.1", "172.16.0.1",
  "172.31.255.255", "192.0.0.1", "192.0.2.1", "192.168.0.1", "198.18.0.1", "198.19.255.255",
  "198.51.100.7", "203.0.113.9", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
  "::", "::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "::ffff:a9fe:a9fe", "::ffff:c0a8:1",
  "::10.0.0.1", "::ffff:0:127.0.0.1", "::ffff:0:a00:1", "fd00:ec2::254", "0:0:0:0:0:ffff:a00:1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%eth0", "fec0::1", "ff02::1",
  "64:ff9b::7f00:1", "2002:7f00:1::1", "2002:0a00:0001::", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
  "2001:db8::1", "not-an-ip", "", "1.2.3", "256.1.1.1", "1.2.3.4.5", "1::2::3", 5, null,
];
const publicAddrs = ["160.79.104.10", "140.82.112.3", "93.184.216.34", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2607:6bc0::10", "2606:4700:4400::6812:29f1", "2002:5db8:d822::1", "::ffff:8.8.8.8"];

test("resolved addresses: private, loopback, metadata, CGNAT, link-local, ULA and mapped forms are blocked", () => {
  for (const a of blockedAddrs) assert.equal(isBlockedAddress(a), true, String(a));
  for (const a of publicAddrs) assert.equal(isBlockedAddress(a), false, a);
});

test("one bad answer blocks the whole resolution (mixed record sets)", () => {
  assert.equal(vetResolved(["160.79.104.10"]).ok, true);
  assert.equal(vetResolved(["160.79.104.10", "10.0.0.5"]).ok, false);
  assert.equal(vetResolved(["2607:6bc0::10", "::1"]).ok, false);
  assert.equal(vetResolved([]).ok, false);
  assert.equal(vetResolved(undefined).ok, false);
});

test("probe table from review: host spellings stay refused, ports 0/80/443.5 refused", () => {
  assert.equal(check("API.ANTHROPIC.COM").ok, true);
  for (const h of ["api.anthropic.com.", "api.anthropic.com\0", "api.anthropic.com@evil.com", "xn--api-anthropic.com", "\uff41pi.anthropic.com", "api.anthropic.com:443", "github.com\t", "[::1]", "2130706433", "0x7f.1", "1.1"])
    assert.equal(check(h).ok, false, JSON.stringify(h));
  for (const port of [0, 80, 443.5]) assert.equal(checkTarget("api.anthropic.com", port).ok, false);
});
