// Ledger reconciliation (P8-9a; contract L-3, L-5, L-6; docs/09 §23.3). PLAY MONEY ONLY.
//
// reconcile() is a PURE function over a snapshot of the ledger: every transaction in commit order
// and every projected player account. It recomputes everything from the entries and reports each
// disagreement; an empty finding list means the ledger is consistent. It changes nothing, raises
// no alert and stops no round: scheduling, metrics and the incident response are P8-9c.
//
// It detects, per transaction: a non-increasing or out-of-range seq; a reused idempotency key; a
// malformed field; a key that is not the one derived from the recorded fact; a content digest that
// does not match the recorded fact (optional, it hashes every transaction); a structurally invalid
// posting (too few legs, zero or unrepresentable amounts, entry/account currency mismatch, two legs
// on one account, a non-zero sum in any currency); entries that differ from the posting rule for
// the kind; a terminal settlement without an earlier stake, a second terminal settlement, or one
// whose player, currency, stake or round differs from its stake; a replenishment the economy does not
// allow (economy.ts): another currency or amount, no earlier initial grant, a balance that was not
// low, or an open bet. Its 24 hours are NOT re-checked here: a transaction carries no time (the
// database enforces them, migration 0012). A historical initial grant may have any amount.
// And over the whole history: a player balance that was ever negative or above MAX_MINOR; a bet
// whose escrow does not net to its stake while open or to zero once settled; an escrow balance
// that is not the sum of the open stakes; a non-zero total in any currency; a projected player
// balance or ledgerSeq that differs from the one derived from the entries; a player account with
// entries but no projection, or projected twice.

import { isGrantAmountAllowed, replenishmentRefusal } from "./economy";
import {
  commandOfRecord,
  digestOf,
  grantKey,
  isAuthorityEpoch,
  isLedgerId,
  isRoundNumber,
  keyOf,
  MAX_INT64,
} from "./keys";
import { isAmount, isBalance, isCurrencyCode } from "./money";
import { entriesFor, sameEntries, validatePosting } from "./posting";
import {
  accountKey,
  isTerminalKind,
  type LedgerTransaction,
  type PlayerAccountState,
  type TransactionKind,
} from "./types";

export interface LedgerSnapshot {
  /** Every committed transaction, in commit (seq) order. */
  readonly transactions: readonly LedgerTransaction[];
  /** Every projected player account. */
  readonly playerAccounts: readonly PlayerAccountState[];
}

export type FindingCode =
  | "seq-order"
  | "duplicate-key"
  | "invalid-field"
  | "key-mismatch"
  | "digest-mismatch"
  | "posting-invalid"
  | "posting-rule-mismatch"
  | "stake-missing"
  | "terminal-duplicate"
  | "terminal-stake-mismatch"
  | "replenishment-rule-violation"
  | "player-balance-out-of-range"
  | "bet-escrow-mismatch"
  | "escrow-total-mismatch"
  | "currency-unbalanced"
  | "player-balance-mismatch"
  | "player-ledger-seq-mismatch"
  | "player-account-missing"
  | "player-account-duplicate";

export interface Finding {
  readonly code: FindingCode;
  /** The transaction concerned, when one is. */
  readonly seq?: bigint;
  readonly detail: string;
}

export interface ReconciliationReport {
  /** True when there is no finding. */
  readonly ok: boolean;
  readonly findings: readonly Finding[];
  readonly transactionCount: number;
  /** The derived balance of every account that has entries, by accountKey(). */
  readonly balances: ReadonlyMap<string, bigint>;
  readonly openBets: number;
  readonly settledBets: number;
}

export interface ReconcileOptions {
  /** Recompute every content digest (SHA-256 per transaction). Default true. */
  readonly verifyDigests?: boolean;
}

const KINDS: readonly TransactionKind[] = ["grant", "stake", "cashout", "loss", "jackpot", "void"];

interface BetTrack {
  readonly stake: LedgerTransaction;
  terminal: LedgerTransaction | null;
  escrow: bigint;
}

function fieldsValid(tx: LedgerTransaction): boolean {
  if (!KINDS.includes(tx.kind)) return false;
  if (!isLedgerId(tx.playerId) || !isCurrencyCode(tx.currency) || !isAmount(tx.amountMinor)) {
    return false;
  }
  if (typeof tx.key !== "string" || typeof tx.digest !== "string" || !Array.isArray(tx.entries)) {
    return false;
  }
  if (tx.kind === "grant") {
    return (
      tx.betId === null &&
      tx.roundNumber === null &&
      // null: a grant from before migration 0011 (unattributed). A new one carries its epoch.
      (tx.authorityEpoch === null || isAuthorityEpoch(tx.authorityEpoch)) &&
      tx.stakeMinor === null
    );
  }
  return (
    isLedgerId(tx.betId) &&
    isRoundNumber(tx.roundNumber) &&
    isAuthorityEpoch(tx.authorityEpoch) &&
    isAmount(tx.stakeMinor)
  );
}

export function reconcile(
  snapshot: LedgerSnapshot,
  options: ReconcileOptions = {},
): ReconciliationReport {
  const verifyDigests = options.verifyDigests ?? true;
  const findings: Finding[] = [];
  const add = (code: FindingCode, detail: string, seq?: bigint) =>
    findings.push(seq === undefined ? { code, detail } : { code, seq, detail });

  const keys = new Set<string>();
  const balances = new Map<string, bigint>();
  const currencyTotals = new Map<string, bigint>();
  const lastSeq = new Map<string, bigint>();
  const bets = new Map<string, BetTrack>();
  /** Per player account: its stakes without a settlement so far. */
  const unresolved = new Map<string, number>();
  const accountOf = (t: LedgerTransaction) =>
    accountKey({ owner: "player", playerId: t.playerId, currency: t.currency });
  let previousSeq = 0n;

  for (const tx of snapshot.transactions) {
    const seq = tx.seq;
    if (typeof seq !== "bigint" || seq <= previousSeq || seq > MAX_INT64) {
      add("seq-order", `seq ${String(seq)} does not follow ${previousSeq}`, seq);
    }
    if (typeof seq === "bigint" && seq > previousSeq) previousSeq = seq;

    if (keys.has(tx.key)) add("duplicate-key", `key ${tx.key} is used twice`, seq);
    keys.add(tx.key);

    const valid = fieldsValid(tx);
    if (!valid) add("invalid-field", `transaction ${tx.key} has a malformed field`, seq);

    const violation = Array.isArray(tx.entries) ? validatePosting(tx.entries) : "too-few-entries";
    if (violation !== null) add("posting-invalid", `${tx.key}: ${violation}`, seq);

    if (valid) {
      const command = commandOfRecord(tx);
      if (command === null || keyOf(command) !== tx.key) {
        add("key-mismatch", `key ${tx.key} is not derived from its ${tx.kind} fact`, seq);
      } else if (verifyDigests && digestOf(command) !== tx.digest) {
        add("digest-mismatch", `${tx.key}: digest does not match the recorded content`, seq);
      }
      const expected = entriesFor(tx);
      if (expected === null || !sameEntries(expected, tx.entries)) {
        add("posting-rule-mismatch", `${tx.key}: entries differ from the ${tx.kind} rule`, seq);
      }

      // seq follows commit order per player account, so what precedes this transaction here is what
      // the account was when it was decided.
      if (command?.kind === "replenish") {
        const account = accountOf(tx);
        const refusal = replenishmentRefusal(balances.get(account) ?? 0n, {
          initialGrant: keys.has(grantKey(tx.playerId)),
          unresolvedBet: (unresolved.get(account) ?? 0) > 0,
          cooldownMs: 0n,
        });
        if (
          refusal !== null ||
          !isGrantAmountAllowed("replenishment", tx.currency, tx.amountMinor)
        ) {
          add("replenishment-rule-violation", `${tx.key}: ${refusal ?? "amount"}`, seq);
        }
      }

      if (tx.kind === "stake") {
        if (!bets.has(tx.betId!)) {
          bets.set(tx.betId!, { stake: tx, terminal: null, escrow: 0n });
          unresolved.set(accountOf(tx), (unresolved.get(accountOf(tx)) ?? 0) + 1);
        }
      } else if (isTerminalKind(tx.kind)) {
        const bet = bets.get(tx.betId!);
        if (bet === undefined) {
          add("stake-missing", `${tx.key}: no earlier stake for bet ${tx.betId}`, seq);
        } else {
          if (bet.terminal !== null) {
            add("terminal-duplicate", `${tx.key}: bet already settled by ${bet.terminal.key}`, seq);
          } else {
            bet.terminal = tx;
            const account = accountOf(bet.stake);
            unresolved.set(account, (unresolved.get(account) ?? 0) - 1);
          }
          const s = bet.stake;
          if (
            tx.playerId !== s.playerId ||
            tx.currency !== s.currency ||
            tx.stakeMinor !== s.amountMinor ||
            tx.roundNumber !== s.roundNumber
          ) {
            add("terminal-stake-mismatch", `${tx.key}: differs from its stake ${s.key}`, seq);
          }
        }
      }
    }

    if (!Array.isArray(tx.entries)) continue;
    for (const e of tx.entries) {
      if (typeof e.amountMinor !== "bigint") continue;
      const key = accountKey(e.account);
      const balance = (balances.get(key) ?? 0n) + e.amountMinor;
      balances.set(key, balance);
      currencyTotals.set(e.currency, (currencyTotals.get(e.currency) ?? 0n) + e.amountMinor);
      if (e.account.owner === "player") {
        if (typeof seq === "bigint") lastSeq.set(key, seq);
        if (!isBalance(balance)) {
          add("player-balance-out-of-range", `${key} reached ${balance} at ${tx.key}`, seq);
        }
      }
      if (e.account.owner === "escrow" && tx.betId !== null) {
        const bet = bets.get(tx.betId);
        if (bet !== undefined && e.currency === bet.stake.currency) bet.escrow += e.amountMinor;
      }
    }
  }

  const openStakes = new Map<string, bigint>();
  let openBets = 0;
  let settledBets = 0;
  for (const [betId, bet] of bets) {
    const expected = bet.terminal === null ? bet.stake.amountMinor : 0n;
    if (bet.escrow !== expected) {
      add(
        "bet-escrow-mismatch",
        `bet ${betId}: escrow nets to ${bet.escrow}, expected ${expected}`,
      );
    }
    if (bet.terminal === null) {
      openBets += 1;
      const c = bet.stake.currency;
      openStakes.set(c, (openStakes.get(c) ?? 0n) + bet.stake.amountMinor);
    } else {
      settledBets += 1;
    }
  }
  const escrowCurrencies = new Set<string>(openStakes.keys());
  for (const key of balances.keys()) {
    if (key.startsWith("escrow:")) escrowCurrencies.add(key.slice("escrow:".length));
  }
  for (const c of escrowCurrencies) {
    const escrow = balances.get(`escrow:${c}`) ?? 0n;
    const open = openStakes.get(c) ?? 0n;
    if (escrow !== open)
      add("escrow-total-mismatch", `escrow:${c} is ${escrow}, open stakes ${open}`);
  }
  for (const [c, total] of currencyTotals) {
    if (total !== 0n) add("currency-unbalanced", `${c} sums to ${total}`);
  }

  const projected = new Set<string>();
  for (const a of snapshot.playerAccounts) {
    const key = accountKey({ owner: "player", playerId: a.playerId, currency: a.currency });
    if (projected.has(key)) add("player-account-duplicate", `${key} is projected twice`);
    projected.add(key);
    const derived = balances.get(key) ?? 0n;
    if (a.balanceMinor !== derived) {
      add("player-balance-mismatch", `${key}: projected ${a.balanceMinor}, entries ${derived}`);
    }
    if (!isBalance(a.balanceMinor)) {
      add("player-balance-out-of-range", `${key}: projected ${a.balanceMinor}`);
    }
    const seq = lastSeq.get(key) ?? 0n;
    if (a.ledgerSeq !== seq) {
      add("player-ledger-seq-mismatch", `${key}: projected seq ${a.ledgerSeq}, entries ${seq}`);
    }
  }
  for (const key of balances.keys()) {
    if (key.startsWith("player:") && !projected.has(key)) {
      add("player-account-missing", `${key} has entries but no projected account`);
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    transactionCount: snapshot.transactions.length,
    balances,
    openBets,
    settledBets,
  };
}
