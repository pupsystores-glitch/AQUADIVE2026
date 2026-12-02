// Development spectator frames (P8-5 increment, OD-18.6). PLAY MONEY ONLY; LOOPBACK DEVELOPMENT
// ONLY. This is NOT protocol v1 (docs/09 §8.6): the v1 public messages need decisions that are
// still open (round id form, world disclosure OD-5, reveal timing, outcome naming). This channel
// relays only what the Authority already discloses publicly — its scheduler snapshot and events —
// rebuilt field by field from an allow-list (docs/09 §12.4).
//
// One frame per broadcast poll, identical bytes for every connection:
//
//   { "t": "spectate.update", "v": 0, "join": boolean, "events": [Event…], "state": State }
//
// Defence in depth on top of the scheduler's own disclosure rules: a state whose phase has not yet
// disclosed a fact (crash point, jackpot, chests, the dive's end) but carries a value for it is
// refused, and so is anything that is not of its field's exact type. A refused input throws
// `SpectateFrameError`; the broadcaster then fails closed (nothing more is sent).
//
// The module is pure: no I/O, no clock, no import of the Authority (an import boundary test keeps
// the gateway away from src/authority/; the event list below restates the scheduler's, and a test
// keeps the two equal).

export const SPECTATE_FRAME_VERSION = 0;

export class SpectateFrameError extends Error {
  constructor(readonly reason: string) {
    super(`spectate frame refused: ${reason}`);
    this.name = "SpectateFrameError";
  }
}

const refuse = (reason: string): never => {
  throw new SpectateFrameError(reason);
};

/** The ordered type-specific fields of every public scheduler event (= scheduler EVENT_FIELDS). */
export const SPECTATE_EVENT_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "scheduler.started": Object.freeze(["firstOpeningTick"]),
  "round.admitted": Object.freeze(["roundId", "chainIndex"]),
  "round.betting": Object.freeze(["roundId", "closesAtTick"]),
  "round.dive": Object.freeze([]),
  "round.boost": Object.freeze([]),
  "round.crashed": Object.freeze(["crashAt", "endsAtTick"]),
  "round.impact": Object.freeze(["jackpot", "bonusAtTick"]),
  "round.bonus": Object.freeze(["closesAtTick"]),
  "round.chests": Object.freeze(["chests", "endsAtTick"]),
  "round.ended": Object.freeze(["outcome", "reveal"]),
  "source.failed": Object.freeze(["failure"]),
  "scheduler.halting": Object.freeze(["reason"]),
  "scheduler.halted": Object.freeze(["reason", "interruptedRound"]),
});

export const SPECTATE_PHASES = Object.freeze([
  "betting",
  "diving",
  "crashed",
  "impact",
  "bonus",
  "chests",
] as const);
export type SpectatePhase = (typeof SPECTATE_PHASES)[number];

export interface SpectateRound {
  readonly number: number;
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

export interface SpectateState {
  readonly state: string;
  readonly tick: number;
  readonly lastSeq: number;
  readonly lastRound: number;
  readonly round: SpectateRound | null;
  readonly halting: { readonly reason: string; readonly sinceTick: number } | null;
  readonly halted: {
    readonly reason: string;
    readonly tick: number;
    readonly interruptedRound: number | null;
  } | null;
}

export type SpectateEvent = Readonly<Record<string, unknown>> & {
  readonly seq: number;
  readonly tick: number;
  readonly type: string;
  readonly round: number | null;
};

export interface SpectateUpdate {
  readonly t: "spectate.update";
  readonly v: typeof SPECTATE_FRAME_VERSION;
  readonly join: boolean;
  readonly events: readonly SpectateEvent[];
  readonly state: SpectateState;
}

// ---- Field checks ------------------------------------------------------------------------------

const HEX64 = /^[0-9a-f]{64}$/;
/** A fixed word (state, phase, reason, outcome): short, and never a long run of hex digits. */
const WORD = /^[a-z][a-z0-9.-]{0,31}$/;
const LONG_HEX = /^[0-9a-f]{16,}$/;
const isWord = (v: unknown): v is string =>
  typeof v === "string" && WORD.test(v) && !LONG_HEX.test(v);

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const int = (v: unknown, min: number, what: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min ? v : refuse(what);

const intOrNull = (v: unknown, min: number, what: string): number | null =>
  v === null ? null : int(v, min, what);

const finiteOrNull = (v: unknown, what: string): number | null =>
  v === null ? null : typeof v === "number" && Number.isFinite(v) ? v : refuse(what);

const word = (v: unknown, what: string): string => (isWord(v) ? v : refuse(what));

const wordOrNull = (v: unknown, what: string): string | null => (v === null ? null : word(v, what));

const hex64 = (v: unknown, what: string): string =>
  typeof v === "string" && HEX64.test(v) ? v : refuse(what);

const chestsOrNull = (v: unknown): readonly [number, number, number] | null => {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length !== 3) return refuse("chests");
  const [a, b, c] = v.map((x) => finiteOrNull(x, "chests"));
  if (a === null || b === null || c === null) return refuse("chests");
  return Object.freeze([a, b, c] as const);
};

const isPhase = (v: unknown): v is SpectatePhase =>
  typeof v === "string" && (SPECTATE_PHASES as readonly string[]).includes(v);

/** One public event value: null, a finite number, a fixed word, or ≤ 3 numbers (ids: roundId only). */
const eventValue = (v: unknown, what: string): unknown => {
  if (v === null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : refuse(what);
  if (typeof v === "string") return isWord(v) ? v : refuse(what);
  if (Array.isArray(v) && v.length <= 3) {
    return Object.freeze(
      v.map((x) => (typeof x === "number" && Number.isFinite(x) ? x : refuse(what))),
    );
  }
  return refuse(what);
};

// ---- Builders ----------------------------------------------------------------------------------

/** A public scheduler event, rebuilt from its type's allow-list (anything else is refused). */
export function buildEvent(input: unknown): SpectateEvent {
  if (!isPlain(input)) return refuse("event");
  const type = input.type;
  if (typeof type !== "string" || !Object.hasOwn(SPECTATE_EVENT_FIELDS, type)) {
    return refuse("event-type");
  }
  const fields = SPECTATE_EVENT_FIELDS[type]!;
  const allowed = new Set(["seq", "tick", "type", "round", ...fields]);
  for (const key of Object.keys(input)) if (!allowed.has(key)) refuse("event-field");
  const out: Record<string, unknown> = {
    seq: int(input.seq, 1, "event-seq"),
    tick: int(input.tick, 0, "event-tick"),
    type,
    round: intOrNull(input.round, 1, "event-round"),
  };
  for (const f of fields) {
    if (!Object.hasOwn(input, f)) refuse("event-field");
    out[f] = f === "roundId" ? hex64(input[f], "event-round-id") : eventValue(input[f], f);
  }
  return Object.freeze(out) as SpectateEvent;
}

/** The public round section, with the phase-disclosure checks (see the file comment). */
function buildRound(r: unknown): SpectateRound | null {
  if (r === null) return null;
  if (!isPlain(r)) return refuse("round");
  const phase = r.phase;
  if (!isPhase(phase)) return refuse("phase");
  const round: SpectateRound = {
    number: int(r.number, 1, "round-number"),
    roundId: hex64(r.roundId, "round-id"),
    chainIndex: int(r.chainIndex, 0, "chain-index"),
    openedAtTick: int(r.openedAtTick, 0, "opened-at"),
    bettingClosesAtTick: int(r.bettingClosesAtTick, 0, "betting-closes-at"),
    phase,
    phaseStartTick: int(r.phaseStartTick, 0, "phase-start"),
    phaseEndsAtTick: intOrNull(r.phaseEndsAtTick, 0, "phase-ends-at"),
    multiplier: finiteOrNull(r.multiplier, "multiplier"),
    crashAt: finiteOrNull(r.crashAt, "crash-at"),
    jackpot: finiteOrNull(r.jackpot, "jackpot"),
    chests: chestsOrNull(r.chests),
    boosts: int(r.boosts, 0, "boosts"),
    reveal: wordOrNull(r.reveal, "reveal"),
  };
  // Undisclosed facts have no value before their phase.
  const early = phase === "betting" || phase === "diving";
  if (early && (round.crashAt !== null || round.jackpot !== null)) refuse("undisclosed-outcome");
  if (phase !== "chests" && round.chests !== null) refuse("undisclosed-chests");
  if (phase === "crashed" && round.jackpot !== null) refuse("undisclosed-jackpot");
  if (phase === "betting" && round.multiplier !== null) refuse("betting-multiplier");
  // While diving the dive's end is secret.
  if (phase === "diving" && round.phaseEndsAtTick !== null) refuse("undisclosed-dive-end");
  if (round.multiplier !== null && round.multiplier < 1) refuse("multiplier");
  return Object.freeze(round);
}

/** The public state, rebuilt from the scheduler's public snapshot. */
export function buildState(snapshot: unknown): SpectateState {
  if (!isPlain(snapshot)) return refuse("snapshot");
  if (snapshot.schema !== "aquadive.scheduler.snapshot" || snapshot.version !== 1) {
    return refuse("snapshot-schema");
  }
  const h = snapshot.halting;
  const d = snapshot.halted;
  if (h !== null && !isPlain(h)) refuse("halting");
  if (d !== null && !isPlain(d)) refuse("halted");
  return Object.freeze({
    state: word(snapshot.state, "state"),
    tick: int(snapshot.tick, -1, "tick"),
    lastSeq: int(snapshot.lastSeq, 0, "last-seq"),
    lastRound: int(snapshot.lastRound, 0, "last-round"),
    round: buildRound(snapshot.round),
    halting:
      h === null
        ? null
        : Object.freeze({
            reason: word((h as Record<string, unknown>).reason, "halting-reason"),
            sinceTick: int((h as Record<string, unknown>).sinceTick, 0, "halting-since"),
          }),
    halted:
      d === null
        ? null
        : Object.freeze({
            reason: word((d as Record<string, unknown>).reason, "halted-reason"),
            tick: int((d as Record<string, unknown>).tick, 0, "halted-tick"),
            interruptedRound: intOrNull(
              (d as Record<string, unknown>).interruptedRound,
              1,
              "halted-round",
            ),
          }),
  });
}

/** Encodes one update frame (the text every connection receives). */
export function encodeUpdate(
  events: readonly SpectateEvent[],
  state: SpectateState,
  join: boolean,
): string {
  const frame: SpectateUpdate = {
    t: "spectate.update",
    v: SPECTATE_FRAME_VERSION,
    join,
    events,
    state,
  };
  return JSON.stringify(frame);
}
