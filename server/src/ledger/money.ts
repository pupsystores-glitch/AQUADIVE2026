// Money for the ledger core (P8-9a; contract L-1). PLAY MONEY ONLY (OD-2, confirmed by the owner
// 2026-12-08): no deposit, withdrawal, fiat or crypto value exists anywhere in this module.
//
// Every amount is a `bigint` number of minor units (FI-6). A `number` never holds money: no
// function here accepts one, and every guard rejects anything that is not a `bigint`.
//
// The one bound is the protocol's REPRESENTABILITY bound MAX_MINOR = 10^18 − 1 (docs/09 §35.2
// P1-D9; `src/protocol/money.ts`): the largest amount the wire format can carry, below PostgreSQL
// BIGINT's 2^63 − 1. It is NOT an economic stake, payout or balance limit (M1-D10, W11 precedent;
// L-1); no such limit exists and none is introduced here.
//
// The value and the currency pattern are restated rather than imported: only `src/protocol.ts` may
// reach the shared protocol (test/boundaries.test.ts), and that bridge does not export them;
// changing it is outside the P8-9a file scope. test/ledger/boundaries.test.ts pins both to the
// protocol's own values, so they cannot drift apart silently.

/** The largest amount the protocol can represent: 10^18 − 1 minor units (protocol MAX_MINOR). */
export const MAX_MINOR: bigint = 10n ** 18n - 1n;

/** The protocol's currency-code pattern: an uppercase letter, then 2 – 7 uppercase letters or digits. */
export const CURRENCY_PATTERN = /^[A-Z][A-Z0-9]{2,7}$/;

/** A transferable amount: a `bigint` in [1, MAX_MINOR]. Zero is never an amount (L-3). */
export function isAmount(x: unknown): x is bigint {
  return typeof x === "bigint" && x >= 1n && x <= MAX_MINOR;
}

/** A representable player balance: a `bigint` in [0, MAX_MINOR] (FI-5 plus the L-1 guard). */
export function isBalance(x: unknown): x is bigint {
  return typeof x === "bigint" && x >= 0n && x <= MAX_MINOR;
}

/** A ledger entry amount: a non-zero `bigint` whose magnitude is at most MAX_MINOR. */
export function isEntryAmount(x: unknown): x is bigint {
  return typeof x === "bigint" && x !== 0n && x >= -MAX_MINOR && x <= MAX_MINOR;
}

/** A currency code in the protocol's format. The code says nothing about value: play money only. */
export function isCurrencyCode(x: unknown): x is string {
  return typeof x === "string" && CURRENCY_PATTERN.test(x);
}
