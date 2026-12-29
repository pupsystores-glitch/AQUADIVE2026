// Verification of the ledger part by part (P8-9 Economy, Checkpoint 2; docs/09 §23.3). PLAY MONEY ONLY.
//
// PURE. The ledger is examined in consecutive parts (reconcileDataset() with a continuation), so the
// cost of a check follows what is new, not the whole history. A VerificationState is everything a
// part hands on: the last seq examined, the derived balances, the open stakes, and a hash chain over
// every transaction with its entries. A state exists only for a history without a discrepancy: a part
// with a finding yields none, so nothing can continue past it.
//
// Projections. A player's stored balance belongs to the snapshot, which may already hold transactions
// after the state's position (`tail`). compareProjections() takes them out first. An incremental check
// compares the accounts it touched, and the sum of all balances per currency; a full one compares every
// account. The derived side of that sum is a running total, carried from part to part; the stored side
// is summed by PostgreSQL over every account, each time. A full check also sums the derived balances
// again: a running total that differs from them is a finding.
//
// Conditions. A full check starts from nothing, and must have the same history (compareHistory()) as
// what was verified before it: at the newest consistent position on record, the same count and chain
// (HistoryPoint; persistence/verification-records.ts); at the position of the incremental checks, also
// the same totals and open stakes (HistorySummary). No state is ever made from either.
//
// What a part cannot see: a transaction whose seq is not after the position it starts from. The
// reader (persistence/ledger-verifier.ts) starts a part only up to a position below which every
// transaction has ended.

import { createHash } from "node:crypto";
import { isLedgerId } from "./keys";
import { isBalance, isCurrencyCode } from "./money";
import {
  rawInt64,
  reconcileDataset,
  Tally,
  type DiscrepancySummary,
  type LedgerDataset,
  type RawAccountRow,
  type RawEntryRow,
  type RawTransactionRow,
} from "./reconciliation";
import type { EarlierFacts, LedgerCarry } from "./reconcile";
import { accountKey } from "./types";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
/** The chain of an empty history. */
export const CHAIN_START = sha256("aquadive|ledger-verification|v1");

export interface VerificationState {
  /** The last seq examined; 0 before the first. */
  readonly position: bigint;
  /** Transactions examined since the first. */
  readonly transactions: bigint;
  readonly chain: string;
  /** By currency. */
  readonly carries: ReadonlyMap<string, LedgerCarry>;
  /** The player accounts (accountKey()) with entries since their projection was last compared. */
  readonly touched: ReadonlySet<string>;
}

export const EMPTY_STATE: VerificationState = Object.freeze({
  position: 0n,
  transactions: 0n,
  chain: CHAIN_START,
  carries: new Map<string, LedgerCarry>(),
  touched: new Set<string>(),
});

/** The transactions after a state's position up to and including `through`, and what they name. */
export interface VerificationPart {
  readonly dataset: LedgerDataset;
  readonly through: bigint;
  readonly earlier: EarlierFacts;
  /** Since when an initial AQC grant must have the economy's amount (reconcile()). */
  readonly economySinceUs: bigint;
}

export interface PartResult {
  readonly discrepancies: readonly DiscrepancySummary[];
  /** null exactly when there is a discrepancy. */
  readonly state: VerificationState | null;
}

function extendChain(chain: string, tx: RawTransactionRow, legs: readonly RawEntryRow[]): string {
  return sha256(
    JSON.stringify([
      chain,
      ...[tx.seq, tx.key, tx.digest, tx.kind, tx.player_id, tx.currency, tx.bet_id],
      ...[tx.round_number, tx.authority_epoch, tx.amount_minor, tx.stake_minor, tx.entry_count],
      tx.created_us,
      legs.map((l) => [l.leg, l.account_id, l.currency, l.amount_minor]),
    ]),
  );
}

/** Examines the next part. `part.dataset.transactions` must be in seq order. */
export function verifyPart(state: VerificationState, part: VerificationPart): PartResult {
  const { dataset, through } = part;
  const result = reconcileDataset(dataset, {
    position: state.position,
    carries: state.carries,
    earlier: part.earlier,
    economySinceUs: part.economySinceUs,
  });
  if (result.status !== "consistent") {
    return Object.freeze({ discrepancies: result.discrepancies, state: null });
  }
  // Consistent: every row is well-formed, every entry has its transaction.
  const legs = new Map<unknown, RawEntryRow[]>();
  for (const e of dataset.entries) {
    const list = legs.get(e.tx_seq);
    if (list === undefined) legs.set(e.tx_seq, [e]);
    else list.push(e);
  }
  let chain = state.chain;
  for (const tx of dataset.transactions) {
    const own = legs.get(tx.seq)!;
    own.sort((a, b) => (rawInt64(a.leg)! < rawInt64(b.leg)! ? -1 : 1));
    chain = extendChain(chain, tx, own);
  }
  const touched = new Set(state.touched);
  const players = new Map(dataset.accounts.map((a) => [a.id, playerKey(a)]));
  for (const e of dataset.entries) {
    const key = players.get(e.account_id);
    if (key != null) touched.add(key);
  }
  return Object.freeze({
    discrepancies: Object.freeze([]),
    state: Object.freeze({
      position: through,
      transactions: state.transactions + BigInt(dataset.transactions.length),
      chain,
      carries: result.carries,
      touched,
    }),
  });
}

/** accountKey() of a raw player account row, or null if it is not one. */
function playerKey(a: Pick<RawAccountRow, "owner_kind" | "player_id" | "currency">): string | null {
  if (a.owner_kind !== "player" || !isLedgerId(a.player_id) || !isCurrencyCode(a.currency)) {
    return null;
  }
  return accountKey({ owner: "player", playerId: a.player_id, currency: a.currency });
}

/** The entries of one player account after a position, in the snapshot that also holds its balance. */
export interface RawTailRow {
  readonly player_id: unknown;
  readonly currency: unknown;
  readonly delta: unknown;
  readonly last_seq: unknown;
}
export interface RawTotalRow {
  readonly currency: unknown;
  /** The sum of all stored player balances. */
  readonly total: unknown;
}

const SUM_TEXT = /^-?[0-9]{1,40}$/;
const sum = (v: unknown) => (typeof v === "string" && SUM_TEXT.test(v) ? BigInt(v) : null);

interface Tail {
  readonly delta: bigint;
  readonly lastSeq: bigint;
  readonly currency: string;
}
/** By accountKey(), or null if a row is malformed. */
function tailOf(rows: readonly RawTailRow[]): Map<string, Tail> | null {
  const out = new Map<string, Tail>();
  for (const r of rows) {
    const key = playerKey({ ...r, owner_kind: "player" });
    const delta = sum(r.delta);
    const lastSeq = rawInt64(r.last_seq);
    if (key === null || delta === null || lastSeq === null || out.has(key)) return null;
    out.set(key, { delta, lastSeq, currency: r.currency as string });
  }
  return out;
}

const summed = (carry: LedgerCarry) => {
  let total = 0n;
  for (const [key, balance] of carry.balances) if (key.startsWith("player:")) total += balance;
  return total;
};

export interface ProjectionRows {
  /** "touched": the accounts in state.touched. "all": every account of the ledger. */
  readonly scope: "touched" | "all";
  readonly accounts: readonly RawAccountRow[];
  readonly tail: readonly RawTailRow[];
  readonly totals: readonly RawTotalRow[];
}

/** Compares stored player accounts with a state at whose position the history was examined. */
export function compareProjections(
  state: VerificationState,
  rows: ProjectionRows,
): readonly DiscrepancySummary[] {
  const tally = new Tally();
  const tail = tailOf(rows.tail);
  if (tail === null) tally.add("malformed-row", null);
  const seen = new Set<string>();
  for (const a of rows.accounts) {
    if (a.owner_kind !== "player") continue;
    const key = playerKey(a);
    const balance = rawInt64(a.balance_minor);
    const ledgerSeq = rawInt64(a.ledger_seq);
    if (key === null || balance === null || ledgerSeq === null) {
      tally.add("malformed-row", null);
      continue;
    }
    const currency = a.currency as string;
    if (seen.has(key)) tally.add("player-account-duplicate", currency);
    seen.add(key);
    const carry = state.carries.get(currency);
    const after = tail?.get(key);
    if (balance !== (carry?.balances.get(key) ?? 0n) + (after?.delta ?? 0n)) {
      tally.add("player-balance-mismatch", currency);
    }
    if (!isBalance(balance)) tally.add("player-balance-out-of-range", currency);
    if (ledgerSeq !== (after?.lastSeq ?? carry?.lastSeq.get(key) ?? 0n)) {
      tally.add("player-ledger-seq-mismatch", currency);
    }
    if (ledgerSeq === 0n) tally.add("player-account-empty", currency);
  }
  const expected: Iterable<string> =
    rows.scope === "touched"
      ? state.touched
      : [...state.carries.values()].flatMap((c) =>
          [...c.balances.keys()].filter((k) => k.startsWith("player:")),
        );
  for (const key of expected) {
    if (!seen.has(key)) tally.add("player-account-missing", key.slice(key.lastIndexOf(":") + 1));
  }

  // The sum also covers every account that was not compared one by one.
  const wrong = new Set<string>();
  const stored = new Map<string, bigint>();
  for (const r of rows.totals) {
    const total = sum(r.total);
    if (total === null || !isCurrencyCode(r.currency)) tally.add("malformed-row", null);
    else stored.set(r.currency, total);
  }
  const after = new Map<string, bigint>();
  for (const t of tail?.values() ?? []) {
    after.set(t.currency, (after.get(t.currency) ?? 0n) + t.delta);
  }
  for (const c of new Set([...stored.keys(), ...state.carries.keys(), ...after.keys()])) {
    const running = state.carries.get(c)?.playersTotal ?? 0n;
    if ((stored.get(c) ?? 0n) !== running + (after.get(c) ?? 0n)) wrong.add(c);
  }
  if (rows.scope === "all") {
    for (const [c, carry] of state.carries) if (carry.playersTotal !== summed(carry)) wrong.add(c);
  }
  for (const c of wrong) tally.add("projection-total-mismatch", c);
  return Object.freeze(tally.summaries());
}

/** The state once its touched accounts were compared. */
export const compared = (state: VerificationState): VerificationState =>
  Object.freeze({ ...state, touched: new Set<string>() });

/**
 * One discrepancy that is not attributable to a transaction: verified history is gone, or other totals
 * follow from it (cursor-ledger-mismatch), or it is another history (history-chain-mismatch). On record
 * neither can ever be cleared (migration 0013, D-3).
 */
export function historyDiscrepancy(
  code: "cursor-ledger-mismatch" | "history-chain-mismatch",
): readonly DiscrepancySummary[] {
  const tally = new Tally();
  tally.add(code, null);
  return Object.freeze(tally.summaries());
}

/** Names exactly these findings: same codes, currencies, counts and samples, same fingerprint. */
export function fingerprintOf(discrepancies: readonly DiscrepancySummary[]): string {
  return sha256(
    JSON.stringify(
      discrepancies.map((d) => [d.code, d.currency, d.count.toString(), d.samples.map(String)]),
    ),
  );
}

/** [currency, players, house, escrow, issuance], amounts as decimal text. */
type SummaryTotals = readonly [string, string, string, string, string];

/** What a consistent check has on record (integers as decimal text). */
export interface HistoryPoint {
  readonly position: string;
  readonly transactions: string;
  readonly chain: string;
}

/** A state in short form; no player or bet id. */
export interface HistorySummary extends HistoryPoint {
  readonly totals: readonly SummaryTotals[];
  /** The seqs of the open stakes, ascending. */
  readonly openStakes: readonly string[];
}

export function summaryOf(state: VerificationState): HistorySummary {
  const totals: SummaryTotals[] = [];
  const seqs: bigint[] = [];
  for (const [currency, carry] of [...state.carries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const system = (owner: string) => (carry.balances.get(`${owner}:${currency}`) ?? 0n).toString();
    totals.push([
      currency,
      carry.playersTotal.toString(),
      system("house"),
      system("escrow"),
      system("issuance"),
    ]);
    for (const stake of carry.openBets.values()) seqs.push(stake.seq);
  }
  return {
    position: state.position.toString(),
    transactions: state.transactions.toString(),
    chain: state.chain,
    totals,
    openStakes: seqs.sort((a, b) => (a < b ? -1 : 1)).map(String),
  };
}

/**
 * Compares the history a full check has at the position of `other` with what `other` says about it: a
 * point on record, or the state of the incremental checks. Empty: the same in every field.
 */
export function compareHistory(
  state: VerificationState,
  other: HistoryPoint | HistorySummary,
): readonly DiscrepancySummary[] {
  const own = summaryOf(state);
  if (
    own.position !== other.position ||
    own.transactions !== other.transactions ||
    own.chain !== other.chain
  ) {
    return historyDiscrepancy("history-chain-mismatch");
  }
  // The same transactions, but other totals or open stakes: `other` was not derived from them.
  const derived = (h: HistorySummary) => JSON.stringify([h.totals, h.openStakes]);
  return !("totals" in other) || derived(own) === derived(other)
    ? []
    : historyDiscrepancy("cursor-ledger-mismatch");
}
