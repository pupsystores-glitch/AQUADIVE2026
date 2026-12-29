// Ledger reconciliation over a raw database dataset (P8-9c-1; docs/09 §23.3). PLAY MONEY ONLY.
//
// PURE and OBSERVATIONAL. reconcileDataset() takes the rows a read-only reader loaded from ONE
// consistent snapshot (persistence/ledger-reconciler.ts) as raw driver values (64-bit integers as
// decimal text, ids as text) and reports every discrepancy it finds. It changes nothing, repairs
// nothing, credits or refunds nothing, raises no alert and stops no round. An indeterminate COMMIT
// is resolved by the caller retrying the same business command (its key decides, README §26), never
// by an inference drawn from a snapshot here.
//
// With a `continuation` the dataset is one PART of the ledger, the transactions after a position whose
// history was examined before (verification.ts): its accounts are only those its entries name, and the
// projected balances are not compared here.
//
// It adds to the P8-9a reconcile() (reused unchanged, once per currency) what only the stored rows
// show: committed transaction completeness (exactly `entry_count` legs numbered 1..entry_count);
// entries that are orphaned, duplicated, on an unknown account or in another currency; player legs
// of another player; one house, escrow and issuance account per currency; account ownership shape
// and currency; currencies that are not play money; references to unknown players (counted by the
// reader); empty committed player accounts; and the authority epoch of every
// transaction against the CURRENT lease and, if round-scoped, its round, as far as present state
// allows.
//
// Ordering. `seq` is allocation order, NOT global commit order (types.ts). The checks rely only on
// the orders the store guarantees: per player account seq follows commit order (row lock), and per
// bet a settlement's seq follows its stake's (subject lock). Rows are sorted by seq for reconcile(),
// which uses exactly those two orders (historic balances, stake before settlement).
//
// Epochs. The present lease epoch is an upper bound for every recorded epoch, and a round's
// admitting epoch a lower bound for every transaction in that round, while a settlement never
// carries an epoch below its stake's. These are necessary conditions only: present state cannot
// prove that an older epoch was the valid lease at the instant it was written. A grant belongs to no
// round: only the upper bound applies to it. A grant without an epoch predates migration 0011; it is
// unattributed, not a discrepancy, and nothing here can tell when it was really written.
//
// Output. Only safe codes, counts, the currency and at most SAMPLE_LIMIT transaction sequence
// numbers per code and currency. No player id, bet id, key, digest, amount or balance leaves here.

import { isAuthorityEpoch, isLedgerId, MAX_INT64 } from "./keys";
import { isCurrencyCode } from "./money";
import { reconcile, type EarlierFacts, type FindingCode, type LedgerCarry } from "./reconcile";
import type {
  AccountRef,
  Entry,
  LedgerTransaction,
  PlayerAccountState,
  SystemAccountOwner,
  TransactionKind,
} from "./types";

export type ReconciliationStatus = "consistent" | "discrepancies" | "incomplete" | "unavailable";

/** Codes found by this module in addition to reconcile()'s own (FindingCode). */
export type DatasetFindingCode =
  | "malformed-row"
  | "currency-invalid"
  | "account-duplicate"
  | "account-ownership-invalid"
  | "account-currency-unknown"
  | "account-player-unknown"
  | "system-account-missing"
  | "system-account-duplicate"
  | "player-account-empty"
  | "transaction-currency-unknown"
  | "transaction-player-unknown"
  | "transaction-incomplete"
  | "entry-count-mismatch"
  | "leg-numbering-invalid"
  | "entry-orphaned"
  | "entry-account-unknown"
  | "entry-currency-mismatch"
  | "entry-duplicate"
  | "player-leg-foreign"
  | "round-missing"
  | "authority-lease-invalid"
  | "epoch-above-lease"
  | "epoch-below-round"
  | "epoch-regression"
  // verification.ts:
  | "projection-total-mismatch"
  | "cursor-ledger-mismatch"
  | "history-chain-mismatch";

export type DiscrepancyCode = FindingCode | DatasetFindingCode;

/** Every code the report can carry, in report order. */
export const DISCREPANCY_CODES: readonly DiscrepancyCode[] = [
  "malformed-row",
  "currency-invalid",
  "account-duplicate",
  "account-ownership-invalid",
  "account-currency-unknown",
  "account-player-unknown",
  "system-account-missing",
  "system-account-duplicate",
  "player-account-empty",
  "transaction-currency-unknown",
  "transaction-player-unknown",
  "transaction-incomplete",
  "entry-count-mismatch",
  "leg-numbering-invalid",
  "entry-orphaned",
  "entry-account-unknown",
  "entry-currency-mismatch",
  "entry-duplicate",
  "player-leg-foreign",
  "round-missing",
  "authority-lease-invalid",
  "epoch-above-lease",
  "epoch-below-round",
  "epoch-regression",
  "seq-order",
  "duplicate-key",
  "invalid-field",
  "key-mismatch",
  "digest-mismatch",
  "posting-invalid",
  "posting-rule-mismatch",
  "stake-missing",
  "terminal-duplicate",
  "terminal-stake-mismatch",
  "replenishment-rule-violation",
  "initial-grant-violation",
  "player-balance-out-of-range",
  "bet-escrow-mismatch",
  "escrow-total-mismatch",
  "currency-unbalanced",
  "player-balance-mismatch",
  "player-ledger-seq-mismatch",
  "player-account-missing",
  "player-account-duplicate",
  "projection-total-mismatch",
  "cursor-ledger-mismatch",
  "history-chain-mismatch",
];

/** At most this many transaction sequence numbers are reported per code and currency. */
export const SAMPLE_LIMIT = 20;

/** One code in one currency (null: not attributable to one currency). */
export interface DiscrepancySummary {
  readonly code: DiscrepancyCode;
  readonly currency: string | null;
  readonly count: bigint;
  /** Up to SAMPLE_LIMIT distinct transaction seqs, ascending. */
  readonly samples: readonly bigint[];
}

// Raw rows, exactly as the reader's SELECTs return them (every 64-bit value as decimal text).
export interface RawCurrencyRow {
  readonly code: unknown;
  readonly minor_exponent: unknown;
  readonly is_play_money: unknown;
}
export interface RawAccountRow {
  readonly id: unknown;
  readonly owner_kind: unknown;
  readonly player_id: unknown;
  readonly currency: unknown;
  readonly balance_minor: unknown;
  readonly ledger_seq: unknown;
}
export interface RawTransactionRow {
  readonly seq: unknown;
  readonly key: unknown;
  readonly digest: unknown;
  readonly kind: unknown;
  readonly player_id: unknown;
  readonly currency: unknown;
  readonly bet_id: unknown;
  readonly round_number: unknown;
  readonly authority_epoch: unknown;
  readonly amount_minor: unknown;
  readonly stake_minor: unknown;
  readonly entry_count: unknown;
  /** created_at in microseconds since 1970. */
  readonly created_us: unknown;
}
export interface RawEntryRow {
  readonly tx_seq: unknown;
  readonly leg: unknown;
  readonly account_id: unknown;
  readonly currency: unknown;
  readonly amount_minor: unknown;
}
export interface RawRoundRow {
  readonly round_number: unknown;
  readonly authority_epoch: unknown;
}
export interface RawLeaseRow {
  readonly epoch: unknown;
}

/** Rows that reference a player who does not exist (counted in the database, never listed). */
export interface UnknownPlayerRefs {
  readonly accounts: bigint;
  readonly transactions: bigint;
  /** Up to SAMPLE_LIMIT seqs of such transactions. */
  readonly transactionSamples: readonly unknown[];
}

/** Everything one snapshot holds that reconciliation reads. */
export interface LedgerDataset {
  readonly currencies: readonly RawCurrencyRow[];
  readonly accounts: readonly RawAccountRow[];
  readonly transactions: readonly RawTransactionRow[];
  readonly entries: readonly RawEntryRow[];
  /** The rounds the transactions reference (as many as were found). */
  readonly rounds: readonly RawRoundRow[];
  /** The authority lease rows of game `aquadive` (exactly one is expected). */
  readonly leases: readonly RawLeaseRow[];
  readonly unknownPlayers: UnknownPlayerRefs;
}

export interface DatasetTotals {
  readonly currencies: number;
  readonly accounts: number;
  readonly transactions: number;
  readonly entries: number;
  readonly openBets: number;
  readonly settledBets: number;
}

/** What precedes a dataset that is only a part of the ledger. */
export interface DatasetContinuation {
  readonly position: bigint;
  /** By currency. */
  readonly carries: ReadonlyMap<string, LedgerCarry>;
  readonly earlier: EarlierFacts;
  /** reconcile()'s option of this name. */
  readonly economySinceUs?: bigint;
}

export interface DatasetReconciliation {
  /** "consistent" exactly when there is no discrepancy. */
  readonly status: "consistent" | "discrepancies";
  readonly discrepancies: readonly DiscrepancySummary[];
  readonly totals: DatasetTotals;
  /** By currency, for the next part. Meaningful only if consistent. */
  readonly carries: ReadonlyMap<string, LedgerCarry>;
}

const INT64_TEXT = /^-?[0-9]{1,19}$/;
const SMALL_INT_TEXT = /^-?[0-9]{1,5}$/;
const SYSTEM_OWNERS: readonly SystemAccountOwner[] = ["house", "escrow", "issuance"];
const OWNERS: readonly string[] = ["player", ...SYSTEM_OWNERS];

class Malformed extends Error {}

function int64(v: unknown): bigint {
  if (typeof v !== "string" || !INT64_TEXT.test(v)) throw new Malformed();
  const n = BigInt(v);
  if (n > MAX_INT64 || n < -MAX_INT64 - 1n) throw new Malformed();
  return n;
}
const optInt64 = (v: unknown): bigint | null => (v === null ? null : int64(v));
function str(v: unknown): string {
  if (typeof v !== "string") throw new Malformed();
  return v;
}
const optStr = (v: unknown): string | null => (v === null ? null : str(v));
function small(v: unknown): bigint {
  if (typeof v !== "string" || !SMALL_INT_TEXT.test(v)) throw new Malformed();
  return BigInt(v);
}
/** The 64-bit integer of a raw value, or null if it is not one. */
export function rawInt64(v: unknown): bigint | null {
  try {
    return int64(v);
  } catch {
    return null;
  }
}

interface Account {
  readonly id: bigint;
  readonly owner: string;
  readonly playerId: string | null;
  readonly currency: string;
  readonly balance: bigint | null;
  readonly ledgerSeq: bigint | null;
}
interface Tx {
  readonly seq: bigint;
  readonly key: string;
  readonly digest: string;
  readonly kind: string;
  readonly playerId: string;
  readonly currency: string;
  readonly betId: string | null;
  readonly roundNumber: bigint | null;
  readonly authorityEpoch: bigint | null;
  readonly amountMinor: bigint;
  readonly stakeMinor: bigint | null;
  readonly entryCount: bigint;
}
interface Leg {
  readonly txSeq: bigint;
  readonly leg: bigint;
  readonly accountId: bigint;
  readonly currency: string;
  readonly amountMinor: bigint;
}

/** Collects discrepancies by (code, currency) with bounded samples. */
export class Tally {
  private readonly groups = new Map<
    string,
    { code: DiscrepancyCode; currency: string | null; count: bigint; samples: Set<bigint> }
  >();

  add(code: DiscrepancyCode, currency: string | null, seq?: bigint | null): void {
    const id = `${code}|${currency ?? ""}`;
    let g = this.groups.get(id);
    if (g === undefined) {
      g = { code, currency, count: 0n, samples: new Set() };
      this.groups.set(id, g);
    }
    g.count += 1n;
    if (typeof seq === "bigint") g.samples.add(seq);
  }

  /** Adds a count found elsewhere (never zero). */
  addCount(code: DiscrepancyCode, currency: string | null, count: bigint, seqs: bigint[]): void {
    if (count <= 0n) return;
    this.add(code, currency, seqs[0]);
    const g = this.groups.get(`${code}|${currency ?? ""}`)!;
    g.count += count - 1n;
    for (const s of seqs.slice(1)) g.samples.add(s);
  }

  summaries(): DiscrepancySummary[] {
    const order = (c: DiscrepancyCode) => DISCREPANCY_CODES.indexOf(c);
    return [...this.groups.values()]
      .sort(
        (a, b) =>
          order(a.code) - order(b.code) || (a.currency ?? "").localeCompare(b.currency ?? ""),
      )
      .map((g) =>
        Object.freeze({
          code: g.code,
          currency: g.currency,
          count: g.count,
          samples: Object.freeze(
            [...g.samples].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).slice(0, SAMPLE_LIMIT),
          ),
        }),
      );
  }
}

const cmp = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Reconciles one snapshot's rows (see the file comment). Never throws on malformed data: every
 * malformed row is a `malformed-row` discrepancy and is left out of the remaining checks.
 */
export function reconcileDataset(
  dataset: LedgerDataset,
  continuation?: DatasetContinuation,
): DatasetReconciliation {
  const tally = new Tally();

  // Currencies.
  const currencies = new Set<string>();
  for (const row of dataset.currencies) {
    let code: string;
    let exponent: bigint;
    try {
      code = str(row.code);
      exponent = small(row.minor_exponent);
    } catch {
      tally.add("malformed-row", null);
      continue;
    }
    if (
      !isCurrencyCode(code) ||
      row.is_play_money !== true ||
      exponent < 0n ||
      exponent > 18n ||
      currencies.has(code)
    ) {
      tally.add("currency-invalid", isCurrencyCode(code) ? code : null);
    }
    currencies.add(code);
  }
  const currencyOf = (c: string) => (currencies.has(c) ? c : null);

  // Accounts.
  const accounts = new Map<bigint, Account>();
  const system = new Map<string, number>();
  const playerAccounts: Account[] = [];
  for (const row of dataset.accounts) {
    let a: Account;
    try {
      a = {
        id: int64(row.id),
        owner: str(row.owner_kind),
        playerId: optStr(row.player_id),
        currency: str(row.currency),
        balance: optInt64(row.balance_minor),
        ledgerSeq: optInt64(row.ledger_seq),
      };
    } catch {
      tally.add("malformed-row", null);
      continue;
    }
    const c = currencyOf(a.currency);
    if (accounts.has(a.id)) {
      tally.add("account-duplicate", c);
      continue;
    }
    accounts.set(a.id, a);
    if (c === null) tally.add("account-currency-unknown", null);
    const isPlayer = a.owner === "player";
    const shapeOk =
      OWNERS.includes(a.owner) &&
      (isPlayer
        ? isLedgerId(a.playerId) && a.balance !== null && a.ledgerSeq !== null
        : a.playerId === null && a.balance === null && a.ledgerSeq === null);
    if (!shapeOk) {
      tally.add("account-ownership-invalid", c);
      continue;
    }
    if (isPlayer) {
      playerAccounts.push(a);
      if (a.ledgerSeq === 0n) tally.add("player-account-empty", c);
    } else {
      const id = `${a.owner}:${a.currency}`;
      system.set(id, (system.get(id) ?? 0) + 1);
    }
  }
  for (const c of currencies) {
    for (const owner of SYSTEM_OWNERS) {
      const n = system.get(`${owner}:${c}`) ?? 0;
      if (n === 0) tally.add("system-account-missing", c);
      if (n > 1) tally.add("system-account-duplicate", c);
    }
  }

  const unknown = dataset.unknownPlayers;
  if (typeof unknown.accounts !== "bigint" || typeof unknown.transactions !== "bigint") {
    tally.add("malformed-row", null);
  } else {
    if (unknown.accounts > 0n) tally.addCount("account-player-unknown", null, unknown.accounts, []);
    if (unknown.transactions > 0n) {
      const seqs = unknown.transactionSamples
        .map(rawInt64)
        .filter((s): s is bigint => s !== null)
        .slice(0, SAMPLE_LIMIT);
      tally.addCount("transaction-player-unknown", null, unknown.transactions, seqs);
    }
  }

  // Transactions.
  const txs = new Map<bigint, Tx>();
  const createdAtUs = new Map<bigint, bigint>();
  const keys = new Set<string>();
  for (const row of dataset.transactions) {
    let t: Tx;
    let createdUs: bigint;
    try {
      createdUs = int64(row.created_us);
      t = {
        seq: int64(row.seq),
        key: str(row.key),
        digest: str(row.digest),
        kind: str(row.kind),
        playerId: str(row.player_id),
        currency: str(row.currency),
        betId: optStr(row.bet_id),
        roundNumber: optInt64(row.round_number),
        authorityEpoch: optInt64(row.authority_epoch),
        amountMinor: int64(row.amount_minor),
        stakeMinor: optInt64(row.stake_minor),
        entryCount: small(row.entry_count),
      };
    } catch {
      tally.add("malformed-row", null, rawInt64(row.seq));
      continue;
    }
    const c = currencyOf(t.currency);
    if (txs.has(t.seq)) {
      tally.add("seq-order", c, t.seq);
      continue;
    }
    txs.set(t.seq, t);
    createdAtUs.set(t.seq, createdUs);
    if (c === null) tally.add("transaction-currency-unknown", null, t.seq);
    // Duplicate keys are checked across currencies here; reconcile() runs per currency.
    if (keys.has(t.key)) tally.add("duplicate-key", c, t.seq);
    keys.add(t.key);
  }

  // Entries.
  const legsOf = new Map<bigint, Leg[]>();
  const seenAccount = new Set<string>();
  const seenLeg = new Set<string>();
  for (const row of dataset.entries) {
    let e: Leg;
    try {
      e = {
        txSeq: int64(row.tx_seq),
        leg: small(row.leg),
        accountId: int64(row.account_id),
        currency: str(row.currency),
        amountMinor: int64(row.amount_minor),
      };
    } catch {
      tally.add("malformed-row", null, rawInt64(row.tx_seq));
      continue;
    }
    const tx = txs.get(e.txSeq);
    if (tx === undefined) {
      tally.add("entry-orphaned", currencyOf(e.currency), e.txSeq);
      continue;
    }
    const c = currencyOf(tx.currency);
    const byAccount = `${e.txSeq}|${e.accountId}`;
    const byLeg = `${e.txSeq}|${e.leg}`;
    if (seenAccount.has(byAccount) || seenLeg.has(byLeg)) {
      tally.add("entry-duplicate", c, e.txSeq);
      continue;
    }
    seenAccount.add(byAccount);
    seenLeg.add(byLeg);
    const account = accounts.get(e.accountId);
    if (account === undefined) {
      tally.add("entry-account-unknown", c, e.txSeq);
    } else {
      if (e.currency !== tx.currency || e.currency !== account.currency) {
        tally.add("entry-currency-mismatch", c, e.txSeq);
      }
      if (account.owner === "player" && account.playerId !== tx.playerId) {
        tally.add("player-leg-foreign", c, e.txSeq);
      }
    }
    let list = legsOf.get(e.txSeq);
    if (list === undefined) legsOf.set(e.txSeq, (list = []));
    list.push(e);
  }

  // Completeness, then the reconcile() view of each transaction.
  const ordered = [...txs.values()].sort((a, b) => cmp(a.seq, b.seq));
  const byCurrency = new Map<string, LedgerTransaction[]>();
  for (const t of ordered) {
    const c = currencyOf(t.currency);
    const legs = (legsOf.get(t.seq) ?? []).sort((a, b) => cmp(a.leg, b.leg));
    if (legs.length === 0) {
      tally.add("transaction-incomplete", c, t.seq);
    } else {
      if (BigInt(legs.length) !== t.entryCount) tally.add("entry-count-mismatch", c, t.seq);
      if (!legs.every((l, i) => l.leg === BigInt(i + 1))) {
        tally.add("leg-numbering-invalid", c, t.seq);
      }
    }
    const entries: Entry[] = [];
    for (const l of legs) {
      const a = accounts.get(l.accountId);
      if (a === undefined || !OWNERS.includes(a.owner)) continue;
      const account: AccountRef =
        a.owner === "player"
          ? { owner: "player", playerId: a.playerId ?? "", currency: a.currency }
          : { owner: a.owner as SystemAccountOwner, currency: a.currency };
      entries.push({ account, currency: l.currency, amountMinor: l.amountMinor });
    }
    const view: LedgerTransaction = {
      kind: t.kind as TransactionKind,
      key: t.key,
      digest: t.digest,
      playerId: t.playerId,
      currency: t.currency,
      betId: t.betId,
      roundNumber: t.roundNumber,
      authorityEpoch: t.authorityEpoch,
      amountMinor: t.amountMinor,
      stakeMinor: t.stakeMinor,
      entries,
      seq: t.seq,
    };
    let list = byCurrency.get(t.currency);
    if (list === undefined) byCurrency.set(t.currency, (list = []));
    list.push(view);
  }

  // Authority epochs (necessary conditions only; see the file comment).
  let leaseEpoch: bigint | null = null;
  if (dataset.leases.length === 1) {
    try {
      const e = int64(dataset.leases[0]!.epoch);
      if (e >= 0n) leaseEpoch = e;
    } catch {
      leaseEpoch = null;
    }
  }
  if (leaseEpoch === null) tally.add("authority-lease-invalid", null);
  const rounds = new Map<bigint, bigint | null>();
  for (const row of dataset.rounds) {
    try {
      const n = int64(row.round_number);
      const e = int64(row.authority_epoch);
      rounds.set(n, e);
    } catch {
      tally.add("malformed-row", null);
    }
  }
  const stakeEpoch = new Map<string, bigint>();
  for (const carry of continuation?.carries.values() ?? []) {
    for (const [betId, s] of carry.openBets) {
      if (s.authorityEpoch !== null) stakeEpoch.set(betId, s.authorityEpoch);
    }
  }
  for (const t of ordered) {
    if (t.kind === "stake" && t.betId !== null && t.authorityEpoch !== null) {
      if (!stakeEpoch.has(t.betId)) stakeEpoch.set(t.betId, t.authorityEpoch);
    }
  }
  for (const t of ordered) {
    const c = currencyOf(t.currency);
    if (t.roundNumber !== null && !rounds.has(t.roundNumber)) {
      tally.add("round-missing", c, t.seq);
    }
    if (t.authorityEpoch === null || !isAuthorityEpoch(t.authorityEpoch)) continue;
    if (leaseEpoch !== null && t.authorityEpoch > leaseEpoch) {
      tally.add("epoch-above-lease", c, t.seq);
    }
    const admitted = t.roundNumber === null ? undefined : rounds.get(t.roundNumber);
    if (typeof admitted === "bigint" && t.authorityEpoch < admitted) {
      tally.add("epoch-below-round", c, t.seq);
    }
    if (t.kind !== "stake" && t.kind !== "grant" && t.betId !== null) {
      const s = stakeEpoch.get(t.betId);
      if (s !== undefined && t.authorityEpoch < s) tally.add("epoch-regression", c, t.seq);
    }
  }

  // The P8-9a rules, unchanged, once per currency (its findings carry no currency of their own).
  const projections = new Map<string, PlayerAccountState[]>();
  for (const a of playerAccounts) {
    let list = projections.get(a.currency);
    if (list === undefined) projections.set(a.currency, (list = []));
    list.push({
      playerId: a.playerId!,
      currency: a.currency,
      balanceMinor: a.balance!,
      ledgerSeq: a.ledgerSeq!,
    });
  }
  let openBets = 0;
  let settledBets = 0;
  const carries = new Map<string, LedgerCarry>(continuation?.carries);
  // A part without a transaction in a currency changes nothing there: its carry stays as it is.
  const partitions = new Set<string>(byCurrency.keys());
  if (continuation === undefined) for (const c of projections.keys()) partitions.add(c);
  for (const currency of [...partitions].sort()) {
    const opening = continuation?.carries.get(currency) ?? {
      position: 0n,
      balances: new Map(),
      playersTotal: 0n,
      lastSeq: new Map(),
      openBets: new Map(),
    };
    const report = reconcile(
      {
        transactions: byCurrency.get(currency) ?? [],
        playerAccounts: projections.get(currency) ?? [],
        createdAtUs,
      },
      {
        verifyDigests: true,
        projections: continuation === undefined,
        opening: { ...opening, position: continuation?.position ?? 0n },
        ...(continuation === undefined ? {} : { earlier: continuation.earlier }),
        ...(continuation?.economySinceUs === undefined
          ? {}
          : { economySinceUs: continuation.economySinceUs }),
      },
    );
    carries.set(currency, report.carry);
    openBets += report.openBets;
    settledBets += report.settledBets;
    const c = currencyOf(currency);
    for (const f of report.findings) {
      // Checked across currencies above, except against what precedes a part.
      if (f.code === "duplicate-key" && f.seq !== undefined) {
        const key = txs.get(f.seq)?.key;
        if (key === undefined || continuation?.earlier.keys.has(key) !== true) continue;
      }
      tally.add(f.code, c, f.seq);
    }
  }

  const discrepancies = tally.summaries();
  return Object.freeze({
    status: discrepancies.length === 0 ? "consistent" : "discrepancies",
    discrepancies: Object.freeze(discrepancies),
    totals: Object.freeze({
      currencies: dataset.currencies.length,
      accounts: dataset.accounts.length,
      transactions: dataset.transactions.length,
      entries: dataset.entries.length,
      openBets,
      settledBets,
    }),
    carries,
  });
}
