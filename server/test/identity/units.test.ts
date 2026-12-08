// P8-8 identity: pure units (no database). Tokens, cookie parsing, limits, socket bindings and the
// service's decision logic against an in-memory fake store.
import { describe, expect, it, vi } from "vitest";
import { SessionBindings, SESSION_REVOKED_CLOSE } from "../../src/identity/bindings";
import {
  clearSessionCookie,
  readSessionCookie,
  SESSION_COOKIE,
  sessionCookie,
} from "../../src/identity/cookie";
import { WindowLimiter } from "../../src/identity/limits";
import type { SessionRecord } from "../../src/identity/port";
import { IdentityService } from "../../src/identity/service";
import type { IdentityStore } from "../../src/identity/store";
import { isWellFormedSecret, newSecret, secretDigest, uuidv7 } from "../../src/identity/tokens";

describe("tokens", () => {
  it("are 256-bit base64url, distinct, and only their digest is derived", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const s = newSecret();
      expect(s).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(s, "base64url")).toHaveLength(32);
      seen.add(s);
    }
    expect(seen.size).toBe(1000);
    const s = newSecret();
    expect(secretDigest(s)).toHaveLength(32);
    expect(secretDigest(s).equals(secretDigest(s))).toBe(true);
    expect(secretDigest(s).toString("base64url")).not.toBe(s);
  });

  it("shape check refuses everything a server did not issue", () => {
    for (const bad of [
      "",
      "a".repeat(42),
      "a".repeat(44),
      `${"a".repeat(42)}=`,
      `${"a".repeat(42)}+`,
      ` ${"a".repeat(42)}`,
      null,
      undefined,
      42,
      ["a".repeat(43)],
    ]) {
      expect(isWellFormedSecret(bad)).toBe(false);
    }
    expect(isWellFormedSecret("a".repeat(43))).toBe(true);
  });

  it("uuidv7 has version 7, the RFC variant and the time prefix", () => {
    const t = Date.UTC(2026, 11, 3);
    const id = uuidv7(t);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toBe(t);
    expect(() => uuidv7(-1)).toThrow(RangeError);
  });
});

describe("session cookie", () => {
  const token = newSecret();

  it("is HttpOnly, Secure, SameSite=Lax, Path=/, __Host- prefixed, no Domain", () => {
    const c = sessionCookie(token, 604800);
    expect(c).toBe(
      `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`,
    );
    expect(SESSION_COOKIE.startsWith("__Host-")).toBe(true);
    expect(c).not.toMatch(/domain/i);
    expect(clearSessionCookie()).toMatch(/Max-Age=0$/);
    expect(() => sessionCookie("short", 10)).toThrow();
  });

  it("reads exactly one well-formed copy, and nothing else", () => {
    expect(readSessionCookie(`${SESSION_COOKIE}=${token}`)).toBe(token);
    expect(readSessionCookie(`a=1; ${SESSION_COOKIE}=${token}; b=2`)).toBe(token);
    // Shadowing / cookie tossing: two copies → no session at all.
    expect(
      readSessionCookie(`${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${newSecret()}`),
    ).toBeNull();
    expect(readSessionCookie(`${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${token}`)).toBeNull();
    // Similar names are not the cookie.
    expect(readSessionCookie(`aqd_session=${token}`)).toBeNull();
    expect(readSessionCookie(`__Host-aqd_session2=${token}`)).toBeNull();
    expect(readSessionCookie(`${SESSION_COOKIE}=${token}x`)).toBeNull();
    expect(readSessionCookie(`${SESSION_COOKIE}="${token}"`)).toBeNull();
    expect(readSessionCookie(undefined)).toBeNull();
    expect(readSessionCookie([`${SESSION_COOKIE}=${token}`])).toBeNull();
    expect(readSessionCookie(`${SESSION_COOKIE}=${token}; ${"x".repeat(5000)}`)).toBeNull();
  });
});

describe("WindowLimiter", () => {
  it("counts per key per window and resets after it", () => {
    let t = 0;
    const l = new WindowLimiter({ max: 3, windowMs: 1000 }, () => t);
    expect([l.take("a"), l.take("a"), l.take("a"), l.take("a")]).toEqual([true, true, true, false]);
    expect(l.blocked("a")).toBe(true);
    expect(l.take("b")).toBe(true);
    t = 999;
    expect(l.take("a")).toBe(false);
    t = 1000;
    expect(l.blocked("a")).toBe(false);
    expect(l.take("a")).toBe(true);
  });

  it("is bounded and fails closed instead of forgetting a live counter", () => {
    let t = 0;
    const l = new WindowLimiter({ max: 1, windowMs: 1000 }, () => t, 2);
    expect(l.take("a")).toBe(true);
    expect(l.take("b")).toBe(true);
    expect(l.take("c")).toBe(false); // full, nothing expired
    expect(l.take("a")).toBe(false); // a's counter was kept
    t = 1000;
    expect(l.take("c")).toBe(true); // expired keys pruned
    expect(l.size).toBeLessThanOrEqual(2);
  });
});

describe("SessionBindings", () => {
  const conn = () => ({ closeForIdentity: vi.fn() });

  it("revoke closes every connection of the session with 4003, and only those", () => {
    const b = new SessionBindings(async () => new Set());
    const [a1, a2, c1] = [conn(), conn(), conn()];
    b.bind("s-a", a1);
    b.bind("s-a", a2);
    b.bind("s-c", c1);
    expect(b.revoke("s-a")).toBe(2);
    expect(a1.closeForIdentity).toHaveBeenCalledWith(SESSION_REVOKED_CLOSE, "session revoked");
    expect(a2.closeForIdentity).toHaveBeenCalledWith(4003, "session revoked");
    expect(c1.closeForIdentity).not.toHaveBeenCalled();
    expect(b.connectionCount).toBe(1);
  });

  it("refuses to bind a session revoked here (redeem/revoke race)", () => {
    let t = 0;
    const b = new SessionBindings(async () => new Set(), { now: () => t, revokedMemoryMs: 100 });
    b.revoke("s");
    expect(b.bind("s", conn())).toBe(false);
    t = 100;
    expect(b.bind("s", conn())).toBe(true);
  });

  it("one throwing connection does not keep the others open", () => {
    const b = new SessionBindings(async () => new Set());
    const bad = {
      closeForIdentity: vi.fn(() => {
        throw new Error("x");
      }),
    };
    const good = conn();
    b.bind("s", bad);
    b.bind("s", good);
    expect(b.revoke("s")).toBe(2);
    expect(good.closeForIdentity).toHaveBeenCalled();
  });

  it("sweep closes sessions the store no longer reports live (other process, expiry)", async () => {
    const live = new Set(["s1"]);
    const b = new SessionBindings(async (ids) => new Set(ids.filter((i) => live.has(i))));
    const [c1, c2] = [conn(), conn()];
    b.bind("s1", c1);
    b.bind("s2", c2);
    expect(await b.sweep()).toBe(1);
    expect(c2.closeForIdentity).toHaveBeenCalledWith(4003, "session ended");
    expect(c1.closeForIdentity).not.toHaveBeenCalled();
    live.clear();
    expect(await b.sweep()).toBe(1);
    expect(b.connectionCount).toBe(0);
  });

  it("unbind is idempotent and the sweep interval is bounded to meet the 1 s rule", () => {
    const b = new SessionBindings(async () => new Set());
    const c = conn();
    b.bind("s", c);
    b.unbind("s", c);
    b.unbind("s", c);
    expect(b.connectionCount).toBe(0);
    expect(() => new SessionBindings(async () => new Set(), { sweepIntervalMs: 1001 })).toThrow();
  });
});

/** In-memory store for decision-logic tests (the real store is tested against PostgreSQL). */
function fakeStore() {
  const sessions = new Map<string, SessionRecord & { hash: string; revoked: boolean }>();
  const store: IdentityStore & { calls: string[] } = {
    calls: [],
    async createGuest(g) {
      store.calls.push("createGuest");
      sessions.set(g.sessionId, {
        sessionId: g.sessionId,
        playerId: g.playerId,
        tenantId: "default",
        kind: "guest",
        expiresAt: new Date(Date.now() + g.absoluteSeconds * 1000),
        hash: g.tokenHash.toString("hex"),
        revoked: false,
      });
      return { expiresAt: new Date() };
    },
    async authenticate(h) {
      store.calls.push("authenticate");
      return [...sessions.values()].find((s) => s.hash === h.toString("hex") && !s.revoked) ?? null;
    },
    async revoke(id) {
      const s = sessions.get(id);
      if (!s || s.revoked) return false;
      s.revoked = true;
      return true;
    },
    async revokeByToken(h) {
      store.calls.push("revokeByToken");
      const s = [...sessions.values()].find((x) => x.hash === h.toString("hex"));
      if (!s) return null;
      const revokedNow = !s.revoked;
      s.revoked = true;
      return { sessionId: s.sessionId, revokedNow };
    },
    async issueTicket() {
      return new Date();
    },
    async redeemTicket() {
      store.calls.push("redeemTicket");
      return null;
    },
    async liveSessions(ids) {
      return new Set(ids.filter((i) => sessions.get(i)?.revoked === false));
    },
  };
  return store;
}

describe("IdentityService decisions", () => {
  it("malformed credentials never reach the store, and count as failures", async () => {
    const store = fakeStore();
    const svc = new IdentityService(store, { failuresPerAddress: { max: 3, windowMs: 60_000 } });
    expect(await svc.redeemTicket("nope", "1.1.1.1")).toEqual({ kind: "refused" });
    expect(await svc.authenticateSession("x".repeat(44), "1.1.1.1")).toEqual({ kind: "refused" });
    expect(await svc.sessionFromCookie(`${SESSION_COOKIE}=bad`, "1.1.1.1")).toEqual({
      kind: "refused",
    });
    expect(store.calls).toEqual([]);
    // Locked out now: even a well-formed credential is refused without a lookup.
    expect(await svc.redeemTicket(newSecret(), "1.1.1.1")).toEqual({ kind: "rate-limited" });
    expect(store.calls).toEqual([]);
    // Another address is unaffected.
    expect(await svc.redeemTicket(newSecret(), "2.2.2.2")).toEqual({ kind: "refused" });
    expect(store.calls).toEqual(["redeemTicket"]);
  });

  it("no cookie is not a failure; a live cookie blocks a second guest; a dead one is replaced", async () => {
    const store = fakeStore();
    const svc = new IdentityService(store, { failuresPerAddress: { max: 1, windowMs: 60_000 } });
    expect(await svc.sessionFromCookie("other=1", "a")).toEqual({ kind: "none" });
    const g = await svc.createGuest(undefined, "a");
    expect(g.kind).toBe("created");
    if (g.kind !== "created") return;
    expect(await svc.createGuest(`${SESSION_COOKIE}=${g.token}`, "a")).toEqual({
      kind: "already-authenticated",
    });
    // An unknown (e.g. attacker-planted) token is never adopted: a NEW server token is issued.
    const planted = newSecret();
    const g2 = await svc.createGuest(`${SESSION_COOKIE}=${planted}`, "b");
    expect(g2.kind).toBe("created");
    if (g2.kind === "created") expect(g2.token).not.toBe(planted);
  });

  it("guest creation is limited per address", async () => {
    const svc = new IdentityService(fakeStore(), {
      guestsPerAddress: { max: 2, windowMs: 60_000 },
    });
    const kinds = [];
    for (let i = 0; i < 3; i++) kinds.push((await svc.createGuest(undefined, "192.0.2.1")).kind);
    expect(kinds).toEqual(["created", "created", "rate-limited"]);
    expect((await svc.createGuest(undefined, "192.0.2.2")).kind).toBe("created");
  });

  it("options are range-checked against the contract maxima", () => {
    expect(() => new IdentityService(fakeStore(), { ticketTtlSeconds: 31 })).toThrow(RangeError);
    expect(
      () => new IdentityService(fakeStore(), { sessionAbsoluteSeconds: 7 * 86400 + 1 }),
    ).toThrow();
    expect(
      () => new IdentityService(fakeStore(), { sessionIdleSeconds: 10, sessionAbsoluteSeconds: 5 }),
    ).toThrow();
  });
});
