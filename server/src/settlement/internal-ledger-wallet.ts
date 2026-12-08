// InternalLedgerWallet: WalletPort over the double-entry ledger (P8-9a; contract L-4 – L-9).
// PLAY MONEY ONLY. NOT WIRED: nothing in the server constructs it (test/ledger/boundaries.test.ts).
//
// Each command is validated first (a malformed command never reaches the store), then decided and
// applied inside ONE store unit (LedgerStore.transact), in the order of L-4:
//
//   1. idempotency: the key is already committed → same digest: `replayed`; else `conflict`.
//   2. settlements: the bet's stake must be committed (`unknown-bet`) and the bet must have no
//      terminal settlement yet (`already-settled`).
//   3. lock the player account (for any transaction with a player leg) and check the balance:
//      a debit may not exceed it (`insufficient-funds`); a credit may not take it above MAX_MINOR
//      (`not-representable`).
//   4. append the transaction; the store fences the authority epoch (`stale-epoch`) and projects
//      the balance.
//
// A refusal appends nothing, so the unit commits nothing: every failed operation leaves the
// ledger unchanged. Store failures become `unavailable` (indeterminate for the caller; see
// wallet-port.ts). The decision is re-checked by the store's own constraints (store.ts), which are
// the backstop, not the mechanism.
//
// The memory oracle's serialization proves the rules in a test model only. It does NOT prove that
// PostgreSQL row locks, constraints and isolation give the same guarantees; that is P8-9b.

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
import { LedgerStoreError, type LedgerScope, type LedgerStore } from "../ledger/store";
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
  GrantCommand,
  GrantOutcome,
  Invalid,
  InvalidCommandReason,
  Replayed,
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
    const command: LedgerCommand = {
      kind: "grant",
      playerId: c.playerId,
      currency: c.currency,
      amountMinor: c.amountMinor,
    };
    const bad = commandFieldError(command);
    if (bad !== null) return invalid(bad);
    const key = keyOf(command);
    const digest = digestOf(command);
    return this.run<GrantOutcome>(async (scope) => {
      const prior = await scope.findByKey(key);
      if (prior !== null) return replayOrConflict(prior, digest);
      const account = await scope.lockPlayerAccount(c.playerId, c.currency);
      const balance = account?.balanceMinor ?? 0n;
      if (balance > MAX_MINOR - c.amountMinor) return NOT_REPRESENTABLE;
      const result = await append(scope, {
        kind: "grant",
        key,
        digest,
        playerId: c.playerId,
        currency: c.currency,
        betId: null,
        roundNumber: null,
        authorityEpoch: null,
        amountMinor: c.amountMinor,
        stakeMinor: null,
        entries: grantEntries(c.playerId, c.currency, c.amountMinor),
      });
      // A grant carries no epoch, so the fence cannot refuse it; if a store did, that is a defect.
      if (result.status === "stale-epoch") throw new Error("a grant was fenced by epoch");
      return result;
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
      const prior = await scope.findByKey(key);
      if (prior !== null) return replayOrConflict(prior, digest);
      const account = await scope.lockPlayerAccount(c.playerId, c.currency);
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
    return this.settle(
      { kind: c.kind, betId: c.betId, payoutMinor: c.payoutMinor },
      c.authorityEpoch,
    );
  }

  settleLoss(c: SettleLossCommand): Promise<SettleOutcome> {
    return this.settle({ kind: "loss", betId: c.betId }, c.authorityEpoch);
  }

  voidBet(c: VoidBetCommand): Promise<SettleOutcome> {
    return this.settle({ kind: "void", betId: c.betId }, c.authorityEpoch);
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

  private async settle(command: LedgerCommand, epoch: bigint): Promise<SettleOutcome> {
    if (command.kind === "grant" || command.kind === "stake") return invalid("kind");
    const bad = commandFieldError(command);
    if (bad !== null) return invalid(bad);
    if (!isAuthorityEpoch(epoch)) return invalid("epoch");
    const key = keyOf(command);
    const digest = digestOf(command);
    const betId = command.betId;
    return this.run<SettleOutcome>(async (scope) => {
      const prior = await scope.findByKey(key);
      if (prior !== null) return replayOrConflict(prior, digest);
      const stake = await scope.findByKey(betKey("stake", betId));
      if (stake === null) return { status: "unknown-bet", betId };
      const terminal = await scope.findTerminal(betId);
      if (terminal !== null && isTerminalKind(terminal.kind)) {
        return { status: "already-settled", betId, settledBy: terminal.kind };
      }
      const s = stake.amountMinor;
      const { playerId, currency } = stake;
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
      if (credit > 0n) {
        const account = await scope.lockPlayerAccount(playerId, currency);
        if ((account?.balanceMinor ?? 0n) > MAX_MINOR - credit) return NOT_REPRESENTABLE;
      }
      return append(scope, {
        kind: command.kind,
        key,
        digest,
        playerId,
        currency,
        betId,
        roundNumber: stake.roundNumber,
        authorityEpoch: epoch,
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
