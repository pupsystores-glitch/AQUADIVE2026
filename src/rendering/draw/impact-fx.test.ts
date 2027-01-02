// P8-6 phase 4: the jackpot burst takes its random numbers from outside. Without a seed it is the
// local engine's burst (Math.random on every frame); with one it is the same picture for everyone.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Camera } from "../camera";
import { SHIP_IMPACT_FX_SECONDS } from "../constants";
import { effectsLayer } from "../layers/effects";
import type { RenderState } from "../render-state";
import { drawShipImpact, seededRandom } from "./impact-fx";

type Call = [string, ...unknown[]];

/** A 2D context that records every call and property write. */
function recorder() {
  const calls: Call[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (_t, prop: string) =>
      /^create/.test(prop)
        ? (...args: unknown[]) => {
            calls.push([prop, ...args]);
            return { addColorStop: (...stop: unknown[]) => calls.push(["addColorStop", ...stop]) };
          }
        : (...args: unknown[]) => void calls.push([prop, ...args]),
    set: (_t, prop: string, value: unknown) => {
      calls.push([`set ${prop}`, typeof value === "object" ? "#" : value]);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

const draw = (elapsed: number, random?: () => number) => {
  const { ctx, calls } = recorder();
  drawShipImpact(ctx, 200, 400, 390, 844, elapsed, elapsed / SHIP_IMPACT_FX_SECONDS, random);
  return calls;
};

afterEach(() => void vi.restoreAllMocks());

describe("the jackpot burst's random numbers", () => {
  it("seededRandom: the same numbers for the same seed, evenly in [0, 1)", () => {
    const first = (seed: number, n: number) => {
      const next = seededRandom(seed);
      return Array.from({ length: n }, () => next());
    };
    expect(first(7, 50)).toEqual(first(7, 50));
    expect(first(7, 50)).not.toEqual(first(8, 50));
    const many = first(0xffffffff, 20_000);
    expect(many.every((v) => v >= 0 && v < 1)).toBe(true);
    expect(many.reduce((a, v) => a + v, 0) / many.length).toBeCloseTo(0.5, 1);
  });

  it("without a source it draws from Math.random, 122 numbers a frame, as before", () => {
    const random = vi.spyOn(Math, "random").mockImplementation(seededRandom(3));
    const local = draw(0.5);
    expect(random).toHaveBeenCalledTimes(10 * 5 + 24 * 3);
    expect(draw(0.5, seededRandom(3))).toEqual(local);
  });

  it("a seed changes no count, colour, size range, reach or timing", () => {
    for (const elapsed of [0, 0.3, 0.9, 1.39]) {
      const life = elapsed / SHIP_IMPACT_FX_SECONDS;
      vi.spyOn(Math, "random").mockImplementation(seededRandom(11));
      const local = draw(elapsed);
      vi.restoreAllMocks();
      const names = (calls: Call[]) => calls.map(([name]) => name);
      const writes = (calls: Call[]) => calls.filter(([name]) => /^set|ColorStop/.test(name));
      for (let seed = 1; seed <= 200; seed++) {
        const calls = draw(elapsed, seededRandom(seed));
        expect(names(calls)).toEqual(names(local));
        expect(writes(calls)).toEqual(writes(local));
        const sparks = calls.filter(([name]) => name === "arc").slice(0, 24) as [
          string,
          number,
          number,
          number,
        ][];
        for (const [, x, y, size] of sparks) {
          const reach = Math.hypot(x - 200, y - 400);
          expect(reach >= 20 - 1e-9 && reach < 80 + life * 180).toBe(true);
          expect(size >= 1 && size < 2.6).toBe(true);
        }
      }
    }
  });
});

describe("the Effects layer's burst", () => {
  const camera = new Camera();
  camera.setViewport(390, 844);
  camera.follow(4200);
  const layer = (shipImpact: RenderState["shipImpact"]) => {
    const { ctx, calls } = recorder();
    const state: RenderState = {
      ...{ phase: "cashed", worldY: 4200, depthRatio: 1, boost: 0, creatures: [] },
      ...{ crashed: false, shipImpact },
    };
    effectsLayer.render(ctx, state, camera, { animTime: 12, frameDt: 1 / 60 });
    return calls;
  };

  it("with a seed: the same frame every time, without Math.random", () => {
    const random = vi.spyOn(Math, "random");
    const shown = layer({ elapsed: 0.2, burstSeed: 5 });
    expect(layer({ elapsed: 0.2, burstSeed: 5 })).toEqual(shown);
    expect(layer({ elapsed: 0.2, burstSeed: 6 })).not.toEqual(shown);
    // Zero is a seed like any other.
    expect(layer({ elapsed: 0.2, burstSeed: 0 })).toEqual(layer({ elapsed: 0.2, burstSeed: 0 }));
    expect(random).not.toHaveBeenCalled();
  });

  it("without a seed: Math.random; after the burst's life: nothing, seed or not", () => {
    const random = vi.spyOn(Math, "random");
    layer({ elapsed: 0.2 });
    expect(random).toHaveBeenCalledTimes(122);
    const rings = (calls: Call[]) => calls.filter(([name]) => name === "arc").length;
    expect(rings(layer({ elapsed: 0.2, burstSeed: 5 }))).toBe(25);
    expect(rings(layer({ elapsed: SHIP_IMPACT_FX_SECONDS, burstSeed: 5 }))).toBe(0);
  });
});
