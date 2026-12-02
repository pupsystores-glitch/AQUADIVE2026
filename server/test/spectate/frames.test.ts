// P8-5 increment (OD-18.6): the development spectator frames are allow-lists with phase checks.
import { describe, expect, it } from "vitest";
import { EVENT_SHAPES } from "../../src/authority/protocol";
import { EVENT_FIELDS } from "../../src/scheduler/events";
import {
  buildEvent,
  buildState,
  encodeUpdate,
  SPECTATE_EVENT_FIELDS,
  SPECTATE_PHASES,
  SpectateFrameError,
} from "../../src/gateway/spectate/frames";

const RID = "a".repeat(64);

const round = (over: Record<string, unknown> = {}) => ({
  number: 3,
  roundId: RID,
  chainIndex: 3,
  openedAtTick: 1000,
  bettingClosesAtTick: 1300,
  phase: "diving",
  phaseStartTick: 1300,
  phaseEndsAtTick: null,
  multiplier: 1.5,
  crashAt: null,
  jackpot: null,
  chests: null,
  boosts: 0,
  reveal: null,
  ...over,
});

const snap = (r: unknown = round(), over: Record<string, unknown> = {}) => ({
  schema: "aquadive.scheduler.snapshot",
  version: 1,
  state: "running",
  tick: 1400,
  lastSeq: 9,
  lastRound: 3,
  round: r,
  halting: null,
  halted: null,
  ...over,
});

const refused = (fn: () => unknown, reason?: string) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(SpectateFrameError);
    if (reason) expect((e as SpectateFrameError).reason).toBe(reason);
    return;
  }
  throw new Error("not refused");
};

describe("spectate event allow-list", () => {
  it("restates exactly the scheduler's public event shapes", () => {
    const norm = (o: Record<string, readonly string[]>) =>
      Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [...v]]));
    expect(norm(SPECTATE_EVENT_FIELDS)).toEqual(norm(EVENT_SHAPES));
    expect(norm(SPECTATE_EVENT_FIELDS)).toEqual(norm(EVENT_FIELDS));
  });

  it("passes a public event through unchanged", () => {
    const e = {
      seq: 4,
      tick: 548,
      type: "round.crashed",
      round: 1,
      crashAt: 1.07,
      endsAtTick: 692,
    };
    expect(buildEvent(e)).toEqual(e);
    const chests = {
      seq: 9,
      tick: 9,
      type: "round.chests",
      round: 2,
      chests: [1, 2, 3],
      endsAtTick: 10,
    };
    expect(buildEvent(chests)).toEqual(chests);
  });

  it("refuses unknown types, extra or missing fields and non-public values", () => {
    refused(() => buildEvent({ seq: 1, tick: 0, type: "round.secret", round: 1 }), "event-type");
    refused(
      () => buildEvent({ seq: 1, tick: 0, type: "round.dive", round: 1, seed: "x" }),
      "event-field",
    );
    refused(() => buildEvent({ seq: 1, tick: 0, type: "round.crashed", round: 1, crashAt: 2 }));
    refused(() => buildEvent({ seq: 0, tick: 0, type: "round.dive", round: 1 }), "event-seq");
    refused(() =>
      buildEvent({
        seq: 1,
        tick: 0,
        type: "round.betting",
        round: 1,
        roundId: "zz",
        closesAtTick: 1,
      }),
    );
    refused(() =>
      buildEvent({
        seq: 1,
        tick: 0,
        type: "round.ended",
        round: 1,
        outcome: "Crash!",
        reveal: null,
      }),
    );
    refused(() =>
      buildEvent({
        seq: 1,
        tick: 0,
        type: "round.ended",
        round: 1,
        outcome: { x: 1 },
        reveal: null,
      }),
    );
    refused(() =>
      buildEvent({ seq: 1, tick: 0, type: "round.crashed", round: 1, crashAt: NaN, endsAtTick: 1 }),
    );
  });

  it("never lets a seed-shaped value travel in a word field", () => {
    const seed = "f".repeat(64);
    refused(() =>
      buildEvent({
        seq: 1,
        tick: 0,
        type: "round.ended",
        round: 1,
        outcome: "crash",
        reveal: seed,
      }),
    );
    refused(() =>
      buildEvent({
        seq: 1,
        tick: 0,
        type: "round.ended",
        round: 1,
        outcome: "c".repeat(20),
        reveal: null,
      }),
    );
    refused(() =>
      buildEvent({ seq: 1, tick: 0, type: "source.failed", round: 1, failure: "a".repeat(40) }),
    );
    expect(
      buildEvent({
        seq: 1,
        tick: 0,
        type: "round.ended",
        round: 1,
        outcome: "floor",
        reveal: "deferred",
      }),
    ).toMatchObject({ outcome: "floor", reveal: "deferred" });
  });
});

describe("spectate state allow-list", () => {
  it("keeps only the allowed fields (extra snapshot fields are dropped)", () => {
    const s = buildState({
      ...snap(round({ seed: "f".repeat(64), terminalTick: 1500 })),
      secret: "x",
    });
    const text = JSON.stringify(s);
    expect(text).not.toContain("seed");
    expect(text).not.toContain("terminalTick");
    expect(text).not.toContain("secret");
    expect(Object.keys(s.round!).sort()).toEqual(Object.keys(round()).sort());
  });

  it("refuses an outcome before its phase discloses it", () => {
    refused(() => buildState(snap(round({ crashAt: 2.5 }))), "undisclosed-outcome");
    refused(() => buildState(snap(round({ jackpot: 200 }))), "undisclosed-outcome");
    refused(() => buildState(snap(round({ phaseEndsAtTick: 1500 }))), "undisclosed-dive-end");
    refused(
      () => buildState(snap(round({ phase: "betting", multiplier: null, crashAt: 1.2 }))),
      "undisclosed-outcome",
    );
    refused(
      () => buildState(snap(round({ phase: "betting", multiplier: 1.0 }))),
      "betting-multiplier",
    );
    refused(
      () => buildState(snap(round({ phase: "bonus", jackpot: 200, chests: [1, 2, 3] }))),
      "undisclosed-chests",
    );
    refused(
      () => buildState(snap(round({ phase: "crashed", crashAt: 2, jackpot: 200 }))),
      "undisclosed-jackpot",
    );
  });

  it("accepts every phase with its disclosed facts", () => {
    for (const phase of SPECTATE_PHASES) {
      const facts =
        phase === "betting"
          ? { multiplier: null, phaseEndsAtTick: 1300 }
          : phase === "diving"
            ? {}
            : phase === "crashed"
              ? { crashAt: 2.5, multiplier: 2.5, phaseEndsAtTick: 1600 }
              : phase === "chests"
                ? { jackpot: 200, multiplier: 200, chests: [1.5, 2, 3], phaseEndsAtTick: 1900 }
                : { jackpot: 200, multiplier: 200, phaseEndsAtTick: 1800 };
      expect(buildState(snap(round({ phase, ...facts }))).round!.phase).toBe(phase);
    }
    expect(buildState(snap(null)).round).toBeNull();
  });

  it("refuses malformed snapshots and values", () => {
    refused(() => buildState({ ...snap(), schema: "other" }), "snapshot-schema");
    refused(() => buildState(snap(round({ roundId: "A".repeat(64) }))), "round-id");
    refused(() => buildState(snap(round({ phase: "reveal" }))), "phase");
    refused(() => buildState(snap(round({ multiplier: Infinity }))), "multiplier");
    refused(() => buildState(snap(round({ multiplier: 0.5 }))), "multiplier");
    refused(() => buildState(snap(round({ reveal: "f".repeat(64) }))), "reveal");
    refused(() => buildState(snap(round({ reveal: "0123456789abcdef0123" }))), "reveal");
    refused(() => buildState(snap(round(), { halted: { reason: "x" } })), "halted-tick");
  });

  it("encodes one versioned update frame", () => {
    const f = JSON.parse(encodeUpdate([], buildState(snap()), true));
    expect(Object.keys(f)).toEqual(["t", "v", "join", "events", "state"]);
    expect(f).toMatchObject({ t: "spectate.update", v: 0, join: true, events: [] });
  });
});
