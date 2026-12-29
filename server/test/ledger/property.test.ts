// P8-9a seeded property test (docs/09 §29 P8-9 acceptance: 10^5 random operation sequences).
//
// 1,000 sequences × 100 operations = 100,000 operations, generated from one master seed with a
// self-contained PRNG (mulberry32; no dependency, no fairness or RNG module). Each operation's
// outcome is predicted by an INDEPENDENT reference model (plain maps, its own validation) and must
// match exactly; after every operation the ledger's balances, ledgerSeqs and transaction count
// must equal the model's, and every new transaction must balance per currency with no zero leg.
// After every sequence the full reconciliation must report nothing, and escrow, issuance and house
// must equal the model's totals. Faults are injected into ~1% of operations.
//
// A second part runs 40 sequences of 5 concurrent batches × 50 operations (10,000 operations):
// each batch is started at once (Promise.all) and must give the same outcomes as the model run
// serially in call order, so interleaving can neither overdraw nor double-apply. This is a TEST
// MODEL property; it says nothing about PostgreSQL isolation or row locks (P8-9b).
//
// Reproduce a failure with the seed it reports:
//   LEDGER_PROPERTY_SEED=0x… [LEDGER_PROPERTY_SEQUENCE=n] npx vitest run test/ledger/property.test.ts
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MAX_MINOR } from "../../src/ledger/money";
import { reconcile } from "../../src/ledger/reconcile";
import type {
  LedgerTransaction,
  PlayerBalance,
  TerminalKind,
  WinKind,
} from "../../src/ledger/types";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import type { WalletPort } from "../../src/settlement/wallet-port";
import { MemoryLedgerStore, type LedgerFault } from "../helpers/memory-ledger-store";

const DEFAULT_SEED = 0x89a5eed1;
const parseSeed = (s: string | undefined) => (s === undefined ? null : Number(s) >>> 0);
const MASTER_SEED = parseSeed(process.env.LEDGER_PROPERTY_SEED) ?? DEFAULT_SEED;
const ONLY_SEQUENCE =
  process.env.LEDGER_PROPERTY_SEQUENCE === undefined
    ? null
    : Number(process.env.LEDGER_PROPERTY_SEQUENCE);

const SEQUENCES = 1_000;
const STEPS = 100;
const CONCURRENT_SEQUENCES = 40;
const BATCHES = 5;
const BATCH_SIZE = 50;
const MAX_INT64 = 2n ** 63n - 1n;
const hex = (n: number) => `0x${(n >>> 0).toString(16)}`;

// ---------------------------------------------------------------------------------------------
// Deterministic generator (test only; Numbers here are random draws, never money).

function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
const sequenceSeed = (master: number, index: number, salt: number) =>
  fmix32((master + Math.imul(index + 1, 0x9e3779b9) + salt) >>> 0);

class Rng {
  private a: number;
  constructor(seed: number) {
    this.a = seed >>> 0;
  }
  next(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }
  int(n: number): number {
    return Math.floor((this.next() / 2 ** 32) * n);
  }
  chance(p: number): boolean {
    return this.next() / 2 ** 32 < p;
  }
  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)]!;
  }
  /** Uniform-ish bigint in [lo, hi] (128 random bits mod span). */
  big(lo: bigint, hi: bigint): bigint {
    let r = 0n;
    for (let i = 0; i < 4; i += 1) r = (r << 32n) | BigInt(this.next());
    return lo + (r % (hi - lo + 1n));
  }
  uuid(): string {
    const h = [0, 1, 2, 3].map(() => this.next().toString(16).padStart(8, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
}

// ---------------------------------------------------------------------------------------------
// Operations and the independent reference model.

/** The bet a settlement names, with the player and currency its caller believes it has. */
type Settled = { betId: string; playerId: string; currency: string; epoch: bigint };

type Op =
  | { t: "grant"; playerId: string; currency: string; amountMinor: bigint; epoch: bigint }
  | {
      t: "stake";
      betId: string;
      playerId: string;
      currency: string;
      stakeMinor: bigint;
      roundNumber: bigint;
      epoch: bigint;
    }
  | ({ t: "win"; kind: WinKind; payoutMinor: bigint } & Settled)
  | ({ t: "loss" | "void" } & Settled)
  | { t: "balance"; playerId: string; currency: string }
  | { t: "bump-epoch" };

interface Expectation {
  status: string;
  reason?: string;
  settledBy?: TerminalKind;
  key?: string;
  /** The model effect of a commit (state only; the seq is recorded separately). */
  apply?: () => void;
  /** The player account whose ledgerSeq the commit sets. */
  touches?: string;
  /** That account's balance right after this commit (set when the effect is applied). */
  balanceAfter?: bigint;
  balance?: PlayerBalance;
}

interface ModelBet {
  readonly playerId: string;
  readonly currency: string;
  readonly stake: bigint;
  readonly round: bigint;
  readonly stakeContent: string;
  terminal: { kind: TerminalKind; payout: bigint } | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CURRENCY_RE = /^[A-Z][A-Z0-9]{2,7}$/;
const validAmount = (x: bigint) => x >= 1n && x <= MAX_MINOR;
const validPositive64 = (x: bigint) => x >= 1n && x <= MAX_INT64;
const acct = (playerId: string, currency: string) => `player:${playerId}:${currency}`;

class Model {
  epoch = 1n;
  txCount = 0;
  lastSeq = 0n;
  readonly balances = new Map<string, bigint>();
  readonly seqs = new Map<string, bigint>();
  readonly contents = new Map<string, string>();
  readonly bets = new Map<string, ModelBet>();
  readonly grants = new Map<string, bigint>();
  readonly house = new Map<string, bigint>();
  readonly escrow = new Map<string, bigint>();

  bal(playerId: string, currency: string): bigint {
    return this.balances.get(acct(playerId, currency)) ?? 0n;
  }
  seq(playerId: string, currency: string): bigint {
    return this.seqs.get(acct(playerId, currency)) ?? 0n;
  }
  private bump(map: Map<string, bigint>, key: string, delta: bigint) {
    map.set(key, (map.get(key) ?? 0n) + delta);
  }
  private commit(key: string, content: string) {
    this.contents.set(key, content);
    this.txCount += 1;
  }

  predict(op: Op): Expectation {
    const inv = (reason: string): Expectation => ({ status: "invalid", reason });
    switch (op.t) {
      case "bump-epoch":
        return { status: "none" };
      case "balance":
        if (!UUID_RE.test(op.playerId)) return inv("player-id");
        if (!CURRENCY_RE.test(op.currency)) return inv("currency");
        return {
          status: "ok",
          balance: {
            balanceMinor: this.bal(op.playerId, op.currency),
            currency: op.currency,
            ledgerSeq: this.seq(op.playerId, op.currency),
          },
        };
      case "grant": {
        if (!UUID_RE.test(op.playerId)) return inv("player-id");
        if (!CURRENCY_RE.test(op.currency)) return inv("currency");
        if (!validAmount(op.amountMinor)) return inv("amount");
        if (!validPositive64(op.epoch)) return inv("epoch");
        const key = `grant:${op.playerId}:initial`;
        const content = `grant|${op.playerId}|${op.currency}|${op.amountMinor}`;
        const prior = this.contents.get(key);
        if (prior !== undefined)
          return { status: prior === content ? "replayed" : "conflict", key };
        if (this.bal(op.playerId, op.currency) + op.amountMinor > MAX_MINOR) {
          return { status: "not-representable" };
        }
        if (op.epoch !== this.epoch) return { status: "stale-epoch" };
        return {
          status: "ok",
          key,
          touches: acct(op.playerId, op.currency),
          apply: () => {
            this.bump(this.balances, acct(op.playerId, op.currency), op.amountMinor);
            this.bump(this.grants, op.currency, op.amountMinor);
            this.commit(key, content);
          },
        };
      }
      case "stake": {
        if (!UUID_RE.test(op.betId)) return inv("bet-id");
        if (!UUID_RE.test(op.playerId)) return inv("player-id");
        if (!CURRENCY_RE.test(op.currency)) return inv("currency");
        if (!validAmount(op.stakeMinor)) return inv("amount");
        if (!validPositive64(op.roundNumber)) return inv("round-number");
        if (!validPositive64(op.epoch)) return inv("epoch");
        const key = `stake:${op.betId}`;
        const content = `stake|${op.betId}|${op.playerId}|${op.currency}|${op.stakeMinor}|${op.roundNumber}`;
        const prior = this.contents.get(key);
        if (prior !== undefined)
          return { status: prior === content ? "replayed" : "conflict", key };
        if (this.bal(op.playerId, op.currency) < op.stakeMinor) {
          return { status: "insufficient-funds" };
        }
        if (op.epoch !== this.epoch) return { status: "stale-epoch" };
        return {
          status: "ok",
          key,
          touches: acct(op.playerId, op.currency),
          apply: () => {
            this.bump(this.balances, acct(op.playerId, op.currency), -op.stakeMinor);
            this.bump(this.escrow, op.currency, op.stakeMinor);
            this.bets.set(op.betId, {
              playerId: op.playerId,
              currency: op.currency,
              stake: op.stakeMinor,
              round: op.roundNumber,
              stakeContent: content,
              terminal: null,
            });
            this.commit(key, content);
          },
        };
      }
      case "win":
      case "loss":
      case "void": {
        const kind: TerminalKind = op.t === "win" ? op.kind : op.t;
        if (!UUID_RE.test(op.betId)) return inv("bet-id");
        const payout = op.t === "win" ? op.payoutMinor : 0n;
        if (op.t === "win" && !validAmount(payout)) return inv("amount");
        if (!UUID_RE.test(op.playerId)) return inv("player-id");
        if (!CURRENCY_RE.test(op.currency)) return inv("currency");
        if (!validPositive64(op.epoch)) return inv("epoch");
        const key = `${kind}:${op.betId}`;
        const content = op.t === "win" ? `${kind}|${op.betId}|${payout}` : `${kind}|${op.betId}`;
        const prior = this.contents.get(key);
        const bet = this.bets.get(op.betId);
        const own = bet?.playerId === op.playerId && bet.currency === op.currency;
        if (prior !== undefined)
          return { status: own && prior === content ? "replayed" : "conflict", key };
        if (bet === undefined) return { status: "unknown-bet" };
        if (!own) return { status: "conflict", key: `stake:${op.betId}` };
        if (bet.terminal !== null)
          return { status: "already-settled", settledBy: bet.terminal.kind };
        if (op.t === "win" && payout < bet.stake) return inv("payout-below-stake");
        const credit = op.t === "win" ? payout : op.t === "void" ? bet.stake : 0n;
        if (credit > 0n && this.bal(bet.playerId, bet.currency) + credit > MAX_MINOR) {
          return { status: "not-representable" };
        }
        if (op.epoch !== this.epoch) return { status: "stale-epoch" };
        return {
          status: "ok",
          key,
          touches: credit > 0n ? acct(bet.playerId, bet.currency) : undefined,
          apply: () => {
            this.bump(this.balances, acct(bet.playerId, bet.currency), credit);
            this.bump(this.escrow, bet.currency, -bet.stake);
            this.bump(
              this.house,
              bet.currency,
              op.t === "win" ? -(payout - bet.stake) : op.t === "loss" ? bet.stake : 0n,
            );
            bet.terminal = { kind, payout };
            this.commit(key, content);
          },
        };
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Generation.

interface Ctx {
  readonly players: readonly string[];
  readonly currencies: readonly string[];
}

const largeAmount = (r: Rng): bigint =>
  r.chance(0.6)
    ? r.big(1n, 1_000n)
    : r.chance(0.5)
      ? r.big(1n, 10n ** 9n)
      : r.chance(0.6)
        ? r.big(1n, MAX_MINOR)
        : r.pick([1n, 2n, MAX_MINOR - 1n, MAX_MINOR]);

const grantAmount = (r: Rng): bigint =>
  r.chance(0.75)
    ? r.big(1_000n, 10n ** 12n)
    : r.chance(0.5)
      ? r.big(1n, MAX_MINOR)
      : r.pick([1n, MAX_MINOR - 1n, MAX_MINOR]);

function payoutFor(r: Rng, stake: bigint): bigint {
  switch (r.int(7)) {
    case 0:
      return stake; // the zero house leg
    case 1:
      return stake + r.big(1n, 1_000n);
    case 2:
      return (stake * BigInt(100 + r.int(563))) / 100n; // cashout-like, ≤ 6.62×
    case 3:
      return stake * BigInt(1 + r.int(25_000)); // jackpot-like; may exceed MAX_MINOR (invalid)
    case 4:
      return stake > 1n ? stake - 1n : stake + 1n; // below the stake when possible
    case 5:
      return r.big(stake, MAX_MINOR >= stake ? MAX_MINOR : stake);
    default:
      return stake + r.big(0n, stake);
  }
}

function genOp(r: Rng, m: Model, ctx: Ctx, concurrent: boolean): Op {
  const player = () => r.pick(ctx.players);
  const currency = () => (r.chance(0.8) ? ctx.currencies[0]! : r.pick(ctx.currencies));
  // The fourth player's grant is in the second currency; a player mostly stakes in its own.
  const home = (p: string) => ctx.currencies[ctx.players.indexOf(p) === 3 ? 1 : 0]!;
  const epoch = () => (r.chance(0.94) || m.epoch === 1n ? m.epoch : r.big(1n, m.epoch - 1n));
  const betIds = [...m.bets.keys()];
  const open = betIds.filter((b) => m.bets.get(b)!.terminal === null);
  const settled = betIds.filter((b) => m.bets.get(b)!.terminal !== null);
  const newStake = (): Op => {
    const playerId = player();
    const c = r.chance(0.85) ? home(playerId) : r.pick(ctx.currencies);
    const bal = m.bal(playerId, c);
    const stakeMinor =
      bal > 0n && r.chance(concurrent ? 0.5 : 0.75)
        ? r.big(1n, bal)
        : bal > 0n && r.chance(0.5)
          ? bal + r.big(1n, 1_000n) // an overdraw attempt
          : largeAmount(r);
    return {
      t: "stake",
      betId: r.uuid(),
      playerId,
      currency: c,
      stakeMinor: stakeMinor > MAX_MINOR ? MAX_MINOR : stakeMinor,
      roundNumber: r.big(1n, 50n),
      epoch: epoch(),
    };
  };
  /** A settlement naming its bet's own account, or (6%) another player or currency. */
  const settleOp = (betId: string, kind: TerminalKind, payout: bigint, e: bigint): Op => {
    const b = m.bets.get(betId);
    const bet: Settled = {
      betId,
      playerId: b?.playerId ?? player(),
      currency: b?.currency ?? currency(),
      epoch: e,
    };
    if (r.chance(0.06)) {
      if (r.chance(0.5)) bet.playerId = ctx.players.find((p) => p !== bet.playerId)!;
      else bet.currency = ctx.currencies.find((c) => c !== bet.currency)!;
    }
    return kind === "cashout" || kind === "jackpot"
      ? { t: "win", ...bet, kind, payoutMinor: payout }
      : { t: kind, ...bet };
  };

  /** A replay of a committed stake: exact, or with one content field changed (a conflict). */
  const replayStake = (): Op => {
    const betId = r.pick(betIds);
    const b = m.bets.get(betId)!;
    const base = {
      t: "stake" as const,
      betId,
      playerId: b.playerId,
      currency: b.currency,
      stakeMinor: b.stake,
      roundNumber: b.round,
      epoch: epoch(),
    };
    if (r.chance(0.55)) return base; // exact replay
    switch (r.int(4)) {
      case 0:
        return { ...base, stakeMinor: b.stake === MAX_MINOR ? b.stake - 1n : b.stake + 1n };
      case 1:
        return { ...base, roundNumber: b.round + 1n };
      case 2:
        return { ...base, playerId: ctx.players.find((p) => p !== b.playerId)! };
      default:
        return { ...base, currency: ctx.currencies.find((c) => c !== b.currency)! };
    }
  };
  /** A first settlement of an open bet. */
  const settleOpen = (): Op => {
    const betId = r.pick(open);
    const b = m.bets.get(betId)!;
    const k = r.int(100);
    const kind: TerminalKind = k < 45 ? "cashout" : k < 60 ? "jackpot" : k < 88 ? "loss" : "void";
    return settleOp(betId, kind, payoutFor(r, b.stake), epoch());
  };
  /** A settlement of a settled bet: exact replay, conflicting replay, or another kind. */
  const settleAgain = (): Op => {
    const betId = r.pick(settled);
    const t = m.bets.get(betId)!.terminal!;
    const k = r.int(3);
    if (k === 0) return settleOp(betId, t.kind, t.payout, epoch()); // exact replay
    if (k === 1 && (t.kind === "cashout" || t.kind === "jackpot")) {
      return settleOp(
        betId,
        t.kind,
        t.payout === MAX_MINOR ? t.payout - 1n : t.payout + 1n,
        epoch(),
      );
    }
    const other = r.pick(
      (["cashout", "jackpot", "loss", "void"] as const).filter((x) => x !== t.kind),
    );
    return settleOp(betId, other, m.bets.get(betId)!.stake, epoch());
  };

  // Each band falls back to a new stake only when it has nothing to act on.
  const roll = r.int(100);
  if (roll < 8) {
    return {
      t: "grant",
      playerId: player(),
      currency: currency(),
      amountMinor: grantAmount(r),
      epoch: epoch(),
    };
  }
  if (roll < 36) return newStake();
  if (roll < 43) return betIds.length > 0 ? replayStake() : newStake();
  if (roll < 64) return open.length > 0 ? settleOpen() : newStake();
  if (roll < 80) {
    if (settled.length > 0) return settleAgain();
    return open.length > 0 ? settleOpen() : newStake();
  }
  if (roll < 84) {
    return settleOp(
      r.uuid(),
      r.pick(["cashout", "jackpot", "loss", "void"] as const),
      10n,
      epoch(),
    );
  }
  if (roll < 89) {
    // One malformed field.
    const account = { playerId: player(), currency: "XTS" };
    switch (r.int(13)) {
      case 0:
        return {
          t: "grant",
          playerId: player(),
          currency: "XTS",
          amountMinor: r.pick([0n, -1n, MAX_MINOR + 1n]),
          epoch: m.epoch,
        };
      case 1:
        return {
          t: "grant",
          playerId: player().toUpperCase(),
          currency: "XTS",
          amountMinor: 1n,
          epoch: m.epoch,
        };
      case 2:
        return {
          t: "grant",
          playerId: player(),
          currency: r.pick(["xts", "A", "XTS-1"]),
          amountMinor: 1n,
          epoch: m.epoch,
        };
      case 3:
        return { ...(newStake() as Extract<Op, { t: "stake" }>), betId: "bet-1" };
      case 4:
        return {
          ...(newStake() as Extract<Op, { t: "stake" }>),
          roundNumber: r.pick([0n, MAX_INT64 + 1n]),
        };
      case 5:
        return { ...(newStake() as Extract<Op, { t: "stake" }>), epoch: 0n };
      case 6:
        return {
          ...(newStake() as Extract<Op, { t: "stake" }>),
          stakeMinor: r.pick([0n, -5n, MAX_MINOR + 1n]),
        };
      case 7:
        return {
          t: "win",
          ...account,
          betId: r.pick([...betIds, r.uuid()]),
          kind: "cashout",
          payoutMinor: r.pick([0n, MAX_MINOR + 1n]),
          epoch: m.epoch,
        };
      case 8:
        return { t: "loss", ...account, betId: `${r.uuid()}:x`, epoch: m.epoch };
      case 9:
        return { t: "loss", ...account, playerId: "p1", betId: r.uuid(), epoch: m.epoch };
      case 10:
        return { t: "void", ...account, currency: "xts", betId: r.uuid(), epoch: m.epoch };
      case 11:
        return { t: "grant", ...account, amountMinor: 1n, epoch: r.pick([0n, MAX_INT64 + 1n]) };
      default:
        return { t: "void", ...account, betId: r.pick([...betIds, r.uuid()]), epoch: 0n };
    }
  }
  if (!concurrent && roll < 95) {
    return {
      t: "balance",
      playerId: r.chance(0.95) ? player() : "nobody",
      currency: currency(),
    };
  }
  if (!concurrent && roll < 97) return { t: "bump-epoch" };
  return newStake();
}

// ---------------------------------------------------------------------------------------------
// Execution and checks.

type Outcome = {
  status: string;
  reason?: string;
  settledBy?: string;
  applied?: string;
  key?: string;
  transaction?: LedgerTransaction;
  balance?: PlayerBalance;
};

function execute(wallet: WalletPort, op: Op): Promise<Outcome> {
  switch (op.t) {
    case "grant":
      return wallet.grant({ ...op, authorityEpoch: op.epoch });
    case "stake":
      return wallet.reserveStake({ ...op, authorityEpoch: op.epoch });
    case "win":
      return wallet.settleWin({ ...op, authorityEpoch: op.epoch });
    case "loss":
      return wallet.settleLoss({ ...op, authorityEpoch: op.epoch });
    case "void":
      return wallet.voidBet({ ...op, authorityEpoch: op.epoch });
    case "balance":
      return wallet.balance(op.playerId, op.currency);
    case "bump-epoch":
      return Promise.resolve({ status: "none" });
  }
}

const show = (x: unknown) =>
  JSON.stringify(x, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v));

interface Stats {
  ops: number;
  readonly byOp: Map<string, number>;
  readonly byStatus: Map<string, number>;
  zeroHouseLeg: number;
  maxMinorAmounts: number;
  faults: number;
  /** Settlements refused because they named another player or currency than the stake. */
  wrongAccount: number;
}
const newStats = (): Stats => ({
  ops: 0,
  byOp: new Map(),
  byStatus: new Map(),
  zeroHouseLeg: 0,
  maxMinorAmounts: 0,
  faults: 0,
  wrongAccount: 0,
});
const tally = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

class Harness {
  readonly store = new MemoryLedgerStore();
  readonly model = new Model();
  readonly wallet: WalletPort;
  readonly transcript = createHash("sha256");

  constructor(
    readonly ctx: Ctx,
    readonly stats: Stats,
    wrap: (w: WalletPort) => WalletPort = (w) => w,
  ) {
    this.wallet = wrap(new InternalLedgerWallet(this.store));
  }

  /** Applies an expected commit to the model and remembers the balance it leaves. */
  apply(exp: Expectation): void {
    exp.apply?.();
    if (exp.touches !== undefined) exp.balanceAfter = this.model.balances.get(exp.touches) ?? 0n;
  }

  /** Checks one outcome against its expectation; records the commit's seq in the model. */
  verify(op: Op, exp: Expectation, out: Outcome, fault: LedgerFault | null): void {
    const fail = (msg: string) => {
      throw new Error(`${msg}; expected ${show(exp)}, got ${show(out)}`);
    };
    this.transcript.update(`${out.status}|${out.reason ?? ""}|${out.transaction?.seq ?? ""};`);
    tally(this.stats.byStatus, out.status);
    if (fault !== null) {
      if (out.status !== "unavailable") fail(`fault ${fault} not reported`);
      const applied =
        fault === "indeterminate-lost" || fault === "indeterminate-committed" ? "unknown" : "no";
      if (out.applied !== applied) fail(`fault ${fault} reported applied=${out.applied}`);
      if (fault === "indeterminate-committed" && exp.status === "ok") {
        const tx = this.store.committedByKey(exp.key!);
        if (tx === null) fail("an indeterminate commit did not commit");
        this.committed(tx!, exp);
      }
      return;
    }
    if (out.status !== exp.status) fail("status mismatch");
    if (exp.reason !== undefined && out.reason !== exp.reason) fail("reason mismatch");
    if (out.status === "conflict") {
      if (out.key !== exp.key) fail("conflict key mismatch");
      if (op.t !== "stake" && exp.key!.startsWith("stake:")) this.stats.wrongAccount += 1;
    }
    if (exp.settledBy !== undefined && out.settledBy !== exp.settledBy) fail("settledBy mismatch");
    if (op.t === "balance" && out.status === "ok") {
      if (show(out.balance) !== show(exp.balance)) fail("balance mismatch");
      return;
    }
    if (out.status === "replayed") {
      if (out.transaction !== this.store.committedByKey(exp.key!))
        fail("replay is not the original");
    }
    if (out.status === "ok") {
      const tx = out.transaction!;
      this.committed(tx, exp);
      if (exp.touches !== undefined) {
        if (out.balance!.ledgerSeq !== tx.seq) fail("ledgerSeq is not the commit's seq");
        if (out.balance!.balanceMinor !== exp.balanceAfter) fail("balance after commit");
      }
    }
  }

  private committed(tx: LedgerTransaction, exp: Expectation): void {
    if (tx.key !== exp.key) throw new Error(`committed ${tx.key}, expected ${exp.key}`);
    if (tx.seq <= this.model.lastSeq) throw new Error(`seq ${tx.seq} after ${this.model.lastSeq}`);
    this.model.lastSeq = tx.seq;
    if (exp.touches !== undefined) this.model.seqs.set(exp.touches, tx.seq);
    if (tx.entries.length < 2) throw new Error("fewer than two legs");
    const sums = new Map<string, bigint>();
    for (const e of tx.entries) {
      if (e.amountMinor === 0n) throw new Error("zero leg");
      if (e.currency !== tx.currency || e.account.currency !== tx.currency) {
        throw new Error("leg outside the transaction's currency");
      }
      if (e.amountMinor === MAX_MINOR || e.amountMinor === -MAX_MINOR)
        this.stats.maxMinorAmounts += 1;
      sums.set(e.currency, (sums.get(e.currency) ?? 0n) + e.amountMinor);
    }
    for (const [c, s] of sums) if (s !== 0n) throw new Error(`${c} sums to ${s}`);
    if ((tx.kind === "cashout" || tx.kind === "jackpot") && tx.entries.length === 2) {
      this.stats.zeroHouseLeg += 1;
    }
  }

  /** Ledger state equals the model: count, every balance and ledgerSeq, no leftover fault. */
  compareState(): void {
    if (this.store.transactionCount !== this.model.txCount) {
      throw new Error(`store has ${this.store.transactionCount} tx, model ${this.model.txCount}`);
    }
    if (this.store.faults.length !== 0) throw new Error("an injected fault was not consumed");
    for (const p of this.ctx.players) {
      for (const c of this.ctx.currencies) {
        const a = this.store.committedAccount(acct(p, c));
        const balance = a?.balanceMinor ?? 0n;
        const seq = a?.ledgerSeq ?? 0n;
        if (balance < 0n) throw new Error(`${acct(p, c)} is negative`);
        if (balance !== this.model.bal(p, c) || seq !== this.model.seq(p, c)) {
          throw new Error(
            `${acct(p, c)}: store ${balance}/${seq}, model ${this.model.bal(p, c)}/${this.model.seq(p, c)}`,
          );
        }
      }
    }
  }

  /** Full reconciliation, and system accounts equal the model's totals. */
  reconcileAll(verifyDigests: boolean): void {
    const report = reconcile(this.store.timedSnapshot(), { verifyDigests });
    if (!report.ok) throw new Error(`reconciliation: ${show(report.findings.slice(0, 3))}`);
    for (const c of this.ctx.currencies) {
      const check = (account: string, expected: bigint) => {
        const got = report.balances.get(account) ?? 0n;
        if (got !== expected) throw new Error(`${account} is ${got}, model ${expected}`);
      };
      check(`escrow:${c}`, this.model.escrow.get(c) ?? 0n);
      check(`house:${c}`, this.model.house.get(c) ?? 0n);
      check(`issuance:${c}`, -(this.model.grants.get(c) ?? 0n));
    }
    const open = [...this.model.bets.values()].filter((b) => b.terminal === null).length;
    if (report.openBets !== open || report.settledBets !== this.model.bets.size - open) {
      throw new Error("bet counts differ from the model");
    }
  }
}

const FAULTS: readonly LedgerFault[] = [
  "unavailable-before",
  "unavailable-before-commit",
  "indeterminate-lost",
  "indeterminate-committed",
];

function contextFor(r: Rng): Ctx {
  return { players: [r.uuid(), r.uuid(), r.uuid(), r.uuid()], currencies: ["XTS", "XQA"] };
}

/** One serial sequence; throws with the seed, step and operation on any violation. */
async function runSequence(
  index: number,
  stats: Stats,
  wrap?: (w: WalletPort) => WalletPort,
): Promise<string> {
  const seed = sequenceSeed(MASTER_SEED, index, 0);
  const r = new Rng(seed);
  const h = new Harness(contextFor(r), stats, wrap);
  let step = -1;
  let op: Op | null = null;
  try {
    for (step = 0; step < STEPS; step += 1) {
      op =
        step < h.ctx.players.length
          ? {
              t: "grant",
              playerId: h.ctx.players[step]!,
              currency: step === 3 ? "XQA" : "XTS",
              amountMinor: grantAmount(r),
              epoch: h.model.epoch,
            }
          : genOp(r, h.model, h.ctx, false);
      stats.ops += 1;
      tally(stats.byOp, op.t);
      if (op.t === "bump-epoch") {
        h.model.epoch += 1n;
        h.store.currentEpoch = h.model.epoch;
        continue;
      }
      const exp = h.model.predict(op);
      let fault: LedgerFault | null = null;
      if (exp.status !== "invalid" && op.t !== "balance" && r.chance(0.01)) {
        fault = r.pick(FAULTS);
        h.store.faults.push(fault);
        stats.faults += 1;
      }
      const out = await execute(h.wallet, op);
      if (exp.status === "ok" && (fault === null || fault === "indeterminate-committed"))
        h.apply(exp);
      h.verify(op, exp, out, fault);
      h.compareState();
    }
    op = null;
    h.reconcileAll(true);
  } catch (error) {
    throw new Error(
      `ledger property failed: master seed ${hex(MASTER_SEED)}, sequence ${index} (seed ${hex(seed)}), ` +
        `step ${step}${op === null ? " (end of sequence)" : `, op ${show(op)}`}: ${(error as Error).message}. ` +
        `Reproduce: LEDGER_PROPERTY_SEED=${hex(MASTER_SEED)} LEDGER_PROPERTY_SEQUENCE=${index}`,
    );
  }
  return h.transcript.digest("hex");
}

/** One concurrent sequence: batches started at once must equal the serial model in call order. */
async function runConcurrentSequence(index: number, stats: Stats): Promise<void> {
  const seed = sequenceSeed(MASTER_SEED, index, 0x5bd1e995);
  const r = new Rng(seed);
  const h = new Harness(contextFor(r), stats);
  let where = "setup";
  try {
    for (const [i, p] of h.ctx.players.entries()) {
      const op: Op = {
        t: "grant",
        playerId: p,
        currency: i === 3 ? "XQA" : "XTS",
        amountMinor: grantAmount(r),
        epoch: h.model.epoch,
      };
      const exp = h.model.predict(op);
      stats.ops += 1;
      const out = await execute(h.wallet, op);
      if (exp.status === "ok") h.apply(exp);
      h.verify(op, exp, out, null);
    }
    for (let batch = 0; batch < BATCHES; batch += 1) {
      where = `batch ${batch}`;
      const planned: { op: Op; exp: Expectation }[] = [];
      for (let i = 0; i < BATCH_SIZE; i += 1) {
        const op = genOp(r, h.model, h.ctx, true);
        const exp = h.model.predict(op);
        if (exp.status === "ok") h.apply(exp); // serial semantics in call order
        planned.push({ op, exp });
        stats.ops += 1;
        tally(stats.byOp, `concurrent-${op.t}`);
      }
      const outcomes = await Promise.all(planned.map(({ op }) => execute(h.wallet, op)));
      for (const [i, { op, exp }] of planned.entries()) {
        where = `batch ${batch}, op ${i} ${show(op)}`;
        h.verify(op, exp, outcomes[i]!, null);
      }
      where = `batch ${batch} state`;
      h.compareState();
      h.reconcileAll(false);
    }
    h.reconcileAll(true);
  } catch (error) {
    throw new Error(
      `ledger concurrent property failed: master seed ${hex(MASTER_SEED)}, concurrent sequence ${index} ` +
        `(seed ${hex(seed)}), ${where}: ${(error as Error).message}. Reproduce: LEDGER_PROPERTY_SEED=${hex(MASTER_SEED)}`,
    );
  }
}

// ---------------------------------------------------------------------------------------------

describe("ledger property test (seeded, 100,000 operations)", () => {
  it(`holds every invariant over ${SEQUENCES} × ${STEPS} operations (master seed ${hex(MASTER_SEED)})`, async () => {
    const stats = newStats();
    const started = performance.now();
    const indices = ONLY_SEQUENCE === null ? [...Array(SEQUENCES).keys()] : [ONLY_SEQUENCE];
    for (const i of indices) await runSequence(i, stats);
    const ms = Math.round(performance.now() - started);
    console.info(
      `[P8-9a property] master seed ${hex(MASTER_SEED)}: ${stats.ops} operations in ${indices.length} sequences, ${ms} ms; ` +
        `faults ${stats.faults}; wrong-account settlements ${stats.wrongAccount}; zero-house-leg wins ${stats.zeroHouseLeg}; ±MAX_MINOR legs ${stats.maxMinorAmounts}\n` +
        `  ops ${show(Object.fromEntries(stats.byOp))}\n  outcomes ${show(Object.fromEntries(stats.byStatus))}`,
    );
    if (ONLY_SEQUENCE !== null) return;
    expect(stats.ops).toBe(SEQUENCES * STEPS);
    // Every outcome and edge is exercised, not just reachable.
    for (const status of [
      "ok",
      "replayed",
      "conflict",
      "insufficient-funds",
      "unknown-bet",
      "already-settled",
      "not-representable",
      "stale-epoch",
      "invalid",
      "unavailable",
    ]) {
      expect(stats.byStatus.get(status) ?? 0, status).toBeGreaterThanOrEqual(100);
    }
    expect(stats.zeroHouseLeg).toBeGreaterThanOrEqual(100);
    expect(stats.maxMinorAmounts).toBeGreaterThanOrEqual(10);
    expect(stats.faults).toBeGreaterThanOrEqual(300);
    expect(stats.wrongAccount).toBeGreaterThanOrEqual(100);
  }, 600_000);

  it(`concurrent batches equal the serial model: ${CONCURRENT_SEQUENCES} × ${BATCHES} × ${BATCH_SIZE} operations`, async () => {
    const stats = newStats();
    const started = performance.now();
    for (let i = 0; i < CONCURRENT_SEQUENCES; i += 1) await runConcurrentSequence(i, stats);
    const ms = Math.round(performance.now() - started);
    console.info(
      `[P8-9a concurrent] master seed ${hex(MASTER_SEED)}: ${stats.ops} operations, ${ms} ms; ` +
        `outcomes ${show(Object.fromEntries(stats.byStatus))}`,
    );
    expect(stats.ops).toBe(CONCURRENT_SEQUENCES * (4 + BATCHES * BATCH_SIZE));
    expect(stats.byStatus.get("insufficient-funds") ?? 0).toBeGreaterThanOrEqual(100);
    expect(stats.byStatus.get("replayed") ?? 0).toBeGreaterThanOrEqual(100);
    expect(stats.byStatus.get("already-settled") ?? 0).toBeGreaterThanOrEqual(100);
  }, 600_000);

  it("is reproducible: the same seed gives the same transcript", async () => {
    const a = await runSequence(17, newStats());
    const b = await runSequence(17, newStats());
    expect(a).toBe(b);
    expect(await runSequence(18, newStats())).not.toBe(a);
  });

  it("detects a defective wallet and reports the failing seed", async () => {
    // A wallet that misreports conflicts as replays (an idempotency defect).
    const defective = (w: WalletPort): WalletPort => {
      const fix = <T extends { status: string }>(r: T): T =>
        r.status === "conflict" ? ({ ...r, status: "replayed" } as T) : r;
      return {
        grant: async (c) => fix(await w.grant(c)),
        reserveStake: async (c) => fix(await w.reserveStake(c)),
        settleWin: async (c) => fix(await w.settleWin(c)),
        settleLoss: async (c) => fix(await w.settleLoss(c)),
        voidBet: async (c) => fix(await w.voidBet(c)),
        balance: (p, c) => w.balance(p, c),
      };
    };
    let message = "";
    for (let i = 0; i < 50 && message === ""; i += 1) {
      await runSequence(i, newStats(), defective).catch((e: Error) => (message = e.message));
    }
    expect(message).toMatch(
      /^ledger property failed: master seed 0x[0-9a-f]+, sequence \d+ \(seed 0x[0-9a-f]+\), step \d+, op /,
    );
    expect(message).toContain("status mismatch");
    expect(message).toMatch(
      /Reproduce: LEDGER_PROPERTY_SEED=0x[0-9a-f]+ LEDGER_PROPERTY_SEQUENCE=\d+/,
    );
  });
});
