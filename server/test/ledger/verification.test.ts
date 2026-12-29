// P8-9 Economy, Checkpoint 2: verification part by part, WITHOUT PostgreSQL. The rows come from real
// wallet activity on the in-memory oracle. ledger/verification.ts is pure; LedgerVerifier runs over a
// fake connection that answers each of its statements from those rows. The fake is a model of the
// statements, NOT database evidence: that is pg-verifier.test.ts.
import { describe, expect, it } from "vitest";
import { AQC } from "../../src/ledger/economy";
import { withWrites } from "../../src/ledger/reconcile";
import { accountKey } from "../../src/ledger/types";
import {
  compareHistory,
  EMPTY_STATE,
  fingerprintOf,
  type HistorySummary,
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

  private answer(sql: string, v: unknown[]): Row[] {
    const [, settings, verify, role, schema, , currencies, accounts, , , rounds, lease] =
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
      case accounts:
        return this.accounts
          .filter((a) => v[0] === null || big(a.id) > big(v[0]))
          .slice(0, v[1] as number);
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
      case SQL.tail: {
        const sums = new Map<string, Row>();
        for (const e of this.entries) {
          const a = this.accounts.find((x) => x.id === e.account_id)!;
          if (big(e.tx_seq) <= big(v[0]) || a.owner_kind !== "player") continue;
          const old = sums.get(`${a.id}`);
          sums.set(`${a.id}`, {
            player_id: a.player_id,
            currency: a.currency,
            delta: `${big(old?.delta ?? "0") + big(e.amount_minor)}`,
            last_seq: e.tx_seq,
          });
        }
        return [...sums.values()];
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

/** Every part up to the horizon; the state, or the codes found. */
async function verify(
  v: LedgerVerifier,
  from: VerificationState = EMPTY_STATE,
  compare: "touched" | "all" = "all",
  since = SINCE,
): Promise<{ state: VerificationState | null; codes: string[]; parts: number }> {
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
const only = (n: number) => ({ limits: { maxTransactions: n } });

describe("the ledger in parts", () => {
  it("any size of part gives the same state as one part: position, balances, open bets and chain", async () => {
    const whole = await verify(new FakeLedger(await activity()).verifier());
    expect(whole).toMatchObject({ codes: [], parts: 1 });
    expect(whole.state).toMatchObject({ position: LAST, transactions: LAST });
    const aqc = whole.state!.carries.get(AQC)!;
    expect(aqc.balances.get(`player:${player(1)}:AQC`)).toBe(50_000n);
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
    const next = await verify(new FakeLedger(await activity()).verifier(), empty.state!, "touched");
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

  it("a changed row anywhere is found, also when only touched accounts are compared", async () => {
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
      for (const compare of ["all", "touched"] as const) {
        const ledger = new FakeLedger(await activity());
        change(ledger);
        const r = await verify(ledger.verifier(), EMPTY_STATE, compare);
        expect(r.state, what).toBeNull();
        if (what !== "missing account") expect(r.codes, what).toContain(code);
      }
    }
  });

  it("a last part that is exactly full compares the stored balances too", async () => {
    const ledger = new FakeLedger(await activity());
    ledger.account(player(2)).balance_minor = "1";
    for (const size of [4, 6, 12]) {
      expect((await verify(ledger.verifier(only(size)))).codes, `${size}`).toContain(
        "player-balance-mismatch",
      );
    }
  });

  it("an untouched account whose stored balance changed: the sum finds it at once, the full check names it", async () => {
    const ledger = new FakeLedger(await activity());
    const { state } = await verify(ledger.verifier());
    ledger.account(player(2)).balance_minor = "99601";
    expect((await verify(ledger.verifier(), state!, "touched")).codes).toEqual([
      "projection-total-mismatch",
    ]);
    expect((await verify(ledger.verifier())).codes).toEqual([
      "player-balance-mismatch",
      "projection-total-mismatch",
    ]);
  });

  it("a key used before the part, and a second settlement of an earlier bet, are found", async () => {
    const ledger = new FakeLedger(await activity());
    const first = await ledger.verifier(only(5)).part(EMPTY_STATE, 5n, "none", SINCE);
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
      const r = await ledger.verifier().part(EMPTY_STATE, through, "all", SINCE);
      expect([through, r.status, r.discrepancies]).toEqual([through, "consistent", []]);
    }
  });
});

describe("running totals", () => {
  const recomputed = (s: VerificationState) =>
    [...s.carries].map(([currency, c]) => {
      let total = 0n;
      for (const [key, balance] of c.balances) if (key.startsWith("player:")) total += balance;
      return [currency, total];
    });
  const running = (s: VerificationState) => [...s.carries].map(([c, x]) => [c, x.playersTotal]);

  it("equal the derived and the stored balances after every transaction, in parts of any size", async () => {
    const ledger = new FakeLedger(await activity());
    for (const size of [1, 2, 5, 12]) {
      let state = EMPTY_STATE;
      while (state.position < LAST) {
        state = (await ledger.verifier(only(size)).part(state, LAST, "none", SINCE)).state!;
        expect(running(state)).toEqual(recomputed(state));
      }
      const stored = [...state.carries.keys()].map((currency) => [
        currency,
        ledger.accounts
          .filter((a) => a.owner_kind === "player" && a.currency === currency)
          .reduce((n, a) => n + big(a.balance_minor), 0n),
      ]);
      expect(running(state)).toEqual(stored);
    }
  });

  it("a wrong one is found by both kinds of check, also if the stored sum was changed to match", async () => {
    const ledger = new FakeLedger(await activity());
    const { state } = await verify(ledger.verifier());
    const wrong = (compare: "touched" | "all", total = 0n) => {
      const aqc = state!.carries.get(AQC)!;
      const carries = new Map(state!.carries).set(AQC, {
        ...aqc,
        playersTotal: aqc.playersTotal + 1n,
      });
      ledger.account(player(2)).balance_minor = `${99_600n + total}`;
      return verify(ledger.verifier(), { ...state!, carries }, compare);
    };
    expect((await wrong("touched")).codes).toEqual(["projection-total-mismatch"]);
    expect((await wrong("all")).codes).toEqual(["projection-total-mismatch"]);
    expect((await wrong("all", 1n)).codes).toEqual([
      "player-balance-mismatch",
      "projection-total-mismatch",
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
    if (sql === SQL.tail && Number(v[0]) >= ledger.transactions.length) return [];
    if (sql === SQL.earlierKeys) return [];
    if (sql === RECONCILER_STATEMENTS[7]) {
      const from = v[0] === null ? 0 : Number(v[0]); // ids are 1, 2, 3, …
      return ledger.accounts.slice(from, from + (v[1] as number));
    }
    return slow(sql, v);
  };
  return ledger;
}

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
      const before = await ledger.verifier().part(EMPTY_STATE, 11n, "all", SINCE);
      expect((await verify(ledger.verifier(), before.state!, "touched")).codes).toEqual(want);
    });
  }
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
      const r = await verify(ledger.verifier(), EMPTY_STATE, "all", since);
      expect([since, r.codes]).toEqual([since, codes]);
    }
    ledger.tx(`grant:${player(1)}:initial`).created_us = "x"; // no time, no exemption
    expect((await verify(ledger.verifier(), EMPTY_STATE, "all", 5_001n)).codes).toContain(
      "malformed-row",
    );
  });
});

describe("the history of a position (what a record holds of it)", () => {
  it("of every position: a check from the first transaction, in parts of any size, has the same history there", async () => {
    const ledger = new FakeLedger(await activity());
    for (let at = 0n; at <= LAST; at += 1n) {
      const once = await ledger.verifier().part(EMPTY_STATE, at, "all", SINCE);
      const { position, transactions, chain } = summaryOf(once.state!);
      for (const size of [1, 5]) {
        let state = EMPTY_STATE;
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
    const { state } = await ledger.verifier().part(EMPTY_STATE, 7n, "all", SINCE);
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
    expect((await verify(ledger.verifier(), state!, "touched")).codes).toEqual([]);
    const full = await verify(ledger.verifier());
    expect(full.codes).toEqual([]);
    expect(sameHistory(full.state!, state!)).toBe(false);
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
    await ledger.verifier().part(EMPTY_STATE, LAST, "all", SINCE);
    expect(ledger.sent.slice(0, 5)).toEqual(RECONCILER_STATEMENTS.slice(0, 5));
    expect(ledger.sent.at(-1)).toBe("ROLLBACK");
    expect(ledger.sent.filter((s) => s === "ROLLBACK")).toHaveLength(1);
    for (const failOn of [SQL.transactions, SQL.entries, SQL.totals, SQL.tail]) {
      const broken = new FakeLedger(await activity());
      broken.failOn = failOn!;
      const r = await broken.verifier().part(EMPTY_STATE, LAST, "all", SINCE);
      expect(["incomplete", "unavailable"]).toContain(r.status);
      expect(r).toMatchObject({ sqlState: "57014", state: null, discrepancies: [] });
      expect(broken.sent.at(-1)).toBe("ROLLBACK");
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
