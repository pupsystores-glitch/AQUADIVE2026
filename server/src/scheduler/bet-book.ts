// No-money synthetic bet book of the offline Global Round Scheduler (P8-4c-1 Stage A; owner
// decisions OD-8 = L-0, C4/F1 = ALLOW, OD-9 deferred). PLAY MONEY ONLY; OFFLINE DEVELOPMENT ONLY.
// Pure: no clock, timer, promise, I/O, wallet, balance, ledger or persistence. Stakes are integer
// play-money units for simulation only; nothing is debited, credited, paid or settled.
//
// RECEIPT RULE (docs/09 §11.2–§11.3; L-0: server monotonic receipt time only — no client clock,
// timestamp compensation or latency grace). A command's receipt instant is read from the
// scheduler's monotonic clock BEFORE any other work. With T_g the scheduled instant of global
// tick g (clock.ts), a receipt in (T_{g−1}, T_g] belongs to BOUNDARY g (`receiptBoundaryTick`),
// and the command is decided against the PUBLIC snapshot at tick g − 1 — the state the engine
// shows when it drains a command before tick g's step (docs/06 §7.1 D4). Consequences:
//
// - bet.place:   accepted iff the round named is the active round and it is still `betting` at
//                g − 1, i.e. g ∈ [open + 1, open + 300]: receipt in (T_open, T_{open+300}].
// - bet.cashout: accepted iff the round is `diving` at g − 1. With the dive boundary
//                k = g − (open + 300), the snapshot at g − 1 is dive tick k − 1, so the cashout
//                applies at boundary k with multiplier m_{k−1} (the snapshot's current sample).
//                With D the exit dive tick (crash or floor tick), it succeeds iff k ≤ D
//                (k − 1 < D): k = D still succeeds at m_{D−1}; k = D + 1 sees the public crash
//                (or impact) and is refused.
// - C4/F1 = ALLOW: k = 1 succeeds at m₀ = 1.00, also in an instant-crash round (D = 1), exactly
//                as the preserved Classic Engine.
// - Two valid cashouts with the same boundary get the same multiplier (the same snapshot).
// - A manual cashout of a floor round (any k ≤ D) is a cashout: the bet is never bonus-eligible.
//                Only bets still open at the impact are (`floor`); OD-9 bonus rules are not here.
//
// SECRECY. A decision reads only the snapshot at g − 1, which is public at g − 1 (every fact in it
// has been disclosed). So no decision, code or multiplier depends on anything after g − 1: a
// cashout refused because of the crash is refused only once `round.crashed` (or `round.impact`)
// is public, and an accepted cashout at k = D says nothing about tick D.
//
// Settlement bookkeeping (no money): the book follows the public event log — `round.crashed`
// marks open bets `lost`, `round.impact` marks them `floor` (bonus-eligible), an immediate halt
// marks the interrupted round's open bets `interrupted` (NOT a void or refund policy; D10 / OD-11
// stay open). A settlement at tick t never blocks a cashout whose boundary is ≥ t (its snapshot
// predates t; the driver's exact-instant tie, scheduler.ts). A gap in the event sequence (events
// dropped by the bounded log) fails the book closed: every later command is refused
// `book-unavailable` and nothing more is settled.
//
// DUPLICATES AND INVALID COMMANDS. A command is read ONCE (one ownKeys and one descriptor per key;
// accessors refused), validated field by field and copied; nothing of the caller's object is read
// again. Every well-formed command the book takes consumes its `(player, requestId)`: a repeat is
// refused `duplicate-request` (bounded: the last REQUEST_RETENTION ids; a refusal without a
// receipt, `refuse`, and `book-unavailable` consume none). The rejection order is fixed:
// malformed → book-unavailable → duplicate-request → receipt-stale (no snapshot) → no-round →
// receipt-stale (a snapshot of another tick) → round-mismatch →
// (place) betting-closed → betting-suspended → slot-taken → round-full
// (cashout) not-diving → no-bet → bet-not-open.
//
// Bounded: at most MAX_BETS_PER_ROUND bets per round, the last BET_ROUND_RETENTION rounds.

import { ticksElapsed } from "./clock";
import type { SchedulerSnapshot } from "./core";
import { SchedulerError, type SchedulerEvent } from "./events";
import { BETTING_TICKS } from "./timeline";

/** The largest synthetic stake (integer play-money units; simulation only). */
export const MAX_SYNTHETIC_STAKE = 1_000_000;
export const MAX_BETS_PER_ROUND = 4096;
/** Rounds whose bets are retained (older rounds are dropped once a later round has ended). */
export const BET_ROUND_RETENTION = 64;
/** `(player, requestId)` pairs remembered for duplicate detection. */
export const REQUEST_RETENTION = 65_536;

export type BetSlot = 0 | 1;
export type BetCommandType = "bet.place" | "bet.cashout";

export interface PlaceBetCommand {
  readonly type: "bet.place";
  readonly requestId: string;
  readonly player: string;
  readonly slot: BetSlot;
  readonly roundId: string;
  /** Integer play-money units, 1 … MAX_SYNTHETIC_STAKE. */
  readonly stake: number;
}

export interface CashoutCommand {
  readonly type: "bet.cashout";
  readonly requestId: string;
  readonly player: string;
  readonly slot: BetSlot;
  readonly roundId: string;
}

export type BetCommand = PlaceBetCommand | CashoutCommand;

/** Fixed rejection codes (never a value, tick, digest or text). */
export type BetRejection =
  | "malformed"
  | "book-unavailable"
  | "duplicate-request"
  | "receipt-stale"
  | "no-round"
  | "round-mismatch"
  | "betting-closed"
  | "betting-suspended"
  | "slot-taken"
  | "round-full"
  | "not-diving"
  | "no-bet"
  | "bet-not-open";

export const BET_REJECTIONS: readonly BetRejection[] = Object.freeze([
  "malformed",
  "book-unavailable",
  "duplicate-request",
  "receipt-stale",
  "no-round",
  "round-mismatch",
  "betting-closed",
  "betting-suspended",
  "slot-taken",
  "round-full",
  "not-diving",
  "no-bet",
  "bet-not-open",
]);

export interface BetDecision {
  readonly accepted: boolean;
  readonly code: BetRejection | null;
  readonly type: BetCommandType | null;
  readonly requestId: string | null;
  readonly player: string | null;
  readonly slot: BetSlot | null;
  /** The round the command was decided for (null unless it named the active round). */
  readonly round: number | null;
  /** g: the receipt's boundary tick (null when the scheduler did not take a receipt). */
  readonly boundaryTick: number | null;
  /** The monotonic receipt instant (decimal ns), recorded with the decision (§11.2). */
  readonly receivedNs: string | null;
  readonly betId: string | null;
  /** Accepted bet.place only. */
  readonly stake: number | null;
  /** Accepted bet.cashout only: m_{k−1}. */
  readonly multiplier: number | null;
  /** Accepted bet.cashout only: the dive boundary k (≥ 1). */
  readonly diveBoundary: number | null;
}

export type BetStatus = "open" | "cashed" | "lost" | "floor" | "interrupted";

export interface BetRecord {
  readonly betId: string;
  readonly round: number;
  readonly roundId: string;
  readonly player: string;
  readonly slot: BetSlot;
  readonly stake: number;
  readonly placedAtBoundary: number;
  readonly status: BetStatus;
  readonly cashout: {
    readonly multiplier: number;
    readonly boundaryTick: number;
    readonly diveBoundary: number;
  } | null;
  /** True only for a bet still open at a floor round's impact (never after a cashout). */
  readonly bonusEligible: boolean;
}

export interface RoundBets {
  readonly round: number;
  readonly roundId: string;
  readonly ended: boolean;
  readonly bets: readonly BetRecord[];
}

export interface BetBookStats {
  readonly decisions: number;
  readonly accepted: number;
  readonly rejected: Readonly<Partial<Record<BetRejection, number>>>;
  readonly failed: boolean;
  readonly rounds: number;
}

/** What the driver hands the book for one command (all PUBLIC; see the file comment). */
export interface DecisionContext {
  /** g = receiptBoundaryTick(epoch, receivedNs). */
  readonly boundaryTick: number;
  readonly receivedNs: bigint;
  /** The public snapshot at tick g − 1 (null: the scheduler is already past it). */
  readonly view: SchedulerSnapshot | null;
  /** LG-1 (lag-guard.ts): bet admission is suspended for the view's active round. */
  readonly betsSuspended: boolean;
}

/**
 * The boundary tick of a receipt: the g with T_{g−1} < receivedNs ≤ T_g (0 for a receipt at or
 * before the epoch). Exact bigint arithmetic (clock.ts).
 */
export function receiptBoundaryTick(epochNs: bigint, receivedNs: bigint): number {
  if (typeof epochNs !== "bigint" || typeof receivedNs !== "bigint") {
    throw new SchedulerError("invalid-argument", "invalid-instant");
  }
  return ticksElapsed(epochNs, receivedNs - 1n) + 1;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PLACE_KEYS: readonly string[] = Object.freeze([
  "type",
  "requestId",
  "player",
  "slot",
  "roundId",
  "stake",
]);
const CASHOUT_KEYS: readonly string[] = Object.freeze([
  "type",
  "requestId",
  "player",
  "slot",
  "roundId",
]);
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

interface Bet {
  readonly betId: string;
  readonly round: number;
  readonly roundId: string;
  readonly player: string;
  readonly slot: BetSlot;
  readonly stake: number;
  readonly placedAtBoundary: number;
  status: BetStatus;
  settledAtTick: number | null;
  cashout: BetRecord["cashout"];
}

interface RoundBook {
  readonly round: number;
  readonly roundId: string;
  readonly bets: Map<string, Bet>;
  ended: boolean;
}

/** Reads `value` ONCE into a validated, frozen command (null: malformed). */
function readCommand(value: unknown): BetCommand | null {
  const fields = new Map<string, unknown>();
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") return null;
      const d = Reflect.getOwnPropertyDescriptor(value, key);
      if (d === undefined || !Object.hasOwn(d, "value")) return null; // an accessor
      fields.set(key, d.value);
    }
  } catch {
    return null;
  }
  const type = fields.get("type");
  const keys = type === "bet.place" ? PLACE_KEYS : type === "bet.cashout" ? CASHOUT_KEYS : null;
  if (keys === null || fields.size !== keys.length || !keys.every((k) => fields.has(k))) {
    return null;
  }
  const requestId = fields.get("requestId");
  const player = fields.get("player");
  const slot = fields.get("slot");
  const roundId = fields.get("roundId");
  if (
    typeof requestId !== "string" ||
    !ID.test(requestId) ||
    typeof player !== "string" ||
    !ID.test(player) ||
    (slot !== 0 && slot !== 1) ||
    typeof roundId !== "string" ||
    !HEX64.test(roundId)
  ) {
    return null;
  }
  if (type === "bet.cashout") {
    return Object.freeze({ type, requestId, player, slot, roundId });
  }
  const stake = fields.get("stake");
  if (
    typeof stake !== "number" ||
    !Number.isSafeInteger(stake) ||
    stake < 1 ||
    stake > MAX_SYNTHETIC_STAKE
  ) {
    return null;
  }
  return Object.freeze({ type: "bet.place", requestId, player, slot, roundId, stake });
}

const freezeBet = (b: Bet): BetRecord =>
  Object.freeze({
    betId: b.betId,
    round: b.round,
    roundId: b.roundId,
    player: b.player,
    slot: b.slot,
    stake: b.stake,
    placedAtBoundary: b.placedAtBoundary,
    status: b.status,
    cashout: b.cashout,
    bonusEligible: b.status === "floor",
  });

export class BetBook {
  readonly #rounds = new Map<number, RoundBook>();
  readonly #requests = new Set<string>();
  readonly #requestOrder: string[] = [];
  #requestHead = 0;
  #lastSeq = 0;
  #failed = false;
  #decisions = 0;
  #accepted = 0;
  readonly #rejected = new Map<BetRejection, number>();

  constructor() {
    Object.freeze(this);
  }

  /** The book failed closed (an event gap): every command is refused `book-unavailable`. */
  get failed(): boolean {
    return this.#failed;
  }

  /**
   * Decides one command at its receipt boundary (see the file comment). Never throws for a bad
   * command (it is refused `malformed`); throws `invalid-argument` for a malformed context.
   */
  decide(command: unknown, context: DecisionContext): BetDecision {
    const g = context?.boundaryTick;
    const receivedNs = context?.receivedNs;
    const view = context?.view;
    if (
      !Number.isSafeInteger(g) ||
      (g as number) < 0 ||
      typeof receivedNs !== "bigint" ||
      (view !== null && (typeof view !== "object" || view === undefined)) ||
      typeof context.betsSuspended !== "boolean"
    ) {
      throw new SchedulerError("invalid-argument", "invalid-context");
    }
    const at = { boundaryTick: g, receivedNs: receivedNs.toString() };
    const c = readCommand(command);
    if (c === null) return this.#reject(null, "malformed", null, at);
    if (this.#failed) return this.#reject(c, "book-unavailable", null, at);
    if (!this.#consume(c)) return this.#reject(c, "duplicate-request", null, at);
    if (view === null) return this.#reject(c, "receipt-stale", null, at);
    const r = view.round;
    if ((view.state !== "running" && view.state !== "halting") || r === null) {
      return this.#reject(c, "no-round", null, at);
    }
    if (view.tick !== g - 1) return this.#reject(c, "receipt-stale", null, at);
    if (c.roundId !== r.roundId) return this.#reject(c, "round-mismatch", null, at);
    const book = this.#rounds.get(r.number);
    const key = `${c.player}\u0000${c.slot}`;
    if (c.type === "bet.place") {
      if (r.phase !== "betting") return this.#reject(c, "betting-closed", r.number, at);
      if (context.betsSuspended) return this.#reject(c, "betting-suspended", r.number, at);
      if (book?.bets.has(key)) return this.#reject(c, "slot-taken", r.number, at);
      if ((book?.bets.size ?? 0) >= MAX_BETS_PER_ROUND) {
        return this.#reject(c, "round-full", r.number, at);
      }
      const rb = book ?? this.#openRound(r.number, r.roundId);
      const bet: Bet = {
        betId: `${r.number}-${rb.bets.size + 1}`,
        round: r.number,
        roundId: r.roundId,
        player: c.player,
        slot: c.slot,
        stake: c.stake,
        placedAtBoundary: g,
        status: "open",
        settledAtTick: null,
        cashout: null,
      };
      rb.bets.set(key, bet);
      return this.#accept(c, r.number, at, bet.betId, { stake: c.stake });
    }
    if (r.phase !== "diving" || typeof r.multiplier !== "number") {
      return this.#reject(c, "not-diving", r.number, at);
    }
    const bet = book?.bets.get(key);
    if (bet === undefined) return this.#reject(c, "no-bet", r.number, at);
    // Open at the snapshot: still open, or settled by a fact of a tick ≥ g (after the snapshot).
    const openAtView =
      bet.status === "open" ||
      ((bet.status === "lost" || bet.status === "floor") && bet.settledAtTick! >= g);
    if (!openAtView) return this.#reject(c, "bet-not-open", r.number, at);
    const diveBoundary = g - (r.openedAtTick + BETTING_TICKS);
    if (!(diveBoundary >= 1)) return this.#reject(c, "not-diving", r.number, at); // unreachable
    bet.status = "cashed";
    bet.settledAtTick = null;
    bet.cashout = Object.freeze({ multiplier: r.multiplier, boundaryTick: g, diveBoundary });
    return this.#accept(c, r.number, at, bet.betId, { multiplier: r.multiplier, diveBoundary });
  }

  /**
   * Follows the public event log (each event once, in `seq` order). A gap fails the book closed.
   */
  observe(events: readonly SchedulerEvent[]): void {
    for (const e of events) {
      if (this.#failed) return;
      if (e.seq <= this.#lastSeq) continue;
      if (e.seq !== this.#lastSeq + 1) {
        this.#failed = true;
        return;
      }
      this.#lastSeq = e.seq;
      if (e.type === "round.crashed") this.#settle(e.round!, "lost", e.tick);
      else if (e.type === "round.impact") this.#settle(e.round!, "floor", e.tick);
      else if (e.type === "scheduler.halted" && typeof e.interruptedRound === "number") {
        this.#settle(e.interruptedRound, "interrupted", e.tick);
        this.#end(e.interruptedRound);
      } else if (e.type === "round.ended") this.#end(e.round!);
    }
  }

  /** The bets of round `round` (null when none were placed or the round is no longer retained). */
  round(round: number): RoundBets | null {
    const rb = this.#rounds.get(round);
    if (rb === undefined) return null;
    return Object.freeze({
      round: rb.round,
      roundId: rb.roundId,
      ended: rb.ended,
      bets: Object.freeze([...rb.bets.values()].map(freezeBet)),
    });
  }

  stats(): BetBookStats {
    return Object.freeze({
      decisions: this.#decisions,
      accepted: this.#accepted,
      rejected: Object.freeze(Object.fromEntries(this.#rejected)),
      failed: this.#failed,
      rounds: this.#rounds.size,
    });
  }

  toJSON(): { betBook: string; decisions: number } {
    return { betBook: "BetBook", decisions: this.#decisions };
  }

  [INSPECT](): string {
    return `BetBook(${this.#decisions} decisions)`;
  }

  // ---- Internals ------------------------------------------------------------------------------

  /** Records `(player, requestId)`; false if already seen (bounded FIFO). */
  #consume(c: BetCommand): boolean {
    const key = `${c.player}\u0000${c.requestId}`;
    if (this.#requests.has(key)) return false;
    this.#requests.add(key);
    this.#requestOrder.push(key);
    if (this.#requests.size > REQUEST_RETENTION) {
      this.#requests.delete(this.#requestOrder[this.#requestHead]!);
      this.#requestHead += 1;
      if (this.#requestHead >= REQUEST_RETENTION) {
        this.#requestOrder.splice(0, this.#requestHead);
        this.#requestHead = 0;
      }
    }
    return true;
  }

  #openRound(round: number, roundId: string): RoundBook {
    const rb: RoundBook = { round, roundId, bets: new Map(), ended: false };
    this.#rounds.set(round, rb);
    return rb;
  }

  #settle(round: number, status: "lost" | "floor" | "interrupted", tick: number): void {
    const rb = this.#rounds.get(round);
    if (rb === undefined) return;
    for (const bet of rb.bets.values()) {
      if (bet.status !== "open") continue;
      bet.status = status;
      bet.settledAtTick = tick;
    }
  }

  #end(round: number): void {
    const rb = this.#rounds.get(round);
    if (rb !== undefined) rb.ended = true;
    for (const n of this.#rounds.keys()) {
      if (n <= round - BET_ROUND_RETENTION) this.#rounds.delete(n);
    }
  }

  #accept(
    c: BetCommand,
    round: number,
    at: { boundaryTick: number; receivedNs: string },
    betId: string,
    extra: { stake?: number; multiplier?: number; diveBoundary?: number },
  ): BetDecision {
    this.#decisions += 1;
    this.#accepted += 1;
    return Object.freeze({
      accepted: true,
      code: null,
      type: c.type,
      requestId: c.requestId,
      player: c.player,
      slot: c.slot,
      round,
      boundaryTick: at.boundaryTick,
      receivedNs: at.receivedNs,
      betId,
      stake: extra.stake ?? null,
      multiplier: extra.multiplier ?? null,
      diveBoundary: extra.diveBoundary ?? null,
    });
  }

  #reject(
    c: BetCommand | null,
    code: BetRejection,
    round: number | null,
    at: { boundaryTick: number | null; receivedNs: string | null },
  ): BetDecision {
    this.#decisions += 1;
    this.#rejected.set(code, (this.#rejected.get(code) ?? 0) + 1);
    return Object.freeze({
      accepted: false,
      code,
      type: c?.type ?? null,
      requestId: c?.requestId ?? null,
      player: c?.player ?? null,
      slot: c?.slot ?? null,
      round,
      boundaryTick: at.boundaryTick,
      receivedNs: at.receivedNs,
      betId: null,
      stake: null,
      multiplier: null,
      diveBoundary: null,
    });
  }

  /**
   * A refusal without a receipt: the scheduler is not running (scheduler.ts). `no-round`, or
   * `malformed` for a malformed command. Consumes no request id.
   */
  refuse(command: unknown): BetDecision {
    const c = readCommand(command);
    const none = { boundaryTick: null, receivedNs: null };
    return c === null
      ? this.#reject(null, "malformed", null, none)
      : this.#reject(c, "no-round", null, none);
  }
}

// R-1: nothing of this module can be replaced once it has loaded. The compiled build's CommonJS
// exports object is frozen too (an ES module namespace, as under Vitest, is immutable already).
Object.freeze(BetBook);
Object.freeze(BetBook.prototype);
if (typeof module === "object" && module !== null) Object.freeze(module.exports);
