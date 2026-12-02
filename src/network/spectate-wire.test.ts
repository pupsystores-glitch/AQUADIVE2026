// OD-18.7: the client decoder of spectate.update v0 — exact schema, phase disclosure, secret
// isolation and hostile input. A real server frame (fixture built like the server encodes it)
// must decode; every mutation below must be refused, never thrown.
import { describe, expect, it } from "vitest";
import { MAX_FRAME_CHARS, decodeFrame } from "./spectate-wire";
import { ROUND_ID_1, frameTexts, playEngineRound } from "./test/engine-rounds";

const round = playEngineRound(1e6, 11, 84 + 360 + 140);
const crashRound = playEngineRound(2.5, 11, 150);
const frames = [
  ...frameTexts(round, round.exit + 84 + 360 + 5),
  ...frameTexts(crashRound, crashRound.exit + 10),
];
/** The LAST frame of a phase (so its sequence is well past 1). */
const byPhase = (phase: string) =>
  JSON.parse(
    [...frames].reverse().find((f) => JSON.parse(f.text).state.round.phase === phase)!.text,
  );
const SEED = "f".repeat(8) + "0123456789abcdef".repeat(3) + "01234567";

const refused = (frame: unknown) => {
  const d = decodeFrame(typeof frame === "string" ? frame : JSON.stringify(frame));
  expect(d.ok).toBe(false);
  return d.ok ? "" : d.reason;
};

describe("spectate.update v0 decoder", () => {
  it("accepts every frame of a real round and preserves the 64-hex round id", () => {
    for (const f of frames) {
      const d = decodeFrame(f.text);
      expect(d.ok, f.text.slice(0, 200)).toBe(true);
      if (d.ok && d.frame.state.round) expect(d.frame.state.round.roundId).toBe(ROUND_ID_1);
    }
    expect(SEED).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses non-text, non-JSON, oversized and wrong-envelope frames without throwing", () => {
    expect(decodeFrame(new ArrayBuffer(8))).toEqual({ ok: false, reason: "not-text" });
    expect(decodeFrame(undefined).ok).toBe(false);
    expect(refused("{not json")).toBe("not-json");
    expect(refused("x".repeat(MAX_FRAME_CHARS + 1))).toBe("too-large");
    expect(refused("[]")).toBe("frame");
    expect(refused("null")).toBe("frame");
    const ok = byPhase("diving");
    expect(refused({ ...ok, t: "round.sync" })).toBe("frame-type");
    expect(refused({ ...ok, v: 1 })).toBe("frame-version");
    expect(refused({ ...ok, join: "yes" })).toBe("join");
    expect(refused({ ...ok, extra: 1 })).toBe("frame-keys");
    expect(
      refused(
        '{"__proto__":{"x":1},"t":"spectate.update","v":0,"join":false,"events":[],"state":null}',
      ),
    ).toBe("frame-keys");
  });

  it("secret isolation: a 64-hex value is accepted only as a round id", () => {
    const f = byPhase("crashed");
    expect(refused({ ...f, state: { ...f.state, state: SEED } })).toBe("scheduler-state");
    expect(
      refused({ ...f, state: { ...f.state, round: { ...f.state.round, reveal: SEED } } }),
    ).toBe("reveal");
    expect(refused({ ...f, state: { ...f.state, round: { ...f.state.round, seed: SEED } } })).toBe(
      "round-keys",
    );
    expect(refused({ ...f, state: { ...f.state, seed: SEED } })).toBe("state-keys");
    const ended = {
      seq: f.state.lastSeq + 1,
      tick: f.state.tick,
      type: "round.ended",
      round: 1,
      outcome: "crash",
      reveal: SEED,
    };
    expect(refused({ ...f, events: [ended], state: { ...f.state, lastSeq: ended.seq } })).toBe(
      "event-reveal",
    );
    const withSeed = { ...ended, reveal: "deferred", seed: SEED };
    expect(refused({ ...f, events: [withSeed], state: { ...f.state, lastSeq: ended.seq } })).toBe(
      "event-keys",
    );
    // A short hex run is also refused as a word (it could be part of a key).
    expect(refused({ ...f, state: { ...f.state, state: "deadbeefdeadbeef" } })).toBe(
      "scheduler-state",
    );
    // A non-hex or upper-case "round id" is refused.
    expect(
      refused({
        ...f,
        state: { ...f.state, round: { ...f.state.round, roundId: SEED.toUpperCase() } },
      }),
    ).toBe("round-id");
  });

  it("phase disclosure: no fact before its phase", () => {
    const d = byPhase("diving");
    const b = byPhase("betting");
    const c = byPhase("crashed") ?? null;
    const set = (f: { state: { round: object } }, patch: object) => ({
      ...f,
      state: { ...f.state, round: { ...f.state.round, ...patch } },
    });
    expect(refused(set(d, { crashAt: 3 }))).toBe("undisclosed-outcome");
    expect(refused(set(d, { jackpot: 3 }))).toBe("undisclosed-outcome");
    expect(refused(set(b, { crashAt: 3 }))).toBe("undisclosed-outcome");
    expect(refused(set(d, { chests: [1, 2, 3] }))).toBe("undisclosed-chests");
    expect(refused(set(byPhase("bonus"), { chests: [1, 2, 3] }))).toBe("undisclosed-chests");
    expect(refused(set(d, { phaseEndsAtTick: 999 }))).toBe("undisclosed-dive-end");
    expect(refused(set(b, { multiplier: 1 }))).toBe("betting-multiplier");
    expect(refused(set(d, { multiplier: 0.99 }))).toBe("multiplier");
    expect(refused(set(d, { multiplier: null }))).toBe("diving-multiplier");
    expect(refused(set(byPhase("impact"), { jackpot: null }))).toBe("jackpot-missing");
    if (c) expect(refused(set(c, { jackpot: 2 }))).toBe("undisclosed-jackpot");
  });

  it("types: integers, finite numbers, -0 and unknown phases", () => {
    const d = byPhase("diving");
    const set = (patch: object) => ({ ...d, state: { ...d.state, ...patch } });
    expect(refused(set({ tick: 1.5 }))).toBe("tick");
    expect(refused(set({ tick: "5" }))).toBe("tick");
    expect(refused(set({ lastSeq: -1 }))).toBe("last-seq");
    expect(
      refused(
        '{"t":"spectate.update","v":0,"join":false,"events":[],"state":{"state":"running","tick":-0,"lastSeq":0,"lastRound":0,"round":null,"halting":null,"halted":null}}',
      ),
    ).toBe("tick");
    expect(refused(set({ round: { ...d.state.round, phase: "jackpot" } }))).toBe("phase");
    expect(refused(set({ round: { ...d.state.round, number: 0 } }))).toBe("round-number");
    expect(refused(set({ halting: [] }))).toBe("halting");
  });

  it("events: allow-list, consecutive sequence, ending at the state's sequence and tick", () => {
    const f = byPhase("diving");
    const s = { ...f.state, lastSeq: f.state.lastSeq + 10 };
    const ev = (seq: number, extra: object = {}) => ({
      seq,
      tick: s.tick,
      type: "round.boost",
      round: 1,
      ...extra,
    });
    const frame = (events: object[], lastSeq = s.lastSeq) => ({
      ...f,
      events,
      state: { ...s, lastSeq },
    });
    expect(decodeFrame(JSON.stringify(frame([ev(s.lastSeq - 1), ev(s.lastSeq)]))).ok).toBe(true);
    expect(refused(frame([ev(s.lastSeq - 2), ev(s.lastSeq)]))).toBe("event-sequence");
    expect(refused(frame([ev(s.lastSeq - 1)]))).toBe("events-state-mismatch");
    expect(refused(frame([ev(s.lastSeq, { tick: s.tick + 1 })]))).toBe("event-after-state");
    expect(refused(frame([ev(s.lastSeq, { type: "bet.placed" })]))).toBe("event-type");
    expect(refused(frame([ev(s.lastSeq, { round: null })]))).toBe("event-round");
    expect(refused(frame([ev(s.lastSeq, { crashAt: 2 })]))).toBe("event-keys");
    expect(refused({ ...frame([ev(s.lastSeq)]), join: true })).toBe("join-events");
    expect(refused(frame(new Array(1025).fill(ev(1))))).toBe("events");
  });
});
