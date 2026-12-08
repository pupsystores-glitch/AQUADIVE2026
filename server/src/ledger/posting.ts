// Double-entry posting rules (P8-9a; contract L-3, L-6, L-8, L-9). PLAY MONEY ONLY.
//
// Every rule moves money between accounts of ONE currency, the bet's (or the grant's), and its
// entries sum to zero (FI-4). With p = payout, s = stake, a = grant amount:
//
//   grant            issuance −a                player +a
//   stake            player   −s                escrow +s
//   cashout/jackpot  escrow   −s   house −(p−s)  player +p      (requires p ≥ s)
//   loss             escrow   −s   house +s
//   void             escrow   −s                player +s
//
// Zero legs are omitted (C9 F4): when p = s the house leg −(p−s) is 0 and is left out, leaving a
// two-leg transaction. Every terminal kind removes exactly the bet's stake from escrow, so a settled
// bet's escrow nets to zero (L-6).
//
// A win with p < s would be a multiplier below 1.00, which never credits (M1-D14, FI-7): the rule
// refuses it (`p ≥ s` is equivalent to m ≥ 1 for floor(s × m)). No other payout policy (OD-7,
// caps, §18.5 multiplier contract) is applied here; that is P8-10.
//
// validatePosting() is the structural check every transaction must pass before it is appended:
// at least two entries; at most one entry per account; every amount a non-zero `bigint` within
// ±MAX_MINOR; every entry's currency equal to its account's currency; per currency, a zero sum.

import { isEntryAmount } from "./money";
import { accountKey, type AccountRef, type Entry, type TransactionKind } from "./types";

const player = (playerId: string, currency: string): AccountRef => ({
  owner: "player",
  playerId,
  currency,
});
const system = (owner: "house" | "escrow" | "issuance", currency: string): AccountRef => ({
  owner,
  currency,
});
const leg = (account: AccountRef, amountMinor: bigint): Entry => ({
  account,
  currency: account.currency,
  amountMinor,
});

/** Drops zero legs (C9 F4). Every other leg is kept in rule order. */
export function omitZeroLegs(entries: readonly Entry[]): readonly Entry[] {
  return entries.filter((e) => e.amountMinor !== 0n);
}

export function grantEntries(playerId: string, currency: string, amount: bigint): readonly Entry[] {
  return omitZeroLegs([
    leg(system("issuance", currency), -amount),
    leg(player(playerId, currency), amount),
  ]);
}

export function stakeEntries(playerId: string, currency: string, stake: bigint): readonly Entry[] {
  return omitZeroLegs([
    leg(player(playerId, currency), -stake),
    leg(system("escrow", currency), stake),
  ]);
}

/** A win (cashout or jackpot). Callers must have checked payout ≥ stake (winRuleError). */
export function winEntries(
  playerId: string,
  currency: string,
  stake: bigint,
  payout: bigint,
): readonly Entry[] {
  return omitZeroLegs([
    leg(system("escrow", currency), -stake),
    leg(system("house", currency), -(payout - stake)),
    leg(player(playerId, currency), payout),
  ]);
}

export function lossEntries(currency: string, stake: bigint): readonly Entry[] {
  return omitZeroLegs([
    leg(system("escrow", currency), -stake),
    leg(system("house", currency), stake),
  ]);
}

export function voidEntries(playerId: string, currency: string, stake: bigint): readonly Entry[] {
  return omitZeroLegs([
    leg(system("escrow", currency), -stake),
    leg(player(playerId, currency), stake),
  ]);
}

/** Why a win cannot be posted, or null. */
export function winRuleError(stake: bigint, payout: bigint): "payout-below-stake" | null {
  return payout < stake ? "payout-below-stake" : null;
}

/** The canonical entries of a transaction, from its recorded fields (used by reconciliation too). */
export function entriesFor(tx: {
  readonly kind: TransactionKind;
  readonly playerId: string;
  readonly currency: string;
  readonly amountMinor: bigint;
  readonly stakeMinor: bigint | null;
}): readonly Entry[] | null {
  switch (tx.kind) {
    case "grant":
      return grantEntries(tx.playerId, tx.currency, tx.amountMinor);
    case "stake":
      return tx.stakeMinor === tx.amountMinor
        ? stakeEntries(tx.playerId, tx.currency, tx.amountMinor)
        : null;
    case "cashout":
    case "jackpot":
      if (tx.stakeMinor === null || winRuleError(tx.stakeMinor, tx.amountMinor) !== null)
        return null;
      return winEntries(tx.playerId, tx.currency, tx.stakeMinor, tx.amountMinor);
    case "loss":
      return tx.stakeMinor === tx.amountMinor ? lossEntries(tx.currency, tx.amountMinor) : null;
    case "void":
      return tx.stakeMinor === tx.amountMinor
        ? voidEntries(tx.playerId, tx.currency, tx.amountMinor)
        : null;
  }
}

export type PostingViolation =
  "too-few-entries" | "invalid-amount" | "currency-mismatch" | "duplicate-account" | "unbalanced";

/** The first structural violation of a set of entries, or null if they form a valid transaction. */
export function validatePosting(entries: readonly Entry[]): PostingViolation | null {
  if (entries.length < 2) return "too-few-entries";
  const accounts = new Set<string>();
  const sums = new Map<string, bigint>();
  for (const e of entries) {
    if (!isEntryAmount(e.amountMinor)) return "invalid-amount";
    if (e.currency !== e.account.currency) return "currency-mismatch";
    const key = accountKey(e.account);
    if (accounts.has(key)) return "duplicate-account";
    accounts.add(key);
    sums.set(e.currency, (sums.get(e.currency) ?? 0n) + e.amountMinor);
  }
  for (const sum of sums.values()) if (sum !== 0n) return "unbalanced";
  return null;
}

/** The net change a set of entries makes to one player account. */
export function playerDelta(entries: readonly Entry[], playerId: string, currency: string): bigint {
  let delta = 0n;
  for (const e of entries) {
    if (
      e.account.owner === "player" &&
      e.account.playerId === playerId &&
      e.currency === currency
    ) {
      delta += e.amountMinor;
    }
  }
  return delta;
}

/** Two entry lists hold the same legs, in any order. */
export function sameEntries(a: readonly Entry[], b: readonly Entry[]): boolean {
  if (a.length !== b.length) return false;
  const canon = (list: readonly Entry[]) =>
    list.map((e) => `${accountKey(e.account)}|${e.currency}|${e.amountMinor}`).sort();
  const x = canon(a);
  const y = canon(b);
  return x.every((v, i) => v === y[i]);
}
