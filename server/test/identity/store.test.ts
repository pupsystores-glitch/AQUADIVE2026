// P8-8 identity against a REAL PostgreSQL (test/helpers/pg.ts; skipped without AQUADIVE_PG_TEST_URL).
// Migration 0005 rules, least privilege, single use under concurrency, expiry, idle timeout,
// revocation, disabled players, cross-process revocation sweep. Every identity operation runs as
// aquadive_identity (migration 0009, P8-9 G-1); aquadive_app, whose identity privileges migration 0010
// revoked, is proven unable to run any of them.
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sqlState } from "../../src/persistence/db";
import { PgIdentityStore } from "../../src/persistence/identity-store";
import {
  assertLeastPrivilege,
  ROLES,
  verifyIdentityPrivileges,
  verifyIdentityRole,
} from "../../src/persistence/roles";
import { SESSION_COOKIE } from "../../src/identity/cookie";
import { IdentityService, type IdentityOptions } from "../../src/identity/service";
import { newSecret, secretDigest, uuidv7 } from "../../src/identity/tokens";
import { describePg, freshDatabase, sleep, type TestDatabase } from "../helpers/pg";

const code = async (pool: Pool, sql: string, params: unknown[] = []) => {
  try {
    await pool.query(sql, params);
    return "ok";
  } catch (e) {
    return sqlState(e);
  }
};

const cookie = (token: string) => `${SESSION_COOKIE}=${token}`;
const LOOSE = {
  guestsPerAddress: { max: 10_000, windowMs: 60_000 },
  ticketsPerSession: { max: 10_000, windowMs: 60_000 },
};

let db: TestDatabase;
/** aquadive_identity: the login every identity operation runs as. */
let identity: Pool;
/** aquadive_app: refused everywhere (migration 0010). */
let app: Pool;
let admin: Pool;
let reader: Pool;
/** The runtime pool service() uses: aquadive_identity in both suites. */
let runtime: Pool;
const service = (o: IdentityOptions = {}) =>
  new IdentityService(new PgIdentityStore(runtime), { ...LOOSE, ...o });

async function guest(svc: IdentityService) {
  const g = await svc.createGuest(undefined, "127.0.0.1");
  if (g.kind !== "created") throw new Error(g.kind);
  return g;
}

describePg("P8-8 identity: database rules and privileges", () => {
  beforeAll(async () => {
    db = await freshDatabase();
    identity = db.rolePool("identity", { max: 6 });
    app = db.rolePool("app", { max: 2 });
    runtime = identity;
    admin = db.pool({ max: 2 });
    reader = db.rolePool("reader", { max: 1 });
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  });

  it("stores only digests: no raw token in any identity table", async () => {
    const g = await guest(service());
    const dump = JSON.stringify(
      (await admin.query("SELECT p.*, s.* FROM players p JOIN sessions s ON s.player_id = p.id"))
        .rows,
    );
    expect(dump).not.toContain(g.token);
    const row = (
      await admin.query("SELECT token_hash FROM sessions WHERE player_id = $1", [g.playerId])
    ).rows[0];
    expect((row.token_hash as Buffer).equals(secretDigest(g.token))).toBe(true);
    const cols = (
      await admin.query(
        `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
          WHERE table_name IN ('players', 'sessions', 'ws_tickets') ORDER BY 1`,
      )
    ).rows.map((r) => r.c as string);
    // No personal data, network data or money in identity (OD-21, separation from the wallet).
    for (const c of cols) expect(c).not.toMatch(/ip|addr|agent|email|balance|amount|currency|bet/);
  });

  it("I-1..I-6: immutable identity, one-way revocation, single-use tickets, 30 s cap (AQ020 / 23514)", async () => {
    const svc = service();
    const g = await guest(svc);
    const s = (await admin.query("SELECT id FROM sessions WHERE player_id = $1", [g.playerId]))
      .rows[0].id;
    const t = await svc.issueTicket(cookie(g.token), "a");
    expect(t.kind).toBe("issued");
    const hash = secretDigest((t as { ticket: string }).ticket);
    for (const sql of [
      "UPDATE sessions SET token_hash = $2 WHERE id = $1",
      "UPDATE sessions SET player_id = (SELECT id FROM players LIMIT 1 OFFSET 0) , token_hash = $2 WHERE id = $1",
    ]) {
      expect(await code(admin, sql, [s, secretDigest(newSecret())])).toBe("AQ020");
    }
    // I-1 (guard trigger) fires before the 168-hour CHECK that this row would also break.
    expect(
      await code(
        admin,
        "UPDATE sessions SET expires_at = expires_at + interval '1 day' WHERE id = $1",
        [s],
      ),
    ).toBe("AQ020");
    expect(
      await code(
        admin,
        "UPDATE sessions SET last_seen_at = last_seen_at - interval '1 hour' WHERE id = $1",
        [s],
      ),
    ).toBe("AQ020");
    expect(
      await code(admin, "UPDATE players SET kind = 'oauth', external_ref = 'x' WHERE id = $1", [
        g.playerId,
      ]),
    ).toBe("AQ020");
    // Ticket: used once, then frozen; never un-used.
    expect(
      await code(admin, "UPDATE ws_tickets SET used_at = now() WHERE ticket_hash = $1", [hash]),
    ).toBe("ok");
    expect(
      await code(admin, "UPDATE ws_tickets SET used_at = now() WHERE ticket_hash = $1", [hash]),
    ).toBe("AQ020");
    expect(
      await code(admin, "UPDATE ws_tickets SET used_at = NULL WHERE ticket_hash = $1", [hash]),
    ).toBe("AQ020");
    expect(
      await code(
        admin,
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at) VALUES ($1, $2, now() + interval '31 seconds')",
        [secretDigest(newSecret()), s],
      ),
    ).toBe("23514");
    // Revocation is final.
    await svc.revokeSession(s, "logout");
    expect(
      await code(
        admin,
        "UPDATE sessions SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1",
        [s],
      ),
    ).toBe("AQ020");
    expect(
      await code(admin, "UPDATE sessions SET revoked_reason = 'admin' WHERE id = $1", [s]),
    ).toBe("AQ020");
    // Sessions longer than 7 d and guests with an external identity are refused.
    expect(
      await code(
        admin,
        "INSERT INTO sessions (id, player_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '8 days')",
        [uuidv7(), g.playerId, secretDigest(newSecret())],
      ),
    ).toBe("23514");
    expect(
      await code(admin, "INSERT INTO players (id, kind, external_ref) VALUES ($1, 'guest', 'x')", [
        uuidv7(),
      ]),
    ).toBe("23514");
  });

  it("aquadive_identity: no DELETE / TRUNCATE / DDL / identity-column UPDATE; reader and PUBLIC see nothing", async () => {
    await assertLeastPrivilege(identity); // a least-privilege role
    for (const sql of [
      "DELETE FROM sessions",
      "DELETE FROM ws_tickets",
      "DELETE FROM players",
      "TRUNCATE ws_tickets",
      "UPDATE sessions SET token_hash = token_hash",
      "UPDATE sessions SET expires_at = expires_at",
      "UPDATE ws_tickets SET expires_at = expires_at",
      "UPDATE players SET status = 'disabled'",
      "ALTER TABLE sessions DISABLE TRIGGER sessions_guard",
      "DROP TRIGGER ws_tickets_guard ON ws_tickets",
    ]) {
      expect([sql, await code(identity, sql)]).toEqual([sql, "42501"]);
    }
    for (const t of ["players", "sessions", "ws_tickets"]) {
      expect(await code(reader, `SELECT count(*) FROM ${t}`)).toBe("42501");
    }
    const pub = await admin.query(
      `SELECT bool_or(has_table_privilege('public', c.oid, 'SELECT')) AS s FROM pg_class c
        WHERE relname IN ('players', 'sessions', 'ws_tickets')`,
    );
    expect(pub.rows[0].s).toBe(false);
  });

  it("migration 0010: aquadive_app runs no identity operation: every store method and every direct read, write or lock is 42501; nothing changes", async () => {
    const svc = service();
    const g = await guest(svc);
    const t = await svc.issueTicket(cookie(g.token), "a");
    if (t.kind !== "issued") throw new Error(t.kind);
    const rows = async () =>
      (
        await admin.query(
          `SELECT (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM players p) AS players,
                  (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM sessions s) AS sessions,
                  (SELECT jsonb_agg(to_jsonb(k) ORDER BY k.ticket_hash) FROM ws_tickets k) AS tickets`,
        )
      ).rows[0];
    const sid = await sessionOf(g.playerId);
    const before = await rows();
    const store = new PgIdentityStore(app);
    const digest = () => secretDigest(newSecret());
    for (const [what, run] of [
      [
        "createGuest",
        () =>
          store.createGuest({
            playerId: uuidv7(),
            sessionId: uuidv7(),
            tokenHash: digest(),
            absoluteSeconds: 3600,
          }),
      ],
      ["authenticate", () => store.authenticate(secretDigest(g.token), 3600)],
      ["issueTicket", () => store.issueTicket(sid, digest(), 30, 3600)],
      ["redeemTicket", () => store.redeemTicket(secretDigest(t.ticket), 3600)],
      ["revoke", () => store.revoke(sid, "admin")],
      ["revokeByToken", () => store.revokeByToken(secretDigest(g.token), "logout")],
      ["liveSessions", () => store.liveSessions([sid], 3600)],
    ] as [string, () => Promise<unknown>][]) {
      const got = await run().then(
        () => "ok",
        (e: unknown) => sqlState(e),
      );
      expect([what, got]).toEqual([what, "42501"]);
    }
    for (const [sql, params] of [
      ["SELECT id FROM players", []],
      ["SELECT id FROM sessions", []],
      ["SELECT session_id FROM ws_tickets", []],
      ["SELECT id FROM players FOR KEY SHARE", []],
      ["INSERT INTO players (id, kind) VALUES ($1, 'guest')", [uuidv7()]],
      [
        "INSERT INTO sessions (id, player_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
        [uuidv7(), g.playerId, digest()],
      ],
      [
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at) VALUES ($1, $2, now() + interval '10 seconds')",
        [digest(), sid],
      ],
      // No WHERE: only the UPDATE privilege decides (a WHERE would also need SELECT).
      ["UPDATE sessions SET last_seen_at = now()", []],
      ["UPDATE sessions SET revoked_at = now(), revoked_reason = 'admin'", []],
      ["UPDATE ws_tickets SET used_at = now()", []],
      ["DELETE FROM sessions", []],
      ["TRUNCATE ws_tickets", []],
      ["SET ROLE aquadive_identity", []],
    ] as [string, unknown[]][]) {
      expect([sql, await code(app, sql, params)]).toEqual([sql, "42501"]);
    }
    expect(await rows()).toEqual(before);
    await assertLeastPrivilege(app); // still an ordinary runtime role for the Authority
    expect(await svc.redeemTicket(t.ticket, "a")).toMatchObject({ kind: "ok" }); // unconsumed
  });

  // OD-18.18 S-2 (migration 0005, option C): column-scoped INSERT grants + BEFORE INSERT OR UPDATE
  // guards (I-7, I-8). Trigger refusals are AQ020, lifetime caps stay CHECK 23514, a column the
  // runtime role may not write is 42501.

  const sessionOf = async (playerId: string) =>
    (await admin.query("SELECT id FROM sessions WHERE player_id = $1", [playerId])).rows[0]
      .id as string;

  it("S-2 positive: guest → authenticate → ticket → redeem → revoke write only database-time timestamps", async () => {
    const svc = service();
    const g = await guest(svc);
    const sid = await sessionOf(g.playerId);
    const born = await admin.query(
      `SELECT p.kind, p.created_at = s.created_at AND s.created_at = s.last_seen_at AS one_instant,
              extract(epoch FROM s.expires_at - s.created_at)::int AS lifetime, s.revoked_at
         FROM players p JOIN sessions s ON s.player_id = p.id WHERE s.id = $1`,
      [sid],
    );
    // createGuest is ONE statement: player and session are born at the same database instant.
    expect(born.rows[0]).toEqual({
      kind: "guest",
      one_instant: true,
      lifetime: 7 * 24 * 3600,
      revoked_at: null,
    });
    await sleep(30);
    expect(await svc.authenticateSession(g.token, "a")).toMatchObject({ kind: "ok" });
    const seen = await admin.query(
      "SELECT last_seen_at > created_at AS moved, last_seen_at <= now() AS not_future FROM sessions WHERE id = $1",
      [sid],
    );
    expect(seen.rows[0]).toEqual({ moved: true, not_future: true }); // valid advancement
    const t = await svc.issueTicket(cookie(g.token), "a");
    if (t.kind !== "issued") throw new Error(t.kind);
    expect(await svc.redeemTicket(t.ticket, "a")).toMatchObject({ kind: "ok" });
    const ticket = await admin.query(
      `SELECT used_at IS NOT NULL AND used_at >= created_at AND used_at < expires_at AS redeemed,
              extract(epoch FROM expires_at - created_at)::int AS ttl
         FROM ws_tickets WHERE ticket_hash = $1`,
      [secretDigest(t.ticket)],
    );
    expect(ticket.rows[0]).toEqual({ redeemed: true, ttl: 30 });
    await svc.revokeSession(sid, "logout");
    const revoked = await admin.query(
      "SELECT revoked_reason, revoked_at >= last_seen_at AND revoked_at <= now() AS at_db_time FROM sessions WHERE id = $1",
      [sid],
    );
    expect(revoked.rows[0]).toEqual({ revoked_reason: "logout", at_db_time: true });
  });

  it("S-2 INSERT: no future/past-shifted timestamps, no pre-revoked session, no pre-used ticket, guests only (any role)", async () => {
    const g = await guest(service());
    const sid = await sessionOf(g.playerId);
    const digest = () => secretDigest(newSecret());
    // Run as the superuser: the guards bind every role, not only the runtime role.
    const refused: [string, unknown[], string][] = [
      // players: guest-only creation (the trigger fires before the guest/external_ref CHECK).
      [
        "INSERT INTO players (id, kind, external_ref) VALUES ($1, 'oauth', 'x')",
        [uuidv7()],
        "AQ020",
      ],
      [
        "INSERT INTO players (id, kind, external_ref) VALUES ($1, 'operator', 'x')",
        [uuidv7()],
        "AQ020",
      ],
      [
        "INSERT INTO players (id, kind, external_ref) VALUES ($1, 'password', 'x')",
        [uuidv7()],
        "AQ020",
      ],
      [
        "INSERT INTO players (id, kind, created_at) VALUES ($1, 'guest', now() + interval '1 day')",
        [uuidv7()],
        "AQ020",
      ],
      [
        "INSERT INTO players (id, kind, created_at) VALUES ($1, 'guest', now() - interval '1 day')",
        [uuidv7()],
        "AQ020",
      ],
      // sessions: a lifetime shifted into the future (would pass the relative 7 d CHECK)…
      [
        "INSERT INTO sessions (id, player_id, token_hash, created_at, last_seen_at, expires_at) VALUES ($1, $2, $3, now() + interval '30 days', now() + interval '30 days', now() + interval '36 days')",
        [uuidv7(), g.playerId, digest()],
        "AQ020",
      ],
      // …or into the past, a future last_seen_at (idle bypass) and a backdated one.
      [
        "INSERT INTO sessions (id, player_id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, now() - interval '1 day', now() + interval '6 days')",
        [uuidv7(), g.playerId, digest()],
        "AQ020",
      ],
      [
        "INSERT INTO sessions (id, player_id, token_hash, last_seen_at, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '1 day')",
        [uuidv7(), g.playerId, digest()],
        "AQ020",
      ],
      [
        "INSERT INTO sessions (id, player_id, token_hash, last_seen_at, expires_at) VALUES ($1, $2, $3, now() - interval '1 hour', now() + interval '1 day')",
        [uuidv7(), g.playerId, digest()],
        "AQ020",
      ],
      // pre-revoked sessions
      [
        "INSERT INTO sessions (id, player_id, token_hash, expires_at, revoked_at, revoked_reason) VALUES ($1, $2, $3, now() + interval '1 day', now(), 'logout')",
        [uuidv7(), g.playerId, digest()],
        "AQ020",
      ],
      [
        "INSERT INTO sessions (id, player_id, token_hash, expires_at, revoked_reason) VALUES ($1, $2, $3, now() + interval '1 day', 'admin')",
        [uuidv7(), g.playerId, digest()],
        "AQ020",
      ],
      // session expiry limits stay CHECK constraints
      [
        "INSERT INTO sessions (id, player_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '168 hours 1 second')",
        [uuidv7(), g.playerId, digest()],
        "23514",
      ],
      [
        "INSERT INTO sessions (id, player_id, token_hash, expires_at) VALUES ($1, $2, $3, now())",
        [uuidv7(), g.playerId, digest()],
        "23514",
      ],
      // tickets: future-shifted lifetime, backdated creation, pre-consumed, expiry limits
      [
        "INSERT INTO ws_tickets (ticket_hash, session_id, created_at, expires_at) VALUES ($1, $2, now() + interval '1 hour', now() + interval '1 hour 20 seconds')",
        [digest(), sid],
        "AQ020",
      ],
      [
        "INSERT INTO ws_tickets (ticket_hash, session_id, created_at, expires_at) VALUES ($1, $2, now() - interval '10 seconds', now() + interval '10 seconds')",
        [digest(), sid],
        "AQ020",
      ],
      [
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at, used_at) VALUES ($1, $2, now() + interval '10 seconds', now())",
        [digest(), sid],
        "AQ020",
      ],
      [
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds 1 millisecond')",
        [digest(), sid],
        "23514",
      ],
      [
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at) VALUES ($1, $2, now())",
        [digest(), sid],
        "23514",
      ],
    ];
    for (const [sql, params, want] of refused) {
      expect([sql, await code(admin, sql, params)]).toEqual([sql, want]);
    }
    // The approved maxima are still reachable exactly, with database-time creation.
    for (const [sql, params] of [
      [
        "INSERT INTO sessions (id, player_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '168 hours')",
        [uuidv7(), g.playerId, digest()],
      ],
      [
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds')",
        [digest(), sid],
      ],
      ["INSERT INTO players (id, kind, created_at) VALUES ($1, 'guest', now())", [uuidv7()]],
    ] as [string, unknown[]][]) {
      expect([sql, await code(admin, sql, params)]).toEqual([sql, "ok"]);
    }
  });

  it("S-2 aquadive_identity: INSERT names only the supplied columns (42501); non-guest kinds AQ020; caps 23514", async () => {
    const g = await guest(service());
    const sid = await sessionOf(g.playerId);
    const digest = () => secretDigest(newSecret());
    const forbidden: [string, unknown[]][] = [
      ["INSERT INTO players (id, kind, tenant_id) VALUES ($1, 'guest', 'other')", [uuidv7()]],
      ["INSERT INTO players (id, kind, status) VALUES ($1, 'guest', 'active')", [uuidv7()]],
      ["INSERT INTO players (id, kind, alias) VALUES ($1, 'guest', 'x')", [uuidv7()]],
      ["INSERT INTO players (id, kind, external_ref) VALUES ($1, 'oauth', 'x')", [uuidv7()]],
      ["INSERT INTO players (id, kind, created_at) VALUES ($1, 'guest', now())", [uuidv7()]],
      [
        "INSERT INTO sessions (id, player_id, token_hash, expires_at, created_at) VALUES ($1, $2, $3, now() + interval '1 day', now())",
        [uuidv7(), g.playerId, digest()],
      ],
      [
        "INSERT INTO sessions (id, player_id, token_hash, expires_at, last_seen_at) VALUES ($1, $2, $3, now() + interval '1 day', now())",
        [uuidv7(), g.playerId, digest()],
      ],
      [
        "INSERT INTO sessions (id, player_id, token_hash, expires_at, revoked_at, revoked_reason) VALUES ($1, $2, $3, now() + interval '1 day', now(), 'logout')",
        [uuidv7(), g.playerId, digest()],
      ],
      [
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at, created_at) VALUES ($1, $2, now() + interval '10 seconds', now())",
        [digest(), sid],
      ],
      [
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at, used_at) VALUES ($1, $2, now() + interval '10 seconds', now())",
        [digest(), sid],
      ],
    ];
    for (const [sql, params] of forbidden) {
      expect([sql, await code(identity, sql, params)]).toEqual([sql, "42501"]);
    }
    for (const kind of ["oauth", "password", "operator"]) {
      const sql = `INSERT INTO players (id, kind) VALUES ($1, '${kind}')`;
      expect([sql, await code(identity, sql, [uuidv7()])]).toEqual([sql, "AQ020"]);
    }
    expect(
      await code(
        identity,
        "INSERT INTO sessions (id, player_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '8 days')",
        [uuidv7(), g.playerId, digest()],
      ),
    ).toBe("23514");
    expect(
      await code(
        identity,
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at) VALUES ($1, $2, now() + interval '31 seconds')",
        [digest(), sid],
      ),
    ).toBe("23514");
    // The supplied columns alone still work for the runtime role.
    expect(
      await code(identity, "INSERT INTO players (id, kind) VALUES ($1, 'guest')", [uuidv7()]),
    ).toBe("ok");
    expect(
      await code(
        identity,
        "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds')",
        [digest(), sid],
      ),
    ).toBe("ok");
  });

  it("S-2 UPDATE: moving timestamps take the database time; revocation and redemption stay one-way", async () => {
    const svc = service();
    const g = await guest(svc);
    const sid = await sessionOf(g.playerId);
    const t = await svc.issueTicket(cookie(g.token), "a");
    if (t.kind !== "issued") throw new Error(t.kind);
    const hash = secretDigest(t.ticket);
    // As the runtime role, which holds UPDATE on exactly these columns.
    for (const [sql, params] of [
      ["UPDATE sessions SET last_seen_at = now() + interval '1 day' WHERE id = $1", [sid]], // idle bypass
      [
        "UPDATE sessions SET last_seen_at = last_seen_at + interval '1 second' WHERE id = $1",
        [sid],
      ],
      [
        "UPDATE sessions SET last_seen_at = last_seen_at - interval '1 second' WHERE id = $1",
        [sid],
      ],
      [
        "UPDATE sessions SET revoked_at = now() + interval '1 day', revoked_reason = 'logout' WHERE id = $1",
        [sid],
      ],
      [
        "UPDATE sessions SET revoked_at = now() - interval '1 day', revoked_reason = 'logout' WHERE id = $1",
        [sid],
      ],
      ["UPDATE ws_tickets SET used_at = now() - interval '1 hour' WHERE ticket_hash = $1", [hash]],
      ["UPDATE ws_tickets SET used_at = now() + interval '1 hour' WHERE ticket_hash = $1", [hash]],
    ] as [string, unknown[]][]) {
      expect([sql, await code(identity, sql, params)]).toEqual([sql, "AQ020"]);
    }
    // Unchanged values pass even though they are historical (no-op updates).
    for (const sql of [
      "UPDATE sessions SET last_seen_at = last_seen_at WHERE id = $1",
      "UPDATE sessions SET revoked_at = revoked_at, revoked_reason = revoked_reason WHERE id = $1",
    ]) {
      expect([sql, await code(identity, sql, [sid])]).toEqual([sql, "ok"]);
    }
    // Redemption at the database time succeeds once; replay and un-use are refused.
    const redeem = "UPDATE ws_tickets SET used_at = now() WHERE ticket_hash = $1";
    expect(await code(identity, redeem, [hash])).toBe("ok");
    expect(await code(identity, redeem, [hash])).toBe("AQ020");
    expect(
      await code(identity, "UPDATE ws_tickets SET used_at = NULL WHERE ticket_hash = $1", [hash]),
    ).toBe("AQ020");
    // Revocation at the database time succeeds once; reversal and rewriting are refused.
    const revoke =
      "UPDATE sessions SET revoked_at = now(), revoked_reason = 'security' WHERE id = $1";
    expect(await code(identity, revoke, [sid])).toBe("ok");
    for (const sql of [
      "UPDATE sessions SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1",
      "UPDATE sessions SET revoked_reason = 'logout' WHERE id = $1",
      revoke,
    ]) {
      expect([sql, await code(identity, sql, [sid])]).toEqual([sql, "AQ020"]);
    }
    // Immutable fields, also for the superuser.
    for (const [sql, params] of [
      ["UPDATE sessions SET created_at = created_at - interval '1 second' WHERE id = $1", [sid]],
      [
        "UPDATE ws_tickets SET expires_at = expires_at + interval '1 second' WHERE ticket_hash = $1",
        [hash],
      ],
      [
        "UPDATE players SET created_at = created_at - interval '1 second' WHERE id = $1",
        [g.playerId],
      ],
      ["UPDATE players SET tenant_id = 'other' WHERE id = $1", [g.playerId]],
    ] as [string, unknown[]][]) {
      expect([sql, await code(admin, sql, params)]).toEqual([sql, "AQ020"]);
    }
  });

  it("S-2 UPDATE: an older database time (clock step back) keeps last_seen_at via GREATEST; a backdated write is refused", async () => {
    const svc = service();
    const g = await guest(svc);
    const sid = await sessionOf(g.playerId);
    const onClient = async (c: PoolClient, sql: string, params: unknown[]) => {
      try {
        await c.query(sql, params);
        return "ok";
      } catch (e) {
        return sqlState(e);
      }
    };
    // A transaction's now() is fixed when it starts: this one reads an instant that the session's
    // last_seen_at is about to pass, exactly as a database clock stepped back would.
    const older = await admin.connect();
    try {
      await older.query("BEGIN");
      await older.query("SELECT now()");
      await sleep(30);
      expect(await svc.authenticateSession(g.token, "a")).toMatchObject({ kind: "ok" });
      const kept = await older.query(
        `UPDATE sessions SET last_seen_at = GREATEST(last_seen_at, now()) WHERE id = $1
         RETURNING last_seen_at > now() AS ahead`,
        [sid],
      );
      expect(kept.rows[0]).toEqual({ ahead: true }); // unchanged (historical) value accepted
      expect(
        await onClient(older, "UPDATE sessions SET last_seen_at = now() WHERE id = $1", [sid]),
      ).toBe("AQ020"); // moving it back to the older database time is refused
    } finally {
      await older.query("ROLLBACK");
      older.release();
    }
    expect(await svc.authenticateSession(g.token, "a")).toMatchObject({ kind: "ok" });
  });

  it("S-2 privilege escalation: the runtime role cannot widen grants, assume the owner or bypass the guards", async () => {
    for (const sql of [
      "SET ROLE aquadive_migrator",
      "SET session_replication_role = replica",
      "ALTER TABLE players ALTER COLUMN kind SET DEFAULT 'operator'",
      "ALTER TABLE players DISABLE TRIGGER players_guard",
      "ALTER TABLE ws_tickets DISABLE TRIGGER ws_tickets_guard",
      "DROP TRIGGER players_guard ON players",
      "CREATE OR REPLACE FUNCTION identity_players_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
      "ALTER FUNCTION identity_sessions_guard() OWNER TO aquadive_identity",
      "ALTER ROLE aquadive_identity SUPERUSER",
      "CREATE TABLE players_shadow (x int)",
    ]) {
      expect([sql, await code(identity, sql)]).toEqual([sql, "42501"]);
    }
    // A self-GRANT has no grant option: PostgreSQL refuses it or grants nothing (a warning). Either
    // way the forged columns stay out of reach.
    for (const sql of [
      "GRANT INSERT ON players TO aquadive_identity",
      "GRANT INSERT (created_at, last_seen_at, revoked_at) ON sessions TO aquadive_identity",
      "GRANT INSERT (created_at, used_at) ON ws_tickets TO aquadive_identity",
      "GRANT UPDATE (expires_at) ON sessions TO aquadive_identity",
    ]) {
      expect(["ok", "42501"]).toContain(await code(identity, sql));
    }
    const still = await admin.query(
      `SELECT has_column_privilege('aquadive_identity', 'players', 'tenant_id', 'INSERT')
           OR has_column_privilege('aquadive_identity', 'sessions', 'created_at', 'INSERT')
           OR has_column_privilege('aquadive_identity', 'sessions', 'revoked_at', 'INSERT')
           OR has_column_privilege('aquadive_identity', 'ws_tickets', 'used_at', 'INSERT')
           OR has_column_privilege('aquadive_identity', 'sessions', 'expires_at', 'UPDATE') AS widened`,
    );
    expect(still.rows[0].widened).toBe(false);
    expect(
      await code(identity, "INSERT INTO players (id, kind, tenant_id) VALUES ($1, 'guest', 'x')", [
        uuidv7(),
      ]),
    ).toBe("42501");
    await assertLeastPrivilege(identity); // P8-7 runtime-role invariant unchanged
  });

  // OD-18.18 S-2 DST correction: the session cap is CHECK (expires_at <= created_at + interval
  // '168 hours'), an absolute 604,800 s, the same duration the service writes (now() + 604,800 s).
  // The former interval '7 days' was calendar arithmetic in the session TimeZone, a setting any
  // role may change: 167 h across a spring-forward and 169 h across a fall-back in Europe/Berlin.
  // Fixed historical instants make the DST boundaries deterministic.
  //
  // Such rows need a historical created_at, which the BEFORE INSERT guards (I-7) refuse. The
  // CHECK-only probes therefore run on the SUPERUSER pool, inside a transaction that always rolls
  // back, with SET LOCAL session_replication_role = replica: ordinary triggers do not fire, CHECK
  // constraints still do. The setting ends with the transaction, and the runtime role cannot set
  // it at all (42501).
  const WEEK = 604_800; // seconds: IdentityService's default sessionAbsoluteSeconds
  const SPRING = "2026-03-25T12:00:00Z"; // Europe/Berlin CET→CEST on 2026-03-29 01:00 UTC
  const AUTUMN = "2026-10-21T12:00:00Z"; // Europe/Berlin CEST→CET on 2026-10-25 01:00 UTC
  const DST_ZONES = [
    "UTC",
    "Europe/Berlin",
    "America/New_York",
    "Australia/Lord_Howe",
    "Antarctica/Troll",
  ];

  interface ChecksOnly {
    /** A session born at `created` that lives `seconds`: "ok" or the SQLSTATE. */
    session(playerId: string, created: string, seconds: number): Promise<string | null>;
    /** A ticket born at `created` that lives `seconds`: "ok" or the SQLSTATE. */
    ticket(sessionId: string, created: string, seconds: number): Promise<string | null>;
    /** Length in seconds of the calendar interval '7 days' from `created` in this TimeZone. */
    calendarWeek(created: string): Promise<number>;
  }

  const settingsOf = async (c: PoolClient) =>
    (
      await c.query(
        `SELECT current_setting('session_replication_role') AS role,
                current_setting('TimeZone') AS tz`,
      )
    ).rows[0] as { role: string; tz: string };

  async function checksOnly(timeZone: string, body: (tx: ChecksOnly) => Promise<void>) {
    const c = await admin.connect();
    try {
      const before = await settingsOf(c);
      expect(before.role).toBe("origin");
      const who = await c.query(
        `SELECT current_user NOT IN ('aquadive_app', 'aquadive_identity') AND rolsuper AS privileged
           FROM pg_roles WHERE rolname = current_user`,
      );
      expect(who.rows[0].privileged).toBe(true);
      const probe = async (sql: string, params: unknown[]) => {
        await c.query("SAVEPOINT probe");
        try {
          await c.query(sql, params);
          await c.query("RELEASE SAVEPOINT probe");
          return "ok";
        } catch (e) {
          await c.query("ROLLBACK TO SAVEPOINT probe");
          await c.query("RELEASE SAVEPOINT probe");
          return sqlState(e);
        }
      };
      await c.query("BEGIN");
      try {
        await c.query("SET LOCAL session_replication_role = replica");
        await c.query("SELECT set_config('TimeZone', $1, true)", [timeZone]);
        expect(await settingsOf(c)).toEqual({ role: "replica", tz: timeZone });
        await body({
          session: (playerId, created, seconds) =>
            probe(
              `INSERT INTO sessions (id, player_id, token_hash, created_at, last_seen_at, expires_at)
               VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz,
                       $4::timestamptz + make_interval(secs => $5))`,
              [uuidv7(), playerId, secretDigest(newSecret()), created, seconds],
            ),
          ticket: (sessionId, created, seconds) =>
            probe(
              `INSERT INTO ws_tickets (ticket_hash, session_id, created_at, expires_at)
               VALUES ($1, $2, $3::timestamptz, $3::timestamptz + make_interval(secs => $4))`,
              [secretDigest(newSecret()), sessionId, created, seconds],
            ),
          calendarWeek: async (created) =>
            (
              await c.query(
                "SELECT extract(epoch FROM ($1::timestamptz + interval '7 days') - $1::timestamptz)::int AS s",
                [created],
              )
            ).rows[0].s as number,
        });
      } finally {
        await c.query("ROLLBACK");
      }
      // Confined to the transaction: the same connection fires triggers again, in its own zone.
      expect(await settingsOf(c)).toEqual(before);
    } finally {
      c.release();
    }
  }

  it("DST spring (Europe/Berlin): an exact 604,800 s session is accepted across CET→CEST", async () => {
    const g = await guest(service());
    await checksOnly("Europe/Berlin", async (tx) => {
      // This calendar week is only 167 h: interval '7 days' refused the service's own lifetime.
      expect(await tx.calendarWeek(SPRING)).toBe(WEEK - 3600);
      expect(await tx.session(g.playerId, SPRING, WEEK)).toBe("ok");
      expect(await tx.session(g.playerId, SPRING, WEEK + 1)).toBe("23514");
    });
  });

  it("DST autumn (Europe/Berlin): a session longer than 604,800 s is refused 23514 across CEST→CET", async () => {
    const g = await guest(service());
    await checksOnly("Europe/Berlin", async (tx) => {
      // This calendar week is 169 h: interval '7 days' allowed up to one extra hour.
      expect(await tx.calendarWeek(AUTUMN)).toBe(WEEK + 3600);
      for (const seconds of [WEEK + 1, WEEK + 1800, WEEK + 3600]) {
        expect([seconds, await tx.session(g.playerId, AUTUMN, seconds)]).toEqual([
          seconds,
          "23514",
        ]);
      }
      expect(await tx.session(g.playerId, AUTUMN, WEEK)).toBe("ok");
    });
  });

  it("no session TimeZone moves the cap: 604,800 s accepted and 604,801 s refused in every zone and week", async () => {
    const g = await guest(service());
    // Weeks that contain a DST change in at least one zone (EU, US, Lord Howe), plus a plain one.
    const weeks = [
      SPRING,
      AUTUMN,
      "2026-03-04T12:00:00Z",
      "2026-10-28T12:00:00Z",
      "2026-04-01T12:00:00Z",
      "2026-09-30T12:00:00Z",
      "2026-07-01T12:00:00Z",
    ];
    const spans = new Set<number>();
    for (const zone of DST_ZONES) {
      await checksOnly(zone, async (tx) => {
        for (const created of weeks) {
          spans.add(await tx.calendarWeek(created));
          for (const [seconds, want] of [
            [WEEK, "ok"],
            [WEEK + 1, "23514"],
          ] as const) {
            const got = await tx.session(g.playerId, created, seconds);
            expect([zone, created, seconds, got]).toEqual([zone, created, seconds, want]);
          }
        }
      });
    }
    // The matrix really contains calendar weeks shorter and longer than 168 h, so a calendar cap
    // would have been both too strict and too loose here.
    expect([...spans]).toEqual(expect.arrayContaining([WEEK, WEEK - 3600, WEEK + 3600]));
  });

  it("the normal guest path is unchanged: the service's 604,800 s session in any TimeZone (runtime role)", async () => {
    const g = await guest(service()); // the IdentityService defaults, as in production
    const life = await admin.query(
      "SELECT extract(epoch FROM expires_at - created_at)::int AS s FROM sessions WHERE player_id = $1",
      [g.playerId],
    );
    expect(life.rows[0].s).toBe(WEEK);
    // PgIdentityStore.createGuest itself, as aquadive_identity with every guard live, in each TimeZone;
    // nothing is committed.
    for (const zone of DST_ZONES) {
      const c = await identity.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('TimeZone', $1, true)", [zone]);
        const store = new PgIdentityStore(c as unknown as Pool); // createGuest only calls query()
        const sessionId = uuidv7();
        const guestOf = (id: string, absoluteSeconds: number) => ({
          playerId: uuidv7(),
          sessionId: id,
          tokenHash: secretDigest(newSecret()),
          absoluteSeconds,
        });
        await store.createGuest(guestOf(sessionId, WEEK));
        const row = await c.query(
          "SELECT extract(epoch FROM expires_at - created_at)::int AS s FROM sessions WHERE id = $1",
          [sessionId],
        );
        expect([zone, row.rows[0].s]).toEqual([zone, WEEK]);
        await expect(store.createGuest(guestOf(uuidv7(), WEEK + 1))).rejects.toMatchObject({
          code: "23514",
        });
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
    }
    // The guard bypass used above is out of the runtime role's reach.
    expect(await code(identity, "SET LOCAL session_replication_role = replica")).toBe("42501");
  });

  it("the 30 s ticket cap is unchanged, also across DST instants and in any TimeZone", async () => {
    const g = await guest(service());
    const sid = await sessionOf(g.playerId);
    // Born 15 s before the 2026 EU spring-forward and fall-back (01:00 UTC), and in a plain hour.
    const instants = ["2026-03-29T00:59:45Z", "2026-10-25T00:59:45Z", SPRING];
    for (const zone of DST_ZONES) {
      await checksOnly(zone, async (tx) => {
        for (const created of instants) {
          for (const [seconds, want] of [
            [30, "ok"],
            [30.001, "23514"],
            [0, "23514"],
          ] as const) {
            const got = await tx.ticket(sid, created, seconds);
            expect([zone, created, seconds, got]).toEqual([zone, created, seconds, want]);
          }
        }
      });
    }
    // At the database time, as the runtime role (guards live), the existing limits hold.
    const insert =
      "INSERT INTO ws_tickets (ticket_hash, session_id, expires_at) VALUES ($1, $2, now() + $3::interval)";
    expect(await code(identity, insert, [secretDigest(newSecret()), sid, "30 seconds"])).toBe("ok");
    expect(
      await code(identity, insert, [secretDigest(newSecret()), sid, "30 seconds 1 millisecond"]),
    ).toBe("23514");
  });
});

// P8-9 G-1: the lifecycle suite runs as aquadive_identity (migration 0009; the identity runtime's
// role). It also ran as aquadive_app until migration 0010 revoked that role's identity privileges
// (security-roles.test.ts keeps app's 0009-boundary behaviour). It connects AS its login
// (test/helpers/pg.ts rolePool: the role's own URL and password, never the superuser with SET ROLE)
// and refuses to run unless the backend's session_user and current_user are that role; it also runs
// the production verifier (R1 + R2), so it passes only with the exact 0009 identity grants. Small
// pools: the role's test connection limit is 64 (test/helpers/pg.ts).
type RuntimeLogin = "identity";
const RUNTIME_LOGINS: [label: string, role: RuntimeLogin][] = [
  [" (aquadive_identity login)", "identity"],
];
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

describePg.each(RUNTIME_LOGINS)(
  "P8-8 identity: lifecycle, replay and concurrency%s",
  (_label, role) => {
    beforeAll(async () => {
      db = await freshDatabase();
      runtime = db.rolePool(role, { max: POOL_MAX[role] });
      admin = db.pool({ max: 2 });
      await assertRealLogin(runtime, role);
    }, 60_000);
    afterAll(async () => {
      await db?.drop();
    });

    it("guest → session → ticket → redeem once; replay, foreign and revoked credentials refused", async () => {
      const svc = service();
      const g = await guest(svc);
      const auth = await svc.authenticateSession(g.token, "a");
      expect(auth).toMatchObject({
        kind: "ok",
        session: { playerId: g.playerId, kind: "guest", tenantId: "default" },
      });
      const t = await svc.issueTicket(cookie(g.token), "a");
      if (t.kind !== "issued") throw new Error(t.kind);
      expect(t.expiresInMs).toBe(30_000);
      const r1 = await svc.redeemTicket(t.ticket, "a");
      expect(r1).toMatchObject({ kind: "ok", session: { playerId: g.playerId } });
      expect(await svc.redeemTicket(t.ticket, "a")).toEqual({ kind: "refused" }); // replay
      expect(await svc.redeemTicket(newSecret(), "a")).toEqual({ kind: "refused" }); // never issued
      expect(await svc.redeemTicket(g.token, "a")).toEqual({ kind: "refused" }); // a session token is not a ticket
      const t2 = await svc.issueTicket(cookie(g.token), "a");
      expect(await svc.authenticateSession((t2 as { ticket: string }).ticket, "a")).toEqual({
        kind: "refused",
      }); // a ticket is not a session token
      // Logout: session and its outstanding ticket die together.
      expect(await svc.logout(cookie(g.token), "a")).toEqual({ kind: "ended", revoked: true });
      expect(await svc.authenticateSession(g.token, "a")).toEqual({ kind: "refused" });
      expect(await svc.redeemTicket((t2 as { ticket: string }).ticket, "a")).toEqual({
        kind: "refused",
      });
      expect(await svc.issueTicket(cookie(g.token), "a")).toEqual({ kind: "refused" });
      expect(await svc.logout(cookie(g.token), "a")).toEqual({ kind: "ended", revoked: false }); // idempotent
    });

    it("two players never see each other's session (no confusion)", async () => {
      const svc = service();
      const [a, b] = [await guest(svc), await guest(svc)];
      expect(a.playerId).not.toBe(b.playerId);
      const ta = (await svc.issueTicket(cookie(a.token), "x")) as { ticket: string };
      const tb = (await svc.issueTicket(cookie(b.token), "x")) as { ticket: string };
      expect(await svc.redeemTicket(tb.ticket, "x")).toMatchObject({
        session: { playerId: b.playerId },
      });
      expect(await svc.redeemTicket(ta.ticket, "x")).toMatchObject({
        session: { playerId: a.playerId },
      });
      await svc.logout(cookie(a.token), "x");
      expect(await svc.authenticateSession(b.token, "x")).toMatchObject({ kind: "ok" }); // b unaffected
    });

    it("20 concurrent redemptions of one ticket: exactly one succeeds (repeated 10×)", async () => {
      const svcs = [service(), service(), service()]; // several service instances = several processes
      const g = await guest(svcs[0]!);
      for (let round = 0; round < 10; round++) {
        const t = (await svcs[0]!.issueTicket(cookie(g.token), "a")) as { ticket: string };
        const results = await Promise.all(
          Array.from({ length: 20 }, (_, i) => svcs[i % 3]!.redeemTicket(t.ticket, `10.0.0.${i}`)),
        );
        expect(results.filter((r) => r.kind === "ok")).toHaveLength(1);
      }
      const used = await admin.query(
        `SELECT count(*) FILTER (WHERE t.used_at IS NOT NULL)::int AS n, count(*)::int AS all
         FROM ws_tickets t JOIN sessions s ON s.id = t.session_id WHERE s.player_id = $1`,
        [g.playerId],
      );
      expect(used.rows[0]).toEqual({ n: 10, all: 10 });
    });

    it("concurrent revoke vs redeem: a revoked session never ends up live or bindable", async () => {
      for (let i = 0; i < 15; i++) {
        const svc = service();
        const g = await guest(svc);
        const s = await svc.authenticateSession(g.token, "a");
        const sid = (s as { session: { sessionId: string } }).session.sessionId;
        const t = (await svc.issueTicket(cookie(g.token), "a")) as { ticket: string };
        const [, redeemed] = await Promise.all([
          svc.revokeSession(sid, "security"),
          svc.redeemTicket(t.ticket, "a"),
        ]);
        const conn = { closeForIdentity: vi.fn() };
        if (redeemed.kind === "ok" && svc.bindings.bind(sid, conn)) {
          await svc.bindings.sweep(); // must close it
          expect(conn.closeForIdentity).toHaveBeenCalledWith(4003, expect.any(String));
        }
        expect((await new PgIdentityStore(runtime).liveSessions([sid], 3600)).has(sid)).toBe(false);
      }
    });

    it("50 concurrent guest creations: 50 distinct players and sessions", async () => {
      const svc = service();
      const gs = await Promise.all(Array.from({ length: 50 }, () => guest(svc)));
      expect(new Set(gs.map((g) => g.playerId)).size).toBe(50);
      expect(new Set(gs.map((g) => g.token)).size).toBe(50);
    });

    it("ticket expiry (TTL 1 s) and idle timeout (1 s) are enforced by the database clock", async () => {
      const svc = service({
        ticketTtlSeconds: 1,
        sessionIdleSeconds: 1,
        sessionAbsoluteSeconds: 60,
      });
      const g = await guest(svc);
      const t = (await svc.issueTicket(cookie(g.token), "a")) as { ticket: string };
      await sleep(1600);
      expect(await svc.redeemTicket(t.ticket, "a")).toEqual({ kind: "refused" }); // ticket expired
      expect(await svc.authenticateSession(g.token, "a")).toEqual({ kind: "refused" }); // idle expired
    });

    it("absolute expiry wins over activity", async () => {
      const svc = service({ sessionIdleSeconds: 2, sessionAbsoluteSeconds: 2 });
      const g = await guest(svc);
      for (let i = 0; i < 3; i++) {
        expect((await svc.authenticateSession(g.token, "a")).kind).toBe("ok");
        await sleep(400);
      }
      await sleep(1400);
      expect(await svc.authenticateSession(g.token, "a")).toEqual({ kind: "refused" });
    });

    it("a disabled player is refused everywhere and its bound sockets are closed by the sweep", async () => {
      const svc = service();
      const g = await guest(svc);
      const t = (await svc.issueTicket(cookie(g.token), "a")) as { ticket: string };
      const s = (await svc.redeemTicket(t.ticket, "a")) as { session: { sessionId: string } };
      const conn = { closeForIdentity: vi.fn() };
      expect(svc.bindings.bind(s.session.sessionId, conn)).toBe(true);
      await admin.query("UPDATE players SET status = 'disabled' WHERE id = $1", [g.playerId]);
      expect(await svc.authenticateSession(g.token, "a")).toEqual({ kind: "refused" });
      expect(await svc.issueTicket(cookie(g.token), "a")).toEqual({ kind: "refused" });
      expect(await svc.bindings.sweep()).toBe(1);
      expect(conn.closeForIdentity).toHaveBeenCalledWith(4003, "session ended");
    });

    it("revocation in another process closes this process's sockets within 1 s (sweep)", async () => {
      const a = service({ bindings: { sweepIntervalMs: 500 } });
      const b = service({ bindings: { sweepIntervalMs: 500 } });
      b.start();
      try {
        const g = await guest(a);
        const t = (await a.issueTicket(cookie(g.token), "a")) as { ticket: string };
        const s = (await b.redeemTicket(t.ticket, "a")) as { session: { sessionId: string } };
        let closedAt = 0;
        b.bindings.bind(s.session.sessionId, {
          closeForIdentity: () => (closedAt = performance.now()),
        });
        const t0 = performance.now();
        await a.logout(cookie(g.token), "a");
        while (closedAt === 0 && performance.now() - t0 < 3000) await sleep(10);
        expect(closedAt).toBeGreaterThan(0);
        expect(closedAt - t0).toBeLessThan(1000);
      } finally {
        b.stop();
      }
    });

    it("restart: sessions survive a new pool and service; in-memory bindings start empty", async () => {
      const g = await guest(service());
      const fresh = db.rolePool(role, { max: 1 });
      const svc2 = new IdentityService(new PgIdentityStore(fresh));
      expect(await svc2.authenticateSession(g.token, "a")).toMatchObject({
        kind: "ok",
        session: { playerId: g.playerId },
      });
      expect(svc2.bindings.connectionCount).toBe(0);
    });

    it("database failure fails closed (no session, an error to the caller)", async () => {
      // A live session and an unused ticket: neither is honoured while the store is down.
      const live = service();
      const g = await guest(live);
      const t = await live.issueTicket(cookie(g.token), "a");
      if (t.kind !== "issued") throw new Error(t.kind);
      const dead = db.rolePool(role, { max: 1 });
      await dead.end();
      const svc = new IdentityService(new PgIdentityStore(dead));
      await expect(svc.authenticateSession(newSecret(), "a")).rejects.toThrow();
      await expect(svc.createGuest(undefined, "a")).rejects.toThrow();
      await expect(svc.issueTicket(cookie(g.token), "a")).rejects.toThrow();
      await expect(svc.redeemTicket(t.ticket, "a")).rejects.toThrow();
      // Logout under the same failure: logout.test.ts ("database failure: logout rejects …").
    });

    // P8-9 G-1 additions: revoke, liveSessions and the sweep.

    const sessionIdOf = async (playerId: string) =>
      (await admin.query("SELECT id FROM sessions WHERE player_id = $1", [playerId])).rows[0]
        .id as string;
    const revocationOf = async (sid: string) =>
      (
        await admin.query(
          "SELECT revoked_at::text AS at, revoked_reason FROM sessions WHERE id = $1",
          [sid],
        )
      ).rows[0] as { at: string | null; revoked_reason: string | null };
    const UNREVOKED = { at: null, revoked_reason: null };

    it("G-1 revoke in a transaction: a rollback or a failing statement commits nothing; a refused reason (23514) changes nothing; the committed revocation is final", async () => {
      const svc = service();
      const g = await guest(svc);
      const sid = await sessionIdOf(g.playerId);
      const outside = new PgIdentityStore(runtime);
      const c = await runtime.connect();
      try {
        await c.query("BEGIN");
        const inTx = new PgIdentityStore(c as unknown as Pool); // revoke / liveSessions only call query()
        expect(await inTx.revoke(sid, "security")).toBe(true);
        expect(await inTx.liveSessions([sid], 3600)).toEqual(new Set()); // revoked in this transaction…
        expect(await outside.liveSessions([sid], 3600)).toEqual(new Set([sid])); // …not yet elsewhere
        await c.query("ROLLBACK");
      } finally {
        c.release();
      }
      expect(await revocationOf(sid)).toEqual(UNREVOKED);
      expect(await svc.authenticateSession(g.token, "a")).toMatchObject({ kind: "ok" });
      // A statement the login may not run aborts the transaction: its COMMIT is a ROLLBACK.
      const d = await runtime.connect();
      try {
        await d.query("BEGIN");
        expect(await new PgIdentityStore(d as unknown as Pool).revoke(sid, "admin")).toBe(true);
        await expect(d.query("DELETE FROM ws_tickets")).rejects.toMatchObject({ code: "42501" });
        expect((await d.query("COMMIT")).command).toBe("ROLLBACK");
      } finally {
        d.release();
      }
      expect(await revocationOf(sid)).toEqual(UNREVOKED);
      // A reason outside the 0005 CHECK fails the statement (23514); nothing is revoked.
      await expect(outside.revoke(sid, "bogus" as "admin")).rejects.toMatchObject({
        code: "23514",
      });
      expect(await revocationOf(sid)).toEqual(UNREVOKED);
      expect(await outside.liveSessions([sid], 3600)).toEqual(new Set([sid]));
      // Committed: exactly once, then final.
      expect(await svc.revokeSession(sid, "admin")).toBe(true);
      const ended = await revocationOf(sid);
      expect([ended.at !== null, ended.revoked_reason]).toEqual([true, "admin"]);
      expect(await svc.revokeSession(sid, "security")).toBe(false);
      expect(await outside.revokeByToken(secretDigest(g.token), "logout")).toEqual({
        sessionId: sid,
        revokedNow: false,
      });
      expect(await revocationOf(sid)).toEqual(ended);
      expect(await outside.liveSessions([sid], 3600)).toEqual(new Set());
      expect(await svc.authenticateSession(g.token, "a")).toEqual({ kind: "refused" });
      expect(await outside.revoke(uuidv7(), "admin")).toBe(false); // unknown session: no row
    });

    it("G-1 liveSessions and the sweep: live kept; revoked, idle-expired, absolutely expired and disabled excluded; the sweep closes exactly those", async () => {
      const svc = service({ sessionIdleSeconds: 2, sessionAbsoluteSeconds: 60 });
      const brief = service({ sessionIdleSeconds: 1, sessionAbsoluteSeconds: 2 }); // 2 = service minimum
      const store = new PgIdentityStore(runtime);
      const [live, idle, revoked, disabled] = [
        await guest(svc),
        await guest(svc),
        await guest(svc),
        await guest(svc),
      ];
      const expired = await guest(brief);
      const sids = {
        live: await sessionIdOf(live.playerId),
        idle: await sessionIdOf(idle.playerId),
        revoked: await sessionIdOf(revoked.playerId),
        disabled: await sessionIdOf(disabled.playerId),
        expired: await sessionIdOf(expired.playerId),
      };
      const all = Object.values(sids);
      expect(await store.liveSessions(all, 2)).toEqual(new Set(all)); // all live at birth
      const conns = Object.fromEntries(
        Object.entries(sids).map(([k, sid]) => {
          const conn = { closeForIdentity: vi.fn() };
          expect(svc.bindings.bind(sid, conn)).toBe(true);
          return [k, conn];
        }),
      );
      // Another process revokes one session (no in-memory fan-out here); the database disables a player.
      expect(await store.revoke(sids.revoked, "admin")).toBe(true);
      await admin.query("UPDATE players SET status = 'disabled' WHERE id = $1", [
        disabled.playerId,
      ]);
      await sleep(1_300);
      expect(await svc.authenticateSession(live.token, "a")).toMatchObject({ kind: "ok" }); // activity
      await sleep(1_300);
      // Database clock: idle 2.6 s > 2 s, live 1.3 s < 2 s, `expired` past its 2 s absolute limit.
      expect(await store.liveSessions(all, 2)).toEqual(new Set([sids.live]));
      expect(await store.liveSessions(all, 3600)).toEqual(new Set([sids.live, sids.idle]));
      expect(await store.liveSessions([], 2)).toEqual(new Set());
      expect(await svc.bindings.sweep()).toBe(4);
      for (const k of ["idle", "revoked", "disabled", "expired"]) {
        expect([k, conns[k]!.closeForIdentity.mock.calls]).toEqual([k, [[4003, "session ended"]]]);
      }
      expect(conns.live!.closeForIdentity).not.toHaveBeenCalled();
      expect(svc.bindings.connectionCount).toBe(1);
      // The sweep only reads: nothing was revoked by it.
      for (const k of ["live", "idle", "disabled", "expired"] as const) {
        expect([k, await revocationOf(sids[k])]).toEqual([k, UNREVOKED]);
      }
    });

    it("G-1 store failure: revoke, revokeByToken and liveSessions reject; a failed sweep closes nothing and is counted", async () => {
      const dead = db.rolePool(role, { max: 1 });
      await dead.end();
      const store = new PgIdentityStore(dead);
      await expect(store.revoke(uuidv7(), "admin")).rejects.toThrow();
      await expect(store.revokeByToken(secretDigest(newSecret()), "logout")).rejects.toThrow();
      await expect(store.liveSessions([uuidv7()], 3600)).rejects.toThrow();
      const svc = new IdentityService(store);
      await expect(svc.revokeSession(uuidv7(), "admin")).rejects.toThrow();
      const conn = { closeForIdentity: vi.fn() };
      expect(svc.bindings.bind(uuidv7(), conn)).toBe(true);
      await expect(svc.bindings.sweep()).rejects.toThrow();
      expect(svc.bindings.sweepFailures).toBe(1);
      expect(conn.closeForIdentity).not.toHaveBeenCalled();
      expect(svc.bindings.connectionCount).toBe(1);
    });
  },
);
