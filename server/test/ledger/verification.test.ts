// P8-9 Economy, Checkpoint 2: verification part by part, WITHOUT PostgreSQL. The rows come from real
// wallet activity on the in-memory oracle. ledger/verification.ts is pure; LedgerVerifier runs over a
// fake connection that answers each of its statements from those rows. The fake is a model of the
// statements, NOT database evidence: that is pg-verifier.test.ts.
import { describe, expect, it } from "vitest";
import { AQC } from "../../src/ledger/economy";
import { digestOf, keyOf, type LedgerCommand } from "../../src/ledger/keys";
import { withWrites } from "../../src/ledger/reconcile";
import { accountKey } from "../../src/ledger/types";
import {
  startAccounts,
  verifyAccounts,
  type AccountPass,
  type AccountSlice,
} from "../../src/ledger/account-verification";
import {
  compareHistory,
  EMPTY_STATE,
  fingerprintOf,
  HISTORY_START,
  type HistorySummary,
  MAX_HISTORICAL_STAKES,
  MAX_OPEN_STAKES,
  sameHistoryAt,
  startFullCheck,
  summaryOf,
  type VerificationState,
} from "../../src/ledger/verification";
import {
  AUDITOR_ROLE,
  EXPECTED_MIGRATIONS,
  RECONCILER_LIMITS,
  RECONCILER_STATEMENTS,
  type ReconcilerPool,
} from "../../src/persistence/ledger-reconciler";
import {
  LedgerVerifier,
  VERIFIER_STATEMENTS as SQL,
  type VerifierOptions,
} from "../../src/persistence/ledger-verifier";
import { AquaCoinWallet } from "../../src/settlement/internal-ledger-wallet";
import { MemoryLedgerStore } from "../helpers/memory-ledger-store";

/** Two checks have the same history in every field of a summary. */
const sameHistory = (a: VerificationState, b: VerificationState) =>
  compareHistory(a, summaryOf(b)).length === 0;
type Row = Record<string, unknown>;
const id = (prefix: string, n: number) =>
  `0190a0b0-0000-7000-8000-${prefix}${n.toString(16).padStart(12 - prefix.length, "0")}`;
const player = (n: number) => id("a", n);
const bet = (n: number) => id("b", n);
const request = (n: number) => id("c", n);
const DAY_US = 86_400_000_000n;
/** The economy's rules since the beginning: every initial AQC grant is judged. */
const SINCE = 0n;
const big = (v: unknown) => BigInt(v as string);

/** A ledger as rows, and what is visible and running in it. */
class FakeLedger {
  accounts: Row[] = [];
  transactions: Row[] = [];
  entries: Row[] = [];
  /** Successive answers to "who is writing"; then nobody. */
  writers: string[][] = [];
  /** Runs once, right after the highest seq was read. */
  afterHighest: (() => void) | null = null;
  readonly sent: string[] = [];
  failOn: string | null = null;

  constructor(store: MemoryLedgerStore, currencies = [AQC, "XTS"]) {
    const snap = store.timedSnapshot();
    const ids = new Map<string, string>();
    let next = 1;
    this.currencies = currencies.map((code) => ({
      code,
      minor_exponent: "2",
      is_play_money: true,
    }));
    const system = { player_id: null, balance_minor: null, ledger_seq: null };
    for (const currency of currencies) {
      for (const owner_kind of ["house", "escrow", "issuance"]) {
        ids.set(`${owner_kind}:${currency}`, `${next}`);
        this.accounts.push({ ...system, id: `${next++}`, owner_kind, currency });
      }
    }
    for (const a of snap.playerAccounts) {
      const { playerId, currency } = a;
      ids.set(accountKey({ owner: "player", playerId, currency }), `${next}`);
      this.accounts.push({
        id: `${next++}`,
        owner_kind: "player",
        player_id: playerId,
        currency,
        balance_minor: `${a.balanceMinor}`,
        ledger_seq: `${a.ledgerSeq}`,
      });
    }
    const text = (v: bigint | null) => (v === null ? null : `${v}`);
    for (const t of snap.transactions) {
      this.transactions.push({
        seq: `${t.seq}`,
        key: t.key,
        digest: t.digest,
        kind: t.kind,
        player_id: t.playerId,
        currency: t.currency,
        bet_id: t.betId,
        round_number: text(t.roundNumber),
        authority_epoch: text(t.authorityEpoch),
        amount_minor: `${t.amountMinor}`,
        stake_minor: text(t.stakeMinor),
        entry_count: `${t.entries.length}`,
        created_us: `${snap.createdAtUs.get(t.seq)!}`,
      });
      t.entries.forEach((e, i) =>
        this.entries.push({
          tx_seq: `${t.seq}`,
          leg: `${i + 1}`,
          account_id: ids.get(accountKey(e.account))!,
          currency: e.currency,
          amount_minor: `${e.amountMinor}`,
        }),
      );
    }
  }
  readonly currencies: Row[];

  tx(key: string): Row {
    return this.transactions.find((t) => t.key === key)!;
  }
  account(playerId: string, currency = AQC): Row {
    return this.accounts.find((a) => a.player_id === playerId && a.currency === currency)!;
  }
  /** Sets the balances and seqs PostgreSQL would store for the visible entries. */
  project(): this {
    for (const a of this.accounts.filter((x) => x.owner_kind === "player")) {
      const own = this.entries.filter((e) => e.account_id === a.id);
      a.balance_minor = `${own.reduce((n, e) => n + big(e.amount_minor), 0n)}`;
      a.ledger_seq = own.length === 0 ? "0" : (own.at(-1)!.tx_seq as string);
    }
    return this;
  }

  private sums(ids: unknown, within: (seq: bigint) => boolean): Row[] {
    return (ids as string[]).flatMap((x) => {
      const own = this.entries.filter((e) => e.account_id === x && within(big(e.tx_seq)));
      const amount = own.reduce((n, e) => n + big(e.amount_minor), 0n);
      return own.length === 0 ? [] : [{ id: x, amount: `${amount}`, last_seq: own.at(-1)!.tx_seq }];
    });
  }

  private answer(sql: string, v: unknown[]): Row[] {
    const [, settings, verify, role, schema, , currencies, , , , rounds, lease] =
      RECONCILER_STATEMENTS;
    const list = (x: unknown) => new Set(x as string[]);
    const upTo = (t: Row, max: unknown) => big(t.seq) <= big(max);
    switch (sql) {
      case settings:
        return [{}];
      case verify:
        return [
          {
            isolation: "repeatable read",
            read_only: "on",
            statement_timeout: `${RECONCILER_LIMITS.statementTimeoutMs}`,
            lock_timeout: `${RECONCILER_LIMITS.lockTimeoutMs}`,
            role: AUDITOR_ROLE,
            pid: "1",
            no_xid: true,
          },
        ];
      case role:
        return [
          {
            session_role: AUDITOR_ROLE,
            current_role: AUDITOR_ROLE,
            elevated: false,
            inherits: false,
            memberships: "0",
            owned: "0",
            owned_relations: "0",
            database_create: false,
            schema_create: "0",
            relation_grants: "0",
            column_grants: "0",
            functions: "0",
          },
        ];
      case schema:
        return Object.entries(EXPECTED_MIGRATIONS).map(([version, sha256]) => ({
          version,
          sha256,
        }));
      case currencies:
        return this.currencies;
      case rounds:
        return (v[0] as string[]).map((round_number) => ({ round_number, authority_epoch: "1" }));
      case lease:
        return [{ epoch: "1" }];
      case SQL.highest:
        return [{ seq: this.transactions.at(-1)?.seq ?? "0" }];
      case SQL.writers:
        return (this.writers.shift() ?? []).map((writer) => ({ writer }));
      case SQL.transactions:
        return this.transactions
          .filter((t) => big(t.seq) > big(v[0]) && upTo(t, v[1]))
          .slice(0, v[2] as number);
      case SQL.entries: {
        const after = (e: Row) =>
          big(e.tx_seq) > big(v[0]) ||
          (big(e.tx_seq) === big(v[0]) && big(e.account_id) > big(v[1]));
        return this.entries
          .filter((e) => after(e) && big(e.tx_seq) <= big(v[2]))
          .sort((a, b) =>
            a.tx_seq === b.tx_seq
              ? Number(big(a.account_id) - big(b.account_id))
              : Number(big(a.tx_seq) - big(b.tx_seq)),
          )
          .slice(0, v[3] as number);
      }
      case SQL.systemAccounts:
        return this.accounts.filter((a) => a.owner_kind !== "player");
      case SQL.accountsById:
        return this.accounts.filter((a) => a.owner_kind === "player" && list(v[0]).has(`${a.id}`));
      case SQL.accountsByPlayer:
        return this.accounts.filter((a) => list(v[0]).has(`${a.player_id}`));
      case SQL.unknownInPart:
        return [{ transactions: "0", samples: [] }];
      case SQL.unknownAccounts:
        return [{ accounts: "0" }];
      case SQL.earlierKeys:
        return this.transactions.filter((t) => list(v[0]).has(`${t.key}`) && upTo(t, v[1]));
      case SQL.earlierReplenishments: {
        const latest = new Map<string, Row>();
        for (const t of this.transactions) {
          if (!list(v[0]).has(`${t.player_id}`) || !upTo(t, v[1])) continue;
          if (!`${t.key}`.includes(":replenish:")) continue;
          const old = latest.get(`${t.player_id}:${t.currency}`);
          if (old === undefined || big(t.created_us) > big(old.created_us)) {
            latest.set(`${t.player_id}:${t.currency}`, t);
          }
        }
        return [...latest.values()];
      }
      case SQL.openings:
        return this.sums(v[0], (seq) => seq <= big(v[1]));
      case SQL.tails:
        return this.sums(v[0], (seq) => seq > big(v[1]));
      case SQL.tailTotals: {
        const totals = new Map<string, bigint>();
        for (const e of this.entries) {
          const a = this.accounts.find((x) => x.id === e.account_id)!;
          if (big(e.tx_seq) <= big(v[0]) || a.owner_kind !== "player") continue;
          const c = a.currency as string;
          totals.set(c, (totals.get(c) ?? 0n) + big(e.amount_minor));
        }
        return [...totals].map(([currency, total]) => ({ currency, total: `${total}` }));
      }
      case SQL.accountPage: {
        const order = (a: Row, b: Row) =>
          `${a.player_id}:${a.currency}` === `${b.player_id}:${b.currency}`
            ? Number(big(a.id) - big(b.id))
            : `${a.player_id}:${a.currency}` < `${b.player_id}:${b.currency}`
              ? -1
              : 1;
        const last = { player_id: v[0], currency: v[1], id: v[2] };
        return this.accounts
          .filter((a) => a.owner_kind === "player" && (v[0] === null || order(a, last) > 0))
          .sort(order)
          .slice(0, v[3] as number);
      }
      case SQL.transactionsByAccount: {
        const [players, codes, afters] = v as string[][];
        return players!
          .flatMap((p, i) =>
            this.transactions
              .filter((t) => t.player_id === p && t.currency === codes![i])
              .filter((t) => big(t.seq) > big(afters![i]) && upTo(t, v[3]))
              .map((t) => ({ n: `${i + 1}`, place: t.seq, ...t })),
          )
          .slice(0, v[4] as number);
      }
      case SQL.entriesByAccount: {
        const [ids, afters, untils] = v as string[][];
        return ids!
          .flatMap((x, i) =>
            this.entries
              .filter((e) => e.account_id === x)
              .filter((e) => big(e.tx_seq) > big(afters![i]) && big(e.tx_seq) <= big(untils![i]))
              .map((e) => ({ n: `${i + 1}`, place: e.tx_seq, ...e })),
          )
          .slice(0, v[3] as number);
      }
      case SQL.totals: {
        const totals = new Map<string, bigint>();
        for (const a of this.accounts.filter((x) => x.owner_kind === "player")) {
          const c = a.currency as string;
          totals.set(c, (totals.get(c) ?? 0n) + big(a.balance_minor));
        }
        return [...totals].map(([currency, total]) => ({ currency, total: `${total}` }));
      }
      default:
        throw new Error(`statement without an answer: ${sql.slice(0, 60)}`);
    }
  }

  readonly pool: ReconcilerPool = {
    connect: async () => ({
      query: async (sql: string, values: unknown[] = []) => {
        this.sent.push(sql);
        if (sql === this.failOn) throw Object.assign(new Error("fake"), { code: "57014" });
        if (sql === RECONCILER_STATEMENTS[0] || sql === "ROLLBACK") return { rows: [] };
        const rows = this.answer(sql, values).map((r) => ({ ...r }));
        if (sql === SQL.highest) {
          this.afterHighest?.();
          this.afterHighest = null;
        }
        return { rows };
      },
      release: () => undefined,
      on: () => undefined,
      off: () => undefined,
    }),
  };
  verifier = (options: VerifierOptions = {}) =>
    new LedgerVerifier(this.pool, { settlePollMs: 1, settleTimeoutMs: 40, ...options });
}

const own = (n: number, currency: string = AQC) => ({
  playerId: player(n),
  currency,
  authorityEpoch: 1n,
});
const ok = (r: { status: string }) => expect(r.status).toBe("ok");

/** Two players in AQC: one replenished, one with an open bet; one in XTS. */
async function activity(): Promise<MemoryLedgerStore> {
  const store = new MemoryLedgerStore();
  const w = new AquaCoinWallet(store);
  const stake = async (b: number, n: number, stakeMinor: bigint, currency: string = AQC) =>
    ok(await w.reserveStake({ ...own(n, currency), betId: bet(b), stakeMinor, roundNumber: 1n }));
  ok(await w.grantInitial(own(1))); // 1
  ok(await w.grantInitial(own(2))); // 2
  ok(await w.grant({ ...own(3, "XTS"), amountMinor: 700n })); // 3
  await stake(1, 1, 100_000n); // 4
  ok(await w.settleLoss({ ...own(1), betId: bet(1) })); // 5
  ok(await w.replenish({ ...own(1), requestId: request(1) })); // 6
  await stake(2, 2, 400n); // 7: stays open
  await stake(3, 3, 100n, "XTS"); // 8
  ok(await w.voidBet({ ...own(3, "XTS"), betId: bet(3) })); // 9
  await stake(4, 1, 50_000n); // 10
  ok(await w.settleLoss({ ...own(1), betId: bet(4) })); // 11
  store.nowMs = 86_400_000n;
  ok(await w.replenish({ ...own(1), requestId: request(2) })); // 12
  return store;
}
const LAST = 12n;

interface Outcome {
  state: VerificationState | null;
  codes: string[];
  /** Parts by transaction. */
  parts: number;
}
/** Every part from `from` to `through`. */
async function parts(
  v: LedgerVerifier,
  from: VerificationState,
  through: bigint,
  since = SINCE,
): Promise<Outcome> {
  let state = from;
  for (let n = 1; ; n += 1) {
    const r = await v.part(state, through, from.pending === null ? "touched" : "totals", since);
    if (r.status === "discrepancies") {
      return { state: null, codes: r.discrepancies.map((d) => d.code), parts: n };
    }
    if (r.status !== "consistent") throw new Error(`${r.status} ${r.reason} ${r.sqlState}`);
    state = r.state!;
    if (state.position === through) return { state, codes: [], parts: n };
  }
}
/** The whole account pass; `between` runs after every part of it that is not the last. */
async function accounts(v: LedgerVerifier, state: VerificationState, between = () => {}) {
  let pass: AccountPass | null = null;
  for (let n = 1; ; n += 1) {
    const r = await v.accounts(state, pass);
    const codes = r.discrepancies.map((d) => d.code);
    if (r.pass === null) return { state: r.state, codes, reason: r.reason, parts: n };
    pass = r.pass;
    between();
  }
}
/** Both passes of a full check up to `through`. */
async function full(v: LedgerVerifier, through: bigint, since = SINCE): Promise<Outcome> {
  const first = await parts(v, startFullCheck(), through, since);
  if (first.state === null) return first;
  const { state, codes, reason } = await accounts(v, first.state);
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
  return from === null ? full(v, h.horizon, since) : parts(v, from, h.horizon, since);
}
const only = (n: number) => ({ limits: { maxTransactions: n } });

describe("the ledger in parts", () => {
  it("any size of part gives the same state as one part: position, balances, open bets and chain", async () => {
    const whole = await verify(new FakeLedger(await activity()).verifier());
    expect(whole).toMatchObject({ codes: [], parts: 1 });
    expect(whole.state).toMatchObject({ position: LAST, transactions: LAST });
    const aqc = whole.state!.carries.get(AQC)!;
    expect(aqc.playersTotal).toBe(50_000n + 99_600n);
    expect([...aqc.balances.keys()].sort()).toEqual(["escrow:AQC", "house:AQC", "issuance:AQC"]);
    expect(aqc.lastSeq.size).toBe(0);
    expect([...aqc.openBets.keys()]).toEqual([bet(2)]);
    for (const size of [1, 2, 3, 5]) {
      const parts = await verify(new FakeLedger(await activity()).verifier(only(size)));
      expect(parts.parts).toBeGreaterThan(1);
      expect(sameHistory(parts.state!, whole.state!)).toBe(true);
      expect(summaryOf(parts.state!)).toEqual(summaryOf(whole.state!));
    }
  });

  it("an empty ledger is a state at 0, and a later part continues from it", async () => {
    const empty = await verify(new FakeLedger(new MemoryLedgerStore()).verifier());
    expect(empty.state).toMatchObject({ position: 0n, chain: EMPTY_STATE.chain });
    const next = await verify(new FakeLedger(await activity()).verifier(), empty.state!);
    expect(next.state!.position).toBe(LAST);
  });

  it("more than 20,000 valid transactions are examined completely, without a stop", async () => {
    const store = new MemoryLedgerStore();
    const w = new AquaCoinWallet(store);
    const n = RECONCILER_LIMITS.maxTransactions + 5;
    for (let i = 1; i <= n; i += 1) ok(await w.grant({ ...own(i, "XTS"), amountMinor: 1n }));
    const ledger = new FakeLedger(store);
    // The fake answers by position: the statements themselves are tested on PostgreSQL.
    const r = await verify(indexed(ledger).verifier());
    expect(r).toMatchObject({ codes: [], parts: 2 });
    expect(r.state).toMatchObject({ position: BigInt(n), transactions: BigInt(n) });
  }, 60_000);

  it("a changed row anywhere is found, by a full check and by an incremental one", async () => {
    const cases: [string, (l: FakeLedger) => void, string][] = [
      ["amount", (l) => (l.tx(`stake:${bet(2)}`).amount_minor = "401"), "digest-mismatch"],
      ["entry", (l) => (l.entries.at(-1)!.amount_minor = "50001"), "posting-invalid"],
      ["balance", (l) => (l.account(player(2)).balance_minor = "1"), "player-balance-mismatch"],
      ["account seq", (l) => (l.account(player(2)).ledger_seq = "2"), "player-ledger-seq-mismatch"],
      ["missing entry", (l) => void l.entries.pop(), "entry-count-mismatch"],
      [
        "missing account",
        (l) => (l.accounts = l.accounts.filter((a) => a.player_id !== player(3))),
        "player-account-missing",
      ],
    ];
    for (const [what, change, code] of cases) {
      for (const from of [null, EMPTY_STATE]) {
        const ledger = new FakeLedger(await activity());
        change(ledger);
        // Else the sum of all balances, which the first pass compares, ends the full check.
        if (from === null && what === "balance") {
          ledger.account(player(1)).balance_minor = `${50_000 + 99_599}`;
        }
        const r = await verify(ledger.verifier(), from);
        expect(r.state, what).toBeNull();
        if (what !== "missing account") expect(r.codes, what).toContain(code);
      }
    }
  });

  it("a last part that is exactly full compares the sum of the stored balances too", async () => {
    const ledger = new FakeLedger(await activity());
    ledger.account(player(2)).balance_minor = "1";
    for (const size of [4, 6, 12]) {
      expect((await verify(ledger.verifier(only(size)))).codes, `${size}`).toEqual([
        "projection-total-mismatch",
      ]);
      expect((await verify(ledger.verifier(only(size)), EMPTY_STATE)).codes).not.toEqual([]);
    }
  });

  it("an untouched account whose stored balance changed: the sum finds it at once; two that cancel out: the account pass", async () => {
    const ledger = new FakeLedger(await activity());
    const { state } = await verify(ledger.verifier());
    ledger.account(player(2)).balance_minor = "99601";
    for (const from of [state, null]) {
      expect((await verify(ledger.verifier(), from)).codes).toEqual(["projection-total-mismatch"]);
    }
    ledger.account(player(1)).balance_minor = "49999";
    expect((await verify(ledger.verifier(), state)).codes).toEqual([]); // nobody used them since
    expect((await verify(ledger.verifier())).codes).toEqual(["player-balance-mismatch"]);
  });

  it("a key used before the part, and a second settlement of an earlier bet, are found", async () => {
    const ledger = new FakeLedger(await activity());
    const first = await ledger.verifier(only(5)).part(startFullCheck(), 5n, "none", SINCE);
    ledger.transactions[5] = { ...ledger.tx(`loss:${bet(1)}`), seq: "6" };
    ledger.entries = [
      ...ledger.entries.filter((e) => e.tx_seq !== "6"),
      ...ledger.entries.filter((e) => e.tx_seq === "5").map((e) => ({ ...e, tx_seq: "6" })),
    ].sort((a, b) => Number(big(a.tx_seq) - big(b.tx_seq)));
    const r = await ledger.verifier().part(first.state!, 6n, "none", SINCE);
    expect(r.discrepancies.map((d) => d.code)).toEqual(
      expect.arrayContaining(["duplicate-key", "stake-missing"]),
    );
  });

  it("transactions after the horizon are taken out of the stored balances", async () => {
    const ledger = new FakeLedger(await activity());
    for (const through of [2n, 5n, 7n, 11n]) {
      for (const size of [1, 3, 12]) {
        const v = ledger.verifier(only(size));
        const checks = [await full(v, through), await parts(v, EMPTY_STATE, through)];
        expect([through, size, checks.map((r) => r.codes)]).toEqual([through, size, [[], []]]);
      }
    }
  });
});

describe("running totals", () => {
  const running = (s: VerificationState) => [...s.carries].map(([c, x]) => [c, x.playersTotal]);

  it("equal the sums of the entries after every transaction and the stored balances, in parts of any size", async () => {
    const ledger = new FakeLedger(await activity());
    const players = new Map(
      ledger.accounts.filter((a) => a.owner_kind === "player").map((a) => [a.id, a.currency]),
    );
    const upTo = (position: bigint, currency: string) =>
      ledger.entries
        .filter((e) => big(e.tx_seq) <= position && players.get(e.account_id) === currency)
        .reduce((n, e) => n + big(e.amount_minor), 0n);
    for (const start of [startFullCheck(), EMPTY_STATE]) {
      const compare = start.pending === null ? "touched" : "none";
      for (const size of [1, 2, 5, 12]) {
        let state = start;
        while (state.position < LAST) {
          state = (await ledger.verifier(only(size)).part(state, LAST, compare, SINCE)).state!;
          expect(running(state)).toEqual(
            [...state.carries.keys()].map((c) => [c, upTo(state.position, c)]),
          );
        }
        const stored = [...state.carries.keys()].map((currency) => [
          currency,
          ledger.accounts
            .filter((a) => a.owner_kind === "player" && a.currency === currency)
            .reduce((n, a) => n + big(a.balance_minor), 0n),
        ]);
        expect(running(state)).toEqual(stored);
      }
    }
  });

  it("a wrong one is found by both kinds of check, also if the stored sum was changed to match", async () => {
    const ledger = new FakeLedger(await activity());
    const wrong = (state: VerificationState): VerificationState => {
      const aqc = state.carries.get(AQC)!;
      const carries = new Map(state.carries).set(AQC, {
        ...aqc,
        playersTotal: aqc.playersTotal + 1n,
      });
      return { ...state, carries };
    };
    const { state } = await verify(ledger.verifier());
    expect((await verify(ledger.verifier(), wrong(state!))).codes).toEqual([
      "projection-total-mismatch",
    ]);
    const first = (await parts(ledger.verifier(), startFullCheck(), LAST)).state!;
    expect((await accounts(ledger.verifier(), wrong(first))).codes).toEqual([
      "projection-total-mismatch",
    ]);
    ledger.account(player(2)).balance_minor = "99601";
    expect((await parts(ledger.verifier(), wrong(first), LAST)).codes).toEqual([]);
    expect((await accounts(ledger.verifier(), wrong(first))).codes).toEqual([
      "player-balance-mismatch",
    ]);
  });

  it("maps shared between parts read like plain ones, and no earlier one ever changes", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    let map: ReadonlyMap<string, bigint> = new Map(
      Array.from({ length: 400 }, (_, i) => [`k${i}`, 0n]),
    );
    let plain = new Map(map);
    const kept: [ReadonlyMap<string, bigint>, Map<string, bigint>][] = [];
    for (let part = 1; part <= 300; part += 1) {
      const writes = new Map(
        Array.from({ length: random(6) }, () => [`k${random(600)}`, BigInt(random(9)) - 4n]),
      );
      map = withWrites(map, writes);
      plain = new Map([...plain, ...writes]);
      kept.push([map, plain]);
    }
    const flat = kept.filter(([m]) => m instanceof Map).length;
    expect([flat > 0, flat < 100]).toEqual([true, true]); // both forms occurred
    for (const [m, p] of kept) {
      expect(m.size).toBe(p.size);
      expect(new Map(m)).toEqual(p);
      expect(new Set(m.keys())).toEqual(new Set(p.keys()));
      const each = new Map<string, bigint>();
      m.forEach((v, k) => each.set(k, v));
      expect(each).toEqual(p);
      for (const k of ["k0", "k399", "k599", "none"]) {
        expect([m.get(k), m.has(k)]).toEqual([p.get(k), p.has(k)]);
      }
    }
  });
});

/** The same rows, found by position: only for ledgers whose seqs are 1, 2, 3, … with two entries. */
function indexed(ledger: FakeLedger): FakeLedger {
  const answers = ledger as unknown as { answer(sql: string, v: unknown[]): Row[] };
  const slow = answers.answer.bind(ledger);
  const accountRows = new Map(ledger.accounts.map((a) => [a.id, a]));
  const players = new Map(ledger.accounts.map((a) => [a.player_id, a]));
  const inOrder = ledger.accounts.filter((a) => a.owner_kind === "player");
  const granted = new Map<unknown, Row>(ledger.transactions.map((t) => [t.player_id, t]));
  const credited = new Map<unknown, Row>(ledger.entries.map((e) => [e.account_id, e]));
  const pick = (from: Map<unknown, Row>, ids: unknown) =>
    (ids as string[]).flatMap((x) => (from.has(x) ? [from.get(x)!] : []));
  answers.answer = (sql, v) => {
    if (sql === SQL.transactions) {
      const from = Number(v[0]);
      return ledger.transactions.slice(from, Math.min(Number(v[1]), from + (v[2] as number)));
    }
    if (sql === SQL.entries) {
      const seq = Number(v[0]);
      const start = Math.max(0, (seq - 1) * 2);
      const near = ledger.entries.slice(start, start + (v[3] as number) + 2);
      return near
        .sort((a, b) =>
          Number(big(a.tx_seq) - big(b.tx_seq) || big(a.account_id) - big(b.account_id)),
        )
        .filter(
          (e) =>
            (big(e.tx_seq) > big(v[0]) || big(e.account_id) > big(v[1])) &&
            big(e.tx_seq) >= big(v[0]) &&
            big(e.tx_seq) <= big(v[2]),
        )
        .slice(0, v[3] as number);
    }
    if (sql === SQL.accountsById) return pick(accountRows, v[0]);
    if (sql === SQL.accountsByPlayer) return pick(players, v[0]);
    if (sql === SQL.tails || sql === SQL.tailTotals || sql === SQL.earlierKeys) return [];
    // One grant for each player: their order is the order of the accounts and of the seqs.
    if (sql === SQL.accountPage) {
      const last = v[0] === null ? undefined : players.get(v[0]);
      const from = last ? inOrder.indexOf(last) + (big(v[2]) < big(last.id) ? 0 : 1) : 0;
      return inOrder.slice(from, from + (v[3] as number));
    }
    if (sql === SQL.transactionsByAccount) {
      return (v[0] as string[])
        .map((p, i): Row => ({ n: `${i + 1}`, place: granted.get(p)!.seq, ...granted.get(p)! }))
        .filter((t) => big(t.seq) > big((v[2] as string[])[Number(t.n) - 1]))
        .slice(0, v[4] as number);
    }
    if (sql === SQL.entriesByAccount) {
      return (v[0] as string[])
        .map((a, i): Row => ({
          n: `${i + 1}`,
          place: credited.get(a)!.tx_seq,
          ...credited.get(a)!,
        }))
        .filter((e) => big(e.tx_seq) > big((v[1] as string[])[Number(e.n) - 1]))
        .slice(0, v[3] as number);
    }
    return slow(sql, v);
  };
  return ledger;
}

describe("the account pass", () => {
  const afterFirst = async (ledger: FakeLedger, options: VerifierOptions = {}) =>
    (await parts(ledger.verifier(options), startFullCheck(), LAST)).state!;

  it("in snapshots and pages of any size, also when an account's history is split, gives the verified state", async () => {
    const whole = (await verify(new FakeLedger(await activity()).verifier())).state!;
    const counts = new Set<number>();
    for (const maxTransactions of [1, 2, 3, 4, 5, 7, 12, 13]) {
      for (const pageSize of [1, 2, 3, 500]) {
        const ledger = new FakeLedger(await activity());
        const v = ledger.verifier({ limits: { maxTransactions, pageSize } });
        const state = await afterFirst(ledger, { limits: { maxTransactions, pageSize } });
        expect(state.pending).not.toBeNull();
        const r = await accounts(v, state);
        expect([maxTransactions, pageSize, r.codes, r.reason]).toEqual([
          ...[maxTransactions, pageSize],
          ...[[], null],
        ]);
        expect(r.state!.pending).toBeNull();
        expect(sameHistory(r.state!, whole)).toBe(true);
        counts.add(r.parts);
      }
    }
    expect(counts.size).toBeGreaterThan(4);
  });

  it("what is written meanwhile changes nothing: new transactions, new accounts before and after the place it is at", async () => {
    const ledger = new FakeLedger(await activity());
    const state = await afterFirst(ledger);
    let n = 0;
    const between = () => {
      n += 1;
      const seq = `${LAST + BigInt(n)}`;
      const target =
        n % 2 === 0
          ? ledger.account(player(1))
          : {
              ...{ id: `${100 + n}`, owner_kind: "player", currency: AQC },
              ...{ balance_minor: "0", ledger_seq: "0" },
              // Before every other account, between them, and after them.
              player_id: [id("0", n), player(1).replace(/1$/, "10"), id("f", n)][n % 3]!,
            };
      if (!ledger.accounts.includes(target)) ledger.accounts.push(target);
      ledger.transactions.push({ ...ledger.transactions[0], seq, player_id: target.player_id });
      const leg = { tx_seq: seq, leg: "2", account_id: target.id, currency: AQC };
      ledger.entries.push({ ...leg, amount_minor: "5" });
      target.balance_minor = `${big(target.balance_minor) + 5n}`;
      target.ledger_seq = seq;
    };
    const r = await accounts(ledger.verifier(only(1)), state, between);
    expect([r.codes, r.reason, n > 8]).toEqual([[], null, true]);
    expect(r.state!.position).toBe(LAST);
  });

  it("a row that differs from what the first pass read, or is missing or new: no result, and no finding", async () => {
    const cases: [string, (l: FakeLedger) => void][] = [
      ["creation time", (l) => (l.tx(`stake:${bet(1)}`).created_us = "5")],
      ["digest", (l) => (l.tx(`stake:${bet(1)}`).digest = "0".repeat(64))],
      ["round", (l) => (l.tx(`stake:${bet(1)}`).round_number = "2")],
      ["leg number", (l) => (l.entries.find((e) => e.tx_seq === "4")!.leg = "3")],
      // Without a player entry: only the transactions by player show it.
      ["a loss is gone", (l) => void l.transactions.splice(13, 1)],
      ["a loss of another player", (l) => (l.transactions[13]!.player_id = player(3))],
      ["the account is gone", (l) => (l.accounts = l.accounts.filter((a) => a.currency === AQC))],
      [
        "an entry without a transaction of the player",
        (l) => void l.entries.splice(8, 0, { ...l.entries[2]!, tx_seq: "5", account_id: "8" }),
      ],
      [
        "a malformed key",
        (l) => (l.tx(`grant:${player(1)}:replenish:${request(1)}`).key = "grant:x"),
      ],
    ];
    for (const [what, change] of cases) {
      for (const size of [1, 4, 20]) {
        const store = await activity();
        const w = new AquaCoinWallet(store);
        ok(await w.reserveStake({ ...own(2), betId: bet(5), stakeMinor: 1n, roundNumber: 1n })); // 13
        ok(await w.settleLoss({ ...own(2), betId: bet(5) })); // 14
        const ledger = new FakeLedger(store);
        const state = (await parts(ledger.verifier(), startFullCheck(), 14n)).state!;
        change(ledger);
        const r = await accounts(ledger.verifier(only(size)), state);
        expect([what, size, r.reason, r.codes, r.state]).toEqual([
          ...[what, size, "pass-disagreement"],
          ...[[], null],
        ]);
      }
    }
  });

  it("an entry that is not the player's own is no finding, even if the stored balance was changed to match", async () => {
    // Left out silently, it would show as a wrong stored balance: a consequence instead of the cause.
    const ledger = new FakeLedger(await activity());
    const state = await afterFirst(ledger);
    const target = ledger.account(player(1));
    const foreign = ledger.transactions.find((t) => t.player_id !== player(1))!;
    ledger.entries.push({
      ...{ tx_seq: foreign.seq, leg: "3", account_id: target.id },
      ...{ currency: target.currency, amount_minor: "5" },
    });
    ledger.entries.sort((a, b) => Number(big(a.tx_seq) - big(b.tx_seq)));
    target.balance_minor = `${big(target.balance_minor) + 5n}`;
    const r = await accounts(ledger.verifier(), state);
    expect([r.reason, r.codes, r.state]).toEqual(["pass-disagreement", [], null]);
  });

  it("the history read again, in parts of any size, is the one of the first pass exactly if no row changed", async () => {
    const changes: ((l: FakeLedger) => void)[] = [
      (l) => (l.tx(`stake:${bet(1)}`).created_us = "5"),
      (l) => (l.entries.find((e) => e.tx_seq === "4")!.leg = "3"),
      (l) => (l.entries.find((e) => e.tx_seq === "4")!.leg = null),
      (l) => void l.entries.splice(3, 1),
      (l) => void l.transactions.splice(-1, 1), // its entries stay, without a transaction
      (l) => void l.transactions.splice(4, 1),
    ];
    for (const size of [1, 3, 20]) {
      const again = async (ledger: FakeLedger) => {
        let read = HISTORY_START;
        while (read.position !== LAST) {
          const r = await ledger.verifier(only(size)).history(read, LAST);
          if (r.status !== "ok") throw new Error(r.reason);
          read = r.history;
        }
        return read;
      };
      const ledger = new FakeLedger(await activity());
      const first = summaryOf(await afterFirst(ledger));
      expect(sameHistoryAt(await again(ledger), first)).toBe(true);
      for (const [n, change] of changes.entries()) {
        const changed = new FakeLedger(await activity());
        change(changed);
        expect([size, n, sameHistoryAt(await again(changed), first)]).toEqual([size, n, false]);
      }
    }
  });

  it("a finding is told at once, before the passes are compared, even if a changed row caused it", async () => {
    const ledger = new FakeLedger(await activity());
    const state = await afterFirst(ledger);
    ledger.transactions.splice(4, 1); // the loss of bet 1: the replenishment after it looks wrong
    const r = await accounts(ledger.verifier(), state);
    expect([r.codes, r.state]).toEqual([["replenishment-rule-violation"], null]);
  });

  it("two accounts of one player and currency follow each other, also across snapshots", async () => {
    for (const size of [1, 20]) {
      const ledger = new FakeLedger(await activity());
      const state = await afterFirst(ledger);
      ledger.accounts.push({ ...ledger.account(player(1)), id: "99" });
      const r = await accounts(ledger.verifier(only(size)), state);
      // Split, the second one's transactions are met first: more rows than the first pass read.
      expect(r.state).toBeNull();
      if (size === 20) expect(r.codes).toContain("player-account-duplicate");
    }
  });

  it("belongs to its transaction pass: another key, position or kind of part is refused", async () => {
    const ledger = new FakeLedger(await activity());
    const v = ledger.verifier(only(1));
    const [a, b] = [await afterFirst(ledger), await afterFirst(ledger)];
    const pass = (await v.accounts(a, null)).pass!;
    await expect(ledger.verifier().accounts(b, pass)).rejects.toThrow(RangeError);
    const verified = (await accounts(v, a)).state!;
    await expect(v.accounts(verified, null)).rejects.toThrow(RangeError);
    await expect(v.part(verified, LAST, "totals", SINCE)).rejects.toThrow(RangeError);
    await expect(v.part(a, LAST, "touched", SINCE)).rejects.toThrow(RangeError);
  });

  it("what is kept between two parts does not grow with the accounts", async () => {
    const size = (value: unknown): number => {
      if (value instanceof Map || value instanceof Set) return [...value].length;
      if (value === null || typeof value !== "object" || value instanceof Uint8Array) return 0;
      return Object.values(value).reduce((n: number, x) => n + size(x), 0);
    };
    const kept: number[][] = [];
    for (const players of [20, 200]) {
      const store = new MemoryLedgerStore();
      const w = new AquaCoinWallet(store);
      for (let i = 1; i <= players; i += 1) ok(await w.grantInitial(own(i)));
      const v = new FakeLedger(store).verifier(only(7));
      let most = 0;
      const keep = (value: { carries?: VerificationState["carries"] }) => {
        most = Math.max(most, size(value));
        for (const c of value.carries?.values() ?? []) most = Math.max(most, size(c));
      };
      let state = startFullCheck();
      while (state.position < BigInt(players)) {
        state = (await v.part(state, BigInt(players), "none", SINCE)).state!;
        keep(state);
      }
      for (let pass = (await v.accounts(state, null)).pass; pass !== null;) {
        keep(pass as object);
        pass = (await v.accounts(state, pass)).pass;
      }
      let incremental = EMPTY_STATE;
      while (incremental.position < BigInt(players)) {
        incremental = (await v.part(incremental, BigInt(players), "touched", SINCE)).state!;
        keep(incremental);
      }
      kept.push([most]);
    }
    expect(kept[0]).toEqual(kept[1]);
  });
});

describe("open stakes", () => {
  it("above the limit there is no result, in either kind of part; at the limit there is", async () => {
    const ledger = new FakeLedger(await activity()); // bet 2 stays open
    for (const from of [startFullCheck(), EMPTY_STATE]) {
      const compare = from.pending === null ? "touched" : "totals";
      const r = await ledger.verifier({ maxOpenStakes: 0 }).part(from, LAST, compare, SINCE);
      expect(r).toMatchObject({
        ...{ status: "incomplete", reason: "open-stake-limit" },
        ...{ state: null, discrepancies: [] },
      });
      const one = await ledger.verifier({ maxOpenStakes: 1 }).part(from, LAST, compare, SINCE);
      expect(one.status).toBe("consistent");
    }
  });

  it("a discrepancy is told even above the limit; the limit can be lowered, never raised", async () => {
    const ledger = new FakeLedger(await activity());
    ledger.tx(`stake:${bet(2)}`).digest = "0".repeat(64);
    const v = ledger.verifier({ maxOpenStakes: 0 });
    expect((await v.part(startFullCheck(), LAST, "none", SINCE)).status).toBe("discrepancies");
    for (const maxOpenStakes of [MAX_OPEN_STAKES + 1, -1, 1.5, Number.NaN]) {
      expect(() => ledger.verifier({ maxOpenStakes })).toThrow(RangeError);
    }
    for (const maxHistoricalStakes of [MAX_HISTORICAL_STAKES + 1, -1, 1.5, Number.NaN]) {
      expect(() => ledger.verifier({ maxHistoricalStakes })).toThrow(RangeError);
    }
  });

  /** The state after transaction 6 (nothing open) with `n` more stakes of 1, all of player 9. */
  const withStakes = (from: VerificationState, n: number): VerificationState => {
    const carry = from.carries.get(AQC)!;
    // One object for all of them: only their number matters here.
    const stake = {
      ...{ seq: 1n, playerId: player(9), currency: AQC, amountMinor: 1n },
      ...{ roundNumber: 1n, authorityEpoch: 1n },
    };
    const openBets = new Map<string, never>();
    for (let i = 0; i < n; i += 1) openBets.set(`x${i}`, stake as never);
    const balances = new Map(carry.balances).set(`escrow:${AQC}`, BigInt(n));
    const carries = new Map(from.carries).set(AQC, { ...carry, openBets, balances });
    return { ...from, carries };
  };
  const openIn = (s: VerificationState | null) => s?.carries.get(AQC)!.openBets.size;

  it.each([
    ["operational", "totals", MAX_OPEN_STAKES, "open-stake-limit"],
    ["operational", "touched", MAX_OPEN_STAKES, "open-stake-limit"],
    ["historical", "none", MAX_HISTORICAL_STAKES, "open-stake-memory-limit"],
  ] as const)(
    "%s limit (%s): one below it and at it consistent, one above it incomplete; every stake is kept",
    async (_which, compare, limit, reason) => {
      const ledger = new FakeLedger(await activity());
      const v = ledger.verifier();
      const kind = compare === "touched" ? "touched" : "none";
      const start = compare === "touched" ? EMPTY_STATE : startFullCheck();
      const six = (await v.part(start, 6n, kind, SINCE)).state!;
      // Transaction 7 opens one more.
      for (const open of [limit - 1, limit, limit + 1]) {
        const r = await v.part(withStakes(six, open - 1), 7n, compare, SINCE);
        const above = open > limit;
        expect([open, r.status, r.reason]).toEqual(
          above ? [open, "incomplete", reason] : [open, "consistent", null],
        );
        expect([openIn(r.state), openIn(r.limited)]).toEqual(
          above ? [undefined, open] : [open, undefined],
        );
      }
    },
  );

  it("above the operational limit where a part ends in history: no obstacle; the horizon decides", async () => {
    const ledger = new FakeLedger(await activity());
    const v = ledger.verifier(only(1));
    const six = (await ledger.verifier().part(startFullCheck(), 6n, "none", SINCE)).state!;
    // Up to the horizon 12, but the part ends at 7.
    const r = await v.part(withStakes(six, MAX_OPEN_STAKES), LAST, "totals", SINCE);
    expect([r.status, r.state!.position, openIn(r.state)]).toEqual([
      "consistent",
      7n,
      MAX_OPEN_STAKES + 1,
    ]);
  });

  /** Seqs 1 … 9: a grant, 4 stakes, their 4 losses. */
  const settled = async () => {
    const store = new MemoryLedgerStore();
    const wallet = new AquaCoinWallet(store);
    ok(await wallet.grantInitial(own(1)));
    for (let b = 1; b <= 4; b += 1) {
      const bets = { ...own(1), betId: bet(b), stakeMinor: 10n, roundNumber: 1n };
      ok(await wallet.reserveStake(bets));
    }
    for (let b = 1; b <= 4; b += 1) ok(await wallet.settleLoss({ ...own(1), betId: bet(b) }));
    return new FakeLedger(store);
  };

  it("an excess that was settled later, exactly where a part ends: passes with every size of part; the historical limit still holds", async () => {
    const ledger = await settled();
    const whole = await verify(ledger.verifier({ maxOpenStakes: 0 }));
    expect(whole.codes).toEqual([]);
    for (const size of [1, 2, 5]) {
      for (const from of [null, EMPTY_STATE]) {
        // Size 5: the first part ends with all four open.
        const options = { ...only(size), maxOpenStakes: 0, maxHistoricalStakes: 4 };
        const r = await verify(ledger.verifier(options), from);
        expect([size, r.codes, sameHistory(r.state!, whole.state!)]).toEqual([size, [], true]);
      }
    }
    const v = ledger.verifier({ ...only(5), maxHistoricalStakes: 3 });
    const above = await v.part(startFullCheck(), 9n, "totals", SINCE);
    expect(above).toMatchObject({ reason: "open-stake-memory-limit", state: null });
    // Within a part there may be more: here they are gone before it ends.
    const within = ledger.verifier({ maxOpenStakes: 0, maxHistoricalStakes: 0 });
    expect((await verify(within)).codes).toEqual([]);
  });

  it("refused at one horizon, the next check at a newer one passes", async () => {
    const ledger = await settled();
    const v = ledger.verifier({ maxOpenStakes: 1 });
    expect(await v.part(startFullCheck(), 5n, "totals", SINCE)).toMatchObject({
      reason: "open-stake-limit",
    });
    expect((await verify(v)).codes).toEqual([]);
  });

  it("a violation is told before either limit: of a rule, and of the sum of all balances", async () => {
    const broken = new FakeLedger(await activity());
    broken.tx(`stake:${bet(2)}`).digest = "0".repeat(64);
    const none = { maxOpenStakes: 0, maxHistoricalStakes: 0 };
    const rule = await broken.verifier(none).part(startFullCheck(), 7n, "none", SINCE);
    expect(rule).toMatchObject({ status: "discrepancies", limited: null });
    const changed = new FakeLedger(await activity());
    changed.account(player(2)).balance_minor = "1";
    const sum = await changed.verifier(none).part(startFullCheck(), LAST, "totals", SINCE);
    expect(sum.discrepancies.map((d) => d.code)).toEqual(["projection-total-mismatch"]);
  });
});

describe("the 24 hours of a replenishment, to the microsecond", () => {
  const second = `grant:${player(1)}:replenish:${request(2)}`;
  for (const [what, us, found] of [
    ["exactly 24 hours", DAY_US, false],
    ["1 µs short", DAY_US - 1n, true],
    ["1 µs more", DAY_US + 1n, false],
  ] as const) {
    it(`${what}: ${found ? "found" : "allowed"}, in one part and across two`, async () => {
      const ledger = new FakeLedger(await activity());
      ledger.tx(second).created_us = `${us}`; // the first one was at 0
      const want = found ? ["replenishment-rule-violation"] : [];
      expect((await verify(ledger.verifier())).codes).toEqual(want);
      // The first replenishment lies before the second part: its time is read again.
      const before = await full(ledger.verifier(), 11n);
      expect((await verify(ledger.verifier(), before.state!)).codes).toEqual(want);
      // The same, one transaction at a time, by account and by transaction.
      expect((await verify(ledger.verifier(only(1)))).codes).toEqual(want);
      expect((await verify(ledger.verifier(only(1)), EMPTY_STATE)).codes).toEqual(want);
    });
  }
});

it("a replenishment without an initial grant before it: found; after one: allowed", async () => {
  const ledger = new FakeLedger(await activity());
  const account: Row = {
    ...ledger.account(player(1)),
    ...{ balance_minor: "50000", ledger_seq: "6" },
  };
  // Transactions 1 (grant), 4 and 5 (a lost bet) lead to balance 0 before the replenishment, 6.
  const from = (seqs: string[]) => {
    const slice = {
      ...{ account, until: null, tail: null },
      transactions: ledger.transactions.filter((t) => seqs.includes(t.seq as string)),
      entries: ledger.entries.filter(
        (e) => e.account_id === account.id && seqs.includes(e.tx_seq as string),
      ),
    };
    const r = verifyAccounts(startAccounts(6n, new Uint8Array(32)), [
      slice as unknown as AccountSlice,
    ]);
    return r.status === "discrepancies" ? r.discrepancies.map((d) => d.code) : r.status;
  };
  expect(from(["1", "4", "5", "6"])).toBe("consistent");
  expect(from(["6"])).toEqual(["replenishment-rule-violation"]);
});

describe("an initial grant counts only in its own currency", () => {
  /** A grant that no wallet would write, as the next transaction; every row and balance fits it. */
  function append(ledger: FakeLedger, command: LedgerCommand & { kind: "grant" | "replenish" }) {
    const { playerId, currency, amountMinor } = command;
    if (ledger.account(playerId, currency) === undefined) {
      const id = `${ledger.accounts.length + 1}`;
      ledger.accounts.push({ id, owner_kind: "player", player_id: playerId, currency });
    }
    const last = ledger.transactions.at(-1)!;
    const seq = `${big(last.seq) + 1n}`;
    ledger.transactions.push({
      ...{ seq, key: keyOf(command), digest: digestOf(command), kind: "grant" },
      ...{ player_id: playerId, currency, bet_id: null, round_number: null, authority_epoch: "1" },
      ...{ amount_minor: `${amountMinor}`, stake_minor: null, entry_count: "2" },
      created_us: last.created_us,
    });
    const issuance = ledger.accounts.find(
      (a) => a.owner_kind === "issuance" && a.currency === currency,
    )!;
    const entry = { tx_seq: seq, currency };
    ledger.entries.push(
      { ...entry, leg: "1", account_id: issuance.id, amount_minor: `${-amountMinor}` },
      {
        ...{ ...entry, leg: "2", amount_minor: `${amountMinor}` },
        account_id: ledger.account(playerId, currency).id,
      },
    );
    return ledger.project();
  }
  const replenishment = (n: number) => ({
    ...{ kind: "replenish" as const, playerId: player(n), requestId: request(9) },
    ...{ currency: AQC, amountMinor: 50_000n },
  });
  const wanted = ["replenishment-rule-violation"];

  it("a replenishment after an XTS one only: found by a full check and by an incremental one from every position", async () => {
    // Player 3 has transaction 3, an initial grant in XTS, and nothing in AQC.
    const ledger = append(new FakeLedger(await activity()), replenishment(3));
    for (const size of [1, 2, 5, 13]) {
      const v = ledger.verifier(only(size));
      expect([size, (await verify(v)).codes]).toEqual([size, wanted]);
      expect([size, (await verify(v, EMPTY_STATE)).codes]).toEqual([size, wanted]);
    }
    // A new verifier that continues from what was verified before, by either kind of check.
    for (let at = 1n; at <= LAST; at += 1n) {
      for (const before of [
        await full(ledger.verifier(), at),
        await parts(ledger.verifier(), EMPTY_STATE, at),
      ]) {
        const r = await verify(ledger.verifier(), before.state);
        expect([at, r.codes, r.state]).toEqual([at, wanted, null]);
      }
    }
  });

  it("the wallet refuses the same request", async () => {
    const w = new AquaCoinWallet(await activity());
    const r = await w.replenish({ ...own(3), requestId: request(9) });
    expect(r).toMatchObject({ status: "not-eligible", reason: "no-initial-grant" });
  });

  it("the key used again in the other currency is still a duplicate, in one part and from every position", async () => {
    const ledger = append(new FakeLedger(await activity()), {
      ...{ kind: "grant", playerId: player(1), currency: "XTS", amountMinor: 700n },
    });
    expect((await verify(ledger.verifier())).codes).toEqual(["duplicate-key"]);
    expect((await verify(ledger.verifier(), EMPTY_STATE)).codes).toEqual(["duplicate-key"]);
    for (let at = 1n; at <= LAST; at += 1n) {
      const before = await full(ledger.verifier(), at);
      const r = await verify(ledger.verifier(), before.state);
      expect([at, r.codes]).toEqual([at, ["duplicate-key"]]);
    }
  });

  it("a historical AQC one counts, whatever its amount, and without an epoch", async () => {
    const store = new MemoryLedgerStore();
    const w = new AquaCoinWallet(store);
    store.beforeEconomy = true;
    ok(await w.grant({ ...own(1), amountMinor: 500n })); // 1
    store.beforeEconomy = false;
    store.nowMs = 9n;
    ok(await w.grantInitial(own(2))); // 2
    ok(await w.replenish({ ...own(1), requestId: request(1) })); // 3
    const ledger = new FakeLedger(store);
    ledger.transactions[0]!.authority_epoch = null;
    for (const size of [1, 2, 3]) {
      const v = ledger.verifier(only(size));
      expect((await verify(v, null, 1n)).codes).toEqual([]);
      for (const at of [1n, 2n]) {
        const before = await full(v, at, 1n);
        expect([size, at, (await verify(v, before.state, 1n)).codes]).toEqual([size, at, []]);
      }
    }
  });
});

describe("the amount of an initial AQC grant", () => {
  it("wrong since the economy's rules are in force: found; a historical one is kept", async () => {
    const store = new MemoryLedgerStore();
    const w = new AquaCoinWallet(store);
    store.beforeEconomy = true;
    store.nowMs = 5n;
    ok(await w.grant({ ...own(1), amountMinor: 500n })); // 1
    store.beforeEconomy = false;
    store.nowMs = 9n;
    ok(await w.grantInitial(own(2))); // 2
    ok(await w.grant({ ...own(3, "XTS"), amountMinor: 700n })); // 3: not AquaCoin's
    const ledger = new FakeLedger(store);
    for (const [since, codes] of [
      [5_001n, []], // created 1 µs before
      [5_000n, ["initial-grant-violation"]],
      [0n, ["initial-grant-violation"]],
    ] as const) {
      const r = await verify(ledger.verifier(), null, since);
      expect([since, r.codes]).toEqual([since, codes]);
    }
    ledger.tx(`grant:${player(1)}:initial`).created_us = "x"; // no time, no exemption
    expect((await verify(ledger.verifier(), null, 5_001n)).codes).toContain("malformed-row");
  });
});

describe("the history of a position (what a record holds of it)", () => {
  it("of every position: a check from the first transaction, in parts of any size, has the same history there", async () => {
    const ledger = new FakeLedger(await activity());
    for (let at = 0n; at <= LAST; at += 1n) {
      const once = await full(ledger.verifier(), at);
      const { position, transactions, chain } = summaryOf(once.state!);
      for (const size of [1, 5]) {
        let state = startFullCheck();
        while (state.position < at) {
          state = (await ledger.verifier(only(size)).part(state, at, "none", SINCE)).state!;
        }
        expect([at, size, compareHistory(state, { position, transactions, chain })]).toEqual([
          at,
          size,
          [],
        ]);
        expect(sameHistory(state, once.state!)).toBe(true);
      }
    }
  });

  it("one that says anything else about its position is a finding: each field", async () => {
    const ledger = new FakeLedger(await activity());
    const { state } = await full(ledger.verifier(), 7n);
    const own = summaryOf(state!);
    const codes = (patch: Partial<HistorySummary>) =>
      compareHistory(state!, { ...own, ...patch }).map((d) => d.code);
    expect(codes({})).toEqual([]);
    expect(own.openStakes).toEqual(["7"]);
    for (const patch of [{ position: "6" }, { transactions: "6" }, { chain: "f".repeat(64) }]) {
      expect(codes(patch), JSON.stringify(patch)).toEqual(["history-chain-mismatch"]);
      // The three fields on record are enough for that.
      const { position, transactions, chain } = { ...own, ...patch };
      expect(compareHistory(state!, { position, transactions, chain }).map((d) => d.code)).toEqual([
        "history-chain-mismatch",
      ]);
    }
    const [aqc, ...rest] = own.totals;
    for (const patch of [
      { openStakes: [] },
      { openStakes: ["2"] },
      { totals: rest },
      { totals: [[aqc![0], `${big(aqc![1]) + 1n}`, aqc![2], aqc![3], aqc![4]] as const, ...rest] },
    ]) {
      expect(codes(patch), JSON.stringify(patch)).toEqual(["cursor-ledger-mismatch"]);
    }
  });

  it("holds no player, bet or key", async () => {
    const { state } = await verify(new FakeLedger(await activity()).verifier());
    expect(JSON.stringify(summaryOf(state!))).not.toMatch(/0190a0b0|player|grant|stake:/);
  });

  it("history rewritten before the position, balances intact: only the chain of the full check differs", async () => {
    const ledger = new FakeLedger(await activity());
    const { state } = await verify(ledger.verifier());
    ledger.transactions[0]!.created_us = "5";
    expect((await verify(ledger.verifier(), state!)).codes).toEqual([]);
    const again = await verify(ledger.verifier());
    expect(again.codes).toEqual([]);
    expect(sameHistory(again.state!, state!)).toBe(false);
  });
});

describe("late commits: the horizon", () => {
  it("a transaction with a lower seq that commits after a higher one is examined, not skipped", async () => {
    const ledger = new FakeLedger(await activity());
    // seq 11 (a loss) is still running while 12 is visible; it holds the write lock.
    const late = ledger.transactions.splice(10, 1);
    const lateEntries = ledger.entries.filter((e) => e.tx_seq === "11");
    ledger.entries = ledger.entries.filter((e) => e.tx_seq !== "11");
    ledger.writers = [["3/7"], ["3/7", "4/9"]];
    const query = (sql: string) => ledger.sent.filter((s) => s === sql).length;
    ledger.afterHighest = () => {
      ledger.transactions.splice(10, 0, ...late);
      ledger.entries.push(...lateEntries);
      ledger.entries.sort((a, b) => Number(big(a.tx_seq) - big(b.tx_seq)));
    };
    const r = await verify(ledger.verifier());
    expect(r).toMatchObject({ codes: [], state: { position: 12n, transactions: 12n } });
    expect(query(SQL.highest!)).toBe(1);
    // Waited for 3/7 only; 4/9 began later, so its seq is above the horizon.
    expect(query(SQL.writers!)).toBe(3);
  });

  it("a writer that does not end in time: no horizon, a reason, never a guess", async () => {
    const ledger = new FakeLedger(await activity());
    ledger.writers = Array.from({ length: 1_000 }, () => ["3/7"]);
    expect(await ledger.verifier().horizon()).toEqual({
      status: "incomplete",
      reason: "writers-unsettled",
      sqlState: null,
    });
  });

  it("the highest seq is read before the writers are", async () => {
    const ledger = new FakeLedger(await activity());
    await ledger.verifier().horizon();
    expect(ledger.sent).toEqual([SQL.highest, SQL.writers]);
  });
});

describe("the reader", () => {
  it("every statement only reads: one SELECT, no lock, no write, no sequence", () => {
    for (const [name, sql] of Object.entries(SQL)) {
      expect(sql, name).toMatch(/^SELECT /);
      expect(sql, name).not.toMatch(
        /;|\b(INSERT|UPDATE|DELETE|TRUNCATE|COMMIT|SET|FOR\s+(UPDATE|SHARE|NO KEY|KEY)|nextval|setval|pg_advisory\w*)\b/,
      );
      expect(sql, name).not.toContain("audit_log"); // the auditor may not read it
    }
  });

  it("a part is one verified snapshot that ends with ROLLBACK; a failing statement yields nothing", async () => {
    const ledger = new FakeLedger(await activity());
    const { state } = await ledger.verifier().part(startFullCheck(), LAST, "totals", SINCE);
    const kinds = {
      totals: (l: FakeLedger) => l.verifier().part(startFullCheck(), LAST, "totals", SINCE),
      touched: (l: FakeLedger) => l.verifier().part(EMPTY_STATE, LAST, "touched", SINCE),
      accounts: (l: FakeLedger) => l.verifier().accounts(state!, null),
    };
    const own = {
      totals: ["transactions", "entries", "unknownAccounts", "totals", "tailTotals"],
      touched: ["transactions", "accountsByPlayer", "openings", "tails", "totals", "tailTotals"],
      accounts: ["accountPage", "transactionsByAccount", "entriesByAccount", "tails"],
    };
    for (const [kind, read] of Object.entries(kinds)) {
      ledger.sent.length = 0;
      expect((await read(ledger)).status, kind).toBe("consistent");
      expect(ledger.sent.slice(0, 5)).toEqual(RECONCILER_STATEMENTS.slice(0, 5));
      expect(ledger.sent.at(-1)).toBe("ROLLBACK");
      expect(ledger.sent.filter((s) => s === "ROLLBACK")).toHaveLength(1);
      for (const name of own[kind as keyof typeof own]) {
        const broken = new FakeLedger(await activity());
        broken.failOn = SQL[name]!;
        const r = await read(broken);
        expect(r, `${kind} ${name}`).toMatchObject({
          ...{ status: "unavailable", reason: "query", sqlState: "57014" },
          ...{ state: null, discrepancies: [] },
        });
        expect(broken.sent.at(-1)).toBe("ROLLBACK");
      }
    }
  });

  it("the fingerprint names exactly these findings", () => {
    const d = { code: "seq-order", currency: AQC, count: 1n, samples: [5n] } as const;
    const base = fingerprintOf([d]);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintOf([{ ...d }])).toBe(base);
    for (const patch of [{ count: 2n }, { samples: [6n] }, { currency: "XTS" }]) {
      expect(fingerprintOf([{ ...d, ...patch }])).not.toBe(base);
    }
  });
});
