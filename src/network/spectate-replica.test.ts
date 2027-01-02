// OD-18.7: the spectator replica against the real, unmodified Classic engine. The replica receives
// only the public frames the server would send; on every tick its multiplier, boost and depth must
// equal the engine's, and its event sequence must be the engine's (outcome mapping verified).
import { describe, expect, it } from "vitest";
import { CHAIN_MAX_DEPTH } from "@/shared/world";
import { burstSeed, cosmeticWorld, pickupGrowth } from "./cosmetic-world";
import { SpectatorReplica, TICK, visualOffset } from "./spectate-replica";
import { decodeFrame } from "./spectate-wire";
import {
  ROUND_ID_1,
  ROUND_ID_2,
  endTick,
  frameTexts,
  playEngineRound,
  type EngineRound,
} from "./test/engine-rounds";
import { playCraftedRound } from "./test/v1-rounds";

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
        expect(rs.creatures).toHaveLength(0); // v0: no sea life (OD-5)
        expect(rep.diagnostics().seaLife).toBeNull();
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

  it("one, two and three goldfish on one tick: each boost is applied, as the engine does", () => {
    const r = playCraftedRound(1e6, [
      { after: 6, fish: 1 },
      { after: 12, fish: 2 },
      { after: 14, fish: 3 },
    ]);
    expect(new Set(r.boosts).size).toBe(3);
    expect(r.boosts).toHaveLength(6);
    const levels: number[] = [];
    const { rep } = replay(r, r.exit + 20, (t, rep) => {
      if (t === 0) return;
      const e = r.ticks[t - 1]!;
      const rs = rep.getRenderState();
      const shown = [t, rep.getPublicState().multiplier, rs.boost, rs.worldY];
      expect(shown).toEqual([t, e.multiplier, e.boost, e.worldY]);
      if (r.boosts.includes(t)) levels.push(rs.boost);
    });
    expect(levels).toEqual([0.8, 1, 1]);
    expect(rep.diagnostics()).toMatchObject({ exact: true, divergences: 0, maxSampleError: 0 });
  });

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

describe("the picture in protocol v1 (P8-6 visual synchronization)", () => {
  /** Frames from tick `from` on, as protocol v1 or v0, each drawn after it arrives. */
  function watch(
    r: EngineRound,
    { from = 0, to, v1, shift = 0 }: { from?: number; to: number; v1: boolean; shift?: number },
    onTick: (t: number, rep: SpectatorReplica) => void,
  ) {
    const rep = new SpectatorReplica();
    const frames = frameTexts(r, to).filter((f) => f.tick >= from);
    frames.forEach(({ tick, text }, i) => {
      const raw = JSON.parse(text);
      if (i === 0) Object.assign(raw, { join: true, events: [] });
      const f = decode(JSON.stringify(raw));
      const round = f.state.round!;
      // Another connection counts from elsewhere: move every tick of the frame.
      const moved = {
        ...f,
        events: f.events.map((e) => ({
          ...e,
          tick: e.tick + shift,
          ...("closesAtTick" in e ? { closesAtTick: e.closesAtTick + shift } : {}),
          ...("endsAtTick" in e ? { endsAtTick: e.endsAtTick + shift } : {}),
        })),
        state: {
          ...f.state,
          state: v1 ? "protocol-v1" : f.state.state,
          tick: f.state.tick + shift,
          round: {
            ...round,
            openedAtTick: round.openedAtTick + shift,
            bettingClosesAtTick: round.bettingClosesAtTick + shift,
            phaseStartTick: round.phaseStartTick + shift,
            phaseEndsAtTick: round.phaseEndsAtTick === null ? null : round.phaseEndsAtTick + shift,
          },
        },
      } as typeof f;
      rep.ingest(moved, (tick + shift) / 0.06, i === 0);
      rep.advance(1 / 60, at(tick + shift));
      onTick(tick, rep);
    });
  }

  it("the offset depends on the round id alone and stays in its range", () => {
    expect(visualOffset(ROUND_ID_1)).toBe(visualOffset(`${ROUND_ID_1}`));
    expect(visualOffset(ROUND_ID_1)).not.toBe(visualOffset(ROUND_ID_2));
    for (let i = 0; i < 2000; i++) {
      const o = visualOffset(i.toString(16).padStart(64, "0"));
      expect(Number.isInteger(o) && o >= 600 && o < 216_000).toBe(true);
    }
  });

  it("v1: offset + ticks since the opening, wherever the client counts from, one tick per tick", () => {
    const r = roundWithBoosts(2.75);
    const end = endTick(r);
    for (const [from, shift] of [
      [0, 0],
      [120, 7777],
      [r.exit + 10, 31],
    ] as const) {
      watch(r, { from, to: end + 40, v1: true, shift }, (t, rep) => {
        const [id, rel] = t < end ? [ROUND_ID_1, t] : [ROUND_ID_2, t - end];
        expect(rep.getRenderTime().animTime).toBe((visualOffset(id) + rel) * TICK);
      });
    }
  });

  it("v1: the chain breaks at the published crash tick, also for a client that joins later", () => {
    const r = roundWithBoosts(2.75);
    const startedAt = (visualOffset(ROUND_ID_1) + r.exit) * TICK;
    for (const from of [0, r.exit + 60]) {
      let crashed = 0;
      watch(r, { from, to: endTick(r) + 5, v1: true }, (t, rep) => {
        const s = rep.getRenderState();
        if (t < r.exit || t >= endTick(r)) return expect(s.chainSnap).toBeUndefined();
        crashed += 1;
        expect(s.chainSnap!.startedAt).toBe(startedAt);
        expect(s.chainSnap!.elapsed).toBeCloseTo((t - r.exit) * TICK, 9);
      });
      expect(crashed).toBe(endTick(r) - Math.max(from, r.exit));
    }
  });

  it("v1: betting opens at 1.00× without boost or depth, whether or not the last dive was seen", () => {
    const r = roundWithBoosts(2.75);
    const end = endTick(r);
    for (const from of [0, r.exit + 10, end + 20]) {
      watch(r, { from, to: end + 299, v1: true }, (t, rep) => {
        if (t < end) return;
        expect(rep.getPublicState()).toMatchObject({ phase: "idle", multiplier: 1, boost: 0 });
        expect(rep.getRenderState()).toMatchObject({ worldY: 0, depthRatio: 0, boost: 0 });
      });
    }
  });

  describe("sea life (phase 3)", () => {
    const pickups = (rep: SpectatorReplica) =>
      rep.getRenderState().creatures.filter((c) => c.kind === "goldfish");
    const decoration = (rep: SpectatorReplica) =>
      rep.getRenderState().creatures.filter((c) => c.kind !== "goldfish");

    it("the dive shows the round's decoration, unchanged to its end; betting shows none", () => {
      const r = roundWithBoosts(2.75);
      const end = endTick(r);
      const arrays = new Set<unknown>();
      watch(r, { to: end + 310, v1: true }, (t, rep) => {
        const s = rep.getRenderState();
        if (t < 300 || (t >= end && t < end + 300)) {
          expect(s.creatures).toHaveLength(0);
          return expect(rep.diagnostics().seaLife).toBeNull();
        }
        arrays.add(s.creatures);
        const id = t < end ? ROUND_ID_1 : ROUND_ID_2;
        expect(decoration(rep)).toEqual(cosmeticWorld(id));
        expect(rep.diagnostics().seaLife!.decorative).toBe(cosmeticWorld(id).length);
      });
      // One array per round: nothing is made per frame.
      expect(arrays.size).toBe(2);
    });

    it("two rounds with one id and different outcomes, boosts and worlds: the same decoration", () => {
      const [a, b] = [roundWithBoosts(2.75), playEngineRound(1e6, 51)];
      expect(a.boosts.slice(0, 2)).not.toEqual(b.boosts.slice(0, 2));
      const seen = new Map<number, unknown>();
      watch(a, { to: a.exit + 100, v1: true }, (t, rep) => void seen.set(t, decoration(rep)));
      watch(b, { to: a.exit + 100, v1: true }, (t, rep) => {
        expect(decoration(rep)).toEqual(seen.get(t));
      });
    });

    it("the goldfish are the published boosts up to the drawn tick, no more, each on its tick", () => {
      const crafted = playCraftedRound(1e6, [
        { after: 6, fish: 1 },
        { after: 12, fish: 2 },
        { after: 14, fish: 3 },
      ]);
      for (const r of [crafted, roundWithBoosts(2.75), playEngineRound(1e6, 51)]) {
        watch(r, { to: r.exit, v1: true }, (t, rep) => {
          const fish = pickups(rep);
          const due = r.boosts.filter((b) => b <= t);
          expect([t, fish.length]).toEqual([t, due.length]);
          expect(rep.diagnostics().seaLife?.pickups ?? 0).toBe(due.length);
          fish.forEach((f, i) => {
            // 28 px ahead of the anchor at the boost's own tick, and it stays there in the world.
            expect(f.worldY).toBe(r.ticks[due[i]! - 1]!.worldY + 220 + 28);
            expect(f.consumed).toBe(true);
            expect(f.size / pickupGrowth(t - due[i]!)).toBeGreaterThanOrEqual(0.8 - 1e-9);
          });
          // Beside each other, never on top of each other.
          expect(new Set(fish.map((f) => `${f.worldY} ${f.x}`)).size).toBe(fish.length);
        });
      }
    });

    it("changes nothing but the picture: multiplier, boost, depth and events equal v0's", () => {
      const r = playEngineRound(1e6, 51);
      const values = (v1: boolean) => {
        const out: unknown[] = [];
        watch(r, { to: r.exit + 20, v1 }, (t, rep) => {
          const [s, p] = [rep.getRenderState(), rep.getPublicState()];
          out.push([t, p.multiplier, p.phase, s.boost, s.worldY, s.depthRatio]);
        });
        return out;
      };
      expect(values(true)).toEqual(values(false));
    });
  });

  it("the opening's fade and the jackpot burst run from their published ticks (phase 4)", () => {
    const r = playEngineRound(1e6, 51);
    const end = endTick(r);
    const openings: number[] = [];
    watch(r, { to: end + 40, v1: true }, (t, rep) => {
      const s = rep.getRenderState();
      const open = t < 300 ? 0 : t >= end ? end : null;
      if (open === null) {
        expect("reset" in s).toBe(false);
      } else {
        expect([t, s.reset?.elapsed]).toEqual([t, (t - open) * TICK]);
        if (t === open) openings.push(t);
      }
      const due = t >= r.exit && t < end;
      expect([t, s.shipImpact !== null]).toEqual([t, due]);
      if (due) {
        const id = rep.diagnostics().roundId!;
        expect(s.shipImpact).toEqual({
          elapsed: (t - r.exit) * TICK,
          burstSeed: burstSeed(id, t - r.exit),
        });
      }
    });
    expect(openings).toContain(end);
    watch(r, { to: end + 40, v1: false }, (_t, rep) => {
      const s = rep.getRenderState();
      expect("reset" in s).toBe(false);
      if (s.shipImpact !== null) expect(Object.keys(s.shipImpact)).toEqual(["elapsed"]);
    });
    // Before this client knows any round there is no opening to fade from.
    expect(new SpectatorReplica().getRenderState()).not.toHaveProperty("reset");
  });

  it("v0 is unchanged: the server's tick is the clock, the renderer times the break, betting keeps the last values", () => {
    const r = roundWithBoosts(2.75);
    const end = endTick(r);
    watch(r, { to: end + 40, v1: false }, (t, rep) => {
      expect(rep.getRenderTime().animTime).toBe(t * TICK);
      expect("chainSnap" in rep.getRenderState()).toBe(false);
      if (t >= end) {
        expect(rep.getPublicState().multiplier).toBe(r.crashAt);
        expect(rep.getRenderState().worldY).toBe(r.ticks[r.exit - 1]!.worldY);
      }
    });
  });
});
