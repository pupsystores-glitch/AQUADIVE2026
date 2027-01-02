// TEST ONLY (P8-6): the protocol v1 frames the development server sends for a real engine round
// (engine-rounds.ts), at its cadence: one server frame every 6 ticks, its events first and, while
// diving, one `round.sync` after them (server/src/gateway/broadcast.ts). Every message goes through
// the protocol's own encoder, so a fixture that is not valid protocol v1 fails at once.

import {
  encodeServerFrame,
  formatMultiplier,
  MAX_RECENT_RESULTS,
  type PublicSnapshotV1,
  type RecentResultV1,
  type ServerMessageInput,
} from "@/protocol";
import { GameEngine } from "@/engine";
import type { V1SocketLike } from "../v1-connection";
import { endTick, type EngineRound } from "./engine-rounds";

const BETTING = 300;
const TO_BONUS = 84;
const PICK = 360;
export const FRAME_TICKS = 6;
/** Server wall time of tick 0. */
export const T0 = 1_800_000_000_000;
export const serverMs = (tick: number): string => String(Math.round(T0 + (tick * 1000) / 60));
const wire = (m: number): string => formatMultiplier(m)!;
const HASH = "c3".repeat(32);

type Draft<T = ServerMessageInput> = T extends unknown ? Omit<T, "seq" | "ts"> : never;
export type SnapshotInput = Extract<ServerMessageInput, { t: "sync.snapshot" }>["p"]["snapshot"];

/** One round placed on the server's global clock. */
export interface PlacedRound {
  readonly round: EngineRound;
  readonly number: number;
  readonly id: string;
  readonly openedAt: number;
}

export interface Script {
  readonly rounds: readonly PlacedRound[];
  /** The server's state: how far its published frames go at tick `t` (a multiple of 6). */
  readonly last: number;
}

/** Rounds played one after another without a gap, as the scheduler does. */
export function script(rounds: readonly EngineRound[], firstNumber = 1, idSalt = ""): Script {
  let openedAt = 0;
  const placed = rounds.map((round, i) => {
    const number = firstNumber + i;
    const id = (idSalt + number.toString(16).padStart(4, "0")).padStart(64, "d");
    const p = { round, number, id, openedAt };
    openedAt += endTick(round);
    return p;
  });
  return { rounds: placed, last: Math.floor((openedAt - 1) / FRAME_TICKS) * FRAME_TICKS };
}

const chests = (r: EngineRound): [string, string, string] => [
  wire(r.chests[0]),
  wire(r.chests[1]),
  wire(r.chests[2]),
];
const commitment = (p: PlacedRound) => ({ fv: 1, chainIndex: String(p.number), hash: HASH });

/** The messages of every event in (from, to], then the dive's sample at `to`. */
export function messagesBetween(s: Script, from: number, to: number): Draft[] {
  const out: Draft[] = [];
  for (const p of s.rounds) {
    const { round: r, id: roundId, openedAt } = p;
    const exit = r.exit - BETTING;
    const at = (rel: number, m: Draft) => {
      if (openedAt + rel > from && openedAt + rel <= to) out.push(m);
    };
    at(0, {
      v: 1,
      t: "round.betting",
      p: {
        roundId,
        roundNumber: String(p.number),
        commitment: commitment(p),
        closesAtServerMs: serverMs(openedAt + BETTING),
        bettingMs: 5000,
      },
    });
    at(BETTING, {
      v: 1,
      t: "round.dive",
      p: { roundId, startServerMs: serverMs(openedAt + BETTING) },
    });
    for (const b of r.boosts) {
      if (b > r.exit) break; // the recording may run into the engine's next round
      at(b, { v: 1, t: "round.boost", p: { roundId, tick: b - BETTING } });
    }
    if (r.outcome === "crash") {
      const multiplier = wire(r.crashAt);
      at(r.exit, { v: 1, t: "round.crashed", p: { roundId, tick: exit, multiplier } });
      at(endTick(r), {
        v: 1,
        t: "round.ended",
        p: { roundId, outcome: "crash", terminalTick: exit, crashMultiplier: multiplier },
      });
    } else {
      const jackpotMultiplier = wire(r.jackpot!);
      const bonus = r.exit + TO_BONUS;
      at(r.exit, { v: 1, t: "round.impact", p: { roundId, tick: exit, jackpotMultiplier } });
      at(bonus, {
        v: 1,
        t: "round.bonus",
        p: { roundId, pickClosesAtServerMs: serverMs(openedAt + bonus + PICK), pickWindowMs: 6000 },
      });
      at(bonus + PICK, { v: 1, t: "round.chests", p: { roundId, chests: chests(r) } });
      at(endTick(r), {
        v: 1,
        t: "round.ended",
        p: {
          roundId,
          outcome: "jackpot",
          terminalTick: exit,
          jackpotMultiplier,
          chests: chests(r),
        },
      });
    }
    const rel = to - openedAt;
    if (rel >= BETTING && rel < r.exit) {
      const multiplier = wire(rel === BETTING ? 1 : r.ticks[rel - 1]!.multiplier);
      out.push({ v: 1, t: "round.sync", p: { roundId, tick: rel - BETTING, multiplier } });
    }
  }
  return out;
}

/** The boosts published up to round tick `rel`, as dive ticks, one entry per boost. */
const publishedBoosts = (r: EngineRound, rel: number) => ({
  boostTicks: r.boosts.filter((b) => b <= Math.min(rel, r.exit)).map((b) => b - BETTING),
});

/**
 * A round of the real engine in whose world `fish` goldfish lie at exactly one depth on the
 * anchor's line, in each of `groups`; no other goldfish. Three is the most the engine's spawn
 * spacing allows. The world stream is written by hand: six draws per creature, then the spacing.
 */
export function playCraftedRound(
  crashAt: number,
  groups: readonly { readonly after: number; readonly fish: 1 | 2 | 3 }[],
): EngineRound {
  const draws: number[] = [];
  const creature = (kind: number, offset: number) =>
    // kind, x, depth, size, phase, direction; then the spacing (the closest the engine allows).
    draws.push(kind, 0.5, offset, 0.5, 0.25, 0.2, 1 - 2 ** -40);
  for (const { after, fish } of groups) {
    for (let i = 0; i < after; i++) creature(0, 0.5);
    for (let i = 0; i < fish; i++) creature(0.99, (74 - 34 * i) / 80);
  }
  let next = 0;
  const filler = [0, 0.5, 0.5, 0.5, 0.25, 0.2, 1 - 2 ** -40];
  const worldRng = { next: () => draws[next++] ?? filler[(next - 1) % 7]! };
  const engine = new GameEngine({
    authority: {
      sampleCrashPoint: () => crashAt,
      sampleJackpot: () => 25.5,
      rollBonusChests: () => [
        { id: 0, multiplier: 1.5, opened: false },
        { id: 1, multiplier: 4.25, opened: false },
        { id: 2, multiplier: 12, opened: false },
      ],
    },
    worldRng,
  });
  const ticks: EngineRound["ticks"][number][] = [];
  const boosts: number[] = [];
  let [exit, consumed] = [-1, 0];
  for (let tick = 1; exit < 0 || tick <= exit + 84; tick++) {
    engine.advance(1 / 60);
    const now = engine.getRenderState().creatures.filter((c) => c.consumed).length;
    for (; consumed < now; consumed++) boosts.push(tick);
    const { worldY, boost } = engine.getRenderState();
    const { multiplier } = engine.getPublicState();
    ticks.push({ tick, state: engine.state, multiplier, worldY, boost });
    if (exit < 0 && (engine.state === "crashed" || engine.state === "impact")) exit = tick;
  }
  const outcome = ticks[exit - 1]!.state === "crashed" ? "crash" : "floor";
  return {
    ...{ outcome, exit, crashAt, boosts, ticks, events: [] },
    jackpot: outcome === "floor" ? 25.5 : null,
    chests: [1.5, 4.25, 12],
  };
}

/**
 * The public snapshot after the server frame of tick `t`; null without a live round. `legacy`: of
 * a server from before P8-6 phase 2 (no boosts, and no dive section after the dive).
 */
export function snapshotAt(s: Script, t: number, legacy = false): SnapshotInput | null {
  const p = s.rounds.find((x) => t >= x.openedAt && t < x.openedAt + endTick(x.round));
  if (p === undefined) return null;
  const { round: r, openedAt } = p;
  const rel = t - openedAt;
  const exit = r.exit - BETTING;
  const base = {
    schema: "public-snapshot" as const,
    v: 1 as const,
    roundId: p.id,
    roundNumber: String(p.number),
    commitment: commitment(p),
    feed: { players: 0, totalStakeMinor: "0", currency: "AQC", recent: [] },
    serverTimeMs: serverMs(t),
  };
  if (rel < BETTING) {
    return {
      ...base,
      phase: "betting",
      betting: { closesAtServerMs: serverMs(openedAt + BETTING) },
    };
  }
  // The last frame inside the dive; none: the dive's start.
  const sampled = Math.floor((openedAt + Math.min(rel, r.exit - 1)) / FRAME_TICKS) * FRAME_TICKS;
  const last = Math.max(BETTING, sampled - openedAt);
  const dive = {
    startServerMs: serverMs(openedAt + BETTING),
    tick: last - BETTING,
    multiplier: wire(last === BETTING ? 1 : r.ticks[last - 1]!.multiplier),
    ...(legacy ? {} : publishedBoosts(r, rel)),
  };
  if (rel < r.exit) return { ...base, phase: "diving", dive };
  const after = legacy ? base : { ...base, dive };
  if (r.outcome === "crash") {
    return { ...after, phase: "crashed", crash: { tick: exit, multiplier: wire(r.crashAt) } };
  }
  const impact = { tick: exit, jackpotMultiplier: wire(r.jackpot!) };
  const bonus = r.exit + TO_BONUS;
  if (rel < bonus) return { ...after, phase: "impact", impact };
  const pickClosesAtServerMs = serverMs(openedAt + bonus + PICK);
  if (rel < bonus + PICK)
    return { ...after, phase: "bonus", impact, bonus: { pickClosesAtServerMs } };
  return { ...after, phase: "reveal", impact, bonus: { pickClosesAtServerMs, chests: chests(r) } };
}

type ResultInput = NonNullable<
  Extract<ServerMessageInput, { t: "sync.snapshot" }>["p"]["recentResults"]
>[number];

/** The server's completed rounds after the frame of tick `t`, newest first. */
export const resultsAt = (s: Script, t: number): ResultInput[] =>
  s.rounds
    .filter((p) => t >= p.openedAt + endTick(p.round))
    .map(({ id, number, round: r }) => ({
      roundId: id,
      roundNumber: String(number),
      outcome: r.outcome === "crash" ? ("crash" as const) : ("jackpot" as const),
      multiplier: wire(r.outcome === "crash" ? r.crashAt : r.jackpot!),
    }))
    .reverse()
    .slice(0, MAX_RECENT_RESULTS);

/** Completed rounds as the client's decoder returns them (branded). */
export const decodedResults = (list: readonly ResultInput[]): RecentResultV1[] =>
  list as unknown as RecentResultV1[];

/** A snapshot as the client's decoder returns it (branded), for tests without a connection. */
export const decodedSnapshot = (s: SnapshotInput): PublicSnapshotV1 =>
  s as unknown as PublicSnapshotV1;

export const SESSION_ID = "0193f6a2-8000-4000-a000-0000000000ff";

/** The server's end of one connection: answers `hello` and `sync.request`, numbers every frame. */
export class ServerPeer implements V1SocketLike {
  readyState = 0;
  onopen: V1SocketLike["onopen"] = null;
  onmessage: V1SocketLike["onmessage"] = null;
  onclose: V1SocketLike["onclose"] = null;
  onerror: V1SocketLike["onerror"] = null;
  closed: { code?: number; reason?: string } | null = null;
  readonly received: { t: string; id: string; p: Record<string, unknown> }[] = [];
  seq = 0;
  welcomed = false;
  /** Answer requests by itself (else the test does). */
  auto = true;
  /** False: a server from before `recentResults`. */
  history = true;
  /** True: a server from before `boostTicks`. */
  legacy = false;
  /** Frames leave through this (tests delay, drop or repeat them here). */
  deliver: (frame: string) => void = (f) => this.onmessage?.({ data: f });

  constructor(
    readonly url: string,
    /** The server's tick and state now. */
    readonly now: () => { readonly tick: number; readonly script: Script },
  ) {}

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  send(text: string): void {
    const m = JSON.parse(text) as (typeof this.received)[number];
    this.received.push(m);
    if (!this.auto) return;
    if (m.t === "hello") this.welcome(m.id);
    if (m.t === "sync.request") this.answerSync(m.id);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }

  welcome(re: string): void {
    const { tick, script: s } = this.now();
    const snapshot = snapshotAt(s, tick, this.legacy);
    this.push({
      v: 1,
      t: "welcome",
      re,
      p: {
        protocol: 1,
        sessionId: SESSION_ID,
        serverTimeMs: serverMs(tick),
        tickHz: 60,
        ...(snapshot === null ? {} : { snapshot }),
        ...this.#recent(),
      },
    });
    this.welcomed = true;
  }

  #recent() {
    const { tick, script: s } = this.now();
    return this.history ? { recentResults: resultsAt(s, tick) } : {};
  }

  answerSync(re: string): void {
    const { tick, script: s } = this.now();
    const snapshot = snapshotAt(s, tick, this.legacy);
    this.push(
      snapshot === null
        ? { v: 1, t: "error", re, p: { code: "server-busy", retryable: true } }
        : { v: 1, t: "sync.snapshot", re, p: { snapshot, ...this.#recent() } },
    );
  }

  encode(m: Draft, seq = ++this.seq): string {
    const e = encodeServerFrame({ ...m, seq, ts: serverMs(this.now().tick) } as ServerMessageInput);
    if (!e.ok) throw new Error(`fixture refused: ${e.detail}`);
    return e.frame;
  }

  push(m: Draft): void {
    this.deliver(this.encode(m));
  }
}
