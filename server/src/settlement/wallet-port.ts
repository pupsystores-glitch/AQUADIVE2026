// WalletPort: the boundary between settlement and money (P8-9a; contract L-9). PLAY MONEY ONLY.
//
// NOT WIRED. Nothing in the gateway, HTTP routes, identity, startup, Round Authority, scheduler or
// client calls this port (test/ledger/boundaries.test.ts). The money commands stay disabled (R-10:
// future handlers belong only in onPrivilegedCommand's verified `decision.ok` branch, P8-10).
//
// Every method answers with a typed outcome and never throws:
//   ok                 the transaction committed; its record and the player's balance after it.
//   replayed           the same business fact with the same content was already committed: no new
//                      effect; the original transaction is returned (L-5).
//   conflict           the business key is already used with DIFFERENT content, or a settlement
//                      names another player or currency than the bet's stake: no effect.
//   insufficient-funds the stake exceeds the player's available balance: no effect.
//   unknown-bet        a settlement names a bet with no committed stake: no effect.
//   already-settled    the bet already has a terminal settlement of another kind: no effect.
//   not-representable  a credit would take the balance above MAX_MINOR (the representability
//                      bound, not an economic limit; L-1): no effect.
//   stale-epoch        the command's authority epoch is not the current lease epoch, the lease
//                      expired or was released, or another login holds it: no effect.
//   invalid            a malformed command (or a win below its stake, M1-D14): no effect.
//   unavailable        the store failed. INDETERMINATE for the caller (A9, docs/09 §36.3): it is
//                      neither a success nor a business refusal. `applied` says what the store
//                      knows: "no" (it did not run or it rolled back) or "unknown" (COMMIT sent,
//                      no answer, or an unexpected error). Resolve it by retrying the SAME command:
//                      the business key guarantees at most one effect (a committed original comes
//                      back as `replayed`). One bet id used at the same moment by two players or
//                      currencies (or two initial grants of one player in two currencies) may answer
//                      the loser `store-rejected`, applied "no"; its retry is then a `conflict`.
//
// Every money command carries the authority epoch it was AUTHORIZED under: the caller captures it
// from its own held lease (LeaseKeeper) when it accepts the command, and never from a client or from
// a fresh read of the lease table. The wallet and the store pass it on unchanged: they never look up
// the current epoch, never replace the command's and never retry. A retry of an uncertain COMMIT is
// the caller's, with the SAME command; a new holder that takes the operation over authorizes it
// again, under its own epoch. The epoch is not part of the business fact (keys.ts): a grant or a bet
// already committed under an older epoch answers `replayed` (or `conflict`), whoever asks, and
// nothing is written.
//
// The epoch is checked against the lease as of the START of the unit's database transaction: a unit
// that began before the expiry may commit just after it, but never after a later epoch. This is not
// a commit-time expiry.
//
// A settlement names its bet's player and currency. Both come from the server's own record of the
// bet, never from a client: they select the account that serializes the bet, and the store's
// committed stake decides whether they are right. `unknown-bet` is only an answer about the account
// named, so a wrong identity must never be used to conclude that a stake does not exist.
//
// The amounts are integers already computed by the caller: settleWin takes the payout in minor
// units, so payout precision (OD-7), limits (OD-12), jackpot timing (OD-20) and the multiplier
// contract (§18.5) stay in P8-10.

import type { ReplenishmentRefusal } from "../ledger/economy";
import type { CommandFieldError } from "../ledger/keys";
import type { LedgerTransaction, PlayerBalance, TerminalKind, WinKind } from "../ledger/types";

/** Why a command is invalid: a malformed field, or a win whose payout is below its stake. */
export type InvalidCommandReason = CommandFieldError | "epoch" | "kind" | "payout-below-stake";

export interface GrantCommand {
  readonly playerId: string;
  readonly currency: string;
  /** Required. A new AQC grant must be exactly the initial one: the store refuses any other. */
  readonly amountMinor: bigint;
  /** The epoch the command was authorized under (see the file comment). Required, never defaulted. */
  readonly authorityEpoch: bigint;
}

export interface ReserveStakeCommand {
  readonly betId: string;
  readonly playerId: string;
  readonly currency: string;
  readonly stakeMinor: bigint;
  readonly roundNumber: bigint;
  readonly authorityEpoch: bigint;
}

/** The bet a settlement ends, with its stake's player and currency (server-authoritative). */
interface SettlementIdentity {
  readonly betId: string;
  readonly playerId: string;
  readonly currency: string;
}

export interface SettleWinCommand extends SettlementIdentity {
  readonly kind: WinKind;
  readonly payoutMinor: bigint;
  readonly authorityEpoch: bigint;
}

export interface SettleLossCommand extends SettlementIdentity {
  readonly authorityEpoch: bigint;
}

export interface VoidBetCommand extends SettlementIdentity {
  readonly authorityEpoch: bigint;
}

export interface Committed {
  readonly status: "ok";
  readonly transaction: LedgerTransaction;
  readonly balance: PlayerBalance;
}
export interface Replayed {
  readonly status: "replayed";
  readonly transaction: LedgerTransaction;
}
export interface Conflict {
  readonly status: "conflict";
  readonly key: string;
}
export interface InsufficientFunds {
  readonly status: "insufficient-funds";
  readonly balance: PlayerBalance;
}
export interface UnknownBet {
  readonly status: "unknown-bet";
  readonly betId: string;
}
export interface AlreadySettled {
  readonly status: "already-settled";
  readonly betId: string;
  readonly settledBy: TerminalKind;
}
export interface NotRepresentable {
  readonly status: "not-representable";
}
export interface StaleEpoch {
  readonly status: "stale-epoch";
}
export interface Invalid {
  readonly status: "invalid";
  readonly reason: InvalidCommandReason;
}
export interface Unavailable {
  readonly status: "unavailable";
  readonly applied: "no" | "unknown";
  readonly reason:
    "store-unavailable" | "store-rejected" | "commit-indeterminate" | "internal-error";
}

type Common = Committed | Replayed | Conflict | Invalid | Unavailable;

export type GrantOutcome = Common | NotRepresentable | StaleEpoch;
export type ReserveStakeOutcome = Common | InsufficientFunds | StaleEpoch;
export type SettleOutcome = Common | UnknownBet | AlreadySettled | NotRepresentable | StaleEpoch;
export type BalanceOutcome =
  { readonly status: "ok"; readonly balance: PlayerBalance } | Invalid | Unavailable;

export interface WalletPort {
  /**
   * Credits a player's one initial grant (key grant:{playerId}:initial) in any ledger currency: the
   * mechanism. AquaCoin goes through EconomyPort.grantInitial(). Nothing calls it (L-8).
   */
  grant(command: GrantCommand): Promise<GrantOutcome>;
  /** Moves the stake from the player to escrow (key stake:{betId}). */
  reserveStake(command: ReserveStakeCommand): Promise<ReserveStakeOutcome>;
  /** Settles a winning bet: escrow −stake, house −(payout − stake), player +payout. */
  settleWin(command: SettleWinCommand): Promise<SettleOutcome>;
  /** Settles a losing bet: escrow −stake, house +stake. */
  settleLoss(command: SettleLossCommand): Promise<SettleOutcome>;
  /** Refunds a bet: escrow −stake, player +stake (recovery, docs/09 §21.4). */
  voidBet(command: VoidBetCommand): Promise<SettleOutcome>;
  /** The player's balance and ledgerSeq; 0 and 0 if the player has no account yet. */
  balance(playerId: string, currency: string): Promise<BalanceOutcome>;
}

// The AquaCoin economy (economy.ts; OD-15b, G2-1 … G2-3). Its commands carry no amount, currency,
// time or balance: those are the server's constants and the store's facts.

export interface InitialGrantCommand {
  readonly playerId: string;
  readonly authorityEpoch: bigint;
}

export interface ReplenishCommand {
  /** The AUTHENTICATED session's player: never taken from the request itself. */
  readonly playerId: string;
  /**
   * The client's id of this request (a canonical lowercase UUID). It makes a retry recognizable and
   * grants nothing: it is looked up under `playerId` only, and a new one is judged like any other.
   */
  readonly requestId: string;
  readonly authorityEpoch: bigint;
}

/** The account may not be replenished now: no effect. */
export interface NotEligible {
  readonly status: "not-eligible";
  readonly reason: ReplenishmentRefusal;
  /** For `cooldown`: the time left by the store's clock, in ms; null for any other reason. */
  readonly retryAfterMs: bigint | null;
  readonly balance: PlayerBalance;
}

export type ReplenishOutcome = Common | NotEligible | StaleEpoch;

export interface EconomyPort {
  /**
   * Credits the player's initial AquaCoin, once for ever. `conflict`: the player already has an
   * initial grant with other content (a historical one); it stands, and nothing is credited.
   */
  grantInitial(command: InitialGrantCommand): Promise<GrantOutcome>;
  /**
   * Credits one replenishment if the account may have one now. A request already committed answers
   * `replayed`, before any eligibility check and under any epoch: after `unavailable` with applied
   * "unknown", retry with the SAME request id.
   */
  replenish(command: ReplenishCommand): Promise<ReplenishOutcome>;
}
