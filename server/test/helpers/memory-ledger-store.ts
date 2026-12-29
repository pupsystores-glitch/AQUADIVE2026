// TEST ONLY (P8-9a): an in-memory LedgerStore, the oracle for the ledger core tests on a machine
// without PostgreSQL. It is NOT durable storage and NOT evidence for the database (FI-9): the
// PostgreSQL adapter and its constraints are P8-9b. No production code may import it
// (test/ledger/boundaries.test.ts).
//
// Mirrored rules (the obligations listed in src/ledger/store.ts):
//   - one unit at a time: transact() is serialized by a FIFO lock (stronger than PostgreSQL's
//     per-player row lock; it models "the decision runs under the lock", nothing more);
//   - lock order (store.ts): lockPlayerAccount() comes first; a lookup or an append without it, a
//     second account, and an append for another account are refused;
//   - every scope operation yields to the event loop first, so a broken serialization would let
//     concurrent units interleave between their reads and their writes;
//   - appends are staged in the unit and applied in one synchronous step at commit: a unit that
//     throws, is fenced or fails commits nothing;
//   - append() enforces the database constraints as a backstop (LedgerStoreError "rejected"):
//     validatePosting(), entries in the plan's currency, a unique key, one terminal settlement per
//     bet, a terminal only after a committed stake of the same player, currency, amount and round
//     (migration 0006 R-4), an epoch on every new transaction, and player balances in
//     [0, MAX_MINOR]; commit re-checks key and terminal uniqueness and applies balance DELTAS to
//     the committed rows (as `UPDATE … SET balance = balance + $delta` would);
//   - the fence: an append (a grant included) whose epoch is not `currentEpoch` answers
//     `stale-epoch` and poisons the unit (PostgreSQL aborts the transaction on AQ001), so nothing
//     in it commits;
//   - a replenishment (economy.ts) of an account that may not have one, or of another amount, is
//     refused as migration 0012 does (AQ043), and so is an initial AQC grant of another amount than
//     the economy's. Tests that need other amounts use another currency;
//   - an open bet is looked for only if the balance is low and the 24 hours are over, as in
//     PgLedgerStore: of several reasons to refuse, that one is named last;
//   - `seq` comes from a counter that is never rolled back, like a database sequence: aborted units
//     leave gaps; committed seqs strictly increase.
//
// Test controls:
//   currentEpoch        the lease epoch the fence accepts (default 1n).
//   nowMs               the store's clock, in ms (default 0n; it moves only when a test sets it): the
//                       creation time of every transaction and the replenishment cooldown.
//   beforeEconomy       true: an initial AQC grant of any amount is accepted, as before migration 0012.
//   faults              faults for the next units, consumed one per unit, in order:
//     "unavailable-before"         the unit never starts (nothing applied; `work` never runs);
//     "unavailable-before-commit"  `work` runs, the connection drops before COMMIT (rolled back);
//     "indeterminate-lost"         COMMIT sent, the unit did NOT commit, no answer arrives;
//     "indeterminate-committed"    COMMIT sent, the unit DID commit, the answer is lost.
//   failReads           playerAccount() throws LedgerStoreError "unavailable".
//   snapshot()          a consistent copy of every committed transaction and player account, as
//                       PgLedgerStore.snapshot() returns it: without creation times.
//   timedSnapshot()     the same with the creation times: reconcile() then checks the 24 hours too.
import {
  isGrantAmountAllowed,
  REPLENISHMENT_BALANCE_BELOW_MINOR,
  REPLENISHMENT_COOLDOWN_MS,
  replenishmentRefusal,
  type ReplenishmentState,
} from "../../src/ledger/economy";
import { grantKey, isAuthorityEpoch, parseGrantKey } from "../../src/ledger/keys";
import { isBalance } from "../../src/ledger/money";
import { playerDelta, validatePosting } from "../../src/ledger/posting";
import type { LedgerSnapshot } from "../../src/ledger/reconcile";
import {
  LedgerStoreError,
  type AppendResult,
  type EconomyScope,
  type EconomyStore,
} from "../../src/ledger/store";
import {
  accountKey,
  isTerminalKind,
  type Entry,
  type LedgerTransaction,
  type PlayerAccountState,
  type PostingPlan,
} from "../../src/ledger/types";

export type LedgerFault =
  | "unavailable-before"
  | "unavailable-before-commit"
  | "indeterminate-lost"
  | "indeterminate-committed";

const yieldNow = () => Promise.resolve();

function freezeTransaction(plan: PostingPlan, seq: bigint): LedgerTransaction {
  const entries = plan.entries.map((e): Entry =>
    Object.freeze({
      account: Object.freeze({ ...e.account }),
      currency: e.currency,
      amountMinor: e.amountMinor,
    }),
  );
  return Object.freeze({ ...plan, entries: Object.freeze(entries), seq });
}

const playerKey = (playerId: string, currency: string) =>
  accountKey({ owner: "player", playerId, currency });

const reject = (message: string) => new LedgerStoreError("rejected", message);

class Unit {
  readonly staged: LedgerTransaction[] = [];
  readonly stagedByKey = new Map<string, LedgerTransaction>();
  readonly stagedTerminal = new Map<string, LedgerTransaction>();
  /** Per player account: the net delta and the last seq this unit applies to it. */
  readonly deltas = new Map<
    string,
    { playerId: string; currency: string; delta: bigint; seq: bigint }
  >();
  poisoned = false;
  /** The one account this unit locked (its playerKey), or null. */
  private locked: string | null = null;
  private lockedPlayer: { playerId: string; currency: string } | null = null;

  constructor(private readonly store: MemoryLedgerStore) {}

  private requireLock(): string {
    if (this.locked === null) throw reject("the player account must be locked first");
    return this.locked;
  }

  find(key: string): LedgerTransaction | null {
    return this.stagedByKey.get(key) ?? this.store.committedByKey(key);
  }

  terminal(betId: string): LedgerTransaction | null {
    return this.stagedTerminal.get(betId) ?? this.store.committedTerminal(betId);
  }

  account(playerId: string, currency: string): PlayerAccountState | null {
    const key = playerKey(playerId, currency);
    const base = this.store.committedAccount(key);
    const staged = this.deltas.get(key);
    if (staged === undefined) return base;
    return {
      playerId,
      currency,
      balanceMinor: (base?.balanceMinor ?? 0n) + staged.delta,
      ledgerSeq: staged.seq,
    };
  }

  /** The locked account's replenishment state (committed and staged transactions). */
  private replenishment(playerId: string, currency: string): ReplenishmentState {
    const own = [...this.store.snapshot().transactions, ...this.staged].filter(
      (t) => t.playerId === playerId && t.currency === currency,
    );
    const settled = new Set(own.filter((t) => isTerminalKind(t.kind)).map((t) => t.betId));
    let cooldownMs = 0n;
    for (const t of own) {
      if (t.kind !== "grant" || t.key === grantKey(playerId)) continue;
      const left = this.store.createdAt(t.seq) + REPLENISHMENT_COOLDOWN_MS - this.store.nowMs;
      if (left > cooldownMs) cooldownMs = left;
    }
    const low =
      (this.account(playerId, currency)?.balanceMinor ?? 0n) < REPLENISHMENT_BALANCE_BELOW_MINOR;
    return {
      initialGrant: own.some((t) => t.key === grantKey(playerId)),
      unresolvedBet:
        low && cooldownMs === 0n && own.some((t) => t.kind === "stake" && !settled.has(t.betId)),
      cooldownMs,
    };
  }

  readonly scope: EconomyScope = {
    findByKey: async (key) => {
      await yieldNow();
      this.requireLock();
      return this.find(key);
    },
    findTerminal: async (betId) => {
      await yieldNow();
      this.requireLock();
      return this.terminal(betId);
    },
    lockPlayerAccount: async (playerId, currency) => {
      await yieldNow();
      const key = playerKey(playerId, currency);
      if (this.locked !== null && this.locked !== key) {
        throw reject("a ledger unit locks one player account at most");
      }
      this.locked = key;
      this.lockedPlayer = { playerId, currency };
      return this.account(playerId, currency);
    },
    replenishmentState: async () => {
      await yieldNow();
      this.requireLock();
      return this.replenishment(this.lockedPlayer!.playerId, this.lockedPlayer!.currency);
    },
    append: async (plan): Promise<AppendResult> => {
      await yieldNow();
      if (this.poisoned) throw reject("the unit was aborted by an earlier statement");
      if (this.requireLock() !== playerKey(plan.playerId, plan.currency)) {
        throw reject(`${plan.key}: the locked account is not the transaction's`);
      }
      if (!isAuthorityEpoch(plan.authorityEpoch)) {
        throw reject(`${plan.key}: a new transaction needs its authority epoch`);
      }
      if (plan.authorityEpoch !== this.store.currentEpoch) {
        this.poisoned = true;
        return { status: "stale-epoch" };
      }
      const violation = validatePosting(plan.entries);
      if (violation !== null) throw reject(`${plan.key}: ${violation}`);
      if (plan.entries.some((e) => e.currency !== plan.currency)) {
        throw reject(`${plan.key}: an entry is not in the transaction's currency`);
      }
      if (this.find(plan.key) !== null) throw reject(`${plan.key}: duplicate idempotency key`);
      if (plan.kind === "grant" && parseGrantKey(plan.key)?.requestId != null) {
        const refusal = isGrantAmountAllowed("replenishment", plan.currency, plan.amountMinor)
          ? replenishmentRefusal(
              this.account(plan.playerId, plan.currency)?.balanceMinor ?? 0n,
              this.replenishment(plan.playerId, plan.currency),
            )
          : "amount";
        if (refusal !== null) throw reject(`${plan.key}: replenishment refused (${refusal})`);
      } else if (
        plan.kind === "grant" &&
        !this.store.beforeEconomy &&
        !isGrantAmountAllowed("initial", plan.currency, plan.amountMinor)
      ) {
        throw reject(`${plan.key}: initial grant refused (amount)`);
      }
      if (isTerminalKind(plan.kind)) {
        const stake = plan.betId === null ? null : this.find(`stake:${plan.betId}`);
        if (plan.betId === null || stake === null) {
          throw reject(`${plan.key}: terminal settlement without a committed stake`);
        }
        if (
          stake.playerId !== plan.playerId ||
          stake.currency !== plan.currency ||
          stake.amountMinor !== plan.stakeMinor ||
          stake.roundNumber !== plan.roundNumber
        ) {
          throw reject(`${plan.key}: settlement differs from its stake`);
        }
        if (this.terminal(plan.betId) !== null) throw reject(`${plan.key}: bet already settled`);
      }
      const touched = new Map<string, { playerId: string; currency: string }>();
      for (const e of plan.entries) {
        if (e.account.owner === "player") {
          touched.set(accountKey(e.account), {
            playerId: e.account.playerId,
            currency: e.currency,
          });
        }
      }
      for (const { playerId, currency } of touched.values()) {
        const current = this.account(playerId, currency)?.balanceMinor ?? 0n;
        const next = current + playerDelta(plan.entries, playerId, currency);
        if (!isBalance(next)) throw reject(`${plan.key}: player balance would be ${next}`);
      }

      const tx = freezeTransaction(plan, this.store.takeSeq());
      this.staged.push(tx);
      this.stagedByKey.set(tx.key, tx);
      if (isTerminalKind(tx.kind) && tx.betId !== null) this.stagedTerminal.set(tx.betId, tx);
      for (const [key, { playerId, currency }] of touched) {
        const prior = this.deltas.get(key);
        this.deltas.set(key, {
          playerId,
          currency,
          delta: (prior?.delta ?? 0n) + playerDelta(plan.entries, playerId, currency),
          seq: tx.seq,
        });
      }
      const account = this.account(plan.playerId, plan.currency) ?? {
        playerId: plan.playerId,
        currency: plan.currency,
        balanceMinor: 0n,
        ledgerSeq: 0n,
      };
      return { status: "appended", transaction: tx, account: Object.freeze({ ...account }) };
    },
  };
}

export class MemoryLedgerStore implements EconomyStore {
  currentEpoch = 1n;
  nowMs = 0n;
  beforeEconomy = false;
  readonly faults: LedgerFault[] = [];
  failReads = false;
  commits = 0;
  aborts = 0;

  private readonly transactions: LedgerTransaction[] = [];
  private readonly byKey = new Map<string, LedgerTransaction>();
  private readonly terminalByBet = new Map<string, LedgerTransaction>();
  private readonly accounts = new Map<string, PlayerAccountState>();
  private readonly created = new Map<bigint, bigint>();
  private seqCounter = 0n;
  private tail: Promise<void> = Promise.resolve();

  async transact<T>(work: (scope: EconomyScope) => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      const fault = this.faults.shift();
      if (fault === "unavailable-before") {
        throw new LedgerStoreError("unavailable", "injected: the unit could not start");
      }
      const unit = new Unit(this);
      let result: T;
      try {
        result = await work(unit.scope);
      } catch (error) {
        this.aborts += 1;
        throw error;
      }
      if (fault === "unavailable-before-commit") {
        this.aborts += 1;
        throw new LedgerStoreError("unavailable", "injected: connection lost before COMMIT");
      }
      if (fault === "indeterminate-lost") {
        this.aborts += 1;
        throw new LedgerStoreError("indeterminate", "injected: COMMIT unanswered (not committed)");
      }
      if (unit.poisoned) {
        this.aborts += 1;
      } else {
        this.commit(unit);
      }
      if (fault === "indeterminate-committed") {
        throw new LedgerStoreError("indeterminate", "injected: COMMIT unanswered (committed)");
      }
      return result;
    } finally {
      release();
    }
  }

  async playerAccount(playerId: string, currency: string): Promise<PlayerAccountState | null> {
    await yieldNow();
    if (this.failReads) throw new LedgerStoreError("unavailable", "injected: read failed");
    return this.committedAccount(playerKey(playerId, currency));
  }

  /** A consistent copy of the committed ledger (transactions are frozen, in seq order). */
  snapshot(): LedgerSnapshot {
    return {
      transactions: [...this.transactions],
      playerAccounts: [...this.accounts.values()],
    };
  }

  timedSnapshot(): LedgerSnapshot & Required<Pick<LedgerSnapshot, "createdAtUs">> {
    return {
      ...this.snapshot(),
      createdAtUs: new Map(this.transactions.map((t) => [t.seq, this.createdAt(t.seq) * 1_000n])),
    };
  }

  get transactionCount(): number {
    return this.transactions.length;
  }

  committedByKey(key: string): LedgerTransaction | null {
    return this.byKey.get(key) ?? null;
  }

  committedTerminal(betId: string): LedgerTransaction | null {
    return this.terminalByBet.get(betId) ?? null;
  }

  committedAccount(key: string): PlayerAccountState | null {
    return this.accounts.get(key) ?? null;
  }

  takeSeq(): bigint {
    this.seqCounter += 1n;
    this.created.set(this.seqCounter, this.nowMs);
    return this.seqCounter;
  }

  /** When the transaction `seq` was created, by this store's clock. */
  createdAt(seq: bigint): bigint {
    return this.created.get(seq)!;
  }

  /** Applies a unit in one synchronous step, after re-checking it against the committed state. */
  private commit(unit: Unit): void {
    const next = new Map<string, PlayerAccountState>();
    for (const tx of unit.staged) {
      if (this.byKey.has(tx.key)) {
        this.aborts += 1;
        throw reject(`${tx.key}: duplicate idempotency key at commit`);
      }
      if (isTerminalKind(tx.kind) && tx.betId !== null && this.terminalByBet.has(tx.betId)) {
        this.aborts += 1;
        throw reject(`${tx.key}: bet already settled at commit`);
      }
    }
    for (const [key, d] of unit.deltas) {
      const base = this.accounts.get(key);
      const balanceMinor = (base?.balanceMinor ?? 0n) + d.delta;
      if (!isBalance(balanceMinor) || d.seq <= (base?.ledgerSeq ?? 0n)) {
        this.aborts += 1;
        throw reject(`${key}: balance ${balanceMinor} or seq ${d.seq} refused at commit`);
      }
      next.set(
        key,
        Object.freeze({
          playerId: d.playerId,
          currency: d.currency,
          balanceMinor,
          ledgerSeq: d.seq,
        }),
      );
    }
    for (const tx of unit.staged) {
      this.transactions.push(tx);
      this.byKey.set(tx.key, tx);
      if (isTerminalKind(tx.kind) && tx.betId !== null) this.terminalByBet.set(tx.betId, tx);
    }
    for (const [key, account] of next) this.accounts.set(key, account);
    this.commits += 1;
  }

  /** A FIFO lock: resolves with this unit's release once every earlier unit has released. */
  private acquire(): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const previous = this.tail;
    this.tail = previous.then(() => held);
    return previous.then(() => release);
  }
}
