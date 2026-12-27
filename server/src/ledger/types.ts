// Ledger core data model (P8-9a; contract L-2, L-3, L-5). PLAY MONEY ONLY.
//
// Accounts (L-2):
//   player    one per (player, currency); its balance is PROJECTED (kept current, under the
//             player's row lock in PostgreSQL) and must stay in [0, MAX_MINOR].
//   house     one per currency; unprojected, derived from its entries (docs/09 §20.3).
//   escrow    one per currency; unprojected; holds every open stake.
//   issuance  one per currency; unprojected; funds grants, so its balance is minus the total play
//             money ever granted and grants never appear in the house figures (L-2 [P]).
// One tenant ('default', docs/09 §4.3) exists; P8-9a does not model the tenant column.
//
// A transaction is append-only once committed. `seq` is its ledger sequence number (a database
// identity in P8-9b), with gaps allowed. It strictly increases in commit order for every player
// account it touches (allocated under that player's row lock); across accounts it is allocation
// order only, NOT commit order, so no reader may page new rows by "seq greater than the last seen".

export type SystemAccountOwner = "house" | "escrow" | "issuance";
export type AccountOwner = "player" | SystemAccountOwner;

export type AccountRef =
  | { readonly owner: "player"; readonly playerId: string; readonly currency: string }
  | { readonly owner: SystemAccountOwner; readonly currency: string };

/** One leg of a transaction. `currency` must equal the account's currency (L-3). */
export interface Entry {
  readonly account: AccountRef;
  readonly currency: string;
  /** Non-zero minor units: positive = credit to the account, negative = debit. */
  readonly amountMinor: bigint;
}

export type TerminalKind = "cashout" | "loss" | "jackpot" | "void";
export type WinKind = "cashout" | "jackpot";
export type TransactionKind = "grant" | "stake" | TerminalKind;

export const TERMINAL_KINDS: readonly TerminalKind[] = ["cashout", "loss", "jackpot", "void"];
export const WIN_KINDS: readonly WinKind[] = ["cashout", "jackpot"];

export function isTerminalKind(kind: TransactionKind): kind is TerminalKind {
  return kind !== "grant" && kind !== "stake";
}

/** A transaction ready to be appended: balanced, validated, not yet committed. */
export interface PostingPlan {
  readonly kind: TransactionKind;
  /** The idempotency key derived from the business fact (keys.ts). */
  readonly key: string;
  /** SHA-256 (hex) of the command content; the key's content fingerprint (keys.ts). */
  readonly digest: string;
  /** The player the transaction concerns (for terminal kinds: the bet's player). */
  readonly playerId: string;
  /** The currency of every entry. */
  readonly currency: string;
  /** null for `grant`; the bet otherwise. */
  readonly betId: string | null;
  /** null for `grant`; the bet's round (P8-7 `rounds.round_number`) otherwise. */
  readonly roundNumber: bigint | null;
  /**
   * The authority epoch the command was authorized under; every new transaction has one. null only
   * on a committed `grant` from before migration 0011: unattributed, its epoch is unknown.
   */
  readonly authorityEpoch: bigint | null;
  /**
   * The business amount: the grant, the stake (`stake`), the payout (`cashout`, `jackpot`) or the
   * stake released from escrow (`loss`, `void`).
   */
  readonly amountMinor: bigint;
  /** null for `grant`; the bet's stake otherwise. */
  readonly stakeMinor: bigint | null;
  readonly entries: readonly Entry[];
}

/** A committed transaction. */
export interface LedgerTransaction extends PostingPlan {
  readonly seq: bigint;
}

/** A player account's projected state. `ledgerSeq` = seq of the last transaction touching it (0 if none). */
export interface PlayerAccountState {
  readonly playerId: string;
  readonly currency: string;
  readonly balanceMinor: bigint;
  readonly ledgerSeq: bigint;
}

/** The wire-facing balance shape of protocol `wallet.balance` (A7). */
export interface PlayerBalance {
  readonly balanceMinor: bigint;
  readonly currency: string;
  readonly ledgerSeq: bigint;
}

/** A stable string naming an account, for maps and reports. */
export function accountKey(account: AccountRef): string {
  return account.owner === "player"
    ? `player:${account.playerId}:${account.currency}`
    : `${account.owner}:${account.currency}`;
}
