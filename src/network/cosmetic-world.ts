// The decorative sea life of the protocol v1 spectator (P8-6 phase 3, owner decision: Option B).
// PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY.
//
// The server publishes no creature (OD-5 stays open), so these are NOT the creatures of its private
// simulation. They are decoration, made from public data alone: the round id, and for a pickup the
// tick of a published boost. Every client that has the round id has the same sea. Nothing here can
// depend on the outcome, and nothing here feeds back into depth, boost or multiplier.
//
// The creatures come from the engine's own `rollCreature` (read-only import, like the curve and the
// descent in spectate-replica.ts) with the engine's spawn spacing, so their kinds by depth,
// positions, sizes and density are those of local play. The random stream is this file's own.
//
// No decorative goldfish (owner decision): a goldfish on the screen always is a published boost.
// Where the engine's table gives one, the same spot gets another kind of that depth.

import {
  COLLISION_DY_PX,
  CREATURE_SPAWN_EVERY,
  DIVE_SPAWN_DEPTH_PX,
  SPAWN_AHEAD_PX,
  SPAWN_JITTER_PX,
  type Rng,
} from "@/engine";
import { rollCreature } from "@/engine/domain/creatures";
import type { RenderCreature } from "@/rendering/render-state";
import { ANCHOR_WORLD_OFFSET_PX, CHAIN_MAX_DEPTH } from "@/shared/world";

/** A pickup's goldfish reaches its full size on the last of this many ticks. */
export const PICKUP_GROW_TICKS = 4;
/** Width (fraction of the screen) around the anchor in which pickups appear: inside the engine's reach. */
const PICKUP_SPREAD = 0.34;
/** Most pickups of one tick (the protocol's MAX_BOOSTS_PER_TICK): each has its own third. */
const PICKUP_LANES = 3;

/** FNV-1a of a public label. */
function labelHash(label: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** A stream of its own for each public label (mulberry32 of its hash). */
function cosmeticStream(label: string): Rng {
  let a = labelHash(label);
  return {
    next() {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
  };
}

/** Every decorative creature of a round, from the surface to below the sea floor's view. */
export function cosmeticWorld(roundId: string): readonly RenderCreature[] {
  const rng = cosmeticStream(`aquadive cosmetic world ${roundId}`);
  const out: RenderCreature[] = [];
  let depth = DIVE_SPAWN_DEPTH_PX;
  while (depth < CHAIN_MAX_DEPTH + SPAWN_AHEAD_PX) {
    const { id: _id, ...creature } = rollCreature(depth, 0, rng);
    while (creature.kind === "goldfish") creature.kind = rollCreature(depth, 0, rng).kind;
    out.push(Object.freeze(creature));
    depth += CREATURE_SPAWN_EVERY - rng.next() * SPAWN_JITTER_PX;
  }
  return Object.freeze(out);
}

/**
 * The goldfish of a published boost, at full size, where the engine collects one: COLLISION_DY_PX
 * ahead of the anchor at the depth `worldY` of the boost's tick. `consumed`, so the renderer plays
 * its collection flight from there. `nth`: which of the tick's boosts it is (0, 1, 2); they swim
 * alike and a third of the width apart, so they never cover each other.
 */
export function pickupFish(
  roundId: string,
  diveTick: number,
  nth: number,
  worldY: number,
): RenderCreature {
  const rng = cosmeticStream(`aquadive cosmetic pickup ${roundId} ${diveTick}`);
  const lane = (rng.next() + nth / PICKUP_LANES) % 1;
  return {
    kind: "goldfish",
    x: 0.5 + (lane - 0.5) * PICKUP_SPREAD,
    worldY: worldY + ANCHOR_WORLD_OFFSET_PX + COLLISION_DY_PX,
    size: 0.8 + rng.next() * 0.6,
    phase: rng.next() * Math.PI * 2,
    dir: rng.next() < 0.5 ? 1 : -1,
    consumed: true,
  };
}

/**
 * The seed of the jackpot burst's picture `tick` ticks after the impact (phase 4). From the round id
 * and the published impact tick alone; a new pattern on every tick, as in local play at 60 Hz.
 */
export const burstSeed = (roundId: string, tick: number): number =>
  labelHash(`aquadive cosmetic burst ${roundId} ${tick}`);

/** The share of its size a pickup's goldfish has, `age` ticks after its boost. */
export const pickupGrowth = (age: number): number => Math.min(1, (age + 1) / PICKUP_GROW_TICKS);
