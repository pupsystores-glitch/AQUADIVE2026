// The protocol v1 public snapshot of the live round (P8-5; docs/09 §12). PLAY MONEY ONLY;
// LOOPBACK DEVELOPMENT ONLY.
//
// `LiveRound` holds only facts that were already published (broadcast.ts builds it from frames the
// publication gate approved), and `buildPublicSnapshot` copies them field by field into the wire
// snapshot. The phase decides which sections exist, so a fact that is not disclosed yet has no
// field to travel in; the protocol's encoder checks the same rule again on every frame.
//
// After the dive its section stays (P8-6): the start time, the last sample and the boosts, all
// published while it lasted. `boostTicks` is absent if they cannot be stated completely.
//
// Never filled in: boost and depth are not published (V-3), so they are absent; there are no
// creatures (OD-5 open), so there is no `world`. `feed` is the truth of this server, not a
// placeholder: no bet can be placed on it (request-policy.ts), so there are 0 players and no stake.

import {
  formatMultiplier,
  type PublicServerMessageInput,
  type SessionServerMessageInput,
} from "../protocol";

/** `Omit` applied to each member of a union separately. */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A public message without its per-connection envelope fields (the connection adds them). */
export type PublicMessageDraft = DistributiveOmit<PublicServerMessageInput, "seq" | "ts">;

export type PublicSnapshotDraft = Extract<
  SessionServerMessageInput,
  { t: "sync.snapshot" }
>["p"]["snapshot"];

/** The chain's published commitment (protocol `CommitmentSchema`; V-5). */
export interface ChainCommitment {
  readonly fv: number;
  /** x_0, the chain's published terminating hash: the same for every round of the chain. */
  readonly hash: string;
}

/** What has been published about the round now live. Ticks here are the scheduler's global ticks. */
export interface LiveRound {
  readonly number: number;
  readonly roundId: string;
  readonly chainIndex: number;
  readonly phase: "betting" | "diving" | "crashed" | "impact" | "bonus" | "reveal";
  /** The fixed end of betting: the dive starts on this tick. */
  readonly diveStartTick: number;
  /** Set once the dive has started. */
  readonly startServerMs: string | null;
  readonly closesAtServerMs: string;
  /** The last published sample (dive tick); the dive itself starts at tick 0 with 1.00×. */
  readonly sample: { readonly tick: number; readonly multiplier: number } | null;
  /** The dive ticks of all published boosts, in order, one per boost; null: they cannot be stated. */
  readonly boostTicks: readonly number[] | null;
  readonly crash: { readonly tick: number; readonly multiplier: number } | null;
  readonly impact: { readonly tick: number; readonly jackpot: number } | null;
  readonly pickClosesAtServerMs: string | null;
  readonly chests: readonly [number, number, number] | null;
}

/** The wire form of a multiplier; a value the protocol cannot carry is a fault of the source. */
export function wireMultiplier(value: number): string {
  const text = formatMultiplier(value);
  if (text === null) throw new Error("multiplier");
  return text;
}

/** The three chest values in wire form. */
export const wireChests = (c: readonly [number, number, number]): [string, string, string] => [
  wireMultiplier(c[0]),
  wireMultiplier(c[1]),
  wireMultiplier(c[2]),
];

const known = <T>(value: T | null): T => {
  if (value === null) throw new Error("round-facts");
  return value;
};

function sections(r: LiveRound): Partial<PublicSnapshotDraft> {
  const dive = () => {
    const { tick, multiplier } = known(r.sample);
    return {
      startServerMs: known(r.startServerMs),
      tick,
      multiplier: wireMultiplier(multiplier),
      ...(r.boostTicks === null ? {} : { boostTicks: [...r.boostTicks] }),
    };
  };
  const impact = () => {
    const { tick, jackpot } = known(r.impact);
    return { tick, jackpotMultiplier: wireMultiplier(jackpot) };
  };
  switch (r.phase) {
    case "betting":
      return { betting: { closesAtServerMs: r.closesAtServerMs } };
    case "diving":
      return { dive: dive() };
    case "crashed": {
      const { tick, multiplier } = known(r.crash);
      return { dive: dive(), crash: { tick, multiplier: wireMultiplier(multiplier) } };
    }
    case "impact":
      return { dive: dive(), impact: impact() };
    case "bonus":
      return {
        dive: dive(),
        impact: impact(),
        bonus: { pickClosesAtServerMs: known(r.pickClosesAtServerMs) },
      };
    case "reveal":
      return {
        dive: dive(),
        impact: impact(),
        bonus: {
          pickClosesAtServerMs: known(r.pickClosesAtServerMs),
          chests: wireChests(known(r.chests)),
        },
      };
  }
}

export const wireCommitment = (chain: ChainCommitment, chainIndex: number) => ({
  fv: chain.fv,
  chainIndex: String(chainIndex),
  hash: chain.hash,
});

export function buildPublicSnapshot(
  round: LiveRound,
  chain: ChainCommitment,
  serverTimeMs: number,
): PublicSnapshotDraft {
  return {
    schema: "public-snapshot",
    v: 1,
    roundId: round.roundId,
    roundNumber: String(round.number),
    phase: round.phase,
    commitment: wireCommitment(chain, round.chainIndex),
    ...sections(round),
    feed: { players: 0, totalStakeMinor: "0", currency: "AQC", recent: [] },
    serverTimeMs: String(serverTimeMs),
  };
}
