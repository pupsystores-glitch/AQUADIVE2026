// P8-9c-1: LedgerReconciler on a REAL PostgreSQL (AQUADIVE_PG_TEST_URL, a disposable loopback test
// cluster; skipped, never passed, without it). The reader runs as the least-privilege auditor role
// aquadive_auditor (migration 0009; P8-9 owner decision D-5, option R-A; it replaced P8-9c-1's R-B
// runtime-role reader) on ledgers written by the real PgLedgerStore (as aquadive_app). Every other
// role (aquadive_app, aquadive_app_b, aquadive_reader, aquadive_migrator, aquadive_identity, a superuser, a SET ROLE
// session, the auditor with any non-SELECT grant) is refused as incomplete (role-unverified)
// before anything is read; those cases are explicit negative tests below.
//
// Corruption cases (owner decision D-3) each get their OWN fresh disposable database. Before any
// trigger or constraint behaviour is altered (`session_replication_role = replica`, superuser), the
// database's identity is verified on the same connection: its name is the one this test created
// (aqd_t_<hex>), the server is the expected private cluster (AQUADIVE_PG_EXPECT_SYSTEM_ID, required
// for these cases: without it they are skipped) on the loopback address and port of the test URL.
// Nothing is ever altered in a shared or pre-existing database.
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DiscrepancyCode } from "../../src/ledger/reconciliation";
import { PgLedgerStore } from "../../src/persistence/ledger-store";
import {
  AUDITOR_ROLE,
  LedgerReconciler,
  RECONCILER_STATEMENTS,
  type LedgerReconciliationResult,
  type ReconcilerClient,
  type ReconcilerOptions,
  type ReconcilerPool,
} from "../../src/persistence/ledger-reconciler";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import {
  addPlayers,
  addRound,
  TEST_CURRENCY,
  ledgerDatabase,
  setLease,
  verified,
  type LedgerTestDatabase,
} from "../helpers/pg-ledger";
import { describePg, PG_URL, sleep } from "../helpers/pg";

const EXPECT_SYSTEM_ID = process.env.AQUADIVE_PG_EXPECT_SYSTEM_ID ?? "";
const describeCorruption =
  PG_URL && /^[0-9]{1,20}$/.test(EXPECT_SYSTEM_ID) ? describe : describe.skip;

interface Seeded {
  readonly app: Pool;
  readonly wallet: InternalLedgerWallet;
  readonly players: string[];
  readonly rounds: [bigint, bigint];
  /** The bets that stay open. */
  readonly open: { readonly betId: string; readonly playerId: string }[];
}

/**
 * Per player i: a grant of 10,000; bet A (stake 100 + i, round 1) settled by cashout, loss, void
 * or jackpot in turn; bet B (stake 50, round 2) left open when i % 3 = 0, lost otherwise.
 */
async function seed(db: LedgerTestDatabase, n: number): Promise<Seeded> {
  const app = db.rolePool("app", { max: 8 });
  const wallet = new InternalLedgerWallet(new PgLedgerStore(app));
  const players = await addPlayers(db.admin, n);
  await setLease(db.admin, 1n);
  const rounds: [bigint, bigint] = [await addRound(db.admin, 1n), await addRound(db.admin, 1n)];
  const open: { betId: string; playerId: string }[] = [];
  const ok = (r: { status: string }) => {
    if (r.status !== "ok") throw new Error(`seed: ${r.status}`);
  };
  const one = async (playerId: string, i: number) => {
    ok(
      await wallet.grant({
        playerId,
        currency: TEST_CURRENCY,
        amountMinor: 10_000n,
        authorityEpoch: 1n,
      }),
    );
    const a = randomUUID();
    const b = randomUUID();
    const stakeA = BigInt(100 + i);
    ok(
      await wallet.reserveStake({
        betId: a,
        playerId,
        currency: TEST_CURRENCY,
        stakeMinor: stakeA,
        roundNumber: rounds[0],
        authorityEpoch: 1n,
      }),
    );
    switch (i % 4) {
      case 0:
        ok(
          await wallet.settleWin({
            betId: a,
            playerId,
            currency: TEST_CURRENCY,
            kind: "cashout",
            payoutMinor: stakeA * 2n,
            authorityEpoch: 1n,
          }),
        );
        break;
      case 1:
        ok(
          await wallet.settleLoss({
            betId: a,
            playerId,
            currency: TEST_CURRENCY,
            authorityEpoch: 1n,
          }),
        );
        break;
      case 2:
        ok(
          await wallet.voidBet({ betId: a, playerId, currency: TEST_CURRENCY, authorityEpoch: 1n }),
        );
        break;
      default:
        ok(
          await wallet.settleWin({
            betId: a,
            playerId,
            currency: TEST_CURRENCY,
            kind: "jackpot",
            payoutMinor: stakeA,
            authorityEpoch: 1n,
          }),
        );
    }
    ok(
      await wallet.reserveStake({
        betId: b,
        playerId,
        currency: TEST_CURRENCY,
        stakeMinor: 50n,
        roundNumber: rounds[1],
        authorityEpoch: 1n,
      }),
    );
    if (i % 3 === 0) open.push({ betId: b, playerId });
    else
      ok(
        await wallet.settleLoss({
          betId: b,
          playerId,
          currency: TEST_CURRENCY,
          authorityEpoch: 1n,
        }),
      );
  };
  for (let i = 0; i < n; i += 8) {
    await Promise.all(players.slice(i, i + 8).map((p, j) => one(p, i + j)));
  }
  return { app, wallet, players, rounds, open };
}

const counts = async (admin: Pool) => {
  const r = await admin.query(
    `SELECT (SELECT count(*) FROM ledger_transactions)::text AS tx,
            (SELECT count(*) FROM ledger_entries)::text AS entries,
            (SELECT count(*) FROM ledger_accounts)::text AS accounts`,
  );
  const row = r.rows[0] as { tx: string; entries: string; accounts: string };
  return { tx: BigInt(row.tx), entries: BigInt(row.entries), accounts: BigInt(row.accounts) };
};

/** Wraps a pool so a test sees every statement the reader sends, and its raw connection. */
function capture(pool: Pool) {
  const log: { sql: string; values: unknown[]; rows: number }[] = [];
  let raw: PoolClient | null = null;
  const wrapped: ReconcilerPool = {
    async connect() {
      const c = await pool.connect();
      raw = c;
      const client: ReconcilerClient = {
        async query(sql: string, values: unknown[] = []) {
          const r = await c.query(sql, values);
          log.push({ sql, values, rows: r.rows.length });
          return r;
        },
        release: (destroy?: boolean) => c.release(destroy),
        on: (e, l) => c.on(e, l),
        off: (e, l) => c.off(e, l),
      };
      return client;
    },
  };
  return { log, raw: () => raw!, pool: wrapped };
}

const reconcileWith = (pool: ReconcilerPool | Pool, options: ReconcilerOptions = {}) =>
  new LedgerReconciler(pool as ReconcilerPool, options).run();

const codes = (r: LedgerReconciliationResult) => r.discrepancies.map((d) => d.code);

function expectComplete(r: LedgerReconciliationResult) {
  expect(r.reason).toBeNull();
  expect(r.evidence).toMatchObject({
    isolation: "repeatable read",
    readOnly: true,
    role: AUDITOR_ROLE,
    roleVerified: true,
    noTransactionId: true,
    rolledBack: true,
  });
}

/**
 * D-5: a refused role. The run stops right after the role check: BEGIN, the two settings / verify
 * statements, the role check, ROLLBACK; no schema, count or ledger row is read; nothing partial.
 */
async function expectRoleRefused(pool: Pool | ReconcilerPool, role: string | null) {
  const c = capture(pool as Pool);
  const r = await reconcileWith(c.pool);
  expect(r).toMatchObject({
    status: "incomplete",
    reason: "role-unverified",
    counted: null,
    totals: null,
  });
  expect(r.discrepancies).toEqual([]);
  expect(r.evidence).toMatchObject({ roleVerified: false, rolledBack: true, readOnly: true });
  if (role !== null) expect(r.evidence.role).toBe(role);
  expect(c.log.map((x) => x.sql)).toEqual([...RECONCILER_STATEMENTS.slice(0, 4), "ROLLBACK"]);
  return r;
}

describePg("P8-9c-1 LedgerReconciler (real PostgreSQL, R-A: aquadive_auditor, READ ONLY)", () => {
  let db: LedgerTestDatabase;
  let admin: Pool;
  let seeded: Seeded;
  let reader: Pool;
  const PLAYERS = 120;

  beforeAll(async () => {
    db = await ledgerDatabase();
    admin = db.admin;
    seeded = await seed(db, PLAYERS);
    reader = db.rolePool("auditor", { max: 2, applicationName: "aqd-reconciler-test" });
  }, 180_000);
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  it("a balanced ledger with open and settled escrow is consistent; the run is verified read-only", async () => {
    const before = await counts(admin);
    const r = await reconcileWith(reader);
    expect(r.discrepancies).toEqual([]);
    expect(r.status).toBe("consistent");
    expectComplete(r);
    expect(r.evidence.role).toBe("aquadive_auditor");
    expect(r.counted).toMatchObject({
      currencies: 2n, // the fixture's and AQC (migration 0012)
      accounts: before.accounts,
      transactions: before.tx,
      entries: before.entries,
      rounds: 2n,
      leases: 1n,
    });
    expect(r.totals).toMatchObject({
      openBets: seeded.open.length,
      settledBets: 2 * PLAYERS - seeded.open.length,
    });
    // Default limits: the 4 × 120 + 80 = 560 transactions need more than one page of 500.
    expect(before.tx).toBe(BigInt(5 * PLAYERS - seeded.open.length));
    expect(before.tx).toBe(560n);
    expect(r.evidence.pages).toBeGreaterThan(4);
    expect(await counts(admin)).toEqual(before);
  });

  it("every statement is a bounded page of at most pageSize rows; ROLLBACK, never COMMIT", async () => {
    const c = capture(reader);
    const r = await reconcileWith(c.pool, { limits: { pageSize: 50 } });
    expect(r.status).toBe("consistent");
    const sent = c.log.map((s) => s.sql.split(/\s+/, 1)[0]);
    expect(sent[0]).toBe("BEGIN");
    expect(sent.at(-1)).toBe("ROLLBACK");
    expect(sent.filter((s) => s !== "SELECT")).toEqual(["BEGIN", "ROLLBACK"]);
    expect(c.log.some((s) => /COMMIT/.test(s.sql))).toBe(false);
    let pages = 0;
    for (const s of c.log) {
      if (/LIMIT \$\d+::integer$/.test(s.sql)) {
        pages += 1;
        expect(s.values.at(-1)).toBe(50);
        expect(s.rows).toBeLessThanOrEqual(50);
      }
      if (/= ANY\(/.test(s.sql)) expect((s.values[0] as string[]).length).toBeLessThanOrEqual(50);
      expect(s.rows).toBeLessThanOrEqual(64);
    }
    // 560 / 50 → 12 transaction pages; > 1,000 entries → > 20 entry pages; 3 account pages.
    expect(pages).toBeGreaterThan(12 + 20 + 3);
  });

  it("over a limit → incomplete (capacity) after the counts, before any row is loaded", async () => {
    const { tx } = await counts(admin);
    const c = capture(reader);
    const max = Number.parseInt(`${tx - 1n}`, 10);
    const r = await reconcileWith(c.pool, { limits: { maxTransactions: max } });
    expect(r).toMatchObject({ status: "incomplete", reason: "capacity", totals: null });
    expect(r.discrepancies).toEqual([]);
    expect(r.counted?.transactions).toBe(tx);
    expect(c.log.some((s) => /LIMIT \$\d+::integer$/.test(s.sql))).toBe(false);
    expect(c.log.at(-1)?.sql).toBe("ROLLBACK");
    // At exactly the count the same ledger is examined completely.
    const ok = await reconcileWith(reader, { limits: { maxTransactions: max + 1 } });
    expect(ok.status).toBe("consistent");
  });

  it("read-only is enforced inside the reader's own transaction: writes fail with 25006 (auditor; and app and superuser on the same BEGIN)", async () => {
    const before = await counts(admin);
    const [player] = await addPlayers(admin, 1);
    const writes = [
      ["INSERT INTO ledger_accounts (player_id, currency) VALUES ($1::uuid, 'XTS')", [player]],
      ["UPDATE ledger_accounts SET balance_minor = balance_minor WHERE owner_kind = 'player'", []],
      [
        "INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ('AQZ', 2, true)",
        [],
      ],
      ["DELETE FROM ledger_entries", []],
      ["UPDATE authority_lease SET expires_at = expires_at WHERE game = 'aquadive'", []],
    ] as const;
    // On the auditor's own connection, mid-run: READ ONLY refuses before privileges are checked.
    for (const [sql, values] of writes) {
      const c = capture(reader);
      let code: string | undefined;
      const r = await reconcileWith(c.pool, {
        onPage: async (e) => {
          if (e.page !== 1) return;
          try {
            await c.raw().query(sql, [...values]);
            code = "ok";
          } catch (error) {
            code = (error as { code?: string }).code;
          }
        },
      });
      expect(code, sql).toBe("25006");
      // The aborted transaction stops the run: nothing partial is reported.
      expect(r).toMatchObject({ status: "unavailable", reason: "query", sqlState: "25P02" });
      expect(r.discrepancies).toEqual([]);
    }
    // Roles that DO hold write privileges (the runtime role, a superuser) may not run the reader
    // at all (D-5, below); the reader's transaction mode alone still refuses their writes.
    const app = db.rolePool("app", { max: 1 });
    for (const pool of [app, admin]) {
      for (const [sql, values] of writes) {
        const client = await pool.connect();
        try {
          await client.query(RECONCILER_STATEMENTS[0]!);
          const code = await client
            .query(sql, [...values])
            .then(() => "ok")
            .catch((error: { code?: string }) => error.code);
          expect(code, sql).toBe("25006");
        } finally {
          await client.query("ROLLBACK").catch(() => undefined);
          client.release();
        }
      }
    }
    // Nor can the transaction be switched to read-write once it has read.
    const c = capture(reader);
    let code: string | undefined;
    await reconcileWith(c.pool, {
      onPage: async (e) => {
        if (e.page !== 1) return;
        code = await c
          .raw()
          .query("SET TRANSACTION READ WRITE")
          .then(() => "ok")
          .catch((error: { code?: string }) => error.code);
      },
    });
    expect(code).toBe("25001");
    expect(await counts(admin)).toEqual(before);
    const aqz = await admin.query("SELECT 1 FROM ledger_currencies WHERE code = 'AQZ'");
    expect(aqz.rows).toHaveLength(0);
    // D-5: a superuser run (formerly consistent under R-B) is refused before any read.
    const su = await expectRoleRefused(admin, null);
    expect(su.evidence.role).not.toBe("aquadive_auditor");
  });

  it("writes committed between pages are invisible to the run (one snapshot), visible to the next", async () => {
    const before = await counts(admin);
    const [p] = await addPlayers(admin, 1);
    await verified(admin); // for the stake below (migration 0014)
    let wrote = false;
    const r = await reconcileWith(reader, {
      limits: { pageSize: 7 },
      onPage: async (e) => {
        if (e.table !== "accounts" || wrote) return;
        wrote = true;
        // A new account, grant, stake and loss commit while the run is between account pages.
        const bet = randomUUID();
        expect(
          (
            await seeded.wallet.grant({
              playerId: p!,
              currency: TEST_CURRENCY,
              amountMinor: 900n,
              authorityEpoch: 1n,
            })
          ).status,
        ).toBe("ok");
        expect(
          (
            await seeded.wallet.reserveStake({
              betId: bet,
              playerId: p!,
              currency: TEST_CURRENCY,
              stakeMinor: 90n,
              roundNumber: seeded.rounds[1],
              authorityEpoch: 1n,
            })
          ).status,
        ).toBe("ok");
        expect(
          (
            await seeded.wallet.settleLoss({
              betId: bet,
              playerId: p!,
              currency: TEST_CURRENCY,
              authorityEpoch: 1n,
            })
          ).status,
        ).toBe("ok");
        // A projection of an existing account (already paged or not) moves too.
        expect(
          (
            await seeded.wallet.voidBet({
              ...seeded.open.pop()!,
              currency: TEST_CURRENCY,
              authorityEpoch: 1n,
            })
          ).status,
        ).toBe("ok");
      },
    });
    expect(wrote).toBe(true);
    expect(r.status).toBe("consistent");
    expectComplete(r);
    expect(r.counted).toMatchObject({
      transactions: before.tx,
      entries: before.entries,
      accounts: before.accounts,
    });
    const after = await reconcileWith(reader);
    expect(after.status).toBe("consistent");
    expect(after.counted?.transactions).toBe(before.tx + 4n);
    expect(after.counted?.accounts).toBe(before.accounts + 1n);
  }, 60_000);

  it("a run concurrent with a continuous writer is consistent", async () => {
    let stop = false;
    let writes = 0;
    const writer = (async () => {
      const players = await addPlayers(admin, 40);
      for (const p of players) {
        if (stop) break;
        const r = await seeded.wallet.grant({
          playerId: p,
          currency: TEST_CURRENCY,
          amountMinor: 5n,
          authorityEpoch: 1n,
        });
        if (r.status === "ok") writes += 1;
      }
    })();
    await sleep(20);
    const runs = [];
    for (let i = 0; i < 3; i += 1)
      runs.push(await reconcileWith(reader, { limits: { pageSize: 25 } }));
    stop = true;
    await writer;
    expect(writes).toBeGreaterThan(0);
    for (const r of runs) {
      expect(r.status).toBe("consistent");
      expectComplete(r);
    }
    expect((await reconcileWith(reader)).status).toBe("consistent");
  }, 60_000);

  it("a backend terminated mid-read → unavailable; nothing partial; the pool recovers", async () => {
    let terminated = false;
    const r = await reconcileWith(reader, {
      limits: { pageSize: 50 },
      onPage: async (e) => {
        if (e.page !== 3) return;
        const t = await admin.query("SELECT pg_terminate_backend($1::integer) AS ok", [
          e.backendPid,
        ]);
        terminated = (t.rows[0] as { ok: boolean }).ok;
      },
    });
    expect(terminated).toBe(true);
    expect(r.status).toBe("unavailable");
    expect(["query", "connection-lost"]).toContain(r.reason);
    expect(r.discrepancies).toEqual([]);
    expect(r.totals).toBeNull();
    expect((await reconcileWith(reader)).status).toBe("consistent");
  }, 60_000);

  it("a query blocked by a lock is interrupted by lock_timeout (55P03) or a cancel (57014) → unavailable", async () => {
    for (const mode of ["lock-timeout", "cancel"] as const) {
      const holder = await admin.connect();
      let poller: Promise<void> | null = null;
      try {
        let locked = false;
        const started = Date.now();
        const r = await reconcileWith(reader, {
          onPage: async (e) => {
            if (locked || e.table !== "entries") return;
            locked = true;
            // `rounds` is read last; take it before the run gets there.
            await holder.query("BEGIN");
            await holder.query("LOCK TABLE rounds IN ACCESS EXCLUSIVE MODE");
            if (mode === "cancel") {
              poller = (async () => {
                for (let i = 0; i < 200; i += 1) {
                  const w = await admin.query(
                    "SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1::integer",
                    [e.backendPid],
                  );
                  if (
                    (w.rows[0] as { wait_event_type?: string } | undefined)?.wait_event_type ===
                    "Lock"
                  ) {
                    await admin.query("SELECT pg_cancel_backend($1::integer)", [e.backendPid]);
                    return;
                  }
                  await sleep(5);
                }
              })();
            }
          },
        });
        expect(locked).toBe(true);
        expect(r).toMatchObject({
          status: "unavailable",
          reason: "query",
          sqlState: mode === "cancel" ? "57014" : "55P03",
          discrepancies: [],
        });
        expect(Date.now() - started).toBeLessThan(10_000);
      } finally {
        if (poller !== null) await poller;
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
      }
    }
    expect((await reconcileWith(reader)).status).toBe("consistent");
  }, 60_000);

  it("the deadline bounds a run → incomplete (deadline); nothing partial", async () => {
    const r = await reconcileWith(reader, {
      limits: { pageSize: 5, deadlineMs: 200 },
      onPage: async () => {
        await sleep(20);
      },
    });
    expect(r).toMatchObject({
      status: "incomplete",
      reason: "deadline",
      discrepancies: [],
      totals: null,
    });
    expect(r.evidence.rolledBack).toBe(true);
  }, 60_000);
});

describePg("P8-9c-1 schema gate and privileges (own disposable database)", () => {
  it("the auditor without a SELECT → incomplete (insufficient-privilege); a changed checksum → incomplete (schema-mismatch)", async () => {
    const db = await ledgerDatabase();
    try {
      const auditor = db.rolePool("auditor", { max: 1 });
      expect((await reconcileWith(auditor)).status).toBe("consistent");
      // Disposable database only: one of the auditor's reads revoked. The role check still passes
      // (a missing read is no write capability); the read itself is refused.
      await db.admin.query("REVOKE SELECT ON ledger_entries FROM aquadive_auditor");
      const r = await reconcileWith(auditor);
      expect(r).toMatchObject({
        status: "incomplete",
        reason: "insufficient-privilege",
        sqlState: "42501",
        totals: null,
      });
      expect(r.evidence).toMatchObject({ role: "aquadive_auditor", roleVerified: true });
      await db.admin.query("GRANT SELECT ON ledger_entries TO aquadive_auditor"); // 0009's grant
      expect((await reconcileWith(auditor)).status).toBe("consistent");
      // Disposable database only: the migration record no longer matches the pinned checksum.
      await db.admin.query(
        "UPDATE schema_migrations SET sha256 = repeat('0', 64) WHERE version = '0006_p8_9b_ledger'",
      );
      expect(await reconcileWith(auditor)).toMatchObject({
        status: "incomplete",
        reason: "schema-mismatch",
      });
      await db.admin.query(
        "INSERT INTO schema_migrations (version, sha256) VALUES ('0007_unexpected', repeat('1', 64))",
      );
      expect(await reconcileWith(auditor)).toMatchObject({
        status: "incomplete",
        reason: "schema-mismatch",
      });
    } finally {
      await db.drop();
    }
  }, 120_000);
});

describePg("P8-9 D-5: only the auditor role may reconcile (own disposable database)", () => {
  let db: LedgerTestDatabase;
  let auditor: Pool;
  beforeAll(async () => {
    db = await ledgerDatabase();
    await seed(db, 6);
    auditor = db.rolePool("auditor", { max: 2 });
  }, 120_000);
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  it("the auditor reconciles the seeded ledger: consistent, verified role", async () => {
    const r = await reconcileWith(auditor);
    expect(r.status).toBe("consistent");
    expectComplete(r);
  });

  it("aquadive_app, aquadive_app_b, aquadive_reader, aquadive_migrator, aquadive_identity and a superuser are refused (role-unverified); nothing is read", async () => {
    // aquadive_reader formerly stopped later, at the first ledger read (insufficient-privilege);
    // aquadive_app and the superuser formerly reported consistent (R-B).
    await expectRoleRefused(db.rolePool("app", { max: 1 }), "aquadive_app");
    await expectRoleRefused(db.rolePool("appB", { max: 1 }), "aquadive_app_b");
    await expectRoleRefused(db.rolePool("reader", { max: 1 }), "aquadive_reader");
    await expectRoleRefused(db.rolePool("migrator", { max: 1 }), "aquadive_migrator");
    await expectRoleRefused(db.rolePool("identity", { max: 1 }), "aquadive_identity");
    await expectRoleRefused(db.admin, null);
  });

  it("a role mismatch is refused: a superuser session SET ROLE to the auditor; the auditor cannot switch role", async () => {
    // current_user = aquadive_auditor, session_user = the superuser: not the auditor's own login.
    const setRole: ReconcilerPool = {
      async connect() {
        const c = await db.admin.connect();
        await c.query("SET ROLE aquadive_auditor");
        return {
          query: (sql: string, values?: unknown[]) => c.query(sql, values),
          release: () => c.release(true), // never return a switched session to the pool
          on: (e, l) => c.on(e, l),
          off: (e, l) => c.off(e, l),
        };
      },
    };
    const r = await expectRoleRefused(setRole, "aquadive_auditor");
    expect(r.evidence.roleVerified).toBe(false);
    // No membership, so no SET ROLE path out of the auditor (42501).
    for (const target of [
      "aquadive_app",
      "aquadive_app_b",
      "aquadive_reader",
      "aquadive_migrator",
      "aquadive_identity",
    ]) {
      const code = await auditor
        .query(`SET ROLE ${target}`)
        .then(() => "ok")
        .catch((error: { code?: string }) => error.code);
      expect(code, target).toBe("42501");
    }
    expect((await reconcileWith(auditor)).status).toBe("consistent");
  });

  // Each grant is local to this disposable database (never a cluster-wide membership or ownership,
  // which would reach parallel suites); each is revoked again before the next case.
  for (const [what, grant, revoke] of [
    [
      "a posting capability (INSERT on ledger_currencies)",
      "GRANT INSERT ON ledger_currencies TO aquadive_auditor",
      "REVOKE INSERT ON ledger_currencies FROM aquadive_auditor",
    ],
    [
      "a lease renewal / release capability (UPDATE (expires_at) on authority_lease)",
      "GRANT UPDATE (expires_at) ON authority_lease TO aquadive_auditor",
      "REVOKE UPDATE (expires_at) ON authority_lease FROM aquadive_auditor",
    ],
    [
      "a lease acquisition capability (UPDATE on authority_lease)",
      "GRANT UPDATE ON authority_lease TO aquadive_auditor",
      "REVOKE UPDATE ON authority_lease FROM aquadive_auditor",
    ],
    [
      "DELETE on ledger_entries",
      "GRANT DELETE ON ledger_entries TO aquadive_auditor",
      "REVOKE DELETE ON ledger_entries FROM aquadive_auditor",
    ],
    [
      "TRUNCATE on audit_log",
      "GRANT TRUNCATE ON audit_log TO aquadive_auditor",
      "REVOKE TRUNCATE ON audit_log FROM aquadive_auditor",
    ],
    [
      "REFERENCES on a players column",
      "GRANT REFERENCES (id) ON players TO aquadive_auditor",
      "REVOKE REFERENCES (id) ON players FROM aquadive_auditor",
    ],
    [
      "TRIGGER on rounds",
      "GRANT TRIGGER ON rounds TO aquadive_auditor",
      "REVOKE TRIGGER ON rounds FROM aquadive_auditor",
    ],
    [
      "a write granted to PUBLIC",
      "GRANT UPDATE (balance_minor) ON ledger_accounts TO PUBLIC",
      "REVOKE UPDATE (balance_minor) ON ledger_accounts FROM PUBLIC",
    ],
    [
      "EXECUTE on a lease function",
      "GRANT EXECUTE ON FUNCTION lease_transition_guard() TO aquadive_auditor",
      "REVOKE EXECUTE ON FUNCTION lease_transition_guard() FROM aquadive_auditor",
    ],
    [
      "CREATE on schema public",
      "GRANT CREATE ON SCHEMA public TO aquadive_auditor",
      "REVOKE CREATE ON SCHEMA public FROM aquadive_auditor",
    ],
    [
      "TEMPORARY on the database",
      "GRANT TEMPORARY ON DATABASE {db} TO aquadive_auditor",
      "REVOKE TEMPORARY ON DATABASE {db} FROM aquadive_auditor",
    ],
    [
      "CREATE on the database",
      "GRANT CREATE ON DATABASE {db} TO aquadive_auditor",
      "REVOKE CREATE ON DATABASE {db} FROM aquadive_auditor",
    ],
  ] as const) {
    it(`the auditor with ${what} → incomplete (role-unverified); nothing is read`, async () => {
      await db.admin.query(grant.replace("{db}", db.name));
      try {
        await expectRoleRefused(auditor, "aquadive_auditor");
      } finally {
        await db.admin.query(revoke.replace("{db}", db.name));
      }
      expect((await reconcileWith(auditor)).status).toBe("consistent");
    });
  }
});

/** Verifies, on `client`, that it is connected to the disposable database `name` of the private cluster. */
async function assertDisposable(client: PoolClient, name: string): Promise<void> {
  if (!/^aqd_t_[0-9a-f]{12}$/.test(name)) throw new Error("not a disposable test database name");
  const r = await client.query(
    `SELECT current_database() AS db, host(inet_server_addr()) AS addr, inet_server_port() AS port,
            (SELECT system_identifier::text FROM pg_control_system()) AS sysid,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su`,
  );
  const row = r.rows[0] as { db: string; addr: string; port: number; sysid: string; su: boolean };
  const url = new URL(PG_URL);
  if (
    row.db !== name ||
    row.addr !== "127.0.0.1" ||
    String(row.port) !== url.port ||
    row.sysid !== EXPECT_SYSTEM_ID ||
    row.su !== true
  ) {
    throw new Error("disposable database identity check failed: corruption refused");
  }
}

/**
 * One corruption case: a fresh disposable database with a seeded, verified-consistent ledger; the
 * identity check; then `statements` as superuser with triggers (and foreign keys) disabled for this
 * one transaction only; then a reconciliation that must report `expected`.
 */
async function corruption(
  prepare: ((db: LedgerTestDatabase, s: Seeded) => Promise<void>) | null,
  statements: readonly string[],
  expected: readonly DiscrepancyCode[],
): Promise<LedgerReconciliationResult> {
  const db = await ledgerDatabase();
  try {
    const s = await seed(db, 12);
    const reader = db.rolePool("auditor", { max: 1 });
    const clean = await reconcileWith(reader);
    expect(clean.status).toBe("consistent");
    if (prepare !== null) await prepare(db, s);
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      await assertDisposable(client, db.name);
      await client.query("SET LOCAL session_replication_role = replica");
      for (const sql of statements) await client.query(sql);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    const r = await reconcileWith(reader);
    expect(r.status).toBe("discrepancies");
    expectComplete(r);
    for (const c of expected) expect(codes(r), c).toContain(c);
    for (const d of r.discrepancies) {
      expect(d.samples.length).toBeLessThanOrEqual(20);
      expect(d.count).toBeGreaterThan(0n);
    }
    // The report carries no identifier.
    const text = JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/);
    return r;
  } finally {
    await db.drop();
  }
}

const PLAYER_ACCOUNT =
  "(SELECT id FROM ledger_accounts WHERE owner_kind = 'player' ORDER BY id LIMIT 1)";
const FIRST = (kind: string) =>
  `(SELECT seq FROM ledger_transactions WHERE kind = '${kind}' ORDER BY seq LIMIT 1)`;
const SYSTEM = (owner: string, currency = TEST_CURRENCY) =>
  `(SELECT id FROM ledger_accounts WHERE owner_kind = '${owner}' AND currency = '${currency}')`;

describeCorruption(
  "P8-9c-1 corruption detection (own disposable database per case, identity-verified)",
  () => {
    it("an incorrect player projection", async () => {
      await corruption(
        null,
        [
          `UPDATE ledger_accounts SET balance_minor = balance_minor + 1 WHERE id = ${PLAYER_ACCOUNT}`,
        ],
        ["player-balance-mismatch"],
      );
    }, 120_000);

    it("an incorrect ledgerSeq", async () => {
      await corruption(
        null,
        [`UPDATE ledger_accounts SET ledger_seq = ledger_seq + 1000 WHERE id = ${PLAYER_ACCOUNT}`],
        ["player-ledger-seq-mismatch"],
      );
    }, 120_000);

    it("a missing entry and an additional entry", async () => {
      const r = await corruption(
        null,
        [
          `DELETE FROM ledger_entries WHERE tx_seq = ${FIRST("cashout")} AND leg = 2`,
          `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
         VALUES (${FIRST("loss")}, 3, ${SYSTEM("issuance")}, 'XTS', 5)`,
        ],
        ["entry-count-mismatch", "leg-numbering-invalid", "posting-invalid", "currency-unbalanced"],
      );
      expect(r.discrepancies.find((d) => d.code === "entry-count-mismatch")?.count).toBe(2n);
    }, 120_000);

    it("a damaged transaction structure: entry_count, leg numbering, digest", async () => {
      await corruption(
        null,
        [
          `UPDATE ledger_transactions SET entry_count = 4 WHERE seq = ${FIRST("grant")}`,
          `UPDATE ledger_entries SET leg = 7 WHERE tx_seq = ${FIRST("stake")} AND leg = 2`,
          `UPDATE ledger_transactions SET digest = repeat('0', 64) WHERE seq = ${FIRST("void")}`,
        ],
        ["entry-count-mismatch", "leg-numbering-invalid", "digest-mismatch"],
      );
    }, 120_000);

    it("open-stake escrow that differs from the escrow entries", async () => {
      await corruption(
        null,
        [
          `UPDATE ledger_entries SET amount_minor = amount_minor - 1
          WHERE account_id = ${SYSTEM("escrow")}
            AND tx_seq = (SELECT t.seq FROM ledger_transactions t WHERE t.kind = 'stake'
                           AND NOT EXISTS (SELECT 1 FROM ledger_transactions x
                                            WHERE x.bet_id = t.bet_id AND x.kind <> 'stake')
                          ORDER BY t.seq LIMIT 1)`,
        ],
        ["bet-escrow-mismatch", "escrow-total-mismatch", "posting-invalid"],
      );
    }, 120_000);

    it("settled escrow that does not net to zero (balanced, but not the loss rule)", async () => {
      await corruption(
        null,
        [
          `UPDATE ledger_entries SET amount_minor = amount_minor + 5
          WHERE tx_seq = ${FIRST("loss")} AND account_id = ${SYSTEM("escrow")}`,
          `UPDATE ledger_entries SET amount_minor = amount_minor - 5
          WHERE tx_seq = ${FIRST("loss")} AND account_id = ${SYSTEM("house")}`,
        ],
        ["bet-escrow-mismatch", "escrow-total-mismatch", "posting-rule-mismatch"],
      );
    }, 120_000);

    it("incorrect currency and account relationships", async () => {
      await corruption(
        // A second currency, created normally (its trigger makes its three system accounts).
        async (db) => {
          await db.admin.query(
            "INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ('AQD', 2, true)",
          );
        },
        [
          `UPDATE ledger_entries SET currency = 'AQD' WHERE tx_seq = ${FIRST("grant")} AND leg = 1`,
          `DELETE FROM ledger_accounts WHERE id = ${SYSTEM("house", "AQD")}`,
          `UPDATE ledger_accounts SET currency = 'AQD' WHERE id = ${PLAYER_ACCOUNT}`,
        ],
        ["entry-currency-mismatch", "system-account-missing"],
      );
    }, 120_000);

    it("detectable authority epoch inconsistencies: above the lease, below the round, a regression", async () => {
      // The regression stake: a settled stake whose bet is not the bet of FIRST("loss") (re-labelled
      // to epoch 9 below, which would leave that settlement above its stake). Seeding is concurrent,
      // so seq order alone does not keep the two on distinct bets.
      const REGRESSION_STAKE = `(SELECT s.seq FROM ledger_transactions s
                        JOIN ledger_transactions t ON t.bet_id = s.bet_id AND t.kind <> 'stake'
                       WHERE s.kind = 'stake'
                         AND s.bet_id <> (SELECT bet_id FROM ledger_transactions
                                           WHERE seq = ${FIRST("loss")})
                       ORDER BY s.seq LIMIT 1)`;
      await corruption(
        async (db) => {
          await setLease(db.admin, 3n);
          // Pre-mutation: the stake (epoch 1) has exactly one settlement, at epoch 1, on a bet
          // other than the re-labelled loss's; epoch 3 on the stake is then a regression.
          const r = await db.admin.query(
            `SELECT s.authority_epoch::text AS stake_epoch,
                    (SELECT count(*) FROM ledger_transactions t
                      WHERE t.bet_id = s.bet_id AND t.kind <> 'stake')::text AS settlements,
                    (SELECT max(t.authority_epoch) FROM ledger_transactions t
                      WHERE t.bet_id = s.bet_id AND t.kind <> 'stake')::text AS settlement_epoch,
                    (SELECT l.bet_id IS NOT NULL AND l.bet_id <> s.bet_id FROM ledger_transactions l
                      WHERE l.seq = ${FIRST("loss")}) AS distinct_bets
               FROM ledger_transactions s WHERE s.seq = ${REGRESSION_STAKE}`,
          );
          expect(r.rows).toEqual([
            { stake_epoch: "1", settlements: "1", settlement_epoch: "1", distinct_bets: true },
          ]);
        },
        [
          // A stake re-labelled with epoch 3: its settlement (epoch 1) now precedes it in epoch.
          `UPDATE ledger_transactions SET authority_epoch = 3 WHERE seq = ${REGRESSION_STAKE}`,
          // An epoch the lease never reached.
          `UPDATE ledger_transactions SET authority_epoch = 9 WHERE seq = ${FIRST("loss")}`,
          // The second round claims a later admitting epoch than its transactions carry.
          `UPDATE rounds SET authority_epoch = 2
          WHERE round_number = (SELECT max(round_number) FROM ledger_transactions)`,
        ],
        ["epoch-regression", "epoch-above-lease", "epoch-below-round"],
      );
    }, 120_000);

    it("orphaned and missing records: an entry without its transaction, a missing round, an unknown player", async () => {
      const r = await corruption(
        null,
        [
          `DELETE FROM ledger_transactions WHERE seq = ${FIRST("jackpot")}`,
          `DELETE FROM rounds WHERE round_number = (SELECT max(round_number) FROM ledger_transactions)`,
          `DELETE FROM players WHERE id = (SELECT player_id FROM ledger_transactions
                                          WHERE kind = 'grant' ORDER BY seq DESC LIMIT 1)`,
        ],
        ["entry-orphaned", "round-missing", "account-player-unknown", "transaction-player-unknown"],
      );
      const unknown = r.discrepancies.find((d) => d.code === "transaction-player-unknown")!;
      expect(unknown.count).toBeGreaterThan(0n);
      expect(unknown.samples.length).toBeGreaterThan(0);
    }, 120_000);
  },
);
