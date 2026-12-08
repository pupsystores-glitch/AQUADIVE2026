// Rate-limit key of a remote address (OD-18.18 S-4). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// The per-address identity limits (guest creation, failed credentials, logout; limits.ts) used
// to key on the full textual address. One IPv6 host can rotate through many addresses of its
// /64 (privacy addresses, RFC 8981), and a subscriber is normally given at least a whole /64,
// so every new address would have started a fresh budget. addressKey() maps an address to the
// key of the network that controls it:
//
//   IPv4 a.b.c.d                      → "v4:a.b.c.d" (dotted decimal, no leading zeros)
//   IPv4-mapped IPv6 ::ffff:a.b.c.d   → the same key as a.b.c.d, however the IPv6 is written
//   any other IPv6                    → "v6:hhhh:hhhh:hhhh:hhhh/64", its /64 prefix as four
//                                       lower-case 4-digit groups: every address of one /64, in
//                                       every spelling (compressed or expanded, any case, dotted
//                                       tail, zone id), gives the same key
//   anything else                     → "invalid", ONE shared key: an empty, undefined, overlong
//                                       or malformed value never gets a budget of its own (fail
//                                       closed), whatever its spelling
//
// Pure and total: no I/O, no DNS, no state, never throws; one input always gives one key.
// Trust is unchanged: the input is the socket's peer address (app.ts sets trustProxy: false).
// Nothing here reads a forwarded header or adds a proxy policy.

/** The one key shared by every value that is not an IPv4 or IPv6 address. */
export const INVALID_ADDRESS_KEY = "invalid";

/** "0000:0000:0000:0000:0000:ffff:255.255.255.255" is 45 characters; the rest is a zone id. */
const MAX_ADDRESS_LENGTH = 64;
const DEC_OCTET = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)$/;
const HEXTET = /^[0-9a-f]{1,4}$/;
/** Address characters, then an optional zone id (RFC 4007; dropped, the /64 key ignores it). */
const IPV6_SHAPE = /^([0-9A-Fa-f:.]+)(?:%[0-9A-Za-z._~-]+)?$/;

export function addressKey(address: unknown): string {
  if (typeof address !== "string" || address.length > MAX_ADDRESS_LENGTH) {
    return INVALID_ADDRESS_KEY;
  }
  const v4 = parseIPv4(address);
  if (v4 !== null) return ipv4Key(v4);
  const v6 = parseIPv6(address);
  if (v6 === null) return INVALID_ADDRESS_KEY;
  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
    return ipv4Key([v6[6]! >> 8, v6[6]! & 0xff, v6[7]! >> 8, v6[7]! & 0xff]);
  }
  return `v6:${v6
    .slice(0, 4)
    .map((g) => g.toString(16).padStart(4, "0"))
    .join(":")}/64`;
}

const ipv4Key = (octets: readonly number[]) => `v4:${octets.join(".")}`;

/** Four strict decimal octets, or null. */
function parseIPv4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const p of parts) {
    if (!DEC_OCTET.test(p)) return null;
    octets.push(Number(p));
  }
  return octets;
}

/** The eight 16-bit groups of an IPv6 address (RFC 4291 §2.2 text forms), or null. */
function parseIPv6(text: string): number[] | null {
  const shape = IPV6_SHAPE.exec(text);
  if (shape === null) return null;
  let s = shape[1]!.toLowerCase();
  if (!s.includes(":")) return null;
  if (s.includes(".")) {
    // A dotted IPv4 tail stands for the last two groups; it is valid only at the very end.
    const at = s.lastIndexOf(":");
    const tail = parseIPv4(s.slice(at + 1));
    if (tail === null) return null;
    const hi = ((tail[0]! << 8) | tail[1]!).toString(16);
    const lo = ((tail[2]! << 8) | tail[3]!).toString(16);
    s = `${s.slice(0, at + 1)}${hi}:${lo}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (h: string) => (h === "" ? [] : h.split(":"));
  const head = groupsOf(halves[0]!);
  const tail = halves.length === 2 ? groupsOf(halves[1]!) : [];
  const explicit = head.length + tail.length;
  // Without "::" all eight groups are written; "::" stands for at least one zero group.
  if (halves.length === 1 ? explicit !== 8 : explicit > 7) return null;
  const words: number[] = [];
  for (const g of [...head, ...Array<string>(8 - explicit).fill("0"), ...tail]) {
    if (!HEXTET.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}
