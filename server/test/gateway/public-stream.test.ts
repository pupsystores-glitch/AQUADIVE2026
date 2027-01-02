// P8-5: the protocol v1 public round stream. PLAY MONEY ONLY; loopback only.
//
// The path under test is the real one: a public round source → SpectateBroadcaster →
// PublicationGate → PublicRoundStream → GatewayConnection → bytes, read with the protocol's client
// decoder. The source is scripted (`ScriptedSource` restates the scheduler's public timeline, so
// every fact and every secret is known to the test), except in the last block, where the harness
// runs the real isolated Authority. The gate's lease and evidence are stand-ins: no database.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  decodeServerFrame,
  MAX_BOOST_TICKS,
  MAX_BOOSTS_PER_TICK,
  MAX_RECENT_RESULTS,
} from "../../../src/protocol";
import { buildApp } from "../../src/app";
import { ENV, IDENTITY_ENV } from "../../src/config";
import { FAIRNESS_DEV_VECTORS_V1 } from "../../src/fairness";
import {
  BOOSTS_KEPT,
  BOOSTS_PER_TICK,
  PublicRoundStream,
  RESULTS_KEPT,
} from "../../src/gateway/broadcast";
import { GatewayConnection, MAX_UNSENT_BYTES } from "../../src/gateway/connection";
import { isLoopbackPeer } from "../../src/gateway/server";
import type { GatewaySocket } from "../../src/gateway/socket";
import { SpectateBroadcaster, type SpectateSource } from "../../src/gateway/spectate/broadcaster";
import { PublicationGate } from "../../src/persistence/publication-gate";
import { clientFrame, connect, handshake, helloFrame, type TestClient } from "../helpers/client";
import { buildServer, SERVER } from "../helpers/engine-build";
import { startServer, testConfig, waitFor } from "../helpers/server";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const CHAIN = { fv: 1, hash: "c0".repeat(32) };
const T0 = 1_800_000_000_000;

// ---- Scripted rounds -----------------------------------------------------------------------------

/** mulberry32: a small seeded generator for the scripts (test data only). */
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

interface Script {
  readonly number: number;
  readonly roundId: string;
  readonly opensAt: number;
  readonly dive: number;
  readonly exit: number;
  readonly ends: number;
  readonly crashAt: number | null;
  readonly jackpot: number | null;
  readonly chests: [number, number, number] | null;
  readonly boosts: readonly number[];
  readonly at: (diveTick: number) => number;
}

type Shape = Pick<Script, "crashAt" | "jackpot" | "chests" | "boosts"> & { readonly ticks: number };

function shapes(count: number, seed: number): Shape[] {
  const r = prng(seed);
  return Array.from({ length: count }, (_, i) => {
    const floor = i % 5 === 3;
    // The shortest and the longest possible dives are in every run.
    const ticks = i === 0 ? 1 : i === 3 ? 1290 : 1 + Math.floor(r() * (r() < 0.1 ? 1290 : 250));
    const value = (base: number, span: number) => base + r() * span + 0.000123456789;
    // One, two or three on a tick, and rarely the same tick again: never more than three.
    const boosts: number[] = [];
    while (r() < 0.5) {
      const tick = 1 + Math.floor(r() * ticks);
      for (let n = 1 + Math.floor(r() * 3); n > 0; n--) {
        if (boosts.filter((b) => b === tick).length < BOOSTS_PER_TICK) boosts.push(tick);
      }
    }
    return {
      ticks,
      crashAt: floor ? null : ticks === 1 ? 1 : value(1 + ticks / 500, 0.001),
      jackpot: floor ? value(50, 400) : null,
      chests: floor ? [value(1, 9), value(1, 9), value(1, 9)] : null,
      boosts: boosts.sort((a, b) => a - b),
    };
  });
}

function timeline(input: readonly Shape[], firstOpening = 240): Script[] {
  let opensAt = firstOpening;
  return input.map(({ ticks, ...s }, i) => {
    const dive = opensAt + 300;
    const exit = dive + ticks;
    const ends = exit + (s.jackpot === null ? 144 : 84 + 360 + 132);
    const script: Script = {
      ...s,
      number: i + 1,
      roundId: createHash("sha256").update(`script round ${i}`).digest("hex"),
      ...{ opensAt, dive, exit, ends },
      at: (k) => 1 + k / 500 + k / 1e9,
    };
    opensAt = ends;
    return script;
  });
}

/** The scheduler's public events of a list of rounds, in its order (ends before openings). */
function eventsOf(rounds: readonly Script[]): Json[] {
  const out: [number, number, Json][] = [];
  const add = (tick: number, order: number, type: string, round: number | null, fields = {}) =>
    out.push([tick, order, { tick, type, round, ...fields }]);
  add(0, 0, "scheduler.started", null, { firstOpeningTick: rounds[0]!.opensAt });
  for (const r of rounds) {
    const n = r.number;
    // A round is admitted 240 ticks into the previous one, before its opening: an early fact.
    const admittedAt = n === 1 ? r.opensAt : rounds[n - 2]!.opensAt + 240;
    add(admittedAt, 2, "round.admitted", n, { roundId: r.roundId, chainIndex: n });
    add(r.opensAt, 3, "round.betting", n, { roundId: r.roundId, closesAtTick: r.dive });
    add(r.dive, 0, "round.dive", n);
    for (const b of r.boosts) add(r.dive + b, 0, "round.boost", n);
    if (r.jackpot === null) {
      add(r.exit, 1, "round.crashed", n, { crashAt: r.crashAt, endsAtTick: r.ends });
    } else {
      add(r.exit, 1, "round.impact", n, { jackpot: r.jackpot, bonusAtTick: r.exit + 84 });
      add(r.exit + 84, 1, "round.bonus", n, { closesAtTick: r.exit + 444 });
      add(r.exit + 444, 1, "round.chests", n, { chests: r.chests, endsAtTick: r.ends });
    }
    const outcome = r.jackpot === null ? "crash" : "floor";
    add(r.ends, 1, "round.ended", n, { outcome, reveal: "deferred" });
  }
  out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return out.map(([, , e], i) => ({ seq: i + 1, ...e }));
}

/** What is public at `tick`, from the script alone. */
function truth(rounds: readonly Script[], tick: number) {
  const r = rounds.find((x) => x.opensAt <= tick && tick < x.ends);
  if (r === undefined) return null;
  const since = tick - r.exit;
  const phase =
    tick < r.dive
      ? "betting"
      : since < 0
        ? "diving"
        : r.jackpot === null
          ? "crashed"
          : since < 84
            ? "impact"
            : since < 444
              ? "bonus"
              : "chests";
  return { r, phase };
}

class ScriptedSource implements SpectateSource {
  tick = 0;
  cursor = 0;
  readonly events_: Json[];
  halted: Json = null;
  constructor(readonly rounds: readonly Script[]) {
    this.events_ = eventsOf(rounds);
  }
  async snapshot() {
    return { snapshot: this.state() };
  }
  state(): Json {
    const now = truth(this.rounds, this.tick);
    let lastSeq = this.cursor;
    while ((this.events_[lastSeq]?.tick ?? Infinity) <= this.tick) lastSeq += 1;
    let round = null;
    if (now !== null && this.halted === null) {
      const { r, phase } = now;
      const diving = phase === "diving";
      const starts = { betting: r.opensAt, diving: r.dive, bonus: r.exit + 84 } as Json;
      const ends = { betting: r.dive, diving: null, impact: r.exit + 84, bonus: r.exit + 444 };
      round = {
        number: r.number,
        roundId: r.roundId,
        chainIndex: r.number,
        openedAtTick: r.opensAt,
        bettingClosesAtTick: r.dive,
        phase,
        phaseStartTick: starts[phase] ?? (phase === "chests" ? r.exit + 444 : r.exit),
        phaseEndsAtTick: phase in ends ? (ends as Json)[phase] : r.ends,
        multiplier: diving
          ? r.at(this.tick - r.dive)
          : phase === "betting"
            ? null
            : (r.crashAt ?? r.jackpot),
        crashAt: phase === "crashed" ? r.crashAt : null,
        jackpot: ["impact", "bonus", "chests"].includes(phase) ? r.jackpot : null,
        chests: phase === "chests" ? r.chests : null,
        boosts: r.boosts.filter((b) => r.dive + b <= this.tick).length,
        reveal: null,
      };
    }
    return {
      schema: "aquadive.scheduler.snapshot",
      version: 1,
      state: this.halted === null ? "running" : "halted",
      tick: this.tick,
      lastSeq,
      lastRound: now?.r.number ?? 0,
      round,
      halting: null,
      halted: this.halted,
    };
  }
  async events(limit = 256) {
    const due = this.events_.slice(this.cursor).slice(0, limit);
    const events = due.filter((e) => e.tick <= this.tick);
    this.cursor += events.length;
    return { events, more: false };
  }
}

// ---- A protocol v1 client ------------------------------------------------------------------------

/** Follows the stream as a v1 client would: messages and snapshots only. */
class Follower {
  readonly texts: string[] = [];
  readonly rounds = new Map<string, Json>();
  /** The live round as this client knows it. */
  view: Json = null;
  seq = 0;
  errors: Json[] = [];
  snapshots: Json[] = [];
  /** Completed rounds, newest first: the last list received, then one more per `round.ended`. */
  history: Json[] = [];
  syncs = 0;

  take(text: string): Json {
    this.texts.push(text);
    const d = decodeServerFrame(text);
    if (!d.ok) throw new Error(`invalid frame: ${d.detail}`);
    const m = d.msg as Json;
    expect(m.seq).toBe(this.seq + 1);
    this.seq = m.seq;
    const p = m.p;
    const known = this.view !== null && this.view.roundId === p.roundId;
    switch (m.t) {
      case "welcome":
      case "sync.snapshot":
        this.history = p.recentResults;
        if (p.snapshot) this.adopt(p.snapshot);
        else this.view = null;
        break;
      case "error":
        this.errors.push(m);
        break;
      case "round.betting": {
        expect(this.view).toBeNull();
        const { roundId, roundNumber, commitment } = p;
        this.rounds.set(roundId, { roundNumber, commitment, boosts: [], samples: [] });
        this.view = { roundId, phase: "betting", closes: p.closesAtServerMs };
        expect(p.bettingMs).toBe(5000);
        break;
      }
      default: {
        if (!known) throw new Error(`${m.t} for a round this client does not know`);
        this.round(m.t, p);
      }
    }
    return m;
  }

  private round(t: string, p: Json) {
    const r = this.rounds.get(p.roundId) ?? {};
    const v = this.view;
    const phase = (from: string, to: string) => {
      expect(v.phase).toBe(from);
      this.view = { ...v, phase: to };
    };
    if (t === "round.dive") {
      phase("betting", "diving");
      this.view.start = p.startServerMs;
    } else if (t === "round.sync") {
      expect(v.phase).toBe("diving");
      expect(p.tick).toBeGreaterThan(v.tick ?? -1);
      this.view = { ...v, tick: p.tick, multiplier: p.multiplier };
      r.samples?.push([p.tick, p.multiplier]);
      this.syncs += 1;
    } else if (t === "round.boost") {
      expect(v.phase).toBe("diving");
      expect(p).not.toHaveProperty("creatureId");
      r.boosts?.push(p.tick);
    } else if (t === "round.crashed") {
      phase("diving", "crashed");
      Object.assign(this.view, { tick: p.tick, multiplier: p.multiplier });
      r.crash = [p.tick, p.multiplier];
    } else if (t === "round.impact") {
      phase("diving", "impact");
      Object.assign(this.view, { tick: p.tick, multiplier: p.jackpotMultiplier });
      r.impact = [p.tick, p.jackpotMultiplier];
    } else if (t === "round.bonus") {
      phase("impact", "bonus");
      this.view.pickCloses = p.pickClosesAtServerMs;
      expect(p.pickWindowMs).toBe(6000);
    } else if (t === "round.chests") {
      phase("bonus", "reveal");
      this.view.chests = p.chests;
      r.chests = p.chests;
    } else if (t === "round.ended") {
      expect(["crashed", "reveal"]).toContain(v.phase);
      r.ended = p;
      const multiplier = p.crashMultiplier ?? p.jackpotMultiplier;
      const { roundId, outcome } = p;
      this.history = [{ roundId, outcome, multiplier }, ...this.history].slice(0, 12);
      this.view = null;
    } else throw new Error(`unexpected ${t}`);
  }

  private adopt(s: Json) {
    this.snapshots.push(s);
    const at = s.crash ?? s.impact ?? s.dive;
    this.view = {
      roundId: s.roundId,
      phase: s.phase,
      tick: at?.tick,
      multiplier: at?.multiplier ?? at?.jackpotMultiplier,
      chests: s.bonus?.chests,
    };
  }

  /** What two clients must agree on. */
  get core() {
    const v = this.view;
    return v && [v.roundId, v.phase, v.tick ?? null, v.multiplier ?? null, v.chests ?? null];
  }
}

class FakeSocket implements GatewaySocket {
  readyState = 1;
  bufferedAmount = 0;
  closed: [number, string] | null = null;
  readonly on_ = new Map<string, (...a: any[]) => void>();
  constructor(readonly receive: (text: string) => void) {}
  send(data: string) {
    this.receive(data);
  }
  close(code: number, reason: string) {
    this.closed ??= [code, reason];
    this.readyState = 3;
    this.on_.get("close")?.(code);
  }
  terminate() {
    this.close(1006, "");
  }
  ping() {}
  on(event: string, listener: (...a: any[]) => void) {
    this.on_.set(event, listener);
  }
  say(text: string) {
    this.on_.get("message")!(Buffer.from(text), false);
  }
}

const silent: Json = { info() {}, debug() {}, warn() {}, error() {} };

interface RigOptions {
  readonly mayPublish?: (round: number) => string | null;
  readonly rounds: readonly Script[];
}

/** Source → broadcaster → gate → stream; time moves only with `to`. */
function rig({ rounds, mayPublish }: RigOptions) {
  const source = new ScriptedSource(rounds);
  const wallClockMs = () => T0 + (source.tick * 1000) / 60;
  const failures: string[] = [];
  const stream = new PublicRoundStream({
    commitment: CHAIN,
    wallClockMs,
    onFailure: (r) => failures.push(r),
  });
  let opening = 0;
  const lease = {
    fenceAfterMs: 1e9,
    state: "held",
    canPublish: () => true,
    confirm: async () => true,
    revoke: () => undefined,
  };
  const withheld: number[] = [];
  const gate = new PublicationGate(
    lease,
    {
      mayPublish: () => mayPublish?.(opening + 1) ?? null,
      published: (n) => void (opening = n),
      withheld: (o) => void withheld.push(o.chainRound),
    },
    { onRevoked: (why) => stream.fail(why) },
  );
  const broadcaster = new SpectateBroadcaster(source, { intervalMs: 2_000_000_000 });
  const approved: string[] = [];
  broadcaster.subscribe(gate.witness);
  broadcaster.subscribe(
    gate.wrap((f) => {
      approved.push(f);
      stream.accept(f);
    }),
  );
  let started = false;
  cleanups.push(() => broadcaster.stop());
  const poll = async () => {
    if (!started) broadcaster.start();
    started = true;
    await broadcaster.poll();
    await gate.idle();
  };
  return {
    ...{ source, stream, gate, broadcaster, failures, withheld, approved },
    async to(tick: number) {
      if (!started) await poll();
      source.tick = tick;
      await poll();
    },
    join(follower = new Follower()) {
      const socket = new FakeSocket((text) => follower.take(text));
      let now = 0;
      const connection = new GatewayConnection({
        socket,
        connectionId: randomUUID(),
        log: silent,
        limits: testConfig(),
        onClosed: () => undefined,
        wallClockMs: () => Math.round(wallClockMs()),
        monotonic: () => (now += 1000), // the rate limit is not under test
        rounds: stream,
      });
      connection.start();
      cleanups.push(() => socket.close(1000, ""));
      socket.say(helloFrame());
      return {
        socket,
        connection,
        follower,
        sync: () => socket.say(clientFrame("sync.request", {})),
      };
    },
  };
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** The script's view of the live round, in the form of `Follower.core`. */
function expected(rounds: readonly Script[], tick: number) {
  const now = truth(rounds, tick);
  if (now === null) return null;
  const { r, phase } = now;
  const id = r.roundId;
  if (phase === "betting") return [id, phase, null, null, null];
  if (phase === "diving") return [id, phase, tick - r.dive, String(r.at(tick - r.dive)), null];
  const value = String(r.crashAt ?? r.jackpot);
  const chests = phase === "chests" ? r.chests!.map(String) : null;
  return [id, phase === "chests" ? "reveal" : phase, r.exit - r.dive, value, chests];
}

/** The snapshot's `dive` at `tick`, from the script alone; `from`: the frame before the last one. */
function expectedDive(rounds: readonly Script[], tick: number, from: number) {
  const now = truth(rounds, tick);
  if (now === null || now.phase === "betting") return undefined;
  const { r, phase } = now;
  return {
    startServerMs: expect.any(String),
    boostTicks: r.boosts.filter((b) => r.dive + b <= tick),
    // The last sample, or any tick before the ending if that came in a later frame.
    ...(phase === "diving"
      ? { tick: tick - r.dive, multiplier: String(r.at(tick - r.dive)) }
      : { tick: expect.any(Number), multiplier: expect.any(String) }),
    ...(phase !== "diving" && from < r.exit
      ? from >= r.dive
        ? { tick: from - r.dive, multiplier: String(r.at(from - r.dive)) }
        : { tick: 0, multiplier: "1" }
      : {}),
  };
}

/** The script's completed rounds at `tick`, newest first. */
const completed = (rounds: readonly Script[], tick: number) =>
  rounds
    .filter((r) => r.ends <= tick)
    .slice(-12)
    .reverse()
    .map((r) => ({
      roundId: r.roundId,
      roundNumber: String(r.number),
      outcome: r.jackpot === null ? "crash" : "jackpot",
      multiplier: String(r.crashAt ?? r.jackpot),
    }));

// ---- Acceptance ----------------------------------------------------------------------------------

describe("a v1 client follows the public rounds", () => {
  it("1,000 scripted rounds: every published fact, joins, resyncs, and no early secret", async () => {
    const rounds = timeline(shapes(1000, 85));
    const t = rig({ rounds });
    const main = t.join();
    const r = prng(7);
    let other = t.join();
    let joins = 0;
    let resyncs = 0;
    const phases = new Set<string>();
    const steps = [6, 6, 7, 11, 23, 60];
    const last = rounds.at(-1)!;
    let current = 0;
    let diveChecks = 0;
    let boostsSeen = 0;
    for (let tick = 0; tick < last.ends;) {
      const from = tick;
      tick = Math.min(last.ends, tick + steps[Math.floor(r() * steps.length)]!);
      const before = [main.follower.texts.length, other.follower.texts.length];
      await t.to(tick);
      if (r() < 0.03) {
        other.socket.close(1000, "");
        other = t.join();
        before[1] = 0;
        joins += 1;
        const snapshot = other.follower.snapshots[0];
        if (snapshot) phases.add(snapshot.phase);
      }
      if (r() < 0.03) {
        const n = main.follower.snapshots.length;
        const held = main.follower.core;
        main.sync();
        // The snapshot is exactly what the stream had already said.
        expect(main.follower.core).toEqual(held);
        expect(main.follower.snapshots.length + main.follower.errors.length).toBeGreaterThan(n);
        resyncs += 1;
      }
      // The dive in a snapshot taken now: the published boosts, no more and no fewer.
      const seen = t.stream.snapshot();
      if (seen !== null) {
        const dive = expectedDive(rounds, tick, from);
        expect(seen.dive).toEqual(dive);
        if (dive !== undefined) diveChecks += 1;
        boostsSeen += dive?.boostTicks.length ?? 0;
        const live = main.follower.rounds.get(seen.roundId);
        if (dive !== undefined) expect(seen.dive!.boostTicks).toEqual(live.boosts);
      }
      const want = expected(rounds, tick);
      expect(main.follower.core).toEqual(want);
      expect(other.follower.core).toEqual(want);
      // Completed rounds: the server's list, and what any client makes of its messages.
      const done = completed(rounds, tick);
      expect(t.stream.recentResults()).toEqual(done);
      const core = (h: Json[]) => h.map((x) => [x.roundId, x.outcome, x.multiplier]);
      for (const c of [main, other]) expect(core(c.follower.history)).toEqual(core(done));

      // Secrecy: nothing of this tick's messages is ahead of the script.
      while (current < rounds.length - 1 && rounds[current]!.ends <= tick) current += 1;
      const fresh = [
        ...main.follower.texts.slice(before[0]),
        ...other.follower.texts.slice(before[1]),
      ].join("\n");
      for (const s of rounds.slice(current, current + 2)) {
        const hidden: string[] = [];
        if (tick < s.opensAt) hidden.push(s.roundId);
        if (tick < s.exit && s.crashAt !== 1) hidden.push(String(s.crashAt ?? s.jackpot));
        if (s.chests && tick < s.exit + 444) hidden.push(...s.chests.map(String));
        for (const h of hidden) expect(fresh.includes(h), `round ${s.number} early`).toBe(false);
      }
      expect(fresh).not.toMatch(
        /"(server|world)?seed"|"(reveal|salt|boost|worldY|world|creature\w*|crashAt|ends\w*)":/i,
      );
    }
    expect(t.failures).toEqual([]);
    expect(t.stream.stale).toBe(0);
    expect(diveChecks).toBeGreaterThan(5000);
    expect(boostsSeen).toBeGreaterThan(5000);
    expect(joins).toBeGreaterThan(200);
    expect(resyncs).toBeGreaterThan(200);
    expect([...phases].sort()).toEqual(
      ["betting", "bonus", "crashed", "diving", "impact", "reveal"].sort(),
    );

    // Everything in scope, reconstructed from the messages alone.
    expect(main.follower.rounds.size).toBe(1000);
    for (const s of rounds) {
      const got = main.follower.rounds.get(s.roundId);
      const terminalTick = s.exit - s.dive;
      const { roundId } = s;
      expect(got).toMatchObject({
        roundNumber: String(s.number),
        commitment: { fv: 1, chainIndex: String(s.number), hash: CHAIN.hash },
        boosts: s.boosts,
      });
      for (const [k, m] of got.samples) expect(m).toBe(String(s.at(k)));
      if (s.jackpot === null) {
        const crashMultiplier = String(s.crashAt);
        expect(got.crash).toEqual([terminalTick, crashMultiplier]);
        expect(got.ended).toEqual({ roundId, outcome: "crash", terminalTick, crashMultiplier });
      } else {
        const jackpotMultiplier = String(s.jackpot);
        const chests = s.chests!.map(String);
        expect(got.impact).toEqual([terminalTick, jackpotMultiplier]);
        expect(got.chests).toEqual(chests);
        expect(got.ended).toEqual({
          ...{ roundId, outcome: "jackpot", terminalTick, jackpotMultiplier, chests },
        });
      }
    }
  }, 240_000);

  it("server times agree with the ticks, and the snapshot repeats those of the messages", async () => {
    const [crash, floor] = timeline([
      { ticks: 40, crashAt: 1.5, jackpot: null, chests: null, boosts: [] },
      { ticks: 40, crashAt: null, jackpot: 60.5, chests: [2, 3, 4], boosts: [] },
    ]) as [Script, Script];
    const t = rig({ rounds: [crash, floor] });
    const c = t.join();
    const at = (tick: number) => String(Math.round(T0 + (tick * 1000) / 60));
    await t.to(crash.opensAt + 4); // seen 4 ticks late
    expect(c.follower.view.closes).toBe(at(crash.dive));
    c.sync();
    expect(c.follower.snapshots.at(-1).betting).toEqual({ closesAtServerMs: at(crash.dive) });
    await t.to(crash.dive + 5);
    expect(c.follower.view.start).toBe(at(crash.dive));
    await t.to(crash.dive + 11);
    c.sync();
    expect(c.follower.snapshots.at(-1)).toMatchObject({
      dive: { startServerMs: at(crash.dive), tick: 11 },
      serverTimeMs: at(crash.dive + 11),
      feed: { players: 0, totalStakeMinor: "0", recent: [] },
    });
    for (const k of [floor.opensAt, floor.dive, floor.exit, floor.exit + 90]) await t.to(k);
    expect(c.follower.view.pickCloses).toBe(at(floor.exit + 444));
    c.sync();
    // How long ago the dive ended can be told from one snapshot.
    expect(c.follower.snapshots.at(-1)).toMatchObject({
      dive: { startServerMs: at(floor.dive), tick: 0, multiplier: "1", boostTicks: [] },
      serverTimeMs: at(floor.exit + 90),
    });
    expect(c.follower.snapshots.at(-1).bonus).toEqual({
      pickClosesAtServerMs: at(floor.exit + 444),
    });
  });
});

describe("the rhythm says nothing about the crash", () => {
  it("one round.sync per approved frame while diving; equal rounds are equal until the crash", async () => {
    const run = async (ticks: number, crashAt: number) => {
      const rounds = timeline([{ ticks, crashAt, jackpot: null, chests: null, boosts: [] }]);
      const t = rig({ rounds });
      const c = t.join();
      const perFrame: string[][] = [];
      for (let tick = 6; tick <= 540 + 300; tick += 6) {
        const n = c.follower.texts.length;
        await t.to(tick);
        // The request id of the welcome is random; round frames carry none.
        perFrame.push(c.follower.texts.slice(n));
      }
      return { perFrame, exit: rounds[0]!.exit };
    };
    const a = await run(100, 1.2345678);
    const b = await run(280, 1.9876543);
    const types = (frames: string[][]) => frames.map((f) => f.map((m) => JSON.parse(m).t).join());
    const crashFrame = Math.ceil(a.exit / 6) - 1;
    expect(types(a.perFrame)[crashFrame]).toBe("round.crashed");
    // Byte for byte the same up to the frame of the earlier crash.
    expect(a.perFrame.slice(0, crashFrame)).toEqual(b.perFrame.slice(0, crashFrame));
    const dive = types(b.perFrame).slice(540 / 6 - 1, Math.ceil(b.exit / 6) - 1);
    expect(dive.length).toBe(47);
    expect(dive[0]).toBe("round.dive,round.sync");
    expect(new Set(dive.slice(1))).toEqual(new Set(["round.sync"]));
  });

  it("at the real cadence: a sync every 100 ms up to the crash, none after it", async () => {
    vi.useFakeTimers();
    const rounds = timeline(
      [{ ticks: 120, crashAt: 1.5, jackpot: null, chests: null, boosts: [] }],
      6,
    );
    const source = new ScriptedSource(rounds);
    const stream = new PublicRoundStream({ commitment: CHAIN });
    const times: number[] = [];
    let crashed = 0;
    stream.subscribe({
      deliver: (ms) => {
        for (const m of ms) {
          if (m.t === "round.sync") times.push(Date.now());
          if (m.t === "round.crashed") crashed = Date.now();
        }
      },
      roundSourceLost: () => undefined,
    });
    const b = new SpectateBroadcaster(source, { intervalMs: 100 });
    b.subscribe(stream.accept);
    b.start();
    const start = Date.now();
    for (let i = 0; i < 90; i++) {
      source.tick = Math.floor(((Date.now() - start) * 60) / 1000);
      await vi.advanceTimersByTimeAsync(100);
    }
    b.stop();
    expect(times.length).toBeGreaterThanOrEqual(19);
    const gaps = new Set(times.slice(1).map((x, i) => x - times[i]!));
    expect([...gaps]).toEqual([100]);
    expect(crashed - times.at(-1)!).toBe(100);
  });
});

describe("withdrawn openings", () => {
  it("never appear: not in messages, snapshots, welcomes or after a resync", async () => {
    const rounds = timeline(shapes(4, 3));
    const t = rig({ rounds, mayPublish: (n) => (n === 3 ? "evidence-stale" : null) });
    const c = t.join();
    for (let tick = 6; tick <= rounds[3]!.exit; tick += 6) await t.to(tick);
    expect(t.withheld).toEqual([3]);
    expect(t.stream.state).toBe("open");
    expect(c.follower.rounds.size).toBe(2);
    expect(c.follower.rounds.get(rounds[1]!.roundId).ended).toBeDefined();
    expect(c.follower.core).toBeNull();
    c.sync();
    expect(c.follower.errors.at(-1).p).toEqual({ code: "server-busy", retryable: true });
    const late = t.join();
    expect(late.follower.snapshots).toEqual([]);
    // No live round, and still the two completed ones; never the withdrawn one.
    expect(late.follower.history).toEqual(completed(rounds.slice(0, 2), 1e9));
    const all = [...c.follower.texts, ...late.follower.texts].join("\n");
    for (const s of rounds.slice(2)) expect(all).not.toContain(s.roundId);
    // The scheduler's own early announcement of round 3 was in an approved frame.
    expect(t.approved.join("\n")).toContain(rounds[2]!.roundId);
  });
});

// ---- The stream alone ----------------------------------------------------------------------------

const ONE = timeline([
  { ticks: 60, crashAt: null, jackpot: 88.5, chests: [1.5, 2.5, 3.5], boosts: [7] },
  { ticks: 60, crashAt: 1.25, jackpot: null, chests: null, boosts: [] },
]);

/** The broadcaster's frames for the ticks given. */
async function framesAt(ticks: readonly number[], rounds = ONE) {
  const source = new ScriptedSource(rounds);
  const frames: string[] = [];
  const b = new SpectateBroadcaster(source, { intervalMs: 2_000_000_000 });
  b.subscribe((f) => frames.push(f));
  source.tick = ticks[0]!;
  b.start();
  await b.poll();
  for (const tick of ticks.slice(1)) {
    source.tick = tick;
    await b.poll();
  }
  b.stop();
  return frames;
}

function listen(options: { onFailure?: (r: string) => void } = {}) {
  const stream = new PublicRoundStream({ commitment: CHAIN, wallClockMs: () => T0, ...options });
  const got: Json[] = [];
  let lost = 0;
  stream.subscribe({ deliver: (ms) => got.push(...ms), roundSourceLost: () => void (lost += 1) });
  return { stream, got, lost: () => lost };
}

describe("older, missing and contradictory frames", () => {
  const [r1, r2] = ONE as [Script, Script];

  it("an older frame changes nothing and is not sent", async () => {
    const frames = await framesAt([r1.opensAt, r1.dive + 5, r1.dive + 20, r1.exit]);
    const { stream, got } = listen();
    for (const f of frames) stream.accept(f);
    const before = stream.snapshot();
    const n = got.length;
    expect(before).toMatchObject({ phase: "impact" });
    for (const f of frames.slice(0, 3)) stream.accept(f);
    expect([stream.stale, stream.state, got.length]).toEqual([3, "open", n]);
    expect(stream.snapshot()).toEqual(before);
  });

  it("a repeated frame repeats no event", async () => {
    const frames = await framesAt([r1.opensAt, r1.exit]);
    const { stream, got } = listen();
    for (const f of [frames[0]!, frames[0]!, frames[1]!, frames[1]!]) stream.accept(f);
    expect(got.map((m) => m.t)).toEqual([
      "round.betting",
      "round.dive",
      "round.boost",
      "round.impact",
    ]);
  });

  it.each([
    ["a missing frame", (f: string[]) => [f[0]!, f[2]!]],
    ["unreadable text", (f: string[]) => [f[0]!, "{"]],
    ["another channel's frame", (f: string[]) => [f[0]!, f[1]!.replace('"v":0', '"v":1')]],
    ["a crash point while diving", (f: string[]) => [f[0]!, leak(f[1]!, { crashAt: 9.75 })]],
    ["a jackpot while diving", (f: string[]) => [f[0]!, leak(f[1]!, { jackpot: 9.75 })]],
    ["chests while diving", (f: string[]) => [f[0]!, leak(f[1]!, { chests: [9.75, 2, 3] })]],
    ["the dive's end", (f: string[]) => [f[0]!, leak(f[1]!, { phaseEndsAtTick: 975 })]],
    ["another round id", (f: string[]) => [f[0]!, leak(f[1]!, { roundId: "9".repeat(64) })]],
    ["an impossible multiplier", (f: string[]) => [f[0]!, leak(f[1]!, { multiplier: 0.975 })]],
    ["an extra event field", (f: string[]) => [f[0]!, f[1]!.replace('"type":', '"x":975,"type":')]],
  ])("%s ends the stream, sends nothing of it and reports once", async (_name, choose) => {
    const frames = await framesAt([r1.opensAt, r1.dive + 20, r1.exit]);
    const onFailure = vi.fn();
    const { stream, got, lost } = listen({ onFailure });
    for (const f of choose(frames)) stream.accept(f);
    expect(stream.state).toBe("failed");
    expect(got.map((m) => m.t)).toEqual(["round.betting"]);
    expect(stream.snapshot()).toBeNull();
    stream.accept(frames[1]!);
    expect(got).toHaveLength(1);
    expect([lost(), onFailure.mock.calls]).toEqual([1, [["frame-refused"]]]);
    expect(stream.subscribers).toBe(0);
  });

  it("a stream that starts inside a round takes it from the state, or waits for the next", async () => {
    const joinAt = async (tick: number) => {
      const [f] = await framesAt([tick]);
      const { state } = JSON.parse(f!);
      const s = listen();
      s.stream.accept(JSON.stringify({ ...JSON.parse(f!), join: true, events: [], state }));
      return s;
    };
    for (const [tick, phase] of [
      [r1.opensAt + 1, "betting"],
      [r1.dive + 9, "diving"],
      [r1.exit + 1, "impact"],
      [r2.exit + 1, "crashed"],
    ] as const) {
      const s = await joinAt(tick);
      expect(s.stream.snapshot()).toMatchObject({ phase });
    }
    const all = await framesAt([r1.exit + 100, r1.exit + 200, r2.opensAt + 2, r2.dive + 3]);
    const s = await joinAt(r1.exit + 100);
    for (const f of all.slice(1, 2)) s.stream.accept(f);
    // The bonus does not say when the impact was: nothing is reported rather than invented.
    expect([s.stream.state, s.stream.snapshot(), s.got]).toEqual(["open", null, []]);
    for (const f of all.slice(2)) s.stream.accept(f);
    expect(s.got.map((m) => m.t)).toEqual(["round.betting", "round.dive", "round.sync"]);
    expect(s.stream.snapshot()).toMatchObject({ roundId: r2.roundId, dive: { tick: 3 } });
  });

  it("an interrupted round is no longer reported", async () => {
    const source = new ScriptedSource(ONE);
    const { stream, got } = listen();
    const b = new SpectateBroadcaster(source, { intervalMs: 2_000_000_000 });
    b.subscribe(stream.accept);
    source.tick = r1.dive + 10;
    b.start();
    await b.poll();
    expect(stream.snapshot()).not.toBeNull();
    source.tick += 1;
    source.halted = { reason: "source-lost", tick: source.tick, interruptedRound: 1 };
    source.events_.splice(source.cursor, Infinity, {
      ...{ seq: source.cursor + 1, tick: source.tick, type: "scheduler.halted", round: null },
      ...{ reason: "source-lost", interruptedRound: 1 },
    });
    const n = got.length;
    await b.poll();
    b.stop();
    expect([stream.state, stream.snapshot(), got.length]).toEqual(["open", null, n]);
    expect(stream.recentResults()).toEqual([]);
  });

  it("completed rounds: at round.ended and not before, once, and as a copy", async () => {
    expect(RESULTS_KEPT).toBe(MAX_RECENT_RESULTS);
    const ticks = [r1.opensAt, r1.dive + 5, r1.exit, r1.exit + 90, r1.ends - 1, r1.ends, r2.exit];
    const frames = await framesAt(ticks);
    const { stream } = listen();
    for (const [i, f] of frames.entries()) {
      stream.accept(f);
      stream.accept(f); // repeated
      expect(stream.recentResults()).toEqual(completed(ONE, ticks[i]!));
    }
    expect(stream.recentResults()).toMatchObject([{ outcome: "jackpot", multiplier: "88.5" }]);
    stream.recentResults().length = 0;
    expect(stream.recentResults()).toHaveLength(1);
    // A new process has none of them.
    expect(listen().stream.recentResults()).toEqual([]);
  });

  describe("published boosts in the snapshot (P8-6 phase 2)", () => {
    const boosted = (boosts: number[], ticks = 200) =>
      timeline([
        { ticks, crashAt: 1.5, jackpot: null, chests: null, boosts },
        { ticks: 60, crashAt: 1.25, jackpot: null, chests: null, boosts: [] },
      ]) as [Script, Script];
    const play = async (rounds: Script[], ticks: number[]) => {
      const frames = await framesAt(ticks, rounds);
      const s = listen();
      const dives = frames.map((f) => {
        s.stream.accept(f);
        return s.stream.snapshot()?.dive;
      });
      return { ...s, dives };
    };

    it("just before, on and after each boost; kept after the crash; gone with the round", async () => {
      const [a, b] = boosted([20, 21, 90, 199]);
      const d = a.dive;
      const at = [
        a.opensAt,
        d,
        d + 19,
        d + 20,
        d + 22,
        d + 89,
        d + 90,
        d + 198,
        a.exit,
        a.ends - 1,
      ];
      const { stream, dives } = await play([a, b], [...at, a.ends, b.dive, b.dive + 3]);
      expect(dives.map((x) => x?.boostTicks)).toEqual([
        ...[undefined, [], [], [20], [20, 21], [20, 21], [20, 21, 90], [20, 21, 90]],
        ...[[20, 21, 90, 199], [20, 21, 90, 199], undefined, [], []],
      ]);
      // The boost of the crash's own frame comes after the last sample.
      expect(dives[8]).toMatchObject({ tick: 198 });
      // A snapshot is a copy.
      stream.snapshot()!.dive!.boostTicks!.push(1);
      expect(stream.snapshot()!.dive!.boostTicks).toEqual([]);
    });

    it("two and three boosts on one tick are listed, one entry each", async () => {
      const [a, b] = boosted([20, 20, 90, 90, 90]);
      const ticks = [a.opensAt, a.dive + 10, a.dive + 30, a.dive + 100, a.exit, a.ends, b.dive + 3];
      const { stream, got, dives } = await play([a, b], ticks);
      const all = [20, 20, 90, 90, 90];
      expect(dives.map((x) => x?.boostTicks)).toEqual([
        ...[undefined, [], [20, 20], all, all, undefined, []],
      ]);
      const sent = got.filter((m) => m.t === "round.boost").map((m) => m.p.tick);
      expect(sent).toEqual(all);
      expect(stream.state).toBe("open");
    });

    it("a fourth on one tick is beyond the protocol: no list until the next round", async () => {
      expect(BOOSTS_PER_TICK).toBe(MAX_BOOSTS_PER_TICK);
      const [a, b] = boosted([20, 20, 20, 20, 90]);
      const { stream, dives } = await play(
        [a, b],
        [a.opensAt, a.dive + 30, a.dive + 100, a.ends, b.dive + 3],
      );
      expect(dives.map((x) => x?.boostTicks)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        [],
      ]);
      expect(dives[2]).not.toHaveProperty("boostTicks");
      expect(stream.state).toBe("open");
    });

    it("a list longer than the protocol's is not sent", async () => {
      expect(BOOSTS_KEPT).toBe(MAX_BOOST_TICKS);
      const many = (n: number) => boosted(Array.from({ length: n }, (_, i) => i + 1));
      for (const [n, kept] of [
        [BOOSTS_KEPT, BOOSTS_KEPT],
        [BOOSTS_KEPT + 1, undefined],
      ] as const) {
        const [a, b] = many(n);
        const { dives } = await play([a, b], [a.opensAt, a.dive + 80, a.dive + 160]);
        expect(dives.at(-1)!.boostTicks?.length).toBe(kept);
      }
    });

    it("a stream that starts inside a dive states the boosts only if there were none", async () => {
      const [a] = boosted([20]);
      for (const [tick, list] of [
        [a.dive + 10, []],
        [a.dive + 30, undefined],
        [a.exit + 5, undefined],
      ] as const) {
        const [f] = await framesAt([tick], [a]);
        const { stream } = listen();
        stream.accept(JSON.stringify({ ...JSON.parse(f!), join: true, events: [] }));
        expect(stream.snapshot()!.dive!.boostTicks).toEqual(list);
      }
    });

    it("a boost from the future, out of order or uncounted ends the stream", async () => {
      const [a] = boosted([20, 60]);
      const ticks = [a.opensAt, a.dive + 30, a.dive + 70];
      const frames = await framesAt(ticks, [a]);
      const move = (tick: number) => {
        const f = JSON.parse(frames[2]!);
        f.events.find((e: Json) => e.type === "round.boost").tick = a.dive + tick;
        return JSON.stringify(f);
      };
      for (const [bad, ok] of [
        [move(71), false],
        [move(30), false],
        [move(12), false],
        [leak(frames[2]!, { boosts: 1 }), false],
        [leak(frames[2]!, { boosts: 3 }), false],
        [move(70), true],
      ] as const) {
        const { stream, got } = listen();
        for (const f of [frames[0]!, frames[1]!]) stream.accept(f);
        const n = got.length;
        stream.accept(bad);
        expect(stream.state).toBe(ok ? "open" : "failed");
        if (!ok) expect([got.length, stream.snapshot()]).toEqual([n, null]);
      }
    });
  });

  it("refuses a commitment that is not one", () => {
    for (const commitment of [
      { fv: 1, hash: "ab" },
      { fv: 1, hash: "C0".repeat(32) },
      { fv: 0, hash: CHAIN.hash },
    ]) {
      expect(() => new PublicRoundStream({ commitment })).toThrow(TypeError);
    }
  });
});

function leak(frame: string, fields: Json): string {
  const f = JSON.parse(frame);
  return JSON.stringify({ ...f, state: { ...f.state, round: { ...f.state.round, ...fields } } });
}

// ---- The gateway ---------------------------------------------------------------------------------

describe("connections", () => {
  it("a slow reader is closed 1013; the others go on", async () => {
    const t = rig({ rounds: ONE });
    const [slow, fine] = [t.join(), t.join()];
    await t.to(ONE[0]!.opensAt);
    slow.socket.bufferedAmount = MAX_UNSENT_BYTES + 1;
    await t.to(ONE[0]!.dive + 6);
    expect(slow.socket.closed).toEqual([1013, "too slow"]);
    expect(t.stream.subscribers).toBe(1);
    expect(fine.follower.view).toMatchObject({ phase: "diving", tick: 6 });
  });

  it("a revoked gate ends the stream: every connection is closed 1011", async () => {
    const t = rig({ rounds: ONE });
    const c = t.join();
    await t.to(ONE[0]!.opensAt);
    t.gate.revoke();
    expect(c.socket.closed).toEqual([1011, "round source unavailable"]);
    expect([t.stream.state, t.stream.snapshot()]).toEqual(["failed", null]);
  });

  it("nothing is sent before the hello", async () => {
    const t = rig({ rounds: ONE });
    const sent: string[] = [];
    const socket = new FakeSocket((x) => sent.push(x));
    const connection = new GatewayConnection({
      ...{ socket, connectionId: randomUUID(), log: silent, limits: testConfig() },
      ...{ onClosed: () => undefined, rounds: t.stream },
    });
    connection.start();
    await t.to(ONE[0]!.opensAt);
    expect([sent, t.stream.subscribers]).toEqual([[], 0]);
    socket.close(1000, "");
  });
});

describe("the exception: off by default, loopback only", () => {
  const stream = () => new PublicRoundStream({ commitment: CHAIN });

  it("the normal server has no round source and no setting for one", async () => {
    const main = readFileSync(join(SERVER, "src", "main.ts"), "utf8");
    expect(main).not.toMatch(/\brounds\b|broadcast|PublicRound/);
    const settings = [...Object.values(ENV), ...Object.values(IDENTITY_ENV)].join();
    expect(settings).not.toMatch(/ROUND|STREAM|PROTOCOL|SPECTATE/);
    const s = await startServer();
    cleanups.push(() => s.close());
    const { client, welcome } = await handshake(s.wsUrl);
    expect(welcome.p).not.toHaveProperty("snapshot");
    expect(welcome.p).not.toHaveProperty("recentResults");
    client.send(clientFrame("sync.request", {}));
    expect(JSON.parse(await client.next())).toMatchObject({ p: { code: "server-busy" } });
    client.close();
  });

  it("refuses a bind address that is not loopback, whatever the override says", async () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10"]) {
      const config = testConfig({
        AQUADIVE_SERVER_HOST: host,
        AQUADIVE_SERVER_ALLOW_NON_LOOPBACK: "true",
      });
      await expect(buildApp(config, { rounds: stream() })).rejects.toThrow(/loopback/);
    }
  });

  it("refuses NODE_ENV=production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await expect(buildApp(testConfig(), { rounds: stream() })).rejects.toThrow(/production/);
  });

  it("knows a loopback peer", () => {
    for (const a of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1"]) {
      expect(isLoopbackPeer(a), a).toBe(true);
    }
    for (const a of ["192.168.1.5", "::ffff:10.0.0.1", "fe80::1", "0.0.0.0", "", "8.8.8.8"]) {
      expect(isLoopbackPeer(a), a).toBe(false);
    }
  });

  it("the harness refuses a wrong or incomplete switch", () => {
    const run = (env: string, ...args: string[]) =>
      spawnSync(process.execPath, [join(SERVER, "dev", "spectate-dev.cjs"), ...args], {
        env: { ...process.env, NODE_ENV: env },
        encoding: "utf8",
        timeout: 15_000,
      });
    for (const value of ["0", "true", "yes", ""]) {
      const r = run("test", "--allow-origin", "http://127.0.0.1:5173", "--protocol-v1", value);
      expect([r.status, r.stderr]).toEqual([2, expect.stringContaining("bad --protocol-v1")]);
    }
    expect(run("test", "--protocol-v1", "1")).toMatchObject({ status: 2 });
    const open = ["--allow-origin", "http://192.168.1.5:5173", "--protocol-v1", "1"];
    expect(run("test", ...open)).toMatchObject({ status: 2 });
    open[1] = "http://127.0.0.1:5173";
    expect(run("production", ...open)).toMatchObject({ status: 2 });
  });
});

describe("over a real loopback socket", () => {
  it("joins mid-round, resyncs, keeps refusing commands, and ends with the server", async () => {
    const source = new ScriptedSource(ONE);
    const rounds = new PublicRoundStream({ commitment: CHAIN });
    const b = new SpectateBroadcaster(source, { intervalMs: 20 });
    b.subscribe(rounds.accept);
    cleanups.push(() => b.stop());
    source.tick = ONE[0]!.dive + 12;
    const config = testConfig({ AQUADIVE_LOG_LEVEL: "silent" });
    const { app, gateway } = await buildApp(config, { rounds });
    await app.listen({ host: config.host, port: 0 });
    let open = true;
    const close = async () => {
      if (open) await app.close();
      open = false;
    };
    cleanups.push(close);
    const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws`;
    b.start();
    await waitFor(() => rounds.snapshot() !== null);

    expect(await connect(url, { origin: null }).opened).toBe(false);
    expect(await connect(url, { origin: "http://evil.example" }).opened).toBe(false);

    const { client, welcome } = await handshake(url);
    expect((welcome.p as Json).snapshot).toMatchObject({
      roundId: ONE[0]!.roundId,
      phase: "diving",
      dive: { tick: 12, multiplier: String(ONE[0]!.at(12)) },
    });
    const roundId = ONE[0]!.roundId;
    const ask = async (t: string, p: unknown) => {
      const id = randomUUID();
      client.send(clientFrame(t, p, id));
      let found: Json;
      await waitFor(
        () => (found = client.messages.map((m) => JSON.parse(m)).find((m) => m.re === id)),
      );
      return found;
    };
    for (const [t, p, code] of [
      ["bet.place", { roundId, slot: 0, amountMinor: "500", currency: "AQC" }, "auth-required"],
      ["bet.cashout", { roundId, slot: 0 }, "auth-required"],
      ["bonus.pick", { roundId, chestId: 1 }, "auth-required"],
      ["auth.resume", { ticket: "q7Lk2V9xPz4mN8bR1cT6yW" }, "server-busy"],
      ["ping", { clientTs: 1 }, "server-busy"],
    ] as const) {
      expect(await ask(t, p), t).toMatchObject({ t: "error", p: { code } });
    }
    source.tick += 30;
    await waitFor(() => client.messages.some((m) => m.includes('"tick":42')));
    // A wrong claim about what it has seen changes nothing.
    const answer = await ask("sync.request", { lastSeq: 999_999, roundId: "0".repeat(64) });
    expect(answer).toMatchObject({ t: "sync.snapshot", p: { snapshot: { dive: { tick: 42 } } } });
    expect(answer.p).not.toHaveProperty("player");

    client.close();
    await client.closed;
    await waitFor(() => gateway.connectionCount() === 0 && rounds.subscribers === 0);
    const again = await handshake(url);
    expect((again.welcome.p as Json).snapshot).toMatchObject({ roundId, dive: { tick: 42 } });
    await close();
    expect(await again.client.closed).toMatchObject({ code: 1001 });
    expect(rounds.state).toBe("closed");
  });
});

// ---- The real Authority --------------------------------------------------------------------------

describe("the harness with the real isolated Authority (compiled)", () => {
  const CRASH = [1.4536530041616833, 1.6369800485860335].map(String); // vectors-v1.json, chain A
  let tmp = "";
  let dist = "";
  let child: ChildProcess | null = null;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "aqd-public-stream-"));
    dist = buildServer(tmp);
  }, 300_000);
  afterAll(() => {
    child?.kill();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("serves rounds 1 and 2 of chain A in v1, next to the unchanged v0 channel", async () => {
    const args = [
      "--port",
      "0",
      "--chain",
      "vectors-A",
      "--dist",
      dist,
      "--stop-on-stdin-end",
      "1",
    ];
    const origin = "http://127.0.0.1:5173";
    const proc = spawn(
      process.execPath,
      [join(SERVER, "dev", "spectate-dev.cjs"), ...args, "--allow-origin", origin].concat(
        "--protocol-v1",
        "1",
      ),
      {
        cwd: SERVER,
        env: { ...process.env, NODE_ENV: "test", NODE_PATH: join(SERVER, "node_modules") },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    child = proc;
    let stderr = "";
    proc.stderr!.on("data", (d) => (stderr += d));
    const exited = new Promise<number | null>((r) => proc.once("exit", r));
    const ready: Json = await new Promise((resolve, reject) => {
      let out = "";
      proc.stdout!.on("data", (d) => {
        out += d;
        if (out.includes("\n")) resolve(JSON.parse(out.split("\n")[0]!));
      });
      proc.once("exit", (code) => reject(new Error(`harness exited ${code}: ${stderr}`)));
    });
    expect(ready.protocolV1).toBe(`ws://127.0.0.1:${ready.port}/ws`);
    const v0 = connect(`ws://127.0.0.1:${ready.port}/dev/spectate/ws`, { origin });
    const { client } = await handshake(ready.protocolV1, { origin });
    const has = (c: TestClient, t: string, n: number) =>
      c.messages.filter((m) => m.includes(`"${t}"`)).length >= n;
    await waitFor(() => has(client, "round.dive", 2), 60_000);
    const late = await handshake(ready.protocolV1, { origin });
    await waitFor(() => has(client, "round.crashed", 2) && has(v0, "round.crashed", 2), 60_000);
    proc.stdin!.end();
    expect(await exited).toBe(0);
    child = null;
    expect(stderr).toBe("");

    const f = new Follower();
    for (const m of client.messages) f.take(m);
    const seen = [...f.rounds.entries()];
    expect(seen.map(([, r]) => r.crash[1])).toEqual(CRASH);
    expect(seen[0]![1].crash[0]).toBe(265); // independent vectors: terminal tick 565 − 300
    // The round ids are the v0 channel's; the commitment is the chain's x_0.
    const ids = v0.messages.flatMap((m) =>
      JSON.parse(m).events.filter((e: Json) => e.type === "round.betting"),
    );
    expect(seen.map(([id]) => id)).toEqual(ids.map((e: Json) => e.roundId));
    const { hash } = seen[0]![1].commitment;
    expect(seen.map(([, r]) => r.commitment)).toEqual([
      { fv: 1, chainIndex: "1", hash },
      { fv: 1, chainIndex: "2", hash },
    ]);
    const known = new Set(JSON.stringify(FAIRNESS_DEV_VECTORS_V1).match(/[0-9a-f]{64}/g) ?? []);
    expect(known.has(hash)).toBe(true);
    const snapshot = JSON.parse(late.client.messages[0]!).p.snapshot;
    expect(snapshot).toMatchObject({ roundId: seen[1]![0], phase: "diving" });
    expect(JSON.parse(late.client.messages[0]!).p.recentResults).toEqual([
      { roundId: seen[0]![0], roundNumber: "1", outcome: "crash", multiplier: CRASH[0] },
    ]);

    // No other 64-hex value, and no crash point before its own message.
    const allowed = new Set([hash, ...seen.map(([id]) => id)]);
    let crashes = 0;
    for (const text of client.messages) {
      for (const hex of text.match(/[0-9a-f]{64}/g) ?? []) expect(allowed.has(hex)).toBe(true);
      if (text.includes('"round.crashed"')) crashes += 1;
      for (const c of CRASH.slice(crashes)) expect(text).not.toContain(c);
    }
    for (const [i, [, r]] of seen.entries()) {
      expect(r.samples.length).toBeGreaterThan(20);
      for (const [, m] of r.samples) expect(Number(m)).toBeLessThan(Number(CRASH[i]));
    }
  }, 180_000);
});
