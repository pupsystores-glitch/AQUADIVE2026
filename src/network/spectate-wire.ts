// Client decoder for the development spectator frame `spectate.update` v0 (OD-18.7; the server
// side is server/src/gateway/spectate/frames.ts, OD-18.6). PLAY MONEY ONLY; LOOPBACK DEVELOPMENT
// ONLY. This is NOT protocol v1 (src/protocol): v1's `RoundIdSchema` is a UUID, and this channel
// carries the Authority's own 64-hex round identifier unchanged (owner direction OD-18.7: preserve
// the authoritative 64-character round id). The wire schema the client accepts is stated here,
// explicitly, and is the only one it accepts:
//
//   { "t": "spectate.update", "v": 0, "join": boolean, "events": [Event…], "state": State }
//
// The decoder never throws and never trusts the server: every object must have exactly its
// allowed keys, every value its exact type, and the phase-disclosure rules the server enforces
// are enforced again here (an undisclosed fact with a value is refused). A refused frame is
// reported with a reason; the connection then drops the socket and resynchronizes.
//
// Secret isolation: the only 64-hex strings accepted are round identifiers in their own fields.
// Every other string must be a short fixed word (never a long run of hex digits), so a seed, a
// commitment preimage or any other key-like value cannot travel in any other field.

export const SPECTATE_FRAME_TYPE = "spectate.update";
export const SPECTATE_FRAME_VERSION = 0;
/** Largest frame text accepted (UTF-16 code units; the frames are ASCII). */
export const MAX_FRAME_CHARS = 262_144;
/** Most events one frame may carry. */
export const MAX_FRAME_EVENTS = 1024;

export type SpectatePhase = "betting" | "diving" | "crashed" | "impact" | "bonus" | "chests";
export const SPECTATE_PHASES: readonly SpectatePhase[] = Object.freeze([
  "betting",
  "diving",
  "crashed",
  "impact",
  "bonus",
  "chests",
]);

export interface WireRound {
  readonly number: number;
  /** The Authority's round identifier: 64 lower-case hex digits, preserved unchanged. */
  readonly roundId: string;
  readonly chainIndex: number;
  readonly openedAtTick: number;
  readonly bettingClosesAtTick: number;
  readonly phase: SpectatePhase;
  readonly phaseStartTick: number;
  readonly phaseEndsAtTick: number | null;
  readonly multiplier: number | null;
  readonly crashAt: number | null;
  readonly jackpot: number | null;
  readonly chests: readonly [number, number, number] | null;
  readonly boosts: number;
  readonly reveal: string | null;
}

export interface WireState {
  readonly state: string;
  readonly tick: number;
  readonly lastSeq: number;
  readonly lastRound: number;
  readonly round: WireRound | null;
  readonly halting: { readonly reason: string; readonly sinceTick: number } | null;
  readonly halted: {
    readonly reason: string;
    readonly tick: number;
    readonly interruptedRound: number | null;
  } | null;
}

interface EventBase {
  readonly seq: number;
  readonly tick: number;
  readonly round: number | null;
}

/** The public scheduler events, by type, with their exact fields. */
export type WireEvent = EventBase &
  (
    | { readonly type: "scheduler.started"; readonly firstOpeningTick: number }
    | { readonly type: "round.admitted"; readonly roundId: string; readonly chainIndex: number }
    | { readonly type: "round.betting"; readonly roundId: string; readonly closesAtTick: number }
    | { readonly type: "round.dive" }
    | { readonly type: "round.boost" }
    | { readonly type: "round.crashed"; readonly crashAt: number; readonly endsAtTick: number }
    | { readonly type: "round.impact"; readonly jackpot: number; readonly bonusAtTick: number }
    | { readonly type: "round.bonus"; readonly closesAtTick: number }
    | {
        readonly type: "round.chests";
        readonly chests: readonly [number, number, number];
        readonly endsAtTick: number;
      }
    | {
        readonly type: "round.ended";
        readonly outcome: "crash" | "floor";
        readonly reveal: string | null;
      }
    | { readonly type: "source.failed"; readonly failure: string }
    | { readonly type: "scheduler.halting"; readonly reason: string }
    | {
        readonly type: "scheduler.halted";
        readonly reason: string;
        readonly interruptedRound: number | null;
      }
  );

export interface SpectateFrame {
  readonly join: boolean;
  readonly events: readonly WireEvent[];
  readonly state: WireState;
}

export type DecodeResult =
  | { readonly ok: true; readonly frame: SpectateFrame }
  | { readonly ok: false; readonly reason: string };

// ---- Field checks (each throws Refusal; decodeFrame converts it) -------------------------------

class Refusal {
  constructor(readonly reason: string) {}
}
const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

const HEX64 = /^[0-9a-f]{64}$/;
const WORD = /^[a-z][a-z0-9.-]{0,31}$/;
const LONG_HEX = /^[0-9a-f]{16,}$/;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" &&
  v !== null &&
  !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;

/** Exactly these keys, no more and no fewer. */
function keys(o: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const own = Object.keys(o);
  if (own.length !== allowed.length) refuse(`${what}-keys`);
  for (const k of own) if (!allowed.includes(k)) refuse(`${what}-keys`);
}

const int = (v: unknown, min: number, what: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && !Object.is(v, -0)
    ? v
    : refuse(what);
const intOrNull = (v: unknown, min: number, what: string): number | null =>
  v === null ? null : int(v, min, what);
const finite = (v: unknown, what: string): number =>
  typeof v === "number" && Number.isFinite(v) ? v : refuse(what);
const finiteOrNull = (v: unknown, what: string): number | null =>
  v === null ? null : finite(v, what);
const word = (v: unknown, what: string): string =>
  typeof v === "string" && WORD.test(v) && !LONG_HEX.test(v) ? v : refuse(what);
const wordOrNull = (v: unknown, what: string): string | null => (v === null ? null : word(v, what));
const hex64 = (v: unknown, what: string): string =>
  typeof v === "string" && HEX64.test(v) ? v : refuse(what);
const multiplier = (v: unknown, what: string): number => {
  const m = finite(v, what);
  return m >= 1 ? m : refuse(what);
};
const multiplierOrNull = (v: unknown, what: string): number | null =>
  v === null ? null : multiplier(v, what);
const chests = (v: unknown, what: string): readonly [number, number, number] => {
  if (!Array.isArray(v) || v.length !== 3) return refuse(what);
  const [a, b, c] = v.map((x) => multiplier(x, what));
  return Object.freeze([a!, b!, c!] as const);
};
const chestsOrNull = (v: unknown, what: string) => (v === null ? null : chests(v, what));
const isPhase = (v: unknown): v is SpectatePhase =>
  typeof v === "string" && (SPECTATE_PHASES as readonly string[]).includes(v);

// ---- Events ------------------------------------------------------------------------------------

type FieldReader = (v: unknown, name: string) => unknown;
const EVENT_FIELDS: Readonly<Record<string, Readonly<Record<string, FieldReader>>>> = {
  "scheduler.started": { firstOpeningTick: (v, n) => int(v, 0, n) },
  "round.admitted": { roundId: hex64, chainIndex: (v, n) => int(v, 0, n) },
  "round.betting": { roundId: hex64, closesAtTick: (v, n) => int(v, 0, n) },
  "round.dive": {},
  "round.boost": {},
  "round.crashed": { crashAt: multiplier, endsAtTick: (v, n) => int(v, 0, n) },
  "round.impact": { jackpot: multiplier, bonusAtTick: (v, n) => int(v, 0, n) },
  "round.bonus": { closesAtTick: (v, n) => int(v, 0, n) },
  "round.chests": { chests, endsAtTick: (v, n) => int(v, 0, n) },
  "round.ended": {
    outcome: (v, n) => (v === "crash" || v === "floor" ? v : refuse(n)),
    reveal: wordOrNull,
  },
  "source.failed": { failure: word },
  "scheduler.halting": { reason: word },
  "scheduler.halted": { reason: word, interruptedRound: (v, n) => intOrNull(v, 1, n) },
};
/** Event types whose `round` is a round number (the others carry null). */
const ROUND_EVENTS = new Set([
  "round.admitted",
  "round.betting",
  "round.dive",
  "round.boost",
  "round.crashed",
  "round.impact",
  "round.bonus",
  "round.chests",
  "round.ended",
]);

function decodeEvent(input: unknown): WireEvent {
  if (!isPlain(input)) return refuse("event");
  const type = input.type;
  if (typeof type !== "string" || !Object.hasOwn(EVENT_FIELDS, type)) return refuse("event-type");
  const fields = EVENT_FIELDS[type]!;
  keys(input, ["seq", "tick", "type", "round", ...Object.keys(fields)], "event");
  const round = intOrNull(input.round, 1, "event-round");
  if (ROUND_EVENTS.has(type) !== (round !== null) && type !== "source.failed") {
    // round events name their round; scheduler events name none (source.failed may name either).
    refuse("event-round");
  }
  const out: Record<string, unknown> = {
    seq: int(input.seq, 1, "event-seq"),
    tick: int(input.tick, 0, "event-tick"),
    type,
    round,
  };
  for (const [name, read] of Object.entries(fields)) out[name] = read(input[name], `event-${name}`);
  return Object.freeze(out) as unknown as WireEvent;
}

// ---- State -------------------------------------------------------------------------------------

const ROUND_KEYS = [
  "number",
  "roundId",
  "chainIndex",
  "openedAtTick",
  "bettingClosesAtTick",
  "phase",
  "phaseStartTick",
  "phaseEndsAtTick",
  "multiplier",
  "crashAt",
  "jackpot",
  "chests",
  "boosts",
  "reveal",
];

function decodeRound(r: unknown): WireRound | null {
  if (r === null) return null;
  if (!isPlain(r)) return refuse("round");
  keys(r, ROUND_KEYS, "round");
  if (!isPhase(r.phase)) return refuse("phase");
  const round: WireRound = {
    number: int(r.number, 1, "round-number"),
    roundId: hex64(r.roundId, "round-id"),
    chainIndex: int(r.chainIndex, 0, "chain-index"),
    openedAtTick: int(r.openedAtTick, 0, "opened-at"),
    bettingClosesAtTick: int(r.bettingClosesAtTick, 0, "betting-closes-at"),
    phase: r.phase,
    phaseStartTick: int(r.phaseStartTick, 0, "phase-start"),
    phaseEndsAtTick: intOrNull(r.phaseEndsAtTick, 0, "phase-ends-at"),
    multiplier: multiplierOrNull(r.multiplier, "multiplier"),
    crashAt: multiplierOrNull(r.crashAt, "crash-at"),
    jackpot: multiplierOrNull(r.jackpot, "jackpot"),
    chests: chestsOrNull(r.chests, "chests"),
    boosts: int(r.boosts, 0, "boosts"),
    reveal: wordOrNull(r.reveal, "reveal"),
  };
  const p = round.phase;
  // Phase disclosure (the server's rules, enforced again): nothing before its phase.
  if ((p === "betting" || p === "diving") && (round.crashAt !== null || round.jackpot !== null)) {
    refuse("undisclosed-outcome");
  }
  if (p !== "chests" && round.chests !== null) refuse("undisclosed-chests");
  if (p === "crashed" && round.jackpot !== null) refuse("undisclosed-jackpot");
  if (p === "betting" && round.multiplier !== null) refuse("betting-multiplier");
  if (p === "diving" && round.phaseEndsAtTick !== null) refuse("undisclosed-dive-end");
  if (p === "diving" && round.multiplier === null) refuse("diving-multiplier");
  if (p === "crashed" && round.crashAt === null) refuse("crash-missing");
  if ((p === "impact" || p === "bonus" || p === "chests") && round.jackpot === null) {
    refuse("jackpot-missing");
  }
  if (p === "chests" && round.chests === null) refuse("chests-missing");
  if (round.bettingClosesAtTick < round.openedAtTick) refuse("betting-window");
  if (round.phaseStartTick < round.openedAtTick) refuse("phase-start");
  return Object.freeze(round);
}

function decodeState(s: unknown): WireState {
  if (!isPlain(s)) return refuse("state");
  keys(s, ["state", "tick", "lastSeq", "lastRound", "round", "halting", "halted"], "state");
  const h = s.halting;
  const d = s.halted;
  if (h !== null && !isPlain(h)) refuse("halting");
  if (d !== null && !isPlain(d)) refuse("halted");
  if (h !== null) keys(h as Record<string, unknown>, ["reason", "sinceTick"], "halting");
  if (d !== null)
    keys(d as Record<string, unknown>, ["reason", "tick", "interruptedRound"], "halted");
  const hh = h as Record<string, unknown> | null;
  const dd = d as Record<string, unknown> | null;
  return Object.freeze({
    state: word(s.state, "scheduler-state"),
    tick: int(s.tick, -1, "tick"),
    lastSeq: int(s.lastSeq, 0, "last-seq"),
    lastRound: int(s.lastRound, 0, "last-round"),
    round: decodeRound(s.round),
    halting:
      hh === null
        ? null
        : Object.freeze({
            reason: word(hh.reason, "halting-reason"),
            sinceTick: int(hh.sinceTick, 0, "halting-since"),
          }),
    halted:
      dd === null
        ? null
        : Object.freeze({
            reason: word(dd.reason, "halted-reason"),
            tick: int(dd.tick, 0, "halted-tick"),
            interruptedRound: intOrNull(dd.interruptedRound, 1, "halted-round"),
          }),
  });
}

/**
 * Decodes one frame text. Never throws. Besides each field's own rules, a frame's events must be
 * strictly consecutive and end exactly at `state.lastSeq`, and none may lie after `state.tick`
 * (the server builds a frame's events and state together; anything else is refused).
 */
export function decodeFrame(text: unknown): DecodeResult {
  try {
    if (typeof text !== "string") return refuse("not-text");
    if (text.length > MAX_FRAME_CHARS) return refuse("too-large");
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return refuse("not-json");
    }
    if (!isPlain(raw)) return refuse("frame");
    keys(raw, ["t", "v", "join", "events", "state"], "frame");
    if (raw.t !== SPECTATE_FRAME_TYPE) return refuse("frame-type");
    if (raw.v !== SPECTATE_FRAME_VERSION) return refuse("frame-version");
    if (typeof raw.join !== "boolean") return refuse("join");
    if (!Array.isArray(raw.events) || raw.events.length > MAX_FRAME_EVENTS) return refuse("events");
    const events = raw.events.map(decodeEvent);
    const state = decodeState(raw.state);
    if (raw.join && events.length > 0) refuse("join-events");
    for (let i = 1; i < events.length; i++) {
      if (events[i]!.seq !== events[i - 1]!.seq + 1) refuse("event-sequence");
      if (events[i]!.tick < events[i - 1]!.tick) refuse("event-tick-order");
    }
    const last = events[events.length - 1];
    if (last !== undefined && last.seq !== state.lastSeq) refuse("events-state-mismatch");
    if (last !== undefined && last.tick > state.tick) refuse("event-after-state");
    return {
      ok: true,
      frame: Object.freeze({ join: raw.join, events: Object.freeze(events), state }),
    };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, reason: error.reason };
    return { ok: false, reason: "decoder" };
  }
}
