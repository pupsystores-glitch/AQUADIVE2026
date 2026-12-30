// Seeded property test of the ledger and the AquaCoin economy (docs/09 §29 P8-9 acceptance: 10^5
// random operation sequences; owner decision 2026-12-28: 100,000 independent sequences).
//
// By default 1,000 sequences × 100 operations run; the qualification runs 100,000 sequences in
// ranges, over several processes (below). Each operation's outcome is predicted by an INDEPENDENT
// reference model (plain maps, its own validation, the approved amounts and periods as literals: no
// production constant or rule is imported) and must match exactly. After every operation the
// ledger's balances, ledgerSeqs, transaction count, escrow, house and issuance must equal the
// model's and every currency must sum to zero; every new transaction must balance with no zero leg.
// After every sequence the full reconciliation must report nothing, and the grants on record must be
// at most one initial grant per player, of exact amounts, 24 hours apart. Every sequence mixes two
// AQC players (initial grants, replenishments, a moving clock) with players of two test currencies,
// whose large amounts reach the representability bound. Faults are injected into ~1% of operations,
// and most of the commands they hit are sent again.
//
// A second part runs 40 sequences of 5 concurrent batches × 50 operations (10,000 operations):
// each batch is started at once (Promise.all) and must give the same outcomes as the model run
// serially in call order, so interleaving can neither overdraw nor double-apply.
//
// All of this is a TEST MODEL property: the store is the in-memory oracle. It says nothing about
// PostgreSQL: its constraints, triggers, isolation and row locks have their own tests (pg-*.test.ts).
//
// Reproduce a failure with the seed and sequence it reports:
//   LEDGER_PROPERTY_SEED=0x… LEDGER_PROPERTY_SEQUENCE=n npx vitest run test/ledger/property.test.ts
// Run one range (first index : number of sequences) and write its record to a directory:
//   LEDGER_PROPERTY_RANGE=0:5000 LEDGER_PROPERTY_OUT=<dir> npx vitest run test/ledger/property.test.ts
// Check that the records in a directory cover a span exactly once, without a failure, and with the
// required coverage (default span 0:100000):
//   LEDGER_PROPERTY_VERIFY=<dir> [LEDGER_PROPERTY_SPAN=0:100000] npx vitest run test/ledger/property.test.ts
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { reconcile } from "../../src/ledger/reconcile";
import type {
  LedgerTransaction,
  PlayerBalance,
  TerminalKind,
  WinKind,
} from "../../src/ledger/types";
import { AquaCoinWallet } from "../../src/settlement/internal-ledger-wallet";
import type { EconomyPort, WalletPort } from "../../src/settlement/wallet-port";
import { MemoryLedgerStore, type LedgerFault } from "../helpers/memory-ledger-store";

const DEFAULT_SEED = 0x89a5eed1;
const env = process.env;
const parseSeed = (s: string | undefined) => (s === undefined ? null : Number(s) >>> 0);
const MASTER_SEED = parseSeed(env.LEDGER_PROPERTY_SEED) ?? DEFAULT_SEED;
const ONLY_SEQUENCE =
  env.LEDGER_PROPERTY_SEQUENCE === undefined ? null : Number(env.LEDGER_PROPERTY_SEQUENCE);
interface Span {
  readonly start: number;
  readonly count: number;
}
function parseSpan(s: string | undefined): Span | null {
  if (s === undefined) return null;
  const m = /^(\d{1,9}):([1-9]\d{0,8})$/.exec(s);
  if (m === null) throw new Error(`a range is <first index>:<number of sequences>, not ${s}`);
  return { start: Number(m[1]), count: Number(m[2]) };
}
const RANGE = parseSpan(env.LEDGER_PROPERTY_RANGE);
const OUT = env.LEDGER_PROPERTY_OUT ?? null;
const VERIFY = env.LEDGER_PROPERTY_VERIFY ?? null;
const SPAN = parseSpan(env.LEDGER_PROPERTY_SPAN) ?? { start: 0, count: 100_000 };
const ROUTINE = RANGE === null && VERIFY === null;

const SEQUENCES = 1_000;
const STEPS = 100;
const CONCURRENT_SEQUENCES = 40;
const BATCHES = 5;
const BATCH_SIZE = 50;
const hex = (n: number) => `0x${(n >>> 0).toString(16)}`;

// The approved values, restated on purpose (OD-15a, OD-15b, G2-1 … G2-3; docs/09 §35.2).
const MAX_MINOR = 999_999_999_999_999_999n; // 10^18 − 1
const MAX_INT64 = 9_223_372_036_854_775_807n;
const INITIAL = 100_000n; // 1,000.00 AQC
const TOP_UP = 50_000n; // 500.00 AQC
const LOW_BELOW = 1_000n; // 10.00 AQC
const HOUR = 3_600_000n;
const DAY = 86_400_000n; // 24 hours in ms
const CLOCK_START = 1_750_000_000_000n;

// ---------------------------------------------------------------------------------------------
// Deterministic generator (test only; Numbers here are random draws, never money).

type Seed = readonly [number, number, number, number];
const DERIVATION =
  "first 16 bytes of SHA-256('aquadive.ledger-property.v2|<master, 8 hex digits>|<serial or concurrent>|<index>'), as four big-endian words of sfc32";
/** 128 bits per sequence, so that two sequences do not share a stream by accident. */
function sequenceSeed(master: number, index: number, part: "serial" | "concurrent"): Seed {
  const d = createHash("sha256")
    .update(`aquadive.ledger-property.v2|${master.toString(16).padStart(8, "0")}|${part}|${index}`)
    .digest();
  return [d.readUInt32BE(0), d.readUInt32BE(4), d.readUInt32BE(8), d.readUInt32BE(12)];
}
const seedHex = (s: Seed) => `0x${s.map((w) => w.toString(16).padStart(8, "0")).join("")}`;

/** sfc32. */
class Rng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;
  constructor(seed: Seed) {
    [this.a, this.b, this.c, this.d] = seed;
    for (let i = 0; i < 12; i += 1) this.next();
  }
  next(): number {
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (((this.c << 21) | (this.c >>> 11)) + t) | 0;
    return t >>> 0;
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
  | { t: "initial"; playerId: string; epoch: bigint }
  | { t: "replenish"; playerId: string; requestId: string; epoch: bigint }
  | { t: "clock"; toMs: bigint }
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
  /**
   * The balance a read or a refusal must report. Its ledgerSeq is the model's when the outcome is
   * checked: in a concurrent batch the seqs of the commits before it are not known earlier.
   */
  balance?: { playerId: string; currency: string; balanceMinor: bigint };
  /** A refused replenishment: the wait it must name. */
  retryAfterMs?: bigint | null;
  /** The boundaries this operation exercises, for the coverage counts. */
  edges?: readonly string[];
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
  nowMs = CLOCK_START;
  txCount = 0;
  lastSeq = 0n;
  readonly balances = new Map<string, bigint>();
  readonly seqs = new Map<string, bigint>();
  readonly contents = new Map<string, string>();
  readonly bets = new Map<string, ModelBet>();
  readonly grants = new Map<string, bigint>();
  readonly house = new Map<string, bigint>();
  readonly escrow = new Map<string, bigint>();
  /** Per player: every replenishment, with the time it was committed. */
  readonly topUps = new Map<string, { requestId: string; atMs: bigint }[]>();

  /** When the player's latest replenishment happened, or null. */
  latestTopUp(playerId: string): bigint | null {
    let latest: bigint | null = null;
    for (const t of this.topUps.get(playerId) ?? []) {
      if (latest === null || t.atMs > latest) latest = t.atMs;
    }
    return latest;
  }
  openBets(playerId: string, currency: string): string[] {
    return [...this.bets]
      .filter(([, b]) => b.playerId === playerId && b.currency === currency && b.terminal === null)
      .map(([betId]) => betId);
  }
  private read(playerId: string, currency: string) {
    return { playerId, currency, balanceMinor: this.bal(playerId, currency) };
  }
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
      case "clock":
        return { status: "none" };
      case "initial":
        return this.predict({ ...op, t: "grant", currency: "AQC", amountMinor: INITIAL });
      case "replenish":
        return this.predictTopUp(op);
      case "balance":
        if (!UUID_RE.test(op.playerId)) return inv("player-id");
        if (!CURRENCY_RE.test(op.currency)) return inv("currency");
        return {
          status: "ok",
          balance: this.read(op.playerId, op.currency),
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
        // The store refuses any other initial AQC amount, as migration 0012 does.
        if (op.currency === "AQC" && op.amountMinor !== INITIAL) {
          return { status: "unavailable", reason: "store-rejected" };
        }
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
          return { status: "insufficient-funds", balance: this.read(op.playerId, op.currency) };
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

  /** 500.00 AQC, below 10.00 AQC, with every bet settled, 24 hours after the latest one. */
  private predictTopUp(op: Extract<Op, { t: "replenish" }>): Expectation {
    if (!UUID_RE.test(op.playerId)) return { status: "invalid", reason: "player-id" };
    if (!UUID_RE.test(op.requestId)) return { status: "invalid", reason: "request-id" };
    if (!validPositive64(op.epoch)) return { status: "invalid", reason: "epoch" };
    const key = `grant:${op.playerId}:replenish:${op.requestId}`;
    if (this.contents.has(key)) return { status: "replayed", key };
    const balance = this.read(op.playerId, "AQC");
    const latest = this.latestTopUp(op.playerId);
    const past = latest === null ? null : this.nowMs - (latest + DAY); // ≥ 0: the period is over
    const refuse = (reason: string, edges: string[], retryAfterMs: bigint | null = null) => ({
      status: "not-eligible",
      reason,
      retryAfterMs,
      balance,
      edges,
    });
    const initial = this.contents.get(`grant:${op.playerId}:initial`);
    if (initial === undefined || !initial.startsWith(`grant|${op.playerId}|AQC|`)) {
      return refuse("no-initial-grant", []);
    }
    if (balance.balanceMinor >= LOW_BELOW) {
      return refuse(
        "balance-not-low",
        balance.balanceMinor === LOW_BELOW ? ["balance 10.00: refused"] : [],
      );
    }
    if (past !== null && past < 0n) {
      return refuse("cooldown", past === -1n ? ["24 h − 1 ms: refused"] : [], -past);
    }
    // Of several reasons, an open bet is named last.
    if (this.openBets(op.playerId, "AQC").length > 0) return refuse("unresolved-bet", []);
    if (op.epoch !== this.epoch) return { status: "stale-epoch" };
    const edges = [
      past === null
        ? "first replenishment: no wait"
        : past === 0n
          ? "24 h exactly: credited"
          : past === 1n
            ? "24 h + 1 ms: credited"
            : "later than 24 h: credited",
    ];
    if (balance.balanceMinor === LOW_BELOW - 1n) edges.push("balance 9.99: credited");
    return {
      status: "ok",
      key,
      touches: acct(op.playerId, "AQC"),
      edges,
      apply: () => {
        this.bump(this.balances, acct(op.playerId, "AQC"), TOP_UP);
        this.bump(this.grants, "AQC", TOP_UP);
        this.topUps.set(op.playerId, [
          ...(this.topUps.get(op.playerId) ?? []),
          { requestId: op.requestId, atMs: this.nowMs },
        ]);
        this.commit(key, "replenish");
      },
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Generation.

interface Ctx {
  readonly players: readonly string[];
  readonly currencies: readonly string[];
}

/** One operation of a sequence, concrete: a list of them can be run again without the generator. */
interface Step {
  readonly op: Op;
  /** Injected only into an operation that reaches the store and is not refused by it. */
  readonly fault?: LedgerFault | null;
  /** The command is sent again: verbatim after a commit, or after this fault hid its outcome. */
  readonly again?: "duplicate" | { readonly after: LedgerFault; readonly committed: boolean };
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

/** The approved initial amount, and amounts that are not it. */
const AQC_GRANT_AMOUNTS = [100_000n, 99_999n, 100_001n, 50_000n, 1n, MAX_MINOR];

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

/** The next step, or several that belong together (they run in this order, nothing in between). */
function genSteps(
  r: Rng,
  m: Model,
  ctx: Ctx,
  concurrent: boolean,
  committed: readonly Op[],
): Step[] {
  const roll = r.int(100);
  if (roll < 6 && committed.length > 0) return [{ op: r.pick(committed), again: "duplicate" }];
  if (roll < 24) return genTopUp(r, m, ctx, concurrent).map((op) => ({ op }));
  return [{ op: genOp(r, m, ctx, concurrent) }];
}

/** Replenishment requests, and what leads to them: bets settled, the balance lost, time passed. */
function genTopUp(r: Rng, m: Model, ctx: Ctx, concurrent: boolean): Op[] {
  const epoch = r.chance(0.96) || m.epoch === 1n ? m.epoch : r.big(1n, m.epoch - 1n);
  const request = (playerId: string, requestId = r.uuid()): Op => ({
    t: "replenish",
    playerId,
    requestId,
    epoch,
  });
  if (r.chance(0.3)) {
    // As things are: any player, sometimes with a request id already used (by anyone).
    const used = [...m.topUps.values()].flat();
    const playerId = r.pick(ctx.players);
    return [
      used.length > 0 && r.chance(0.3)
        ? request(playerId, r.pick(used).requestId)
        : request(playerId),
    ];
  }
  const playerId = r.pick(ctx.players.slice(0, 2));
  const own = { playerId, currency: "AQC", epoch };
  const ops: Op[] = [];
  if (r.chance(0.8)) {
    for (const betId of m.openBets(playerId, "AQC")) ops.push({ t: "loss", ...own, betId });
  }
  const left = r.pick([0n, 1n, 998n, 999n, 999n, 1_000n, 1_000n, 1_001n, r.big(0n, 2_000n)]);
  const stakeMinor = m.bal(playerId, "AQC") - left;
  if (stakeMinor > 0n) {
    const betId = r.uuid();
    ops.push({ t: "stake", ...own, betId, stakeMinor, roundNumber: r.big(1n, 50n) });
    if (r.chance(0.92)) ops.push({ t: "loss", ...own, betId });
  }
  const last = request(playerId);
  const latest = m.latestTopUp(playerId);
  if (!concurrent && latest !== null && r.chance(0.85)) {
    const end = latest + DAY;
    const toMs = end + r.pick([-1n, -1n, 0n, 0n, 1n, r.big(2n, DAY), -r.big(2n, DAY)]);
    if (toMs >= m.nowMs) ops.push({ t: "clock", toMs });
    // The same request, refused 1 ms too early, is credited at the boundary.
    if (toMs === end - 1n && toMs >= m.nowMs) ops.push(last, { t: "clock", toMs: end });
  }
  return [...ops, last];
}

function genOp(r: Rng, m: Model, ctx: Ctx, concurrent: boolean): Op {
  const player = () => r.pick(ctx.players);
  const currency = () => r.pick(ctx.currencies);
  // The first two players have AQC, the third XTS, the fourth XQA; a player mostly stakes in its own.
  const home = (p: string) => ctx.currencies[Math.max(0, ctx.players.indexOf(p) - 1)]!;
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
  if (roll < 3) return { t: "initial", playerId: player(), epoch: epoch() };
  if (roll < 8) {
    const c = currency();
    return {
      t: "grant",
      playerId: player(),
      currency: c,
      amountMinor: c === "AQC" ? r.pick(AQC_GRANT_AMOUNTS) : grantAmount(r),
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
    switch (r.int(17)) {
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
      case 12:
        return { t: "initial", playerId: "p1", epoch: m.epoch };
      case 13:
        return {
          t: "replenish",
          playerId: player(),
          requestId: r.pick(["", "initial", r.uuid().toUpperCase().replace(/^./, "A")]),
          epoch: m.epoch,
        };
      case 14:
        return { t: "replenish", playerId: "p1", requestId: r.uuid(), epoch: m.epoch };
      case 15:
        return { t: "replenish", playerId: player(), requestId: r.uuid(), epoch: 0n };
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
  // Time passes; rarely the clock steps back, which can only lengthen a wait.
  if (!concurrent && roll < 99) {
    return {
      t: "clock",
      toMs: r.chance(0.93) ? m.nowMs + r.big(1n, 36n * HOUR) : m.nowMs - r.big(1n, 6n * HOUR),
    };
  }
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
  retryAfterMs?: bigint | null;
};
type Wallet = WalletPort & EconomyPort;

function execute(wallet: Wallet, op: Op): Promise<Outcome> {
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
    case "initial":
      return wallet.grantInitial({ ...op, authorityEpoch: op.epoch });
    case "replenish":
      return wallet.replenish({ ...op, authorityEpoch: op.epoch });
    case "clock":
    case "bump-epoch":
      return Promise.resolve({ status: "none" });
  }
}

const show = (x: unknown) =>
  JSON.stringify(x, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v));

type Counts = Map<string, number>;
interface Stats {
  ops: number;
  /** Operations by kind and outcome, "<operation> <status>[: <reason>]"; a faulted one as such. */
  readonly outcomes: Counts;
  /** The boundaries and situations reached. */
  readonly edges: Counts;
}
const newStats = (): Stats => ({ ops: 0, outcomes: new Map(), edges: new Map() });
const tally = (map: Counts, key: string, n = 1) => map.set(key, (map.get(key) ?? 0) + n);
const nameOf = (op: Op) => (op.t === "win" ? op.kind : op.t);
const byStatus = (stats: Stats, status: string) =>
  [...stats.outcomes].reduce((n, [k, v]) => (k.split(/[ :]/)[1] === status ? n + v : n), 0);

const tally2 = (map: Map<string, bigint>, key: string, n: bigint) =>
  map.set(key, (map.get(key) ?? 0n) + n);

class Harness {
  readonly store = new MemoryLedgerStore();
  readonly model = new Model();
  readonly wallet: Wallet;
  readonly transcript = createHash("sha256");
  /** Commands that committed, for sending again. */
  readonly committedOps: Op[] = [];
  /** House, escrow and issuance, summed from the committed entries. */
  private readonly totals = new Map<string, bigint>();

  constructor(
    readonly ctx: Ctx,
    readonly stats: Stats,
    wrap: (w: Wallet) => Wallet = (w) => w,
  ) {
    this.wallet = wrap(new AquaCoinWallet(this.store));
    this.store.nowMs = CLOCK_START;
  }

  /** Runs one step and checks it; returns its expectation and the fault that hit it, if any. */
  async run(step: Step): Promise<{ exp: Expectation; fault: LedgerFault | null }> {
    const { op, again } = step;
    this.stats.ops += 1;
    const exp = this.model.predict(op);
    if (op.t === "bump-epoch" || op.t === "clock") {
      if (op.t === "clock") {
        tally(this.stats.edges, op.toMs < this.model.nowMs ? "clock back" : "clock forward");
        this.store.nowMs = this.model.nowMs = op.toMs;
      } else this.store.currentEpoch = this.model.epoch += 1n;
      tally(this.stats.outcomes, `${op.t} done`);
      this.transcript.update(`${show(op)};`);
      return { exp, fault: null };
    }
    const reaches = !["invalid", "unavailable"].includes(exp.status) && op.t !== "balance";
    const fault = reaches ? (step.fault ?? null) : null;
    if (fault !== null) this.store.faults.push(fault);
    const out = await execute(this.wallet, op);
    if (exp.status === "ok" && (fault === null || fault === "indeterminate-committed"))
      this.apply(op, exp);
    this.verify(op, exp, out, fault);
    if (fault === null && again !== undefined) {
      if (again === "duplicate") {
        if (out.status !== "replayed") throw new Error("a duplicate of a commit did not replay");
        tally(this.stats.edges, "duplicate command: replayed");
      } else {
        if (again.committed && out.status !== "replayed") throw new Error("a commit was not found");
        tally(this.stats.edges, `retry after ${again.after}: ${out.status}`);
      }
    }
    this.compareState();
    return { exp, fault };
  }

  /** Applies an expected commit to the model and remembers the balance it leaves. */
  apply(op: Op, exp: Expectation): void {
    if (exp.apply === undefined) return; // a read
    exp.apply();
    this.committedOps.push(op);
    if (exp.touches !== undefined) exp.balanceAfter = this.model.balances.get(exp.touches) ?? 0n;
  }

  /** Checks one outcome against its expectation; records the commit's seq in the model. */
  verify(op: Op, exp: Expectation, out: Outcome, fault: LedgerFault | null): void {
    const fail = (msg: string) => {
      throw new Error(`${msg}; expected ${show(exp)}, got ${show(out)}`);
    };
    this.transcript.update(
      `${show(op)}|${fault ?? ""}|${out.status}|${out.reason ?? ""}|${out.transaction?.seq ?? ""}|${out.balance?.balanceMinor ?? ""}|${out.retryAfterMs ?? ""};`,
    );
    const reason = out.reason === undefined ? "" : `: ${out.reason}`;
    tally(
      this.stats.outcomes,
      fault === null ? `${nameOf(op)} ${out.status}${reason}` : `${nameOf(op)} fault: ${fault}`,
    );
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
      if (op.t !== "stake" && exp.key!.startsWith("stake:"))
        tally(this.stats.edges, "settlement names another account");
    }
    if (out.status === "unavailable" && out.applied !== "no") fail("a refused write is unknown");
    for (const edge of exp.edges ?? []) tally(this.stats.edges, edge);
    if (exp.retryAfterMs !== undefined && out.retryAfterMs !== exp.retryAfterMs) fail("wait");
    if (exp.settledBy !== undefined && out.settledBy !== exp.settledBy) fail("settledBy mismatch");
    if (exp.balance !== undefined) {
      const { playerId, currency, balanceMinor } = exp.balance;
      const got = out.balance!;
      if (
        got.currency !== currency ||
        got.balanceMinor !== balanceMinor ||
        got.ledgerSeq !== this.model.seq(playerId, currency)
      )
        fail("balance mismatch");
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
        tally(this.stats.edges, "leg of ±MAX_MINOR");
      if (e.account.owner !== "player")
        tally2(this.totals, `${e.account.owner}:${e.currency}`, e.amountMinor);
      sums.set(e.currency, (sums.get(e.currency) ?? 0n) + e.amountMinor);
    }
    for (const [c, s] of sums) if (s !== 0n) throw new Error(`${c} sums to ${s}`);
    if ((tx.kind === "cashout" || tx.kind === "jackpot") && tx.entries.length === 2) {
      tally(this.stats.edges, "win without a house leg");
    }
  }

  /** Ledger state equals the model: count, every balance and ledgerSeq, no leftover fault. */
  compareState(): void {
    if (this.store.transactionCount !== this.model.txCount) {
      throw new Error(`store has ${this.store.transactionCount} tx, model ${this.model.txCount}`);
    }
    if (this.store.faults.length !== 0) throw new Error("an injected fault was not consumed");
    for (const c of this.ctx.currencies) {
      let sum = 0n;
      for (const [owner, expected] of [
        ["escrow", this.model.escrow.get(c) ?? 0n],
        ["house", this.model.house.get(c) ?? 0n],
        ["issuance", -(this.model.grants.get(c) ?? 0n)],
      ] as const) {
        const got = this.totals.get(`${owner}:${c}`) ?? 0n;
        if (got !== expected) throw new Error(`${owner}:${c} is ${got}, model ${expected}`);
        sum += got;
      }
      for (const p of this.ctx.players) {
        const a = this.store.committedAccount(acct(p, c));
        const balance = a?.balanceMinor ?? 0n;
        const seq = a?.ledgerSeq ?? 0n;
        if (balance < 0n) throw new Error(`${acct(p, c)} is negative`);
        if (balance !== this.model.bal(p, c) || seq !== this.model.seq(p, c)) {
          throw new Error(
            `${acct(p, c)}: store ${balance}/${seq}, model ${this.model.bal(p, c)}/${this.model.seq(p, c)}`,
          );
        }
        sum += balance;
      }
      if (sum !== 0n) throw new Error(`${c} is not conserved: ${sum}`);
    }
  }

  /** Full reconciliation, and system accounts equal the model's totals. */
  reconcileAll(verifyDigests: boolean): void {
    const report = reconcile(this.store.timedSnapshot(), { verifyDigests, economySinceUs: 0n });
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
    this.checkGrants();
  }

  /** The AQC grants on record, read directly: exact amounts, one initial each, 24 hours apart. */
  private checkGrants(): void {
    const initial = new Set<string>();
    const latest = new Map<string, bigint>();
    for (const tx of this.store.snapshot().transactions) {
      if (tx.kind !== "grant" || tx.currency !== "AQC") continue;
      const id = tx.playerId;
      if (tx.key === `grant:${id}:initial`) {
        if (tx.amountMinor !== 100_000n) throw new Error(`${tx.key} is ${tx.amountMinor}`);
        if (initial.has(id)) throw new Error(`${id} has two initial grants`);
        initial.add(id);
      } else {
        const at = this.store.createdAt(tx.seq);
        const before = latest.get(id);
        if (tx.amountMinor !== 50_000n) throw new Error(`${tx.key} is ${tx.amountMinor}`);
        if (!initial.has(id)) throw new Error(`${tx.key} without an initial grant`);
        if (before !== undefined && at - before < 86_400_000n)
          throw new Error(`${tx.key} is early`);
        latest.set(id, at);
      }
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
  return {
    players: [r.uuid(), r.uuid(), r.uuid(), r.uuid()],
    currencies: ["AQC", "XTS", "XQA"],
  };
}

/** The first command of each player: mostly its grant, in its own currency. */
function firstOps(r: Rng, ctx: Ctx): Op[] {
  const [a, b, c, d] = ctx.players as [string, string, string, string];
  const epoch = 1n;
  const k = r.int(10);
  return [
    { t: "initial", playerId: a, epoch },
    k === 0
      ? { t: "replenish", playerId: b, requestId: r.uuid(), epoch }
      : k === 1
        ? {
            t: "grant",
            playerId: b,
            currency: "AQC",
            amountMinor: r.pick(AQC_GRANT_AMOUNTS.slice(1)),
            epoch,
          }
        : { t: "initial", playerId: b, epoch },
    { t: "grant", playerId: c, currency: "XTS", amountMinor: grantAmount(r), epoch },
    { t: "grant", playerId: d, currency: "XQA", amountMinor: grantAmount(r), epoch },
  ];
}

interface FailureDetails {
  readonly index: number;
  readonly seed: string;
  readonly step: number;
  readonly error: string;
  readonly players: readonly string[];
  /** The fewest of the sequence's steps found that still fail the same way (null: not reduced). */
  readonly minimal: readonly Step[] | null;
}
class SequenceFailure extends Error {
  constructor(
    message: string,
    readonly details: FailureDetails,
  ) {
    super(message);
  }
}
/** The kind of a violation, without its values. */
const failureKind = (message: string) => message.split(";")[0]!.replace(/[-\d]+/g, "#");

/** How a list of concrete steps fails on a new ledger, or null. */
async function replay(
  ctx: Ctx,
  steps: readonly Step[],
  wrap?: (w: Wallet) => Wallet,
): Promise<string | null> {
  const h = new Harness(ctx, newStats(), wrap);
  try {
    for (const s of steps) await h.run(s);
    h.reconcileAll(true);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/** Removes steps, large blocks first, as long as the rest still fails the same way. */
async function reduce(
  ctx: Ctx,
  steps: readonly Step[],
  message: string,
  wrap?: (w: Wallet) => Wallet,
): Promise<readonly Step[]> {
  const kind = failureKind(message);
  // Without its own fault a retry is only a command; the model decides what it must answer.
  let kept = steps.map(({ op, fault }): Step => ({ op, fault: fault ?? null }));
  const failsAlike = async (candidate: readonly Step[]) =>
    failureKind((await replay(ctx, candidate, wrap)) ?? "") === kind;
  if (!(await failsAlike(kept))) return steps;
  for (let size = Math.ceil(kept.length / 2); size >= 1; size = size === 1 ? 0 : size >> 1) {
    for (let at = 0; at < kept.length;) {
      const candidate = [...kept.slice(0, at), ...kept.slice(at + size)];
      if (await failsAlike(candidate)) kept = candidate;
      else at += size;
    }
  }
  return kept;
}

/** One serial sequence; throws with the seed, step and operation on any violation. */
async function runSequence(
  index: number,
  stats: Stats,
  wrap?: (w: Wallet) => Wallet,
  reduceFailure = true,
): Promise<string> {
  const seed = sequenceSeed(MASTER_SEED, index, "serial");
  const r = new Rng(seed);
  const h = new Harness(contextFor(r), stats, wrap);
  const queue: Step[] = firstOps(r, h.ctx).map((op) => ({ op }));
  const steps: Step[] = [];
  try {
    while (steps.length < STEPS) {
      if (queue.length === 0) queue.push(...genSteps(r, h.model, h.ctx, false, h.committedOps));
      const next = queue.shift()!;
      const step = { ...next, fault: r.chance(0.01) ? r.pick(FAULTS) : null };
      steps.push(step);
      const { exp, fault } = await h.run(step);
      if (fault === null || r.chance(0.15)) continue;
      // The caller does not know the outcome: the same command again, or by the next lease holder.
      const op = step.op as Extract<Op, { epoch: bigint }>;
      const again = {
        after: fault,
        committed: fault === "indeterminate-committed" && exp.status === "ok",
      };
      if (r.chance(0.2)) {
        const epoch = h.model.epoch + 1n;
        queue.unshift({ op: { t: "bump-epoch" } }, { op: { ...op, epoch }, again });
      } else queue.unshift({ op, again });
    }
    steps.push(END);
    h.reconcileAll(true);
  } catch (error) {
    const { message } = error as Error;
    const last = steps.at(-1)!;
    const step = steps.length - 1;
    const ran = steps.filter((s) => s !== END);
    const minimal = reduceFailure ? await reduce(h.ctx, ran, message, wrap) : null;
    throw new SequenceFailure(
      `ledger property failed: master seed ${hex(MASTER_SEED)}, sequence ${index} (seed ${seedHex(seed)}), ` +
        `step ${step}${last === END ? " (end of sequence)" : `, op ${show(last.op)}`}: ${message}. ` +
        `Reproduce: LEDGER_PROPERTY_SEED=${hex(MASTER_SEED)} LEDGER_PROPERTY_SEQUENCE=${index}` +
        (minimal === null ? "" : `. Reduced to ${minimal.length} steps: ${show(minimal)}`),
      { index, seed: seedHex(seed), step, error: message, players: h.ctx.players, minimal },
    );
  }
  h.transcript.update(show([...h.model.balances]));
  return h.transcript.digest("hex");
}
/** Marks the checks after the last operation. */
const END: Step = { op: { t: "bump-epoch" } };

/** One concurrent sequence: batches started at once must equal the serial model in call order. */
async function runConcurrentSequence(index: number, stats: Stats): Promise<void> {
  const seed = sequenceSeed(MASTER_SEED, index, "concurrent");
  const r = new Rng(seed);
  const h = new Harness(contextFor(r), stats);
  let where = "setup";
  try {
    for (const op of firstOps(r, h.ctx)) await h.run({ op });
    for (let batch = 0; batch < BATCHES; batch += 1) {
      where = `batch ${batch}`;
      const planned: { op: Op; exp: Expectation }[] = [];
      while (planned.length < BATCH_SIZE) {
        for (const { op } of genSteps(r, h.model, h.ctx, true, h.committedOps)) {
          if (planned.length === BATCH_SIZE) break;
          const exp = h.model.predict(op);
          if (exp.status === "ok") h.apply(op, exp); // serial semantics in call order
          planned.push({ op, exp });
          stats.ops += 1;
        }
      }
      const outcomes = await Promise.all(planned.map(({ op }) => execute(h.wallet, op)));
      for (const [i, { op, exp }] of planned.entries()) {
        where = `batch ${batch}, op ${i} ${show(op)}`;
        h.verify(op, exp, outcomes[i]!, null);
      }
      where = `batch ${batch} state`;
      h.compareState();
      h.reconcileAll(false);
      await h.run({ op: { t: "clock", toMs: h.model.nowMs + r.big(12n * HOUR, 30n * HOUR) } });
    }
    h.reconcileAll(true);
  } catch (error) {
    throw new Error(
      `ledger concurrent property failed: master seed ${hex(MASTER_SEED)}, concurrent sequence ${index} ` +
        `(seed ${seedHex(seed)}), ${where}: ${(error as Error).message}. Reproduce: LEDGER_PROPERTY_SEED=${hex(MASTER_SEED)}`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Coverage and the record of a range.

/** What must have happened, at least so often per 1,000 sequences: each of these is a requirement. */
const REQUIRED: Readonly<Record<string, number>> = {
  "initial ok": 700,
  "initial replayed": 400,
  "initial conflict": 300,
  "grant ok": 800,
  "grant replayed": 200,
  "grant conflict": 900,
  "grant unavailable: store-rejected": 50,
  "replenish ok": 1_500,
  "replenish replayed": 200,
  "replenish stale-epoch": 3,
  "replenish not-eligible: no-initial-grant": 1_000,
  "replenish not-eligible: balance-not-low": 1_500,
  "replenish not-eligible: cooldown": 400,
  "replenish not-eligible: unresolved-bet": 300,
  "stake ok": 8_000,
  "stake replayed": 1_500,
  "stake conflict": 600,
  "stake insufficient-funds": 2_000,
  "stake stale-epoch": 150,
  "cashout ok": 1_200,
  "cashout replayed": 300,
  "cashout conflict": 350,
  "cashout already-settled": 500,
  "cashout unknown-bet": 200,
  "cashout stale-epoch": 40,
  "cashout not-representable": 40,
  "cashout invalid: payout-below-stake": 200,
  "jackpot ok": 400,
  "jackpot replayed": 100,
  "jackpot conflict": 120,
  "jackpot already-settled": 500,
  "jackpot unknown-bet": 200,
  "jackpot stale-epoch": 10,
  "jackpot not-representable": 10,
  "loss ok": 4_500,
  "loss replayed": 900,
  "loss conflict": 100,
  "loss already-settled": 120,
  "loss unknown-bet": 250,
  "loss stale-epoch": 50,
  "void ok": 400,
  "void replayed": 90,
  "void conflict": 60,
  "void already-settled": 500,
  "void unknown-bet": 200,
  "void stale-epoch": 10,
  "void not-representable": 1,
  "balance ok": 1_200,
  "bump-epoch done": 400,
  "24 h − 1 ms: refused": 200,
  "24 h exactly: credited": 450,
  "24 h + 1 ms: credited": 130,
  "later than 24 h: credited": 350,
  "first replenishment: no wait": 650,
  "balance 9.99: credited": 450,
  "balance 10.00: refused": 700,
  "clock forward": 2_000,
  "clock back": 30,
  "duplicate command: replayed": 1_500,
  "settlement names another account": 300,
  "win without a house leg": 300,
  "leg of ±MAX_MINOR": 50,
  "retry after unavailable-before: ok": 25,
  "retry after unavailable-before-commit: ok": 25,
  "retry after indeterminate-lost: ok": 25,
  "retry after indeterminate-committed: replayed": 35,
  "initial fault: indeterminate-lost": 2,
  "initial fault: indeterminate-committed": 2,
  "grant fault: indeterminate-lost": 2,
  "grant fault: indeterminate-committed": 2,
  "replenish fault: indeterminate-lost": 12,
  "replenish fault: indeterminate-committed": 12,
  "stake fault: indeterminate-lost": 25,
  "stake fault: indeterminate-committed": 25,
  "cashout fault: indeterminate-lost": 5,
  "cashout fault: indeterminate-committed": 5,
  "jackpot fault: indeterminate-lost": 2,
  "jackpot fault: indeterminate-committed": 2,
  "loss fault: indeterminate-lost": 12,
  "loss fault: indeterminate-committed": 12,
  "void fault: indeterminate-lost": 2,
  "void fault: indeterminate-committed": 2,
};

const merge = (into: Counts, from: Iterable<readonly [string, number]>) => {
  for (const [key, n] of from) tally(into, key, n);
};
const sorted = (counts: Counts) =>
  Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : 1)));

function missingCoverage(stats: Stats, sequences: number): string[] {
  return Object.entries(REQUIRED).flatMap(([key, per1000]) => {
    const got = stats.outcomes.get(key) ?? stats.edges.get(key) ?? 0;
    const needed = Math.ceil((per1000 * sequences) / 1_000);
    return got >= needed ? [] : [`${key}: ${got}, required ${needed}`];
  });
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
/** What was tested, and by what: two records with the same value ran the same code. */
function codeHash(): string {
  const files = [
    here("./property.test.ts"),
    here("../helpers/memory-ledger-store.ts"),
    here("../../src/settlement/internal-ledger-wallet.ts"),
    ...readdirSync(here("../../src/ledger"))
      .sort()
      .map((f) => here(`../../src/ledger/${f}`)),
  ];
  return sha256(files.map((f) => sha256(readFileSync(f))).join("\n"));
}

/** `<index> <seed> <operations> <transcript SHA-256, or FAILED>`, one line per sequence, in order. */
const recordLine = (index: number, ops: number, result: string) =>
  `${index} ${seedHex(sequenceSeed(MASTER_SEED, index, "serial"))} ${ops} ${result}\n`;

interface RangeReport {
  readonly masterSeed: string;
  readonly derivation: string;
  readonly start: number;
  readonly count: number;
  readonly passed: number;
  readonly failed: number;
  readonly operations: number;
  /** SHA-256 of the range's .seq file. */
  readonly recordSha256: string;
  readonly codeSha256: string;
  readonly outcomes: Record<string, number>;
  readonly edges: Record<string, number>;
  readonly failures: readonly unknown[];
  readonly run: Record<string, string | number>;
}

const pad = (n: number) => String(n).padStart(6, "0");

// ---------------------------------------------------------------------------------------------

describe.runIf(ROUTINE)("ledger property test (seeded, 100,000 operations)", () => {
  it(`holds every invariant over ${SEQUENCES} × ${STEPS} operations (master seed ${hex(MASTER_SEED)})`, async () => {
    const stats = newStats();
    const started = performance.now();
    const indices = ONLY_SEQUENCE === null ? [...Array(SEQUENCES).keys()] : [ONLY_SEQUENCE];
    for (const i of indices) await runSequence(i, stats);
    const ms = Math.round(performance.now() - started);
    console.info(
      `[ledger property] master seed ${hex(MASTER_SEED)}: ${stats.ops} operations in ${indices.length} sequences, ${ms} ms\n` +
        `  outcomes ${show(sorted(stats.outcomes))}\n  edges ${show(sorted(stats.edges))}`,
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
      "not-eligible",
      "stale-epoch",
      "invalid",
      "unavailable",
    ]) {
      expect(byStatus(stats, status), status).toBeGreaterThanOrEqual(100);
    }
    expect(byStatus(stats, "fault")).toBeGreaterThanOrEqual(300);
    expect(missingCoverage(stats, SEQUENCES)).toEqual([]);
  }, 600_000);

  it(`concurrent batches equal the serial model: ${CONCURRENT_SEQUENCES} × ${BATCHES} × ${BATCH_SIZE} operations`, async () => {
    const stats = newStats();
    const started = performance.now();
    for (let i = 0; i < CONCURRENT_SEQUENCES; i += 1) await runConcurrentSequence(i, stats);
    const ms = Math.round(performance.now() - started);
    console.info(
      `[ledger concurrent] master seed ${hex(MASTER_SEED)}: ${stats.ops} operations, ${ms} ms; ` +
        `outcomes ${show(sorted(stats.outcomes))}`,
    );
    // Four first commands, and one clock step after each batch.
    expect(stats.ops).toBe(CONCURRENT_SEQUENCES * (4 + BATCHES * (BATCH_SIZE + 1)));
    expect(byStatus(stats, "insufficient-funds")).toBeGreaterThanOrEqual(100);
    expect(byStatus(stats, "replayed")).toBeGreaterThanOrEqual(100);
    expect(byStatus(stats, "already-settled")).toBeGreaterThanOrEqual(100);
    expect(stats.outcomes.get("replenish ok") ?? 0).toBeGreaterThanOrEqual(50);
  }, 600_000);

  it("is reproducible: the same seed gives the same transcript", async () => {
    const a = await runSequence(17, newStats());
    const b = await runSequence(17, newStats());
    expect(a).toBe(b);
    expect(await runSequence(18, newStats())).not.toBe(a);
  });

  it("detects a defective wallet, reports the failing seed and reduces the sequence", async () => {
    // A wallet that misreports conflicts as replays (an idempotency defect).
    const defective = (w: Wallet): Wallet => {
      const fix = <T extends { status: string }>(r: T): T =>
        r.status === "conflict" ? ({ ...r, status: "replayed" } as T) : r;
      return {
        grant: async (c) => fix(await w.grant(c)),
        reserveStake: async (c) => fix(await w.reserveStake(c)),
        settleWin: async (c) => fix(await w.settleWin(c)),
        settleLoss: async (c) => fix(await w.settleLoss(c)),
        voidBet: async (c) => fix(await w.voidBet(c)),
        balance: (p, c) => w.balance(p, c),
        grantInitial: async (c) => fix(await w.grantInitial(c)),
        replenish: async (c) => fix(await w.replenish(c)),
      };
    };
    let failure: SequenceFailure | null = null;
    for (let i = 0; i < 50 && failure === null; i += 1) {
      await runSequence(i, newStats(), defective).catch((e: SequenceFailure) => (failure = e));
    }
    const { message, details } = failure! as SequenceFailure;
    expect(message).toMatch(
      /^ledger property failed: master seed 0x[0-9a-f]+, sequence \d+ \(seed 0x[0-9a-f]{32}\), step \d+, op /,
    );
    expect(message).toContain("status mismatch");
    expect(message).toMatch(
      /Reproduce: LEDGER_PROPERTY_SEED=0x[0-9a-f]+ LEDGER_PROPERTY_SEQUENCE=\d+/,
    );
    // A conflict needs the original command (at most a grant and a stake) and the conflicting one.
    expect(details.minimal!.length).toBeLessThanOrEqual(3);
    const ctx = { players: details.players, currencies: ["AQC", "XTS", "XQA"] };
    expect(await replay(ctx, details.minimal!, defective)).toContain("status mismatch");
    expect(await replay(ctx, details.minimal!)).toBeNull();
  });
});

describe.runIf(RANGE !== null)("ledger property qualification: one range", () => {
  it(`runs sequences ${RANGE?.start} … ${(RANGE?.start ?? 0) + (RANGE?.count ?? 0) - 1}`, async () => {
    const { start, count } = RANGE!;
    const name = `range-${pad(start)}-${pad(start + count - 1)}`;
    // An earlier record is never replaced: the exclusive write fails before anything runs.
    if (OUT !== null) writeFileSync(join(OUT, `${name}.seq`), "", { flag: "wx" });
    const codeSha256 = codeHash();
    const stats = newStats();
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const failures: unknown[] = [];
    let record = "";
    for (let i = start; i < start + count; i += 1) {
      const before = stats.ops;
      try {
        const digest = await runSequence(i, stats, undefined, failures.length < 20);
        record += recordLine(i, stats.ops - before, digest);
      } catch (error) {
        if (!(error instanceof SequenceFailure)) throw error;
        failures.push({ message: error.message, ...error.details });
        record += recordLine(i, stats.ops - before, "FAILED");
      }
    }
    const cpu = process.cpuUsage();
    const report: RangeReport = {
      masterSeed: hex(MASTER_SEED),
      derivation: DERIVATION,
      start,
      count,
      passed: count - failures.length,
      failed: failures.length,
      operations: stats.ops,
      recordSha256: sha256(record),
      codeSha256,
      outcomes: sorted(stats.outcomes),
      edges: sorted(stats.edges),
      failures,
      run: {
        node: process.version,
        pid: process.pid,
        startedAt,
        finishedAt: new Date().toISOString(),
        ms: Math.round(performance.now() - started),
        cpuMs: Math.round((cpu.user + cpu.system) / 1_000),
        maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1_024),
      },
    };
    if (OUT !== null) {
      writeFileSync(join(OUT, `${name}.seq`), record);
      const json = JSON.stringify(
        report,
        (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v),
        1,
      );
      writeFileSync(join(OUT, `${name}.json`), `${json}\n`, { flag: "wx" });
    }
    console.info(
      `[ledger property] ${name}: ${report.passed} passed, ${report.failed} failed, ${stats.ops} operations, ` +
        `${report.run.ms} ms, record ${report.recordSha256}`,
    );
    expect(codeHash(), "the code changed during the run").toBe(codeSha256);
    expect(failures).toEqual([]);
    expect(stats.ops).toBe(count * STEPS);
  }, 3_600_000);
});

describe.runIf(VERIFY !== null)("ledger property qualification: the whole span", () => {
  it(`has every sequence of ${SPAN.start}:${SPAN.count} exactly once, passed, with the required coverage`, () => {
    const dir = VERIFY!;
    const names = readdirSync(dir)
      .filter((f) => /^range-\d+-\d+\.json$/.test(f))
      .sort();
    const stats = newStats();
    const times = new Uint32Array(SPAN.count);
    const seeds = new Set<string>();
    const reports: RangeReport[] = [];
    const whole = createHash("sha256");
    for (const name of names) {
      const report = JSON.parse(readFileSync(join(dir, name), "utf8")) as RangeReport;
      const record = readFileSync(join(dir, name.replace(/json$/, "seq")), "utf8");
      reports.push(report);
      expect(sha256(record), name).toBe(report.recordSha256);
      expect([report.masterSeed, report.derivation], name).toEqual([hex(MASTER_SEED), DERIVATION]);
      expect([report.failed, report.failures], name).toEqual([0, []]);
      const lines = record.split("\n").slice(0, -1);
      expect([lines.length, report.passed], name).toEqual([report.count, report.count]);
      for (const [i, line] of lines.entries()) {
        const index = report.start + i;
        const digest = line.slice(-64);
        if (!/^[0-9a-f]{64}$/.test(digest) || `${line}\n` !== recordLine(index, STEPS, digest)) {
          throw new Error(`${name}: line ${i} is not a passed run of sequence ${index}: ${line}`);
        }
        const at = index - SPAN.start;
        if (at < 0 || at >= SPAN.count) throw new Error(`sequence ${index} is outside the span`);
        times[at]! += 1;
        seeds.add(line.split(" ")[1]!);
      }
      stats.ops += report.operations;
      merge(stats.outcomes, Object.entries(report.outcomes));
      merge(stats.edges, Object.entries(report.edges));
      whole.update(record);
    }
    expect(times.filter((n) => n !== 1)).toHaveLength(0);
    expect(seeds.size).toBe(SPAN.count);
    expect(stats.ops).toBe(SPAN.count * STEPS);
    expect([...stats.outcomes.values()].reduce((a, b) => a + b, 0)).toBe(stats.ops);
    // Every range ran the same code: the code that is here now.
    expect([...new Set(reports.map((r) => r.codeSha256))]).toEqual([codeHash()]);
    expect(missingCoverage(stats, SPAN.count)).toEqual([]);
    const summary = {
      span: SPAN,
      ranges: names.length,
      sequencesExactlyOnce: SPAN.count,
      distinctSeeds: seeds.size,
      operations: stats.ops,
      codeSha256: codeHash(),
      /** SHA-256 over the .seq files in index order. */
      recordsSha256: whole.digest("hex"),
      outcomes: sorted(stats.outcomes),
      edges: sorted(stats.edges),
      required: REQUIRED,
    };
    console.info(`[ledger property] ${JSON.stringify(summary, null, 1)}`);
  }, 600_000);
});
