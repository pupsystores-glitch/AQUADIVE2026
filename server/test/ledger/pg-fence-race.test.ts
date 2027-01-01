// P8-9d-1 (TEST ONLY): adversarial authority fence-race qualification of the P8-7 lease
// (LeaseKeeper) against the P8-9b ledger (PgLedgerStore) on a REAL PostgreSQL. PLAY MONEY ONLY.
//
// Needs AQUADIVE_PG_TEST_URL AND AQUADIVE_PG_EXPECT_SYSTEM_ID, the system identifier of the approved
// private qualification cluster (initdb gives every cluster its own). With neither it is skipped; with
// only one, or an identifier that is not the server's, it FAILS. Before any fixture write, every scenario
// verifies on its own connections: the endpoint (127.0.0.1:55432), the cluster system identifier,
// the sentinel database, the exact database inventory, the absence of unrelated sessions, and that
// its database is newly created by this test (aqd_t_<hex>, owner aquadive_migrator, empty ledger,
// pristine lease row). Each scenario gets its own disposable database, dropped and verified gone.
//
// Ordering is never inferred from ledger_transactions.seq or from timestamps. Lock waits are
// observed in pg_stat_activity / pg_blocking_pids; lock compatibility with NOWAIT probes; commit
// order with barriers the test controls plus reads from an independent session (what is visible
// BEFORE a COMMIT is sent, and after). Sleeps only diversify T5's interleavings; they prove nothing.
//
// Scenario order: T1, T2, T3, T5, then T4 LAST. T4 is a security test of a direct epoch UPDATE
// that skips the acquisition protocol (SELECT … FOR UPDATE); if it demonstrates a bypass, nothing
// else qualifies after it. Observations are printed as `P89D1-OBS {json}` lines (epochs, SQLSTATEs,
// statuses, pids, counts: no URL, password or holder secret).
//
// P8-9d-3: under P8-9d-1 (migrations 0001–0006) T4 REPRODUCED the bypass: the direct UPDATE did not
// wait for the fenced unit, committed E+1, and the old epoch-E unit then committed (evidence of
// that run is kept unchanged under its own label, d1). Migration 0007 makes the epoch a key column
// (UNIQUE (game, epoch)), so T4 is now a regression test of the secured contract: the direct
// UPDATE must wait on the unit and fail with lock_timeout (55P03); a reproduced bypass FAILS.
// P8-9d-4 (OD-H2): migration 0008 also refuses that direct UPDATE once no fence is open (AQ040)
// and an acquisition without its audit row (AQ041); T4 step 4 now moves the epoch only by the
// audited ACQUIRE_SQL. Steps 1–3 (the row-lock wait and its pg_blocking_pids evidence) are unchanged.
// O-9 Option C: the units serialize on their player account row (account → lease); T2 / T3 verify that
// a unit waiting for the lease holds that row and no advisory lock.
import { randomUUID } from "node:crypto";
import { Client, type ClientBase, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { betKey, digestOf, grantKey, keyOf } from "../../src/ledger/keys";
import { stakeEntries } from "../../src/ledger/posting";
import { reconcile } from "../../src/ledger/reconcile";
import type { PostingPlan } from "../../src/ledger/types";
import { sqlState } from "../../src/persistence/db";
import { LeaseKeeper } from "../../src/persistence/lease";
import { PgLedgerStore } from "../../src/persistence/ledger-store";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { addPlayers, addRound, TEST_CURRENCY } from "../helpers/pg-ledger";
import { freshDatabase, PG_URL, sleep, type TestDatabase } from "../helpers/pg";

const PINNED_HOST = "127.0.0.1";
const PINNED_PORT = "55432";
const SENTINEL = "aqd_pgq_sentinel";
const BASE_DATABASES = ["postgres", "template0", "template1"];
const DISPOSABLE = /^aqd_t_[0-9a-f]{12}$/;
const EXPECT_SYSTEM_ID = process.env.AQUADIVE_PG_EXPECT_SYSTEM_ID ?? "";
const describeRace = PG_URL !== "" || EXPECT_SYSTEM_ID !== "" ? describe : describe.skip;

const APP_UNIT = "p89d1-unit";
const APP_UNIT_Q = "p89d1-unit-q";
const APP_TAKEOVER = "p89d1-takeover";
const APP_HOLD = "p89d1-hold";
const APP_DIRECT = "p89d1-direct";
const APP_EPQ = "p89d1-epq";
const TTL_MS = 60_000;

// ---------------------------------------------------------------------------------------------
// Evidence and small utilities

function obs(scenario: string, event: string, data: Record<string, unknown> = {}): void {
  const json = JSON.stringify({ scenario, event, ...data }, (_k, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );
  console.log(`P89D1-OBS ${json}`);
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Outcome<T>> =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
const codeOf = (o: Outcome<unknown>): string =>
  o.ok ? "ok" : (sqlState(o.error) ?? `no-sqlstate:${String((o.error as Error)?.message)}`);

/** Polls `probe` until it yields a value; throws after `timeoutMs` (a failed observation). */
async function waitUntil<T>(
  what: string,
  probe: () => Promise<T | null>,
  timeoutMs = 15_000,
): Promise<T> {
  const end = performance.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v !== null) return v;
    if (performance.now() > end) throw new Error(`observation timed out: ${what}`);
    await sleep(10);
  }
}

/** Seeded PRNG (mulberry32): T5's schedule is reproducible from its seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// ---------------------------------------------------------------------------------------------
// Cluster identity and disposable databases (fail closed)

/** Before any connection: both settings are there, and the URL names the private endpoint. */
function assertConfigured(): void {
  if (PG_URL === "") throw new Error("GUARD: AQUADIVE_PG_TEST_URL is missing");
  if (!/^[0-9]{1,20}$/.test(EXPECT_SYSTEM_ID)) {
    throw new Error("GUARD: AQUADIVE_PG_EXPECT_SYSTEM_ID is missing or not a system identifier");
  }
  const u = new URL(PG_URL);
  if (u.hostname !== PINNED_HOST || u.port !== PINNED_PORT) {
    throw new Error("GUARD: the test URL is not the private cluster endpoint");
  }
}

async function withAdmin<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  assertConfigured();
  const c = new Client({ connectionString: PG_URL, application_name: "p89d1-guard" });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** The connection `c` is a superuser session on database `db` of the approved private cluster. */
async function assertCluster(c: ClientBase, db: string): Promise<{ sysid: string }> {
  assertConfigured();
  const r = await c.query(
    `SELECT current_database() AS db, host(inet_server_addr()) AS addr,
            inet_server_port()::text AS port,
            (SELECT system_identifier::text FROM pg_control_system()) AS sysid,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su`,
  );
  const row = r.rows[0] as { db: string; addr: string; port: string; sysid: string; su: boolean };
  if (row.sysid !== EXPECT_SYSTEM_ID) {
    throw new Error("GUARD: cluster is not the one AQUADIVE_PG_EXPECT_SYSTEM_ID names");
  }
  if (row.db !== db || row.addr !== PINNED_HOST || row.port !== PINNED_PORT || row.su !== true) {
    throw new Error("GUARD: cluster identity check failed");
  }
  return { sysid: row.sysid };
}

async function databases(c: ClientBase): Promise<string[]> {
  const r = await c.query("SELECT datname FROM pg_database ORDER BY datname");
  return r.rows.map((x) => (x as { datname: string }).datname);
}

/** Exact inventory (base + sentinel [+ the disposable one]) and no unrelated client session. */
async function assertInventory(c: ClientBase, disposable: string | null): Promise<void> {
  const want = [...BASE_DATABASES, SENTINEL, ...(disposable === null ? [] : [disposable])].sort();
  const got = await databases(c);
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`GUARD: unexpected database inventory (${got.length} databases)`);
  }
  // A client that just disconnected may linger briefly in pg_stat_activity: bounded wait.
  for (let i = 0; ; i++) {
    const r = await c.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
          AND datname IS DISTINCT FROM $1`,
      [disposable],
    );
    if ((r.rows[0] as { n: number }).n === 0) return;
    if (i >= 200) throw new Error("GUARD: unrelated client sessions present");
    await sleep(25);
  }
}

interface RaceDb {
  readonly db: TestDatabase;
  /** Superuser pool ON the verified disposable database (fixtures and observation only). */
  readonly admin: Pool;
}

async function raceDatabase(scenario: string): Promise<RaceDb> {
  const before = await withAdmin(async (c) => {
    await assertCluster(c, "postgres");
    await assertInventory(c, null);
    return databases(c);
  });
  const db = await freshDatabase();
  // Identity first: on any identity failure nothing is written to (or dropped from) the cluster.
  if (!DISPOSABLE.test(db.name) || before.includes(db.name)) {
    throw new Error("GUARD: the database is not a newly created disposable test database");
  }
  const owner = await withAdmin(async (c) => {
    await assertCluster(c, "postgres");
    await assertInventory(c, db.name);
    const r = await c.query(
      "SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1",
      [db.name],
    );
    return (r.rows[0] as { owner: string } | undefined)?.owner ?? "";
  });
  if (owner !== "aquadive_migrator") throw new Error("GUARD: unexpected disposable database owner");
  const inDb = new Client({ connectionString: db.url, application_name: "p89d1-guard" });
  await inDb.connect();
  try {
    const { sysid } = await assertCluster(inDb, db.name);
    const r = await inDb.query(
      `SELECT (SELECT count(*) FROM ledger_transactions)::int AS tx,
              (SELECT count(*) FROM ledger_accounts)::int AS accounts,
              (SELECT count(*) FROM ledger_currencies)::int AS currencies,
              (SELECT count(*) FROM audit_log)::int AS audit,
              (SELECT count(*) FROM rounds)::int AS rounds,
              (SELECT count(*) FROM players)::int AS players,
              (SELECT epoch::text FROM authority_lease WHERE game = 'aquadive') AS epoch,
              (SELECT holder FROM authority_lease WHERE game = 'aquadive') AS holder,
              (SELECT count(*) FROM authority_lease)::int AS leases`,
    );
    const f = r.rows[0] as Record<string, unknown>;
    const fresh =
      f.tx === 0 &&
      // Migration 0012: the currency AQC and its three system accounts.
      f.accounts === 3 &&
      f.currencies === 1 &&
      f.audit === 0 &&
      f.rounds === 0 &&
      f.players === 0 &&
      f.epoch === "0" &&
      f.holder === null &&
      f.leases === 1;
    if (!fresh)
      throw new Error("GUARD: the disposable database is not in its freshly migrated state");
    // Verified: the fixture currency (owner decision D-1, option B: test fixture only).
    await inDb.query(
      "INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ($1, 2, true)",
      [TEST_CURRENCY],
    );
    obs(scenario, "database-verified", {
      database: db.name,
      owner,
      systemIdentifier: sysid,
      endpoint: `${PINNED_HOST}:${PINNED_PORT}`,
      freshlyMigrated: true,
    });
  } catch (error) {
    await inDb.end();
    if (String((error as Error).message).startsWith("GUARD: cluster")) throw error;
    await dropVerified(db, scenario);
    throw error;
  }
  await inDb.end();
  return { db, admin: db.pool({ max: 4, applicationName: "p89d1-probe" }) };
}

async function dropVerified(db: TestDatabase, scenario: string): Promise<void> {
  await db.drop();
  const remaining = await withAdmin(async (c) => {
    await assertCluster(c, "postgres");
    return (await databases(c)).filter((d) => d === db.name || DISPOSABLE.test(d));
  });
  obs(scenario, "database-dropped", { database: db.name, remainingDisposable: remaining.length });
  if (remaining.length !== 0) throw new Error("CLEANUP: a disposable database remains");
}

// ---------------------------------------------------------------------------------------------
// Observation helpers (superuser probe pool on the disposable database)

interface Backend {
  readonly pid: number;
  readonly state: string | null;
  readonly waitEventType: string | null;
  readonly waitEvent: string | null;
  readonly blockers: number[];
  readonly xid: string | null;
}

async function backends(probe: Pool, database: string, app: string): Promise<Backend[]> {
  const r = await probe.query(
    `SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers,
            backend_xid::text AS xid
       FROM pg_stat_activity
      WHERE datname = $1 AND application_name = $2 AND backend_type = 'client backend'`,
    [database, app],
  );
  return r.rows.map((x) => {
    const row = x as Record<string, unknown>;
    return {
      pid: row.pid as number,
      state: row.state as string | null,
      waitEventType: row.wait_event_type as string | null,
      waitEvent: row.wait_event as string | null,
      blockers: (row.blockers as number[] | null) ?? [],
      xid: row.xid as string | null,
    };
  });
}

/** The backend of `app` that waits for a heavyweight lock held by `blocker`. */
function waitingOn(probe: Pool, database: string, app: string, blocker: number) {
  return waitUntil(`${app} waiting on pid ${blocker}`, async () => {
    const b = (await backends(probe, database, app)).find(
      (x) => x.waitEventType === "Lock" && x.blockers.includes(blocker),
    );
    return b ?? null;
  });
}

/** The (single) backend of `app` that is idle inside an open transaction that wrote. */
function idleInTx(probe: Pool, database: string, app: string) {
  return waitUntil(`${app} idle in transaction`, async () => {
    const b = (await backends(probe, database, app)).find(
      (x) => x.state === "idle in transaction" && x.xid !== null,
    );
    return b ?? null;
  });
}

interface LeaseRow {
  readonly holder: string | null;
  readonly epoch: bigint;
  readonly renewals: bigint;
  readonly acquiredAt: string | null;
}

async function leaseRow(probe: Pool): Promise<LeaseRow> {
  const r = await probe.query(
    `SELECT holder, epoch::text AS epoch, renewals::text AS renewals, acquired_at::text AS acq
       FROM authority_lease WHERE game = 'aquadive'`,
  );
  const row = r.rows[0] as { holder: string | null; epoch: string; renewals: string; acq: string };
  return {
    holder: row.holder,
    epoch: BigInt(row.epoch),
    renewals: BigInt(row.renewals),
    acquiredAt: row.acq,
  };
}

/** Committed transactions of an idempotency key: their authority epochs (independent session). */
async function epochsOfKey(probe: Pool, key: string): Promise<string[]> {
  const r = await probe.query(
    "SELECT coalesce(authority_epoch::text, '-') AS e FROM ledger_transactions WHERE idempotency_key = $1",
    [key],
  );
  return r.rows.map((x) => (x as { e: string }).e);
}

async function keysAtEpoch(probe: Pool, epoch: bigint): Promise<string[]> {
  const r = await probe.query(
    "SELECT idempotency_key AS k FROM ledger_transactions WHERE authority_epoch = $1::bigint ORDER BY 1",
    [epoch.toString()],
  );
  return r.rows.map((x) => (x as { k: string }).k);
}

async function scalar(probe: Pool, sql: string, values: unknown[] = []): Promise<string> {
  const r = await probe.query(sql, values);
  return String(Object.values(r.rows[0] as Record<string, unknown>)[0]);
}

async function playerAccount(probe: Pool, playerId: string): Promise<string | null> {
  const r = await probe.query(
    `SELECT balance_minor::text || '/' || ledger_seq::text AS s FROM ledger_accounts
      WHERE owner_kind = 'player' AND player_id = $1::uuid`,
    [playerId],
  );
  return r.rows.length === 0 ? null : (r.rows[0] as { s: string }).s;
}

/** Financial-state invariants, as one statement (run inside the new authority's fenced read). */
const CONSISTENCY_SQL = `SELECT
  (SELECT count(*) FROM (SELECT tx_seq FROM ledger_entries GROUP BY tx_seq
                          HAVING sum(amount_minor) <> 0) x)::text AS unbalanced,
  (SELECT count(*) FROM ledger_transactions t
    WHERE t.entry_count <> (SELECT count(*) FROM ledger_entries e WHERE e.tx_seq = t.seq))::text
    AS partial,
  (SELECT count(*) FROM ledger_accounts a WHERE a.owner_kind = 'player'
      AND a.balance_minor <> coalesce((SELECT sum(e.amount_minor) FROM ledger_entries e
                                        WHERE e.account_id = a.id), 0))::text AS drift,
  (SELECT count(*) FROM ledger_accounts WHERE owner_kind = 'player' AND balance_minor < 0)::text
    AS negative`;
const CONSISTENT = { unbalanced: "0", partial: "0", drift: "0", negative: "0" };

const LOCK_MODES = ["KEY SHARE", "SHARE", "NO KEY UPDATE", "UPDATE"] as const;

/** NOWAIT probes of every row-lock mode on the lease row (each in its own rolled-back tx). */
async function lockMatrix(probe: Pool): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const mode of LOCK_MODES) {
    const c = await probe.connect();
    try {
      await c.query("BEGIN");
      try {
        await c.query(`SELECT 1 FROM authority_lease WHERE game = 'aquadive' FOR ${mode} NOWAIT`);
        out[mode] = "ok";
      } catch (error) {
        out[mode] = sqlState(error) ?? "no-sqlstate";
      } finally {
        await c.query("ROLLBACK");
      }
    } finally {
      c.release();
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Real implementation fixtures

interface Clock {
  t: number;
}

/**
 * A real LeaseKeeper on the runtime role. Its monotonic and wall clocks are the same test clock
 * (no local deadline passes unless the test moves it), so only the DATABASE decides fencing.
 */
function keeper(leasePool: Pool, dataPool: Pool, holder: string, clock: Clock): LeaseKeeper {
  return new LeaseKeeper(leasePool, dataPool, {
    holder,
    ttlMs: TTL_MS,
    renewEveryMs: 1_000,
    fenceAfterMs: 2_000,
    autoRenew: false,
    now: () => clock.t,
    wallNow: () => clock.t,
  });
}

/**
 * The authorized acquisition protocol (lease.ts tryAcquire): SELECT … FOR UPDATE, and a takeover
 * of an unreleased lease only after the standby saw the same (epoch, renewals) for a full TTL on
 * its own monotonic clock (here: the test clock). Returns the number of tryAcquire calls.
 */
async function takeOver(k: LeaseKeeper, clock: Clock): Promise<number> {
  for (let attempt = 1; attempt <= 8; attempt++) {
    clock.t += k.ttlMs;
    if (await k.tryAcquire()) return attempt;
  }
  throw new Error("takeover did not complete");
}

function stakePlan(
  playerId: string,
  betId: string,
  s: bigint,
  roundNumber: bigint,
  epoch: bigint,
): PostingPlan {
  const command = {
    kind: "stake" as const,
    betId,
    playerId,
    currency: TEST_CURRENCY,
    stakeMinor: s,
    roundNumber,
  };
  return {
    kind: "stake",
    key: keyOf(command),
    digest: digestOf(command),
    playerId,
    currency: TEST_CURRENCY,
    betId,
    roundNumber,
    authorityEpoch: epoch,
    amountMinor: s,
    stakeMinor: s,
    entries: stakeEntries(playerId, TEST_CURRENCY, s),
  };
}

interface HeldUnit {
  readonly outcome: Promise<Outcome<void>>;
  release(): void;
}

/** A real PgLedgerStore unit that appends `plan` (fence passed) and then stays open. */
async function holdUnit(store: PgLedgerStore, plan: PostingPlan, what: string): Promise<HeldUnit> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let signal!: () => void;
  const fenced = new Promise<void>((r) => (signal = r));
  const outcome = settle(
    store.transact(async (s) => {
      await s.lockPlayerAccount(plan.playerId, plan.currency);
      const r = await s.append(plan);
      if (r.status !== "appended") throw new Error(`${what}: ${r.status}`);
      signal();
      await gate;
    }),
  );
  const first = await Promise.race([
    fenced.then(() => "fenced" as const),
    outcome.then(() => "ended" as const),
  ]);
  if (first !== "fenced") {
    release();
    throw new Error(`${what} ended before passing its fence: ${codeOf(await outcome)}`);
  }
  return { outcome, release };
}

async function funded(
  wallet: InternalLedgerWallet,
  admin: Pool,
  n: number,
  amount: bigint,
  epoch: bigint,
) {
  const ids = await addPlayers(admin, n);
  for (const playerId of ids) {
    const r = await wallet.grant({
      playerId,
      currency: TEST_CURRENCY,
      amountMinor: amount,
      authorityEpoch: epoch,
    });
    if (r.status !== "ok") throw new Error(`fixture grant: ${r.status}`);
  }
  return ids;
}

const ACQUIRE_SQL = {
  lock: `SELECT holder, epoch::text AS epoch, renewals::text AS renewals
           FROM authority_lease WHERE game = 'aquadive' FOR UPDATE`,
  update: `UPDATE authority_lease
              SET holder = $1, holder_login = session_user, epoch = epoch + 1,
                  renewals = renewals + 1, expires_at = now() + interval '1 hour', acquired_at = now()
            WHERE game = 'aquadive' RETURNING epoch::text AS epoch`,
  audit: `INSERT INTO audit_log (actor, write_epoch, action, subject, detail)
          VALUES ($1, $2::bigint, 'authority.acquired', 'aquadive', '{"takeover":"p8-9d-1"}')`,
};
const FENCE_SQL = `SELECT 1 FROM authority_lease
                    WHERE game = 'aquadive' AND epoch = $1::bigint AND expires_at > now() FOR KEY SHARE`;

// ---------------------------------------------------------------------------------------------

describeRace("P8-9d-1 authority fence race (real PostgreSQL, private cluster only)", () => {
  beforeAll(async () => {
    const id = await withAdmin(async (c) => {
      const r = await assertCluster(c, "postgres");
      await assertInventory(c, null);
      return r;
    });
    obs("suite", "cluster-verified", {
      systemIdentifier: id.sysid,
      endpoint: `${PINNED_HOST}:${PINNED_PORT}`,
      sentinel: true,
      disposableDatabases: 0,
    });
  }, 60_000);

  afterAll(async () => {
    const left = await withAdmin(async (c) => {
      await assertCluster(c, "postgres");
      return (await databases(c)).filter((d) => DISPOSABLE.test(d)).length;
    });
    obs("suite", "cleanup-verified", { disposableDatabasesRemaining: left });
    expect(left).toBe(0);
  }, 60_000);

  it("T1 fence → same-epoch renewal → takeover: the epoch cannot advance while the unit is open", async () => {
    const S = "T1";
    const { db, admin } = await raceDatabase(S);
    const keepers: LeaseKeeper[] = [];
    let held: HeldUnit | null = null;
    try {
      const data = db.rolePool("app", { max: 2, applicationName: "p89d1-data" });
      const leaseA = db.rolePool("app", { max: 1, applicationName: "p89d1-lease-a" });
      const leaseB = db.rolePool("app", {
        max: 1,
        applicationName: APP_TAKEOVER,
        lockTimeoutMs: 2_000,
      });
      const wallet = new InternalLedgerWallet(
        new PgLedgerStore(db.rolePool("app", { max: 4, applicationName: "p89d1-wallet" })),
      );
      const unitStore = new PgLedgerStore(
        db.rolePool("app", {
          max: 1,
          applicationName: APP_UNIT,
          lockTimeoutMs: 10_000,
          idleInTransactionMs: 60_000,
        }),
      );
      const clockA: Clock = { t: 0 };
      const clockB: Clock = { t: 0 };
      const a = keeper(leaseA, data, "p89d1-T1-A", clockA);
      const b = keeper(leaseB, data, "p89d1-T1-B", clockB);
      keepers.push(a, b);
      expect(await a.tryAcquire()).toBe(true);
      const E = a.epoch!;
      const round = await addRound(admin, E);
      const [p] = await funded(wallet, admin, 1, 1_000n, E);
      const bet = randomUUID();
      const key = betKey("stake", bet);

      // 1. A valid epoch-E unit passes its fence and stays open.
      held = await holdUnit(unitStore, stakePlan(p!, bet, 10n, round, E), "T1 unit");
      const unit = await idleInTx(admin, db.name, APP_UNIT);
      expect(await epochsOfKey(admin, key)).toEqual([]);
      const matrixBefore = await lockMatrix(admin);
      obs(S, "unit-fenced-open", { epoch: E, unitPid: unit.pid, lockMatrix: matrixBefore });
      expect(matrixBefore["KEY SHARE"]).toBe("ok");
      expect(matrixBefore.UPDATE).toBe("55P03");

      // 2. A legitimate same-epoch renewal commits while the unit is open (non-key UPDATE).
      const lease0 = await leaseRow(admin);
      const t0 = performance.now();
      expect(await a.renewOnce()).toBe(true);
      const renewMs = Math.round(performance.now() - t0);
      expect(a.stats().renew).toMatchObject({ ok: 1, refused: 0, failed: 0 });
      const lease1 = await leaseRow(admin);
      expect(lease1).toMatchObject({ holder: "p89d1-T1-A", epoch: E });
      expect(lease1.renewals).toBe(lease0.renewals + 1n);
      const unitAfterRenew = await idleInTx(admin, db.name, APP_UNIT);
      expect(unitAfterRenew.pid).toBe(unit.pid);
      const matrixAfter = await lockMatrix(admin);
      obs(S, "renewal-committed-unit-open", {
        renewMs,
        renewalsBefore: lease0.renewals,
        renewalsAfter: lease1.renewals,
        unitStillOpen: true,
        lockMatrixAfterRenewal: matrixAfter,
      });
      // The unit's KEY SHARE survives the new row version made by the renewal.
      expect(matrixAfter.UPDATE).toBe("55P03");

      // 3. A real takeover (tryAcquire: SELECT … FOR UPDATE) waits on the unit, then times out.
      const takeover = settle(b.tryAcquire());
      const waiter = await waitingOn(admin, db.name, APP_TAKEOVER, unit.pid);
      const t = await takeover;
      const takeoverCode = codeOf(t);
      const lease2 = await leaseRow(admin);
      obs(S, "takeover-blocked", {
        takeoverPid: waiter.pid,
        waitEventType: waiter.waitEventType,
        waitEvent: waiter.waitEvent,
        blockers: waiter.blockers,
        sqlstate: takeoverCode,
        epochAfter: lease2.epoch,
        holderAfter: lease2.holder,
      });
      expect(takeoverCode).toBe("55P03");
      expect(b.state).toBe("idle");
      expect(lease2).toEqual(lease1);
      expect((await idleInTx(admin, db.name, APP_UNIT)).pid).toBe(unit.pid);

      // 4. The unit completes; its epoch-E append is committed and visible.
      held.release();
      const u = await held.outcome;
      expect(u.ok).toBe(true);
      expect(await epochsOfKey(admin, key)).toEqual([E.toString()]);

      // 5. Retry through the authorized acquisition protocol.
      const tries = await takeOver(b, clockB);
      expect(b.epoch).toBe(E + 1n);
      const lease3 = await leaseRow(admin);
      expect(lease3).toMatchObject({ holder: "p89d1-T1-B", epoch: E + 1n });

      // 6. The old authority is refused everywhere; the new authority's first read is consistent.
      expect(await a.renewOnce()).toBe(false);
      expect(a.lostReason).toBe("renew-refused");
      const staleBet = randomUUID();
      expect(
        await wallet.reserveStake({
          betId: staleBet,
          playerId: p!,
          currency: TEST_CURRENCY,
          stakeMinor: 1n,
          roundNumber: round,
          authorityEpoch: E,
        }),
      ).toEqual({ status: "stale-epoch" });
      expect(await epochsOfKey(admin, betKey("stake", staleBet))).toEqual([]);
      const first = await b.fenced(async (tx) => ({
        oldEpochKeys: (
          await tx.query(
            "SELECT idempotency_key AS k FROM ledger_transactions WHERE authority_epoch = $1::bigint ORDER BY kind",
            [E.toString()],
          )
        ).rows.map((x) => x.k as string),
        consistency: (await tx.query(CONSISTENCY_SQL)).rows[0],
      }));
      expect(first.oldEpochKeys).toEqual([grantKey(p!), key]); // the funding grant, then the stake
      expect(first.consistency).toEqual(CONSISTENT);
      const report = reconcile(await new PgLedgerStore(data).snapshot());
      expect(report.findings).toEqual([]);
      const audit = await admin.query(
        "SELECT write_epoch::text AS e, actor FROM audit_log WHERE action = 'authority.acquired' ORDER BY write_epoch",
      );
      expect(audit.rows).toEqual([
        { e: E.toString(), actor: "p89d1-T1-A" },
        { e: (E + 1n).toString(), actor: "p89d1-T1-B" },
      ]);
      obs(S, "final", {
        unitCommittedEpoch: E,
        takeoverTries: tries,
        finalEpoch: lease3.epoch,
        finalHolder: lease3.holder,
        oldRenewal: "refused",
        staleAppend: "stale-epoch",
        firstReadOldEpochKeys: first.oldEpochKeys.length,
        firstReadConsistency: first.consistency,
        reconcileFindings: report.findings.length,
      });
    } finally {
      held?.release();
      for (const k of keepers) k.close();
      await dropVerified(db, S);
    }
  }, 120_000);

  /** T2 / T3: a takeover holds FOR UPDATE and has advanced the epoch before the units' fences. */
  async function takeoverFirst(S: string, finish: "COMMIT" | "ROLLBACK"): Promise<void> {
    const { db, admin } = await raceDatabase(S);
    const keepers: LeaseKeeper[] = [];
    try {
      const data = db.rolePool("app", { max: 2, applicationName: "p89d1-data" });
      const lease = db.rolePool("app", { max: 1, applicationName: "p89d1-lease-a" });
      const setup = new InternalLedgerWallet(
        new PgLedgerStore(db.rolePool("app", { max: 4, applicationName: "p89d1-wallet" })),
      );
      const unitOpts = { max: 1, lockTimeoutMs: 15_000, idleInTransactionMs: 60_000 };
      const wallet = new InternalLedgerWallet(
        new PgLedgerStore(db.rolePool("app", { ...unitOpts, applicationName: APP_UNIT })),
      );
      const storeQ = new PgLedgerStore(
        db.rolePool("app", { ...unitOpts, applicationName: APP_UNIT_Q }),
      );
      const takeoverPool = db.rolePool("app", {
        max: 1,
        applicationName: APP_TAKEOVER,
        idleInTransactionMs: 60_000,
      });
      const epqPool = db.rolePool("app", {
        ...unitOpts,
        applicationName: APP_EPQ,
      });
      const a = keeper(lease, data, `p89d1-${S}-A`, { t: 0 });
      keepers.push(a);
      expect(await a.tryAcquire()).toBe(true);
      const E = a.epoch!;
      const round = await addRound(admin, E);
      const [p, p2] = await funded(setup, admin, 2, 1_000n, E);
      // T2: q has NO account (a stale unit must not leave one). T3: q is funded (p2).
      const [fresh] = await addPlayers(admin, 1);
      const q = finish === "COMMIT" ? fresh! : p2!;
      const betP = randomUUID();
      const betQ = randomUUID();
      const before = {
        lease: await leaseRow(admin),
        tx: await scalar(admin, "SELECT count(*)::text FROM ledger_transactions"),
        audit: await scalar(admin, "SELECT count(*)::text FROM audit_log"),
        p: await playerAccount(admin, p!),
        q: await playerAccount(admin, q),
      };

      // 1. The takeover takes FOR UPDATE first and moves the epoch (lease.ts tryAcquire's
      //    statements, held open: the real tryAcquire cannot be paused inside its transaction).
      const tk = await takeoverPool.connect();
      let tkOpen = false;
      try {
        await tk.query("BEGIN");
        tkOpen = true;
        const tkPid = (await tk.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        await tk.query(ACQUIRE_SQL.lock);
        const moved = (await tk.query(ACQUIRE_SQL.update, [`p89d1-${S}-B`])).rows[0].epoch;
        expect(moved).toBe((E + 1n).toString());
        await tk.query(ACQUIRE_SQL.audit, [`p89d1-${S}-B`, moved]);
        const visibleDuring = await leaseRow(admin);
        expect(visibleDuring).toEqual(before.lease);

        // 2. Epoch-E units start after the takeover holds the row: wallet (p), store (q), and a
        //    bare fence statement (EPQ witness).
        const unitP = settle(
          wallet.reserveStake({
            betId: betP,
            playerId: p!,
            currency: TEST_CURRENCY,
            stakeMinor: 10n,
            roundNumber: round,
            authorityEpoch: E,
          }),
        );
        const unitQ = settle(
          storeQ.transact(async (s) => {
            await s.lockPlayerAccount(q, TEST_CURRENCY);
            return (await s.append(stakePlan(q, betQ, 5n, round, E))).status;
          }),
        );
        const epq = await epqPool.connect();
        let epqRows: number;
        try {
          await epq.query("BEGIN");
          const epqResult = settle(epq.query(FENCE_SQL, [E.toString()]));
          const wP = await waitingOn(admin, db.name, APP_UNIT, tkPid);
          const wQ = await waitingOn(admin, db.name, APP_UNIT_Q, tkPid);
          const wE = await waitingOn(admin, db.name, APP_EPQ, tkPid);
          const advisory = await scalar(
            admin,
            `SELECT count(*)::text FROM pg_locks
              WHERE pid = $1 AND locktype = 'advisory' AND granted`,
            [wP.pid],
          );
          // The waiting unit already holds its account row (lock order: account → lease).
          const accountLock = codeOf(
            await settle(
              admin.query(
                "SELECT 1 FROM ledger_accounts WHERE owner_kind = 'player' AND player_id = $1::uuid FOR UPDATE NOWAIT",
                [p!],
              ),
            ),
          );
          obs(S, "units-blocked-behind-takeover", {
            epoch: E,
            uncommittedEpoch: moved,
            visibleEpochDuringTakeover: visibleDuring.epoch,
            takeoverPid: tkPid,
            waiters: [wP, wQ, wE].map((w) => ({
              pid: w.pid,
              waitEventType: w.waitEventType,
              waitEvent: w.waitEvent,
              blockers: w.blockers,
            })),
            unitHoldsAccountLock: accountLock === "55P03",
            unitAdvisoryLocks: advisory,
          });
          expect(advisory).toBe("0");
          expect(accountLock).toBe("55P03");

          // 3. Release the takeover.
          await tk.query(finish);
          tkOpen = false;
          const e = await epqResult;
          if (!e.ok) throw new Error(`EPQ witness failed: ${codeOf(e)}`);
          epqRows = e.value.rowCount ?? -1;
        } finally {
          await epq.query("ROLLBACK").catch(() => undefined);
          epq.release();
        }
        const rP = await unitP;
        const rQ = await unitQ;
        const resultP = rP.ok ? rP.value.status : codeOf(rP);
        const resultQ = rQ.ok ? rQ.value : codeOf(rQ);
        const after = {
          lease: await leaseRow(admin),
          tx: await scalar(admin, "SELECT count(*)::text FROM ledger_transactions"),
          audit: await scalar(admin, "SELECT count(*)::text FROM audit_log"),
          p: await playerAccount(admin, p!),
          q: await playerAccount(admin, q),
          keyP: await epochsOfKey(admin, betKey("stake", betP)),
          keyQ: await epochsOfKey(admin, betKey("stake", betQ)),
        };
        obs(S, "after-takeover-" + finish.toLowerCase(), {
          epqWitnessRows: epqRows,
          unitP: resultP,
          unitQ: resultQ,
          lease: after.lease,
          txBefore: before.tx,
          txAfter: after.tx,
          auditBefore: before.audit,
          auditAfter: after.audit,
          accountPBefore: before.p,
          accountPAfter: after.p,
          accountQBefore: before.q,
          accountQAfter: after.q,
          committedKeyP: after.keyP,
          committedKeyQ: after.keyQ,
        });

        if (finish === "COMMIT") {
          // T2: the stale units fail closed and leave nothing (not even q's account).
          expect(epqRows).toBe(0);
          expect(resultP).toBe("stale-epoch");
          expect(resultQ).toBe("stale-epoch");
          expect(after.tx).toBe(before.tx);
          expect(after.keyP).toEqual([]);
          expect(after.keyQ).toEqual([]);
          expect(after.p).toBe(before.p);
          expect(before.q).toBeNull();
          expect(after.q).toBeNull();
          expect(after.lease).toMatchObject({ holder: `p89d1-${S}-B`, epoch: E + 1n });
          expect(BigInt(after.audit)).toBe(BigInt(before.audit) + 1n);
          expect(await a.renewOnce()).toBe(false);
        } else {
          // T3: the rolled-back takeover leaves nothing; the still-valid epoch-E units proceed.
          expect(epqRows).toBe(1);
          expect(resultP).toBe("ok");
          expect(resultQ).toBe("appended");
          expect(BigInt(after.tx)).toBe(BigInt(before.tx) + 2n);
          expect(after.keyP).toEqual([E.toString()]);
          expect(after.keyQ).toEqual([E.toString()]);
          expect(after.lease).toEqual(before.lease);
          expect(after.audit).toBe(before.audit);
          expect(await a.renewOnce()).toBe(true);
          expect(a.stats().renew).toMatchObject({ ok: 1, refused: 0, failed: 0 });
          const renewed = await leaseRow(admin);
          expect(renewed).toMatchObject({ holder: `p89d1-${S}-A`, epoch: E });
          expect(renewed.renewals).toBe(before.lease.renewals + 1n);
        }
        const report = reconcile(await new PgLedgerStore(data).snapshot());
        expect(report.findings).toEqual([]);
        obs(S, "final", { reconcileFindings: report.findings.length });
      } finally {
        if (tkOpen) await tk.query("ROLLBACK").catch(() => undefined);
        tk.release();
      }
    } finally {
      for (const k of keepers) k.close();
      await dropVerified(db, S);
    }
  }

  it("T2 takeover first (COMMIT), then a stale ledger unit: fails closed, nothing applied", async () => {
    await takeoverFirst("T2", "COMMIT");
  }, 120_000);

  it("T3 takeover first (ROLLBACK): the epoch-E units proceed, no partial takeover survives", async () => {
    await takeoverFirst("T3", "ROLLBACK");
  }, 120_000);

  it("T5 real LeaseKeeper vs PgLedgerStore: 200 seeded takeover races", async () => {
    const S = "T5";
    const SEED = 0x9d12026;
    const ATTEMPTS = 200;
    const rng = mulberry32(SEED);
    const { db, admin } = await raceDatabase(S);
    const keepers: LeaseKeeper[] = [];
    const releases: (() => void)[] = [];
    try {
      const leasePool = db.rolePool("app", {
        max: 4,
        applicationName: APP_TAKEOVER,
        lockTimeoutMs: 15_000,
        idleInTransactionMs: 60_000,
      });
      const dataPool = db.rolePool("app", { max: 2, applicationName: "p89d1-data" });
      const unitOpts = { lockTimeoutMs: 15_000, statementTimeoutMs: 30_000 };
      const store = new PgLedgerStore(
        db.rolePool("app", {
          ...unitOpts,
          max: 10,
          applicationName: APP_UNIT,
          idleInTransactionMs: 60_000,
        }),
      );
      const holdStore = new PgLedgerStore(
        db.rolePool("app", {
          ...unitOpts,
          max: 1,
          applicationName: APP_HOLD,
          idleInTransactionMs: 60_000,
        }),
      );
      const wallet = new InternalLedgerWallet(store);
      let current = keeper(leasePool, dataPool, "p89d1-T5-0", { t: 0 });
      keepers.push(current);
      expect(await current.tryAcquire()).toBe(true);
      // Funded under the lease: since migration 0011 a grant needs its epoch, held by this login.
      const players = await funded(wallet, admin, 24, 1_000_000n, current.epoch!);
      const pick = () => players[Math.floor(rng() * players.length)]!;
      const open: { betId: string; playerId: string }[] = [];
      const totals = {
        attempts: 0,
        modes: { burst: 0, hold: 0, renew: 0 } as Record<string, number>,
        units: 0,
        ok: 0,
        stale: 0,
        okReportedAfterTakeover: 0,
        heldCommittedBeforeTakeover: 0,
        holdWaitObserved: 0,
        takeoverTries: {} as Record<string, number>,
        renewOutcomes: { committed: 0, refusedOrLost: 0 },
        staleProbesRefused: 0,
        firstReadOldEpochKeys: 0,
      };

      for (let i = 0; i < ATTEMPTS; i++) {
        const E = current.epoch!;
        const round = await addRound(admin, E);
        const nextClock: Clock = { t: 0 };
        const next = keeper(leasePool, dataPool, `p89d1-T5-${i + 1}`, nextClock);
        keepers.push(next);
        // The standby's first look (a real tryAcquire: observes, does not take over).
        expect(await next.tryAcquire()).toBe(false);

        // The seeded schedule of this attempt (decided before anything is launched).
        const mode = (["burst", "hold", "renew"] as const)[Math.floor(rng() * 3)]!;
        const n = 2 + Math.floor(rng() * 5);
        const plans = Array.from({ length: n }, () => {
          const delay = Math.floor(rng() * 4);
          if (open.length > 0 && rng() < 0.35) {
            const bet = open.splice(Math.floor(rng() * open.length), 1)[0]!;
            return { kind: "loss" as const, delay, ...bet, stake: 0n };
          }
          const stake = BigInt(1 + Math.floor(rng() * 50));
          return { kind: "stake" as const, delay, betId: randomUUID(), playerId: pick(), stake };
        });
        const takeoverDelay = Math.floor(rng() * 4);
        const renewDelay = Math.floor(rng() * 4);
        const holdPlayer = pick();
        totals.modes[mode] = (totals.modes[mode] ?? 0) + 1;

        let takeoverDone = false;
        let held: HeldUnit | null = null;
        let heldKey: string | null = null;
        let heldPid: number | null = null;
        if (mode === "hold") {
          const bet = randomUUID();
          heldKey = betKey("stake", bet);
          held = await holdUnit(
            holdStore,
            stakePlan(holdPlayer, bet, 1n, round, E),
            `T5#${i} held unit`,
          );
          releases.push(held.release);
          heldPid = (await idleInTx(admin, db.name, APP_HOLD)).pid;
        }
        const units = plans.map(async (pl) => {
          await sleep(pl.delay);
          const r =
            pl.kind === "stake"
              ? await wallet.reserveStake({
                  betId: pl.betId,
                  playerId: pl.playerId,
                  currency: TEST_CURRENCY,
                  stakeMinor: pl.stake,
                  roundNumber: round,
                  authorityEpoch: E,
                })
              : await wallet.settleLoss({
                  betId: pl.betId,
                  playerId: pl.playerId,
                  currency: TEST_CURRENCY,
                  authorityEpoch: E,
                });
          return { pl, status: r.status, afterTakeover: takeoverDone };
        });
        const renewal =
          mode === "renew"
            ? sleep(renewDelay).then(() => settle(current.renewOnce()))
            : Promise.resolve(null);
        await sleep(takeoverDelay);
        const takeover = settle(takeOver(next, nextClock));
        if (held !== null && heldPid !== null) {
          // Lock order evidence: the takeover's FOR UPDATE waits on the fenced unit.
          await waitingOn(admin, db.name, APP_TAKEOVER, heldPid);
          totals.holdWaitObserved += 1;
          held.release();
        }
        const t = await takeover;
        if (!t.ok) throw new Error(`T5#${i} takeover failed: ${codeOf(t)}`);
        takeoverDone = true;
        totals.takeoverTries[String(t.value)] = (totals.takeoverTries[String(t.value)] ?? 0) + 1;
        expect(next.epoch).toBe(E + 1n);

        // The new authority's FIRST read, in its own fenced transaction at E+1.
        const first = await next.fenced(async (tx) => ({
          keys: (
            await tx.query(
              "SELECT idempotency_key AS k FROM ledger_transactions WHERE authority_epoch = $1::bigint ORDER BY 1",
              [E.toString()],
            )
          ).rows.map((x) => x.k as string),
          consistency: (await tx.query(CONSISTENCY_SQL)).rows[0],
        }));
        expect(first.consistency).toEqual(CONSISTENT);

        // The stale authority cannot append once the takeover is committed.
        const staleBet = randomUUID();
        const staleProbe = await wallet.reserveStake({
          betId: staleBet,
          playerId: players[0]!,
          currency: TEST_CURRENCY,
          stakeMinor: 1n,
          roundNumber: round,
          authorityEpoch: E,
        });
        expect(staleProbe).toEqual({ status: "stale-epoch" });
        totals.staleProbesRefused += 1;

        const results = await Promise.all(units);
        const heldOutcome = held === null ? null : await held.outcome;
        const renewed = await renewal;
        expect(await current.renewOnce()).toBe(false);
        expect(current.state).toBe("lost");

        // Independent completion checks (a separate superuser session, after everything ended).
        const finalKeys = await keysAtEpoch(admin, E);
        expect(finalKeys).toEqual(first.keys);
        expect(await keysAtEpoch(admin, E + 1n)).toEqual([]);
        expect(finalKeys).not.toContain(betKey("stake", staleBet));
        if (heldKey !== null) {
          expect(heldOutcome?.ok).toBe(true);
          expect(first.keys).toContain(heldKey);
          totals.heldCommittedBeforeTakeover += 1;
        }
        const statuses: string[] = [];
        for (const r of results) {
          const key = betKey(r.pl.kind, r.pl.betId);
          statuses.push(`${r.pl.kind}:${r.status}`);
          totals.units += 1;
          if (r.status === "ok") {
            totals.ok += 1;
            if (r.afterTakeover) totals.okReportedAfterTakeover += 1;
            expect(first.keys).toContain(key);
            if (r.pl.kind === "stake") open.push({ betId: r.pl.betId, playerId: r.pl.playerId });
          } else if (r.status === "stale-epoch") {
            totals.stale += 1;
            expect(finalKeys).not.toContain(key);
            if (r.pl.kind === "loss") open.push({ betId: r.pl.betId, playerId: r.pl.playerId });
          } else {
            throw new Error(`T5#${i}: unexpected unit status ${r.status} (${r.pl.kind})`);
          }
        }
        if (renewed !== null) {
          if (renewed.ok && renewed.value && current.stats().renew.ok > 0) {
            totals.renewOutcomes.committed += 1;
          } else {
            totals.renewOutcomes.refusedOrLost += 1;
          }
        }
        totals.firstReadOldEpochKeys += first.keys.length;
        totals.attempts += 1;
        obs(S, "attempt", {
          i,
          mode,
          epoch: E,
          newEpoch: E + 1n,
          takeoverTries: t.value,
          units: statuses,
          held: heldKey !== null,
          firstReadKeys: first.keys.length,
          finalKeys: finalKeys.length,
          renew: renewed === null ? null : codeOf(renewed),
        });
        current = next;
      }

      const lease = await leaseRow(admin);
      expect(lease.epoch).toBe(BigInt(ATTEMPTS + 1));
      const acquired = await scalar(
        admin,
        "SELECT count(*)::text FROM audit_log WHERE action = 'authority.acquired'",
      );
      expect(acquired).toBe(String(ATTEMPTS + 1));
      const report = reconcile(await new PgLedgerStore(dataPool).snapshot());
      expect(report.findings).toEqual([]);
      // The race was actually exercised in both directions, and every hold was observed.
      expect(totals.ok).toBeGreaterThan(0);
      expect(totals.stale).toBeGreaterThan(0);
      expect(totals.holdWaitObserved).toBe(totals.modes.hold);
      obs(S, "final", {
        seed: SEED,
        attempts: totals.attempts,
        totals,
        finalEpoch: lease.epoch,
        acquiredAuditRows: acquired,
        transactions: report.transactionCount,
        reconcileFindings: report.findings.length,
      });
    } finally {
      for (const r of releases) r();
      for (const k of keepers) k.close();
      await dropVerified(db, S);
    }
  }, 900_000);

  // T4 LAST: a security regression test, not an endorsement of a direct epoch UPDATE.
  it("T4 direct epoch UPDATE without the acquisition protocol waits for the fenced unit (P8-9d-3)", async () => {
    const S = "T4";
    const { db, admin } = await raceDatabase(S);
    const keepers: LeaseKeeper[] = [];
    let held: HeldUnit | null = null;
    try {
      const data = db.rolePool("app", { max: 2, applicationName: "p89d1-data" });
      const lease = db.rolePool("app", { max: 1, applicationName: "p89d1-lease-a" });
      const wallet = new InternalLedgerWallet(
        new PgLedgerStore(db.rolePool("app", { max: 4, applicationName: "p89d1-wallet" })),
      );
      const unitStore = new PgLedgerStore(
        db.rolePool("app", {
          max: 1,
          applicationName: APP_UNIT,
          lockTimeoutMs: 10_000,
          idleInTransactionMs: 60_000,
        }),
      );
      const directPool = db.rolePool("app", {
        max: 1,
        applicationName: APP_DIRECT,
        lockTimeoutMs: 3_000,
        idleInTransactionMs: 60_000,
      });
      const a = keeper(lease, data, "p89d1-T4-A", { t: 0 });
      keepers.push(a);
      expect(await a.tryAcquire()).toBe(true);
      const E = a.epoch!;
      const round = await addRound(admin, E);
      const [p] = await funded(wallet, admin, 1, 1_000n, E);
      const privilege = await scalar(
        admin,
        "SELECT has_column_privilege('aquadive_app', 'authority_lease', 'epoch', 'UPDATE')::text",
      );
      // Precondition (P8-9d-3): migration 0007's key constraint is present and immediate.
      const keyConstraint = await scalar(
        admin,
        `SELECT count(*)::text FROM pg_constraint c JOIN pg_index i ON i.indexrelid = c.conindid
          WHERE c.conrelid = 'authority_lease'::regclass AND c.conname = 'authority_lease_epoch_key'
            AND c.contype = 'u' AND NOT c.condeferrable AND i.indimmediate AND i.indnkeyatts = 2
            AND i.indexprs IS NULL AND i.indpred IS NULL`,
      );
      expect(keyConstraint).toBe("1");
      const bet = randomUUID();
      const key = betKey("stake", bet);

      // 1. An epoch-E unit passes its fence and stays open.
      held = await holdUnit(unitStore, stakePlan(p!, bet, 10n, round, E), "T4 unit");
      const unit = await idleInTx(admin, db.name, APP_UNIT);
      expect(await epochsOfKey(admin, key)).toEqual([]);

      // 2. The runtime role bumps the epoch by a plain UPDATE (no SELECT … FOR UPDATE first).
      const dc = await directPool.connect();
      let dcOpen = false;
      let direct: Outcome<{ rows: { epoch: string }[] }> | null = null;
      let sawWaitOnUnit = false;
      let waitSeen: Backend | null = null;
      let updateMs = -1;
      let commitCode = "not-sent";
      try {
        await dc.query("BEGIN");
        dcOpen = true;
        const t0 = performance.now();
        const pending = settle(
          dc.query(
            "UPDATE authority_lease SET epoch = epoch + 1 WHERE game = 'aquadive' RETURNING epoch::text AS epoch",
          ),
        );
        for (let k = 0; k < 400 && direct === null; k++) {
          const r = await Promise.race([pending, sleep(10).then(() => null)]);
          if (r !== null) {
            direct = r as Outcome<{ rows: { epoch: string }[] }>;
            break;
          }
          const w = (await backends(admin, db.name, APP_DIRECT)).find(
            (x) => x.waitEventType === "Lock" && x.blockers.includes(unit.pid),
          );
          if (w !== undefined) {
            sawWaitOnUnit = true;
            waitSeen ??= w;
          }
        }
        direct ??= (await pending) as Outcome<{ rows: { epoch: string }[] }>;
        updateMs = Math.round(performance.now() - t0);
        if (direct.ok) {
          const c = settle(dc.query("COMMIT"));
          const cr = await c;
          commitCode = codeOf(cr);
          dcOpen = false;
        } else {
          await dc.query("ROLLBACK");
          dcOpen = false;
        }
      } finally {
        if (dcOpen) await dc.query("ROLLBACK").catch(() => undefined);
        dc.release();
      }
      const directCode = direct === null ? "no-result" : codeOf(direct);
      const lease1 = await leaseRow(admin);
      const unitOpen = (await backends(admin, db.name, APP_UNIT)).find((x) => x.pid === unit.pid);
      const keyVisibleBeforeUnitCommit = await epochsOfKey(admin, key);
      obs(S, "direct-update", {
        contract: "p8-9d-3",
        runtimeRoleHasUpdateOnEpoch: privilege,
        epochKeyConstraint: keyConstraint === "1",
        epoch: E,
        unitPid: unit.pid,
        updateSqlstate: directCode,
        updateMs,
        sawWaitOnUnit,
        waitEventType: waitSeen?.waitEventType ?? null,
        waitEvent: waitSeen?.waitEvent ?? null,
        waitBlockers: waitSeen?.blockers ?? null,
        commit: commitCode,
        committedEpochVisible: lease1.epoch,
        holderAfter: lease1.holder,
        unitStateAtObservation: unitOpen?.state ?? null,
        unitKeyVisibleBeforeUnitCommit: keyVisibleBeforeUnitCommit,
      });

      // The secured contract: the direct UPDATE waited on the fenced unit, timed out (lock_timeout,
      // 55P03), was rolled back, and the epoch did not move while the unit was open.
      expect(sawWaitOnUnit).toBe(true);
      expect(waitSeen?.blockers).toContain(unit.pid);
      expect(directCode).toBe("55P03");
      expect(commitCode).toBe("not-sent");
      expect(lease1).toMatchObject({ holder: "p89d1-T4-A", epoch: E });
      expect(unitOpen?.state).toBe("idle in transaction");
      expect(keyVisibleBeforeUnitCommit).toEqual([]);

      // 3. The old unit sends its COMMIT while E is still the committed epoch.
      held.release();
      const u = await held.outcome;
      const unitResult = codeOf(u);
      const keyAfter = await epochsOfKey(admin, key);
      const leaseAfterUnit = await leaseRow(admin);
      const bumped = directCode === "ok" && commitCode === "ok" && lease1.epoch === E + 1n;
      const bypass =
        bumped &&
        unitOpen?.state === "idle in transaction" &&
        keyVisibleBeforeUnitCommit.length === 0 &&
        unitResult === "ok" &&
        keyAfter.length === 1 &&
        keyAfter[0] === E.toString();
      expect(bypass).toBe(false);
      expect(unitResult).toBe("ok");
      expect(keyAfter).toEqual([E.toString()]);
      expect(leaseAfterUnit.epoch).toBe(E);

      // 4. A subsequent epoch transition, now that no fenced transaction is open. P8-9d-4 (OD-H2,
      //    migration 0008): the same direct UPDATE no longer waits, but the transition guard
      //    refuses it (AQ040: no renewal count, holder or acquisition time); a well-formed
      //    acquisition without its audit row is refused at COMMIT (AQ041). Only lease.ts
      //    tryAcquire's audited acquisition (ACQUIRE_SQL) moves the epoch to E+1. Committed-state
      //    order: the unit's epoch-E commit was visible BEFORE E+1 existed.
      let nextCode = "not-run";
      let nextMs = -1;
      let unauditedCommit = "not-run";
      let auditedCode = "not-run";
      const dc2 = await directPool.connect();
      try {
        const t1 = performance.now();
        const r2 = await settle(
          dc2.query(
            "UPDATE authority_lease SET epoch = epoch + 1 WHERE game = 'aquadive' RETURNING epoch::text AS epoch",
          ),
        );
        nextMs = Math.round(performance.now() - t1);
        nextCode = codeOf(r2);
        expect(await leaseRow(admin)).toMatchObject({ holder: "p89d1-T4-A", epoch: E });

        await dc2.query("BEGIN");
        await dc2.query(ACQUIRE_SQL.lock);
        const unaudited = await dc2.query(ACQUIRE_SQL.update, ["p89d1-T4-B"]);
        expect(unaudited.rows).toEqual([{ epoch: (E + 1n).toString() }]);
        unauditedCommit = codeOf(await settle(dc2.query("COMMIT")));
        expect(await leaseRow(admin)).toMatchObject({ holder: "p89d1-T4-A", epoch: E });

        await dc2.query("BEGIN");
        await dc2.query(ACQUIRE_SQL.lock);
        const moved = (await dc2.query(ACQUIRE_SQL.update, ["p89d1-T4-B"])).rows[0].epoch;
        expect(moved).toBe((E + 1n).toString());
        await dc2.query(ACQUIRE_SQL.audit, ["p89d1-T4-B", moved]);
        auditedCode = codeOf(await settle(dc2.query("COMMIT")));
      } finally {
        await dc2.query("ROLLBACK").catch(() => undefined);
        dc2.release();
      }
      expect(nextCode).toBe("AQ040");
      expect(unauditedCommit).toBe("AQ041");
      expect(auditedCode).toBe("ok");
      const leaseAfterTransition = await leaseRow(admin);
      expect(leaseAfterTransition).toMatchObject({ holder: "p89d1-T4-B", epoch: E + 1n });
      expect(
        (
          await admin.query(
            `SELECT actor, subject, write_epoch::text AS e FROM audit_log
              WHERE action = 'authority.acquired' AND write_epoch = $1::bigint`,
            [(E + 1n).toString()],
          )
        ).rows,
      ).toEqual([{ actor: "p89d1-T4-B", subject: "aquadive", e: (E + 1n).toString() }]);
      expect(await keysAtEpoch(admin, E)).toEqual([grantKey(p!), key]);
      expect(await keysAtEpoch(admin, E + 1n)).toEqual([]);

      // 5. What the fence does after the transition: a NEW epoch-E unit is stale, and the old
      //    holder's renewal is refused.
      const lateBet = randomUUID();
      const late = await wallet.reserveStake({
        betId: lateBet,
        playerId: p!,
        currency: TEST_CURRENCY,
        stakeMinor: 1n,
        roundNumber: round,
        authorityEpoch: E,
      });
      const oldRenew = await a.renewOnce();
      const consistency = (await admin.query(CONSISTENCY_SQL)).rows[0];
      const report = reconcile(await new PgLedgerStore(data).snapshot());
      const finalLease = await leaseRow(admin);
      obs(S, "characterization", {
        contract: "p8-9d-3",
        classification: bypass
          ? "OPEN FENCING HARDENING FINDING: direct epoch UPDATE bypasses the ledger fence"
          : "no direct-UPDATE bypass reproduced",
        directUpdateBlockedByFencedUnit: sawWaitOnUnit,
        oldUnitCommitWhileEpochE: unitResult,
        oldUnitKeyCommittedEpochs: keyAfter,
        epochAfterUnitCommit: leaseAfterUnit.epoch,
        subsequentTransition: nextCode,
        subsequentTransitionMs: nextMs,
        unauditedAcquisitionCommit: unauditedCommit,
        auditedAcquisition: auditedCode,
        finalLeaseEpoch: finalLease.epoch,
        finalLeaseHolder: finalLease.holder,
        newEpochEUnitAfterTransition: late.status,
        oldHolderRenewalAfterTransition: oldRenew,
        consistency,
        reconcileFindings: report.findings.length,
      });

      expect(late).toEqual({ status: "stale-epoch" });
      expect(await epochsOfKey(admin, betKey("stake", lateBet))).toEqual([]);
      expect(oldRenew).toBe(false);
      expect(finalLease).toMatchObject({ holder: "p89d1-T4-B", epoch: E + 1n });
      expect(consistency).toEqual(CONSISTENT);
      expect(report.findings).toEqual([]);
    } finally {
      held?.release();
      for (const k of keepers) k.close();
      await dropVerified(db, S);
    }
  }, 120_000);
});
