// What the ledger core needs from storage (P8-9a; contract L-4, L-7). PLAY MONEY ONLY.
//
// THIS IS AN INTERFACE ONLY. PostgreSQL is the only durable financial source of truth (FI-9). The
// PostgreSQL adapter (P8-9b: migration 0006 + src/persistence/ledger-store.ts) is not built. The
// only implementation today is the in-memory test oracle test/helpers/memory-ledger-store.ts; no
// production code may use memory as ledger storage.
//
// transact(work) runs `work` as ONE atomic unit (one PostgreSQL transaction in P8-9b):
//   - every append made by `work` commits together, or none does;
//   - if `work` throws, the unit is rolled back and the error is rethrown unchanged;
//   - a refusal decided by `work` (it returns without appending) commits nothing.
// The required order inside a unit (L-4; O-9 Option C): lock the player's account → idempotency and
// bet lookups → balance check → insert the transaction and its entries → update the projected
// balance. A lookup or an append before lockPlayerAccount(), an append for any other account and a
// second account are refused ("rejected"): the account is what serializes the units of one bet, so
// a lookup made without it could miss a unit still in flight. A unit locks one account at most.
//
// Obligations of every implementation, which the PostgreSQL adapter must enforce in the database
// as constraints and triggers (L-7), not only in application code:
//   - append() refuses (throws LedgerStoreError "rejected", nothing applied) a transaction that
//     fails validatePosting(), reuses an idempotency key, is a second terminal settlement of a bet,
//     is a terminal settlement without a committed stake, or would leave a player balance outside
//     [0, MAX_MINOR];
//   - a transaction, a grant included, whose epoch is not the current, unexpired lease epoch is
//     refused with `stale-epoch` (SQLSTATE AQ001: P8-7 fence_epoch(), 0011 grant_holder_fence())
//     and nothing is applied; one without an epoch is `rejected`. The store compares the plan's
//     epoch only: it never substitutes the current one;
//   - a grant breaks no rule of the economy (economy.ts; migration 0012, AQ043): a new initial AQC
//     grant has its exact amount, and a replenishment is of an account that may have one now;
//   - committed transactions and entries are append-only (P8-7 append_only(), AQ002);
//   - `seq` strictly increases in commit order for every player account it touches.
//
// Failures of the store itself are reported as LedgerStoreError with one of three kinds, so the
// wallet can say exactly what is known (docs/09 §36.3, A9):
//   unavailable    the unit did not run or was rolled back before COMMIT was sent: nothing applied;
//   rejected       the store refused a write (a constraint or trigger): rolled back, nothing
//                  applied; this signals a defect in the caller and must be investigated, except
//                  when units on two accounts raced for one idempotency key: the loser is
//                  rejected, and its next attempt finds the committed key (a conflict);
//   indeterminate  COMMIT was sent and no answer arrived: the unit may or may not have committed.

import type { ReplenishmentState } from "./economy";
import type { LedgerTransaction, PlayerAccountState, PostingPlan } from "./types";

export type LedgerStoreFailure = "unavailable" | "rejected" | "indeterminate";

export class LedgerStoreError extends Error {
  override readonly name = "LedgerStoreError";
  constructor(
    readonly failure: LedgerStoreFailure,
    message: string,
  ) {
    super(message);
  }
}

export type AppendResult =
  | {
      readonly status: "appended";
      readonly transaction: LedgerTransaction;
      /** The player's projected account after this transaction (unchanged if it has no player leg). */
      readonly account: PlayerAccountState;
    }
  | { readonly status: "stale-epoch" };

/** The operations available inside one atomic unit. */
export interface LedgerScope {
  /** The transaction with this idempotency key, committed or appended earlier in this unit, or null. */
  findByKey(key: string): Promise<LedgerTransaction | null>;
  /** The bet's terminal settlement (cashout, loss, jackpot or void), or null. */
  findTerminal(betId: string): Promise<LedgerTransaction | null>;
  /**
   * Locks the player's account until the unit ends; its state, or null if it has none yet. The
   * first operation of every unit.
   */
  lockPlayerAccount(playerId: string, currency: string): Promise<PlayerAccountState | null>;
  /**
   * Appends one transaction, creating the player account on its first credit and projecting the
   * player's balance and ledgerSeq. `stale-epoch` applies nothing; after it, `work` must return.
   */
  append(plan: PostingPlan): Promise<AppendResult>;
}

export interface LedgerStore {
  /** Runs `work` as one atomic unit (see the file header). */
  transact<T>(work: (scope: LedgerScope) => Promise<T>): Promise<T>;
  /** The player's projected account, or null if it has none (a read; locks nothing). */
  playerAccount(playerId: string, currency: string): Promise<PlayerAccountState | null>;
}

/** A unit that can also decide a replenishment. */
export interface EconomyScope extends LedgerScope {
  /**
   * What decides whether the LOCKED account may be replenished, by the store's own clock (a client's
   * or the server process's time is never used). Its balance is lockPlayerAccount()'s.
   */
  replenishmentState(): Promise<ReplenishmentState>;
}

export interface EconomyStore extends LedgerStore {
  transact<T>(work: (scope: EconomyScope) => Promise<T>): Promise<T>;
}
