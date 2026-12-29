// The AquaCoin economy (P8-9 Economy Stage A; owner decisions OD-15a, OD-15b, G2-1 … G2-3).
// PLAY MONEY ONLY: AQC has no real-money value and cannot be deposited, withdrawn or transferred.
//
// Two grants exist, both from the issuance account:
//   initial         1,000.00 AQC, once per player (key grant:{player}:initial);
//   replenishment     500.00 AQC, on the player's explicit request (key
//                   grant:{player}:replenish:{requestId}), only if replenishmentRefusal() is null.
//
// The amounts are constants: no command carries one. The request id names one request of one player,
// so a retry after an unknown COMMIT finds its own transaction; it decides nothing else. Migration
// 0012 enforces the same rules again in the database (AQ043), whoever writes; test/ledger/
// economy.test.ts pins its numbers to these.

/** AquaCoin: the permanent internal play-money currency (OD-15a). */
export const AQC = "AQC";
/** 1 AQC = 10^2 minor units. */
export const AQC_EXPONENT = 2n;
/** 1,000.00 AQC. */
export const INITIAL_GRANT_MINOR = 100_000n;
/** 500.00 AQC. */
export const REPLENISHMENT_MINOR = 50_000n;
/** 10.00 AQC: a replenishment needs a balance strictly below it. */
export const REPLENISHMENT_BALANCE_BELOW_MINOR = 1_000n;
/** The rolling period between two replenishments of one account. The initial grant starts none. */
export const REPLENISHMENT_COOLDOWN_MS = 86_400_000n;

/** What the store knows about the locked account when a replenishment is decided. */
export interface ReplenishmentState {
  /** The player's initial grant is committed, in this account's currency. */
  readonly initialGrant: boolean;
  /** A stake of this account has no terminal settlement: an active bet or a pending settlement. */
  readonly unresolvedBet: boolean;
  /** By the STORE's clock: the time left of the 24 hours after the latest replenishment, or 0. */
  readonly cooldownMs: bigint;
}

export type ReplenishmentRefusal =
  "no-initial-grant" | "unresolved-bet" | "balance-not-low" | "cooldown";

/** Why an account may not be replenished now, or null if it may. */
export function replenishmentRefusal(
  balanceMinor: bigint,
  state: ReplenishmentState,
): ReplenishmentRefusal | null {
  if (!state.initialGrant) return "no-initial-grant";
  if (state.unresolvedBet) return "unresolved-bet";
  if (balanceMinor >= REPLENISHMENT_BALANCE_BELOW_MINOR) return "balance-not-low";
  return state.cooldownMs > 0n ? "cooldown" : null;
}

/**
 * Whether a NEW grant has the exact amount and currency the economy allows. An initial grant in
 * another currency is not AquaCoin's (only test databases have one) and is not judged here.
 */
export function isGrantAmountAllowed(
  type: "initial" | "replenishment",
  currency: string,
  amountMinor: bigint,
): boolean {
  if (type === "replenishment") return currency === AQC && amountMinor === REPLENISHMENT_MINOR;
  return currency !== AQC || amountMinor === INITIAL_GRANT_MINOR;
}
