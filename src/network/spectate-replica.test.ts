// OD-18.7: the spectator replica against the real, unmodified Classic engine. The replica receives
// only the public frames the server would send; on every tick its multiplier, boost and depth must
// equal the engine's, and its event sequence must be the engine's (outcome mapping verified).
import { describe, expect, it } from "vitest";
import { CHAIN_MAX_DEPTH } from "@/shared/world";
import { SpectatorReplica } from "./spectate-replica";
import { decodeFrame } from "./spectate-wire";
import {
  ROUND_ID_1,
  ROUND_ID_2,
  endTick,
  frameTexts,
  playEngineRound,
  type EngineRound,
} from "./test/engine-rounds";

/** Wall time (ms) at which the replica's target tick is exactly `t` (offset 0 clock). */
const at = (t: number) => (t + 9.5) / 0.06;

function decode(text: string) {
  const d = decodeFrame(text);
  if (!d.ok) throw new Error(`fixture refused: ${d.reason}`);
  return d.frame;
}

/** Feeds tick by tick (frame t received at tick t's wall time), renders tick t after each. */
function replay(r: EngineRound, last: number, onTick: (t: number, rep: SpectatorReplica) => void) {
  const rep = new SpectatorReplica();
  const log: { tick: number; name: string; payload: unknown }[] = [];
  const names = [
    "bettingOpened",
    "diveStarted",
    "crashed",
    "shipImpact",
    "chestsRevealed",
    "roundEnded",
    "stateChanged",
  ] as const;
  let now = 0;
  for (const n of names) rep.events.on(n, (payload) => log.push({ tick: now, name: n, payload }));
  let first = true;
  for (const { tick, text } of frameTexts(r, last)) {
    rep.ingest(decode(text), tick / 0.06, first);
    first = false;
    now = tick;
    rep.advance(1 / 60, at(tick));
    onTick(tick, rep);
  }
  return { rep, log };
}

/** Finds world seeds whose round has at least one goldfish boost. */
function roundWithBoosts(crashAt: number): EngineRound {
  for (let seed = 1; seed < 400; seed++) {
    const r = playEngineRound(crashAt, seed);
    if (r.boosts.length >= 2) return r;
  }
  throw new Error("no seed with boosts");
}

describe("spectator replica = real engine, from public facts only", () => {
  for (const [label, crashAt] of [
    ["crash round", 2.75],
    ["floor round", 1e6],
  ] as const) {
    it(`${label}: identical multiplier, boost and depth on every tick`, () => {
      const r = roundWithBoosts(crashAt);
      expect(r.outcome).toBe(crashAt > 1000 ? "floor" : "crash");
      expect(r.boosts.length).toBeGreaterThanOrEqual(2);
      const last = r.exit + 40;
      const { rep } = replay(r, last, (t, rep) => {
        if (t === 0) return;
        const e = r.ticks[t - 1]!;
        const rs = rep.getRenderState();
        const ps = rep.getPublicState();
        expect(rep.diagnostics().renderedTick).toBe(t);
        expect(ps.multiplier).toBe(e.multiplier);
        expect(rs.worldY).toBe(e.worldY);
        expect(rs.boost).toBe(e.boost);
        expect(ps.phase).toBe(
          {
            betting: "idle",
            diving: "diving",
            crashed: "crashed",
            impact: "cashed",
            bonus: "bonus",
          }[e.state],
        );
        expect(rs.creatures).toHaveLength(0); // OD-5: no world stream
      });
      const d = rep.diagnostics();
      expect(d.exact).toBe(true);
      expect(d.divergences).toBe(0);
      expect(d.samplesChecked).toBe(r.exit - 301);
      expect(d.maxSampleError).toBe(0);
      expect(d.roundId).toBe(ROUND_ID_1);
      if (r.outcome === "floor")
        expect(rep.getRenderState().worldY).toBeGreaterThanOrEqual(CHAIN_MAX_DEPTH);
    });
  }

  it("crash round: the event sequence equals the engine's, tick for tick, through the next opening", () => {
    const r = roundWithBoosts(2.75);
    const end = endTick(r);
    const { log } = replay(r, end + 5, () => {});
    // The engine (no participant) ends a crash round after the same 144-tick banner as the server.
    const engine = r.events.filter((e) => e.tick > 0 && e.tick <= Math.min(end, r.exit + 160));
    const replica = log.filter((e) => e.tick > 0 && e.tick <= Math.min(end, r.exit + 160));
    expect(replica.map((e) => [e.tick, e.name])).toEqual(engine.map((e) => [e.tick, e.name]));
    const ended = log.find((e) => e.name === "roundEnded")!;
    expect(ended.payload).toEqual({ roundId: 1, outcome: "crashed" });
    expect(log.find((e) => e.name === "bettingOpened" && e.tick === end)!.payload).toEqual({
      roundId: 2,
    });
  });

  it("outcome contract: the engine reaches roundEnded 'jackpot' only via seaFloor → impact; the server's floor maps to it", () => {
    const floor = playEngineRound(1e6, 7, 84 + 132 + 5);
    const names = floor.events.filter((e) => e.tick > 300).map((e) => e.name);
    expect(names.indexOf("shipImpact")).toBeGreaterThanOrEqual(0);
    expect(names.indexOf("shipImpact")).toBeLessThan(names.indexOf("roundEnded"));
    expect(floor.events.find((e) => e.name === "roundEnded")!.payload).toEqual({
      roundId: 1,
      outcome: "jackpot",
    });
    expect(floor.events.some((e) => e.name === "crashed")).toBe(false);
    const crash = playEngineRound(2, 7, 150);
    expect(crash.events.find((e) => e.name === "roundEnded")!.payload).toEqual({
      roundId: 1,
      outcome: "crashed",
    });
    expect(crash.events.some((e) => e.name === "shipImpact")).toBe(false);

    const { log } = replay(floor, endTick(floor) + 2, () => {});
    expect(log.find((e) => e.name === "roundEnded")!.payload).toEqual({
      roundId: 1,
      outcome: "jackpot",
    });
    expect(log.filter((e) => e.name === "shipImpact").map((e) => e.tick)).toEqual([floor.exit]);
    // Chests: the server discloses them at the end of the pick window, never earlier.
    const chests = log.find((e) => e.name === "chestsRevealed")!;
    expect(chests.tick).toBe(floor.exit + 84 + 360);
  });

  it("never renders past the last disclosed tick and never discloses a crash early", () => {
    const r = roundWithBoosts(2.75);
    const rep = new SpectatorReplica();
    const frames = frameTexts(r, r.exit - 1);
    frames.forEach(({ tick, text }, i) => rep.ingest(decode(text), tick / 0.06, i === 0));
    rep.advance(0.016, at(r.exit + 500)); // the wall clock runs far ahead of the server
    expect(rep.diagnostics().renderedTick).toBe(r.exit - 1);
    expect(rep.getPublicState().phase).toBe("diving");
    expect(rep.getPublicState().multiplier).toBeLessThan(r.crashAt);
  });

  it("never moves backwards when the clock estimate falls", () => {
    const r = roundWithBoosts(2.75);
    const rep = new SpectatorReplica();
    for (const { tick, text } of frameTexts(r, 400))
      rep.ingest(decode(text), tick / 0.06, tick === 0);
    rep.advance(0.016, at(390));
    rep.advance(0.016, at(350));
    expect(rep.diagnostics().renderedTick).toBe(390);
  });

  it("mid-dive join: approximate depth, server multipliers, transitions at the disclosed ticks", () => {
    const r = roundWithBoosts(1e6);
    // Joins after the first boost: at least one boost of the dive is unknown to the replica.
    const join = r.boosts[0]! + 20;
    expect(join).toBeLessThan(r.exit - 30);
    const rep = new SpectatorReplica();
    const frames = frameTexts(r, r.exit + 90).filter((f) => f.tick >= join);
    frames.forEach(({ tick, text }, i) => {
      const raw = JSON.parse(text);
      if (i === 0) {
        raw.join = true;
        raw.events = [];
      }
      rep.ingest(decode(JSON.stringify(raw)), tick / 0.06, i === 0);
      rep.advance(1 / 60, at(tick));
      const e = r.ticks[tick - 1]!;
      if (tick < r.exit) {
        expect(rep.getPublicState().multiplier).toBe(e.multiplier); // adopted from the server
        expect(rep.getRenderState().worldY).toBeLessThan(CHAIN_MAX_DEPTH);
        expect(rep.getPublicState().phase).toBe("diving");
      }
      if (tick === r.exit) {
        expect(rep.getPublicState().phase).toBe("cashed");
        expect(rep.getPublicState().multiplier).toBe(25.5);
        expect(rep.getRenderState().worldY).toBeGreaterThanOrEqual(CHAIN_MAX_DEPTH);
      }
      if (tick === r.exit + 84) expect(rep.getPublicState().phase).toBe("bonus");
    });
    expect(rep.diagnostics().exact).toBe(false);
    expect(rep.diagnostics().roundId).toBe(ROUND_ID_1);
  });

  it("join during a crash banner: shows the crash, then follows the next round", () => {
    const r = roundWithBoosts(2.75);
    const end = endTick(r);
    const rep = new SpectatorReplica();
    const frames = frameTexts(r, end + 320).filter((f) => f.tick >= r.exit + 10);
    let opened: unknown = null;
    rep.events.on("bettingOpened", (p) => (opened = p));
    frames.forEach(({ tick, text }, i) => {
      const raw = JSON.parse(text);
      if (i === 0) Object.assign(raw, { join: true, events: [] });
      rep.ingest(decode(JSON.stringify(raw)), tick / 0.06, i === 0);
      rep.advance(1 / 60, at(tick));
      if (tick === r.exit + 10) {
        expect(rep.getPublicState().phase).toBe("crashed");
        expect(rep.getPublicState().multiplier).toBe(r.crashAt);
      }
    });
    expect(opened).toEqual({ roundId: 2 });
    expect(rep.diagnostics().roundId).toBe(ROUND_ID_2);
    expect(rep.getPublicState().phase).toBe("diving");
  });

  it("a reconnect to another server run (tick behind) resets the replica and follows the new run", () => {
    const r = roundWithBoosts(2.75);
    const rep = new SpectatorReplica();
    const frames = frameTexts(r, 900);
    frames.forEach(({ tick, text }, i) => {
      rep.ingest(decode(text), tick / 0.06, i === 0);
      rep.advance(1 / 60, at(tick));
    });
    expect(rep.diagnostics().renderedTick).toBe(900);
    // The server restarts: its clock begins again; the client reconnects (resync) 20 s later.
    const later = 20_000;
    frames.slice(0, 361).forEach(({ tick, text }, i) => {
      rep.ingest(decode(text), later + tick / 0.06, i === 0);
      rep.advance(1 / 60, later + at(tick));
    });
    expect(rep.diagnostics().resets).toBe(1);
    expect(rep.diagnostics().renderedTick).toBe(360);
    expect(rep.getPublicState().multiplier).toBe(r.ticks[359]!.multiplier);
    expect(rep.diagnostics().exact).toBe(true);
  });

  it("a server sample that disagrees with the replica is counted and adopted", () => {
    const r = roundWithBoosts(2.75);
    const rep = new SpectatorReplica();
    frameTexts(r, 450).forEach(({ tick, text }) => {
      const raw = JSON.parse(text);
      if (tick === 420) raw.state.round.multiplier = raw.state.round.multiplier * 1.01;
      rep.ingest(decode(JSON.stringify(raw)), tick / 0.06, tick === 0);
      rep.advance(1 / 60, at(tick));
      if (tick === 420) expect(rep.getPublicState().multiplier).toBe(raw.state.round.multiplier);
    });
    expect(rep.diagnostics().divergences).toBe(1);
    expect(rep.diagnostics().exact).toBe(false);
  });
});
