// P8-9 Economy, S-2: the two passes of a full check and the incremental parts against the existing
// rules, WITHOUT PostgreSQL. The reference is reconcileDataset() (with reconcile()), unchanged, over
// the whole ledger at once with every balance in memory. Seeded: random wallet activity on the
// in-memory oracle, most of it then damaged. Expected, for every ledger:
//   valid     both ways consistent, with the reference's totals and open stakes, in parts of any size;
//   damaged   neither way consistent. In one part, each pass tells exactly the reference's findings of
//             its kind, with the same counts and samples; the first pass that finds something ends it.
// The rows are cut into parts here, as ledger-verifier.ts does with SQL (verification.test.ts).
//
// Reproduce a failure with the case it names: DIFFERENTIAL_CASE=n npx vitest run <this file>
import { describe, expect, it } from "vitest";
import {
  verifyAccounts,
  type AccountPass,
  type AccountSlice,
  type RawSumRow,
} from "../../src/ledger/account-verification";
import { AQC } from "../../src/ledger/economy";
import { digestOf, replenishKey } from "../../src/ledger/keys";
import {
  reconcileDataset,
  type DiscrepancyCode,
  type DiscrepancySummary,
  type LedgerDataset,
  type RawAccountRow,
  type RawEntryRow,
  type RawTransactionRow,
} from "../../src/ledger/reconciliation";
import { accountKey } from "../../src/ledger/types";
import {
  accountsOf,
  compareTotals,
  confirmAccounts,
  EMPTY_STATE,
  startFullCheck,
  summaryOf,
  verifyPart,
  type VerificationState,
} from "../../src/ledger/verification";
import { AquaCoinWallet } from "../../src/settlement/internal-ledger-wallet";
import { MemoryLedgerStore } from "../helpers/memory-ledger-store";

type Row = Record<string, unknown>;
const XTS = "XTS";
const CASES = 400;
const ONLY = process.env.DIFFERENTIAL_CASE;
const big = (v: unknown) => BigInt(v as string);
const id = (prefix: string, n: number) =>
  `0190a0b0-0000-7000-8000-${prefix}${n.toString(16).padStart(12 - prefix.length, "0")}`;

/** mulberry32: random draws, never money. */
class Rng {
  constructor(private a: number) {}
  int(n: number): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  }
  pick<T>(from: readonly T[]): T {
    return from[this.int(from.length)]!;
  }
}

/** Random activity of four players in two currencies; refused commands leave nothing. */
async function activity(rng: Rng): Promise<MemoryLedgerStore> {
  const store = new MemoryLedgerStore();
  const wallet = new AquaCoinWallet(store);
  const open: { betId: string; playerId: string; currency: string; stakeMinor: bigint }[] = [];
  const steps = 20 + rng.int(60);
  for (let n = 1; n <= steps; n += 1) {
    store.nowMs += BigInt(rng.pick([0, 1, 3_600_000, 43_200_000, 86_400_000]));
    const playerId = id("a", 1 + rng.int(4));
    const currency = rng.pick([AQC, AQC, XTS]);
    const own = { playerId, currency, authorityEpoch: 1n };
    const what = rng.int(10);
    if (what < 2) {
      if (currency === AQC) await wallet.grantInitial(own);
      else await wallet.grant({ ...own, amountMinor: BigInt(1 + rng.int(5_000)) });
    } else if (what < 4) {
      await wallet.replenish({ playerId, authorityEpoch: 1n, requestId: id("c", n) });
    } else if (what < 7 || open.length === 0) {
      const key = accountKey({ owner: "player", playerId, currency });
      const balance = store.committedAccount(key)?.balanceMinor ?? 0n;
      const stakeMinor = rng.int(3) > 0 ? balance : balance / 3n;
      if (stakeMinor === 0n) continue;
      const betId = id("b", n);
      const r = await wallet.reserveStake({ ...own, betId, stakeMinor, roundNumber: 1n });
      if (r.status === "ok") open.push({ betId, playerId, currency, stakeMinor });
    } else {
      const [bet] = open.splice(rng.int(open.length), 1);
      const { stakeMinor, ...settled } = { ...bet!, authorityEpoch: 1n };
      const how = rng.int(6);
      if (how < 4) await wallet.settleLoss(settled);
      else if (how === 4) await wallet.voidBet(settled);
      else {
        const payoutMinor = stakeMinor + BigInt(rng.int(500));
        await wallet.settleWin({ ...settled, kind: rng.pick(["cashout", "jackpot"]), payoutMinor });
      }
    }
  }
  return store;
}

class Ledger {
  readonly accounts: Row[] = [];
  transactions: Row[] = [];
  entries: Row[] = [];

  constructor(store: MemoryLedgerStore) {
    const snap = store.timedSnapshot();
    const ids = new Map<string, string>();
    const add = (key: string, row: Row) => {
      ids.set(key, `${ids.size + 1}`);
      this.accounts.push({ id: ids.get(key), ...row });
    };
    for (const currency of [AQC, XTS]) {
      for (const owner_kind of ["house", "escrow", "issuance"]) {
        const none = { player_id: null, balance_minor: null, ledger_seq: null };
        add(`${owner_kind}:${currency}`, { owner_kind, currency, ...none });
      }
    }
    for (const { playerId, currency, balanceMinor, ledgerSeq } of snap.playerAccounts) {
      add(accountKey({ owner: "player", playerId, currency }), {
        ...{ owner_kind: "player", player_id: playerId, currency },
        ...{ balance_minor: `${balanceMinor}`, ledger_seq: `${ledgerSeq}` },
      });
    }
    const text = (v: bigint | null) => (v === null ? null : `${v}`);
    for (const t of snap.transactions) {
      this.transactions.push({
        ...{ seq: `${t.seq}`, key: t.key, digest: t.digest, kind: t.kind, player_id: t.playerId },
        ...{ currency: t.currency, bet_id: t.betId, round_number: text(t.roundNumber) },
        ...{ authority_epoch: text(t.authorityEpoch), amount_minor: `${t.amountMinor}` },
        ...{ stake_minor: text(t.stakeMinor), entry_count: `${t.entries.length}` },
        created_us: `${snap.createdAtUs.get(t.seq)!}`,
      });
      t.entries.forEach((e, i) =>
        this.entries.push({
          ...{ tx_seq: `${t.seq}`, leg: `${i + 1}`, account_id: ids.get(accountKey(e.account)) },
          ...{ currency: e.currency, amount_minor: `${e.amountMinor}` },
        }),
      );
    }
  }

  get end(): bigint {
    return this.transactions.length === 0 ? 0n : big(this.transactions.at(-1)!.seq);
  }
  get players(): Row[] {
    return this.accounts.filter((a) => a.owner_kind === "player");
  }
  /** Stores what the entries say, as PostgreSQL would have. */
  project(): void {
    for (const a of this.players) {
      const own = this.entries.filter((e) => e.account_id === a.id);
      a.balance_minor = `${own.reduce((n, e) => n + big(e.amount_minor), 0n)}`;
      a.ledger_seq = own.length === 0 ? "0" : own.at(-1)!.tx_seq;
    }
  }

  dataset(after: bigint, through: bigint, all: boolean): LedgerDataset {
    const within = (seq: unknown) => big(seq) > after && big(seq) <= through;
    const transactions = this.transactions.filter((t) => within(t.seq));
    const entries = this.entries.filter((e) => within(e.tx_seq));
    const named = new Set(entries.map((e) => e.account_id));
    return {
      currencies: [AQC, XTS].map((code) => ({ code, minor_exponent: "2", is_play_money: true })),
      accounts: this.accounts.filter((a) => all || a.owner_kind !== "player" || named.has(a.id)),
      transactions,
      entries,
      rounds: [{ round_number: "1", authority_epoch: "1" }],
      leases: [{ epoch: "1" }],
      unknownPlayers: { accounts: 0n, transactions: 0n, transactionSamples: [] },
    } as unknown as LedgerDataset;
  }

  sums(accounts: readonly Row[], within: (seq: bigint) => boolean): RawSumRow[] {
    return accounts.flatMap((a) => {
      const own = this.entries.filter((e) => e.account_id === a.id && within(big(e.tx_seq)));
      if (own.length === 0) return [];
      const amount = own.reduce((n, e) => n + big(e.amount_minor), 0n);
      return [{ id: a.id, amount: `${amount}`, last_seq: own.at(-1)!.tx_seq }];
    });
  }
  totals(rows: readonly Row[], amount: string) {
    const out = new Map<string, bigint>();
    const currencies = new Map(this.players.map((a) => [a.id, a.currency as string]));
    for (const r of rows) {
      const c = currencies.get(r.account_id ?? r.id);
      if (c !== undefined) out.set(c, (out.get(c) ?? 0n) + big(r[amount]));
    }
    return [...out].map(([currency, total]) => ({ currency, total: `${total}` }));
  }
}

interface Result {
  state: VerificationState | null;
  found: readonly DiscrepancySummary[];
  /** What ended it: a pass, or the sum of all balances. */
  by: "transactions" | "totals" | "accounts" | null;
}
const DAY_US = 86_400_000_000n;
/** Since the second day, an initial AQC grant is judged by the economy's amount. */
const SINCE = DAY_US;

/** The transaction pass, or incremental parts, up to the end; `size`: transactions per part. */
function byTransaction(l: Ledger, start: VerificationState, size: () => number): Result {
  let state = start;
  while (state.position < l.end) {
    const after = state.position;
    const next = l.transactions.filter((t) => big(t.seq) > after).slice(0, size());
    const through = next.length === 0 ? l.end : big(next.at(-1)!.seq);
    const earlier = l.transactions.filter((t) => big(t.seq) <= after);
    const replenishedAtUs = new Map<string, bigint>();
    const initialGrants = new Set<string>();
    for (const t of earlier) {
      if (t.key === `grant:${t.player_id}:initial`) {
        initialGrants.add(`player:${t.player_id}:${t.currency}`);
      }
      if (!`${t.key}`.includes(":replenish:")) continue;
      const key = `player:${t.player_id}:${t.currency}`;
      const [at, old] = [big(t.created_us), replenishedAtUs.get(key)];
      if (old === undefined || at > old) replenishedAtUs.set(key, at);
    }
    const players = new Set(next.map((t) => t.player_id));
    const named = new Set(
      l.entries.filter((e) => next.some((t) => t.seq === e.tx_seq)).map((e) => e.account_id),
    );
    const concerned = l.players.filter((a) => players.has(a.player_id) || named.has(a.id));
    const r = verifyPart(state, {
      dataset: l.dataset(after, through, false),
      through,
      earlier: {
        keys: new Set(earlier.map((t) => `${t.key}`)),
        initialGrants,
        replenishedAtUs,
      },
      economySinceUs: SINCE,
      concerned:
        start.pending !== null
          ? null
          : {
              accounts: concerned as unknown as RawAccountRow[],
              openings: l.sums(concerned, (seq) => seq <= after),
              tails: l.sums(concerned, (seq) => seq > through),
            },
    });
    if (r.status === "discrepancies") {
      return { state: null, found: r.discrepancies, by: "transactions" };
    }
    if (r.status !== "consistent") throw new Error(r.status);
    state = r.state;
  }
  const found = compareTotals(state, { stored: l.totals(l.players, "balance_minor"), tails: [] });
  return found.length > 0 ? { state: null, found, by: "totals" } : { state, found, by: null };
}

/** The account pass; `size`: transactions per part. */
function byAccount(l: Ledger, state: VerificationState, size: () => number): Result {
  const order = (a: Row) => `${a.player_id}:${a.currency}:${`${a.id}`.padStart(9, "0")}`;
  const accounts = l.players.sort((a, b) => (order(a) < order(b) ? -1 : 1));
  let pass: AccountPass = accountsOf(state);
  for (let at = 0; at < accounts.length;) {
    let left = size();
    const slices: AccountSlice[] = [];
    let from = pass.current?.position ?? 0n;
    while (left > 0 && at < accounts.length) {
      const account = accounts[at]!;
      const mine = l.transactions.filter(
        (t) =>
          t.player_id === account.player_id && t.currency === account.currency && big(t.seq) > from,
      );
      const transactions = mine.slice(0, left);
      left -= transactions.length;
      const until = transactions.length < mine.length ? big(transactions.at(-1)!.seq) : null;
      const last = until ?? pass.through;
      slices.push({
        account: account as unknown as RawAccountRow,
        transactions: transactions as unknown as RawTransactionRow[],
        entries: l.entries.filter(
          (e) => e.account_id === account.id && big(e.tx_seq) > from && big(e.tx_seq) <= last,
        ) as unknown as RawEntryRow[],
        until,
        tail: null,
      });
      if (until !== null) break;
      at += 1;
      from = 0n;
    }
    const r = verifyAccounts(pass, slices);
    // The rows do not change here, so the passes must always agree.
    if (r.status === "disagreement") throw new Error(r.status);
    if (r.status === "discrepancies") {
      return { state: null, found: r.discrepancies, by: "accounts" };
    }
    pass = r.pass;
  }
  const r = confirmAccounts(state, pass);
  if (r.status !== "consistent") throw new Error(r.status);
  return { state: r.state, found: [], by: null };
}
function fullCheck(l: Ledger, size: () => number): Result {
  const first = byTransaction(l, startFullCheck(), size);
  return first.state === null ? first : byAccount(l, first.state, size);
}

/** Findings that need one player's balance, earlier transactions or stored account. */
const BY_ACCOUNT: readonly DiscrepancyCode[] = [
  "player-balance-out-of-range",
  "replenishment-rule-violation",
  "player-balance-mismatch",
  "player-ledger-seq-mismatch",
  "player-account-missing",
  "player-account-empty",
];
/** The existing rules over the whole ledger: with the stored accounts, and with the economy's time. */
function reference(l: Ledger) {
  const dataset = l.dataset(-1n, l.end, true);
  const whole = reconcileDataset(dataset);
  const dated = reconcileDataset(dataset, {
    position: 0n,
    carries: new Map(),
    earlier: { keys: new Set(), initialGrants: new Set(), replenishedAtUs: new Map() },
    economySinceUs: SINCE,
  }).discrepancies.filter((d) => d.code === "initial-grant-violation");
  const found = [...whole.discrepancies, ...dated];
  return {
    carries: whole.carries,
    transactions: found.filter((d) => !BY_ACCOUNT.includes(d.code)),
    accounts: found.filter((d) => BY_ACCOUNT.includes(d.code)),
  };
}

type Damage = (l: Ledger, rng: Rng) => void;
const entriesOf = (l: Ledger, t: Row) => l.entries.filter((e) => e.tx_seq === t.seq);
const remove = (l: Ledger, t: Row) => {
  l.transactions = l.transactions.filter((x) => x !== t);
  l.entries = l.entries.filter((e) => e.tx_seq !== t.seq);
};
const some = (l: Ledger, rng: Rng, which: (t: Row) => boolean = () => true) =>
  rng.pick(l.transactions.filter(which)) as Row | undefined;
const DAMAGE: Record<string, Damage> = {
  balance: (l, rng) => {
    const a = rng.pick(l.players);
    a.balance_minor = `${big(a.balance_minor) + rng.pick([1n, -1n, 700n])}`;
  },
  "two balances": (l, rng) => {
    const own = l.players.filter((a) => a.currency === AQC);
    if (own.length < 2) return;
    own[0]!.balance_minor = `${big(own[0]!.balance_minor) + 9n}`;
    own.at(-1)!.balance_minor = `${big(own.at(-1)!.balance_minor) - 9n}`;
    void rng;
  },
  "stored seq": (l, rng) => void (rng.pick(l.players).ledger_seq = rng.pick(["0", "1", "999"])),
  digest: (l, rng) => void (some(l, rng)!.digest = "0".repeat(64)),
  amount: (l, rng) => {
    const t = some(l, rng)!;
    t.amount_minor = `${big(t.amount_minor) + 1n}`;
  },
  entry: (l, rng) => {
    const e = rng.pick(l.entries);
    e.amount_minor = `${big(e.amount_minor) + 1n}`;
  },
  "missing entry": (l, rng) => {
    const e = rng.pick(l.entries);
    l.entries = l.entries.filter((x) => x !== e);
  },
  "missing transaction": (l, rng) => {
    remove(l, some(l, rng)!);
  },
  // Rewritten so that every row and every stored balance fits: only the history itself can show it.
  "forgotten transaction": (l, rng) => {
    remove(l, some(l, rng)!);
    l.project();
  },
  "forgotten loss": (l, rng) => {
    const t = some(l, rng, (x) => x.kind === "loss");
    if (t !== undefined) remove(l, t);
    l.project();
  },
  "smaller grant": (l, rng) => {
    const t = some(l, rng, (x) => x.kind === "grant");
    if (t === undefined) return;
    t.amount_minor = "1";
    if (`${t.key}`.endsWith(":initial")) {
      const facts = { playerId: `${t.player_id}`, currency: `${t.currency}`, amountMinor: 1n };
      t.digest = digestOf({ kind: "grant", ...facts });
    }
    for (const e of entriesOf(l, t)) e.amount_minor = big(e.amount_minor) < 0n ? "-1" : "1";
    l.project();
  },
  "creation time": (l, rng) => {
    const t = some(l, rng, (x) => `${x.key}`.includes(":replenish:")) ?? some(l, rng)!;
    t.created_us = `${big(t.created_us) + rng.pick([1n, -1n, DAY_US, -DAY_US])}`;
  },
  // Every row and balance fits it, and the key of the player's initial grant exists: in XTS.
  "replenished without an AQC grant": (l, rng) => {
    const g = some(l, rng, (x) => x.key === `grant:${x.player_id}:initial` && x.currency === XTS);
    if (g === undefined) return;
    const playerId = `${g.player_id}`;
    let own = l.players.find((a) => a.player_id === playerId && a.currency === AQC);
    if (own === undefined) {
      own = { id: `${l.accounts.length + 1}`, owner_kind: "player", player_id: playerId };
      own.currency = AQC;
      l.accounts.push(own);
    }
    const last = l.transactions.at(-1)!;
    const seq = `${big(last.seq) + 1n}`;
    const facts = { playerId, requestId: id("d", 1), currency: AQC, amountMinor: 50_000n };
    l.transactions.push({
      ...{ ...g, seq, key: replenishKey(playerId, facts.requestId), currency: AQC },
      ...{ digest: digestOf({ kind: "replenish", ...facts }), amount_minor: "50000" },
      created_us: last.created_us,
    });
    const issuance = l.accounts.find((a) => a.owner_kind === "issuance" && a.currency === AQC)!;
    for (const [leg, account_id, amount_minor] of [
      ["1", issuance.id, "-50000"],
      ["2", own.id, "50000"],
    ]) {
      l.entries.push({ tx_seq: seq, leg, account_id, currency: AQC, amount_minor });
    }
    l.project();
  },
  epoch: (l, rng) => void (some(l, rng)!.authority_epoch = "2"),
  round: (l, rng) => {
    const t = some(l, rng, (x) => x.kind !== "grant");
    if (t !== undefined) t.round_number = "2";
  },
  player: (l, rng) => void (some(l, rng)!.player_id = id("a", 1 + rng.int(4))),
};

describe("against the existing rules, over the whole ledger at once", () => {
  it(`${CASES} random ledgers, valid and damaged`, async () => {
    const seen = new Map<string, number>();
    const count = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
    const names = Object.keys(DAMAGE);
    for (let n = 0; n < CASES; n += 1) {
      if (ONLY !== undefined && ONLY !== `${n}`) continue;
      const rng = new Rng(0x5a2 + n * 7_919);
      const l = new Ledger(await activity(rng));
      if (l.transactions.length === 0 || l.players.length === 0) continue;
      const damage = n % 5 === 0 ? "none" : names[n % names.length]!;
      DAMAGE[damage]?.(l, rng);
      const label = `case ${n}, ${damage}`;
      const ref = reference(l);
      const valid = ref.transactions.length + ref.accounts.length === 0;
      count(valid ? "valid" : "damaged");

      const whole = () => l.transactions.length + 1;
      const one = fullCheck(l, whole);
      const incremental = byTransaction(l, EMPTY_STATE, whole);
      const sizes = [() => 1, () => 1 + rng.int(9), () => 1 + rng.int(9)];
      const split = sizes.flatMap((size) => [
        fullCheck(l, size),
        byTransaction(l, EMPTY_STATE, size),
      ]);
      const all = [one, incremental, ...split];

      if (valid) {
        for (const r of all) {
          expect([label, r.found, r.state?.pending]).toEqual([label, [], null]);
          expect(summaryOf(r.state!), label).toEqual(summaryOf(one.state!));
          for (const [c, carry] of r.state!.carries) {
            const expected = ref.carries.get(c)!;
            const system = [...expected.balances].filter(([key]) => !key.startsWith("player:"));
            expect(new Map(carry.balances), label).toEqual(new Map(system));
            expect(carry.playersTotal, label).toBe(expected.playersTotal);
            expect(new Set(carry.openBets.keys()), label).toEqual(
              new Set(expected.openBets.keys()),
            );
          }
        }
        continue;
      }
      for (const r of all) expect([label, r.state]).toEqual([label, null]);
      count(damage);
      count(`by ${one.by}`);
      if (one.by === "totals") {
        // Two sums that differ; which account it is, the reference says, or an incremental part.
        expect([label, ref.transactions]).toEqual([label, []]);
        expect(ref.accounts.map((d) => d.code)).toContain("player-balance-mismatch");
      } else {
        const kind = one.by === "transactions" ? ref.transactions : ref.accounts;
        expect([label, one.found]).toEqual([label, kind]);
        if (one.by === "accounts") expect([label, ref.transactions]).toEqual([label, []]);
      }
      // In parts: no finding the reference does not have, but for those that name a part's view: a bet
      // that is still open at its end, or was settled before it.
      const known = new Set<DiscrepancyCode>([
        ...(["stake-missing", "bet-escrow-mismatch", "escrow-total-mismatch"] as const),
        "projection-total-mismatch",
      ]);
      for (const d of [...ref.transactions, ...ref.accounts]) known.add(d.code);
      for (const r of all) {
        for (const d of r.found)
          expect([label, d.code, known.has(d.code)]).toEqual([label, d.code, true]);
      }
      for (const d of one.found) count(d.code);
    }
    if (process.env.DIFFERENTIAL_SHOW) console.log(seen);
    if (ONLY !== undefined) return;
    // Every kind of outcome occurred.
    const least = {
      ...{ valid: 80, damaged: 150, "by transactions": 80, "by totals": 10, "by accounts": 30 },
      ...{ "player-balance-out-of-range": 5, "replenishment-rule-violation": 5 },
      ...{ "player-balance-mismatch": 5, "player-ledger-seq-mismatch": 5 },
      "replenished without an AQC grant": 10,
    };
    for (const [what, min] of Object.entries(least)) {
      expect([what, (seen.get(what) ?? 0) >= min, seen.get(what)]).toEqual([
        ...[what, true],
        seen.get(what),
      ]);
    }
  }, 60_000);
});
