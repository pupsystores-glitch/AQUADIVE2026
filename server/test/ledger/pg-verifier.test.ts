// P8-9 Economy, Checkpoint 2 (first run in Stage B) and Correction B-1 (prepared in its Stage
// A, NOT RUN there): LedgerVerifier, the verifier's schedule and records, and the Authority's signal on
// a real PostgreSQL. Skipped without AQUADIVE_PG_TEST_URL. Every database is
// disposable. Rows are altered only as in pg-reconciler.test.ts: in a database of the test's own, by
// the superuser, after the server and the database were identified (AQUADIVE_PG_EXPECT_SYSTEM_ID;
// without it those cases are skipped). The rules themselves are tested in verification.test.ts.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AQC } from "../../src/ledger/economy";
import { digestOf, grantKey, replenishKey } from "../../src/ledger/keys";
import {
  compareHistory,
  EMPTY_STATE,
  summaryOf,
  type VerificationState,
} from "../../src/ledger/verification";
import { LedgerVerifier, type VerifierOptions } from "../../src/persistence/ledger-verifier";
import { PgLedgerStore, type LedgerPool } from "../../src/persistence/ledger-store";
import {
  ReconciliationMonitor,
  type ReconciliationEvent,
  type ReconciliationMonitorOptions,
} from "../../src/persistence/reconciliation-monitor";
import {
  VerificationAdmission,
  type AdmissionOptions,
} from "../../src/persistence/verification-admission";
import {
  clearDiscrepancy,
  openDiscrepancies,
  PgVerificationRecorder,
  readAdmissionRecords,
} from "../../src/persistence/verification-records";
import { AquaCoinWallet } from "../../src/settlement/internal-ledger-wallet";
import { describePg, PG_URL, sleep } from "../helpers/pg";
import {
  addPlayers,
  addRound,
  ledgerDatabase,
  setLease,
  TEST_CURRENCY,
  type LedgerTestDatabase,
} from "../helpers/pg-ledger";

const EXPECT_SYSTEM_ID = process.env.AQUADIVE_PG_EXPECT_SYSTEM_ID ?? "";
const describeAltered = PG_URL && /^[0-9]{1,20}$/.test(EXPECT_SYSTEM_ID) ? describe : describe.skip;

/** Every initial AQC grant is judged: these databases have no historical one. */
const SINCE = 0n;

/** Two checks have the same history in every field of a summary. */
const sameHistory = (a: VerificationState, b: VerificationState) =>
  compareHistory(a, summaryOf(b)).length === 0;

/** The running totals of a state, and PostgreSQL's own sums over all stored player balances. */
async function totals(db: LedgerTestDatabase, state: VerificationState) {
  const r = await db.admin.query(
    `SELECT currency, sum(balance_minor)::text AS total FROM ledger_accounts
      WHERE owner_kind = 'player' GROUP BY currency ORDER BY currency`,
  );
  return {
    running: [...state.carries].map(([c, x]) => [c, `${x.playersTotal}`]).sort(),
    stored: r.rows.map((x: { currency: string; total: string }) => [x.currency, x.total]),
  };
}

const ok = (r: { status: string }) => {
  if (r.status !== "ok") throw new Error(`fixture: ${r.status}`);
};

/** Runs `statements` as the superuser with triggers and foreign keys off, in the test's own database. */
async function alter(
  db: LedgerTestDatabase,
  statements: readonly (string | [string, unknown[]])[],
): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `SELECT current_database() AS name, host(inet_server_addr()) AS addr,
              inet_server_port()::text AS port,
              (SELECT system_identifier::text FROM pg_control_system()) AS system`,
    );
    const { port } = new URL(PG_URL);
    expect(db.name).toMatch(/^aqd_t_[0-9a-f]{12}$/);
    if (
      JSON.stringify(r.rows[0]) !==
      JSON.stringify({ name: db.name, addr: "127.0.0.1", port, system: EXPECT_SYSTEM_ID })
    ) {
      throw new Error("not the disposable database: nothing is altered");
    }
    await client.query("SET LOCAL session_replication_role = replica");
    for (const s of statements) {
      if (typeof s === "string") await client.query(s);
      else await client.query(...s);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Every part up to the horizon. */
async function verify(
  v: LedgerVerifier,
  from: VerificationState = EMPTY_STATE,
  compare: "touched" | "all" = "all",
  since = SINCE,
) {
  const h = await v.horizon();
  if (h.status !== "ok") throw new Error(h.reason);
  let state = from;
  for (let parts = 1; ; parts += 1) {
    const r = await v.part(state, h.horizon, compare, since);
    if (r.status === "discrepancies") {
      return { state: null, codes: r.discrepancies.map((d) => d.code), parts };
    }
    if (r.status !== "consistent") throw new Error(`${r.status} ${r.reason} ${r.sqlState}`);
    state = r.state!;
    if (state.position === h.horizon) return { state, codes: [], parts };
  }
}

/** Seqs `from` … `from + n - 1`: one XTS grant of 5 each, to a player of its own, as the store writes it. */
async function bulk(db: LedgerTestDatabase, from: number, n: number): Promise<void> {
  const ids = Array.from({ length: n }, () => randomUUID());
  const digests = ids.map((playerId) =>
    digestOf({ kind: "grant", playerId, currency: TEST_CURRENCY, amountMinor: 5n }),
  );
  const seq = `${from - 1} + n`;
  await alter(db, [
    ["INSERT INTO players (id, kind) SELECT unnest($1::uuid[]), 'guest'", [ids]],
    [
      `INSERT INTO ledger_transactions (seq, idempotency_key, digest, kind, player_id, currency,
                                        authority_epoch, amount_minor, entry_count)
       OVERRIDING SYSTEM VALUE
       SELECT ${seq}, key, digest, 'grant', player, 'XTS', 1, 5, 2
         FROM unnest($1::uuid[], $2::text[], $3::text[]) WITH ORDINALITY AS t(player, key, digest, n)`,
      [ids, ids.map(grantKey), digests],
    ],
    [
      `INSERT INTO ledger_accounts (id, player_id, currency, balance_minor, ledger_seq)
       OVERRIDING SYSTEM VALUE
       SELECT (SELECT max(id) FROM ledger_accounts) + n, player, 'XTS', 5, ${seq}
         FROM unnest($1::uuid[]) WITH ORDINALITY AS t(player, n)`,
      [ids],
    ],
    `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
     SELECT a.ledger_seq, l.leg, CASE l.leg WHEN 1 THEN i.id ELSE a.id END, 'XTS', l.amount
       FROM ledger_accounts a
       CROSS JOIN (VALUES (1, -5), (2, 5)) AS l(leg, amount)
       CROSS JOIN (SELECT id FROM ledger_accounts
                    WHERE owner_kind = 'issuance' AND currency = 'XTS') AS i
      WHERE a.owner_kind = 'player' AND a.ledger_seq >= ${from}`,
  ]);
}

/** A fresh ledger with AQC and XTS activity: settled bets, one open, a replenishment. */
async function fixture() {
  const db = await ledgerDatabase();
  await setLease(db.admin, 1n);
  const round = await addRound(db.admin, 1n);
  const players = await addPlayers(db.admin, 8);
  const app = db.rolePool("app", { max: 8 });
  const wallet = new AquaCoinWallet(new PgLedgerStore(app));
  const own = (playerId: string, currency: string = AQC) => ({
    playerId,
    currency,
    authorityEpoch: 1n,
  });
  const stake = async (playerId: string, stakeMinor: bigint, currency: string = AQC) => {
    const betId = randomUUID();
    ok(
      await wallet.reserveStake({
        ...own(playerId, currency),
        betId,
        stakeMinor,
        roundNumber: round,
      }),
    );
    return betId;
  };
  for (const p of players.slice(0, 4)) ok(await wallet.grantInitial(own(p)));
  ok(await wallet.grant({ ...own(players[4]!, TEST_CURRENCY), amountMinor: 700n }));
  const poor = players[0]!;
  ok(await wallet.settleLoss({ ...own(poor), betId: await stake(poor, 100_000n) }));
  ok(await wallet.replenish({ ...own(poor), requestId: randomUUID() }));
  const open = await stake(players[1]!, 400n);
  const winner = await stake(players[2]!, 50n);
  ok(
    await wallet.settleWin({
      ...own(players[2]!),
      betId: winner,
      kind: "cashout",
      payoutMinor: 90n,
    }),
  );
  const reader = db.rolePool("auditor", { max: 1 });
  const verifier = (options: VerifierOptions = {}) => new LedgerVerifier(reader, options);
  return { db, round, players, app, wallet, own, stake, poor, open, reader, verifier };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

describePg("LedgerVerifier on PostgreSQL (aquadive_auditor, READ ONLY)", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  }, 60_000);
  afterAll(async () => {
    await f?.db.drop();
  });

  it("parts of any size and page reach the same state; every part is verified read-only", async () => {
    const whole = await verify(f.verifier());
    expect(whole.codes).toEqual([]);
    expect(whole.state!.carries.get(AQC)!.openBets.has(f.open)).toBe(true);
    for (const limits of [
      { maxTransactions: 1 },
      { maxTransactions: 3, pageSize: 2 },
      { pageSize: 1 },
    ]) {
      const r = await verify(f.verifier({ limits }));
      expect(r.codes).toEqual([]);
      expect(summaryOf(r.state!)).toEqual(summaryOf(whole.state!));
    }
    const part = await f.verifier().part(EMPTY_STATE, whole.state!.position, "all", SINCE);
    expect(part.evidence).toMatchObject({
      isolation: "repeatable read",
      readOnly: true,
      roleVerified: true,
      noTransactionId: true,
      rolledBack: true,
    });
  }, 60_000);

  it("the history of every position: a check from the first transaction has the same history there", async () => {
    const end = (await verify(f.verifier())).state!;
    for (let at = 0n; at <= end.position; at += 1n) {
      const once = await f.verifier().part(EMPTY_STATE, at, "all", SINCE);
      let state = EMPTY_STATE;
      const single = f.verifier({ limits: { maxTransactions: 1 } });
      while (state.position < at) state = (await single.part(state, at, "none", SINCE)).state!;
      expect([at, compareHistory(state, summaryOf(once.state!))]).toEqual([at, []]);
      const rest = await verify(f.verifier(), state, "touched");
      expect([at, rest.codes]).toEqual([at, []]);
      expect(summaryOf(rest.state!)).toEqual(summaryOf(end));
      const { running, stored } = await totals(f.db, rest.state!);
      expect(running).toEqual(stored);
    }
  }, 60_000);

  it("another role than the auditor verifies nothing", async () => {
    const r = await new LedgerVerifier(f.db.rolePool("app", { max: 1 })).part(
      EMPTY_STATE,
      1n,
      "all",
      SINCE,
    );
    expect(r).toMatchObject({ status: "incomplete", reason: "role-unverified", state: null });
  });

  it("writers at work: every incremental check is consistent, and ends where a full one does", async () => {
    const f = await fixture();
    try {
      let state = (await verify(f.verifier())).state!;
      const { transactions } = state;
      let working = true;
      const work = Promise.all(
        f.players.slice(1, 4).flatMap((p) =>
          [1n, 2n].map(async (stakeMinor) => {
            for (let i = 0; i < 25; i += 1) {
              const betId = await f.stake(p, stakeMinor);
              ok(
                await f.wallet.settleWin({ ...f.own(p), betId, kind: "cashout", payoutMinor: 3n }),
              );
            }
          }),
        ),
      ).finally(() => (working = false));
      let checks = 0;
      while (working) {
        const r = await verify(f.verifier({ limits: { maxTransactions: 7 } }), state, "touched");
        expect(r.codes).toEqual([]);
        state = r.state!; // its running total was compared with PostgreSQL's sum, under writers
        checks += 1;
      }
      await work;
      const end = await verify(f.verifier(), state, "touched");
      const full = await verify(f.verifier());
      expect([end.codes, full.codes]).toEqual([[], []]);
      expect(sameHistory(full.state!, end.state!)).toBe(true);
      expect(full.state!.transactions).toBe(transactions + 300n);
      const { running, stored } = await totals(f.db, end.state!);
      expect(running).toEqual(stored);
      expect((await totals(f.db, full.state!)).running).toEqual(stored);
      expect(checks).toBeGreaterThan(2);
    } finally {
      await f.db.drop();
    }
  }, 60_000);

  it("a transaction with a lower seq that commits late is waited for and examined", async () => {
    const before = (await verify(f.verifier())).state!;
    // A store whose COMMIT waits: its transaction has its seq and holds the write lock.
    let commit = () => {};
    const gate = new Promise<void>((r) => (commit = r));
    let waiting = () => {};
    const reached = new Promise<void>((r) => (waiting = r));
    const slow: LedgerPool = {
      query: (text, values) => f.app.query(text, values),
      connect: async () => {
        const c = await f.app.connect();
        return {
          query: async (text, values) => {
            if (text === "COMMIT") {
              waiting();
              await gate;
            }
            return c.query(text, values);
          },
          release: (destroy) => c.release(destroy),
          on: (e, l) => c.on(e, l),
          off: (e, l) => c.off(e, l),
        };
      },
    };
    const late = new AquaCoinWallet(new PgLedgerStore(slow)).grantInitial(f.own(f.players[5]!));
    await reached;
    ok(await f.wallet.grantInitial(f.own(f.players[6]!))); // a higher seq, visible first
    // While it runs there is no horizon …
    expect(await f.verifier({ settleTimeoutMs: 200 }).horizon()).toMatchObject({
      status: "incomplete",
      reason: "writers-unsettled",
    });
    // … and a check that is waiting goes on once it ended.
    const check = verify(f.verifier({ settleTimeoutMs: 5_000 }), before, "touched");
    await sleep(200);
    commit();
    ok(await late);
    const r = await check;
    expect(r.codes).toEqual([]);
    expect(r.state!.transactions).toBe(before.transactions + 2n);
    expect(sameHistory((await verify(f.verifier())).state!, r.state!)).toBe(true);
  }, 30_000);
});

describeAltered("altered ledgers (superuser, triggers off, a database of their own)", () => {
  it("24 hours to the microsecond, in one part and across two", async () => {
    const f = await fixture();
    try {
      // A second replenishment, written as the store would, but at a chosen time.
      ok(await f.wallet.settleLoss({ ...f.own(f.poor), betId: await f.stake(f.poor, 50_000n) }));
      const until = (await verify(f.verifier())).state!;
      const requestId = randomUUID();
      const command = {
        kind: "replenish" as const,
        playerId: f.poor,
        requestId,
        currency: AQC,
        amountMinor: 50_000n,
      };
      const account = (owner: string) =>
        `(SELECT id FROM ledger_accounts WHERE owner_kind = '${owner}' AND currency = 'AQC'
            AND player_id IS NOT DISTINCT FROM ${owner === "player" ? `'${f.poor}'::uuid` : "NULL"})`;
      const seq = "(SELECT max(seq) FROM ledger_transactions)";
      await alter(f.db, [
        [
          `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency,
                                            authority_epoch, amount_minor, entry_count)
           VALUES ($1, $2, 'grant', $3, 'AQC', 1, 50000, 2)`,
          [replenishKey(f.poor, requestId), digestOf(command), f.poor],
        ],
        `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
         VALUES (${seq}, 1, ${account("issuance")}, 'AQC', -50000),
                (${seq}, 2, ${account("player")}, 'AQC', 50000)`,
        `UPDATE ledger_accounts SET balance_minor = balance_minor + 50000, ledger_seq = ${seq}
          WHERE id = ${account("player")}`,
      ]);
      for (const [after, codes] of [
        ["24 hours", []],
        ["23:59:59.999999", ["replenishment-rule-violation"]],
        ["24:00:00.000001", []],
      ] as const) {
        await alter(f.db, [
          [
            `UPDATE ledger_transactions SET created_at = $2::interval +
               (SELECT created_at FROM ledger_transactions
                 WHERE player_id = $1 AND idempotency_key LIKE 'grant:%:replenish:%'
                 ORDER BY seq LIMIT 1)
              WHERE seq = ${seq}`,
            [f.poor, after],
          ],
        ]);
        expect([after, (await verify(f.verifier())).codes]).toEqual([after, codes]);
        const rest = await verify(f.verifier(), until, "touched");
        expect([after, rest.codes]).toEqual([after, codes]);
      }
    } finally {
      await f.db.drop();
    }
  }, 60_000);

  it("more than 20,000 valid transactions, with the default limits, without a stop", async () => {
    const db = await ledgerDatabase();
    try {
      await setLease(db.admin, 1n); // the epoch the grants name
      await bulk(db, 1, 20_050);
      const r = await verify(new LedgerVerifier(db.rolePool("auditor", { max: 1 })));
      expect(r).toMatchObject({ codes: [], parts: 2 });
      expect(r.state!.transactions).toBe(20_050n);
    } finally {
      await db.drop();
    }
  }, 120_000);

  it("exactly 20,000, and exact multiples of a part: the last part compares every stored balance", async () => {
    const db = await ledgerDatabase();
    try {
      await setLease(db.admin, 1n);
      await bulk(db, 1, 20_000);
      const reader = db.rolePool("auditor", { max: 1 });
      const v = (maxTransactions?: number) =>
        new LedgerVerifier(reader, maxTransactions ? { limits: { maxTransactions } } : {});
      const one = await verify(v());
      expect(one).toMatchObject({ codes: [], parts: 1 });
      const four = await verify(v(5_000));
      expect(four).toMatchObject({ codes: [], parts: 4 });
      expect(sameHistory(one.state!, four.state!)).toBe(true);
      // Two balances changed by opposite amounts: the sums agree, only the comparison shows it.
      const swap = (delta: number) =>
        alter(db, [
          [
            `UPDATE ledger_accounts SET balance_minor = balance_minor +
               CASE ledger_seq WHEN 7 THEN $1::bigint ELSE -$1::bigint END
              WHERE owner_kind = 'player' AND ledger_seq IN (7, 19999)`,
            [delta],
          ],
        ]);
      await swap(1);
      expect(await verify(v())).toMatchObject({ codes: ["player-balance-mismatch"], parts: 1 });
      expect(await verify(v(5_000))).toMatchObject({
        codes: ["player-balance-mismatch"],
        parts: 4,
      });
      await swap(-1);
      // 20,000 more: incremental over exact parts, and two full parts, reach the same history.
      await bulk(db, 20_001, 20_000);
      const rest = await verify(v(4_000), one.state!, "touched");
      expect(rest).toMatchObject({ codes: [], parts: 5 });
      const full = await verify(v());
      expect(full).toMatchObject({ codes: [], parts: 2 });
      expect(sameHistory(full.state!, rest.state!)).toBe(true);
      expect(full.state!.transactions).toBe(40_000n);
    } finally {
      await db.drop();
    }
  }, 180_000);

  it("a wrong initial AQC grant is found; a historical one, from before migration 0012, is kept", async () => {
    const f = await fixture();
    try {
      const target = f.players[3]!;
      const recorder = new PgVerificationRecorder(f.db.rolePool("verifier", { max: 1 }));
      const { economySinceUs } = await recorder.basis();
      const applied = await f.db.admin.query(
        `SELECT (extract(epoch FROM applied_at) * 1000000)::bigint::text AS us
           FROM schema_migrations WHERE version = '0012_p8_9_economy'`,
      );
      expect(`${economySinceUs}`).toBe(applied.rows[0].us);
      expect((await verify(f.verifier(), EMPTY_STATE, "all", economySinceUs!)).codes).toEqual([]);
      // As if the store and 0012's trigger had let 500 through: everything else is right.
      const seq = `(SELECT seq FROM ledger_transactions WHERE idempotency_key = 'grant:${target}:initial')`;
      const digest = digestOf({
        kind: "grant",
        playerId: target,
        currency: AQC,
        amountMinor: 500n,
      });
      await alter(f.db, [
        [
          `UPDATE ledger_transactions SET amount_minor = 500, digest = $1 WHERE seq = ${seq}`,
          [digest],
        ],
        `UPDATE ledger_entries SET amount_minor = sign(amount_minor) * 500 WHERE tx_seq = ${seq}`,
        `UPDATE ledger_accounts SET balance_minor = 500 WHERE player_id = '${target}'`,
      ]);
      const at = (offset: string) =>
        alter(f.db, [`UPDATE ledger_transactions SET created_at = ${offset} WHERE seq = ${seq}`]);
      const applied0012 =
        "(SELECT applied_at FROM schema_migrations WHERE version = '0012_p8_9_economy')";
      const run = async () =>
        (await verify(f.verifier(), EMPTY_STATE, "all", economySinceUs!)).codes;
      expect(await run()).toEqual(["initial-grant-violation"]);
      await at(applied0012);
      expect(await run()).toEqual(["initial-grant-violation"]);
      await at(`${applied0012} - interval '1 microsecond'`);
      expect(await run()).toEqual([]);
    } finally {
      await f.db.drop();
    }
  }, 60_000);

  it("a changed balance, amount, digest, entry, key or a missing row: found by the full check, and not passed by the incremental one", async () => {
    const f = await fixture();
    try {
      const good = (await verify(f.verifier())).state!;
      const tx = (await f.db.admin.query("SELECT max(seq)::text AS s FROM ledger_transactions"))
        .rows[0].s as string;
      const before = await f.verifier().part(EMPTY_STATE, BigInt(tx) - 1n, "none", SINCE);
      const owner = `player_id = '${f.players[2]}'`;
      const cases: [name: string, sql: string, codes: string[]][] = [
        [
          "balance",
          `UPDATE ledger_accounts SET balance_minor = balance_minor + 1 WHERE ${owner}`,
          ["player-balance-mismatch", "projection-total-mismatch"],
        ],
        [
          "ledger_seq",
          `UPDATE ledger_accounts SET ledger_seq = ledger_seq - 1 WHERE ${owner}`,
          ["player-ledger-seq-mismatch"],
        ],
        [
          "amount",
          `UPDATE ledger_transactions SET amount_minor = amount_minor + 1 WHERE seq = ${tx}`,
          ["digest-mismatch", "posting-rule-mismatch"],
        ],
        [
          "digest",
          `UPDATE ledger_transactions SET digest = repeat('0', 64) WHERE seq = ${tx}`,
          ["digest-mismatch"],
        ],
        [
          "entry",
          `UPDATE ledger_entries SET amount_minor = amount_minor + 1 WHERE tx_seq = ${tx} AND leg = 1`,
          ["posting-invalid", "posting-rule-mismatch"],
        ],
        [
          "missing entry",
          `DELETE FROM ledger_entries WHERE tx_seq = ${tx} AND leg = 1`,
          ["entry-count-mismatch"],
        ],
      ];
      const keep = (t: string) => `CREATE TABLE public.keep_${t} AS TABLE public.${t}`;
      const tables = ["ledger_accounts", "ledger_transactions", "ledger_entries"];
      await alter(f.db, tables.map(keep));
      const restore = [
        ...tables.map((t) => `DELETE FROM ${t}`),
        ...tables.map((t) => `INSERT INTO ${t} OVERRIDING SYSTEM VALUE SELECT * FROM keep_${t}`),
      ];
      for (const [name, sql, codes] of cases) {
        await alter(f.db, [sql]);
        const full = await verify(f.verifier());
        expect([name, full.state]).toEqual([name, null]);
        for (const c of codes)
          expect([name, full.codes]).toEqual([name, expect.arrayContaining([c])]);
        const next = await verify(f.verifier(), before.state!, "touched");
        expect([name, next.state]).toEqual([name, null]);
        await alter(f.db, restore);
      }
      expect(sameHistory((await verify(f.verifier())).state!, good)).toBe(true);
    } finally {
      await f.db.drop();
    }
  }, 90_000);
});

/** One start of the verifier: its own instance, its own two logins. */
function verifierOn(
  db: LedgerTestDatabase,
  epoch: bigint,
  options: ReconciliationMonitorOptions = {},
  verifier: VerifierOptions = {},
) {
  const recorder = new PgVerificationRecorder(db.rolePool("verifier", { max: 1 }));
  const reader = new LedgerVerifier(db.rolePool("auditor", { max: 1 }), verifier);
  const monitor = new ReconciliationMonitor(reader, recorder, epoch, { tickMs: 20, ...options });
  const events: ReconciliationEvent[] = [];
  monitor.subscribe((e) => events.push(e));
  return { recorder, monitor, events, types: () => events.map((e) => e.type) };
}
/** Every run on record with its result, oldest first. */
const onRecord = async (db: LedgerTestDatabase) =>
  (
    await db.admin.query(
      `SELECT v.kind, v.authority_epoch::text AS epoch, r.outcome, r.ledger_position::text AS position,
              r.reason, r.findings -> 0 ->> 'code' AS code
         FROM verification_runs v LEFT JOIN verification_results r ON r.run_id = v.id ORDER BY v.id`,
    )
  ).rows as {
    kind: string;
    epoch: string;
    outcome: string | null;
    position: string | null;
    reason: string | null;
    code: string | null;
  }[];
const until = async (what: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await what()) return;
  throw new Error("not reached in time");
};
/** Clocks that a test moves ahead; everything else runs in real time. */
const clock = () => {
  const c = { ahead: 0 };
  const options = {
    now: () => performance.now() + c.ahead,
    wallNow: () => Date.now() + c.ahead,
  };
  return { c, options };
};

describePg("the verifier's schedule and the Authority's signal on PostgreSQL (B-1)", () => {
  let f: Fixture;
  const cleanups: (() => void)[] = [];
  beforeEach(async () => {
    f = await fixture();
  }, 60_000);
  afterEach(async () => {
    for (const stop of cleanups.splice(0)) stop();
    await f?.db.drop();
  });
  const start = (
    epoch: bigint,
    options: ReconciliationMonitorOptions = {},
    verifier: VerifierOptions = {},
  ) => {
    const made = verifierOn(f.db, epoch, options, verifier);
    cleanups.push(() => made.monitor.stop());
    return made;
  };
  /** An Authority's signal; the lease itself is authority-e2e.test.ts's. */
  const signal = (epoch: bigint, options: AdmissionOptions = {}) => {
    const pool = f.db.rolePool("app", { max: 1 });
    const admission = new VerificationAdmission(
      (e) => readAdmissionRecords(pool, e),
      { epoch, canPublish: () => true },
      { tickMs: 20, readEveryMs: 100, ...options },
    );
    cleanups.push(() => admission.stop());
    admission.start();
    return { admission, reason: () => admission.stats().reason };
  };
  const cutter = () => {
    const state = { cut: false };
    const onPage: VerifierOptions["onPage"] = async (e) => {
      if (state.cut && e.table === "entries") {
        await f.db.admin.query("SELECT pg_terminate_backend($1::integer)", [e.backendPid]);
        await sleep(50);
      }
    };
    return { state, onPage };
  };

  it("no round before both checks of this epoch are on record; a new epoch or a restarted verifier starts over", async () => {
    const { admission, reason } = signal(1n);
    await sleep(300);
    expect(reason()).toBe("not-verified");
    const first = start(1n);
    await first.monitor.start();
    expect(await admission.settled()).toBe(true);
    expect(await onRecord(f.db)).toMatchObject([
      { kind: "full", epoch: "1", outcome: "consistent" },
      { kind: "incremental", epoch: "1", outcome: "consistent" },
    ]);
    first.monitor.stop();
    ok(await f.wallet.grantInitial(f.own(f.players[7]!)));
    const second = start(1n);
    await second.monitor.start();
    const [before, , after] = await onRecord(f.db);
    expect(BigInt(after!.position!)).toBeGreaterThan(BigInt(before!.position!));
    await until(() => admission.mayOpenRound());

    await setLease(f.db.admin, 2n);
    const next = signal(2n);
    await sleep(300);
    expect(next.reason()).toBe("not-verified");
    // The old epoch's verifier can begin nothing any more.
    await expect(second.recorder.begin("incremental", 1n)).rejects.toMatchObject({ code: "AQ050" });
    await start(2n).monitor.start();
    expect(await next.admission.settled()).toBe(true);
  }, 60_000);

  it("a writer that does not end: incomplete after 5 seconds, no round; then it recovers", async () => {
    const { c, options } = clock();
    const { monitor, events } = start(1n, options);
    await monitor.start();
    const { admission, reason } = signal(1n);
    await until(() => admission.mayOpenRound());
    const { position } = monitor.stats();
    const writer = await f.db.admin.connect();
    try {
      await writer.query("BEGIN");
      // Else the server ends this idle session itself, 2 s after its last statement (the default of
      // persistence/db.ts), and the check, which waits 5 s, would see the writer end.
      await writer.query("SET LOCAL idle_in_transaction_session_timeout = 0");
      await writer.query("LOCK TABLE ledger_transactions IN ROW EXCLUSIVE MODE"); // as an INSERT does
      const began = Date.now();
      c.ahead += 60_000;
      await until(() => !admission.mayOpenRound());
      expect(Date.now() - began).toBeGreaterThanOrEqual(4_900);
      expect([reason(), monitor.stats().position]).toEqual(["check-incomplete", position]);
      expect(events.at(-1)).toMatchObject({ check: "incremental", detail: "writers-unsettled" });
      expect((await onRecord(f.db)).at(-1)).toMatchObject({ reason: "writers-unsettled" });
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
    c.ahead += 60_000;
    await until(() => admission.mayOpenRound());
  }, 60_000);

  it("a check whose connection is lost is on record as incomplete; a full one starts again from the first transaction", async () => {
    const { state, onPage } = cutter();
    const { c, options } = clock();
    state.cut = true;
    const { monitor } = start(1n, { ...options, fullEveryMs: 200_000 }, { onPage });
    await monitor.start();
    const { admission, reason } = signal(1n);
    await until(() => reason() === "full-check-incomplete");
    expect(monitor.stats()).toMatchObject({ position: null, fullChecks: 0 });
    state.cut = false;
    c.ahead += 60_000;
    await until(() => admission.mayOpenRound());
    state.cut = true; // the later full check, in the background
    c.ahead += 200_000;
    await until(() => ["check-incomplete", "full-check-incomplete"].includes(reason() ?? ""));
    state.cut = false;
    c.ahead += 60_000;
    await until(() => admission.mayOpenRound());
    expect(monitor.stats().fullChecks).toBe(2);
    expect((await onRecord(f.db)).filter((r) => r.outcome === null)).toEqual([]);
  }, 60_000);

  it("records that cannot be read: no round at once; the verifier goes on; readable again: allowed", async () => {
    const { monitor } = start(1n);
    await monitor.start();
    const { admission, reason } = signal(1n);
    await until(() => admission.mayOpenRound());
    await f.db.admin.query("REVOKE SELECT ON verification_clearances FROM aquadive_app");
    await until(() => !admission.mayOpenRound());
    expect(reason()).toBe("records-unavailable");
    await f.db.admin.query("GRANT SELECT ON verification_clearances TO aquadive_app");
    await until(() => admission.mayOpenRound());
  }, 60_000);

  it("the age comes from the database: evidence that began 180 s ago is none, for a new process too", async () => {
    await start(1n).monitor.start();
    const { admission } = signal(1n, { maxAgeMs: 1_500 });
    await until(() => admission.mayOpenRound());
    await until(() => !admission.mayOpenRound());
    expect(admission.stats().reason).toBe("evidence-expired");
    const again = signal(1n, { maxAgeMs: 1_500 });
    await sleep(500);
    expect(again.reason()).toBe("evidence-expired");
  }, 60_000);

  it("the Authority's two slots read the same records", async () => {
    await start(1n).monitor.start();
    const read = (role: "app" | "appB") =>
      readAdmissionRecords(f.db.rolePool(role, { max: 1 }), 1n);
    const [a, b] = [await read("app"), await read("appB")];
    const ids = (r: typeof a) => [...r.full, ...r.incremental].map((x) => [x.run, x.outcome]);
    expect(ids(a)).toEqual(ids(b));
    expect(ids(a)).toHaveLength(2);
  }, 60_000);
});

describeAltered("a damaged ledger (superuser, rows altered)", () => {
  it("found → recorded → no round, for good; each record needs its own clearance after a consistent full run", async () => {
    const f = await fixture();
    const cleanups: (() => void)[] = [];
    const start = async (epoch = 1n) => {
      const made = verifierOn(f.db, epoch, { intervalMs: 300 });
      cleanups.push(() => made.monitor.stop());
      await made.monitor.start();
      return made;
    };
    const signal = () => {
      const pool = f.db.rolePool("app", { max: 1 });
      const admission = new VerificationAdmission(
        (e) => readAdmissionRecords(pool, e),
        { epoch: 1n, canPublish: () => true },
        { tickMs: 20, readEveryMs: 100 },
      );
      cleanups.push(() => admission.stop());
      admission.start();
      return admission;
    };
    const setBalance = (delta: number) =>
      alter(f.db, [
        [
          "UPDATE ledger_accounts SET balance_minor = balance_minor + $2::bigint WHERE player_id = $1",
          [f.players[3], delta],
        ],
      ]);
    try {
      const first = await start();
      const admission = signal();
      expect(await admission.settled()).toBe(true);
      await setBalance(1); // nobody touched the account: the sum shows it
      await until(() => !admission.mayOpenRound());
      expect(admission.stats().reason).toBe("discrepancy");
      await first.monitor.close();
      await expect(first.recorder.begin("full", 1n)).rejects.toMatchObject({ code: "AQ050" });
      const second = await start(); // found again by the full check: another record
      expect(second.monitor.found).toBe(true);

      const recovery = f.db.rolePool("recovery", { max: 1 });
      let { open, newestFull } = await openDiscrepancies(recovery);
      expect(open).toHaveLength(2);
      for (const p of f.players) expect(JSON.stringify(open)).not.toContain(p);
      const clear = (i: number, cleanRun: string) =>
        clearDiscrepancy(recovery, { ...open[i]!, cleanRun, approval: "TEST-APPROVAL-1" });
      const refused = { status: "refused", reason: "rule" };
      expect(newestFull!.outcome).toBe("discrepancy");
      expect(await clear(0, newestFull!.run)).toEqual(refused);
      expect(await clear(0, "1")).toEqual(refused); // consistent, but from before it was found

      await setBalance(-1);
      const third = await start();
      expect(third.monitor.found).toBe(false);
      const closed = signal();
      expect(await closed.settled()).toBe(false); // right again, but not cleared
      ({ open, newestFull } = await openDiscrepancies(recovery));
      expect(newestFull!.outcome).toBe("consistent");
      expect(
        await clearDiscrepancy(recovery, {
          ...open[0]!,
          fingerprint: "0".repeat(64),
          cleanRun: newestFull!.run,
          approval: "TEST-APPROVAL-1",
        }),
      ).toEqual(refused);
      expect((await clear(0, newestFull!.run)).status).toBe("cleared");
      expect(await clear(0, newestFull!.run)).toEqual({
        status: "refused",
        reason: "already-cleared",
      });
      expect(await signal().settled()).toBe(false); // the other one is still open
      expect((await clear(1, newestFull!.run)).status).toBe("cleared");
      expect(await signal().settled()).toBe(true);
      expect(admission.mayOpenRound()).toBe(false); // final for the process that saw it
      expect(closed.mayOpenRound()).toBe(false);
    } finally {
      for (const stop of cleanups) stop();
      await f.db.drop();
    }
  }, 60_000);

  it("a restart behind a stale record: exactly 20,000 and more than 20,000 changed accounts; rewritten history is found, and can never be cleared (D-3)", async () => {
    const db = await ledgerDatabase();
    try {
      await setLease(db.admin, 1n);
      await bulk(db, 1, 10);
      const start = async () => {
        const made = verifierOn(db, 1n);
        await made.monitor.start();
        const told = [...made.types()];
        await made.monitor.close();
        return { ...made, told };
      };
      expect((await start()).told).toEqual(["consistent", "consistent"]);
      let last = 10;
      for (const changed of [20_000, 20_001]) {
        await bulk(db, last + 1, changed);
        last += changed;
        const r = await start();
        expect([changed, r.told, r.monitor.stats().position]).toEqual([
          changed,
          ["consistent", "consistent"],
          `${last}`,
        ]);
      }
      // More than 20,000 changed again, and one row from before the trusted position was changed too:
      // every rule still holds, so only the comparison at that position shows it.
      await bulk(db, last + 1, 20_001);
      const shift = (by: string) =>
        alter(db, [
          `UPDATE ledger_transactions SET created_at = created_at ${by} interval '1 second' WHERE seq = 3`,
        ]);
      await shift("+");
      const found = await start();
      expect(found.told).toEqual(["discrepancy", "recorded"]);
      expect((await onRecord(db)).at(-1)).toMatchObject({ code: "history-chain-mismatch" });
      // Even the original history, verified completely, does not make it clearable.
      await shift("-");
      expect((await start()).told).toEqual(["consistent", "consistent"]);
      const recovery = db.rolePool("recovery", { max: 1 });
      const { open, newestFull } = await openDiscrepancies(recovery);
      expect([open.length, newestFull!.outcome]).toEqual([1, "consistent"]);
      expect(
        await clearDiscrepancy(recovery, {
          ...open[0]!,
          cleanRun: newestFull!.run,
          approval: "TEST-APPROVAL-2",
        }),
      ).toEqual({ status: "refused", reason: "rule" });
    } finally {
      await db.drop();
    }
  }, 240_000);
});
