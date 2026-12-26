// P8-8 WebSocket authentication against a REAL PostgreSQL (OD-18.15). Skipped without
// AQUADIVE_PG_TEST_URL (reported as skipped, never as passed): run on the Linux qualification host.
//
// The same flows as ws-auth.test.ts, but every decision (single use, expiry, revocation, disabled
// player, idle) is made by the PostgreSQL statements of src/persistence/identity-store.ts under the
// least-privilege identity login aquadive_identity (migration 0009, P8-9 G-1). It also ran as
// aquadive_app until migration 0010 revoked that role's identity privileges; the last suite proves app
// is refused. "Another process" = a second
// IdentityService with its own pool on the same database (it shares no memory with the app's
// bindings).
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { CLOSE } from "../../src/gateway/close-codes";
import { IdentityService, type IdentityOptions } from "../../src/identity/service";
import { newSecret } from "../../src/identity/tokens";
import { PgIdentityStore } from "../../src/persistence/identity-store";
import { ROLES, verifyIdentityPrivileges, verifyIdentityRole } from "../../src/persistence/roles";
import type { TestClient } from "../helpers/client";
import {
  closedWithin,
  decoded,
  openSession,
  req,
  sendResume,
  startIdentityApp,
  withCookie,
  type IdentityApp,
} from "../helpers/identity-app";
import { describePg, freshDatabase, sleep, type TestDatabase } from "../helpers/pg";
import { waitFor } from "../helpers/server";

let db: TestDatabase;
let admin: Pool;
let role: RuntimeLogin; // the login under test, set by the running suite
const running: IdentityApp[] = [];
const clients: TestClient[] = [];

async function start(options: IdentityOptions = {}) {
  const app = await startIdentityApp(
    new PgIdentityStore(db.rolePool(role, { max: POOL_MAX[role] })),
    options,
  );
  running.push(app);
  return app;
}

async function session(app: IdentityApp) {
  const c = await openSession(app);
  clients.push(c);
  return c;
}

async function authenticated(app: IdentityApp) {
  const g = await app.guest();
  const ticket = await app.ticket(g.token);
  const client = await session(app);
  const id = sendResume(client, ticket);
  return { ...g, ticket, client, id, ok: decoded(await client.next()) };
}

const sessionIdOf = async (playerId: string) =>
  (await admin.query("SELECT id FROM sessions WHERE player_id = $1", [playerId])).rows[0]
    .id as string;

// P8-9 G-1: the suite connects AS its login (test/helpers/pg.ts rolePool: the role's own URL and
// password, never the superuser with SET ROLE) and refuses to run unless the backend's
// session_user and current_user are that role; it also runs the production verifier (R1 + R2), so it
// passes only with the exact 0009 identity grants. Small pools: the role's test connection limit is
// 64 (test/helpers/pg.ts).
type RuntimeLogin = "identity";
const RUNTIME_LOGINS: [label: string, role: RuntimeLogin][] = [
  [", aquadive_identity login", "identity"],
];
const POOL_MAX: Readonly<Record<RuntimeLogin, number>> = { identity: 6 };

/** Fails unless `pool` is a real, non-superuser login as `login` (no SET ROLE, no fallback). */
async function assertRealLogin(pool: Pool, login: RuntimeLogin) {
  const who = await pool.query(
    `SELECT session_user::text AS session_user, current_user::text AS current_user, r.rolsuper
       FROM pg_roles r WHERE r.rolname = session_user`,
  );
  expect(who.rows).toEqual([
    { session_user: ROLES[login], current_user: ROLES[login], rolsuper: false },
  ]);
  await verifyIdentityRole(pool);
  await verifyIdentityPrivileges(pool);
}

describePg.each(RUNTIME_LOGINS)("P8-8 WebSocket authentication (PostgreSQL%s)", (_label, login) => {
  beforeAll(async () => {
    role = login;
    db = await freshDatabase();
    admin = db.pool({ max: 2 });
    await assertRealLogin(db.rolePool(role, { max: 1 }), role);
  }, 60_000);
  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await Promise.all(running.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("end to end: auth.ok { playerId } only; the ticket row is consumed exactly once", async () => {
    const app = await start();
    const a = await authenticated(app);
    expect(a.ok).toMatchObject({ t: "auth.ok", re: a.id, p: { playerId: a.playerId } });
    expect(Object.keys(a.ok.p)).toEqual(["playerId"]);
    const rows = await admin.query(
      `SELECT count(*) FILTER (WHERE t.used_at IS NOT NULL)::int AS used, count(*)::int AS n
         FROM ws_tickets t JOIN sessions s ON s.id = t.session_id WHERE s.player_id = $1`,
      [a.playerId],
    );
    expect(rows.rows[0]).toEqual({ used: 1, n: 1 });
    expect(app.gateway.authenticatedCount()).toBe(1);
  });

  it("replay on another connection → auth-failed + 4003", async () => {
    const app = await start();
    const a = await authenticated(app);
    const c = await session(app);
    sendResume(c, a.ticket);
    expect(decoded(await c.next()).p.code).toBe("auth-failed");
    expect((await c.closed).code).toBe(CLOSE.AUTH_FAILED);
  });

  it("one ticket on 20 sockets of two app instances at once: exactly one auth.ok (repeated 5×)", async () => {
    const opts = { failuresPerAddress: { max: 1_000, windowMs: 60_000 } };
    const [a1, a2] = [await start(opts), await start(opts)];
    const g = await a1.guest();
    for (let round = 0; round < 5; round++) {
      const ticket = await a1.ticket(g.token);
      const socks = await Promise.all(
        Array.from({ length: 20 }, (_, i) => session(i % 2 === 0 ? a1 : a2)),
      );
      socks.forEach((s) => sendResume(s, ticket));
      const firsts = await Promise.all(socks.map(async (s) => decoded(await s.next())));
      expect(firsts.filter((f) => f.t === "auth.ok")).toHaveLength(1);
      expect(firsts.filter((f) => f.p.code === "auth-failed")).toHaveLength(19);
      socks.forEach((s) => s.close());
      await Promise.all(socks.map((s) => s.closed));
    }
  });

  it("an expired ticket (TTL 1 s, database clock) → auth-failed", async () => {
    const app = await start({ ticketTtlSeconds: 1 });
    const g = await app.guest();
    const t = await app.ticket(g.token);
    await sleep(1_200);
    const c = await session(app);
    sendResume(c, t);
    expect(decoded(await c.next()).p.code).toBe("auth-failed");
  });

  it("revoked by ANOTHER process: the sweep closes the socket with 4003 in < 1 s (5 trials)", async () => {
    const app = await start();
    const other = new IdentityService(new PgIdentityStore(db.rolePool(role, { max: 2 })));
    const worst: number[] = [];
    for (let i = 0; i < 5; i++) {
      const a = await authenticated(app);
      await sleep(Math.random() * 500);
      const t0 = performance.now();
      await other.revokeSession(await sessionIdOf(a.playerId), "admin");
      const closed = await closedWithin(a.client, 1_000);
      worst.push(performance.now() - t0);
      expect(closed).toMatchObject({ code: 4003 });
    }
    console.log(`[P8-8 PG] cross-process revoke → close max ${Math.max(...worst).toFixed(1)} ms`);
    expect(Math.max(...worst)).toBeLessThan(1_000);
  });

  it("player disabled in the database: the socket is closed with 4003 in < 1 s", async () => {
    const app = await start();
    const a = await authenticated(app);
    const t0 = performance.now();
    await admin.query("UPDATE players SET status = 'disabled' WHERE id = $1", [a.playerId]);
    expect(await closedWithin(a.client, 1_000)).toMatchObject({ code: 4003 });
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  it("logout closes the session's sockets at once; its spare ticket is dead", async () => {
    const app = await start();
    const a = await authenticated(app);
    const spare = await app.ticket(a.token);
    const t0 = performance.now();
    expect((await req(app.port, "POST", "/auth/logout", withCookie(a.token))).status).toBe(204);
    expect((await a.client.closed).code).toBe(4003);
    expect(performance.now() - t0).toBeLessThan(1_000);
    const c = await session(app);
    sendResume(c, spare);
    expect(decoded(await c.next()).p.code).toBe("auth-failed");
  });

  it("restart: a ticket issued by one app instance is redeemed by a fresh one", async () => {
    const a1 = await start();
    const g = await a1.guest();
    const t = await a1.ticket(g.token);
    await a1.close();
    running.splice(running.indexOf(a1), 1);
    const a2 = await start();
    const c = await session(a2);
    sendResume(c, t);
    expect(decoded(await c.next()).p).toEqual({ playerId: g.playerId });
  });

  it("failure limit: a valid ticket is refused (rate-limited, 4008) and stays unconsumed", async () => {
    const app = await start({ failuresPerAddress: { max: 2, windowMs: 60_000 } });
    const g = await app.guest();
    const valid = await app.ticket(g.token);
    for (let i = 0; i < 2; i++) {
      const c = await session(app);
      sendResume(c, newSecret());
      await c.closed;
    }
    const c = await session(app);
    sendResume(c, valid);
    expect(decoded(await c.next()).p.code).toBe("rate-limited");
    expect((await c.closed).code).toBe(CLOSE.RATE_LIMITED);
    const used = await admin.query(
      `SELECT count(*)::int AS n FROM ws_tickets t JOIN sessions s ON s.id = t.session_id
        WHERE s.player_id = $1 AND t.used_at IS NOT NULL`,
      [g.playerId],
    );
    expect(used.rows[0].n).toBe(0);
  });

  it("log hygiene: no ticket or token in the logs", async () => {
    const app = await start();
    const a = await authenticated(app);
    await req(app.port, "POST", "/auth/logout", withCookie(a.token));
    await a.client.closed;
    await waitFor(() => app.gateway.authenticatedCount() === 0);
    const logs = app.logs.join("\n");
    expect(logs).not.toContain(a.ticket);
    expect(logs).not.toContain(a.token);
  });

  // P8-9 G-1 additions.

  it("G-1 logout on ANOTHER app instance (revokeByToken there): this instance's sweep closes the socket with 4003 in < 1 s; the session is revoked once", async () => {
    const [a1, a2] = [await start(), await start()];
    const a = await authenticated(a1);
    expect(a.ok).toMatchObject({ t: "auth.ok", p: { playerId: a.playerId } });
    const sid = await sessionIdOf(a.playerId);
    const t0 = performance.now();
    expect((await req(a2.port, "POST", "/auth/logout", withCookie(a.token))).status).toBe(204);
    expect(await closedWithin(a.client, 1_000)).toMatchObject({ code: 4003 });
    expect(performance.now() - t0).toBeLessThan(1_000);
    const row = await admin.query(
      "SELECT revoked_at IS NOT NULL AS revoked, revoked_reason FROM sessions WHERE id = $1",
      [sid],
    );
    expect(row.rows).toEqual([{ revoked: true, revoked_reason: "logout" }]);
    // Both instances now refuse the cookie; a second logout on the first changes nothing.
    for (const app of [a1, a2]) {
      expect((await req(app.port, "POST", "/ws-ticket", withCookie(a.token))).status).toBe(401);
    }
    expect((await req(a1.port, "POST", "/auth/logout", withCookie(a.token))).status).toBe(204);
    expect(
      (await admin.query("SELECT revoked_reason FROM sessions WHERE id = $1", [sid])).rows,
    ).toEqual([{ revoked_reason: "logout" }]);
    await waitFor(() => a1.gateway.authenticatedCount() === 0);
  });

  it("G-1 absolute expiry (2 s, database clock) without any revocation: the sweep closes the socket with 4003; the row stays unrevoked", async () => {
    const app = await start({ sessionIdleSeconds: 2, sessionAbsoluteSeconds: 2 });
    const a = await authenticated(app);
    expect(a.ok).toMatchObject({ t: "auth.ok" });
    expect(await closedWithin(a.client, 4_000)).toMatchObject({ code: 4003 });
    const row = await admin.query(
      "SELECT revoked_at, revoked_reason, expires_at <= now() AS expired FROM sessions s JOIN players p ON p.id = s.player_id WHERE p.id = $1",
      [a.playerId],
    );
    expect(row.rows).toEqual([{ revoked_at: null, revoked_reason: null, expired: true }]);
    expect((await req(app.port, "POST", "/ws-ticket", withCookie(a.token))).status).toBe(401);
  });
});

describePg("P8-8 WebSocket authentication: aquadive_app is refused (migration 0010)", () => {
  beforeAll(async () => {
    role = "identity";
    db = await freshDatabase();
    admin = db.pool({ max: 2 });
  }, 60_000);
  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await Promise.all(running.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("auth.resume with a valid ticket on an aquadive_app gateway → error internal, 1011, nothing bound, the ticket unconsumed; the identity gateway then redeems it", async () => {
    const good = await start();
    const g = await good.guest();
    const ticket = await good.ticket(g.token);
    const refused = await startIdentityApp(new PgIdentityStore(db.rolePool("app", { max: 2 })));
    running.push(refused);
    const c = await session(refused);
    sendResume(c, ticket);
    expect(decoded(await c.next())).toMatchObject({ t: "error", p: { code: "internal" } });
    expect((await c.closed).code).toBe(CLOSE.INTERNAL);
    expect(refused.gateway.authenticatedCount()).toBe(0);
    const used = await admin.query(
      `SELECT count(*) FILTER (WHERE t.used_at IS NOT NULL)::int AS used, count(*)::int AS n
         FROM ws_tickets t JOIN sessions s ON s.id = t.session_id WHERE s.player_id = $1`,
      [g.playerId],
    );
    expect(used.rows[0]).toEqual({ used: 0, n: 1 });
    const again = await session(good);
    sendResume(again, ticket);
    expect(decoded(await again.next())).toMatchObject({
      t: "auth.ok",
      p: { playerId: g.playerId },
    });
  });
});
