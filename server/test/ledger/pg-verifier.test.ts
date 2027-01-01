// P8-9 Economy, Checkpoint 2 (first run in Stage B) and Correction B-1 (prepared in its Stage
// A, NOT RUN there): LedgerVerifier, the verifier's schedule and records, and the Authority's signal on
// a real PostgreSQL. Skipped without AQUADIVE_PG_TEST_URL. Every database is
// disposable. Rows are altered only as in pg-reconciler.test.ts: in a database of the test's own, by
// the superuser, after the server and the database were identified (AQUADIVE_PG_EXPECT_SYSTEM_ID;
// without it those cases are skipped). The rules themselves are tested in verification.test.ts.
// The cases of S-2 (two passes, README §39.11) ran first in its Stage B. Those of the two limits of open
// stakes and of the recorded history were written afterwards and ran first in a Stage B of their own.
// The measurements at the end also need AQUADIVE_MEMORY_PROBE=1.
import { randomUUID } from "node:crypto";
import v8 from "node:v8";
import vm from "node:vm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AccountPass } from "../../src/ledger/account-verification";
import { AQC } from "../../src/ledger/economy";
import {
  betKey,
  digestOf,
  grantKey,
  replenishKey,
  type LedgerCommand,
} from "../../src/ledger/keys";
import type { DiscrepancyCode } from "../../src/ledger/reconciliation";
import {
  compareHistory,
  EMPTY_STATE,
  MAX_HISTORICAL_STAKES,
  MAX_OPEN_STAKES,
  startFullCheck,
  summaryOf,
  type VerificationState,
} from "../../src/ledger/verification";
import { LedgerReconciler } from "../../src/persistence/ledger-reconciler";
import {
  LedgerVerifier,
  VERIFIER_STATEMENTS,
  type Verifier,
  type VerifierOptions,
} from "../../src/persistence/ledger-verifier";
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
  verified,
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

interface Outcome {
  state: VerificationState | null;
  codes: string[];
  /** Parts by transaction. */
  parts: number;
}
/** Every part from `from` to `through`: of the transaction pass, or incremental. */
async function partsOf(
  v: LedgerVerifier,
  from: VerificationState,
  through: bigint,
  since = SINCE,
): Promise<Outcome> {
  let state = from;
  for (let parts = 1; ; parts += 1) {
    const r = await v.part(state, through, from.pending === null ? "touched" : "totals", since);
    if (r.status === "discrepancies") {
      return { state: null, codes: r.discrepancies.map((d) => d.code), parts };
    }
    if (r.status !== "consistent") throw new Error(`${r.status} ${r.reason} ${r.sqlState}`);
    state = r.state!;
    if (state.position === through) return { state, codes: [], parts };
  }
}
/** The whole account pass. */
async function accountsOf(v: LedgerVerifier, state: VerificationState) {
  let pass: AccountPass | null = null;
  for (let parts = 1; ; parts += 1) {
    const r = await v.accounts(state, pass);
    const codes = r.discrepancies.map((d) => d.code);
    if (r.pass === null) {
      return { state: r.state, codes, reason: r.reason, evidence: r.evidence, parts };
    }
    pass = r.pass;
  }
}
/** Both passes of a full check up to `through`. */
async function fullTo(v: LedgerVerifier, through: bigint, since = SINCE): Promise<Outcome> {
  const first = await partsOf(v, startFullCheck(), through, since);
  if (first.state === null) return first;
  const { state, codes, reason } = await accountsOf(v, first.state);
  if (reason !== null) throw new Error(reason);
  return { state, codes, parts: first.parts };
}
/** Up to the horizon: a full check, or an incremental one from `from`. */
async function verify(
  v: LedgerVerifier,
  from: VerificationState | null = null,
  since = SINCE,
): Promise<Outcome> {
  const h = await v.horizon();
  if (h.status !== "ok") throw new Error(h.reason);
  return from === null ? fullTo(v, h.horizon, since) : partsOf(v, from, h.horizon, since);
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

/**
 * Seqs `from` …: one XTS transaction of 1 for each bet, as the store writes it: its stake, or its loss.
 * All bets are of one player, who has an account with enough on it.
 */
async function bulkBets(
  db: LedgerTestDatabase,
  from: number,
  kind: "stake" | "loss",
  playerId: string,
  round: bigint,
  bets: readonly string[],
): Promise<void> {
  const digests = bets.map((betId) => {
    const command: LedgerCommand =
      kind === "loss"
        ? { kind, betId }
        : { kind, betId, playerId, currency: TEST_CURRENCY, stakeMinor: 1n, roundNumber: round };
    return digestOf(command);
  });
  const seqs = [from, from + bets.length - 1];
  const system = (owner: string) =>
    `(SELECT id FROM ledger_accounts WHERE owner_kind = '${owner}' AND currency = 'XTS')`;
  const own = `(SELECT id FROM ledger_accounts WHERE player_id = '${playerId}')`;
  const [debit, credit] = kind === "stake" ? [own, "escrow"] : [system("escrow"), "house"];
  await alter(db, [
    [
      `INSERT INTO ledger_transactions (seq, idempotency_key, digest, kind, player_id, currency, bet_id,
                                        round_number, authority_epoch, amount_minor, stake_minor,
                                        entry_count)
       OVERRIDING SYSTEM VALUE
       SELECT $1::bigint - 1 + n, key, digest, $2, $3, 'XTS', bet, $4, 1, 1, 1, 2
         FROM unnest($5::uuid[], $6::text[], $7::text[]) WITH ORDINALITY AS t(bet, key, digest, n)`,
      [from, kind, playerId, `${round}`, bets, bets.map((b) => betKey(kind, b)), digests],
    ],
    [
      `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
       SELECT s, l.leg, l.account, 'XTS', l.amount FROM generate_series($1::bigint, $2::bigint) AS s
        CROSS JOIN (VALUES (1, ${debit}, -1), (2, ${system(credit)}, 1)) AS l(leg, account, amount)`,
      seqs,
    ],
    ...(kind === "stake"
      ? ([
          [
            `UPDATE ledger_accounts SET balance_minor = balance_minor - $1::bigint, ledger_seq = $2::bigint
              WHERE player_id = $3`,
            [bets.length, seqs[1], playerId],
          ],
        ] as [string, unknown[]][])
      : []),
  ]);
}

/**
 * Takes the fixture's evidence away again (helpers/pg-ledger.ts verified, needed by its stakes): the
 * tests of the records begin with none.
 */
const forget = (db: LedgerTestDatabase) =>
  alter(db, [
    `TRUNCATE verification_runs, verification_results, verification_clearances RESTART IDENTITY`,
  ]);

/**
 * A fresh ledger with AQC and XTS activity: settled bets, one open, a replenishment. No verification is
 * on record, so no further stake is possible, unless `staking`.
 */
async function fixture(staking = false) {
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
  if (!staking) await forget(db);
  const reader = db.rolePool("auditor", { max: 1 });
  const verifier = (options: VerifierOptions = {}) => new LedgerVerifier(reader, options);
  return { db, round, players, app, wallet, own, stake, poor, open, reader, verifier };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** An AQC replenishment of `playerId`, who has no account in AQC: every row and balance fits it. */
function unfounded(playerId: string): (string | [string, unknown[]])[] {
  const facts = { playerId, requestId: randomUUID(), currency: AQC, amountMinor: 50_000n };
  const command = { kind: "replenish" as const, ...facts };
  const seq = "(SELECT max(seq) FROM ledger_transactions)";
  const account = (owner: string) =>
    `(SELECT id FROM ledger_accounts WHERE currency = 'AQC' AND ${owner})`;
  return [
    `INSERT INTO ledger_accounts (player_id, currency) VALUES ('${playerId}', 'AQC')`,
    [
      `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency,
                                        authority_epoch, amount_minor, entry_count)
       VALUES ($1, $2, 'grant', $3, 'AQC', 1, 50000, 2)`,
      [replenishKey(playerId, facts.requestId), digestOf(command), playerId],
    ],
    `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
     VALUES (${seq}, 1, ${account("owner_kind = 'issuance'")}, 'AQC', -50000),
            (${seq}, 2, ${account(`player_id = '${playerId}'`)}, 'AQC', 50000)`,
    `UPDATE ledger_accounts SET balance_minor = 50000, ledger_seq = ${seq}
      WHERE player_id = '${playerId}' AND currency = 'AQC'`,
  ];
}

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
      { maxTransactions: 5, pageSize: 5 },
    ]) {
      const r = await verify(f.verifier({ limits }));
      expect(r.codes).toEqual([]);
      expect(summaryOf(r.state!)).toEqual(summaryOf(whole.state!));
    }
    const first = await f.verifier().part(startFullCheck(), whole.state!.position, "totals", SINCE);
    for (const { evidence } of [first, await accountsOf(f.verifier(), first.state!)]) {
      expect(evidence).toMatchObject({
        isolation: "repeatable read",
        readOnly: true,
        roleVerified: true,
        noTransactionId: true,
        rolledBack: true,
      });
    }
  }, 60_000);

  it("the history of every position: a check from the first transaction has the same history there", async () => {
    const end = (await verify(f.verifier())).state!;
    for (let at = 0n; at <= end.position; at += 1n) {
      const once = await fullTo(f.verifier(), at);
      const single = f.verifier({ limits: { maxTransactions: 1 } });
      const { state } = await fullTo(single, at);
      expect([at, compareHistory(state!, summaryOf(once.state!))]).toEqual([at, []]);
      const rest = await verify(f.verifier(), state);
      expect([at, rest.codes]).toEqual([at, []]);
      expect(summaryOf(rest.state!)).toEqual(summaryOf(end));
      const { running, stored } = await totals(f.db, rest.state!);
      expect(running).toEqual(stored);
    }
  }, 60_000);

  it("another role than the auditor verifies nothing", async () => {
    const r = await new LedgerVerifier(f.db.rolePool("app", { max: 1 })).part(
      startFullCheck(),
      1n,
      "totals",
      SINCE,
    );
    expect(r).toMatchObject({ status: "incomplete", reason: "role-unverified", state: null });
  });

  it("writers at work: every incremental check is consistent, and ends where a full one does", async () => {
    const f = await fixture(true);
    try {
      let state = (await verify(f.verifier())).state!;
      const { transactions } = state;
      let working = true;
      let checks = 0;
      let bets = 0n;
      const work = Promise.all(
        f.players.slice(1, 4).flatMap((p) =>
          [1n, 2n].map(async (stakeMinor) => {
            // Until several checks ran beside them, however fast this machine is.
            for (let i = 0; i < 25 || (checks < 3 && i < 2_000); i += 1) {
              bets += 1n;
              const betId = await f.stake(p, stakeMinor);
              ok(
                await f.wallet.settleWin({ ...f.own(p), betId, kind: "cashout", payoutMinor: 3n }),
              );
            }
          }),
        ),
      ).finally(() => (working = false));
      while (working) {
        const r = await verify(f.verifier({ limits: { maxTransactions: 7 } }), state);
        expect(r.codes).toEqual([]);
        state = r.state!; // its running total was compared with PostgreSQL's sum, under writers
        checks += 1;
        // Both passes in many snapshots, under the same writers: they agree, up to the position.
        const both = await fullTo(f.verifier({ limits: { maxTransactions: 9 } }), state.position);
        expect(both.codes).toEqual([]);
        expect(sameHistory(both.state!, state)).toBe(true);
      }
      await work;
      const end = await verify(f.verifier(), state);
      const full = await verify(f.verifier());
      expect([end.codes, full.codes]).toEqual([[], []]);
      expect(sameHistory(full.state!, end.state!)).toBe(true);
      expect(full.state!.transactions).toBe(transactions + 2n * bets);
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
    const check = verify(f.verifier({ settleTimeoutMs: 5_000 }), before);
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
    const f = await fixture(true);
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
        const rest = await verify(f.verifier(), until);
        expect([after, rest.codes]).toEqual([after, codes]);
      }
    } finally {
      await f.db.drop();
    }
  }, 60_000);

  it("a replenishment whose player has an initial grant in another currency only: refused by the wallet, found by every check", async () => {
    const f = await fixture();
    try {
      const target = f.players[4]!; // 7.00 XTS, nothing in AQC
      const wallet = await f.wallet.replenish({ ...f.own(target), requestId: randomUUID() });
      expect(wallet).toMatchObject({ status: "not-eligible", reason: "no-initial-grant" });
      const before = (await verify(f.verifier())).state!;
      await alter(f.db, unfounded(target));
      const wanted = ["replenishment-rule-violation"];
      expect((await new LedgerReconciler(f.reader).run()).discrepancies.map((d) => d.code)).toEqual(
        wanted,
      );
      for (const maxTransactions of [1, 3, 20_000]) {
        const v = f.verifier({ limits: { maxTransactions } });
        expect([maxTransactions, (await verify(v)).codes]).toEqual([maxTransactions, wanted]);
        // The XTS grant in the same part, in an earlier one, and before the verified position.
        for (const from of [EMPTY_STATE, before]) {
          const r = await verify(v, from);
          expect([maxTransactions, `${from.position}`, r.codes]).toEqual([
            ...[maxTransactions, `${from.position}`, wanted],
          ]);
        }
        for (let at = 1n; at < before.position; at += 1n) {
          const { state } = await partsOf(v, EMPTY_STATE, at);
          expect([at, (await verify(f.verifier(), state)).codes]).toEqual([at, wanted]);
        }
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
      const rest = await verify(v(4_000), one.state!);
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
      expect((await verify(f.verifier(), null, economySinceUs!)).codes).toEqual([]);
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
      const run = async () => (await verify(f.verifier(), null, economySinceUs!)).codes;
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
      const before = await fullTo(f.verifier(), BigInt(tx) - 1n);
      const owner = `player_id = '${f.players[2]}'`;
      const cases: [name: string, sql: string, codes: string[]][] = [
        [
          "balance",
          `UPDATE ledger_accounts SET balance_minor = balance_minor + 1 WHERE ${owner}`,
          ["projection-total-mismatch"], // the sum, before any single account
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
        const next = await verify(f.verifier(), before.state!);
        expect([name, next.state]).toEqual([name, null]);
        await alter(f.db, restore);
      }
      expect(sameHistory((await verify(f.verifier())).state!, good)).toBe(true);
    } finally {
      await f.db.drop();
    }
  }, 90_000);
});

describeAltered("against the existing reconciler, on the same database (S-2; superuser)", () => {
  it("a valid ledger and every kind of damage: the same findings, counts and samples", async () => {
    const f = await fixture();
    try {
      // Found by the account pass; everything else by the first one.
      const byAccount: readonly DiscrepancyCode[] = [
        "player-balance-out-of-range",
        "replenishment-rule-violation",
        "player-account-empty",
        "player-balance-mismatch",
        "player-ledger-seq-mismatch",
        "player-account-missing",
      ];
      const reconciler = new LedgerReconciler(f.reader);
      const [a, b] = [f.players[2], f.players[3]];
      const seqOf = (key: string) =>
        `(SELECT seq FROM ledger_transactions WHERE idempotency_key = '${key}')`;
      const loss = "(SELECT seq FROM ledger_transactions WHERE kind = 'loss')";
      const first = `(SELECT min(tx_seq) FROM ledger_entries e JOIN ledger_accounts x ON x.id = e.account_id
                       WHERE x.player_id = '${a}')`;
      const add = (player: string | undefined, by: number) =>
        `UPDATE ledger_accounts SET balance_minor = balance_minor + ${by} WHERE player_id = '${player}'`;
      const forget = (seq: string) => [
        `DELETE FROM ledger_entries WHERE tx_seq = ${seq}`,
        `DELETE FROM ledger_transactions WHERE seq = ${seq}`,
      ];
      const cases: [
        name: string,
        by: "nobody" | "transactions" | "totals" | "accounts",
        (string | [string, unknown[]])[],
      ][] = [
        ["nothing", "nobody", []],
        ["one balance", "totals", [add(a, 1)]],
        ["two balances that cancel out", "accounts", [add(a, 1), add(b, -1)]],
        [
          "stored seq",
          "accounts",
          [`UPDATE ledger_accounts SET ledger_seq = ledger_seq - 1 WHERE player_id = '${a}'`],
        ],
        [
          "digest",
          "transactions",
          [`UPDATE ledger_transactions SET digest = repeat('0', 64) WHERE seq = ${first}`],
        ],
        [
          "amount",
          "transactions",
          [`UPDATE ledger_transactions SET amount_minor = amount_minor + 1 WHERE seq = ${first}`],
        ],
        [
          "entry",
          "transactions",
          [`UPDATE ledger_entries SET amount_minor = amount_minor + 1 WHERE tx_seq = ${first}`],
        ],
        [
          "missing entry",
          "transactions",
          [`DELETE FROM ledger_entries WHERE tx_seq = ${first} AND leg = 1`],
        ],
        // No other key: the constraint ledger_transactions_key_by_kind (0012) binds it to its row.
        [
          "round",
          "transactions",
          ["UPDATE ledger_transactions SET round_number = 999 WHERE kind = 'loss'"],
        ],
        [
          "epoch",
          "transactions",
          [`UPDATE ledger_transactions SET authority_epoch = 2 WHERE seq = ${first}`],
        ],
        // An open one: only the stored balance still shows it.
        ["a stake is gone", "totals", forget(seqOf(betKey("stake", f.open)))],
        // Its bet looks open, and a replenishment came after it.
        ["a loss is gone", "accounts", forget(loss)],
        ["replenished after an XTS grant only", "accounts", unfounded(f.players[4]!)],
        [
          "an account without entries",
          "accounts",
          [
            `INSERT INTO ledger_accounts (player_id, currency, balance_minor, ledger_seq)
             VALUES ('${f.players[7]}', 'AQC', 0, 0)`,
          ],
        ],
      ];
      const tables = ["ledger_accounts", "ledger_transactions", "ledger_entries"];
      await alter(
        f.db,
        tables.map((t) => `CREATE TABLE public.keep_${t} AS TABLE public.${t}`),
      );
      const restore = [
        ...tables.map((t) => `DELETE FROM ${t}`),
        ...tables.map((t) => `INSERT INTO ${t} OVERRIDING SYSTEM VALUE SELECT * FROM keep_${t}`),
      ];
      const h = await f.verifier().horizon();
      if (h.status !== "ok") throw new Error(h.reason);
      for (const [name, by, damage] of cases) {
        await alter(f.db, damage);
        const ref = await reconciler.run();
        const through = h.horizon + 1_000n;
        const v = f.verifier();
        const pass = await v.part(startFullCheck(), through, "totals", SINCE);
        const second = pass.state === null ? null : await v.accounts(pass.state, null);
        const kind = (own: boolean) =>
          ref.discrepancies.filter((d) => byAccount.includes(d.code) === own);
        expect([name, ref.status]).toEqual([
          name,
          by === "nobody" ? "consistent" : "discrepancies",
        ]);
        expect([name, pass.status]).toEqual([
          name,
          by === "transactions" || by === "totals" ? "discrepancies" : "consistent",
        ]);
        if (by === "transactions") {
          // One rule more than the reconciler has: the amount of an initial AQC grant (0012).
          const more = pass.discrepancies.filter((d) => d.code === "initial-grant-violation");
          expect([name, more.length]).toEqual([name, name === "amount" ? 1 : 0]);
          const same = pass.discrepancies.filter((d) => !more.includes(d));
          expect([name, same]).toEqual([name, kind(false)]);
        } else expect([name, kind(false)]).toEqual([name, []]);
        if (by === "totals") {
          // Two sums that differ; which account it is, the reference says.
          expect(pass.discrepancies.map((d) => d.code)).toEqual(["projection-total-mismatch"]);
          expect(kind(true).map((d) => d.code)).toContain("player-balance-mismatch");
        }
        if (by === "accounts") {
          expect([name, second!.status]).toEqual([name, "discrepancies"]);
          expect([name, second!.discrepancies]).toEqual([name, kind(true)]);
        }
        if (by === "nobody") {
          expect([second!.status, second!.state!.transactions]).toEqual([
            "consistent",
            ref.counted!.transactions,
          ]);
        }
        await alter(f.db, restore);
      }
    } finally {
      await f.db.drop();
    }
  }, 90_000);
});

describeAltered("the limits of open stakes (S-2 D3; superuser, a database of its own)", () => {
  it("below, at and above 16,384 at the horizon: none is left out; an excess in settled history, exactly where a part ends, stops nothing", async () => {
    const db = await ledgerDatabase();
    try {
      await setLease(db.admin, 1n);
      const round = await addRound(db.admin, 1n);
      const reader = db.rolePool("auditor", { max: 1 });
      const v = new LedgerVerifier(reader);
      // 3,614 other transactions, so that the excess is at seq 20,000: where a part of 20,000 ends.
      const before = 20_000 - (MAX_OPEN_STAKES + 1) - 1;
      await bulk(db, 1, before + 1);
      const owner = (
        await db.admin.query(
          "SELECT player_id::text AS id FROM ledger_accounts WHERE owner_kind = 'player' AND ledger_seq = $1",
          [before + 1],
        )
      ).rows[0].id as string;
      const rich = 100_000n;
      const digest = digestOf({
        ...{ kind: "grant", playerId: owner, currency: TEST_CURRENCY, amountMinor: rich },
      });
      await alter(db, [
        [
          "UPDATE ledger_transactions SET amount_minor = $1, digest = $2 WHERE seq = $3",
          [`${rich}`, digest, before + 1],
        ],
        [
          "UPDATE ledger_entries SET amount_minor = sign(amount_minor) * $1::bigint WHERE tx_seq = $2",
          [`${rich}`, before + 1],
        ],
        ["UPDATE ledger_accounts SET balance_minor = $1 WHERE player_id = $2", [`${rich}`, owner]],
      ]);
      const bets: string[] = [];
      let last = before + 1;
      const stakes = async (n: number) => {
        const more = Array.from({ length: n }, () => randomUUID());
        await bulkBets(db, last + 1, "stake", owner, round, more);
        bets.push(...more);
        last += n;
      };
      const horizon = async () => {
        const h = await v.horizon();
        if (h.status !== "ok") throw new Error(h.reason);
        return h.horizon;
      };
      const first = await verify(v);
      expect(first.codes).toEqual([]);
      const open = (s: VerificationState) => s.carries.get(TEST_CURRENCY)!.openBets;

      await stakes(MAX_OPEN_STAKES - 1);
      for (const n of [MAX_OPEN_STAKES - 1, MAX_OPEN_STAKES]) {
        if (bets.length < n) await stakes(1);
        for (const from of [null, first.state]) {
          const r = await verify(v, from);
          expect([n, r.codes, open(r.state!).size]).toEqual([n, [], n]);
          expect(bets.every((b) => open(r.state!).has(b))).toBe(true);
        }
      }
      const atLimit = (await verify(v)).state!;

      await stakes(1);
      expect(last).toBe(20_000);
      const refused = { status: "incomplete", reason: "open-stake-limit", state: null };
      const full = await v.part(startFullCheck(), await horizon(), "totals", SINCE);
      expect(full).toMatchObject({ ...refused, discrepancies: [] });
      const next = await v.part(first.state!, await horizon(), "touched", SINCE);
      expect(next).toMatchObject({ ...refused, discrepancies: [] });

      // Everything is settled, and nothing is open any more.
      await bulkBets(db, last + 1, "loss", owner, round, bets);
      const end = await horizon();
      expect(end).toBe(BigInt(last + bets.length));
      // From before the excess, an incremental part that ends after it is consistent …
      const rest = await verify(v, atLimit);
      expect([rest.codes, open(rest.state!).size]).toEqual([[], 0]);
      // … and so is a full check whose parts end elsewhere, …
      const other = await verify(
        new LedgerVerifier(reader, { limits: { maxTransactions: 15_000 } }),
      );
      expect([other.codes, open(other.state!).size]).toEqual([[], 0]);
      expect(sameHistory(other.state!, rest.state!)).toBe(true);
      // … and with the default size, where a part ends in the middle of the excess.
      const middle = await v.part(startFullCheck(), end, "totals", SINCE);
      expect([middle.status, middle.state!.position, open(middle.state!).size]).toEqual([
        ...["consistent", 20_000n, MAX_OPEN_STAKES + 1],
      ]);
      const again = await verify(v);
      expect([again.codes, open(again.state!).size]).toEqual([[], 0]);
      expect(sameHistory(again.state!, rest.state!)).toBe(true);
      // The limit there is the other one.
      const lower = new LedgerVerifier(reader, { maxHistoricalStakes: MAX_OPEN_STAKES });
      expect(await lower.part(startFullCheck(), end, "totals", SINCE)).toMatchObject({
        ...{ ...refused, reason: "open-stake-memory-limit", discrepancies: [] },
      });
    } finally {
      await db.drop();
    }
  }, 300_000);
});

describeAltered("the two passes on a larger ledger (S-2; superuser, a database of its own)", () => {
  let db: LedgerTestDatabase;
  beforeAll(async () => {
    db = await ledgerDatabase();
    await setLease(db.admin, 1n);
    await bulk(db, 1, 20_000);
    await db.admin.query("ANALYZE");
  }, 120_000);
  afterAll(async () => {
    await db?.drop();
  });

  it("every statement that reads by account uses its index, and none scans a whole table", async () => {
    const reader = db.rolePool("auditor", { max: 1 });
    const accounts = (
      await db.admin.query(
        `SELECT id::text AS id, player_id::text AS player, currency FROM ledger_accounts
          WHERE owner_kind = 'player' ORDER BY player_id LIMIT 500`,
      )
    ).rows as { id: string; player: string; currency: string }[];
    const ids = accounts.map((a) => a.id);
    const zeros = ids.map(() => "0");
    const middle = accounts[250]!;
    const cases: [keyof typeof VERIFIER_STATEMENTS, unknown[], string][] = [
      [
        "accountPage",
        [middle.player, middle.currency, middle.id, 500],
        "ledger_accounts_player_uq",
      ],
      [
        "transactionsByAccount",
        [accounts.map((a) => a.player), accounts.map((a) => a.currency), zeros, "20000", 500],
        "ledger_transactions_account_idx",
      ],
      ["entriesByAccount", [ids, zeros, ids.map(() => "20000"), 500], "ledger_entries_account_idx"],
      // Of few accounts: for 500 of only 20,000 one scan is cheaper, and PostgreSQL may choose it. (With
      // 40,000 accounts and 120,000 transactions it chose the index for 500 as well: README §39.11.)
      ["openings", [ids.slice(0, 25), "19999"], "ledger_entries_account_idx"],
      // Of the last seq only: by seq is as good as by account.
      ["tails", [ids.slice(0, 25), "19999"], "ledger_entries_"],
    ];
    for (const [name, values, index] of cases) {
      const sql = `EXPLAIN (FORMAT JSON) ${VERIFIER_STATEMENTS[name]}`;
      const plan = JSON.stringify((await reader.query(sql, values)).rows);
      expect(plan, name).toContain(`"Index Name":"${index}`);
      expect(plan, name).not.toContain('"Seq Scan"');
    }
  }, 60_000);

  it("an account whose history is longer than a part, and pages smaller than the part, give the same state", async () => {
    const reader = db.rolePool("auditor", { max: 1 });
    const whole = await verify(new LedgerVerifier(reader));
    const parts = await verify(
      new LedgerVerifier(reader, { limits: { maxTransactions: 3_000, pageSize: 250 } }),
    );
    expect([whole.codes, parts.codes]).toEqual([[], []]);
    expect(summaryOf(parts.state!)).toEqual(summaryOf(whole.state!));
  }, 60_000);
});

describeAltered("the passes disagree (S-2 D2; superuser, a database of their own)", () => {
  /** `change` runs once, between the two passes of the first full check. */
  const between = (
    v: LedgerVerifier,
    change: () => Promise<void>,
    history: Verifier["history"],
  ): Verifier => {
    let done = false;
    return {
      history,
      horizon: () => v.horizon(),
      part: (...args) => v.part(...args),
      accounts: async (...args) => {
        if (!done) await change();
        done = true;
        return v.accounts(...args);
      },
    };
  };
  const shift = (f: Fixture, by: string) =>
    alter(f.db, [
      `UPDATE ledger_transactions SET created_at = created_at ${by} interval '1 second' WHERE seq = 1`,
    ]);
  const run = (f: Fixture, change: () => Promise<void>, history?: Verifier["history"]) => {
    const v = f.verifier();
    const recorder = new PgVerificationRecorder(f.db.rolePool("verifier", { max: 1 }));
    const verifier = between(v, change, history ?? ((...args) => v.history(...args)));
    return new ReconciliationMonitor(verifier, recorder, 1n, { tickMs: 20 });
  };
  const results = async (f: Fixture) =>
    (await onRecord(f.db)).map((r) => [r.kind, r.code ?? r.reason ?? r.outcome]);
  const admitted = async (f: Fixture) => {
    const { discrepancyOpen } = await readAdmissionRecords(f.db.rolePool("app", { max: 1 }), 1n);
    return !discrepancyOpen;
  };
  /** The newest consistent full run clears each open discrepancy, if the database lets it. */
  const clearAll = async (f: Fixture) => {
    const recovery = f.db.rolePool("recovery", { max: 1 });
    const { open, newestFull } = await openDiscrepancies(recovery);
    expect(newestFull!.outcome).toBe("consistent");
    const out: string[] = [];
    for (const d of open) {
      const clearance = { ...d, cleanRun: newestFull!.run, approval: "TEST-APPROVAL-3" };
      out.push((await clearDiscrepancy(recovery, clearance)).status);
    }
    return out;
  };

  it("history rewritten between them, with nothing on record: a permanent stop, which no restart and no clearance ends", async () => {
    const f = await fixture();
    try {
      const monitor = run(f, () => shift(f, "+"));
      await monitor.start();
      expect([monitor.found, await results(f)]).toEqual([
        true,
        [
          ["full", "pass-disagreement"],
          ["full", "history-chain-mismatch"],
        ],
      ]);
      await monitor.close();
      await shift(f, "-"); // even the original history does not make it clearable (D-3)
      await verifierOn(f.db, 1n).monitor.start();
      expect(await clearAll(f)).toEqual(["cleared", "refused"]);
      expect(await admitted(f)).toBe(false);
    } finally {
      await f.db.drop();
    }
  }, 60_000);

  it("a stored balance was changed as well, so the account pass has a finding: the rewritten history is on record too", async () => {
    const f = await fixture();
    try {
      const monitor = run(f, async () => {
        await shift(f, "+");
        await alter(f.db, [
          [
            `UPDATE ledger_accounts SET balance_minor = balance_minor + CASE player_id WHEN $1 THEN 1 ELSE -1 END
              WHERE player_id IN ($1, $2)`,
            [f.players[2], f.players[3]],
          ],
        ]);
      });
      await monitor.start();
      expect(await results(f)).toEqual([
        ["full", "player-balance-mismatch"],
        ["full", "history-chain-mismatch"],
      ]);
    } finally {
      await f.db.drop();
    }
  }, 60_000);

  it("only a passing difference: no permanent record, but no restart opens again before it is cleared", async () => {
    const f = await fixture();
    try {
      const v = f.verifier();
      let restored = false;
      const monitor = run(
        f,
        () => shift(f, "+"),
        async (...args) => {
          if (!restored) await shift(f, "-");
          restored = true;
          return v.history(...args);
        },
      );
      await monitor.start();
      expect(await results(f)).toEqual([
        ["full", "pass-disagreement"],
        ["full", "history-unchanged"],
      ]);
      await verifierOn(f.db, 1n).monitor.start();
      expect((await results(f)).slice(2)).toEqual([
        ["full", "consistent"],
        ["incremental", "consistent"],
      ]);
      expect(await admitted(f)).toBe(false);
      expect(await clearAll(f)).toEqual(["cleared"]);
      expect(await admitted(f)).toBe(true);
    } finally {
      await f.db.drop();
    }
  }, 60_000);

  /** The verifier dies after its finding is on record, before it could read the history again. */
  const killed = async (f: Fixture) => {
    const lost = { status: "unavailable", reason: "connection-lost", sqlState: null } as const;
    const monitor = run(
      f,
      () => shift(f, "+"),
      async () => lost,
    );
    await monitor.start();
    monitor.stop();
    expect(await results(f)).toEqual([
      ["full", "pass-disagreement"],
      ["full", null],
    ]);
  };
  const last = async (f: Fixture) => (await results(f)).at(-1);

  it("the verifier dies before it could read the history again: the next one compares it with the record: rewritten, for good", async () => {
    const f = await fixture();
    try {
      await killed(f);
      await verifierOn(f.db, 1n).monitor.start(); // the changed history, valid in itself
      expect(await last(f)).toEqual(["full", "history-chain-mismatch"]);
      await shift(f, "-");
      await verifierOn(f.db, 1n).monitor.start();
      expect(await last(f)).toEqual(["incremental", "consistent"]);
      expect(await clearAll(f)).toEqual(["cleared", "refused"]);
      expect(await admitted(f)).toBe(false);
    } finally {
      await f.db.drop();
    }
  }, 60_000);

  it("… unchanged: consistent, but nothing is cleared by itself; the owner can", async () => {
    const f = await fixture();
    try {
      await killed(f);
      await shift(f, "-");
      await verifierOn(f.db, 1n).monitor.start();
      expect(await last(f)).toEqual(["incremental", "consistent"]);
      expect(await admitted(f)).toBe(false);
      expect(await clearAll(f)).toEqual(["cleared"]);
      expect(await admitted(f)).toBe(true);
    } finally {
      await f.db.drop();
    }
  }, 60_000);

  it("… shortened: for good; a record that was changed: no check is complete", async () => {
    const f = await fixture();
    try {
      await killed(f);
      const findings = (
        await f.db.admin.query("SELECT findings FROM verification_results ORDER BY id LIMIT 1")
      ).rows[0].findings as { samples: string[] }[];
      const put = (value: unknown) =>
        alter(f.db, [
          [
            "UPDATE verification_results SET findings = $1::jsonb WHERE id = (SELECT min(id) FROM verification_results)",
            [JSON.stringify(value)],
          ],
        ]);
      const changed = structuredClone(findings);
      changed[1]!.samples[2] = changed[1]!.samples[2] === "1" ? "2" : "1";
      for (const value of [changed, findings.slice(0, 1)]) {
        await put(value);
        await verifierOn(f.db, 1n).monitor.start();
        expect(await last(f)).toEqual(["full", "recorded-history-malformed"]);
      }
      await put(findings);
      await alter(f.db, [
        "DELETE FROM ledger_entries WHERE tx_seq = (SELECT max(seq) FROM ledger_transactions)",
        "DELETE FROM ledger_transactions WHERE seq = (SELECT max(seq) FROM ledger_transactions)",
      ]);
      await verifierOn(f.db, 1n).monitor.start();
      expect(await last(f)).toEqual(["full", "cursor-ledger-mismatch"]);
      expect(await admitted(f)).toBe(false);
    } finally {
      await f.db.drop();
    }
  }, 60_000);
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
    // The first one still counts until this one ends, in its own turns.
    await until(() => monitor.stats().fullChecks === 2 && admission.mayOpenRound());
    expect((await onRecord(f.db)).filter((r) => r.outcome === null)).toEqual([]);
  }, 60_000);

  it("the connection is lost during the account pass: incomplete, no finding, no round; the next full check opens again (S-2)", async () => {
    const { c, options } = clock();
    let cuts = 0;
    // Only the account pass begins with a page of accounts.
    const onPage: VerifierOptions["onPage"] = async (e) => {
      if (cuts > 0 || e.table !== "accounts" || e.page !== 1) return;
      cuts += 1;
      await f.db.admin.query("SELECT pg_terminate_backend($1::integer)", [e.backendPid]);
      await sleep(50);
    };
    const { monitor, events } = start(1n, options, { onPage });
    await monitor.start();
    expect([cuts, monitor.found, monitor.stats().position]).toEqual([1, false, null]);
    expect(monitor.unconfirmed).not.toBeNull(); // the next check must find what the first pass read
    expect(events).toMatchObject([{ type: "unavailable", check: "full" }]);
    const [lost] = await onRecord(f.db);
    expect(lost).toMatchObject({ kind: "full", outcome: "incomplete", code: null });
    expect(["57P01", "connection-lost", "query"]).toContain(lost!.reason);
    const { admission, reason } = signal(1n);
    await until(() => reason() === "full-check-incomplete");
    c.ahead += 60_000;
    await until(() => admission.mayOpenRound());
    expect([monitor.unconfirmed, cuts]).toEqual([null, 1]);
    expect((await onRecord(f.db)).map((r) => r.outcome)).toEqual([
      "incomplete",
      "consistent",
      "consistent",
    ]);
  }, 60_000);

  it("more open stakes than the limit: on record as incomplete, no round; below it again: allowed (S-2 D3)", async () => {
    const { c, options } = clock();
    await verified(f.db.admin);
    const second = await f.stake(f.players[3]!, 5n); // with the fixture's own: two
    await forget(f.db);
    const { monitor } = start(1n, options, { maxOpenStakes: 1 });
    await monitor.start();
    const { admission, reason } = signal(1n);
    await until(() => reason() === "full-check-incomplete");
    expect((await onRecord(f.db)).at(-1)).toMatchObject({ reason: "open-stake-limit" });
    ok(await f.wallet.settleLoss({ ...f.own(f.players[3]!), betId: second }));
    c.ahead += 60_000;
    await until(() => admission.mayOpenRound());
    expect(monitor.found).toBe(false);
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

const describeMemory = process.env.AQUADIVE_MEMORY_PROBE === "1" ? describeAltered : describe.skip;
describeMemory(
  "measurement: the memory of a full check at the historical limit of open stakes",
  () => {
    it("131,072 open exactly where a part ends: passes once they are settled; 20,000 more within the next part are refused", async () => {
      v8.setFlagsFromString("--expose-gc");
      const gc = vm.runInNewContext("gc") as () => void;
      const db = await ledgerDatabase();
      try {
        await setLease(db.admin, 1n);
        const round = await addRound(db.admin, 1n);
        const v = new LedgerVerifier(db.rolePool("auditor", { max: 1 }));
        // Seven parts of 20,000: at the end of the seventh exactly the limit is open.
        const boundary = 140_000;
        const others = boundary - MAX_HISTORICAL_STAKES;
        await bulk(db, 1, others);
        const { rows } = await db.admin.query(
          "SELECT player_id::text AS id FROM ledger_accounts WHERE owner_kind = 'player' AND ledger_seq = $1",
          [others],
        );
        const owner = rows[0].id as string;
        const rich = 1_000_000n;
        const digest = digestOf({
          ...{ kind: "grant", playerId: owner, currency: TEST_CURRENCY, amountMinor: rich },
        });
        await alter(db, [
          [
            "UPDATE ledger_transactions SET amount_minor = $1, digest = $2 WHERE seq = $3",
            [`${rich}`, digest, others],
          ],
          [
            "UPDATE ledger_entries SET amount_minor = sign(amount_minor) * $1::bigint WHERE tx_seq = $2",
            [`${rich}`, others],
          ],
          [
            "UPDATE ledger_accounts SET balance_minor = $1 WHERE player_id = $2",
            [`${rich}`, owner],
          ],
        ]);
        const write = async (kind: "stake" | "loss", from: number, bets: readonly string[]) => {
          for (let i = 0; i < bets.length; i += 10_000) {
            await bulkBets(db, from + i, kind, owner, round, bets.slice(i, i + 10_000));
          }
        };
        const bets = Array.from({ length: MAX_HISTORICAL_STAKES }, () => randomUUID());
        await write("stake", others + 1, bets);
        const more = 20_000;
        await write(
          "stake",
          boundary + 1,
          Array.from({ length: more }, () => randomUUID()),
        );
        await db.admin.query("ANALYZE");

        const mib = (bytes: number) => Math.round(bytes / 1_048_576);
        gc();
        const before = process.memoryUsage().heapUsed;
        const at = BigInt(boundary);
        let state = startFullCheck();
        while (state.position < at) state = (await v.part(state, at, "none", SINCE)).state!;
        const open = (s: VerificationState) => s.carries.get(TEST_CURRENCY)!.openBets.size;
        expect(open(state)).toBe(MAX_HISTORICAL_STAKES);
        gc();
        const kept = process.memoryUsage().heapUsed - before;
        const beyond = await v.part(state, at + BigInt(more), "none", SINCE);
        expect([beyond.reason, beyond.state, open(beyond.limited!)]).toEqual([
          ...["open-stake-memory-limit", null, MAX_HISTORICAL_STAKES + more],
        ]);
        // maxRSS (KiB) is the whole process's, with what made the fixture: an upper bound.
        const refusedRss = mib(process.resourceUsage().maxRSS * 1_024);

        // The 20,000 are taken away again, and everything is settled instead.
        await alter(db, [
          ["DELETE FROM ledger_entries WHERE tx_seq > $1", [boundary]],
          ["DELETE FROM ledger_transactions WHERE seq > $1", [boundary]],
          [
            "UPDATE ledger_accounts SET balance_minor = balance_minor + $1::bigint, ledger_seq = $2 WHERE player_id = $3",
            [more, boundary, owner],
          ],
        ]);
        await write("loss", boundary + 1, bets);
        const began = performance.now();
        const whole = await verify(v);
        expect([whole.codes, open(whole.state!)]).toEqual([[], 0]);
        console.log(
          JSON.stringify({
            ...{ openStakes: MAX_HISTORICAL_STAKES, keptMiB: mib(kept), refusedRss },
            maxRssMiB: mib(process.resourceUsage().maxRSS * 1_024),
            fullCheckMs: Math.round(performance.now() - began),
          }),
        );
      } finally {
        await db.drop();
      }
    }, 600_000);
  },
);

describeMemory("measurement: the memory of a full check by number of accounts (S-2)", () => {
  it("what is kept between two parts stays the same from 5,000 to 40,000 accounts", async () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;
    const db = await ledgerDatabase();
    const measured: Record<string, number>[] = [];
    try {
      await setLease(db.admin, 1n);
      const reader = db.rolePool("auditor", { max: 1 });
      let accounts = 0;
      for (const target of [5_000, 10_000, 20_000, 40_000]) {
        await bulk(db, accounts + 1, target - accounts);
        accounts = target;
        await db.admin.query("ANALYZE");
        let [peak, kept] = [0, 0];
        const onPage = () => void (peak = Math.max(peak, process.memoryUsage().heapUsed));
        const v = new LedgerVerifier(reader, { limits: { maxTransactions: 2_000 }, onPage });
        const held = () => {
          gc();
          kept = Math.max(kept, process.memoryUsage().heapUsed - before);
        };
        gc();
        const before = process.memoryUsage().heapUsed;
        const began = performance.now();
        let state = startFullCheck();
        while (state.position < BigInt(target)) {
          state = (await v.part(state, BigInt(target), "totals", SINCE)).state!;
          held();
        }
        let verified: VerificationState | null = null;
        for (let pass: AccountPass | null = null; verified === null;) {
          const r = await v.accounts(state, pass);
          expect(r.status).toBe("consistent");
          [pass, verified] = [r.pass, r.state];
          held();
        }
        measured.push({
          accounts,
          keptKiB: Math.round(kept / 1_024),
          peakKiB: Math.round((peak - before) / 1_024),
          ms: Math.round(performance.now() - began),
        });
      }
      console.log(JSON.stringify(measured));
      // Every balance in memory would be several MiB more at 40,000 accounts.
      expect(measured.at(-1)!.keptKiB! - measured[0]!.keptKiB!).toBeLessThan(1_024);
    } finally {
      await db.drop();
    }
  }, 240_000);
});
