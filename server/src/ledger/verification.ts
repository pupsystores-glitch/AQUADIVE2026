// Verification of the ledger part by part (P8-9 Economy, Checkpoint 2; docs/09 §23.3). PLAY MONEY ONLY.
//
// PURE. The ledger is examined in consecutive parts (reconcileDataset() with a continuation), so the
// cost of a check follows what is new, not the whole history. A VerificationState is everything a
// part hands on: the last seq examined, the system balances, the running total of the player balances,
// the open stakes, and a hash chain over every transaction with its entries. It holds NO player's
// balance. A state exists only for a history without a discrepancy: a part with a finding yields none,
// so nothing can continue past it.
//
// Two kinds of part (README §39.11, S-2):
//   transaction pass   of a full check (`pending` is set). Every rule but those that need one player's
//                      balance. Those are the account pass's (account-verification.ts), which reads the
//                      same history again by account; confirmAccounts() joins the two.
//   incremental        (`pending` is null). Every rule. The opening balance of each account the part
//                      concerns is the sum of that account's own entries up to the position, NEVER its
//                      stored balance, and the stored balance is compared at the end of the part.
//
// Stored balances belong to the snapshot, which may already hold transactions after the part (`tails`):
// they are taken out first. compareTotals() compares the sum of all balances per currency, which also
// covers every account that no part concerned. Its derived side is the running total, carried from
// part to part; the stored side is summed by PostgreSQL over every account, each time. The account pass
// also sums the derived balances again: a running total that differs from them is a finding.
//
// Open stakes are the one collection that grows with the ledger's state instead of a part. They are
// never dropped: above a limit the check has no result. What a part finds comes first.
//
// Conditions. A full check starts from nothing, and must have the same history (compareHistory()) as
// what was verified before it: at the newest consistent position on record, the same count and chain
// (HistoryPoint; persistence/verification-records.ts); at the position of the incremental checks, also
// the same totals and open stakes (HistorySummary). No state is ever made from either.
//
// What a part cannot see: a transaction whose seq is not after the position it starts from. The
// reader (persistence/ledger-verifier.ts) starts a part only up to a position below which every
// transaction has ended.

import { createHash, randomBytes } from "node:crypto";
import {
  addRows,
  compareStored,
  entrySums,
  NO_ROWS,
  playerKey,
  rawSum,
  sameRows,
  startAccounts,
  type AccountPass,
  type EntrySum,
  type RawSumRow,
  type RowSums,
} from "./account-verification";
import { isCurrencyCode } from "./money";
import {
  rawInt64,
  reconcileDataset,
  Tally,
  type DiscrepancyCode,
  type DiscrepancySummary,
  type LedgerDataset,
  type RawAccountRow,
  type RawEntryRow,
  type RawTransactionRow,
} from "./reconciliation";
import type { EarlierFacts, LedgerCarry } from "./reconcile";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
/** The chain of an empty history. */
export const CHAIN_START = sha256("aquadive|ledger-verification|v1");

/**
 * Operational: most stakes without a settlement at the horizon of a check. Four completely full rounds
 * (4 x 4,096 bets, scheduler/bet-book.ts MAX_BETS_PER_ROUND; test/ledger/boundaries.test.ts pins both
 * limits). One round is open at a time, so more means that settlement has stopped. PROVISIONAL.
 */
export const MAX_OPEN_STAKES = 16_384;
/**
 * Historical: most of them where any other part ends. It bounds memory only, because stakes that were
 * open there may be settled long since: 32 full rounds. PROVISIONAL, for local qualification. While a
 * part is examined there can be one more for each of its transactions.
 */
export const MAX_HISTORICAL_STAKES = 131_072;

export interface VerificationState {
  /** The last seq examined; 0 before the first. */
  readonly position: bigint;
  /** Transactions examined since the first. */
  readonly transactions: bigint;
  readonly chain: string;
  /** By currency. `balances` holds the system accounts only, `lastSeq` nothing. */
  readonly carries: ReadonlyMap<string, LedgerCarry>;
  /** What the account pass must still confirm; null: every account is verified up to `position`. */
  readonly pending: { readonly key: Uint8Array; readonly rows: RowSums } | null;
}

/** Nothing examined. Incremental parts can continue from it: an empty history needs no account pass. */
export const EMPTY_STATE: VerificationState = Object.freeze({
  position: 0n,
  transactions: 0n,
  chain: CHAIN_START,
  carries: new Map<string, LedgerCarry>(),
  pending: null,
});

/** The beginning of a full check, with a key of its own (account-verification.ts). */
export const startFullCheck = (key: Uint8Array = randomBytes(32)): VerificationState =>
  Object.freeze({ ...EMPTY_STATE, pending: Object.freeze({ key, rows: NO_ROWS }) });

/** The accounts an incremental part concerns, in the part's snapshot. */
export interface ConcernedAccounts {
  /** Every account of every player with a transaction in the part, and every one its entries name. */
  readonly accounts: readonly RawAccountRow[];
  /** Their entries up to the state's position. */
  readonly openings: readonly RawSumRow[];
  /** Their entries after `through`. */
  readonly tails: readonly RawSumRow[];
}

/** The transactions after a state's position up to and including `through`, and what they name. */
export interface VerificationPart {
  readonly dataset: LedgerDataset;
  readonly through: bigint;
  readonly earlier: EarlierFacts;
  /** Since when an initial AQC grant must have the economy's amount (reconcile()). */
  readonly economySinceUs: bigint;
  /** null exactly in the transaction pass. */
  readonly concerned: ConcernedAccounts | null;
}

export type PartResult =
  | { readonly status: "consistent"; readonly state: VerificationState }
  | { readonly status: "discrepancies"; readonly discrepancies: readonly DiscrepancySummary[] }
  /** No rule is broken, but nothing may continue from `state`: it is only to be compared. */
  | { readonly status: "open-stake-limit"; readonly state: VerificationState };

/** A history as far as it was read: how much, and the hash chain over it. */
export interface HistoryRead {
  readonly position: bigint;
  readonly transactions: bigint;
  readonly chain: string;
}
export const HISTORY_START: HistoryRead = Object.freeze({
  position: 0n,
  transactions: 0n,
  chain: CHAIN_START,
});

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

/** Need a player's balance, earlier transactions or stored account: the account pass examines them. */
const ACCOUNT_CODES: readonly DiscrepancyCode[] = [
  "player-balance-out-of-range",
  "replenishment-rule-violation",
  "player-account-empty",
];

/**
 * `read` with the next rows, up to `through`. Applies no rule: whatever the rows are, they give the
 * same chain exactly if they are the same rows. `transactions` must be in seq order.
 */
export function extendHistory(
  read: HistoryRead,
  transactions: readonly RawTransactionRow[],
  entries: readonly RawEntryRow[],
  through: bigint,
): HistoryRead {
  const legs = new Map<unknown, RawEntryRow[]>();
  for (const e of entries) {
    const list = legs.get(e.tx_seq);
    if (list === undefined) legs.set(e.tx_seq, [e]);
    else list.push(e);
  }
  let { chain } = read;
  for (const tx of transactions) {
    const own = legs.get(tx.seq) ?? [];
    legs.delete(tx.seq);
    own.sort((a, b) => ((rawInt64(a.leg) ?? 0n) < (rawInt64(b.leg) ?? 0n) ? -1 : 1));
    chain = extendChain(chain, tx, own);
  }
  // Entries without a transaction: no consistent history has one.
  if (legs.size > 0) chain = sha256(JSON.stringify([chain, "orphaned", [...legs.values()]]));
  return Object.freeze({
    position: through,
    transactions: read.transactions + BigInt(transactions.length),
    chain,
  });
}

const isPlayerKey = (key: string) => key.startsWith("player:");
const found = (discrepancies: readonly DiscrepancySummary[]) =>
  ({ status: "discrepancies", discrepancies: Object.freeze(discrepancies) }) as const;
const NOTHING: LedgerCarry = Object.freeze({
  position: 0n,
  balances: new Map(),
  playersTotal: 0n,
  lastSeq: new Map(),
  openBets: new Map(),
});

/** `carries` with the opening balances of the concerned accounts. */
function withOpenings(
  carries: ReadonlyMap<string, LedgerCarry>,
  accounts: readonly RawAccountRow[],
  openings: ReadonlyMap<string, EntrySum>,
): ReadonlyMap<string, LedgerCarry> {
  const out = new Map(carries);
  const own = new Map<string, { balances: Map<string, bigint>; lastSeq: Map<string, bigint> }>();
  for (const a of accounts) {
    const key = playerKey(a);
    const opening = openings.get(a.id as string);
    if (key === null || opening === undefined) continue;
    const currency = a.currency as string;
    let maps = own.get(currency);
    if (maps === undefined) {
      const carry = carries.get(currency) ?? NOTHING;
      maps = { balances: new Map(carry.balances), lastSeq: new Map() };
      own.set(currency, maps);
      out.set(currency, { ...carry, balances: maps.balances, lastSeq: maps.lastSeq });
    }
    maps.balances.set(key, opening.amount);
    maps.lastSeq.set(key, opening.lastSeq);
  }
  return out;
}

/** `carries` without any player's balance: what a state keeps does not grow with the accounts. */
function withoutPlayers(
  carries: ReadonlyMap<string, LedgerCarry>,
): ReadonlyMap<string, LedgerCarry> {
  return new Map(
    [...carries].map(([currency, carry]) => [
      currency,
      Object.freeze({
        ...carry,
        balances: new Map([...carry.balances].filter(([key]) => !isPlayerKey(key))),
        lastSeq: NOTHING.lastSeq,
      }),
    ]),
  );
}

/** Compares the stored balances of the concerned accounts with the derived ones. */
function compareConcerned(
  carries: ReadonlyMap<string, LedgerCarry>,
  part: VerificationPart,
  accounts: readonly RawAccountRow[],
  tails: ReadonlyMap<string, EntrySum>,
): readonly DiscrepancySummary[] {
  const tally = new Tally();
  const seen = new Set<string>();
  for (const a of accounts) {
    const key = playerKey(a);
    if (key === null) {
      tally.add("malformed-row", null);
      continue;
    }
    if (seen.has(key)) tally.add("player-account-duplicate", a.currency as string);
    seen.add(key);
    const carry = carries.get(a.currency as string);
    const derived = {
      amount: carry?.balances.get(key) ?? 0n,
      lastSeq: carry?.lastSeq.get(key) ?? 0n,
    };
    compareStored(tally, a, derived, tails.get(a.id as string));
  }
  for (const a of part.dataset.accounts) {
    const key = playerKey(a);
    if (key !== null && !seen.has(key)) tally.add("player-account-missing", a.currency as string);
  }
  return tally.summaries();
}

/**
 * Examines the next part. `part.dataset.transactions` must be in seq order. `maxOpenStakes`
 * applies to what the part hands on: within it there can be as many more as it has transactions.
 */
export function verifyPart(
  state: VerificationState,
  part: VerificationPart,
  maxOpenStakes: number = MAX_HISTORICAL_STAKES,
): PartResult {
  const { dataset, through, concerned } = part;
  const { pending } = state;
  if ((pending === null) !== (concerned !== null)) throw new RangeError("part of another pass");
  let { carries } = state;
  let tails: ReadonlyMap<string, EntrySum> = new Map();
  if (concerned !== null) {
    const openings = entrySums(concerned.openings);
    const after = entrySums(concerned.tails);
    if (openings === null || after === null) {
      const tally = new Tally();
      tally.add("malformed-row", null);
      return found(tally.summaries());
    }
    tails = after;
    carries = withOpenings(carries, concerned.accounts, openings);
  }
  const result = reconcileDataset(dataset, {
    position: state.position,
    carries,
    earlier: part.earlier,
    economySinceUs: part.economySinceUs,
  });
  const own =
    pending === null
      ? result.discrepancies
      : result.discrepancies.filter((d) => !ACCOUNT_CODES.includes(d.code));
  if (own.length > 0) return found(own);
  if (concerned !== null) {
    const wrong = compareConcerned(result.carries, part, concerned.accounts, tails);
    if (wrong.length > 0) return found(wrong);
  }

  // Consistent: every row is well-formed, every entry has its transaction.
  const history = extendHistory(state, dataset.transactions, dataset.entries, through);
  let rows = null;
  if (pending !== null) {
    const players = new Set(
      dataset.accounts.filter((a) => a.owner_kind === "player").map((a) => a.id),
    );
    const entries = dataset.entries.filter((e) => players.has(e.account_id));
    rows = addRows(pending.rows, pending.key, dataset.transactions, entries);
  }
  let openStakes = 0;
  for (const carry of result.carries.values()) openStakes += carry.openBets.size;
  return Object.freeze({
    status: openStakes > maxOpenStakes ? "open-stake-limit" : "consistent",
    state: Object.freeze({
      ...history,
      carries: withoutPlayers(result.carries),
      pending: pending === null || rows === null ? null : Object.freeze({ key: pending.key, rows }),
    }),
  });
}

export interface RawTotalRow {
  readonly currency: unknown;
  readonly total: unknown;
}
export interface TotalRows {
  /** The sum of all stored player balances. */
  readonly stored: readonly RawTotalRow[];
  /** The sum of all player entries after the state's position, in the same snapshot. */
  readonly tails: readonly RawTotalRow[];
}

/** Compares the sum of all stored player balances with the running total. */
export function compareTotals(
  state: VerificationState,
  rows: TotalRows,
): readonly DiscrepancySummary[] {
  const tally = new Tally();
  const totals = (list: readonly RawTotalRow[]) => {
    const out = new Map<string, bigint>();
    for (const r of list) {
      const total = rawSum(r.total);
      if (total === null || !isCurrencyCode(r.currency)) tally.add("malformed-row", null);
      else out.set(r.currency, total);
    }
    return out;
  };
  const [stored, tails] = [totals(rows.stored), totals(rows.tails)];
  for (const c of new Set([...stored.keys(), ...state.carries.keys(), ...tails.keys()])) {
    const running = state.carries.get(c)?.playersTotal ?? 0n;
    if ((stored.get(c) ?? 0n) !== running + (tails.get(c) ?? 0n)) {
      tally.add("projection-total-mismatch", c);
    }
  }
  return Object.freeze(tally.summaries());
}

/** The account pass of a state whose transaction pass is complete. */
export function accountsOf(state: VerificationState): AccountPass {
  if (state.pending === null) throw new RangeError("no account pass is due");
  return startAccounts(state.position, state.pending.key);
}

/**
 * Joins the two passes once the last account was examined. They must have read the same rows, and the
 * derived balances must add up to the running total. Then the state is verified, account by account.
 */
export function confirmAccounts(
  state: VerificationState,
  pass: AccountPass,
): Exclude<PartResult, { status: "open-stake-limit" }> | { readonly status: "disagreement" } {
  const { pending } = state;
  if (pending === null || pass.key !== pending.key || pass.through !== state.position) {
    throw new RangeError("accounts of another check");
  }
  if (pass.current !== null || !sameRows(pending.rows, pass.rows)) {
    return { status: "disagreement" };
  }
  const tally = new Tally();
  for (const c of new Set([...state.carries.keys(), ...pass.totals.keys()])) {
    if ((state.carries.get(c)?.playersTotal ?? 0n) !== (pass.totals.get(c) ?? 0n)) {
      tally.add("projection-total-mismatch", c);
    }
  }
  const discrepancies = tally.summaries();
  return discrepancies.length > 0
    ? found(discrepancies)
    : { status: "consistent", state: Object.freeze({ ...state, pending: null }) };
}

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

/**
 * A finding of a check. `pass-disagreement`: the two passes of a full check did not read the same rows.
 * Below the horizon nothing changes a row, so this is never an ordinary failure; but which of the two
 * reads was the true history, it does not say.
 */
export type CheckFinding = Omit<DiscrepancySummary, "code"> & {
  readonly code: DiscrepancyCode | "pass-disagreement";
};
export const PASS_DISAGREEMENT: readonly CheckFinding[] = Object.freeze([
  Object.freeze({
    ...{ code: "pass-disagreement" as const, currency: null, count: 1n },
    samples: Object.freeze([]),
  }),
]);
/** Damage to history itself, which no clearance ends (D-3). */
export const isPermanent = (f: CheckFinding): boolean =>
  f.code === "cursor-ledger-mismatch" || f.code === "history-chain-mismatch";

/** Names exactly these findings: same codes, currencies, counts and samples, same fingerprint. */
export function fingerprintOf(
  discrepancies: readonly (Omit<CheckFinding, "code"> & { readonly code: string })[],
): string {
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

/** Whether a history read again up to `point` is the one `point` names. */
export const sameHistoryAt = (read: HistoryRead, point: HistoryPoint): boolean =>
  read.position.toString() === point.position &&
  read.transactions.toString() === point.transactions &&
  read.chain === point.chain;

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
  if (!sameHistoryAt(state, other)) return historyDiscrepancy("history-chain-mismatch");
  const own = summaryOf(state);
  // The same transactions, but other totals or open stakes: `other` was not derived from them.
  const derived = (h: HistorySummary) => JSON.stringify([h.totals, h.openStakes]);
  return !("totals" in other) || derived(own) === derived(other)
    ? []
    : historyDiscrepancy("cursor-ledger-mismatch");
}
