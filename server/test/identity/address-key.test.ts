// OD-18.18 S-4: the per-address identity limits (guest creation, failed credentials, logout) are
// keyed by addressKey(): an IPv4 address, an IPv4-mapped IPv6 address as its IPv4, any other IPv6
// address by its /64, and every malformed value under one shared key.
//
// Sections: the pure function (with Node's own address parsers as an independent oracle), the
// AddressLimiter, the service's decisions, and the HTTP routes with Fastify's injected peer
// address. Everything runs against the in-memory MemoryIdentityStore. S-4 changes no SQL
// statement: the limits are applied before any store call.
import { BlockList, isIP } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { addressKey, INVALID_ADDRESS_KEY } from "../../src/identity/address-key";
import { SESSION_COOKIE } from "../../src/identity/cookie";
import { AddressLimiter, WindowLimiter } from "../../src/identity/limits";
import { IdentityService, type IdentityOptions } from "../../src/identity/service";
import { newSecret } from "../../src/identity/tokens";
import { ORIGIN, startIdentityApp, type IdentityApp } from "../helpers/identity-app";
import { MemoryIdentityStore } from "../helpers/memory-identity-store";

/** The key of 2001:db8:0:1::/64 (documentation prefix, RFC 3849). */
const NET_A = "v6:2001:0db8:0000:0001/64";
/** Five different addresses inside NET_A: what privacy-address rotation produces. */
const NET_A_HOSTS = [
  "2001:db8:0:1::1",
  "2001:db8:0:1:a:b:c:d",
  "2001:db8:0:1:1234:5678:9abc:def0",
  "2001:db8:0:1:ffff:ffff:ffff:ffff",
  "2001:DB8:0:1:8000::",
];
/** An address in another /64 of the same /48. */
const NET_B = "2001:db8:0:2::1";

const SAME_ADDRESS_SPELLINGS = [
  "2001:db8:0:1::1",
  "2001:DB8:0:1::1",
  "2001:0db8:0000:0001:0000:0000:0000:0001",
  "2001:db8:0:1:0:0:0:1",
  "2001:db8:0:1:0::1",
  "2001:db8:0:1::0:1",
  "2001:db8:0:1::0.0.0.1",
  "2001:db8:0:1::1%eth0",
  "2001:db8:0:1::1%3",
];

const MAPPED_SPELLINGS = [
  "::ffff:192.0.2.1",
  "::FFFF:192.0.2.1",
  "::ffff:c000:201",
  "::ffff:C000:0201",
  "0:0:0:0:0:ffff:192.0.2.1",
  "0000:0000:0000:0000:0000:ffff:c000:0201",
  "0::ffff:192.0.2.1",
  "::0:ffff:c000:201",
  "::ffff:192.0.2.1%eth0",
];

const MALFORMED_STRINGS = [
  "",
  " ",
  "localhost",
  "example.com",
  // IPv4
  "192.0.2",
  "192.0.2.1.5",
  "192.0.2.01",
  "192.0.2.001",
  "256.0.0.1",
  "192.0.2.-1",
  "+192.0.2.1",
  "0x7f.0.0.1",
  "1e2.0.0.1",
  " 192.0.2.1",
  "192.0.2.1 ",
  "192.0.2.1\n",
  "192.0.2.1%eth0",
  "192.0.2.1:443",
  "192.0.2.1/32",
  "１９２.0.2.1", // full-width digits
  "192.0.2.١", // Arabic-Indic digit
  // IPv6
  ":",
  ":::",
  "1:::2",
  "2001:db8::1::2",
  ":2001:db8::1",
  "2001:db8::1:",
  "1:2:3:4:5:6:7",
  "1:2:3:4:5:6:7:8:9",
  "1:2:3:4:5:6:7:8::",
  "::1:2:3:4:5:6:7:8",
  "2001:db8::12345",
  "2001:db8::g",
  "2001:db8::1%",
  "2001:db8::1%eth 0",
  "2001:db8::1%%eth0",
  "2001:db8::1%eth0%1",
  "[2001:db8::1]",
  "2001:db8::1/64",
  "2001:db8::1 ",
  " 2001:db8::1",
  "2001:db8::1\u0000",
  "::ffff:192.0.2.256",
  "::ffff:192.0.2",
  "::ffff:192.0.2.01",
  "::ffff:1.2.3.4:5",
  "1.2.3.4::",
  "::1.2.3.4.5",
  "1:2:3:4:5:6:7:1.2.3.4",
  `0000:0000:0000:0000:0000:0000:0000:0001%${"z".repeat(25)}`, // 65 characters: over the cap
];

describe("addressKey: IPv4", () => {
  it("keys an IPv4 address by its dotted-decimal text", () => {
    expect(addressKey("192.0.2.1")).toBe("v4:192.0.2.1");
    expect(addressKey("127.0.0.1")).toBe("v4:127.0.0.1");
    expect(addressKey("0.0.0.0")).toBe("v4:0.0.0.0");
    expect(addressKey("255.255.255.255")).toBe("v4:255.255.255.255");
    expect(addressKey("192.0.2.2")).not.toBe(addressKey("192.0.2.1"));
  });
});

describe("addressKey: IPv6", () => {
  it("every textual representation of one address gives one key", () => {
    for (const s of SAME_ADDRESS_SPELLINGS) expect(addressKey(s), s).toBe(NET_A);
    // The longest accepted input: 64 characters (a 24-character zone id).
    const longest = `0000:0000:0000:0000:0000:0000:0000:0001%${"z".repeat(24)}`;
    expect(longest).toHaveLength(64);
    expect(addressKey(longest)).toBe("v6:0000:0000:0000:0000/64");
  });

  it("every address inside one /64 gives that /64's key (privacy-address rotation)", () => {
    for (const s of [
      ...NET_A_HOSTS,
      "2001:db8:0:1::",
      "2001:db8::1:0:0:0:1", // "::" stands for the third group here
      "2001:db8:0:1:1::",
      "2001:db8:0:1::192.0.2.1",
    ]) {
      expect(addressKey(s), s).toBe(NET_A);
    }
  });

  it("different /64 prefixes give different keys; the boundary is bit 64", () => {
    const addresses = [
      "2001:db8:0:1::1",
      NET_B,
      "2001:db8:0:3::1", // differs from NET_B in bit 64, the last bit of the prefix
      "2001:db8:0:10::1",
      "2001:db8:0:1000::1",
      "2001:db8:1:1::1",
      "2001:db9:0:1::1",
      "3001:db8:0:1::1",
      "2001:db8::1",
    ];
    const keys = addresses.map(addressKey);
    expect(new Set(keys).size).toBe(addresses.length);
    expect(addressKey(NET_B)).toBe("v6:2001:0db8:0000:0002/64");
    // Bit 65 is the first bit of the interface identifier: same /64.
    expect(addressKey("2001:db8:0:1:8000::")).toBe(addressKey("2001:db8:0:1::"));
  });

  it("an IPv4-mapped IPv6 address is keyed as its IPv4 address, in every spelling", () => {
    for (const s of MAPPED_SPELLINGS) expect(addressKey(s), s).toBe("v4:192.0.2.1");
    expect(addressKey("::ffff:127.0.0.1")).toBe(addressKey("127.0.0.1"));
    expect(addressKey("::ffff:192.0.2.2")).toBe("v4:192.0.2.2");
    expect(addressKey("0000:0000:0000:0000:0000:ffff:255.255.255.255")).toBe("v4:255.255.255.255");
  });

  it("only ::ffff:0:0/96 is IPv4: compatible, translated, NAT64 and loopback stay IPv6", () => {
    const zeroNet = "v6:0000:0000:0000:0000/64";
    expect(addressKey("::")).toBe(zeroNet);
    expect(addressKey("::1")).toBe(zeroNet);
    expect(addressKey("::192.0.2.1")).toBe(zeroNet); // deprecated IPv4-compatible form
    expect(addressKey("::ffff:0:192.0.2.1")).toBe(zeroNet); // IPv4-translated (RFC 2765)
    expect(addressKey("0:0:0:0:1:ffff:c000:201")).toBe(zeroNet);
    expect(addressKey("64:ff9b::192.0.2.1")).toBe("v6:0064:ff9b:0000:0000/64");
    expect(addressKey("::1")).not.toBe(addressKey("127.0.0.1"));
  });
});

describe("addressKey: malformed or unexpected values", () => {
  it("all share ONE key, so no spelling of garbage gets a budget of its own", () => {
    const values: unknown[] = [
      ...MALFORMED_STRINGS,
      undefined,
      null,
      42,
      0x7f000001,
      true,
      {},
      ["192.0.2.1"],
      { toString: () => "192.0.2.1" },
    ];
    for (const v of values) expect(addressKey(v), JSON.stringify(v)).toBe(INVALID_ADDRESS_KEY);
  });

  it("keys never collide across families: v4:, v6: or the invalid key, nothing else", () => {
    for (const s of [...SAME_ADDRESS_SPELLINGS, ...MAPPED_SPELLINGS, ...MALFORMED_STRINGS]) {
      expect(addressKey(s)).toMatch(
        /^(?:v4:\d{1,3}(?:\.\d{1,3}){3}|v6:[0-9a-f]{4}(?::[0-9a-f]{4}){3}\/64|invalid)$/,
      );
    }
  });

  it("accepts exactly what node:net isIP accepts, for every test string up to 64 characters", () => {
    for (const s of [...SAME_ADDRESS_SPELLINGS, ...MAPPED_SPELLINGS, ...MALFORMED_STRINGS]) {
      if (s.length > 64) continue;
      expect(addressKey(s) !== INVALID_ADDRESS_KEY, JSON.stringify(s)).toBe(isIP(s) !== 0);
    }
  });
});

describe("addressKey: generated addresses against Node's own parsers (WHATWG URL, BlockList)", () => {
  /** Deterministic xorshift32: the same addresses on every run (no Math.random). */
  function generator(seed: number) {
    let x = seed | 0;
    return () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return x >>> 0;
    };
  }
  const hex4 = (w: number) => w.toString(16).padStart(4, "0");
  const dotted = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

  it("2,000 IPv6 addresses: all spellings agree, /64 siblings share the key, other /64s do not", () => {
    const next = generator(0x2545f491);
    for (let i = 0; i < 2_000; i++) {
      const w = Array.from({ length: 8 }, () => next() & 0xffff);
      // Zero runs in different places exercise "::" compression.
      for (let j = i % 9; j < Math.min(8, (i % 9) + (i % 4)); j++) w[j] = 0;
      if (w.slice(0, 5).every((g) => g === 0) && w[5] === 0xffff) w[5] = 0; // not IPv4-mapped
      const expanded = w.map(hex4).join(":");
      const canonical = new URL(`http://[${expanded}]/`).hostname.slice(1, -1); // RFC 5952 form
      const spellings = [
        expanded,
        expanded.toUpperCase(),
        canonical,
        w.map((g) => g.toString(16)).join(":"),
        `${w.slice(0, 6).map(hex4).join(":")}:${dotted(w[6]!, w[7]!)}`,
        `${canonical}%eth0`,
      ];
      const key = `v6:${w.slice(0, 4).map(hex4).join(":")}/64`;
      const net = new BlockList();
      net.addSubnet(`${w.slice(0, 4).map(hex4).join(":")}::`, 64, "ipv6");
      for (const s of spellings) {
        expect(addressKey(s), s).toBe(key);
        expect(isIP(s), s).toBe(6);
      }
      expect(net.check(canonical, "ipv6")).toBe(true);
      // A sibling in the same /64 (random interface identifier).
      const sibling = [...w.slice(0, 4), ...Array.from({ length: 4 }, () => next() & 0xffff)];
      const siblingText = new URL(`http://[${sibling.map(hex4).join(":")}]/`).hostname.slice(1, -1);
      expect(net.check(siblingText, "ipv6")).toBe(true);
      expect(addressKey(siblingText)).toBe(key);
      // One flipped bit inside the /64 prefix: another network.
      const bit = next() % 64;
      const other = [...w];
      other[bit >> 4] = other[bit >> 4]! ^ (0x8000 >> (bit & 15));
      const otherText = other.map(hex4).join(":");
      expect(net.check(otherText, "ipv6")).toBe(false);
      expect(addressKey(otherText)).not.toBe(key);
    }
  });

  it("2,000 IPv4 addresses: plain, mapped-dotted, mapped-hex and URL-canonical forms share one key", () => {
    const next = generator(0x1b873593);
    for (let i = 0; i < 2_000; i++) {
      const n = next();
      const [hi, lo] = [n >>> 16, n & 0xffff];
      const v4 = dotted(hi, lo);
      const key = `v4:${v4}`;
      const mapped = `::ffff:${v4}`;
      for (const s of [
        v4,
        mapped,
        `::ffff:${hi.toString(16)}:${lo.toString(16)}`,
        `0:0:0:0:0:ffff:${hex4(hi)}:${hex4(lo)}`,
        new URL(`http://[${mapped}]/`).hostname.slice(1, -1),
      ]) {
        expect(addressKey(s), s).toBe(key);
        expect(isIP(s), s).not.toBe(0);
      }
    }
  });
});

describe("AddressLimiter", () => {
  it("one counter per key: respelling, /64 rotation and mapped IPv4 start no fresh budget", () => {
    let t = 0;
    const l = new AddressLimiter({ max: 3, windowMs: 1000 }, () => t);
    expect(l).toBeInstanceOf(WindowLimiter);
    expect(NET_A_HOSTS.slice(0, 3).map((a) => l.take(a))).toEqual([true, true, true]);
    expect(l.take(NET_A_HOSTS[3]!)).toBe(false);
    expect(l.blocked("2001:0DB8:0000:0001:0000:0000:0000:0042")).toBe(true);
    expect(l.blocked(NET_B)).toBe(false);
    expect(l.take(NET_B)).toBe(true);
    expect(["192.0.2.1", "::ffff:192.0.2.1", "::ffff:c000:201"].map((a) => l.take(a))).toEqual([
      true,
      true,
      true,
    ]);
    expect(l.blocked("192.0.2.1")).toBe(true);
    expect(l.blocked("192.0.2.2")).toBe(false);
    expect(l.size).toBe(3);
    // Windows are unchanged.
    t = 999;
    expect(l.blocked(NET_A_HOSTS[4]!)).toBe(true);
    t = 1000;
    expect(l.blocked(NET_A_HOSTS[4]!)).toBe(false);
    expect(l.take(NET_A_HOSTS[4]!)).toBe(true);
  });

  it("malformed values share ONE counter", () => {
    const l = new AddressLimiter({ max: 2, windowMs: 1000 }, () => 0);
    expect(l.take("")).toBe(true);
    expect(l.take("not-an-address")).toBe(true);
    expect(l.take(undefined as unknown as string)).toBe(false);
    expect(l.blocked("192.0.2.1.5")).toBe(true);
    expect(l.blocked("192.0.2.1")).toBe(false);
    expect(l.size).toBe(1);
  });

  it("keeps the key bound; an evicted /64 keeps its count; rotation inside it adds no key", () => {
    const l = new AddressLimiter({ max: 5, windowMs: 1000 }, () => 0, 2);
    expect(l.take(NET_A_HOSTS[0]!)).toBe(true);
    expect(l.take("192.0.2.1")).toBe(true);
    expect(l.take(NET_B)).toBe(true); // full: the oldest counter below its limit (the /64's) is evicted (S-5)
    for (const a of NET_A_HOSTS.slice(1)) expect(l.take(a)).toBe(true); // counts on from 1, not 0
    expect(l.take("2001:db8:0:1::99")).toBe(false); // 5 / 5 for the /64
    expect(l.size).toBe(2);
  });
});

const cookie = (token: string) => `${SESSION_COOKIE}=${token}`;
const LOOSE: IdentityOptions = { guestsPerAddress: { max: 1_000, windowMs: 60_000 } };

async function guest(svc: IdentityService, address: string) {
  const g = await svc.createGuest(undefined, address);
  if (g.kind !== "created") throw new Error(g.kind);
  return g;
}

describe("S-4 per-address limits in IdentityService", () => {
  it("failure lockout covers the whole /64, on every route, and no other network", async () => {
    const store = new MemoryIdentityStore();
    const svc = new IdentityService(store, {
      ...LOOSE,
      failuresPerAddress: { max: 3, windowMs: 60_000 },
    });
    const g = await guest(svc, NET_B);
    for (const a of NET_A_HOSTS.slice(0, 3)) {
      expect(await svc.authenticateSession(newSecret(), a)).toEqual({ kind: "refused" });
    }
    store.calls.length = 0;
    // Locked out: a valid credential from a fresh address of that /64 is refused without a lookup.
    expect(await svc.authenticateSession(g.token, NET_A_HOSTS[3]!)).toEqual({
      kind: "rate-limited",
    });
    expect(await svc.sessionFromCookie(cookie(g.token), "2001:DB8:0:1::FFFF")).toEqual({
      kind: "rate-limited",
    });
    expect(await svc.issueTicket(cookie(g.token), NET_A_HOSTS[4]!)).toEqual({
      kind: "rate-limited",
    });
    expect(await svc.redeemTicket(newSecret(), "2001:db8:0:1:dead:beef::1")).toEqual({
      kind: "rate-limited",
    });
    expect(await svc.createGuest(cookie(g.token), "2001:db8:0:1::7")).toEqual({
      kind: "rate-limited",
    });
    expect(store.calls).toEqual([]);
    expect(await svc.authenticateSession(g.token, NET_B)).toMatchObject({ kind: "ok" });
  });

  it("IPv4 and IPv4-mapped IPv6 share one failure budget (e.g. HTTP over IPv4, WebSocket dual-stack)", async () => {
    const svc = new IdentityService(new MemoryIdentityStore(), {
      failuresPerAddress: { max: 2, windowMs: 60_000 },
    });
    expect(await svc.authenticateSession(newSecret(), "192.0.2.1")).toEqual({ kind: "refused" });
    expect(await svc.redeemTicket(newSecret(), "::ffff:192.0.2.1")).toEqual({ kind: "refused" });
    expect(await svc.redeemTicket(newSecret(), "::ffff:c000:201")).toEqual({
      kind: "rate-limited",
    });
    expect(await svc.authenticateSession(newSecret(), "192.0.2.1")).toEqual({
      kind: "rate-limited",
    });
    expect(await svc.authenticateSession(newSecret(), "192.0.2.2")).toEqual({ kind: "refused" });
  });

  it("malformed addresses share one failure budget and stop reaching the store past it", async () => {
    const store = new MemoryIdentityStore();
    const svc = new IdentityService(store, { failuresPerAddress: { max: 2, windowMs: 60_000 } });
    expect(await svc.authenticateSession(newSecret(), "")).toEqual({ kind: "refused" });
    expect(await svc.authenticateSession(newSecret(), "bogus")).toEqual({ kind: "refused" });
    expect(await svc.redeemTicket(newSecret(), undefined as unknown as string)).toEqual({
      kind: "rate-limited",
    });
    expect(await svc.authenticateSession(newSecret(), "999.0.0.1")).toEqual({
      kind: "rate-limited",
    });
    expect(store.calls).toEqual(["authenticate", "authenticate"]);
    expect(await svc.authenticateSession(newSecret(), "192.0.2.1")).toEqual({ kind: "refused" });
  });

  it("guest creation: rotating inside a /64 or respelling an IPv4 mints no extra guests", async () => {
    let t = 0;
    const store = new MemoryIdentityStore();
    const svc = new IdentityService(store, {
      guestsPerAddress: { max: 2, windowMs: 600_000 },
      monotonic: () => t,
    });
    const kinds: string[] = [];
    for (const a of NET_A_HOSTS.slice(0, 3)) kinds.push((await svc.createGuest(undefined, a)).kind);
    expect(kinds).toEqual(["created", "created", "rate-limited"]);
    expect((await svc.createGuest(undefined, NET_B)).kind).toBe("created");
    const v4: string[] = [];
    for (const a of ["192.0.2.1", "::ffff:192.0.2.1", "0:0:0:0:0:ffff:c000:201"]) {
      v4.push((await svc.createGuest(undefined, a)).kind);
    }
    expect(v4).toEqual(["created", "created", "rate-limited"]);
    expect((await svc.createGuest(undefined, "192.0.2.2")).kind).toBe("created");
    expect(store.calls.filter((c) => c === "createGuest")).toHaveLength(6);
    // The window is unchanged: the /64's budget renews after 600 s.
    t = 599_999;
    expect((await svc.createGuest(undefined, NET_A_HOSTS[3]!)).kind).toBe("rate-limited");
    t = 600_000;
    expect((await svc.createGuest(undefined, NET_A_HOSTS[3]!)).kind).toBe("created");
  });

  it("logout budget: per /64 (S-3 semantics unchanged: refused before any lookup)", async () => {
    let t = 0;
    const store = new MemoryIdentityStore();
    const svc = new IdentityService(store, {
      ...LOOSE,
      logoutsPerAddress: { max: 2, windowMs: 60_000 },
      monotonic: () => t,
    });
    const [a, b, c] = [await guest(svc, NET_B), await guest(svc, NET_B), await guest(svc, NET_B)];
    expect(await svc.logout(cookie(a.token), NET_A_HOSTS[0]!)).toEqual({
      kind: "ended",
      revoked: true,
    });
    expect(await svc.logout(cookie(newSecret()), NET_A_HOSTS[1]!)).toEqual({
      kind: "ended",
      revoked: false,
    });
    store.calls.length = 0;
    expect(await svc.logout(cookie(b.token), NET_A_HOSTS[2]!)).toEqual({ kind: "rate-limited" });
    expect(store.calls).toEqual([]);
    expect(store.sessionState(store.sessionOf(b.playerId)).revokedAt).toBeNull();
    expect(await svc.logout(cookie(b.token), NET_B)).toEqual({ kind: "ended", revoked: true });
    t = 60_000;
    expect(await svc.logout(cookie(c.token), NET_A_HOSTS[3]!)).toEqual({
      kind: "ended",
      revoked: true,
    });
  });

  it("logout stays lockout-exempt for a locked-out /64; its failures count on the /64", async () => {
    const store = new MemoryIdentityStore();
    const svc = new IdentityService(store, {
      ...LOOSE,
      failuresPerAddress: { max: 2, windowMs: 60_000 },
    });
    const g = await guest(svc, NET_B);
    // An unknown digest and an unreadable cookie, from two addresses of one /64: locked out.
    expect(await svc.logout(cookie(newSecret()), NET_A_HOSTS[0]!)).toEqual({
      kind: "ended",
      revoked: false,
    });
    expect(await svc.logout(`${SESSION_COOKIE}=bad`, NET_A_HOSTS[1]!)).toEqual({
      kind: "unreadable",
    });
    expect(await svc.authenticateSession(g.token, NET_A_HOSTS[2]!)).toEqual({
      kind: "rate-limited",
    });
    // Still exempt: an address of the locked-out /64 can end the session.
    expect(await svc.logout(cookie(g.token), NET_A_HOSTS[3]!)).toEqual({
      kind: "ended",
      revoked: true,
    });
    expect(await svc.authenticateSession(g.token, NET_B)).toEqual({ kind: "refused" });
  });
});

describe("S-4 over HTTP: routes key the socket's peer address (Fastify inject, in-memory store)", () => {
  const running: IdentityApp[] = [];
  afterEach(async () => {
    await Promise.all(running.splice(0).map((a) => a.close()));
  });

  async function start(options: IdentityOptions) {
    const app = await startIdentityApp(new MemoryIdentityStore(), options);
    running.push(app);
    return app;
  }

  const call = (
    app: IdentityApp,
    method: "GET" | "POST",
    url: string,
    remoteAddress: string,
    headers: Record<string, string> = {},
  ) =>
    app.app.inject({
      method,
      url,
      remoteAddress,
      headers: method === "POST" ? { ...ORIGIN, ...headers } : headers,
    });

  it("a forwarded header is not trusted: X-Forwarded-For does not change the key", async () => {
    const app = await start({ guestsPerAddress: { max: 1, windowMs: 600_000 } });
    expect((await call(app, "POST", "/auth/guest", NET_A_HOSTS[0]!)).statusCode).toBe(201);
    const r = await call(app, "POST", "/auth/guest", NET_A_HOSTS[1]!, {
      "x-forwarded-for": "198.51.100.1",
    });
    expect(r.statusCode).toBe(429);
  });

  it("POST /auth/guest: 429 for a rotated address of a spent /64 or a respelled IPv4", async () => {
    const app = await start({ guestsPerAddress: { max: 2, windowMs: 600_000 } });
    const statuses: number[] = [];
    for (const a of NET_A_HOSTS.slice(0, 3)) {
      statuses.push((await call(app, "POST", "/auth/guest", a)).statusCode);
    }
    expect(statuses).toEqual([201, 201, 429]);
    expect((await call(app, "POST", "/auth/guest", NET_B)).statusCode).toBe(201);
    const v4: number[] = [];
    for (const a of ["192.0.2.1", "::ffff:192.0.2.1", "::ffff:c000:201"]) {
      v4.push((await call(app, "POST", "/auth/guest", a)).statusCode);
    }
    expect(v4).toEqual([201, 201, 429]);
  });

  it("GET /auth/session: failures from rotating addresses lock out the /64 (429), not others", async () => {
    const app = await start({ failuresPerAddress: { max: 3, windowMs: 60_000 } });
    const g = await app.guest();
    for (const a of NET_A_HOSTS.slice(0, 3)) {
      const r = await call(app, "GET", "/auth/session", a, { cookie: cookie(newSecret()) });
      expect(r.statusCode).toBe(401);
    }
    const locked = await call(app, "GET", "/auth/session", NET_A_HOSTS[3]!, {
      cookie: cookie(g.token),
    });
    expect([locked.statusCode, locked.json()]).toEqual([429, { error: "too-many-requests" }]);
    const other = await call(app, "GET", "/auth/session", NET_B, { cookie: cookie(g.token) });
    expect(other.statusCode).toBe(200);
  });

  it("POST /auth/logout: the logout budget is per /64; 429 keeps the cookie", async () => {
    const app = await start({ logoutsPerAddress: { max: 2, windowMs: 60_000 } });
    const [g1, g2] = [await app.guest(), await app.guest()];
    const first = await call(app, "POST", "/auth/logout", NET_A_HOSTS[0]!, {
      cookie: cookie(g1.token),
    });
    expect(first.statusCode).toBe(204);
    const unknown = await call(app, "POST", "/auth/logout", NET_A_HOSTS[1]!, {
      cookie: cookie(newSecret()),
    });
    expect(unknown.statusCode).toBe(204);
    const spent = await call(app, "POST", "/auth/logout", NET_A_HOSTS[2]!, {
      cookie: cookie(g2.token),
    });
    expect([spent.statusCode, spent.json()]).toEqual([429, { error: "too-many-requests" }]);
    expect(spent.headers["set-cookie"]).toBeUndefined();
    const other = await call(app, "POST", "/auth/logout", NET_B, { cookie: cookie(g2.token) });
    expect(other.statusCode).toBe(204);
  });
});
