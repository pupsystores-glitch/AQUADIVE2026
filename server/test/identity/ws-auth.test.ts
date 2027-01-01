// P8-8 WebSocket authentication (OD-18.15): guest cookie → /ws-ticket → hello → auth.resume →
// auth.ok { playerId }, over a real app on loopback (real HTTP, real WebSocket, real
// IdentityService, SessionBindings and gateway). Storage is the in-memory MemoryIdentityStore
// (test/helpers): PostgreSQL is not available on this machine. The database-backed versions of
// these scenarios are ws-auth.pg.test.ts.
//
// Covers: end-to-end success; protocol shape (client decoder, no wallet state); replay (other
// connection, same connection); invalid / foreign / expired / revoked / disabled / idle
// credentials; failure rate limit; impersonation attempts; concurrency (one ticket, many
// sockets); duplicate and pending auth.resume; close during redemption; revoke between redemption
// and bind; store fault and timeout; revocation closing (in-process at once, cross-process < 1 s);
// reconnect; refusals of an authenticated connection; log hygiene.
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_REVOKED_CLOSE } from "../../src/identity/bindings";
import { CLOSE } from "../../src/gateway/close-codes";
import { newSecret } from "../../src/identity/tokens";
import type { IdentityOptions } from "../../src/identity/service";
import { clientFrame, connect, helloFrame, type TestClient } from "../helpers/client";
import {
  closedWithin,
  decoded,
  openSession,
  ORIGIN,
  req,
  sendResume,
  startIdentityApp,
  withCookie,
  type IdentityApp,
} from "../helpers/identity-app";
import { MemoryIdentityStore } from "../helpers/memory-identity-store";
import { waitFor } from "../helpers/server";

const running: IdentityApp[] = [];
const clients: TestClient[] = [];

async function start(options: IdentityOptions = {}) {
  const store = new MemoryIdentityStore();
  const app = await startIdentityApp(store, options);
  running.push(app);
  return { store, app };
}

async function session(app: IdentityApp) {
  const c = await openSession(app);
  clients.push(c);
  return c;
}

/** guest + ticket + open socket + auth.resume → the auth.ok frame. */
async function authenticated(app: IdentityApp) {
  const g = await app.guest();
  const ticket = await app.ticket(g.token);
  const client = await session(app);
  const id = sendResume(client, ticket);
  const ok = decoded(await client.next());
  return { ...g, ticket, client, id, ok };
}

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await Promise.all(running.splice(0).map((a) => a.close()));
});

describe("P8-8 WebSocket guest authentication: success", () => {
  it("end to end: guest → cookie → ticket → hello → welcome → auth.resume → auth.ok { playerId }", async () => {
    const { app, store } = await start();
    const g = await app.guest();
    const ticket = await app.ticket(g.token);
    const { client, welcome } = await (async () => {
      const c = connect(app.wsUrl, { origin: ORIGIN.origin });
      clients.push(c);
      expect(await c.opened).toBe(true);
      c.send(helloFrame());
      return { client: c, welcome: decoded(await c.next()) };
    })();
    expect(welcome.t).toBe("welcome");
    expect(welcome.p.player).toBeUndefined(); // never before authentication

    const id = sendResume(client, ticket);
    const raw = await client.next();
    const ok = decoded(raw);
    expect(ok).toMatchObject({ t: "auth.ok", re: id, p: { playerId: g.playerId } });
    // Identity only: no wallet state, nothing invented in its place.
    expect(Object.keys(ok.p)).toEqual(["playerId"]);
    expect(raw).not.toMatch(/balance|currency|ledgerSeq|"player"/);
    // The player id matches the cookie session's identity.
    const me = await req(app.port, "GET", "/auth/session", withCookie(g.token, {}));
    expect(me.json()).toEqual({ player: { id: g.playerId, kind: "guest" } });
    // Bound: one authenticated connection; the ticket was consumed exactly once.
    expect(app.gateway.authenticatedCount()).toBe(1);
    expect(store.usedTickets()).toBe(1);
    expect(store.calls.filter((c) => c === "redeemTicket")).toHaveLength(1);
    // The connection stays open and keeps answering.
    client.send(clientFrame("ping", { clientTs: 1 }));
    expect(decoded(await client.next())).toMatchObject({ t: "error", p: { code: "server-busy" } });
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("authenticated money commands are refused server-busy (no wallet yet), never auth-required", async () => {
    const { app } = await start();
    const { client } = await authenticated(app);
    const round = "4b7c1e0d9a2f5836c1d4e7f0a3b6c9d2e5f8011427394a5b6c7d8e9fa0b1c2d3";
    for (const [t, p] of [
      ["bet.place", { roundId: round, slot: 0, amountMinor: "100", currency: "AQC" }],
      ["bet.cashout", { roundId: round, slot: 0 }],
      ["bonus.pick", { roundId: round, chestId: 1 }],
      ["sync.request", {}],
      ["ping", { clientTs: 5 }],
    ] as const) {
      const f = clientFrame(t, p);
      client.send(f);
      const e = decoded(await client.next());
      expect([t, e.t, e.re, e.p.code, e.p.retryable]).toEqual([
        t,
        "error",
        JSON.parse(f).id,
        "server-busy",
        true,
      ]);
    }
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("anonymous connections next to an authenticated one are unchanged (spectator behaviour)", async () => {
    const { app } = await start();
    await authenticated(app);
    const anon = await session(app);
    anon.send(
      clientFrame("bet.place", {
        roundId: "4b7c1e0d9a2f5836c1d4e7f0a3b6c9d2e5f8011427394a5b6c7d8e9fa0b1c2d3",
        slot: 0,
        amountMinor: "1",
        currency: "AQC",
      }),
    );
    expect(decoded(await anon.next()).p.code).toBe("auth-required");
    expect(app.gateway.connectionCount()).toBe(2);
    expect(app.gateway.authenticatedCount()).toBe(1);
  });

  it("reconnect: a closed connection unbinds; a new ticket on a new socket authenticates the same player", async () => {
    const { app } = await start();
    const a = await authenticated(app);
    a.client.close();
    await a.client.closed;
    await waitFor(() => app.gateway.authenticatedCount() === 0);
    const c2 = await session(app);
    sendResume(c2, await app.ticket(a.token));
    expect(decoded(await c2.next()).p).toEqual({ playerId: a.playerId });
    expect(app.gateway.authenticatedCount()).toBe(1);
  });

  it("two players on two sockets each get their own identity", async () => {
    const { app } = await start();
    const [a, b] = [await authenticated(app), await authenticated(app)];
    expect(a.ok.p.playerId).toBe(a.playerId);
    expect(b.ok.p.playerId).toBe(b.playerId);
    expect(a.playerId).not.toBe(b.playerId);
  });
});

describe("P8-8 WebSocket authentication: refusals", () => {
  const expectAuthFailed = async (client: TestClient, id: string) => {
    const e = decoded(await client.next());
    expect(e).toMatchObject({ t: "error", re: id, p: { code: "auth-failed", retryable: false } });
    expect(await client.closed).toMatchObject({ code: CLOSE.AUTH_FAILED });
  };

  it("replay on another connection: auth-failed + 4003; the first connection is unaffected", async () => {
    const { app } = await start();
    const a = await authenticated(app);
    const thief = await session(app);
    await expectAuthFailed(thief, sendResume(thief, a.ticket));
    expect(a.client.socket.readyState).toBe(WebSocket.OPEN);
    expect(app.gateway.authenticatedCount()).toBe(1);
  });

  it("a second auth.resume on an authenticated connection: malformed + 1008, its ticket is never looked up", async () => {
    const { app, store } = await start();
    const a = await authenticated(app);
    const other = await app.guest();
    const otherTicket = await app.ticket(other.token);
    const before = store.calls.length;
    const id = sendResume(a.client, otherTicket);
    expect(decoded(await a.client.next())).toMatchObject({ re: id, p: { code: "malformed" } });
    expect(await a.client.closed).toMatchObject({ code: CLOSE.POLICY });
    expect(store.calls.slice(before)).not.toContain("redeemTicket");
    // The untouched ticket still works for its own player (no identity switch happened).
    const c = await session(app);
    sendResume(c, otherTicket);
    expect(decoded(await c.next()).p).toEqual({ playerId: other.playerId });
  });

  it("a second auth.resume while the first is pending: malformed + 1008; nothing is bound", async () => {
    const { app, store } = await start();
    const g = await app.guest();
    const [t1, t2] = [await app.ticket(g.token), await app.ticket(g.token)];
    const c = await session(app);
    const release = store.holdRedeem();
    sendResume(c, t1);
    await waitFor(() => store.calls.includes("redeemTicket"));
    const id2 = sendResume(c, t2);
    expect(decoded(await c.next())).toMatchObject({ re: id2, p: { code: "malformed" } });
    release();
    expect(await c.closed).toMatchObject({ code: CLOSE.POLICY });
    await new Promise((r) => setTimeout(r, 50));
    expect(app.gateway.authenticatedCount()).toBe(0);
    expect(store.calls.filter((x) => x === "redeemTicket")).toHaveLength(1); // t2 never looked up
    expect(c.messages).toHaveLength(2); // welcome + error: no late auth.ok
  });

  it.each([
    ["never issued (well-formed)", () => newSecret()],
    ["wrong shape for this server (protocol-valid, 22 chars)", () => "q7Lk2V9xPz4mN8bR1cT6yW"],
    ["one character changed", (t: string) => (t[0] === "A" ? "B" : "A") + t.slice(1)],
  ])("invalid ticket: %s → auth-failed + 4003", async (_n, make) => {
    const { app } = await start();
    const g = await app.guest();
    const real = await app.ticket(g.token);
    const c = await session(app);
    await expectAuthFailed(c, sendResume(c, make(real)));
    expect(app.gateway.authenticatedCount()).toBe(0);
  });

  it("the session token (cookie) is not a ticket", async () => {
    const { app } = await start();
    const g = await app.guest();
    const c = await session(app);
    await expectAuthFailed(c, sendResume(c, g.token));
  });

  it("an expired ticket (> 30 s, store clock) → auth-failed", async () => {
    const { app, store } = await start();
    const g = await app.guest();
    const t = await app.ticket(g.token);
    store.advance(30_001);
    const c = await session(app);
    await expectAuthFailed(c, sendResume(c, t));
  });

  it("a ticket whose session was logged out → auth-failed", async () => {
    const { app } = await start();
    const g = await app.guest();
    const t = await app.ticket(g.token);
    expect((await req(app.port, "POST", "/auth/logout", withCookie(g.token))).status).toBe(204);
    const c = await session(app);
    await expectAuthFailed(c, sendResume(c, t));
  });

  it("a ticket whose session was revoked by another process → auth-failed", async () => {
    const { app, store } = await start();
    const g = await app.guest();
    const t = await app.ticket(g.token);
    store.revokeElsewhere(store.sessionOf(g.playerId));
    const c = await session(app);
    await expectAuthFailed(c, sendResume(c, t));
  });

  it("a ticket of a disabled player → auth-failed", async () => {
    const { app, store } = await start();
    const g = await app.guest();
    const t = await app.ticket(g.token);
    store.disablePlayer(g.playerId);
    const c = await session(app);
    await expectAuthFailed(c, sendResume(c, t));
  });

  it("a ticket whose session idled out / passed its absolute expiry → auth-failed", async () => {
    const { app, store } = await start({ sessionIdleSeconds: 60, sessionAbsoluteSeconds: 120 });
    const g = await app.guest();
    const t = await app.ticket(g.token);
    store.advance(61_000); // idle (ticket TTL is 30 s: also expired; both refuse)
    const c = await session(app);
    await expectAuthFailed(c, sendResume(c, t));
  });

  it("every refusal looks the same to the client (no oracle)", async () => {
    const { app, store } = await start();
    const answers: string[] = [];
    const g = await app.guest();
    const used = await app.ticket(g.token);
    const a = await session(app);
    sendResume(a, used);
    await a.next();
    const revoked = await app.guest();
    const rt = await app.ticket(revoked.token);
    store.revokeElsewhere(store.sessionOf(revoked.playerId));
    for (const t of [newSecret(), used, rt, "q7Lk2V9xPz4mN8bR1cT6yW"]) {
      const c = await session(app);
      const id = sendResume(c, t);
      const frame = await c.next();
      const close = await c.closed;
      answers.push(
        `${frame.replace(id, "<id>").replace(/"seq":\d+,"ts":"\d+"/, "")}|${close.code}|${close.reason}`,
      );
    }
    expect(new Set(answers).size).toBe(1);
  });

  it("failure rate limit: past the limit even a VALID ticket is refused (rate-limited, 4008) and not consumed", async () => {
    const { app, store } = await start({ failuresPerAddress: { max: 3, windowMs: 60_000 } });
    const g = await app.guest();
    const valid = await app.ticket(g.token);
    for (let i = 0; i < 3; i++) {
      const c = await session(app);
      await expectAuthFailed(c, sendResume(c, newSecret()));
    }
    const redeemsBefore = store.calls.filter((x) => x === "redeemTicket").length;
    const c = await session(app);
    const id = sendResume(c, valid);
    expect(decoded(await c.next())).toMatchObject({ re: id, p: { code: "rate-limited" } });
    expect(await c.closed).toMatchObject({ code: CLOSE.RATE_LIMITED });
    expect(store.calls.filter((x) => x === "redeemTicket").length).toBe(redeemsBefore);
    expect(store.usedTickets()).toBe(0);
    // The socket failures were counted against the client's real address: HTTP from it is refused too.
    expect((await req(app.port, "POST", "/ws-ticket", withCookie(g.token))).status).toBe(429);
  });

  it("impersonation: a client-supplied player id or extra field is a malformed frame (1008), never an identity", async () => {
    const { app, store } = await start();
    const victim = await app.guest();
    const ticket = await app.ticket(victim.token);
    for (const p of [
      { ticket, playerId: victim.playerId },
      { ticket, sessionId: victim.playerId },
      { playerId: victim.playerId },
    ]) {
      const c = await session(app);
      c.send(clientFrame("auth.resume", p));
      expect(decoded(await c.next()).p.code).toBe("malformed");
      expect((await c.closed).code).toBe(CLOSE.POLICY);
    }
    expect(store.calls).not.toContain("redeemTicket");
    // auth.resume before hello is not even read as a request.
    const early = connect(app.wsUrl, { origin: ORIGIN.origin });
    clients.push(early);
    await early.opened;
    early.send(clientFrame("auth.resume", { ticket }));
    expect((await early.closed).code).toBe(CLOSE.POLICY);
    expect(store.calls).not.toContain("redeemTicket");
    expect(app.gateway.authenticatedCount()).toBe(0);
  });
});

describe("P8-8 WebSocket authentication: concurrency and races", () => {
  it("one ticket on 10 sockets at once: exactly one auth.ok, nine auth-failed/4003 (repeated 5×)", async () => {
    // 45 refusals from one address: lift the (provisional) failure limit for this test only.
    const { app, store } = await start({ failuresPerAddress: { max: 1_000, windowMs: 60_000 } });
    const g = await app.guest();
    for (let round = 0; round < 5; round++) {
      const ticket = await app.ticket(g.token);
      const socks = await Promise.all(Array.from({ length: 10 }, () => session(app)));
      const release = store.holdRedeem(); // all ten reach the store before any decides
      socks.forEach((s) => sendResume(s, ticket));
      await waitFor(
        () => store.calls.filter((c) => c === "redeemTicket").length >= (round + 1) * 10,
      );
      release();
      const firsts = await Promise.all(socks.map(async (s) => decoded(await s.next())));
      expect(firsts.filter((f) => f.t === "auth.ok")).toHaveLength(1);
      expect(firsts.filter((f) => f.p.code === "auth-failed")).toHaveLength(9);
      expect(firsts.find((f) => f.t === "auth.ok")!.p.playerId).toBe(g.playerId);
      socks.forEach((s) => s.close());
      await Promise.all(socks.map((s) => s.closed));
    }
    expect(store.usedTickets()).toBe(5);
  });

  it("the socket closes while its ticket is being redeemed: nothing is bound, no frame is sent", async () => {
    const { app, store } = await start();
    const g = await app.guest();
    const t = await app.ticket(g.token);
    const c = await session(app);
    const release = store.holdRedeem();
    sendResume(c, t);
    await waitFor(() => store.calls.includes("redeemTicket"));
    c.close();
    await c.closed;
    release();
    await waitFor(() => app.logs.some((l) => l.includes("auth.resume completed after close")));
    expect(app.gateway.authenticatedCount()).toBe(0);
    expect(store.usedTickets()).toBe(1); // consumed: single use holds even for a vanished socket
    expect(app.logs.join("\n")).not.toContain("connection authenticated");
  });

  it("revoked in this process between redemption and bind: the bind is refused (auth-failed, 4003)", async () => {
    const { app, store } = await start();
    const g = await app.guest();
    const t = await app.ticket(g.token);
    const c = await session(app);
    const release = store.holdAfterCheck(); // the store already said "ok" for this ticket
    sendResume(c, t);
    await waitFor(() => store.usedTickets() === 1);
    await app.identity.revokeSession(store.sessionOf(g.playerId), "security");
    release();
    expect(decoded(await c.next()).p.code).toBe("auth-failed");
    expect((await c.closed).code).toBe(CLOSE.AUTH_FAILED);
    expect(app.gateway.authenticatedCount()).toBe(0);
  });

  it("revoked by ANOTHER process between redemption and bind: bound briefly, closed by the sweep < 1 s", async () => {
    const { app, store } = await start();
    const g = await app.guest();
    const t = await app.ticket(g.token);
    const c = await session(app);
    const release = store.holdAfterCheck();
    sendResume(c, t);
    await waitFor(() => store.usedTickets() === 1);
    store.revokeElsewhere(store.sessionOf(g.playerId));
    const t0 = performance.now();
    release();
    expect(decoded(await c.next()).t).toBe("auth.ok");
    const closed = await closedWithin(c, 1000);
    expect(closed).toMatchObject({ code: SESSION_REVOKED_CLOSE });
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it("store fault during redemption: error internal + 1011, nothing bound", async () => {
    const { app, store } = await start();
    const g = await app.guest();
    const t = await app.ticket(g.token);
    store.failRedeem = true;
    const c = await session(app);
    const id = sendResume(c, t);
    expect(decoded(await c.next())).toMatchObject({
      re: id,
      p: { code: "internal", retryable: true },
    });
    expect((await c.closed).code).toBe(CLOSE.INTERNAL);
    expect(app.gateway.authenticatedCount()).toBe(0);
    expect(app.logs.join("\n")).not.toContain(t);
  });
});

describe("P8-8 revocation closes authenticated sockets (docs/09 §9.3: 4003 within 1 s)", () => {
  const expectExpired = async (c: TestClient) => {
    const e = decoded(await c.next());
    expect(e).toMatchObject({ t: "error", p: { code: "auth-expired" } });
    expect(e.re).toBeUndefined();
    return c.closed;
  };

  it("logout (same process) closes every socket of the session at once", async () => {
    const { app } = await start();
    const g = await app.guest();
    const socks: TestClient[] = [];
    for (let i = 0; i < 3; i++) {
      const c = await session(app);
      sendResume(c, await app.ticket(g.token));
      expect(decoded(await c.next()).t).toBe("auth.ok");
      socks.push(c);
    }
    const bystander = await authenticated(app);
    const t0 = performance.now();
    expect((await req(app.port, "POST", "/auth/logout", withCookie(g.token))).status).toBe(204);
    const closes = await Promise.all(socks.map(expectExpired));
    const ms = performance.now() - t0;
    expect(closes.map((c) => c.code)).toEqual([4003, 4003, 4003]);
    expect(ms).toBeLessThan(1000);
    console.log(`[P8-8] logout → 3 sockets closed 4003 in ${ms.toFixed(1)} ms`);
    expect(bystander.client.socket.readyState).toBe(WebSocket.OPEN);
    await waitFor(() => app.gateway.authenticatedCount() === 1);
  });

  it.each([
    [
      "revoked by another process",
      (s: MemoryIdentityStore, p: string) => s.revokeElsewhere(s.sessionOf(p)),
    ],
    ["player disabled", (s: MemoryIdentityStore, p: string) => s.disablePlayer(p)],
    ["absolute expiry passed", (s: MemoryIdentityStore) => s.advance(7 * 86_400_000)],
    ["idle timeout passed", (s: MemoryIdentityStore) => s.advance(86_400_000)],
  ])("%s: the sweep closes the socket with 4003 in < 1 s (5 trials)", async (_n, kill) => {
    const worst: number[] = [];
    for (let i = 0; i < 5; i++) {
      const { app, store } = await start();
      const a = await authenticated(app);
      await new Promise((r) => setTimeout(r, Math.random() * 500)); // random sweep phase
      const t0 = performance.now();
      kill(store, a.playerId);
      const closed = await Promise.race([expectExpired(a.client), closedWithin(a.client, 1000)]);
      worst.push(performance.now() - t0);
      expect(closed).toMatchObject({ code: 4003 });
      await waitFor(() => app.gateway.authenticatedCount() === 0);
    }
    console.log(`[P8-8] ${_n}: close latency max ${Math.max(...worst).toFixed(1)} ms over 5`);
    expect(Math.max(...worst)).toBeLessThan(1000);
  });

  it("after logout no new ticket is issued and old tickets fail", async () => {
    const { app } = await start();
    const a = await authenticated(app);
    const spare = await app.ticket(a.token);
    await req(app.port, "POST", "/auth/logout", withCookie(a.token));
    await a.client.closed;
    expect((await req(app.port, "POST", "/ws-ticket", withCookie(a.token))).status).toBe(401);
    const c = await session(app);
    sendResume(c, spare);
    expect(decoded(await c.next()).p.code).toBe("auth-failed");
  });
});

describe("P8-8 log hygiene", () => {
  it("tickets and session tokens never appear in logs; refusals log no credential", async () => {
    const { app } = await start();
    const a = await authenticated(app);
    const c = await session(app);
    sendResume(c, a.ticket); // replay
    await c.closed;
    const bad = newSecret();
    const d = await session(app);
    sendResume(d, bad);
    await d.closed;
    await req(app.port, "POST", "/auth/logout", withCookie(a.token));
    await a.client.closed;
    const logs = app.logs.join("\n");
    for (const secret of [a.ticket, a.token, bad]) expect(logs).not.toContain(secret);
    expect(logs).toContain("connection authenticated");
    expect(logs).toContain("auth.resume refused");
  });
});
