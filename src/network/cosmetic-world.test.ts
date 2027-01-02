// P8-6 phase 3: the decorative sea life comes from public data alone and looks like the engine's.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  COLLISION_DX_FRAC,
  COLLISION_DY_PX,
  CREATURE_SPAWN_EVERY,
  SPAWN_JITTER_PX,
} from "@/engine/domain/tuning";
import { DiveSimulation } from "@/engine/simulation";
import { pickupProgress } from "@/rendering/layers/presentation";
import type { RenderCreature } from "@/rendering/render-state";
import { CHAIN_MAX_DEPTH } from "@/shared/world";
import {
  burstSeed,
  cosmeticWorld,
  PICKUP_GROW_TICKS,
  pickupFish,
  pickupGrowth,
} from "./cosmetic-world";
import { seededRng } from "./test/engine-rounds";

/** Round ids as the server makes them: SHA-256 in hex. */
const roundId = (i: number) => createHash("sha256").update(`round ${i}`).digest("hex");
const ROUNDS = 1500;
/** The most boosts of one tick (MAX_BOOSTS_PER_TICK; only the v1 files may import the protocol). */
const PER_TICK = 3;

/** Everything the real engine spawns in one dive. */
function engineWorld(seed: number): readonly RenderCreature[] {
  const sim = new DiveSimulation(seededRng(seed));
  sim.reset();
  // At the sea floor: the engine spawns all that a dive to this depth has met, in its own order.
  sim.restore({ ...sim.snapshot(), worldY: CHAIN_MAX_DEPTH - 1 });
  sim.tick(0, 1 / 60, 1e9);
  return sim.creatures;
}

const BANDS = [0.25, 0.6, Infinity];
/** Kind shares in each of the engine's three depth bands, without goldfish. */
function shares(worlds: readonly (readonly RenderCreature[])[]) {
  const count = BANDS.map(() => new Map<string, number>());
  for (const c of worlds.flat()) {
    if (c.kind === "goldfish") continue;
    // The band goes by the spawn depth, 200 – 280 px above the creature: leave out the borders.
    const [lo, hi] = [(c.worldY - 280) / CHAIN_MAX_DEPTH, (c.worldY - 200) / CHAIN_MAX_DEPTH];
    const band = BANDS.findIndex((b) => lo < b);
    if (hi >= BANDS[band]!) continue;
    count[band]!.set(c.kind, (count[band]!.get(c.kind) ?? 0) + 1);
  }
  return count.map((m) => {
    const all = [...m.values()].reduce((a, n) => a + n, 0);
    return new Map([...m].map(([k, n]) => [k, n / all]));
  });
}
const mean = (v: readonly number[]) => v.reduce((a, x) => a + x, 0) / v.length;

describe("the decorative world", () => {
  const worlds = Array.from({ length: ROUNDS }, (_, i) => cosmeticWorld(roundId(i)));
  const engine = Array.from({ length: ROUNDS }, (_, i) => engineWorld(i + 1));

  it("the round id is the only input: same id, same world; another id, another world", () => {
    expect(cosmeticWorld).toHaveLength(1);
    for (let i = 0; i < 20; i++) expect(cosmeticWorld(`${roundId(i)}`)).toEqual(worlds[i]);
    expect(new Set(worlds.map((w) => JSON.stringify(w))).size).toBe(ROUNDS);
    // The ids of two rounds in a row, or one character apart, share nothing either.
    const near = cosmeticWorld(roundId(0).replace(/.$/, (c) => (c === "0" ? "1" : "0")));
    expect(near.filter((c, i) => c.x === worlds[0]![i]?.x)).toEqual([]);
  });

  it("cannot be changed by whoever draws it", () => {
    expect(Object.isFrozen(worlds[0])).toBe(true);
    expect(worlds[0]!.every((c) => Object.isFrozen(c))).toBe(true);
  });

  it("has no goldfish, and every other kind of the engine", () => {
    const kinds = (w: typeof worlds) => [...new Set(w.flat().map((c) => c.kind))].sort();
    expect(kinds(worlds)).toEqual(kinds(engine).filter((k) => k !== "goldfish"));
    expect(kinds(worlds)).toHaveLength(9);
  });

  it("has the engine's kinds at each depth, in its proportions", () => {
    const [ours, theirs] = [shares(worlds), shares(engine)];
    ours.forEach((band, i) => {
      expect([...band.keys()].sort()).toEqual([...theirs[i]!.keys()].sort());
      for (const [kind, share] of band) {
        expect(Math.abs(share - theirs[i]!.get(kind)!), `${kind} in band ${i}`).toBeLessThan(0.015);
      }
    });
  });

  it("has the engine's density, ranges, sizes and spacing", () => {
    const count = [worlds, engine].map((w) => mean(w.map((x) => x.length)));
    expect(Math.abs(count[0]! - count[1]!)).toBeLessThan(0.5);
    for (const of of [(c: RenderCreature) => c.size, (c: RenderCreature) => c.x]) {
      const [a, b] = [worlds, engine].map((w) => w.flat().map(of));
      expect(Math.abs(mean(a!) - mean(b!))).toBeLessThan(0.01);
    }
    const odd = (c: RenderCreature) =>
      !(c.size >= 0.8 && c.size < 1.4 && c.x >= 0.1 && c.x < 0.9) ||
      !(c.phase >= 0 && c.phase < 2 * Math.PI && Math.abs(c.dir) === 1) ||
      c.consumed !== undefined;
    expect(worlds.flat().filter(odd)).toEqual([]);
    const nearest = CREATURE_SPAWN_EVERY - SPAWN_JITTER_PX - 80;
    for (const w of worlds.slice(0, 100)) {
      for (let i = 1; i < w.length; i++) {
        const gap = w[i]!.worldY - w[i - 1]!.worldY;
        expect(gap > nearest && gap < CREATURE_SPAWN_EVERY + 80).toBe(true);
      }
    }
  });
});

describe("the jackpot burst's seeds (phase 4)", () => {
  it("one per round and tick, the same for everyone, no two alike in a burst", () => {
    for (let i = 0; i < 300; i++) {
      const seeds = Array.from({ length: 85 }, (_, t) => burstSeed(roundId(i), t));
      expect(seeds).toEqual(Array.from({ length: 85 }, (_, t) => burstSeed(roundId(i), t)));
      expect(new Set(seeds).size).toBe(85);
      expect(seeds.every((s) => Number.isInteger(s) && s >= 0 && s < 2 ** 32)).toBe(true);
    }
    const firsts = new Set(Array.from({ length: ROUNDS }, (_, i) => burstSeed(roundId(i), 0)));
    expect(firsts.size).toBe(ROUNDS);
  });
});

describe("the goldfish of a published boost", () => {
  it("appears where the engine collects one, and its flight starts there", () => {
    for (let i = 0; i < 300; i++) {
      const depth = i * 13.7;
      for (let nth = 0; nth < PER_TICK; nth++) {
        const f = pickupFish(roundId(i), i, nth, depth);
        expect(f).toMatchObject({ kind: "goldfish", consumed: true });
        expect(Math.abs(f.x - 0.5)).toBeLessThan(COLLISION_DX_FRAC);
        expect(f.size >= 0.8 && f.size < 1.4).toBe(true);
        expect(pickupProgress(f.worldY, depth)).toBeCloseTo(0, 9);
        expect(pickupProgress(f.worldY, depth + COLLISION_DY_PX)).toBeCloseTo(0.5, 9);
        expect(pickupProgress(f.worldY, depth + 2 * COLLISION_DY_PX + 0.01)).toBe(1);
      }
    }
  });

  it("is the same for everyone; those of one tick stay apart on the narrowest screen", () => {
    for (let i = 0; i < 300; i++) {
      const group = [0, 1, 2].map((nth) => pickupFish(roundId(i), 347, nth, 900));
      expect(group).toEqual([0, 1, 2].map((nth) => pickupFish(roundId(i), 347, nth, 900)));
      const xs = group.map((f) => f.x * 320).sort((a, b) => a - b);
      // A goldfish with its glow is 32 px wide at size 1; the swimming motion is the same for all.
      expect(Math.min(xs[1]! - xs[0]!, xs[2]! - xs[1]!)).toBeGreaterThan(36);
      expect(new Set(group.map((f) => `${f.phase} ${f.dir} ${f.worldY}`)).size).toBe(1);
    }
    expect(pickupFish(roundId(1), 347, 0, 900).x).not.toBe(pickupFish(roundId(1), 348, 0, 900).x);
  });

  it("grows over four ticks, and is there from the first", () => {
    expect(PICKUP_GROW_TICKS).toBe(4);
    expect([0, 1, 2, 3, 4, 100].map(pickupGrowth)).toEqual([0.25, 0.5, 0.75, 1, 1, 1]);
  });
});
