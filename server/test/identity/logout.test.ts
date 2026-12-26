// OD-18.18 S-3: POST /auth/logout under failure lockout, on a store failure and with unusual
// cookies.
//
// Before S-3, logout authenticated the cookie first. An address in failure lockout then got 204 and
// a cleared cookie while its session stayed live. Now logout revokes by token digest
// (IdentityService.logout → IdentityStore.revokeByToken). It is exempt from the lockout but has
// its own per-address budget, never authenticates or extends a session, and fails closed (503,
// cookie kept) when the store fails.
//
// The service and HTTP sections use the in-memory MemoryIdentityStore, which is NOT database
// evidence: PostgreSQL is not available on this machine. The last section runs the real statement
// against PostgreSQL as aquadive_identity (P8-9 G-1), and proves that aquadive_app is refused
// (migration 0010); it is skipped without AQUADIVE_PG_TEST_URL and reported as skipped.
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE } from "../../src/identity/cookie";
import { IdentityService, type IdentityOptions } from "../../src/identity/service";
import { newSecret, secretDigest } from "../../src/identity/tokens";
import { PgIdentityStore } from "../../src/persistence/identity-store";
import { ROLES, verifyIdentityPrivileges, verifyIdentityRole } from "../../src/persistence/roles";
import {
  ORIGIN,
  req,
  startIdentityApp,
  withCookie,
  type IdentityApp,
  type Res,
} from "../helpers/identity-app";
import { MemoryIdentityStore } from "../helpers/memory-identity-store";
import { describePg, freshDatabase, sleep, type TestDatabase } from "../helpers/pg";

const cookie = (token: string) => `${SESSION_COOKIE}=${token}`;
const LOOSE: IdentityOptions = { guestsPerAddress: { max: 1_000, windowMs: 60_000 } };
const ADDR = "198.51.100.7";
const OTHER_ADDR = "203.0.113.9";

function setup(options: IdentityOptions = {}) {
  const store = new MemoryIdentityStore();
  const svc = new IdentityService(store, { ...LOOSE, ...options });
  return { store, svc };
}

async function guest(svc: IdentityService, address = ADDR) {
  const g = await svc.createGuest(undefined, address);
  if (g.kind !== "created") throw new Error(g.kind);
  return g;
}

/** Lock `address` out with `n` failed (well-formed, unknown) credentials. */
async function lockOut(svc: IdentityService, address: string, n: number) {
  for (let i = 0; i < n; i++) await svc.authenticateSession(newSecret(), address);
  expect(await svc.authenticateSession(newSecret(), address)).toEqual({ kind: "rate-limited" });
}

const conn = () => ({ closeForIdentity: vi.fn() });

describe("S-3 logout decisions (IdentityService)", () => {
  it("normal: revokes by digest without authenticating; last_seen_at untouched; sockets closed", async () => {
    const { store, svc } = setup();
    const g = await guest(svc);
    const sid = store.sessionOf(g.playerId);
    const c = conn();
    expect(svc.bindings.bind(sid, c)).toBe(true);
    const seen = store.sessionState(sid).lastSeenAt;
    store.advance(5_000);
    store.calls.length = 0;
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: true });
    expect(store.calls).toEqual(["revokeByToken"]); // no authenticate: nothing touched or extended
    expect(store.sessionState(sid)).toEqual({ lastSeenAt: seen, revokedAt: store.now() });
    expect(c.closeForIdentity).toHaveBeenCalledWith(4003, "session revoked");
    expect(await svc.authenticateSession(g.token, ADDR)).toEqual({ kind: "refused" });
  });

  it("lockout: a locked-out address can still revoke its own session, and the lockout stays", async () => {
    const { store, svc } = setup({ failuresPerAddress: { max: 3, windowMs: 60_000 } });
    const g = await guest(svc);
    const other = await guest(svc);
    const sid = store.sessionOf(g.playerId);
    await lockOut(svc, ADDR, 3);
    expect(await svc.sessionFromCookie(cookie(g.token), ADDR)).toEqual({ kind: "rate-limited" });
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: true });
    expect(store.sessionState(sid).revokedAt).toBe(store.now());
    expect(await store.liveSessions([sid], 86_400)).toEqual(new Set());
    // Nothing was reset or bypassed: every credential from the address is still refused.
    expect(await svc.sessionFromCookie(cookie(other.token), ADDR)).toEqual({
      kind: "rate-limited",
    });
    expect(await svc.issueTicket(cookie(other.token), ADDR)).toEqual({ kind: "rate-limited" });
    expect(await svc.redeemTicket(newSecret(), ADDR)).toEqual({ kind: "rate-limited" });
    expect(await svc.authenticateSession(other.token, OTHER_ADDR)).toMatchObject({ kind: "ok" });
  });

  it("already revoked (here or by another process): ended, idempotent, not a failure; sockets closed at once", async () => {
    const { store, svc } = setup({ failuresPerAddress: { max: 1, windowMs: 60_000 } });
    const g = await guest(svc);
    const sid = store.sessionOf(g.playerId);
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: true });
    const at = store.sessionState(sid).revokedAt;
    store.advance(1_000);
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: false });
    expect(store.sessionState(sid).revokedAt).toBe(at); // one-way: the first revocation stands

    const h = await guest(svc);
    const hid = store.sessionOf(h.playerId);
    const c = conn();
    expect(svc.bindings.bind(hid, c)).toBe(true);
    store.revokeElsewhere(hid);
    expect(await svc.logout(cookie(h.token), ADDR)).toEqual({ kind: "ended", revoked: false });
    expect(c.closeForIdentity).toHaveBeenCalledWith(4003, "session revoked"); // no sweep wait

    // None of this counted as a failed credential (limit 1): the address is not locked out.
    const k = await guest(svc);
    expect(await svc.authenticateSession(k.token, ADDR)).toMatchObject({ kind: "ok" });
  });

  it("unknown well-formed token: the same answer (no oracle), but counted as a failed credential", async () => {
    const { svc } = setup({ failuresPerAddress: { max: 2, windowMs: 60_000 } });
    const g = await guest(svc);
    expect(await svc.logout(cookie(newSecret()), ADDR)).toEqual({ kind: "ended", revoked: false });
    expect(await svc.logout(cookie(newSecret()), ADDR)).toEqual({ kind: "ended", revoked: false });
    // Two misses reach the failure limit: the address is now locked out everywhere else…
    expect(await svc.authenticateSession(g.token, ADDR)).toEqual({ kind: "rate-limited" });
    // …and its own session can still be ended.
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: true });
  });

  it("no session cookie: ended, with no lookup, no failure and no budget used", async () => {
    const { store, svc } = setup({
      failuresPerAddress: { max: 1, windowMs: 60_000 },
      logoutsPerAddress: { max: 1, windowMs: 60_000 },
    });
    store.calls.length = 0;
    for (const header of [undefined, "", "theme=dark; lang=en"]) {
      expect(await svc.logout(header, ADDR)).toEqual({ kind: "ended", revoked: false });
    }
    expect(store.calls).toEqual([]);
    const g = await guest(svc);
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: true });
    const k = await guest(svc);
    expect(await svc.authenticateSession(k.token, ADDR)).toMatchObject({ kind: "ok" });
  });

  it("unreadable cookie (malformed, duplicated, oversized): never looked up, counted as a failure; the session survives", async () => {
    const { store, svc } = setup({ failuresPerAddress: { max: 3, windowMs: 60_000 } });
    const g = await guest(svc);
    const sid = store.sessionOf(g.playerId);
    store.calls.length = 0;
    for (const header of [
      `${SESSION_COOKIE}=not-a-token`,
      `${SESSION_COOKIE}=${g.token}; ${SESSION_COOKIE}=${newSecret()}`, // one copy is the real token
      `${SESSION_COOKIE}=${g.token}; pad=${"x".repeat(5_000)}`,
    ]) {
      expect(await svc.logout(header, ADDR)).toEqual({ kind: "unreadable" });
    }
    expect(store.calls).toEqual([]);
    expect(store.sessionState(sid).revokedAt).toBeNull();
    // Three unreadable cookies reach the failure limit.
    expect(await svc.sessionFromCookie(cookie(g.token), ADDR)).toEqual({ kind: "rate-limited" });
  });

  it("logout budget: past it, refused before any lookup; per address; renewed after the window", async () => {
    let t = 0;
    const { store, svc } = setup({
      logoutsPerAddress: { max: 2, windowMs: 60_000 },
      monotonic: () => t,
    });
    const [a, b] = [await guest(svc), await guest(svc)];
    expect(await svc.logout(cookie(newSecret()), ADDR)).toEqual({ kind: "ended", revoked: false });
    expect(await svc.logout(cookie(a.token), ADDR)).toEqual({ kind: "ended", revoked: true });
    store.calls.length = 0;
    expect(await svc.logout(cookie(b.token), ADDR)).toEqual({ kind: "rate-limited" });
    expect(store.calls).toEqual([]);
    expect(store.sessionState(store.sessionOf(b.playerId)).revokedAt).toBeNull();
    t = 60_000;
    expect(await svc.logout(cookie(b.token), ADDR)).toEqual({ kind: "ended", revoked: true });
    const c = await guest(svc, OTHER_ADDR);
    expect(await svc.logout(cookie(c.token), OTHER_ADDR)).toEqual({ kind: "ended", revoked: true });
  });

  it("store failure: the error reaches the caller; nothing revoked, closed or counted; a retry works", async () => {
    const { store, svc } = setup({ failuresPerAddress: { max: 1, windowMs: 60_000 } });
    const g = await guest(svc);
    const sid = store.sessionOf(g.playerId);
    const c = conn();
    expect(svc.bindings.bind(sid, c)).toBe(true);
    store.failRevoke = true;
    await expect(svc.logout(cookie(g.token), ADDR)).rejects.toThrow("simulated database fault");
    expect(store.sessionState(sid).revokedAt).toBeNull();
    expect(c.closeForIdentity).not.toHaveBeenCalled();
    store.failRevoke = false;
    expect(await svc.authenticateSession(g.token, ADDR)).toMatchObject({ kind: "ok" });
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: true });
  });

  it("an idle session is revoked too, without being touched (logout never extends a session)", async () => {
    const { store, svc } = setup({ sessionIdleSeconds: 60, sessionAbsoluteSeconds: 120 });
    const g = await guest(svc);
    const sid = store.sessionOf(g.playerId);
    store.advance(61_000);
    const seen = store.sessionState(sid).lastSeenAt;
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: true });
    expect(store.sessionState(sid)).toEqual({ lastSeenAt: seen, revokedAt: store.now() });
    expect(await svc.authenticateSession(g.token, ADDR)).toEqual({ kind: "refused" });
  });
});

describe("S-3 POST /auth/logout over HTTP (real app on loopback, in-memory store)", () => {
  const running: IdentityApp[] = [];
  afterEach(async () => {
    await Promise.all(running.splice(0).map((a) => a.close()));
  });

  async function http(options: IdentityOptions = {}) {
    const store = new MemoryIdentityStore();
    const app = await startIdentityApp(store, { ...LOOSE, ...options });
    running.push(app);
    return { store, app };
  }

  const logout = (app: IdentityApp, headers: Record<string, string>) =>
    req(app.port, "POST", "/auth/logout", headers);
  const sessionStatus = async (app: IdentityApp, token: string) =>
    (await req(app.port, "GET", "/auth/session", withCookie(token, {}))).status;
  const setCookies = (r: Res) => ([] as string[]).concat(r.headers["set-cookie"] ?? []);
  const expectCleared = (r: Res) => {
    expect([r.status, r.text]).toEqual([204, ""]);
    expect(setCookies(r)).toEqual([
      `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
    ]);
  };
  const expectKept = (r: Res, status: number, error: string) => {
    expect([r.status, r.json()]).toEqual([status, { error }]);
    expect(r.headers["set-cookie"]).toBeUndefined();
  };

  it("lockout (the S-3 defect): 204 + cleared cookie now means revoked; sockets closed; lockout unchanged", async () => {
    const { app, store } = await http({ failuresPerAddress: { max: 3, windowMs: 60_000 } });
    const g = await app.guest();
    const sid = store.sessionOf(g.playerId);
    const c = conn();
    expect(app.identity.bindings.bind(sid, c)).toBe(true);
    for (let i = 0; i < 3; i++) expect(await sessionStatus(app, newSecret())).toBe(401);
    expect(await sessionStatus(app, g.token)).toBe(429); // locked out, valid cookie included
    expectCleared(await logout(app, withCookie(g.token)));
    expect(store.sessionState(sid).revokedAt).not.toBeNull();
    expect(await store.liveSessions([sid], 86_400)).toEqual(new Set());
    expect(c.closeForIdentity).toHaveBeenCalledWith(4003, "session revoked");
    expect(await sessionStatus(app, g.token)).toBe(429);
    expect((await req(app.port, "POST", "/ws-ticket", withCookie(g.token))).status).toBe(429);
  });

  it("revoked now, already revoked, unknown token, no cookie: one identical answer (no oracle)", async () => {
    const { app } = await http();
    const g = await app.guest();
    const answers = [
      await logout(app, withCookie(g.token)),
      await logout(app, withCookie(g.token)),
      await logout(app, withCookie(newSecret())),
      await logout(app, ORIGIN),
    ];
    answers.forEach(expectCleared);
    expect(await sessionStatus(app, g.token)).toBe(401);
    const logs = app.logs.join("\n");
    expect(logs.match(/session revoked: logout/g)).toHaveLength(1);
    expect(logs).not.toContain(g.token);
  });

  it("unreadable cookie (malformed, duplicated): 400, cookie kept, the session survives", async () => {
    const { app } = await http();
    const g = await app.guest();
    for (const value of [
      `${SESSION_COOKIE}=nope`,
      `${SESSION_COOKIE}=${g.token}; ${SESSION_COOKIE}=${newSecret()}`,
    ]) {
      expectKept(await logout(app, { ...ORIGIN, cookie: value }), 400, "bad-request");
    }
    expect(await sessionStatus(app, g.token)).toBe(200);
  });

  it("store failure: 503, cookie kept, session still live, error not logged; a retry logs out", async () => {
    const { app, store } = await http();
    const g = await app.guest();
    store.failRevoke = true;
    expectKept(await logout(app, withCookie(g.token)), 503, "unavailable");
    store.failRevoke = false;
    expect(await sessionStatus(app, g.token)).toBe(200);
    const logs = app.logs.join("\n");
    expect(logs).toContain("logout failed: session store unavailable");
    expect(logs).not.toContain("simulated database fault");
    expect(logs).not.toContain(g.token);
    expectCleared(await logout(app, withCookie(g.token)));
    expect(await sessionStatus(app, g.token)).toBe(401);
  });

  it("logout budget spent: 429, cookie kept, no lookup; CSRF still refuses first (403)", async () => {
    const { app, store } = await http({ logoutsPerAddress: { max: 2, windowMs: 60_000 } });
    const [a, b] = [await app.guest(), await app.guest()];
    expectCleared(await logout(app, withCookie(newSecret())));
    expectCleared(await logout(app, withCookie(a.token)));
    store.calls.length = 0;
    expectKept(await logout(app, withCookie(b.token)), 429, "too-many-requests");
    expectKept(await logout(app, { cookie: cookie(b.token) }), 403, "forbidden");
    expect(store.calls).toEqual([]);
    expect(await sessionStatus(app, b.token)).toBe(200);
  });
});

// P8-9 G-1: every PostgreSQL case runs as aquadive_identity (the identity runtime's role, migration
// 0009). It also ran as aquadive_app until migration 0010 revoked that role's identity privileges;
// the suite after this one proves app is refused. The pass connects AS its login
// (test/helpers/pg.ts rolePool: the role's own URL and password, never the superuser with SET ROLE)
// and refuses to run if the backend's session_user / current_user is anything else. It also runs the
// production verifier (R1 + R2) on its pool, so it can only pass with the exact 0009 identity
// grants. Small pools: the role's test connection limit is 64 (test/helpers/pg.ts).
type RuntimeLogin = "identity";
const RUNTIME_LOGINS: [login: string, role: RuntimeLogin][] = [[ROLES.identity, "identity"]];
const POOL_MAX: Readonly<Record<RuntimeLogin, number>> = { identity: 6 };

/** Fails unless `pool` is a real, non-superuser login as `role` (no SET ROLE, no fallback). */
async function assertRealLogin(pool: Pool, role: RuntimeLogin) {
  const who = await pool.query(
    `SELECT session_user::text AS session_user, current_user::text AS current_user, r.rolsuper
       FROM pg_roles r WHERE r.rolname = session_user`,
  );
  expect(who.rows).toEqual([
    { session_user: ROLES[role], current_user: ROLES[role], rolsuper: false },
  ]);
  await verifyIdentityRole(pool);
  await verifyIdentityPrivileges(pool);
}

describePg.each(RUNTIME_LOGINS)("S-3 logout against PostgreSQL (%s)", (_login, role) => {
  let db: TestDatabase;
  let runtime: Pool; // the login under test: aquadive_identity
  let admin: Pool;
  beforeAll(async () => {
    db = await freshDatabase();
    runtime = db.rolePool(role, { max: POOL_MAX[role] });
    admin = db.pool({ max: 2 });
    await assertRealLogin(runtime, role);
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  });

  const sessionIdOf = async (playerId: string) =>
    (await admin.query("SELECT id FROM sessions WHERE player_id = $1", [playerId])).rows[0]
      .id as string;
  const rowOf = async (sid: string) =>
    (
      await admin.query(
        "SELECT last_seen_at::text AS seen, revoked_at::text AS at, revoked_reason FROM sessions WHERE id = $1",
        [sid],
      )
    ).rows[0] as { seen: string; at: string | null; revoked_reason: string | null };

  it("revokeByToken: revokes once (the S-2 guard admits only the database time), last_seen_at untouched; again → already revoked; unknown → null", async () => {
    const store = new PgIdentityStore(runtime);
    const g = await guest(new IdentityService(store, LOOSE));
    const sid = await sessionIdOf(g.playerId);
    const before = await rowOf(sid);
    await sleep(20);
    expect(await store.revokeByToken(secretDigest(g.token), "logout")).toEqual({
      sessionId: sid,
      revokedNow: true,
    });
    const after = await rowOf(sid);
    expect(after.seen).toBe(before.seen);
    expect(after.revoked_reason).toBe("logout");
    expect(after.at).not.toBeNull();
    expect(await store.revokeByToken(secretDigest(g.token), "logout")).toEqual({
      sessionId: sid,
      revokedNow: false,
    });
    expect(await rowOf(sid)).toEqual(after); // one-way: nothing changed
    expect(await store.revokeByToken(secretDigest(newSecret()), "logout")).toBeNull();
  });

  it("concurrent revocations of one session from two processes: exactly one revokes (repeated 5×)", async () => {
    const svc = new IdentityService(new PgIdentityStore(runtime), LOOSE);
    const stores = [
      new PgIdentityStore(runtime),
      new PgIdentityStore(db.rolePool(role, { max: 6 })),
    ];
    for (let round = 0; round < 5; round++) {
      const g = await guest(svc);
      const sid = await sessionIdOf(g.playerId);
      const [bySession, byToken] = await Promise.all([
        svc.revokeSession(sid, "security"),
        Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            stores[i % 2]!.revokeByToken(secretDigest(g.token), "logout"),
          ),
        ),
      ]);
      const winners = byToken.filter((r) => r?.revokedNow === true).length + (bySession ? 1 : 0);
      expect(winners).toBe(1);
      expect(byToken.every((r) => r?.sessionId === sid)).toBe(true);
    }
  });

  it("an idle session (1 s, database clock) is revoked too, without being touched", async () => {
    const svc = new IdentityService(new PgIdentityStore(runtime), {
      ...LOOSE,
      sessionIdleSeconds: 1,
      sessionAbsoluteSeconds: 60,
    });
    const g = await guest(svc);
    const sid = await sessionIdOf(g.playerId);
    await sleep(1_200);
    const before = await rowOf(sid);
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: true });
    expect((await rowOf(sid)).seen).toBe(before.seen);
  });

  it("HTTP: a locked-out address logs out for real (204 only after the database revoked)", async () => {
    const app = await startIdentityApp(new PgIdentityStore(runtime), {
      ...LOOSE,
      failuresPerAddress: { max: 3, windowMs: 60_000 },
    });
    try {
      const g = await app.guest();
      for (let i = 0; i < 3; i++) {
        const r = await req(app.port, "GET", "/auth/session", withCookie(newSecret(), {}));
        expect(r.status).toBe(401);
      }
      expect((await req(app.port, "GET", "/auth/session", withCookie(g.token, {}))).status).toBe(
        429,
      );
      const out = await req(app.port, "POST", "/auth/logout", withCookie(g.token));
      expect(out.status).toBe(204);
      expect((await rowOf(await sessionIdOf(g.playerId))).revoked_reason).toBe("logout");
    } finally {
      await app.close();
    }
  });

  it("database failure: logout rejects in the service and answers 503 with the cookie kept", async () => {
    const dead = db.rolePool(role, { max: 1 });
    await dead.end();
    const svc = new IdentityService(new PgIdentityStore(dead));
    await expect(svc.logout(cookie(newSecret()), ADDR)).rejects.toThrow();
    const app = await startIdentityApp(new PgIdentityStore(dead));
    try {
      const r = await req(app.port, "POST", "/auth/logout", withCookie(newSecret()));
      expect([r.status, r.json()]).toEqual([503, { error: "unavailable" }]);
      expect(r.headers["set-cookie"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  // P8-9 G-1 additions.

  it("revokeByToken in a transaction: a rollback leaves the session live; a refused reason (23514) changes nothing; the committed revocation is final", async () => {
    const svc = new IdentityService(new PgIdentityStore(runtime), LOOSE);
    const g = await guest(svc);
    const sid = await sessionIdOf(g.playerId);
    const before = await rowOf(sid);
    const c = await runtime.connect();
    try {
      await c.query("BEGIN");
      const inTx = new PgIdentityStore(c as unknown as Pool); // revokeByToken only calls query()
      expect(await inTx.revokeByToken(secretDigest(g.token), "logout")).toEqual({
        sessionId: sid,
        revokedNow: true,
      });
      expect(
        (await c.query("SELECT revoked_reason FROM sessions WHERE id = $1", [sid])).rows,
      ).toEqual([{ revoked_reason: "logout" }]);
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
    expect(await rowOf(sid)).toEqual(before); // nothing committed
    expect(await svc.authenticateSession(g.token, ADDR)).toMatchObject({ kind: "ok" });
    const live = await rowOf(sid);
    // A reason outside the 0005 CHECK: the statement fails as a whole (23514), nothing is revoked.
    await expect(
      new PgIdentityStore(runtime).revokeByToken(secretDigest(g.token), "bogus" as "logout"),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await rowOf(sid)).toEqual(live);
    expect(await svc.logout(cookie(g.token), ADDR)).toEqual({ kind: "ended", revoked: true });
    const ended = await rowOf(sid);
    expect([ended.at !== null, ended.revoked_reason]).toEqual([true, "logout"]);
    // The login under test cannot reverse or rewrite it (0005 guard, AQ020)…
    for (const sql of [
      "UPDATE sessions SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1",
      "UPDATE sessions SET revoked_reason = 'admin' WHERE id = $1",
    ]) {
      await expect(runtime.query(sql, [sid]), sql).rejects.toMatchObject({ code: "AQ020" });
    }
    // …nor delete it (no DELETE grant, 42501).
    await expect(runtime.query("DELETE FROM sessions WHERE id = $1", [sid])).rejects.toMatchObject({
      code: "42501",
    });
    expect(await rowOf(sid)).toEqual(ended);
    expect(await svc.authenticateSession(g.token, ADDR)).toEqual({ kind: "refused" });
  });

  it("HTTP: after logout the cookie is refused (401) on /auth/session and /ws-ticket; a second logout is 204 and changes nothing", async () => {
    const app = await startIdentityApp(new PgIdentityStore(runtime), LOOSE);
    try {
      const g = await app.guest();
      const sid = await sessionIdOf(g.playerId);
      expect((await req(app.port, "GET", "/auth/session", withCookie(g.token, {}))).status).toBe(
        200,
      );
      expect((await req(app.port, "POST", "/auth/logout", withCookie(g.token))).status).toBe(204);
      const ended = await rowOf(sid);
      expect([ended.at !== null, ended.revoked_reason]).toEqual([true, "logout"]);
      expect((await req(app.port, "GET", "/auth/session", withCookie(g.token, {}))).status).toBe(
        401,
      );
      expect((await req(app.port, "POST", "/ws-ticket", withCookie(g.token))).status).toBe(401);
      expect((await req(app.port, "POST", "/auth/logout", withCookie(g.token))).status).toBe(204);
      expect(await rowOf(sid)).toEqual(ended); // one-way: the first revocation stands
      expect(app.logs.join("\n").match(/session revoked: logout/g)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});

describePg("S-3 logout against PostgreSQL: aquadive_app is refused (migration 0010)", () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  });

  it("revokeByToken fails 42501 and logout answers 503 with the cookie kept; the session stays live and unchanged", async () => {
    const identity = new IdentityService(
      new PgIdentityStore(db.rolePool("identity", { max: 2 })),
      LOOSE,
    );
    const admin = db.pool({ max: 1 });
    const g = await guest(identity);
    const row = async () =>
      (
        await admin.query("SELECT to_jsonb(s) AS s FROM sessions s WHERE player_id = $1", [
          g.playerId,
        ])
      ).rows;
    const before = await row();
    expect(before).toHaveLength(1);
    const appStore = new PgIdentityStore(db.rolePool("app", { max: 2 }));
    await expect(appStore.revokeByToken(secretDigest(g.token), "logout")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      new IdentityService(appStore, LOOSE).logout(cookie(g.token), ADDR),
    ).rejects.toMatchObject({ code: "42501" });
    const app = await startIdentityApp(appStore, LOOSE);
    try {
      const r = await req(app.port, "POST", "/auth/logout", withCookie(g.token));
      expect([r.status, r.json()]).toEqual([503, { error: "unavailable" }]);
      expect(r.headers["set-cookie"]).toBeUndefined();
    } finally {
      await app.close();
    }
    expect(await row()).toEqual(before);
    expect(await identity.authenticateSession(g.token, ADDR)).toMatchObject({ kind: "ok" });
  });
});
