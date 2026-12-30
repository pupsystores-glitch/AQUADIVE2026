// The account pass of a full verification (P8-9 Economy, S-2; README §39.11). PLAY MONEY ONLY.
//
// PURE. A full check reads the settled history up to one position twice: by transaction
// (verification.ts), without any player's balance, and by account (here), one account after the other.
// Neither holds more than one part of the ledger, whatever the number of accounts.
//
// Per account, in the order of its transactions: the balance derived from its OWN entries, starting
// at zero, stays in range; every replenishment was allowed (economy.ts: initial grant, open bets,
// balance, 24 hours to the microsecond, amount); and the stored balance and seq are the derived ones.
// The stored balance is only ever compared, never a source. An account's transactions are read as
// well as its entries: a loss has no player entry, but it ends an open bet.
//
// These are reconcile()'s rules for one account, written again (test/ledger/
// verification-differential.test.ts compares the two); everything else about a transaction is the
// transaction pass's.
//
// The same rows. Both passes add up a keyed hash of every transaction and every player entry they
// read (RowSums). The key is random and new for each check, so nobody can choose rows that make two
// different sets agree. The order of the rows does not matter, their number does. If the sums differ,
// or a row is not what the transaction pass must have seen, the passes DISAGREE: that proves nothing
// about the ledger, and the check has no result.
//
// Stored balances belong to the snapshot they were read in, which may hold transactions after the
// position (`tail`): each account is compared within one snapshot, that of its last part.

import { createHmac } from "node:crypto";
import { isGrantAmountAllowed, REPLENISHMENT_COOLDOWN_MS, replenishmentRefusal } from "./economy";
import { grantKey, isLedgerId, parseGrantKey } from "./keys";
import { isBalance, isCurrencyCode } from "./money";
import {
  rawInt64,
  Tally,
  type DiscrepancySummary,
  type RawAccountRow,
  type RawEntryRow,
  type RawTransactionRow,
} from "./reconciliation";
import { accountKey } from "./types";

// ── The rows both passes read ─────────────────────────────────────────────────────────────────────

export interface RowSums {
  readonly transactions: bigint;
  readonly transactionSum: bigint;
  readonly entries: bigint;
  readonly entrySum: bigint;
}
export const NO_ROWS: RowSums = Object.freeze({
  transactions: 0n,
  transactionSum: 0n,
  entries: 0n,
  entrySum: 0n,
});
const MODULUS = 2n ** 256n;

/** `sums` with these transactions and player entries added. */
export function addRows(
  sums: RowSums,
  key: Uint8Array,
  transactions: readonly RawTransactionRow[],
  playerEntries: readonly RawEntryRow[],
): RowSums {
  const hash = (row: readonly unknown[]) =>
    BigInt(`0x${createHmac("sha256", key).update(JSON.stringify(row), "utf8").digest("hex")}`);
  let { transactionSum, entrySum } = sums;
  for (const t of transactions) {
    transactionSum += hash([
      ...["transaction", t.seq, t.key, t.digest, t.kind, t.player_id, t.currency, t.bet_id],
      ...[t.round_number, t.authority_epoch, t.amount_minor, t.stake_minor, t.entry_count],
      t.created_us,
    ]);
  }
  for (const e of playerEntries) {
    entrySum += hash(["entry", e.tx_seq, e.leg, e.account_id, e.currency, e.amount_minor]);
  }
  return Object.freeze({
    transactions: sums.transactions + BigInt(transactions.length),
    transactionSum: transactionSum % MODULUS,
    entries: sums.entries + BigInt(playerEntries.length),
    entrySum: entrySum % MODULUS,
  });
}

export const sameRows = (a: RowSums, b: RowSums): boolean =>
  a.transactions === b.transactions &&
  a.transactionSum === b.transactionSum &&
  a.entries === b.entries &&
  a.entrySum === b.entrySum;

// ── One stored account ────────────────────────────────────────────────────────────────────────────

/** The entries of one account up to, or after, a position: their sum and the last one's seq. */
export interface RawSumRow {
  readonly id: unknown;
  readonly amount: unknown;
  readonly last_seq: unknown;
}
export interface EntrySum {
  readonly amount: bigint;
  readonly lastSeq: bigint;
}

const SUM_TEXT = /^-?[0-9]{1,40}$/;
/** A sum as PostgreSQL returns it (numeric without a fraction), or null. */
export const rawSum = (v: unknown): bigint | null =>
  typeof v === "string" && SUM_TEXT.test(v) ? BigInt(v) : null;

/** By account id, or null if a row is malformed or repeated. */
export function entrySums(rows: readonly RawSumRow[]): ReadonlyMap<string, EntrySum> | null {
  const out = new Map<string, EntrySum>();
  for (const r of rows) {
    const amount = rawSum(r.amount);
    const lastSeq = rawInt64(r.last_seq);
    if (typeof r.id !== "string" || amount === null || lastSeq === null || out.has(r.id)) {
      return null;
    }
    out.set(r.id, { amount, lastSeq });
  }
  return out;
}

/** accountKey() of a raw player account row, or null if it is not one. */
export function playerKey(
  a: Pick<RawAccountRow, "owner_kind" | "player_id" | "currency">,
): string | null {
  if (a.owner_kind !== "player" || !isLedgerId(a.player_id) || !isCurrencyCode(a.currency)) {
    return null;
  }
  return accountKey({ owner: "player", playerId: a.player_id, currency: a.currency });
}

/** Compares a stored player account with what its entries say. */
export function compareStored(
  tally: Tally,
  stored: RawAccountRow,
  derived: EntrySum,
  tail: EntrySum | undefined,
): void {
  const balance = rawInt64(stored.balance_minor);
  const ledgerSeq = rawInt64(stored.ledger_seq);
  if (playerKey(stored) === null || balance === null || ledgerSeq === null) {
    tally.add("malformed-row", null);
    return;
  }
  const currency = stored.currency as string;
  if (balance !== derived.amount + (tail?.amount ?? 0n)) {
    tally.add("player-balance-mismatch", currency);
  }
  if (!isBalance(balance)) tally.add("player-balance-out-of-range", currency);
  if (ledgerSeq !== (tail?.lastSeq ?? derived.lastSeq)) {
    tally.add("player-ledger-seq-mismatch", currency);
  }
  if (ledgerSeq === 0n) tally.add("player-account-empty", currency);
}

// ── The pass ──────────────────────────────────────────────────────────────────────────────────────

/** The order of the pass: by player, currency, id. */
export interface AccountPosition {
  readonly playerId: string;
  readonly currency: string;
  readonly id: string;
}

/** An account whose history did not fit into one part. */
export interface AccountCarry extends AccountPosition {
  /** Its transactions are examined up to this seq. */
  readonly position: bigint;
  readonly balance: bigint;
  /** The seq of its last entry (0: none yet). */
  readonly lastSeq: bigint;
  readonly initialGrant: boolean;
  /** Stakes without a settlement. */
  readonly unresolved: bigint;
  readonly replenishedAtUs: bigint | null;
}

export interface AccountPass {
  /** The position of the transaction pass; nothing after it is examined. */
  readonly through: bigint;
  /** Every account up to it is examined; null: none. */
  readonly after: AccountPosition | null;
  readonly current: AccountCarry | null;
  readonly key: Uint8Array;
  readonly rows: RowSums;
  /** By currency: the sum of the derived balances. */
  readonly totals: ReadonlyMap<string, bigint>;
}

export const startAccounts = (through: bigint, key: Uint8Array): AccountPass =>
  Object.freeze({ through, after: null, current: null, key, rows: NO_ROWS, totals: new Map() });

/** The next rows of one account. */
export interface AccountSlice {
  readonly account: RawAccountRow;
  /** Its transactions after what was examined of it, by seq. */
  readonly transactions: readonly RawTransactionRow[];
  /** Its entries in the same range. */
  readonly entries: readonly RawEntryRow[];
  /** The last seq of that range, if the account goes on after it; null: these are all. */
  readonly until: bigint | null;
  /** Its entries after the pass's position (if `until` is null), in this snapshot. */
  readonly tail: RawSumRow | null;
}

export type AccountPassResult =
  | { readonly status: "consistent"; readonly pass: AccountPass }
  | { readonly status: "discrepancies"; readonly discrepancies: readonly DiscrepancySummary[] }
  | { readonly status: "disagreement" };

/** A row the transaction pass cannot have seen like this. */
class Disagreement extends Error {}
function agreed<T>(value: T | null): T {
  if (value === null) throw new Disagreement();
  return value;
}

function examine(
  tally: Tally,
  carry: AccountCarry,
  slice: AccountSlice,
  through: bigint,
): AccountCarry {
  const { playerId, currency } = carry;
  const entries = new Map(slice.entries.map((e) => [e.tx_seq, e]));
  if (entries.size !== slice.entries.length) throw new Disagreement();
  let { position, balance, lastSeq, initialGrant, unresolved, replenishedAtUs } = carry;
  for (const tx of slice.transactions) {
    const seq = agreed(rawInt64(tx.seq));
    if (seq <= position || seq > (slice.until ?? through)) throw new Disagreement();
    position = seq;
    if (tx.player_id !== playerId || tx.currency !== currency) throw new Disagreement();

    if (tx.kind === "grant") {
      const grant = agreed(typeof tx.key === "string" ? parseGrantKey(tx.key) : null);
      if (tx.key === grantKey(playerId)) initialGrant = true;
      if (grant.requestId !== null) {
        const at = agreed(rawInt64(tx.created_us));
        const leftUs =
          replenishedAtUs === null ? 0n : replenishedAtUs + REPLENISHMENT_COOLDOWN_MS * 1_000n - at;
        if (replenishedAtUs === null || at > replenishedAtUs) replenishedAtUs = at;
        const refusal = replenishmentRefusal(balance, {
          initialGrant,
          unresolvedBet: unresolved > 0n,
          cooldownMs: leftUs > 0n ? (leftUs + 999n) / 1_000n : 0n,
        });
        const amount = agreed(rawInt64(tx.amount_minor));
        if (refusal !== null || !isGrantAmountAllowed("replenishment", currency, amount)) {
          tally.add("replenishment-rule-violation", currency, seq);
        }
      }
    } else if (tx.kind === "stake") unresolved += 1n;
    else unresolved -= 1n;
    if (unresolved < 0n) throw new Disagreement();

    const entry = entries.get(tx.seq);
    if (entry === undefined) continue;
    entries.delete(tx.seq);
    balance += agreed(rawInt64(entry.amount_minor));
    lastSeq = seq;
    if (!isBalance(balance)) tally.add("player-balance-out-of-range", currency, seq);
  }
  // An entry of a transaction that is not among the player's own.
  if (entries.size > 0) throw new Disagreement();
  return {
    ...{ playerId, currency, id: carry.id, position: slice.until ?? through },
    ...{ balance, lastSeq, initialGrant, unresolved, replenishedAtUs },
  };
}

/** Examines the next accounts. `slices` must be in the order of the pass; only the last may go on. */
export function verifyAccounts(
  pass: AccountPass,
  slices: readonly AccountSlice[],
): AccountPassResult {
  const tally = new Tally();
  const totals = new Map(pass.totals);
  let { after, current, rows } = pass;
  try {
    for (const slice of slices) {
      const { account } = slice;
      if (playerKey(account) === null || rawInt64(account.id) === null) {
        tally.add("malformed-row", null);
        continue;
      }
      const own = {
        playerId: account.player_id as string,
        currency: account.currency as string,
        id: account.id as string,
      };
      if (current !== null && current.id !== own.id) throw new Disagreement();
      if (after?.playerId === own.playerId && after.currency === own.currency) {
        tally.add("player-account-duplicate", own.currency);
      }
      const start: AccountCarry = current ?? {
        ...own,
        ...{ position: 0n, balance: 0n, lastSeq: 0n },
        ...{ initialGrant: false, unresolved: 0n, replenishedAtUs: null },
      };
      const carry = examine(tally, start, slice, pass.through);
      rows = addRows(rows, pass.key, slice.transactions, slice.entries);
      if (slice.until !== null) {
        current = carry;
        continue;
      }
      const tail = agreed(entrySums(slice.tail === null ? [] : [slice.tail])).get(own.id);
      compareStored(tally, account, { amount: carry.balance, lastSeq: carry.lastSeq }, tail);
      totals.set(own.currency, (totals.get(own.currency) ?? 0n) + carry.balance);
      after = own;
      current = null;
    }
  } catch (error) {
    if (error instanceof Disagreement) return { status: "disagreement" };
    throw error;
  }
  const discrepancies = tally.summaries();
  return discrepancies.length > 0
    ? { status: "discrepancies", discrepancies: Object.freeze(discrepancies) }
    : {
        status: "consistent",
        pass: Object.freeze({ ...pass, after, current, rows, totals }),
      };
}
