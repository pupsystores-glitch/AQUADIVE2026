// Business-key idempotency for the ledger core (P8-9a; contract L-5). PLAY MONEY ONLY.
//
// Every ledger transaction carries a unique key derived from the business fact it records, so a
// retried operation can never create a second transaction, whoever retries it (docs/09 §20.1):
//
//   grant:{playerId}:initial   stake:{betId}   cashout:{betId}   loss:{betId}
//   jackpot:{betId}            void:{betId}    grant:{playerId}:replenish:{requestId}
//
// A replenishment is a `grant` too (economy.ts). Its request id is chosen by the client (G2-3), so
// it is only ever an identifier: validated like every other one, and always under the player's own id.
//
// Loss keys are per bet, not per round (C9 G2: one round key breaks chunked settlement).
//
// Each key also has a content digest: SHA-256 over a canonical encoding of the command. The same
// key with the same digest is a replay (no effect, the original transaction is returned); the
// same key with a different digest is a conflict (no effect, nothing stored).
//
// The authority epoch is deliberately NOT part of the content: a settlement retried by a newer
// authority after a failover is the same business fact and must replay, not conflict. The epoch is
// recorded on the transaction and fenced on every new write (L-7).
//
// Identifiers are validated before a key is built: player and bet ids are canonical lowercase
// UUIDs (PostgreSQL's uuid text form), so no id can contain the `:` separator and every key has
// exactly one owner.

import { createHash } from "node:crypto";
import { isAmount, isCurrencyCode } from "./money";
import type { TransactionKind, WinKind } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** PostgreSQL BIGINT's largest value: the range of round numbers, epochs and sequence numbers. */
export const MAX_INT64: bigint = 2n ** 63n - 1n;

/** The digest encoding's version tag; a new encoding needs a new tag. */
export const DIGEST_VERSION = "aquadive.ledger.v1";

/** A canonical lowercase UUID: the form of player ids (migration 0005) and bet ids. */
export function isLedgerId(x: unknown): x is string {
  return typeof x === "string" && UUID.test(x);
}

/** A P8-7 round number: a `bigint` in [1, 2^63 − 1] (identity column). */
export function isRoundNumber(x: unknown): x is bigint {
  return typeof x === "bigint" && x >= 1n && x <= MAX_INT64;
}

/** An authority lease epoch that can hold a lease: a `bigint` in [1, 2^63 − 1]. */
export function isAuthorityEpoch(x: unknown): x is bigint {
  return typeof x === "bigint" && x >= 1n && x <= MAX_INT64;
}

/** The content of a ledger command: what its key and digest are derived from. */
export type LedgerCommand =
  | {
      readonly kind: "grant";
      readonly playerId: string;
      readonly currency: string;
      readonly amountMinor: bigint;
    }
  | {
      /** A replenishment: stored as a `grant`, under its own key. */
      readonly kind: "replenish";
      readonly playerId: string;
      readonly requestId: string;
      readonly currency: string;
      readonly amountMinor: bigint;
    }
  | {
      readonly kind: "stake";
      readonly betId: string;
      readonly playerId: string;
      readonly currency: string;
      readonly stakeMinor: bigint;
      readonly roundNumber: bigint;
    }
  | { readonly kind: WinKind; readonly betId: string; readonly payoutMinor: bigint }
  | { readonly kind: "loss" | "void"; readonly betId: string };

/** Which field of a command is malformed, or null if every field is well formed. */
export type CommandFieldError =
  "player-id" | "bet-id" | "request-id" | "currency" | "amount" | "round-number";

export function commandFieldError(c: LedgerCommand): CommandFieldError | null {
  switch (c.kind) {
    case "grant":
      if (!isLedgerId(c.playerId)) return "player-id";
      if (!isCurrencyCode(c.currency)) return "currency";
      return isAmount(c.amountMinor) ? null : "amount";
    case "replenish":
      if (!isLedgerId(c.playerId)) return "player-id";
      if (!isLedgerId(c.requestId)) return "request-id";
      if (!isCurrencyCode(c.currency)) return "currency";
      return isAmount(c.amountMinor) ? null : "amount";
    case "stake":
      if (!isLedgerId(c.betId)) return "bet-id";
      if (!isLedgerId(c.playerId)) return "player-id";
      if (!isCurrencyCode(c.currency)) return "currency";
      if (!isAmount(c.stakeMinor)) return "amount";
      return isRoundNumber(c.roundNumber) ? null : "round-number";
    case "cashout":
    case "jackpot":
      if (!isLedgerId(c.betId)) return "bet-id";
      return isAmount(c.payoutMinor) ? null : "amount";
    case "loss":
    case "void":
      return isLedgerId(c.betId) ? null : "bet-id";
  }
}

/** The idempotency key of a bet-scoped transaction kind. */
export function betKey(kind: Exclude<TransactionKind, "grant">, betId: string): string {
  return `${kind}:${betId}`;
}

/** The idempotency key of a player's one initial grant. */
export function grantKey(playerId: string): string {
  return `grant:${playerId}:initial`;
}

/** The idempotency key of one replenishment request of a player. */
export function replenishKey(playerId: string, requestId: string): string {
  return `grant:${playerId}:replenish:${requestId}`;
}

/** The player and, for a replenishment, the request a grant's key names; null if it is not one. */
export function parseGrantKey(key: string): { playerId: string; requestId: string | null } | null {
  const [head, playerId, type, requestId, ...rest] = key.split(":");
  if (head !== "grant" || !isLedgerId(playerId) || rest.length > 0) return null;
  if (type === "initial" && requestId === undefined) return { playerId, requestId: null };
  return type === "replenish" && isLedgerId(requestId) ? { playerId, requestId } : null;
}

/** The idempotency key of a well-formed command. */
export function keyOf(c: LedgerCommand): string {
  switch (c.kind) {
    case "grant":
      return grantKey(c.playerId);
    case "replenish":
      return replenishKey(c.playerId, c.requestId);
    default:
      return betKey(c.kind, c.betId);
  }
}

/** The canonical field list of a command, in a fixed order per kind. */
function canonicalFields(c: LedgerCommand): readonly string[] {
  switch (c.kind) {
    case "grant":
      return [c.kind, c.playerId, c.currency, c.amountMinor.toString()];
    case "replenish":
      return [c.kind, c.playerId, c.currency, c.amountMinor.toString(), c.requestId];
    case "stake":
      return [
        c.kind,
        c.betId,
        c.playerId,
        c.currency,
        c.stakeMinor.toString(),
        c.roundNumber.toString(),
      ];
    case "cashout":
    case "jackpot":
      return [c.kind, c.betId, c.payoutMinor.toString()];
    case "loss":
    case "void":
      return [c.kind, c.betId];
  }
}

/**
 * The content digest (SHA-256, lowercase hex) of a well-formed command. The encoding is a JSON
 * array of strings, so no two different field lists share an encoding.
 */
export function digestOf(c: LedgerCommand): string {
  const encoded = JSON.stringify([DIGEST_VERSION, ...canonicalFields(c)]);
  return createHash("sha256").update(encoded, "utf8").digest("hex");
}

/**
 * The command a committed or planned transaction records (for replay checks and reconciliation). Only
 * the key tells a replenishment from an initial grant; a grant with any other key is read as an
 * initial one, whose key it then does not have.
 */
export function commandOfRecord(tx: {
  readonly kind: TransactionKind;
  readonly key: string;
  readonly playerId: string;
  readonly currency: string;
  readonly betId: string | null;
  readonly roundNumber: bigint | null;
  readonly amountMinor: bigint;
}): LedgerCommand | null {
  switch (tx.kind) {
    case "grant": {
      const requestId = parseGrantKey(tx.key)?.requestId ?? null;
      if (requestId !== null) {
        return {
          kind: "replenish",
          playerId: tx.playerId,
          requestId,
          currency: tx.currency,
          amountMinor: tx.amountMinor,
        };
      }
      return {
        kind: "grant",
        playerId: tx.playerId,
        currency: tx.currency,
        amountMinor: tx.amountMinor,
      };
    }
    case "stake":
      if (tx.betId === null || tx.roundNumber === null) return null;
      return {
        kind: "stake",
        betId: tx.betId,
        playerId: tx.playerId,
        currency: tx.currency,
        stakeMinor: tx.amountMinor,
        roundNumber: tx.roundNumber,
      };
    case "cashout":
    case "jackpot":
      if (tx.betId === null) return null;
      return { kind: tx.kind, betId: tx.betId, payoutMinor: tx.amountMinor };
    case "loss":
    case "void":
      if (tx.betId === null) return null;
      return { kind: tx.kind, betId: tx.betId };
  }
}
