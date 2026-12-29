// InternalLedgerWallet: WalletPort over the double-entry ledger (P8-9a; contract L-4 – L-9).
// PLAY MONEY ONLY. NOT WIRED: nothing in the server constructs it (test/ledger/boundaries.test.ts).
//
// Each command is validated first (a malformed command never reaches the store), then decided and
// applied inside ONE store unit (LedgerStore.transact), in the order of L-4:
//
//   1. lock the player's account (player, currency). Every later step runs under this lock, which
//      serializes all commands of one bet, losses included.
//   2. idempotency: the key is already committed → same content: `replayed`; else `conflict`.
//   3. settlements: the bet's stake must be committed (`unknown-bet`), for the player and currency
//      the command names (`conflict`), and have no terminal settlement yet (`already-settled`).
//      Balance: a debit may not exceed it (`insufficient-funds`); a credit may not take it above
//      MAX_MINOR (`not-representable`).
//   4. append the transaction; the store fences the command's own authority epoch (`stale-epoch`)
//      and projects the balance. The epoch is never read, replaced or refreshed here.
//
// A refusal appends nothing, so the unit commits nothing: every failed operation leaves the
// ledger unchanged. Store failures become `unavailable` (indeterminate for the caller; see
// wallet-port.ts). The decision is re-checked by the store's own constraints (store.ts), which are
// the backstop, not the mechanism.
//
// The memory oracle's serialization proves the rules in a test model only. It does NOT prove that
// PostgreSQL row locks, constraints and isolation give the same guarantees; that is P8-9b.

import {
  AQC,
  INITIAL_GRANT_MINOR,
  REPLENISHMENT_MINOR,
  replenishmentRefusal,
} from "../ledger/economy";
import {
  betKey,
  commandFieldError,
  digestOf,
  isAuthorityEpoch,
  isLedgerId,
  keyOf,
  type LedgerCommand,
} from "../ledger/keys";
import { isCurrencyCode, MAX_MINOR } from "../ledger/money";
import {
  grantEntries,
  lossEntries,
  playerDelta,
  stakeEntries,
  validatePosting,
  voidEntries,
  winEntries,
  winRuleError,
} from "../ledger/posting";
import {
  type EconomyStore,
  LedgerStoreError,
  type LedgerScope,
  type LedgerStore,
} from "../ledger/store";
import {
  isTerminalKind,
  type Entry,
  WIN_KINDS,
  type LedgerTransaction,
  type PlayerAccountState,
  type PlayerBalance,
  type PostingPlan,
} from "../ledger/types";
import type {
  BalanceOutcome,
  Committed,
  Conflict,
  EconomyPort,
  GrantCommand,
  GrantOutcome,
  InitialGrantCommand,
  Invalid,
  InvalidCommandReason,
  Replayed,
  ReplenishCommand,
  ReplenishOutcome,
  ReserveStakeCommand,
  ReserveStakeOutcome,
  SettleLossCommand,
  SettleOutcome,
  SettleWinCommand,
  Unavailable,
  VoidBetCommand,
  WalletPort,
} from "./wallet-port";

const invalid = (reason: InvalidCommandReason): Invalid => ({ status: "invalid", reason });
const NOT_REPRESENTABLE = { status: "not-representable" } as const;
const STALE_EPOCH = { status: "stale-epoch" } as const;

const toBalance = (a: PlayerAccountState): PlayerBalance => ({
  balanceMinor: a.balanceMinor,
  currency: a.currency,
  ledgerSeq: a.ledgerSeq,
});

const emptyBalance = (currency: string): PlayerBalance => ({
  balanceMinor: 0n,
  currency,
  ledgerSeq: 0n,
});

function replayOrConflict(prior: LedgerTransaction, digest: string): Replayed | Conflict {
  return prior.digest === digest
    ? { status: "replayed", transaction: prior }
    : { status: "conflict", key: prior.key };
}

function unavailableFrom(error: unknown): Unavailable {
  if (error instanceof LedgerStoreError) {
    switch (error.failure) {
      case "unavailable":
        return { status: "unavailable", applied: "no", reason: "store-unavailable" };
      case "rejected":
        return { status: "unavailable", applied: "no", reason: "store-rejected" };
      case "indeterminate":
        return { status: "unavailable", applied: "unknown", reason: "commit-indeterminate" };
    }
  }
  return { status: "unavailable", applied: "unknown", reason: "internal-error" };
}

/** Appends a plan the rules built; a structurally invalid plan is a defect, never posted. */
async function append(scope: LedgerScope, plan: PostingPlan) {
  const violation = validatePosting(plan.entries);
  if (violation !== null) throw new Error(`ledger rule built an invalid posting: ${violation}`);
  const result = await scope.append(plan);
  if (result.status === "stale-epoch") return STALE_EPOCH;
  const committed: Committed = {
    status: "ok",
    transaction: result.transaction,
    balance: toBalance(result.account),
  };
  return committed;
}

export class InternalLedgerWallet implements WalletPort {
  constructor(private readonly store: LedgerStore) {}

  async grant(c: GrantCommand): Promise<GrantOutcome> {
    // Read once: what is validated here is what is written, whatever happens to `c` meanwhile.
    const { playerId, currency, amountMinor, authorityEpoch } = c;
    const command: LedgerCommand = { kind: "grant", playerId, currency, amountMinor };
    const bad = commandFieldError(command);
    if (bad !== null) return invalid(bad);
    if (!isAuthorityEpoch(authorityEpoch)) return invalid("epoch");
    const key = keyOf(command);
    const digest = digestOf(command);
    return this.run<GrantOutcome>(async (scope) => {
      const account = await scope.lockPlayerAccount(playerId, currency);
      const prior = await scope.findByKey(key);
      if (prior !== null) return replayOrConflict(prior, digest);
      const balance = account?.balanceMinor ?? 0n;
      if (balance > MAX_MINOR - amountMinor) return NOT_REPRESENTABLE;
      return append(scope, {
        kind: "grant",
        key,
        digest,
        playerId,
        currency,
        betId: null,
        roundNumber: null,
        authorityEpoch,
        amountMinor,
        stakeMinor: null,
        entries: grantEntries(playerId, currency, amountMinor),
      });
    });
  }

  async reserveStake(c: ReserveStakeCommand): Promise<ReserveStakeOutcome> {
    const command: LedgerCommand = {
      kind: "stake",
      betId: c.betId,
      playerId: c.playerId,
      currency: c.currency,
      stakeMinor: c.stakeMinor,
      roundNumber: c.roundNumber,
    };
    const bad = commandFieldError(command);
    if (bad !== null) return invalid(bad);
    if (!isAuthorityEpoch(c.authorityEpoch)) return invalid("epoch");
    const key = keyOf(command);
    const digest = digestOf(command);
    return this.run<ReserveStakeOutcome>(async (scope) => {
      const account = await scope.lockPlayerAccount(c.playerId, c.currency);
      const prior = await scope.findByKey(key);
      if (prior !== null) return replayOrConflict(prior, digest);
      const balance = account?.balanceMinor ?? 0n;
      if (balance < c.stakeMinor) {
        return {
          status: "insufficient-funds",
          balance: account === null ? emptyBalance(c.currency) : toBalance(account),
        };
      }
      return append(scope, {
        kind: "stake",
        key,
        digest,
        playerId: c.playerId,
        currency: c.currency,
        betId: c.betId,
        roundNumber: c.roundNumber,
        authorityEpoch: c.authorityEpoch,
        amountMinor: c.stakeMinor,
        stakeMinor: c.stakeMinor,
        entries: stakeEntries(c.playerId, c.currency, c.stakeMinor),
      });
    });
  }

  settleWin(c: SettleWinCommand): Promise<SettleOutcome> {
    if (!WIN_KINDS.includes(c.kind)) return Promise.resolve(invalid("kind"));
    return this.settle({ kind: c.kind, betId: c.betId, payoutMinor: c.payoutMinor }, c);
  }

  settleLoss(c: SettleLossCommand): Promise<SettleOutcome> {
    return this.settle({ kind: "loss", betId: c.betId }, c);
  }

  voidBet(c: VoidBetCommand): Promise<SettleOutcome> {
    return this.settle({ kind: "void", betId: c.betId }, c);
  }

  async balance(playerId: string, currency: string): Promise<BalanceOutcome> {
    if (!isLedgerId(playerId)) return invalid("player-id");
    if (!isCurrencyCode(currency)) return invalid("currency");
    try {
      const account = await this.store.playerAccount(playerId, currency);
      return {
        status: "ok",
        balance: account === null ? emptyBalance(currency) : toBalance(account),
      };
    } catch (error) {
      // A read applies nothing, whatever the failure.
      return {
        status: "unavailable",
        applied: "no",
        reason: error instanceof LedgerStoreError ? "store-unavailable" : "internal-error",
      };
    }
  }

  private async settle(
    command: LedgerCommand,
    { playerId, currency, authorityEpoch }: SettleLossCommand,
  ): Promise<SettleOutcome> {
    if (command.kind === "grant" || command.kind === "replenish" || command.kind === "stake") {
      return invalid("kind");
    }
    const bad = commandFieldError(command);
    if (bad !== null) return invalid(bad);
    if (!isLedgerId(playerId)) return invalid("player-id");
    if (!isCurrencyCode(currency)) return invalid("currency");
    if (!isAuthorityEpoch(authorityEpoch)) return invalid("epoch");
    const key = keyOf(command);
    const digest = digestOf(command);
    const betId = command.betId;
    // A settlement's digest does not cover the player and currency (they follow from the bet), so
    // they are compared with the committed record itself.
    const isOwn = (tx: LedgerTransaction) => tx.playerId === playerId && tx.currency === currency;
    return this.run<SettleOutcome>(async (scope) => {
      const account = await scope.lockPlayerAccount(playerId, currency);
      const prior = await scope.findByKey(key);
      if (prior !== null) {
        return isOwn(prior) ? replayOrConflict(prior, digest) : { status: "conflict", key };
      }
      const stake = await scope.findByKey(betKey("stake", betId));
      if (stake === null) return { status: "unknown-bet", betId };
      if (!isOwn(stake)) return { status: "conflict", key: stake.key };
      const terminal = await scope.findTerminal(betId);
      if (terminal !== null && isTerminalKind(terminal.kind)) {
        return { status: "already-settled", betId, settledBy: terminal.kind };
      }
      const s = stake.amountMinor;
      let amountMinor: bigint;
      let entries: readonly Entry[];
      switch (command.kind) {
        case "cashout":
        case "jackpot": {
          const ruleError = winRuleError(s, command.payoutMinor);
          if (ruleError !== null) return invalid(ruleError);
          amountMinor = command.payoutMinor;
          entries = winEntries(playerId, currency, s, command.payoutMinor);
          break;
        }
        case "loss":
          amountMinor = s;
          entries = lossEntries(currency, s);
          break;
        case "void":
          amountMinor = s;
          entries = voidEntries(playerId, currency, s);
          break;
      }
      const credit = playerDelta(entries, playerId, currency);
      if (credit > 0n && (account?.balanceMinor ?? 0n) > MAX_MINOR - credit) {
        return NOT_REPRESENTABLE;
      }
      return append(scope, {
        kind: command.kind,
        key,
        digest,
        playerId,
        currency,
        betId,
        roundNumber: stake.roundNumber,
        authorityEpoch,
        amountMinor,
        stakeMinor: s,
        entries,
      });
    });
  }

  private async run<T>(work: (scope: LedgerScope) => Promise<T>): Promise<T | Unavailable> {
    try {
      return await this.store.transact(work);
    } catch (error) {
      return unavailableFrom(error);
    }
  }
}

/** The wallet with the AquaCoin economy, over a store that knows it. NOT WIRED either. */
export class AquaCoinWallet extends InternalLedgerWallet implements EconomyPort {
  constructor(private readonly economy: EconomyStore) {
    super(economy);
  }

  grantInitial({ playerId, authorityEpoch }: InitialGrantCommand): Promise<GrantOutcome> {
    return this.grant({
      playerId,
      currency: AQC,
      amountMinor: INITIAL_GRANT_MINOR,
      authorityEpoch,
    });
  }

  async replenish(c: ReplenishCommand): Promise<ReplenishOutcome> {
    // Only these three are read, once: whatever else a request carried has no effect.
    const { playerId, requestId, authorityEpoch } = c;
    const amountMinor = REPLENISHMENT_MINOR;
    const command: LedgerCommand = {
      kind: "replenish",
      playerId,
      requestId,
      currency: AQC,
      amountMinor,
    };
    const bad = commandFieldError(command);
    if (bad !== null) return invalid(bad);
    if (!isAuthorityEpoch(authorityEpoch)) return invalid("epoch");
    const key = keyOf(command);
    const digest = digestOf(command);
    try {
      return await this.economy.transact<ReplenishOutcome>(async (scope) => {
        const account = await scope.lockPlayerAccount(playerId, AQC);
        const prior = await scope.findByKey(key);
        if (prior !== null) return replayOrConflict(prior, digest);
        const state = await scope.replenishmentState();
        const reason = replenishmentRefusal(account?.balanceMinor ?? 0n, state);
        if (reason !== null) {
          return {
            status: "not-eligible",
            reason,
            retryAfterMs: reason === "cooldown" ? state.cooldownMs : null,
            balance: account === null ? emptyBalance(AQC) : toBalance(account),
          };
        }
        return append(scope, {
          kind: "grant",
          key,
          digest,
          playerId,
          currency: AQC,
          betId: null,
          roundNumber: null,
          authorityEpoch,
          amountMinor,
          stakeMinor: null,
          entries: grantEntries(playerId, AQC, amountMinor),
        });
      });
    } catch (error) {
      return unavailableFrom(error);
    }
  }
}
