// P8-6: the protocol v1 timeline adapter in front of the unchanged replica, against the real Classic
// engine. Frames come at the server's cadence (every 6 ticks); the picture is checked on every tick.
import { beforeAll, describe, expect, it } from "vitest";
import type { EngineEventMap } from "@/engine";
import {
  BOOST_SPEED_FACTOR,
  COLLISION_DY_PX,
  CREATURE_SPAWN_EVERY,
  DIVE_SPAWN_DEPTH_PX,
  SPAWN_AHEAD_PX,
  SPAWN_JITTER_PX,
} from "@/engine/domain/tuning";
import { MAX_BOOST_TICKS, MAX_BOOSTS_PER_TICK } from "@/protocol";
import { ANCHOR_WORLD_OFFSET_PX, CHAIN_MAX_DEPTH } from "@/shared/world";
import { SpectatorReplica } from "./spectate-replica";
import { endTick, playEngineRound, type EngineRound } from "./test/engine-rounds";
import {
  decodedResults,
  decodedSnapshot,
  FRAME_TICKS,
  messagesBetween,
  playCraftedRound,
  resultsAt,
  script,
  ServerPeer,
  serverMs,
  snapshotAt,
  type Script,
} from "./test/v1-rounds";
import { V1Connection } from "./v1-connection";
import { V1Timeline, type RoundMessage } from "./v1-timeline";

const NAMES = [
  "bettingOpened",
  "diveStarted",
  "crashed",
  "shipImpact",
  "chestsRevealed",
  "roundEnded",
] as const satisfies readonly (keyof EngineEventMap)[];
const SHOWN = {
  betting: "idle",
  diving: "diving",
  crashed: "crashed",
  impact: "cashed",
  bonus: "bonus",
} as const;
/** The server's phase → what the screen may show. */
const SHOWN_V1: Record<string, string> = { ...SHOWN, reveal: "bonus" };

/** A client whose wall clock runs with the server's tick `t` (no delay). */
function client() {
  const replica = new SpectatorReplica();
  const timeline = new V1Timeline((f, at, resync) => replica.ingest(f, at, resync));
  const log: { name: string; payload: unknown }[] = [];
  for (const name of NAMES) replica.events.on(name, (payload) => log.push({ name, payload }));
  const ms = (t: number) => t / 0.06;
  const receive = (s: Script, from: number, to: number) => {
    for (const m of messagesBetween(s, from, to)) {
      const refused = timeline.message(
        { ...m, ts: serverMs(to) } as unknown as RoundMessage,
        ms(to),
      );
      expect(refused, `${m.t} at ${to}`).toBeNull();
    }
  };
  const join = (s: Script, t: number, fresh = true, contiguous = false, legacy = false) => {
    const snapshot = snapshotAt(s, t, legacy);
    return timeline.snapshot(snapshot && decodedSnapshot(snapshot), ms(t), { fresh, contiguous });
  };
  const draw = (t: number) => {
    const now = ms(t + 0.5);
    timeline.pump(now);
    replica.advance(1 / 60, now);
  };
  /** Receives and draws from the frame after `from` up to `to`, tick by tick. */
  const run = (s: Script, from: number, to: number, each: (t: number) => void = () => {}) => {
    for (let t = from + 1; t <= to; t++) {
      if (t % FRAME_TICKS === 0) receive(s, t - FRAME_TICKS, t);
      draw(t);
      each(t);
    }
  };
  return { replica, timeline, log, receive, join, draw, run };
}

let crash: EngineRound;
let floor: EngineRound;
let both: Script;
beforeAll(() => {
  const withBoosts = (crashAt: number, least: number) => {
    for (let seed = 1; seed < 400; seed++) {
      const r = playEngineRound(crashAt, seed, 600);
      // Well inside the dive: the recording also runs into the engine's next round.
      if (r.boosts.filter((b) => b < r.exit - 120).length >= least) return r;
    }
    throw new Error("no seed with boosts");
  };
  crash = withBoosts(2.75, 2);
  floor = withBoosts(1e6, 3);
  both = script([crash, floor, crash]);
});

describe("complete rounds equal the engine on every tick", () => {
  it("multiplier, boost and depth, through a crash round, a floor round and the next crash", () => {
    const c = client();
    c.receive(both, -1, 0);
    let compared = 0;
    const seen = new Set<number>();
    c.run(both, 0, both.last, () => {
      const d = c.replica.diagnostics();
      const g = d.renderedTick!;
      const p = both.rounds.find(
        (x) => g > x.openedAt && g < x.openedAt + Math.min(endTick(x.round), x.round.ticks.length),
      );
      if (p === undefined) return;
      const rel = g - p.openedAt;
      // The engine keeps the last picture through betting; its first round has none before it.
      if (rel < 300) return;
      const e = p.round.ticks[rel - 1]!;
      const rs = c.replica.getRenderState();
      const ps = c.replica.getPublicState();
      expect(ps.roundId).toBe(p.number);
      // Without a bet the engine leaves the bonus earlier than the server's fixed timeline.
      if (p.round.outcome === "floor" && rel >= p.round.exit + 84) return;
      expect([g, ps.multiplier, rs.boost, rs.worldY, ps.phase]).toEqual([
        g,
        e.multiplier,
        e.boost,
        e.worldY,
        SHOWN[e.state as keyof typeof SHOWN],
      ]);
      compared += 1;
      seen.add(g);
    });
    const applicable = both.rounds.reduce((n, p) => {
      const last = p.round.outcome === "crash" ? endTick(p.round) : p.round.exit + 84;
      return n + last - 300;
    }, 0);
    // All of them but the last few ticks, which the playout delay leaves undrawn at the end.
    expect(compared).toBe(seen.size);
    expect(compared).toBeGreaterThan(applicable - 20);
    const d = c.replica.diagnostics();
    expect([d.exact, d.divergences, d.maxSampleError, d.resets]).toEqual([true, 0, 0, 0]);
    expect(d.samplesChecked).toBeGreaterThan(100);
    expect(c.log.map((e) => e.name)).toEqual([
      "bettingOpened",
      "diveStarted",
      "crashed",
      "roundEnded",
      "bettingOpened",
      "diveStarted",
      "shipImpact",
      "chestsRevealed",
      "roundEnded",
      "bettingOpened",
      "diveStarted",
      "crashed",
    ]);
  });
});

describe("nothing is drawn before it is published", () => {
  it("at every server frame: if the server falls silent there, the picture stays in that phase", () => {
    const s = script([crash, floor]);
    const c = client();
    c.receive(s, -1, 0);
    for (let t = 0; t <= s.last; t += FRAME_TICKS) {
      if (t > 0) c.receive(s, t - FRAME_TICKS, t);
      const published = snapshotAt(s, t)!;
      // A probe client with the same knowledge whose clock runs on for 100 s.
      const probe = client();
      expect(probe.join(s, t)).toBeNull();
      probe.draw(t + 6000);
      probe.draw(t + 6001);
      const shown = probe.replica.getPublicState();
      expect([t, shown.phase]).toEqual([t, SHOWN_V1[published.phase]]);
      expect(shown.roundId).toBe(Number(published.roundNumber));
      expect(shown.chests !== null).toBe(published.phase === "reveal");
      // A fresh client opens its round on tick 0: exactly the last tick before the next transition.
      const p = s.rounds.find((x) => x.id === published.roundId)!;
      expect([t, probe.replica.diagnostics().renderedTick]).toEqual([
        t,
        {
          betting: 299,
          diving: t - p.openedAt,
          crashed: endTick(p.round) - 1,
          impact: p.round.exit + 84 - 1,
          bonus: p.round.exit + 84 + 360 - 1,
          reveal: endTick(p.round) - 1,
        }[published.phase],
      ]);
      if (published.phase === "diving") {
        expect(shown.multiplier).toBe(Number(published.dive!.multiplier));
      }
    }
    // The long-lived client too: it has drawn nothing yet and its clock jumps 100 s ahead.
    c.draw(s.last + 6000);
    expect(c.replica.diagnostics().renderedTick).toBe(s.rounds[1]!.openedAt + endTick(floor) - 1);
    expect(c.replica.getPublicState().phase).toBe("bonus");
  });

  it("the countdown runs during the silent betting window and stops one tick before the dive", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.draw(100);
    const first = c.replica.getPublicState().countdownSeconds;
    c.draw(200);
    expect(first - c.replica.getPublicState().countdownSeconds).toBeCloseTo(100 / 60, 6);
    c.draw(5000);
    expect(c.replica.diagnostics().renderedTick).toBe(299);
    expect(c.replica.getPublicState().phase).toBe("idle");
    expect(c.timeline.view().phase).toBe("betting");
  });
});

describe("joining", () => {
  it("in every phase, at every server frame: right round and phase, next round exact", () => {
    const s = script([crash, floor, crash]);
    const until = s.rounds[2]!.openedAt;
    const joined = new Set<string>();
    for (let t = 0; t < until; t += FRAME_TICKS * 7) {
      const c = client();
      expect(c.join(s, t)).toBeNull();
      const snapshot = snapshotAt(s, t)!;
      joined.add(snapshot.phase);
      const view = c.timeline.view();
      expect([view.phase, view.roundId]).toEqual([snapshot.phase, snapshot.roundId]);
      const here = s.rounds.find((p) => p.id === snapshot.roundId)!;
      const next = s.rounds[s.rounds.indexOf(here) + 1]!;
      c.run(s, t, t + 12);
      expect(c.replica.diagnostics().exact, `${t} ${snapshot.phase}`).toBe(true);
      if (snapshot.phase === "crashed") {
        expect(c.replica.getPublicState().multiplier).toBe(crash.crashAt);
        // Played only if the crash is younger than the playout delay: then every client is there.
        const age = t - here.openedAt - crash.exit;
        expect(c.log.filter((e) => e.name === "crashed")).toHaveLength(age < 9 ? 1 : 0);
      }
      // Into the next round's dive: exact again, whatever this one was.
      const into = Math.ceil((next.openedAt + 420) / FRAME_TICKS) * FRAME_TICKS;
      for (let u = t + 12; u < into; u += FRAME_TICKS) c.receive(s, u, u + FRAME_TICKS);
      c.draw(into);
      const d = c.replica.diagnostics();
      expect([d.roundId, d.exact, d.divergences]).toEqual([next.id, true, 0]);
      const e = next.round.ticks[d.renderedTick! - snapshotOrigin(c, next) - 1]!;
      expect(c.replica.getPublicState().multiplier).toBe(e.multiplier);
      expect(c.replica.getRenderState().worldY).toBe(e.worldY);
    }
    expect([...joined].sort()).toEqual(
      ["betting", "bonus", "crashed", "diving", "impact", "reveal"].sort(),
    );
  }, 60_000);

  /** The client counts ticks from its own origin: the opening of `p` on its count. */
  function snapshotOrigin(c: ReturnType<typeof client>, p: { openedAt: number }): number {
    const offset = Math.round(c.replica.serverTickAt(0)!);
    return p.openedAt + offset;
  }

  it("without the list, mid-dive: the server's samples are shown as they are, the rest stays approximate to the end", () => {
    const s = script([floor, crash]);
    const c = client();
    const t = Math.ceil((floor.boosts[0]! + 10) / 6) * 6;
    c.join(s, t, true, false, true);
    c.run(s, t, Math.floor(floor.exit / 6) * 6, () => {
      expect(c.replica.diagnostics().exact).toBe(false);
      expect(c.replica.getRenderState().worldY).toBeLessThan(CHAIN_MAX_DEPTH);
      expect(c.timeline.view()).toMatchObject({ boost: "unavailable", depth: "unavailable" });
    });
  });

  it("without a live round: nothing is invented until an opening comes", () => {
    const c = client();
    expect(c.timeline.snapshot(null, 0, { fresh: true, contiguous: false })).toBeNull();
    c.draw(500);
    expect(c.timeline.view()).toMatchObject({ phase: "none", roundId: null, previous: null });
    expect(c.replica.diagnostics().renderedTick).toBeNull();
    expect(c.timeline.dueAt()).toBeNull();
    c.receive(both, -1, 0);
    expect(c.timeline.view().phase).toBe("betting");
  });
});

describe("published boosts in the snapshot (P8-6 phase 2)", () => {
  const frameAt = (t: number) => Math.ceil(t / FRAME_TICKS) * FRAME_TICKS;

  /** The drawn tick against the engine's (the client's first round opens on its tick 0). */
  function sameAsEngine(c: ReturnType<typeof client>, r: EngineRound, shift = 0) {
    const d = c.replica.diagnostics();
    const rel = d.renderedTick! - shift;
    if (rel < 301 || rel >= r.exit + 84) return 0;
    const e = r.ticks[rel - 1]!;
    const rs = c.replica.getRenderState();
    const shown = [rel, c.replica.getPublicState().multiplier, rs.boost, rs.worldY, d.exact];
    expect(shown).toEqual([rel, e.multiplier, e.boost, e.worldY, true]);
    return 1;
  }

  it("a join at every server frame of a dive equals the engine from its first picture", () => {
    for (const r of [crash, floor]) {
      const s = script([r, crash]);
      let compared = 0;
      for (let t = 300; t < r.exit + 84; t += FRAME_TICKS) {
        const c = client();
        expect(c.join(s, t)).toBeNull();
        // The first picture is drawn at once, before any further message.
        c.draw(t);
        expect(c.replica.diagnostics().renderedTick).toBe(t - 9);
        compared += sameAsEngine(c, r);
        // Live boosts, samples and the ending follow: none is applied twice or missed.
        c.run(s, t, t + 48, () => void (compared += sameAsEngine(c, r)));
        expect(c.replica.diagnostics()).toMatchObject({ divergences: 0, resets: 0 });
      }
      expect(compared).toBeGreaterThan(r.exit * 4);
    }
  }, 60_000);

  it("a cut across boosts: the missed ones are added once, without a reset or an event", () => {
    const [b0, , b2] = floor.boosts as [number, number, number];
    const s = script([floor, crash]);
    for (const fresh of [true, false]) {
      const c = client();
      c.receive(s, -1, 0);
      c.run(s, 0, frameAt(b0 + 1));
      const before = c.log.length;
      const t = frameAt(b2 + 3);
      expect(c.join(s, t, fresh)).toBeNull();
      let n = 0;
      c.run(s, t, frameAt(floor.exit) - 6, () => void (n += sameAsEngine(c, floor)));
      expect(n).toBeGreaterThan(20);
      expect(c.log.slice(before)).toEqual([]);
      // The same list again, as a probe brings it, changes nothing.
      expect(c.join(s, frameAt(floor.exit) - 6, false, true)).toBeNull();
      c.run(s, frameAt(floor.exit) - 6, frameAt(floor.exit) + 60, () => sameAsEngine(c, floor));
      const d = c.replica.diagnostics();
      expect([d.exact, d.divergences, d.resets]).toEqual([true, 0, 0]);
      expect(c.log.slice(before).map((e) => e.name)).toEqual(["shipImpact"]);
    }
  });

  it("an approximate round becomes exact with the first list, by starting the round again", () => {
    const s = script([floor, crash]);
    const c = client();
    const t = frameAt(floor.boosts[1]! + 9);
    c.join(s, t, true, false, true);
    c.run(s, t, t + 30);
    expect(c.replica.diagnostics().exact).toBe(false);
    const before = c.log.length;
    expect(c.join(s, t + 30)).toBeNull();
    c.run(s, t + 30, t + 90, () => sameAsEngine(c, floor));
    expect(c.replica.diagnostics()).toMatchObject({ exact: true, divergences: 0, resets: 1 });
    expect(c.log.slice(before)).toEqual([]);
  });

  it("a join during the crash or the impact is as far into it as the server", () => {
    for (const r of [crash, floor]) {
      const s = script([r, crash]);
      const until = r.outcome === "crash" ? endTick(r) : r.exit + 84;
      let joins = 0;
      for (let t = frameAt(r.exit + 9); t < until; t += FRAME_TICKS) {
        const c = client();
        c.join(s, t);
        c.draw(t);
        const rel = t - 9;
        expect(c.replica.diagnostics()).toMatchObject({ renderedTick: rel, exact: true });
        const rs = c.replica.getRenderState();
        expect(rs.worldY).toBe(r.ticks[r.exit - 1]!.worldY);
        if (r.outcome === "crash") {
          expect(rs.chainSnap!.elapsed).toBeCloseTo((rel - r.exit) / 60, 9);
        } else {
          expect(rs.shipImpact!.elapsed).toBeCloseTo((rel - r.exit) / 60, 9);
        }
        c.run(s, t, t + 12);
        // Old news makes no sound and no splash.
        expect(c.log.filter((e) => e.name === "crashed" || e.name === "shipImpact")).toEqual([]);
        joins += 1;
      }
      expect(joins).toBeGreaterThan(10);
    }
  });

  it("server times that cannot be right never lead past the phase or before the ending", () => {
    const t = frameAt(crash.exit + 30);
    for (const off of [-1e9, -500, 1e9]) {
      const c = client();
      const s = snapshotAt(both, t)!;
      s.serverTimeMs = String(Math.max(0, Number(s.serverTimeMs) + off));
      c.timeline.snapshot(decodedSnapshot(s), t / 0.06, { fresh: true, contiguous: false });
      c.draw(t);
      const at = c.replica.diagnostics().renderedTick!;
      expect(at).toBeGreaterThanOrEqual(crash.exit - 9);
      expect(at).toBeLessThan(endTick(crash));
    }
  });

  it("refuses a list that contradicts what was received, and keeps its state", () => {
    const s = script([floor, crash]);
    const t = frameAt(floor.boosts[1]! + 9);
    const c = client();
    c.receive(s, -1, 0);
    c.run(s, 0, t);
    const view = c.timeline.view();
    const real = snapshotAt(s, t)!.dive!.boostTicks!;
    const offer = (boostTicks: number[], fresh = false) => {
      const x = snapshotAt(s, t)!;
      x.dive!.boostTicks = boostTicks;
      return c.timeline.snapshot(decodedSnapshot(x), t / 0.06, { fresh, contiguous: false });
    };
    expect(offer(real.slice(1))).toBe("boosts-changed");
    expect(offer([])).toBe("boosts-changed");
    expect(offer([...real, real.at(-1)! + 1])).toBe("boosts-changed");
    expect(c.timeline.view()).toEqual(view);
    expect(offer(real)).toBeNull();
    c.run(s, t, t + 30, () => sameAsEngine(c, floor));
    // On a new connection it is another run of the server.
    expect(offer([], true)).toBeNull();
    expect(c.replica.diagnostics().resets).toBe(1);
  });

  it("a list that does not fit the published multiplier does not stay exact", () => {
    const t = frameAt(floor.boosts[1]! + 9);
    const s = script([floor, crash]);
    const c = client();
    const x = snapshotAt(s, t)!;
    x.dive!.boostTicks = [];
    c.timeline.snapshot(decodedSnapshot(x), t / 0.06, { fresh: true, contiguous: false });
    c.run(s, t, t + 24);
    expect(c.replica.diagnostics().exact).toBe(false);
  });

  describe("several boosts on one tick", () => {
    /** One, two and three goldfish on one tick, then a real round whose world has a pair. */
    let many: EngineRound;
    let pair: EngineRound;
    let s: Script;
    beforeAll(() => {
      many = playCraftedRound(1e6, [
        { after: 6, fish: 1 },
        { after: 12, fish: 2 },
        { after: 14, fish: 3 },
      ]);
      pair = playEngineRound(1e6, 51);
      s = script([many, pair, crash]);
    });
    const counts = (r: EngineRound) => {
      const n = new Map<number, number>();
      for (const b of r.boosts) if (b <= r.exit) n.set(b, (n.get(b) ?? 0) + 1);
      return [...n.values()];
    };
    const boost = (round: number, tick: number) =>
      ({
        ...{ v: 1, seq: 1, ts: serverMs(tick), t: "round.boost" },
        p: { roundId: s.rounds[round]!.id, tick: tick - 300 },
      }) as unknown as RoundMessage;

    it("the engine has them, and live rounds equal it on every tick", () => {
      expect(counts(many)).toEqual([1, 2, 3]);
      expect(counts(pair)).toContain(2);
      const c = client();
      c.receive(s, -1, 0);
      let n = 0;
      const second = s.rounds[1]!.openedAt;
      c.run(s, 0, second + pair.exit + 60, () => {
        n += c.replica.diagnostics().renderedTick! < second ? sameAsEngine(c, many) : 0;
        n += sameAsEngine(c, pair, second);
      });
      expect(n).toBeGreaterThan(many.exit + pair.exit - 700);
      expect(c.replica.diagnostics()).toMatchObject({ exact: true, divergences: 0, resets: 0 });
    });

    it("a join at every server frame, before, between and after them, equals the engine", () => {
      let n = 0;
      for (let t = 300; t < many.exit + 84; t += FRAME_TICKS) {
        const c = client();
        expect(c.join(s, t)).toBeNull();
        c.draw(t);
        n += sameAsEngine(c, many);
        c.run(s, t, t + 24, () => void (n += sameAsEngine(c, many)));
        expect(c.replica.diagnostics()).toMatchObject({ exact: true, divergences: 0, resets: 0 });
      }
      expect(n).toBeGreaterThan(many.exit * 3);
    }, 60_000);

    it("one of three live and the rest from a snapshot, then the same snapshot again and again", () => {
      const b = many.boosts.at(-1)!;
      const t = frameAt(b);
      for (const live of [0, 1, 2, 3]) {
        const c = client();
        c.receive(s, -1, 0);
        c.run(s, 0, t - FRAME_TICKS);
        for (let i = 0; i < live; i++) expect(c.timeline.message(boost(0, b), t / 0.06)).toBeNull();
        for (let i = 0; i < 4; i++) {
          expect(c.join(s, t, false, i > 0)).toBeNull();
          c.draw(t);
          sameAsEngine(c, many);
        }
        let n = 0;
        c.run(s, t, t + 120, () => void (n += sameAsEngine(c, many)));
        expect(n).toBe(120);
        expect(c.replica.diagnostics()).toMatchObject({ exact: true, divergences: 0, resets: 0 });
      }
    });

    it("a list with fewer or more boosts on a tick than were received is refused", () => {
      const t = frameAt(many.boosts.at(-1)! + 3);
      const c = client();
      c.receive(s, -1, 0);
      c.run(s, 0, t);
      const real = snapshotAt(s, t)!.dive!.boostTicks!;
      const offer = (boostTicks: number[]) => {
        const x = snapshotAt(s, t)!;
        x.dive!.boostTicks = boostTicks;
        return c.timeline.snapshot(decodedSnapshot(x), t / 0.06, {
          ...{ fresh: false, contiguous: true },
        });
      };
      expect(real.slice(-3)).toEqual([real.at(-1), real.at(-1), real.at(-1)]);
      expect(offer(real.slice(0, -1))).toBe("boosts-changed");
      expect(offer([real[0]!, ...real])).toBe("boosts-changed");
      expect(offer(real)).toBeNull();
      c.run(s, t, t + 30, () => sameAsEngine(c, many));
    });

    it("a fourth on one tick and a falling order are refused, and change nothing", () => {
      const b = many.boosts.at(-1)!;
      const t = frameAt(b);
      const c = client();
      c.receive(s, -1, 0);
      c.run(s, 0, t - FRAME_TICKS);
      for (let i = 0; i < 3; i++) expect(c.timeline.message(boost(0, b), t / 0.06)).toBeNull();
      expect(c.timeline.message(boost(0, b), t / 0.06)).toBe("boost-limit");
      expect(c.timeline.message(boost(0, b - 1), t / 0.06)).toBe("tick-regressed");
      expect(c.join(s, t, false, true)).toBeNull();
      c.run(s, t, t + 60, () => sameAsEngine(c, many));
      expect(c.replica.diagnostics()).toMatchObject({ exact: true, divergences: 0 });
    });

    it("a frame delivered twice is not a second boost: the connection refuses its number", () => {
      const replica = new SpectatorReplica();
      const timeline = new V1Timeline((f, at, resync) => replica.ingest(f, at, resync));
      let [tick, now] = [0, 0];
      let peer!: ServerPeer;
      const conn = new V1Connection({
        ...{ url: "ws://127.0.0.1:8791/ws", consumer: timeline, now: () => now },
        createSocket: (u) => (peer = new ServerPeer(u, () => ({ tick, script: s }))),
        setTimer: () => 0,
        clearTimer: () => {},
      });
      conn.start();
      peer.open();
      let repeated = 0;
      const through = peer.deliver;
      peer.deliver = (f) => {
        through(f);
        if (JSON.parse(f).t !== "round.boost") return;
        repeated += 1;
        through(f);
      };
      for (let t = 1; t <= many.exit + 30; t++) {
        now = t / 0.06;
        if (t % FRAME_TICKS === 0) {
          tick = t;
          for (const m of messagesBetween(s, t - FRAME_TICKS, t)) peer.push(m);
        }
        timeline.pump(now);
        replica.advance(1 / 60, now);
        const rel = replica.diagnostics().renderedTick!;
        if (rel < 301) continue;
        const e = many.ticks[rel - 1]!;
        const rs = replica.getRenderState();
        expect([rel, rs.boost, rs.worldY]).toEqual([rel, e.boost, e.worldY]);
      }
      expect(repeated).toBe(6);
      expect(conn.counters.resyncs).toBeGreaterThan(0);
      expect(replica.diagnostics()).toMatchObject({ exact: true, divergences: 0 });
    });

    it("three is the most the engine's spawn spacing allows on one tick", () => {
      const spacing = CREATURE_SPAWN_EVERY - SPAWN_JITTER_PX;
      const fastestTick = ((120 + 520) * (1 + BOOST_SPEED_FACTOR)) / 60;
      // Collected on one tick: within that tick's descent of each other. 80 px: rollCreature's
      // random placement. The first spawn is out of the anchor's reach when the dive starts.
      const reach = 80 + fastestTick;
      expect((MAX_BOOSTS_PER_TICK - 1) * spacing).toBeLessThan(reach);
      expect(MAX_BOOSTS_PER_TICK * spacing).toBeGreaterThan(reach);
      expect(DIVE_SPAWN_DEPTH_PX + 200 - ANCHOR_WORLD_OFFSET_PX).toBeGreaterThan(COLLISION_DY_PX);
    });
  });

  it("the protocol's limit is the most creatures one dive can spawn", () => {
    const fastest = (120 + 520) * (1 + BOOST_SPEED_FACTOR);
    const deepest = CHAIN_MAX_DEPTH + fastest / 60 + SPAWN_AHEAD_PX;
    const spacing = CREATURE_SPAWN_EVERY - SPAWN_JITTER_PX;
    expect(MAX_BOOST_TICKS).toBe(Math.ceil((deepest - DIVE_SPAWN_DEPTH_PX) / spacing));
  });
});

describe("missed messages", () => {
  const mid = () => Math.ceil((crash.exit - 60) / 6) * 6;

  it("without the list, a snapshot after a gap in the dive makes the round approximate", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, mid() - 30);
    expect(c.replica.diagnostics().exact).toBe(true);
    expect(c.join(both, mid(), false, false, true)).toBeNull();
    c.run(both, mid(), mid() + 24);
    expect(c.replica.diagnostics()).toMatchObject({ exact: false, resets: 0 });
  });

  it("a snapshot without a gap before it, or inside betting, costs no exactness", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, 120);
    expect(c.join(both, 120, false)).toBeNull();
    c.run(both, 120, mid());
    expect(c.join(both, mid(), false, true)).toBeNull();
    c.run(both, mid(), crash.exit + 30);
    expect(c.replica.diagnostics()).toMatchObject({ exact: true, divergences: 0 });
  });

  for (const skipped of [1, 2]) {
    it(`an ending that was missed is unknown, never a crash (back ${skipped} round(s) later)`, () => {
      const c = client();
      c.receive(both, -1, 0);
      c.run(both, 0, mid());
      const before = c.log.length;
      const t = Math.ceil((both.rounds[skipped]!.openedAt + 60) / 6) * 6;
      expect(c.join(both, t)).toBeNull();
      c.run(both, t, t + 60);
      expect(c.timeline.view().previous).toEqual({
        roundId: both.rounds[0]!.id,
        roundNumber: "1",
        outcome: "unknown",
        tick: null,
        multiplier: null,
        chests: null,
      });
      expect(c.log.slice(before).filter((e) => e.name !== "bettingOpened")).toEqual([]);
      const d = c.replica.diagnostics();
      expect([d.resets, d.roundId, d.exact]).toEqual([1, both.rounds[skipped]!.id, true]);
      expect(c.replica.getPublicState().phase).toBe("idle");
    });
  }

  it("an ending that was received stays confirmed when the next opening is missed", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, crash.exit + 20 - ((crash.exit + 20) % 6));
    const t = Math.ceil((both.rounds[1]!.openedAt + 30) / 6) * 6;
    c.join(both, t);
    c.run(both, t, t + 12);
    expect(c.timeline.view().previous).toMatchObject({ outcome: "crash", multiplier: "2.75" });
    expect(c.replica.diagnostics().resets).toBe(0);
    expect(c.replica.diagnostics().exact).toBe(true);
  });

  it("an interrupted round ends as unknown and the picture holds its last published tick", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, mid());
    c.timeline.snapshot(null, mid() / 0.06, { fresh: false, contiguous: true });
    c.draw(mid() + 600);
    expect(c.replica.diagnostics().renderedTick).toBe(mid());
    expect(c.timeline.view()).toMatchObject({ phase: "none", previous: { outcome: "unknown" } });
  });
});

describe("server restarts and contradictions", () => {
  it("another run with the same round ids (public test vectors) starts over, and is exact", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, crash.exit - (crash.exit % 6) - 6);
    const before = c.replica.diagnostics().renderedTick!;
    expect(c.join(both, 60)).toBeNull(); // fresh connection, the same round 1, in betting again
    const d = c.replica.diagnostics();
    expect(d.resets).toBe(1);
    expect(c.timeline.view()).toMatchObject({ phase: "betting", previous: { outcome: "unknown" } });
    c.draw(61);
    expect(c.replica.getPublicState().phase).toBe("idle");
    // The drawing clock never runs backwards.
    expect(c.replica.diagnostics().renderedTick!).toBeGreaterThanOrEqual(before - 9);
  });

  it("the same round with another start time is another run, even if it is further on", () => {
    const c = client();
    c.join(both, 306);
    const s = snapshotAt(both, 600)!;
    s.dive!.startServerMs = serverMs(300 + 600);
    const refused = (fresh: boolean) =>
      c.timeline.snapshot(decodedSnapshot(s), 600 / 0.06, { fresh, contiguous: false });
    expect(refused(false)).toBe("round-restarted");
    expect(refused(true)).toBeNull();
    expect(c.replica.diagnostics().resets).toBe(1);
  });

  it("refuses an older snapshot on the same connection and keeps its state", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, 420);
    const view = c.timeline.view();
    for (const t of [60, 300, 414]) expect(c.join(both, t, false)).toBe("stale-snapshot");
    expect(c.timeline.view()).toEqual(view);
    c.run(both, 420, both.rounds[1]!.openedAt + 60);
    expect(c.join(both, 420, false)).toBe("stale-snapshot");
  });

  it("refuses messages that do not fit, without applying them", () => {
    const c = client();
    const say = (m: object, t = 420) =>
      c.timeline.message({ v: 1, seq: 1, ts: serverMs(t), ...m } as RoundMessage, t / 0.06);
    const roundId = both.rounds[0]!.id;
    const sync = (tick: number, multiplier = "1.5", id = roundId) => ({
      t: "round.sync",
      p: { roundId: id, tick, multiplier },
    });
    expect(say(sync(1))).toBe("unknown-round");
    c.receive(both, -1, 0);
    const opening = messagesBetween(both, -1, 0)[0]!;
    expect(say(opening)).toBe("round-order");
    expect(say(sync(1))).toBe("phase-order");
    c.run(both, 0, 420);
    const view = c.timeline.view();
    expect(say(sync(119))).toBe("tick-regressed");
    expect(say(sync(120, "9"))).toBe("sample-changed");
    expect(say(sync(126, "1.5", "e".repeat(64)))).toBe("unknown-round");
    expect(say({ t: "round.boost", p: { roundId, tick: 120 } })).toBe("tick-regressed");
    expect(say({ t: "round.crashed", p: { roundId, tick: 120, multiplier: "2" } })).toBe(
      "tick-regressed",
    );
    expect(say({ t: "round.chests", p: { roundId, chests: ["1", "2", "3"] } })).toBe("phase-order");
    expect(
      say({
        t: "round.ended",
        p: { roundId, outcome: "crash", terminalTick: 130, crashMultiplier: "2" },
      }),
    ).toBe("phase-order");
    expect(c.timeline.view()).toEqual(view);
    c.run(both, 420, crash.exit - (crash.exit % 6) + 12);
    expect(
      say({
        t: "round.ended",
        p: {
          roundId,
          outcome: "crash",
          terminalTick: crash.exit - 300,
          crashMultiplier: "2.76",
        },
      }),
    ).toBe("result-changed");
  });

  it("refuses a betting window the client's timeline is not made for", () => {
    const c = client();
    const m = structuredClone(messagesBetween(both, -1, 0)[0]!) as unknown as {
      p: { bettingMs: number };
    };
    m.p.bettingMs = 7000;
    expect(c.timeline.message({ ...m, ts: serverMs(0) } as never, 0)).toBe("betting-window");
  });
});

describe("completed rounds (P8-6 FIX1)", () => {
  /** A state of the server at tick `t`, with its completed rounds. */
  const state = (c: ReturnType<typeof client>, t: number, fresh = true, contiguous = false) => {
    const s = snapshotAt(both, t);
    const recentResults = decodedResults(resultsAt(both, t));
    const info = { fresh, contiguous, recentResults };
    return c.timeline.snapshot(s && decodedSnapshot(s), t / 0.06, info);
  };
  const frame = (t: number) => Math.ceil(t / FRAME_TICKS) * FRAME_TICKS;
  const opened = (i: number) => both.rounds[i]!.openedAt;

  it("grows by each round.ended, with its exact values, without a single frame drawn", () => {
    const c = client();
    let changes = 0;
    c.timeline.history.subscribe(() => void (changes += 1));
    c.receive(both, -1, 0);
    for (let t = FRAME_TICKS; t <= both.last; t += FRAME_TICKS) {
      const before = c.timeline.history.get();
      c.receive(both, t - FRAME_TICKS, t);
      expect(c.timeline.history.get()).toEqual(resultsAt(both, t));
      if (resultsAt(both, t).length === before.length) {
        expect(c.timeline.history.get()).toBe(before); // the same array: nothing re-renders
      }
    }
    expect(changes).toBe(both.rounds.length - 1);
    expect(c.timeline.history.get().map((r) => r.outcome)).toEqual(["jackpot", "crash"]);
  });

  it("a join at every server frame has the whole list at once, and goes on from it", () => {
    for (let t = 0; t <= both.last; t += FRAME_TICKS * 5) {
      const c = client();
      expect(state(c, t)).toBeNull();
      expect(c.timeline.history.get()).toEqual(resultsAt(both, t));
    }
    const c = client();
    state(c, frame(opened(1) + 60));
    c.run(both, frame(opened(1) + 60), frame(opened(2) + 30));
    expect(c.timeline.history.get()).toEqual(resultsAt(both, frame(opened(2) + 30)));
  });

  it("an ending that was missed is filled in by the next snapshot", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, 420);
    expect(c.timeline.history.get()).toEqual([]);
    const t = frame(opened(2) + 60);
    expect(state(c, t, false)).toBeNull();
    expect(c.timeline.history.get()).toEqual(resultsAt(both, t));
    expect(c.timeline.history.get()).toHaveLength(2);
  });

  it("is there without a live round, and a probe that says nothing keeps it", () => {
    const c = client();
    const recentResults = decodedResults(resultsAt(both, both.last));
    const fresh = { fresh: true, contiguous: false, recentResults };
    expect(c.timeline.snapshot(null, 0, fresh)).toBeNull();
    expect(c.timeline.history.get()).toEqual(recentResults);
    c.timeline.snapshot(null, 1, { fresh: false, contiguous: true });
    expect(c.timeline.history.get()).toEqual(recentResults);
  });

  it("an interrupted round and the live one never enter", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, crash.exit - (crash.exit % 6) + 6);
    expect(c.timeline.view().result).toMatchObject({ outcome: "crash" });
    c.timeline.snapshot(null, 1e5, { fresh: false, contiguous: true });
    expect(c.timeline.view().previous).not.toBeNull();
    expect(c.timeline.history.get()).toEqual([]);
  });

  it("a new connection replaces it: another run of the server starts empty", () => {
    const c = client();
    state(c, frame(opened(2) + 60));
    expect(c.timeline.history.get()).toHaveLength(2);
    expect(state(c, 60)).toBeNull();
    expect(c.timeline.history.get()).toEqual([]);
  });

  it("refuses an older or a changed list on the same connection and keeps its own", () => {
    const c = client();
    const t = frame(opened(2) + 60);
    state(c, t);
    const known = c.timeline.history.get();
    const s = decodedSnapshot(snapshotAt(both, t)!);
    const offer = (list: ReturnType<typeof resultsAt>) =>
      c.timeline.snapshot(s, t / 0.06, {
        ...{ fresh: false, contiguous: false, recentResults: decodedResults(list) },
      });
    const [newest, older] = resultsAt(both, t);
    expect(offer([older!])).toBe("stale-history");
    expect(offer([])).toBe("stale-history");
    expect(offer([{ ...newest!, multiplier: "9.5" }, older!])).toBe("result-changed");
    expect(offer([newest!, { ...older!, outcome: "jackpot" }])).toBe("result-changed");
    expect(c.timeline.history.get()).toBe(known);
    expect(offer([newest!, older!])).toBeNull();
    expect(c.timeline.history.get()).toBe(known);
  });

  it("a server that does not send it: kept without a gap, emptied after one", () => {
    const c = client();
    c.receive(both, -1, 0);
    const t = frame(opened(1) + 60);
    c.run(both, 0, t);
    expect(c.timeline.history.get()).toHaveLength(1);
    c.join(both, t, false, true);
    expect(c.timeline.history.get()).toHaveLength(1);
    c.join(both, t, false, false);
    expect(c.timeline.history.get()).toEqual([]);
  });
});

describe("authoritative state", () => {
  it("does not read boost and depth even if a server sends them (S-2)", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, 360);
    const m = messagesBetween(both, 360, 366).find((x) => x.t === "round.sync")!;
    const p = { ...(m.p as object), boost: "0.77", worldY: "4321" };
    c.timeline.message({ ...m, p, ts: serverMs(366) } as never, 366 / 0.06);
    c.draw(372);
    expect(c.timeline.view()).toMatchObject({ boost: "unavailable", depth: "unavailable" });
    expect(JSON.stringify(c.timeline.view())).not.toMatch(/0\.77|4321/);
    expect(c.replica.getRenderState().boost).not.toBe(0.77);
    expect(c.replica.diagnostics().exact).toBe(true);
  });

  it("is a copy of the wire text and is not touched by drawing", () => {
    const c = client();
    c.receive(both, -1, 0);
    c.run(both, 0, 420);
    const sent = snapshotAt(both, 420)!.dive!;
    const view = c.timeline.view();
    expect(view.sample).toEqual({ tick: sent.tick, multiplier: sent.multiplier });
    expect(view.result).toBeNull();
    for (let t = 421; t < 900; t++) c.draw(t);
    expect(c.timeline.view()).toEqual(view);
    expect(Object.isFrozen(view)).toBe(true);
  });

  it("knows how long silence is normal in each phase", () => {
    const c = client();
    const at = (t: number) => t / 0.06;
    c.receive(both, -1, 0);
    expect(c.timeline.dueAt()! - at(300)).toBeCloseTo(2000, -2);
    c.run(both, 0, 420);
    expect(c.timeline.dueAt()).toBeCloseTo(at(420) + 2000, 5);
    c.run(both, 420, crash.exit + 6 - (crash.exit % 6));
    expect(c.timeline.view().phase).toBe("crashed");
    expect(Math.abs(c.timeline.dueAt()! - at(endTick(crash)) - 2000)).toBeLessThan(50);
  });
});
