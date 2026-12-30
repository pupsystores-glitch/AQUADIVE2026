// P8-7 hardening (OD-18.9) against a REAL PostgreSQL: database-clock discontinuities, holder clock
// discontinuities, least-privilege roles, readiness / metrics and the planned drain. Skipped (not
// passed) without AQUADIVE_PG_TEST_URL. The first block (P8-9 O-6) runs on scripted pools instead.
//
// DATABASE CLOCK SIMULATION. The test cluster's system clock cannot be stepped without root, so
// each clock test gives its own database a step-able clock: `clockjump.now()` = pg_catalog.now()
// + an offset, placed BEFORE pg_catalog in the database's search_path. Every session and every
// trigger (fence_epoch, rounds_transition) of that database then reads the stepped clock — the
// same effect an NTP / VM clock step of the database host has on `now()`. The two lease fences have a
// fixed search_path (migration 0011), so the superuser repeats the change on them, in that
// database only.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerHealthRoutes } from "../../src/http/health";
import { Readiness } from "../../src/ops/readiness";
import { createPool, sqlState } from "../../src/persistence/db";
import { DrainController } from "../../src/persistence/drain";
import { PgLedgerStore } from "../../src/persistence/ledger-store";
import { LeaseKeeper, type LeaseOptions, type LostReason } from "../../src/persistence/lease";
import { renderMetrics } from "../../src/persistence/metrics";
import { readMigrations } from "../../src/persistence/migrate";
import { PRIVILEGE_STATES, type PrivilegeStats } from "../../src/persistence/privilege-monitor";
import { PersistenceReadiness } from "../../src/persistence/readiness";
import { assertLeastPrivilege, ROLES } from "../../src/persistence/roles";
import { RoundStore } from "../../src/persistence/round-store";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { reconcile } from "../../src/ledger/reconcile";
import {
  describePg,
  freshDatabase,
  MIGRATIONS,
  PG_URL,
  rolePassword,
  sleep,
  type TestDatabase,
} from "../helpers/pg";
import {
  addPlayers,
  TEST_CURRENCY,
  ledgerDatabase,
  takeLease,
  verified,
} from "../helpers/pg-ledger";

const FAST = { ttlMs: 3_000, renewEveryMs: 500, fenceAfterMs: 2_000 } as const;
const hex = () => randomBytes(32).toString("hex");
const sha = (h: string) => createHash("sha256").update(Buffer.from(h, "hex")).digest("hex");

const dbs: TestDatabase[] = [];
const keepers: LeaseKeeper[] = [];
afterAll(async () => {
  for (const k of keepers) k.close();
  await Promise.all(dbs.map((d) => d.drop()));
});

describe("P8-9 O-6 privilege evidence (scripted pools: NOT database evidence)", () => {
  /** Pools of slot a on a lease that was released; every statement of the lease client is logged. */
  function scripted() {
    const log: string[] = [];
    const pool = {
      query: async () => ({ rows: [{ login: ROLES.app }], rowCount: 1 }),
      connect: async () => ({
        on: () => undefined,
        off: () => undefined,
        release: () => void log.push("release"),
        query: async (text: string) => {
          log.push(/^\s*(\w+( INTO \w+| authority_lease)?)/.exec(text)![1]!);
          const row = text.includes("FOR UPDATE")
            ? { holder: null, epoch: "4", renewals: "9", released: true }
            : { epoch: "5", db_ms: "0" };
          return { rows: [row], rowCount: 1 };
        },
      }),
    };
    return { log, pool: pool as unknown as Pool };
  }
  const guarded = (pool: Pool, options: Partial<LeaseOptions>) => {
    const k = new LeaseKeeper(pool, pool, { holder: "guarded", autoRenew: false, ...options });
    keepers.push(k);
    return k;
  };

  it("acquires only on `true`, asked right before the UPDATE, and asks again at the next attempt", async () => {
    const { log, pool } = scripted();
    let allowed: unknown = false;
    const asked: number[] = [];
    const k = guarded(pool, {
      mayAcquire: () => {
        asked.push(log.length);
        return allowed as boolean;
      },
    });
    expect(await k.tryAcquire()).toBe(false);
    expect([k.state, k.epoch]).toEqual(["idle", null]);
    expect(log).toEqual(["BEGIN", "SELECT", "ROLLBACK", "release"]); // nothing was written
    expect(asked).toEqual([2]); // after the row lock, before anything else is sent
    allowed = "yes"; // not `true`
    expect(await k.tryAcquire()).toBe(false);
    allowed = true;
    log.length = 0;
    expect(await k.tryAcquire()).toBe(true);
    expect(log).toEqual([
      "BEGIN",
      "SELECT",
      "UPDATE authority_lease",
      "INSERT INTO audit_log",
      "COMMIT",
      "release",
    ]);
    expect(k.epoch).toBe(5n);
  });

  it("O-6 FIX1: a guard that turns before the COMMIT rolls the acquisition back", async () => {
    const { log, pool } = scripted();
    const answers = [true, false];
    const k = guarded(pool, { mayAcquire: () => answers.shift()! });
    expect(await k.tryAcquire()).toBe(false);
    expect([k.state, k.epoch]).toEqual(["idle", null]);
    expect(log).toEqual([
      "BEGIN",
      "SELECT",
      "UPDATE authority_lease",
      "INSERT INTO audit_log",
      "ROLLBACK",
      "release",
    ]);
  });

  it("a guard that throws refuses; without a guard acquisition is unchanged", async () => {
    const refused = scripted();
    const k = guarded(refused.pool, {
      mayAcquire: () => {
        throw new Error("guard");
      },
    });
    expect(await k.tryAcquire()).toBe(false);
    expect(refused.log).toEqual(["BEGIN", "SELECT", "ROLLBACK", "release"]);
    expect(await guarded(scripted().pool, {}).tryAcquire()).toBe(true);
  });

  it("stopping for drift ends the lease at once, terminally, and tells onLost once", async () => {
    const lost: LostReason[] = [];
    const { log, pool } = scripted();
    const k = guarded(pool, { onLost: (why) => lost.push(why) });
    k.revoke("privilege-drift"); // not held yet: nothing to end
    expect(k.state).toBe("idle");
    await k.tryAcquire();
    log.length = 0;
    k.revoke("privilege-drift");
    k.revoke("privilege-drift");
    expect([k.state, k.canPublish(), lost]).toEqual(["lost", false, ["privilege-drift"]]);
    await k.release({ planned: true });
    await expect(k.fenced(async () => undefined)).rejects.toMatchObject({
      reason: "privilege-drift",
    });
    expect(log).toEqual([]); // no release, no write: the lease expires
  });

  it("readiness: without current evidence neither ready nor standby; the detail says why", async () => {
    let fresh = true;
    const expected = readMigrations(MIGRATIONS);
    const pool = { query: async () => ({ rows: expected }) } as unknown as Pool;
    const lease = { state: "idle", canPublish: () => true };
    const probe = new PersistenceReadiness(pool, lease as unknown as LeaseKeeper, expected, {
      privileges: { fresh: () => fresh },
    });
    await probe.check();
    expect(probe.detail()).toMatchObject({ status: "standby", privileges: true });
    lease.state = "held";
    expect(probe.gate()).toBe("ready");
    fresh = false;
    expect(probe.detail()).toMatchObject({
      status: "not-ready",
      database: "ok",
      migrations: "current",
      privileges: false,
    });
    lease.state = "idle";
    expect(probe.gate()).toBe("not-ready");
    const plain = new PersistenceReadiness(pool, lease as unknown as LeaseKeeper, expected);
    await plain.check();
    expect(plain.detail()).toMatchObject({ status: "standby", privileges: null });
  });

  it("metrics: closed label sets and numbers only", async () => {
    const k = guarded(scripted().pool, {});
    await k.tryAcquire();
    k.revoke("privilege-drift");
    const stats: PrivilegeStats = {
      state: "drift",
      ageMs: null,
      passes: 3,
      unavailable: 2,
      suspected: 1,
      cleared: 0,
      response: "stop",
      reason: "privilege-excess",
    };
    const text = renderMetrics({ lease: k.stats(), privileges: stats });
    expect(text).toContain('aquadive_lease_lost{reason="privilege-drift"} 1');
    for (const s of PRIVILEGE_STATES) {
      expect(text).toContain(`aquadive_privilege_state{state="${s}"} ${s === "drift" ? 1 : 0}`);
    }
    expect(text).toContain("aquadive_privilege_evidence_age_ms NaN");
    expect(text).toContain('aquadive_privilege_checks_total{result="ok"} 3');
    expect(text).toContain('aquadive_privilege_checks_total{result="unavailable"} 2');
    expect(text).toContain('aquadive_privilege_drift{response="stop"} 1');
    expect(text).toContain('aquadive_privilege_drift{response="drain"} 0');
    expect(text).not.toMatch(/guarded|aquadive_app/);
    for (const line of text.split("\n").filter((l) => l && !l.startsWith("#"))) {
      expect(line).toMatch(/^aquadive_[a-z_]+(\{[a-z]+="[a-z0-9.-]+"\})? (-?[0-9.]+|NaN)$/);
    }
    expect(renderMetrics({ lease: k.stats() })).not.toContain("aquadive_privilege_");
  });
});

async function database(clock = false): Promise<TestDatabase> {
  const db = await freshDatabase();
  dbs.push(db);
  if (clock) {
    const c = new Client({ connectionString: db.url });
    await c.connect();
    try {
      await c.query(`
        CREATE SCHEMA clockjump;
        CREATE TABLE clockjump.state (one boolean PRIMARY KEY DEFAULT true CHECK (one), offset_ms bigint NOT NULL);
        INSERT INTO clockjump.state VALUES (true, 0);
        CREATE FUNCTION clockjump.now() RETURNS timestamptz LANGUAGE sql STABLE AS
          $$ SELECT pg_catalog.now() + make_interval(secs => (SELECT offset_ms FROM clockjump.state)::double precision / 1000) $$;
        GRANT USAGE ON SCHEMA clockjump TO ${ROLES.app};
        GRANT SELECT ON clockjump.state TO ${ROLES.app};
        ALTER DATABASE ${db.name} SET search_path = clockjump, pg_catalog, public;
        ALTER FUNCTION public.fence_epoch() SET search_path = clockjump, pg_catalog, pg_temp;
        ALTER FUNCTION public.grant_holder_fence() SET search_path = clockjump, pg_catalog, pg_temp;`);
    } finally {
      await c.end();
    }
  }
  return db;
}

function keeper(db: TestDatabase, holder: string, extra: Partial<LeaseOptions> = {}): LeaseKeeper {
  const k = new LeaseKeeper(db.rolePool("app", { max: 1 }), db.rolePool("app", { max: 2 }), {
    holder,
    autoRenew: extra.now === undefined,
    ...(extra.now !== undefined && extra.wallNow === undefined ? { wallNow: extra.now } : {}),
    ...FAST,
    ...extra,
  });
  keepers.push(k);
  return k;
}

const stepClock = (probe: Pool, offsetMs: number) =>
  probe.query("UPDATE clockjump.state SET offset_ms = $1", [offsetMs]);

const auditWrite = (k: LeaseKeeper, action: string) =>
  k.fenced((tx) =>
    tx.query("INSERT INTO audit_log (actor, write_epoch, action) VALUES ($1, $2, $3)", [
      tx.holder,
      tx.epoch.toString(),
      action,
    ]),
  );

describePg("P8-7 hardening: database clock discontinuities (real PostgreSQL)", () => {
  it("a FORWARD database-clock step: the standby waits a TTL of its own; the old holder is out first", async () => {
    const db = await database(true);
    const probe = db.pool({ max: 2 });
    let lostAt = Infinity;
    const lost: LostReason[] = [];
    // Renewals are driven by the test (deterministic under any load); real clocks.
    const a = keeper(db, "fwd-a", {
      autoRenew: false,
      onLost: (r) => {
        lostAt = performance.now();
        lost.push(r);
      },
    });
    expect(await a.tryAcquire()).toBe(true);
    const b = keeper(db, "fwd-b");
    let bAt = Infinity;
    const bAcquired = b.acquire({ pollMs: 50 }).then((e) => {
      bAt = performance.now();
      return e;
    });
    let lastRenewSent = 0;
    for (let i = 0; i < 3; i++) {
      await sleep(400);
      lastRenewSent = performance.now();
      expect(await a.renewOnce()).toBe(true); // b keeps seeing new versions
    }
    expect(b.state).toBe("idle");

    await stepClock(probe, 10_000); // the database clock jumps 10 s forward
    // Under migration 0001's rule (takeover once the database says expired) this is a split
    // brain: the lease reads expired while the holder's own gate still allows publishing.
    const holderStillPublishing = a.canPublish();
    const legacy = await probe.query(
      "SELECT expires_at <= now() AS expired FROM authority_lease WHERE game = 'aquadive'",
    );
    expect([legacy.rows[0].expired, holderStillPublishing]).toEqual([true, true]);
    // The stepped clock is what the runtime role's sessions see.
    const seen = await db
      .rolePool("app", { max: 1 })
      .query("SELECT now() - pg_catalog.now() > interval '9 s' AS stepped");
    expect(seen.rows[0].stepped).toBe(true);

    // The holder's next renewal is refused (expired in the stepped frame): it self-fences.
    expect(await a.renewOnce()).toBe(false);
    expect(lost).toEqual(["renew-refused"]);
    expect(a.canPublish()).toBe(false);

    const epoch = await bAcquired;
    expect(epoch).toBe(a.epoch! + 1n);
    // The standby took over only a full TTL (its own monotonic clock) after the version it last
    // saw change, i.e. after the holder's last renewal: well after the holder was out.
    expect(bAt - lastRenewSent).toBeGreaterThanOrEqual(FAST.ttlMs);
    expect(lostAt).toBeLessThan(bAt);
    // The new holder works in the stepped frame; the old one is refused by the database.
    await auditWrite(b, "test.after-forward-step");
    await expect(auditWrite(a, "test.stale")).rejects.toMatchObject({ code: "lease-lost" });
    const audit = await probe.query(
      "SELECT detail ->> 'takeover' AS t FROM audit_log WHERE action = 'authority.acquired' ORDER BY id",
    );
    expect(audit.rows.map((r) => r.t)).toEqual(["released", "observed-stale"]);
    await b.release();
  }, 30_000);

  it("a BACKWARD database-clock step does not block a takeover after a crash (liveness)", async () => {
    const db = await database(true);
    const probe = db.pool({ max: 2 });
    const a = keeper(db, "back-a");
    expect(await a.tryAcquire()).toBe(true);
    a.close(); // the holder "crashes": no renewal, no release
    await stepClock(probe, -60_000); // the database clock steps back one minute
    const b = keeper(db, "back-b");
    const t0 = performance.now();
    expect(await b.tryAcquire()).toBe(false);
    // Legacy rule: the database would call the lease live for about another minute.
    const legacy = await probe.query(
      "SELECT expires_at > now() AS live FROM authority_lease WHERE game = 'aquadive'",
    );
    expect(legacy.rows[0].live).toBe(true);
    await b.acquire({ pollMs: 50 });
    const waited = performance.now() - t0;
    expect(waited).toBeGreaterThanOrEqual(FAST.ttlMs);
    expect(waited).toBeLessThan(FAST.ttlMs + 2_000);
    await auditWrite(b, "test.after-backward-step"); // fence F-1 holds in the stepped frame
    await expect(auditWrite(a, "test.stale")).rejects.toMatchObject({ code: "lease-lost" });
    await b.release();
  }, 30_000);

  it("database-clock steps between renewals are counted (diagnostics) without ending a valid lease", async () => {
    const db = await database(true);
    const probe = db.pool({ max: 2 });
    const a = keeper(db, "diag-a");
    expect(await a.tryAcquire()).toBe(true);
    await sleep(700);
    await stepClock(probe, 1_500); // small enough that the lease stays valid in the new frame
    await sleep(1_300);
    const s = a.stats();
    expect(a.state).toBe("held");
    expect(s.dbClock.jumps).toBeGreaterThanOrEqual(1);
    expect(s.dbClock.lastJumpMs).toBeGreaterThan(1_000);
    expect(s.renew.ok).toBeGreaterThanOrEqual(3);
    await a.release();
  }, 20_000);
});

describePg("P8-7 hardening: holder clock discontinuities", () => {
  it("a wall-clock jump forward (host suspend) ends the lease even if the monotonic clock stood still", async () => {
    const db = await database();
    let mono = 0;
    let wall = 1_000_000;
    const lost: LostReason[] = [];
    const a = keeper(db, "susp-a", {
      now: () => mono,
      wallNow: () => wall,
      onLost: (r) => lost.push(r),
    });
    expect(await a.tryAcquire()).toBe(true);
    mono = 10; // the monotonic clock barely moved (suspend not counted) …
    wall += FAST.fenceAfterMs; // … but real time passed
    expect(a.canPublish()).toBe(false);
    expect(lost).toEqual(["clock-discontinuity"]);
    await expect(auditWrite(a, "test.suspended")).rejects.toMatchObject({ code: "lease-lost" });
  });

  it("a wall clock slewed back a little changes nothing: the monotonic deadline still governs", async () => {
    const db = await database();
    let mono = 0;
    let wall = 1_000_000;
    const a = keeper(db, "back-wall", { now: () => mono, wallNow: () => wall });
    expect(await a.tryAcquire()).toBe(true);
    wall -= 900; // below discontinuityMs (1,000)
    mono = FAST.fenceAfterMs - 1;
    wall += FAST.fenceAfterMs - 1;
    expect(a.canPublish()).toBe(true);
    mono = FAST.fenceAfterMs;
    wall += 1;
    expect(a.canPublish()).toBe(false);
    expect(a.lostReason).toBe("deadline-passed");
  });

  // OD-18.10 (Decision 2): a discontinuous clock is a fail-closed condition, also backwards (it
  // was harmless for the deadline, but it means this host's time cannot be trusted).
  it("a wall clock STEPPED back by ≥ discontinuityMs ends the lease (fail closed)", async () => {
    const db = await database();
    let mono = 0;
    let wall = 1_000_000;
    const a = keeper(db, "back-step", { now: () => mono, wallNow: () => wall });
    expect(await a.tryAcquire()).toBe(true);
    expect(a.discontinuityMs).toBe(1_000);
    mono = 100;
    wall -= 3_600_000;
    expect(a.canPublish()).toBe(false);
    expect(a.lostReason).toBe("clock-discontinuity");
    await expect(auditWrite(a, "test.stepped-back")).rejects.toMatchObject({ code: "lease-lost" });
  });

  it("a stall that moves both clocks alike is a deadline, not a discontinuity", async () => {
    const db = await database();
    let mono = 0;
    let wall = 1_000_000;
    const a = keeper(db, "stall", { now: () => mono, wallNow: () => wall });
    expect(await a.tryAcquire()).toBe(true);
    mono += 1_500;
    wall += 1_500;
    expect(a.canPublish()).toBe(true);
    mono += 1_500;
    wall += 1_500;
    expect(a.canPublish()).toBe(false);
    expect(a.lostReason).toBe("deadline-passed");
  });
});

describePg("P8-7 hardening: least-privilege roles (migration 0003)", () => {
  let db: TestDatabase;
  let admin: Pool;
  let app: Pool;
  let reader: Pool;
  beforeAll(async () => {
    db = await database();
    admin = db.pool({ max: 1 });
    app = db.rolePool("app", { max: 1 });
    reader = db.rolePool("reader", { max: 1 });
  }, 60_000);

  const code = async (pool: Pool, sql: string) =>
    sqlState(
      await pool.query(sql).then(
        () => null,
        (e: unknown) => e,
      ),
    );

  it("the runtime role cannot delete, truncate, change the schema or bypass the triggers", async () => {
    for (const sql of [
      "DELETE FROM rounds",
      "DELETE FROM audit_log",
      "TRUNCATE audit_log",
      "TRUNCATE round_reveals",
      "ALTER TABLE rounds DISABLE TRIGGER rounds_fence",
      "ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only",
      "DROP TRIGGER rounds_fence ON rounds",
      "DROP TABLE audit_log",
      "CREATE OR REPLACE FUNCTION fence_epoch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
      "CREATE TABLE rogue (x int)",
      "UPDATE rounds SET round_id = round_id",
      "UPDATE rounds SET authority_epoch = 1",
      "UPDATE authority_lease SET game = 'other'",
      "INSERT INTO authority_lease (game, epoch, expires_at) VALUES ('other', 0, now())",
      "INSERT INTO schema_migrations (version, sha256) VALUES ('9999_x', repeat('0', 64))",
      "DELETE FROM schema_migrations",
      // P8-9d-4 (migration 0008): the lease guard, its audit trigger and index stay out of reach.
      "DELETE FROM authority_lease",
      "TRUNCATE authority_lease",
      "ALTER TABLE authority_lease DISABLE TRIGGER authority_lease_transition",
      "ALTER TABLE authority_lease DISABLE TRIGGER authority_lease_acquisition_audit",
      "DROP TRIGGER authority_lease_acquisition_audit ON authority_lease",
      "CREATE OR REPLACE FUNCTION lease_transition_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$",
      "CREATE OR REPLACE FUNCTION lease_acquisition_audited() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$",
      "DROP INDEX audit_log_acquired_epoch_idx",
    ]) {
      expect([sql, await code(app, sql)]).toEqual([sql, "42501"]);
    }
    const report = await assertLeastPrivilege(app);
    expect(report).toMatchObject({
      role: ROLES.app,
      superuser: false,
      ownsObjects: 0,
      forbidden: [],
    });
  });

  it("the Authority refuses a superuser or the schema owner (fail closed)", async () => {
    await expect(assertLeastPrivilege(admin)).rejects.toMatchObject({ code: "privileged-role" });
    const migrator = db.rolePool("migrator", { max: 1 });
    await expect(assertLeastPrivilege(migrator)).rejects.toMatchObject({ code: "privileged-role" });
  });

  it("the reader sees public history only; PUBLIC cannot even connect", async () => {
    for (const t of ["rounds", "round_reveals", "seed_chains"]) {
      await reader.query(`SELECT count(*) FROM ${t}`);
    }
    for (const sql of [
      "SELECT * FROM audit_log",
      "SELECT * FROM authority_lease",
      "SELECT * FROM schema_migrations",
    ]) {
      expect([sql, await code(reader, sql)]).toEqual([sql, "42501"]);
    }
    for (const sql of [
      "INSERT INTO seed_chains (chain_id, fv, length, authority_epoch, write_epoch) VALUES (repeat('a', 64), 1, 1, 1, 1)",
      "UPDATE rounds SET state = state",
    ]) {
      expect(["42501", "25006"]).toContain(await code(reader, sql));
    }
    const pub = await admin.query(
      "SELECT has_database_privilege('public', current_database(), 'CONNECT') AS c, has_schema_privilege('public', 'public', 'CREATE') AS s",
    );
    expect(pub.rows[0]).toEqual({ c: false, s: false });
  });

  it("the runtime role's table privileges are exactly the documented allowlist (drift guard)", async () => {
    const r = await admin.query(
      `SELECT table_name || ':' || privilege_type AS p FROM information_schema.role_table_grants
        WHERE grantee = $1 ORDER BY 1`,
      [ROLES.app],
    );
    expect(r.rows.map((x) => x.p)).toEqual(
      [
        "audit_log:INSERT",
        "audit_log:SELECT",
        "authority_lease:SELECT",
        // P8-9b Stage A (migration 0006): the ledger, read only at table level; its INSERT and
        // UPDATE are granted per column (checked below).
        "ledger_accounts:SELECT",
        "ledger_currencies:SELECT",
        "ledger_entries:SELECT",
        "ledger_transactions:SELECT",
        // P8-8 (migration 0005) granted SELECT on players, sessions and ws_tickets here; migration
        // 0010 revoked it (security-roles.test.ts checks both sides of that boundary).
        "round_reveals:INSERT",
        "round_reveals:SELECT",
        "rounds:INSERT",
        "rounds:SELECT",
        "schema_migrations:SELECT",
        "seed_chains:INSERT",
        "seed_chains:SELECT",
        // Correction B-1 (migration 0013): the verification records, never written by an Authority.
        "verification_clearances:SELECT",
        "verification_results:SELECT",
        "verification_runs:SELECT",
      ].sort(),
    );
    const cols = await admin.query(
      `SELECT table_name || '.' || column_name AS c FROM information_schema.column_privileges
        WHERE grantee = $1 AND privilege_type = 'UPDATE' ORDER BY 1`,
      [ROLES.app],
    );
    expect(cols.rows.map((x) => x.c)).toEqual(
      [
        "authority_lease.acquired_at",
        "authority_lease.epoch",
        "authority_lease.expires_at",
        "authority_lease.holder",
        "authority_lease.holder_login", // migration 0011
        "authority_lease.renewals",
        // P8-9b Stage A (migration 0006): only a player account's projection moves.
        "ledger_accounts.balance_minor",
        "ledger_accounts.ledger_seq",
        "rounds.betting_closes_tick",
        "rounds.chests",
        "rounds.crash_at",
        "rounds.ended_tick",
        "rounds.interrupted_reason",
        "rounds.jackpot",
        "rounds.opened_tick",
        "rounds.outcome",
        "rounds.reveal_status",
        "rounds.state",
        "rounds.updated_at",
        "rounds.write_epoch",
        "seed_chains.last_seq",
        "seed_chains.retired_at",
        "seed_chains.retired_reason",
        "seed_chains.write_epoch",
        // No session / ticket column: 0005's grants were revoked by migration 0010.
      ].sort(),
    );
    // The identity tables stay in the query: since migration 0010 no identity column may appear. (A
    // table-level INSERT would list every column here.)
    const inserts = await admin.query(
      `SELECT table_name || '.' || column_name AS c FROM information_schema.column_privileges
        WHERE grantee = $1 AND privilege_type = 'INSERT'
          AND table_name IN ('players', 'sessions', 'ws_tickets', 'ledger_accounts',
                             'ledger_transactions', 'ledger_entries', 'ledger_currencies') ORDER BY 1`,
      [ROLES.app],
    );
    expect(inserts.rows.map((x) => x.c)).toEqual(
      [
        // P8-9b Stage A (migration 0006): the columns the ledger store supplies; ids, seq,
        // owner_kind, balances and timestamps take their defaults; currencies are not writable.
        "ledger_accounts.currency",
        "ledger_accounts.player_id",
        "ledger_entries.account_id",
        "ledger_entries.amount_minor",
        "ledger_entries.currency",
        "ledger_entries.leg",
        "ledger_entries.tx_seq",
        "ledger_transactions.amount_minor",
        "ledger_transactions.authority_epoch",
        "ledger_transactions.bet_id",
        "ledger_transactions.currency",
        "ledger_transactions.digest",
        "ledger_transactions.entry_count",
        "ledger_transactions.idempotency_key",
        "ledger_transactions.kind",
        "ledger_transactions.player_id",
        "ledger_transactions.round_number",
        "ledger_transactions.stake_minor",
      ].sort(),
    );
    // Column grants must not have created a table-level INSERT on any identity or ledger table.
    const tableInsert = await admin.query(
      `SELECT bool_or(has_table_privilege($1, c.oid, 'INSERT')) AS any FROM pg_class c
        WHERE c.relname IN ('players', 'sessions', 'ws_tickets', 'ledger_accounts',
                            'ledger_transactions', 'ledger_entries', 'ledger_currencies')
          AND c.relkind = 'r'`,
      [ROLES.app],
    );
    expect(tableInsert.rows[0].any).toBe(false);
    // Migration 0010: no privilege of any kind on the identity tables, direct or through PUBLIC, and
    // no EXECUTE on their guards. (DELETE, TRUNCATE and TRIGGER exist only at table level.)
    const identity = await admin.query(
      `SELECT bool_or(has_table_privilege($1, c.oid,
                       'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     OR has_any_column_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')) AS any,
              count(*)::int AS n
         FROM pg_class c
        WHERE c.oid IN ('players'::regclass, 'sessions'::regclass, 'ws_tickets'::regclass)`,
      [ROLES.app],
    );
    expect(identity.rows).toEqual([{ any: false, n: 3 }]);
    const guards = await admin.query(
      `SELECT p.proname FROM pg_proc p
        WHERE p.proname LIKE 'identity\\_%' AND has_function_privilege($1, p.oid, 'EXECUTE')`,
      [ROLES.app],
    );
    expect(guards.rows).toEqual([]);
  });

  // The ledger's foreign keys to players(id): PostgreSQL runs the check as the owner of the
  // referenced table, so the Authority's role needs no privilege on it (migration 0010's header).
  it("migration 0010: the ledger's player foreign keys work and are still enforced without any app privilege on players", async () => {
    const ledger = await ledgerDatabase();
    dbs.push(ledger);
    const runtime = ledger.rolePool("app", { max: 2 });
    for (const sql of [
      "SELECT id FROM players",
      "SELECT id FROM players FOR KEY SHARE",
      "INSERT INTO players (id, kind) VALUES (gen_random_uuid(), 'guest')",
    ]) {
      expect([sql, await code(runtime, sql)]).toEqual([sql, "42501"]);
    }
    // Migration 0011: a grant needs the current epoch, held by this login.
    const authorityEpoch = await takeLease(ledger.admin, "fk-test");
    // A registered player: both foreign keys (ledger_accounts, ledger_transactions) pass as app.
    const [player] = await addPlayers(ledger.admin, 1);
    const store = new PgLedgerStore(runtime);
    const granted = await new InternalLedgerWallet(store).grant({
      playerId: player!,
      currency: TEST_CURRENCY,
      amountMinor: 500n,
      authorityEpoch,
    });
    expect(granted.status).toBe("ok");
    const counts = async () =>
      (
        await ledger.admin.query(
          `SELECT (SELECT count(*)::int FROM ledger_accounts WHERE player_id IS NOT NULL) AS accounts,
                  (SELECT count(*)::int FROM ledger_transactions) AS transactions,
                  (SELECT count(*)::int FROM ledger_entries) AS entries`,
        )
      ).rows[0];
    expect(await counts()).toEqual({ accounts: 1, transactions: 1, entries: 2 });
    expect(reconcile(await store.snapshot()).findings).toEqual([]);
    // An unregistered player: refused by the foreign key (23503), not by a privilege (42501).
    const unknown = randomUUID();
    for (const [constraint, sql] of [
      [
        "ledger_accounts_player_id_fkey",
        `INSERT INTO ledger_accounts (player_id, currency) VALUES ('${unknown}', '${TEST_CURRENCY}')`,
      ],
      [
        "ledger_transactions_player_id_fkey",
        `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency,
                                          authority_epoch, amount_minor, entry_count)
         VALUES ('grant:${unknown}:initial', repeat('0', 64), 'grant', '${unknown}', '${TEST_CURRENCY}',
                 ${authorityEpoch}, 500, 2)`,
      ],
    ] as const) {
      await expect(runtime.query(sql), constraint).rejects.toMatchObject({
        code: "23503",
        constraint,
      });
    }
    expect(await counts()).toEqual({ accounts: 1, transactions: 1, entries: 2 });
  }, 60_000);
});

describePg("P8-7 hardening: readiness and metrics", () => {
  it("standby → ready → not-ready (migrations changed, database unreachable, stale, released)", async () => {
    const db = await database();
    const admin = db.pool({ max: 1 });
    const pool = db.rolePool("app", { max: 1 });
    const a = keeper(db, "ready-a");
    const expected = readMigrations(MIGRATIONS);
    let now = 0;
    const probe = new PersistenceReadiness(pool, a, expected, {
      intervalMs: 100,
      staleMs: 1_000,
      now: () => now,
    });
    const readiness = new Readiness();
    readiness.setGate(() => probe.gate());
    expect(readiness.status).toBe("not-ready"); // never checked: unknown is not ready
    await probe.check();
    expect([readiness.status, readiness.ready]).toEqual(["standby", false]);

    const app = Fastify();
    registerHealthRoutes(app, readiness);
    const get = async () => {
      const r = await app.inject({ method: "GET", url: "/health/ready" });
      return [r.statusCode, r.json()];
    };
    expect(await get()).toEqual([200, { status: "standby" }]);

    expect(await a.tryAcquire()).toBe(true);
    expect([readiness.status, readiness.ready]).toEqual(["ready", true]);
    expect(await get()).toEqual([200, { status: "ready" }]);

    await admin.query(
      "UPDATE schema_migrations SET sha256 = repeat('0', 64) WHERE version = '0003_p8_7_roles'",
    );
    await probe.check();
    expect(probe.detail()).toMatchObject({ status: "not-ready", migrations: "changed" });
    expect(await get()).toEqual([503, { status: "not-ready" }]);
    await admin.query(
      "UPDATE schema_migrations SET sha256 = $1 WHERE version = '0003_p8_7_roles'",
      [expected.find((m) => m.version === "0003_p8_7_roles")!.sha256],
    );
    await probe.check();
    expect(readiness.status).toBe("ready");

    now += 1_001; // no fresh check: unknown again
    expect(readiness.status).toBe("not-ready");
    await probe.check();
    expect(readiness.status).toBe("ready");

    // Unreachable database (nothing listens on port 9 here).
    const deadUrl = new URL(db.roleUrl("app"));
    deadUrl.port = "9";
    const dead = createPool(deadUrl.toString(), { max: 1 });
    const deadProbe = new PersistenceReadiness(dead, a, expected, { now: () => now });
    await deadProbe.check();
    expect(deadProbe.detail()).toMatchObject({
      status: "not-ready",
      database: "unreachable",
      failures: 1,
    });
    await dead.end();

    // Metrics: numbers and closed label sets only — no password, URL or holder id.
    const text = renderMetrics({ lease: a.stats(), readiness: probe.detail(), drain: "idle" });
    expect(text).toContain('aquadive_lease_state{state="held"} 1');
    expect(text).toContain('aquadive_readiness{status="ready"} 1');
    expect(text).toContain("aquadive_migrations_current 1");
    for (const secret of [
      rolePassword("app"),
      rolePassword("migrator"),
      decodeURIComponent(new URL(PG_URL).password),
      "postgres://",
      a.holder,
      "ready-a",
    ]) {
      expect(text).not.toContain(secret);
    }
    for (const line of text.split("\n").filter((l) => l && !l.startsWith("#"))) {
      expect(line).toMatch(/^aquadive_[a-z_]+(\{[a-z]+="[a-z0-9.-]+"\})? (-?[0-9.]+|NaN)$/);
    }

    await a.release();
    await probe.check();
    expect(readiness.status).toBe("not-ready"); // released: this process is no authority
    readiness.markDraining();
    expect(await get()).toEqual([503, { status: "draining" }]);
    expect(() => readiness.setGate(() => "ready")).toThrow(); // never loosened later
    await app.close();
  }, 30_000);
});

describePg(
  "P8-7 hardening: planned drain (docs/09 §21.5; OD-18.10) with a scripted Authority",
  () => {
    function eventsFor(ids: { r1: string; r2: string }) {
      let seq = 0;
      const e = (
        tick: number,
        type: string,
        round: number | null,
        f: Record<string, unknown> = {},
      ) => ({
        seq: ++seq,
        tick,
        type,
        round,
        ...f,
      });
      return {
        open: [
          e(0, "scheduler.started", null, { firstOpeningTick: 240 }),
          e(240, "round.admitted", 1, { roundId: ids.r1, chainIndex: 1 }),
          e(240, "round.betting", 1, { roundId: ids.r1, closesAtTick: 540 }),
          e(480, "round.admitted", 2, { roundId: ids.r2, chainIndex: 2 }),
          e(540, "round.dive", 1),
        ],
        // The Authority's answer to `drain` at tick 600: halting; round 1 ends; graceful halt at its
        // end tick; round 2 (admitted) never opens.
        halting: [e(600, "scheduler.halting", null, { reason: "owner-drained" })],
        end1: [
          e(805, "round.crashed", 1, { crashAt: 1.4536530041616833, endsAtTick: 925 }),
          e(925, "round.ended", 1, { outcome: "crash", reveal: "deferred" }),
          e(925, "scheduler.halted", null, { reason: "owner-drained", interruptedRound: null }),
        ],
        // Sequence 6: the next event after `open` (used instead of `halting`/`end1`).
        stopped: (tick: number, round: number) => [
          {
            seq: 6,
            tick,
            type: "scheduler.halted",
            round: null,
            reason: "owner-stopped",
            interruptedRound: round,
          },
        ],
      };
    }

    async function setup(name: string) {
      const db = await database();
      const pool = db.rolePool("app", { max: 2 });
      const k = keeper(db, name);
      expect(await k.tryAcquire()).toBe(true);
      await verified(db.pool({ max: 1 })); // round 1 opens (migration 0014)
      const store = new RoundStore(k);
      const chainId = hex();
      await store.registerChain({ chainId, chainLength: 100, fv: 1 });
      const ev = eventsFor({ r1: hex(), r2: hex() });
      await store.ingest(chainId, ev.open);
      return { db, pool, k, store, chainId, ev };
    }

    const reveal = (chainId: string, round: number) => {
      const seed = hex();
      return {
        schema: "aquadive.authority.reveal",
        version: 1,
        chainId,
        chainLength: 100,
        fv: 1,
        round,
        chainIndex: round,
        seed,
        previousLink: sha(seed),
        salt: hex(),
      };
    };

    it("drains without interrupting: the open round ends, its reveal is stored, nothing opens; no stop", async () => {
      const { pool, k, store, chainId, ev } = await setup("drain-ok");
      const timeline: string[] = [];
      let drainHandled = () => {};
      const drained = new Promise<void>((resolve) => (drainHandled = resolve));
      const authority = {
        drain: async () => {
          timeline.push("drain");
          try {
            await store.ingest(chainId, ev.halting);
          } finally {
            drainHandled();
          }
          return "halting";
        },
        stop: async () => void timeline.push("stop"),
      };
      const drain = new DrainController({ pool, lease: k, chainId, authority, pollMs: 25 });
      const run = drain.run();
      expect(drain.run()).toBe(run); // idempotent: one drain, one report
      // Wait for the Authority's drain itself (it follows two database round trips), bounded; a run
      // that ends or fails first ends the wait too.
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the drain was never invoked")), 10_000);
      });
      await Promise.race([drained, run, expired]).finally(() => clearTimeout(timer));
      await sleep(300); // observation only: several polls pass with the round still open
      expect(timeline).toEqual(["drain"]); // round 1 still diving: waiting, never stopping
      await store.ingest(chainId, ev.end1);
      await sleep(300);
      expect(drain.state).toBe("waiting"); // its reveal is still deferred: not durable yet
      await store.recordReveal(chainId, reveal(chainId, 1));
      const report = await run;
      expect(timeline).toEqual(["drain"]);
      expect(report).toMatchObject({
        outcome: "completed",
        openAtStart: 1,
        lastOpened: 1,
        haltReason: "owner-drained",
        haltDurable: true,
        interrupted: [],
        notOpened: [2],
        revealsLost: 0,
        revealsPending: 0,
      });
      expect(await drain.run()).toBe(report);
      const rounds = await pool.query(
        "SELECT chain_round, state, interrupted_reason, reveal_status FROM rounds WHERE chain_id = $1 ORDER BY 1",
        [chainId],
      );
      expect(rounds.rows).toEqual([
        { chain_round: 1, state: "ended", interrupted_reason: null, reveal_status: "revealed" },
        {
          chain_round: 2,
          state: "interrupted",
          interrupted_reason: "not-opened",
          reveal_status: null,
        },
      ]);
      const audit = await pool.query(
        `SELECT action, detail ->> 'outcome' AS o FROM audit_log
        WHERE action LIKE 'authority.drain%' OR action LIKE 'scheduler.halt%' ORDER BY id`,
      );
      expect(audit.rows).toEqual([
        { action: "authority.drain-started", o: null },
        { action: "scheduler.halting", o: null },
        { action: "scheduler.halted", o: null },
        { action: "authority.drain-finished", o: "completed" },
      ]);
      await k.release({ planned: true });
      expect(k.state).toBe("released");
    }, 30_000);

    it("is bounded: a round that does not end in time is stopped (fail closed, timeout)", async () => {
      const { pool, k, store, chainId, ev } = await setup("drain-timeout");
      let stops = 0;
      const authority = {
        drain: async () => "halting",
        stop: async () => {
          stops += 1;
          await store.ingest(chainId, ev.stopped(700, 1));
        },
      };
      const t0 = performance.now();
      const report = await new DrainController({
        pool,
        lease: k,
        chainId,
        authority,
        maxWaitMs: 600,
        haltWaitMs: 2_000,
        pollMs: 25,
      }).run();
      expect(performance.now() - t0).toBeLessThan(3_000);
      expect(stops).toBe(1);
      expect(report).toMatchObject({
        outcome: "timeout",
        haltReason: "owner-stopped",
        haltDurable: true,
        interrupted: [{ chainRound: 1, reason: "owner-stopped" }],
        notOpened: [2],
      });
      await k.release();
    }, 30_000);

    it("a refused drain (Authority lost or rejecting) fails closed: immediate stop (failed)", async () => {
      const { pool, k, store, chainId, ev } = await setup("drain-refused");
      let stops = 0;
      const report = await new DrainController({
        pool,
        lease: k,
        chainId,
        authority: {
          drain: async () => {
            throw new Error("rejected");
          },
          stop: async () => {
            stops += 1;
            await store.ingest(chainId, ev.stopped(650, 1));
          },
        },
        pollMs: 25,
      }).run();
      expect(stops).toBe(1);
      expect(report).toMatchObject({ outcome: "failed", haltDurable: true });
      await k.release();
    }, 30_000);

    it("a lease lost during the drain ends it at once without a stop or release (outcome lost)", async () => {
      const { db, pool, k, chainId } = await setup("drain-lost");
      let stops = 0;
      const drain = new DrainController({
        pool,
        lease: k,
        chainId,
        authority: { drain: async () => "halting", stop: async () => void (stops += 1) },
        pollMs: 25,
      });
      const run = drain.run();
      await sleep(200);
      // Another holder took the lease (a takeover as the database sees it: an audited acquisition,
      // the only epoch change migration 0008 accepts): the next renewal is refused and the keeper
      // self-fences.
      await takeLease(db.pool({ max: 1 }), "intruder");
      expect(await k.renewOnce()).toBe(false);
      expect(k.lostReason).toBe("renew-refused");
      const report = await run;
      expect(report.outcome).toBe("lost");
      expect(stops).toBe(0);
    }, 30_000);
  },
);

describe("P8-7 hardening: units", () => {
  it("readiness without a gate keeps the P8-2 behaviour", () => {
    const r = new Readiness();
    expect([r.status, r.ready]).toEqual(["ready", true]);
    r.markDraining();
    expect([r.status, r.ready]).toEqual(["draining", false]);
  });

  it("a throwing gate is not-ready (fail closed)", () => {
    const r = new Readiness();
    r.setGate(() => {
      throw new Error("x");
    });
    expect(r.status).toBe("not-ready");
  });
});
