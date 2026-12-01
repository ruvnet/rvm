// Builders for TLS ClientHello bytes, shared by the wisp tests.
export const enc = (s) => new TextEncoder().encode(s);
export const u16 = (n) => [n >> 8, n & 255];
export const ext = (type, data) => [...u16(type), ...u16(data.length), ...data];
export const sniExt = (...names) => {
  const list = names.flatMap((n) => [0, ...u16(enc(n).length), ...enc(n)]);
  return ext(0, [...u16(list.length), ...list]);
};
// A realistic TLS 1.3 style ClientHello body (no record header).
export function helloBody(exts, pad = 0) {
  const all = [...exts, ...(pad ? ext(21, new Array(pad).fill(0)) : [])];
  const suites = [0x13, 0x01, 0x13, 0x02, 0xc0, 0x2f];
  return [3, 3, ...new Array(32).fill(7), 32, ...new Array(32).fill(9), ...u16(suites.length), ...suites, 1, 0, ...u16(all.length), ...all];
}
export const record = (payload, type = 0x16) => [type, 3, 1, ...u16(payload.length), ...payload];
export const handshakeOf = (body) => [1, (body.length >> 16) & 255, (body.length >> 8) & 255, body.length & 255, ...body];
export const hello = (host, opts = {}) => {
  const exts = [...(host === null ? [] : sniExt(...[].concat(host))), ...ext(43, [2, 3, 4]), ...(opts.extra ?? [])];
  return Uint8Array.from(record(handshakeOf(helloBody(exts, opts.pad))));
};
