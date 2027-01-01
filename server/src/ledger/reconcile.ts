// Ledger reconciliation (P8-9a; contract L-3, L-5, L-6; docs/09 §23.3). PLAY MONEY ONLY.
//
// reconcile() is a PURE function over a snapshot of the ledger: every transaction in commit order
// and every projected player account. It recomputes everything from the entries and reports each
// disagreement; an empty finding list means the ledger is consistent. It changes nothing, raises
// no alert and stops no round: persistence/reconciliation-monitor.ts schedules it and acts.
//
// It can also examine a ledger in consecutive parts (verification.ts): `opening` is the `carry` of the
// report on everything before, `earlier` what this part needs to know of it. Bets that were settled
// before the part are not carried: a second settlement of one is then `stake-missing`.
//
// It detects, per transaction: a non-increasing or out-of-range seq; a reused idempotency key; a
// malformed field; a key that is not the one derived from the recorded fact; a content digest that
// does not match the recorded fact (optional, it hashes every transaction); a structurally invalid
// posting (too few legs, zero or unrepresentable amounts, entry/account currency mismatch, two legs
// on one account, a non-zero sum in any currency); entries that differ from the posting rule for
// the kind; a terminal settlement without an earlier stake, a second terminal settlement, or one
// whose player, currency, stake or round differs from its stake; a replenishment the economy does not
// allow (economy.ts): another currency or amount, no earlier initial grant in its currency, a balance
// that was not low, an open bet, or less than 24 hours after the account's previous one. The 24 hours
// are checked only if the snapshot has the creation times, by the clock that wrote them. An initial AQC
// grant of another amount than the economy's is a finding if `economySinceUs` says since when the economy's rules
// are in force and it was created then or later; an older (historical) one keeps its own amount.
// And over the whole history: a player balance that was ever negative or above MAX_MINOR; a bet
// whose escrow does not net to its stake while open or to zero once settled; an escrow balance
// that is not the sum of the open stakes; a non-zero total in any currency; a projected player
// balance or ledgerSeq that differs from the one derived from the entries; a player account with
// entries but no projection, or projected twice.

import { isGrantAmountAllowed, REPLENISHMENT_COOLDOWN_MS, replenishmentRefusal } from "./economy";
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
  /** Creation time per seq, in microseconds since 1970. Without it the 24 hours are not checked. */
  readonly createdAtUs?: ReadonlyMap<bigint, bigint>;
}

/** What a settlement is compared with. */
export type OpenStake = Pick<
  LedgerTransaction,
  | "seq"
  | "key"
  | "playerId"
  | "currency"
  | "betId"
  | "roundNumber"
  | "authorityEpoch"
  | "amountMinor"
>;

/** What a consistent part of the ledger hands on to the next part. */
export interface LedgerCarry {
  /** The last seq examined. */
  readonly position: bigint;
  /** The derived balance of every account that has entries, by accountKey(). */
  readonly balances: ReadonlyMap<string, bigint>;
  /** Running total: the sum of the player balances in `balances`. */
  readonly playersTotal: bigint;
  /** Per player account: the seq of its last entry, where known. */
  readonly lastSeq: ReadonlyMap<string, bigint>;
  /** The stakes without a settlement, by bet. */
  readonly openBets: ReadonlyMap<string, OpenStake>;
}

/** Facts from before `opening.position` that the carry does not hold. */
export interface EarlierFacts {
  /** The keys of this part used before it, in any currency. */
  readonly keys: ReadonlySet<string>;
  /**
   * The accounts (accountKey()) with an earlier initial grant, at least of those replenished in this
   * part. Not the key: it names the player, not the currency.
   */
  readonly initialGrants: ReadonlySet<string>;
  /** Per account (accountKey()) replenished in this part: its latest earlier replenishment. */
  readonly replenishedAtUs: ReadonlyMap<string, bigint>;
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
  | "initial-grant-violation"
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
  /** For the next part. Meaningful only if `ok`. */
  readonly carry: LedgerCarry;
}

export interface ReconcileOptions {
  /** Recompute every content digest (SHA-256 per transaction). Default true. */
  readonly verifyDigests?: boolean;
  /** What precedes the snapshot's transactions. Default: nothing. */
  readonly opening?: LedgerCarry;
  readonly earlier?: EarlierFacts;
  /** Compare the projected player accounts. Default true. */
  readonly projections?: boolean;
  /**
   * When migration 0012 was applied, in microseconds since 1970: an initial AQC grant created then or
   * later, or at an unknown time, must have the economy's amount. Default: initial amounts are not judged.
   */
  readonly economySinceUs?: bigint;
}

/** A map and the changes since: the maps of successive parts share the base. Never modified. */
class LayeredMap implements ReadonlyMap<string, bigint> {
  readonly size: number;
  constructor(
    readonly base: ReadonlyMap<string, bigint>,
    readonly changes: ReadonlyMap<string, bigint>,
  ) {
    let added = 0;
    for (const key of changes.keys()) if (!base.has(key)) added += 1;
    this.size = base.size + added;
  }
  get(key: string): bigint | undefined {
    return this.changes.get(key) ?? this.base.get(key);
  }
  has(key: string): boolean {
    return this.changes.has(key) || this.base.has(key);
  }
  *entries(): MapIterator<[string, bigint]> {
    for (const [key, value] of this.base) yield [key, this.changes.get(key) ?? value];
    for (const entry of this.changes) if (!this.base.has(entry[0])) yield entry;
  }
  *keys(): MapIterator<string> {
    for (const [key] of this.entries()) yield key;
  }
  *values(): MapIterator<bigint> {
    for (const [, value] of this.entries()) yield value;
  }
  [Symbol.iterator](): MapIterator<[string, bigint]> {
    return this.entries();
  }
  forEach(f: (value: bigint, key: string, map: ReadonlyMap<string, bigint>) => void): void {
    for (const [key, value] of this.entries()) f(value, key, this);
  }
}

/**
 * `opening` with `writes` on top. Neither is modified, so an earlier state stays valid if a part
 * fails or is examined again. The base is copied only once its changes outgrow it: until then a part
 * costs what changed, not the number of accounts.
 */
export function withWrites(
  opening: ReadonlyMap<string, bigint> | undefined,
  writes: ReadonlyMap<string, bigint>,
): ReadonlyMap<string, bigint> {
  if (opening === undefined || opening.size === 0) return writes;
  if (writes.size === 0) return opening;
  const layered = opening instanceof LayeredMap;
  const base = layered ? opening.base : opening;
  const changes = new Map(layered ? opening.changes : []);
  for (const [key, value] of writes) changes.set(key, value);
  // Balances the copy of the changes in every part against the copy of the base in some.
  if (changes.size * changes.size <= base.size * writes.size) return new LayeredMap(base, changes);
  const flat = new Map(base);
  for (const [key, value] of changes) flat.set(key, value);
  return flat;
}

const KINDS: readonly TransactionKind[] = ["grant", "stake", "cashout", "loss", "jackpot", "void"];

interface BetTrack {
  readonly stake: OpenStake;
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

  const { opening, earlier, economySinceUs } = options;
  const keys = new Set<string>(earlier?.keys);
  /** What this part changes; `opening` is not modified. */
  const written = new Map<string, bigint>();
  const writtenSeq = new Map<string, bigint>();
  const balanceOf = (key: string) => written.get(key) ?? opening?.balances.get(key) ?? 0n;
  let playersTotal = opening?.playersTotal ?? 0n;
  const currencyTotals = new Map<string, bigint>();
  const bets = new Map<string, BetTrack>();
  /** Per player account: its stakes without a settlement so far. */
  const unresolved = new Map<string, number>();
  /** Per player account: its latest replenishment so far. */
  const replenishedAtUs = new Map<string, bigint>(earlier?.replenishedAtUs);
  /** The player accounts with an initial grant so far. */
  const initialGrants = new Set<string>(earlier?.initialGrants);
  const accountOf = (t: { readonly playerId: string; readonly currency: string }) =>
    accountKey({ owner: "player", playerId: t.playerId, currency: t.currency });
  for (const [betId, stake] of opening?.openBets ?? []) {
    bets.set(betId, { stake, terminal: null, escrow: stake.amountMinor });
    unresolved.set(accountOf(stake), (unresolved.get(accountOf(stake)) ?? 0) + 1);
  }
  let previousSeq = opening?.position ?? 0n;

  for (const tx of snapshot.transactions) {
    const seq = tx.seq;
    if (typeof seq !== "bigint" || seq <= previousSeq || seq > MAX_INT64) {
      add("seq-order", `seq ${String(seq)} does not follow ${previousSeq}`, seq);
    }
    if (typeof seq === "bigint" && seq > previousSeq) previousSeq = seq;

    if (keys.has(tx.key)) add("duplicate-key", `key ${tx.key} is used twice`, seq);
    keys.add(tx.key);
    if (tx.kind === "grant" && tx.key === grantKey(tx.playerId)) initialGrants.add(accountOf(tx));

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

      if (
        command?.kind === "grant" &&
        economySinceUs !== undefined &&
        (snapshot.createdAtUs?.get(seq) ?? economySinceUs) >= economySinceUs &&
        !isGrantAmountAllowed("initial", tx.currency, tx.amountMinor)
      ) {
        add("initial-grant-violation", `${tx.key}: amount`, seq);
      }

      // seq follows commit order per player account, so what precedes this transaction here is what
      // the account was when it was decided.
      if (command?.kind === "replenish") {
        const account = accountOf(tx);
        // The rule of migration 0012, exact to the microsecond. An unknown time is too early.
        let leftUs = 0n;
        if (snapshot.createdAtUs !== undefined) {
          const at = snapshot.createdAtUs.get(seq);
          const latest = replenishedAtUs.get(account);
          if (at === undefined) leftUs = 1n;
          else {
            if (latest !== undefined) leftUs = latest + REPLENISHMENT_COOLDOWN_MS * 1_000n - at;
            if (latest === undefined || at > latest) replenishedAtUs.set(account, at);
          }
        }
        const refusal = replenishmentRefusal(balanceOf(account), {
          initialGrant: initialGrants.has(account),
          unresolvedBet: (unresolved.get(account) ?? 0) > 0,
          cooldownMs: leftUs > 0n ? (leftUs + 999n) / 1_000n : 0n,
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
      const balance = balanceOf(key) + e.amountMinor;
      written.set(key, balance);
      currencyTotals.set(e.currency, (currencyTotals.get(e.currency) ?? 0n) + e.amountMinor);
      if (e.account.owner === "player") {
        playersTotal += e.amountMinor;
        if (typeof seq === "bigint") writtenSeq.set(key, seq);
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
  // An escrow this part did not change is what the consistent parts before it left: its open stakes.
  for (const key of written.keys()) {
    if (key.startsWith("escrow:")) escrowCurrencies.add(key.slice("escrow:".length));
  }
  for (const c of escrowCurrencies) {
    const escrow = balanceOf(`escrow:${c}`);
    const open = openStakes.get(c) ?? 0n;
    if (escrow !== open)
      add("escrow-total-mismatch", `escrow:${c} is ${escrow}, open stakes ${open}`);
  }
  for (const [c, total] of currencyTotals) {
    if (total !== 0n) add("currency-unbalanced", `${c} sums to ${total}`);
  }

  const balances = withWrites(opening?.balances, written);
  const lastSeq = withWrites(opening?.lastSeq, writtenSeq);
  const projected = new Set<string>();
  const compared = options.projections ?? true;
  for (const a of compared ? snapshot.playerAccounts : []) {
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
  for (const key of compared ? balances.keys() : []) {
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
    carry: {
      position: previousSeq,
      balances,
      playersTotal,
      lastSeq,
      openBets: new Map(
        [...bets].flatMap(([id, b]) => (b.terminal === null ? [[id, b.stake] as const] : [])),
      ),
    },
  };
}
