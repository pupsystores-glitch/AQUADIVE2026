// P8-6: two complete clients (connection + timeline + replica) on one server, in virtual time, with
// different delays, join times and faults. They must agree on everything the server published.
import { beforeAll, describe, expect, it } from "vitest";
import { Camera } from "@/rendering/camera";
import { anchorPose, landingSeconds } from "@/rendering/layers/actor";
import {
  pickupBlend,
  pickupProgress,
  pickupScale,
  presentationOffsetY,
  presentState,
} from "@/rendering/layers/presentation";
import type { RenderState } from "@/rendering/render-state";
import { SceneRenderer, SHIP_IMPACT_FX_SECONDS } from "@/rendering/scene-renderer";
import { SpectatorReplica, visualOffset } from "./spectate-replica";
import { playEngineRound, seededRng } from "./test/engine-rounds";
import {
  FRAME_TICKS,
  messagesBetween,
  playCraftedRound,
  resultsAt,
  script,
  ServerPeer,
  type Script,
} from "./test/v1-rounds";
import { V1Connection } from "./v1-connection";
import { V1Timeline, type RoundResult } from "./v1-timeline";

const TICK_MS = 1000 / 60;

interface Entry {
  readonly at: number;
  readonly n: number;
  readonly fn: () => void;
  live: boolean;
}

/** Virtual time: timers and frames in flight, in order. */
class Clock {
  now = 0;
  #queue: Entry[] = [];
  #n = 0;
  after(ms: number, fn: () => void) {
    const e = { at: this.now + ms, n: this.#n++, fn, live: true };
    this.#queue.push(e);
    return e;
  }
  cancel(h: unknown) {
    (h as { live: boolean }).live = false;
  }
  to(t: number) {
    for (;;) {
      this.#queue = this.#queue.filter((e) => e.live);
      const next = this.#queue.reduce<Entry | null>((a, e) => {
        if (e.at > t) return a;
        return a === null || e.at < a.at || (e.at === a.at && e.n < a.n) ? e : a;
      }, null);
      if (next === null) break;
      next.live = false;
      this.now = next.at;
      next.fn();
    }
    this.now = t;
  }
}

class Server {
  tick = 0;
  up = true;
  /** A server from before `boostTicks` and the dive's timing after its end. */
  legacy = false;
  readonly peers: ServerPeer[] = [];
  constructor(public script: Script) {}
  /** Publishes the frame of the next 6 ticks. */
  step() {
    const from = this.tick;
    this.tick += FRAME_TICKS;
    for (const m of messagesBetween(this.script, from, this.tick)) {
      for (const p of this.peers) if (p.welcomed && p.closed === null) p.push(m);
    }
  }
  kill() {
    for (const p of this.peers.splice(0)) if (p.closed === null) p.onclose?.({ code: 1006 });
  }
}

interface ClientOptions {
  readonly delay: number;
  readonly jitter?: number;
  readonly seed?: number;
  /** Frames to lose, as a chance per frame. */
  readonly loss?: number;
}

function makeClient(clock: Clock, server: Server, o: ClientOptions) {
  const rng = seededRng(o.seed ?? 1);
  const replica = new SpectatorReplica();
  const timeline = new V1Timeline((f, at, resync) => replica.ingest(f, at, resync));
  const results = new Map<string, RoundResult>();
  const samples = new Map<string, string>();
  /** Drawn values by round and dive-relative tick. */
  const drawn = new Map<string, readonly [number, number, number, boolean]>();
  const events: string[] = [];
  for (const n of ["crashed", "shipImpact", "roundEnded"] as const) {
    replica.events.on(n, (p) => events.push(`${n}:${p.roundId}`));
  }
  const note = () => {
    const v = timeline.view();
    if (v.sample && v.phase === "diving")
      samples.set(`${v.roundId}:${v.sample.tick}`, v.sample.multiplier);
    for (const r of [v.previous, v.result]) if (r !== null) results.set(r.roundId, r);
  };
  const conn = new V1Connection({
    url: "ws://127.0.0.1:8791/ws",
    consumer: {
      message: (m, at) => {
        const r = timeline.message(m, at);
        note();
        return r;
      },
      snapshot: (s, at, i) => {
        const r = timeline.snapshot(s, at, i);
        note();
        return r;
      },
      dueAt: () => timeline.dueAt(),
    },
    createSocket: (u) => {
      const p = new ServerPeer(u, () => ({ tick: server.tick, script: server.script }));
      p.legacy = server.legacy;
      const send = p.send.bind(p);
      let free = 0;
      // In order, like TCP: a frame never overtakes the one before it.
      p.send = (t) => void clock.after(o.delay, () => p.closed === null && send(t));
      p.deliver = (f) => {
        if (o.loss && p.welcomed && rng.next() < o.loss) return;
        const at = Math.max(free, clock.now + o.delay + rng.next() * (o.jitter ?? 0));
        free = at;
        clock.after(at - clock.now, () => p.onmessage?.({ data: f }));
      };
      clock.after(o.delay, () => {
        if (!server.up) return p.onclose?.({ code: 1006 });
        server.peers.push(p);
        p.open();
      });
      return p;
    },
    now: () => clock.now,
    setTimer: (fn, ms) => clock.after(ms, fn),
    clearTimer: (h) => clock.cancel(h),
    random: () => rng.next(),
  });
  const draw = () => {
    timeline.pump(clock.now);
    replica.advance(1 / 60, clock.now);
    const ps = replica.getPublicState();
    const d = replica.diagnostics();
    if (d.roundId !== null && ps.phase === "diving") {
      const shown = [ps.multiplier, ps.boost, replica.getRenderState().worldY, d.exact] as const;
      drawn.set(`${d.roundId}:${(origin() + d.renderedTick!) | 0}`, shown);
    }
  };
  /** This client's tick count → the server's (via the last published sample's round). */
  const origin = () => {
    const v = timeline.view();
    const p = server.script.rounds.find((r) => r.id === v.roundId);
    return p === undefined ? NaN : p.openedAt - openings.get(v.roundId!)!;
  };
  const openings = new Map<string, number>();
  const ingest = replica.ingest.bind(replica);
  replica.ingest = (f, at, resync) => {
    const r = f.state.round;
    if (r !== null) openings.set(r.roundId, r.openedAtTick);
    ingest(f, at, resync);
  };
  /** The replica's tick counted from the opening of the round it shows; null before any round. */
  const roundTick = () => {
    const d = replica.diagnostics();
    return d.roundId === null ? null : d.renderedTick! - openings.get(d.roundId)!;
  };
  return { conn, timeline, replica, results, samples, drawn, events, draw, roundTick };
}

type Client = ReturnType<typeof makeClient>;

/** Runs server and clients for `ticks` server ticks. */
function run(clock: Clock, server: Server, clients: Client[], ticks: number, each = () => {}) {
  const end = server.tick + ticks;
  while (server.tick < end) {
    for (let i = 0; i < FRAME_TICKS; i++) {
      clock.to(clock.now + TICK_MS);
      for (const c of clients) c.draw();
    }
    server.step();
    each();
  }
}

/** Every key both maps have holds the same value; returns how many that are. */
function agree<V>(a: Map<string, V>, b: Map<string, V>): number {
  let n = 0;
  for (const [k, v] of a) {
    if (!b.has(k)) continue;
    expect([k, b.get(k)]).toEqual([k, v]);
    n += 1;
  }
  return n;
}

let rounds: Script;
beforeAll(() => {
  rounds = script([
    playEngineRound(1.8, 3),
    playEngineRound(1e6, 5),
    playEngineRound(2.6, 9),
    playEngineRound(3.1, 11),
    playEngineRound(1.4, 13),
  ]);
});
/** What the server published as each round's ending. */
const truth = (s: Script) =>
  new Map(s.rounds.map((p) => [p.id, p.round.outcome === "crash" ? p.round.crashAt : 25.5]));

describe("two clients on one server", () => {
  it("different delays, both from the start: same rounds, samples and results, identical pictures", () => {
    const clock = new Clock();
    const server = new Server(rounds);
    const a = makeClient(clock, server, { delay: 2 });
    const b = makeClient(clock, server, { delay: 180, jitter: 40, seed: 7 });
    a.conn.start();
    b.conn.start();
    run(clock, server, [a, b], rounds.last - 12);
    expect(agree(a.samples, b.samples)).toBeGreaterThan(200);
    expect(agree(a.results, b.results)).toBe(5);
    expect(agree(a.drawn, b.drawn)).toBeGreaterThan(1000);
    const expected = truth(rounds);
    for (const r of a.results.values()) {
      expect(Number(r.multiplier)).toBe(expected.get(r.roundId));
    }
    for (const c of [a, b]) {
      expect(c.conn.counters).toMatchObject({ connects: 1, refused: 0, resyncs: 0, stale: 0 });
      expect(c.replica.diagnostics()).toMatchObject({ divergences: 0, resets: 0 });
    }
  });

  it("one joins mid-dive and one loses its connection mid-dive: same published state throughout", () => {
    const clock = new Clock();
    const server = new Server(rounds);
    const a = makeClient(clock, server, { delay: 5 });
    const b = makeClient(clock, server, { delay: 60, seed: 3 });
    a.conn.start();
    run(clock, server, [a, b], 360);
    b.conn.start();
    run(clock, server, [a, b], 60);
    expect(b.replica.diagnostics()).toMatchObject({ exact: true, divergences: 0 });
    const second = rounds.rounds[1]!;
    run(clock, server, [a, b], second.openedAt + 420 - server.tick);
    expect(b.replica.diagnostics()).toMatchObject({ roundId: second.id, exact: true });
    const peer = server.peers.find((p) => p.closed === null)!;
    peer.closed = { code: 1006 };
    peer.onclose?.({ code: 1006 });
    run(clock, server, [a, b], 90);
    expect(a.conn.status).toBe("live");
    expect(a.conn.counters.connects).toBe(2);
    expect(a.timeline.view().roundId).toBe(second.id);
    expect(a.replica.diagnostics()).toMatchObject({ exact: true, divergences: 0 });
    run(clock, server, [a, b], rounds.last - 12 - server.tick);
    expect(a.replica.diagnostics().exact).toBe(true);
    expect(agree(a.drawn, b.drawn)).toBeGreaterThan(1000);
    expect(agree(a.samples, b.samples)).toBeGreaterThan(150);
    expect(agree(a.results, b.results)).toBe(5);
    expect([...a.results.values()].some((r) => r.outcome === "unknown")).toBe(false);
  });

  it("lost frames: both recover, no result is wrong, and no ending is invented", () => {
    const expected = truth(rounds);
    let resyncs = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const clock = new Clock();
      const server = new Server(rounds);
      const a = makeClient(clock, server, { delay: 3, loss: 0.02, seed });
      const b = makeClient(clock, server, { delay: 90, jitter: 60, loss: 0.01, seed: seed + 50 });
      a.conn.start();
      b.conn.start();
      run(clock, server, [a, b], rounds.last - 12);
      agree(a.samples, b.samples);
      for (const c of [a, b]) {
        resyncs += c.conn.counters.resyncs;
        for (const r of c.results.values()) {
          if (r.outcome === "unknown") {
            const n = Number(r.roundNumber);
            expect(c.events.filter((e) => e.endsWith(`:${n}`))).toEqual([]);
          } else {
            expect(Number(r.multiplier)).toBe(expected.get(r.roundId));
          }
        }
        expect(c.conn.status).toBe("live");
        expect(c.timeline.view().roundNumber).toBe("5");
      }
    }
    expect(resyncs).toBeGreaterThan(20);
  }, 60_000);

  it("the server restarts mid-dive: both follow the new run, the old round stays without a result", () => {
    const clock = new Clock();
    const server = new Server(rounds);
    const a = makeClient(clock, server, { delay: 4 });
    const b = makeClient(clock, server, { delay: 120, seed: 5 });
    a.conn.start();
    b.conn.start();
    const third = rounds.rounds[2]!;
    run(clock, server, [a, b], Math.ceil((third.openedAt + 360) / 6) * 6);
    server.up = false;
    server.kill();
    clock.to(clock.now + 3000);
    server.script = script([playEngineRound(2.2, 21), playEngineRound(1.7, 22)], 1, "ff");
    server.tick = 0;
    server.up = true;
    // The old picture holds while nobody answers.
    expect(a.timeline.view().result).toBeNull();
    run(clock, server, [a, b], 720);
    for (const c of [a, b]) {
      expect(c.conn.status).toBe("live");
      expect(c.timeline.view().roundId).toMatch(/^d+ff000[12]$/);
      expect(c.results.get(third.id)).toMatchObject({ outcome: "unknown", multiplier: null });
      expect(c.events).not.toContain(`crashed:${third.number}`);
      expect(c.events).not.toContain(`roundEnded:${third.number}`);
    }
    expect(agree(a.samples, b.samples)).toBeGreaterThan(30);
  });

  describe("completed rounds (P8-6 FIX1)", () => {
    // 15 rounds, one of them with a jackpot: more than the 12 that are kept.
    let many: Script;
    beforeAll(() => {
      const crashes = Array.from({ length: 15 }, (_, i) =>
        i === 9 ? playEngineRound(1e6, 5) : playEngineRound(1.05 + i / 37, 30 + i),
      );
      many = script(crashes);
    });
    const shown = (c: Client) => c.timeline.history.get();
    /** Runs to 60 ticks into round `i` (0-based). */
    const into = (clock: Clock, server: Server, clients: Client[], i: number) => {
      const t = Math.ceil((server.script.rounds[i]!.openedAt + 60) / FRAME_TICKS) * FRAME_TICKS;
      run(clock, server, clients, t - server.tick);
    };

    it("joins at any time, a cut and a hidden tab: the same 12 rounds, as the server has them", () => {
      const clock = new Clock();
      const server = new Server(many);
      const a = makeClient(clock, server, { delay: 3 });
      const hidden = makeClient(clock, server, { delay: 40, seed: 2 });
      const draw = hidden.draw;
      a.conn.start();
      hidden.conn.start();
      const all = [a, hidden];
      for (const i of [2, 5, 11, 14]) {
        hidden.draw = i === 5 || i === 11 ? () => {} : draw; // no frames through rounds 3 – 11
        into(clock, server, all, i);
        const late = makeClient(clock, server, { delay: 90, seed: i });
        late.conn.start();
        all.push(late);
        run(clock, server, all, 60);
        const want = resultsAt(many, server.tick);
        expect(want).toHaveLength(Math.min(12, i));
        for (const c of all) expect(shown(c)).toEqual(want);
        if (i === 5) {
          const peer = server.peers[0]!; // the first client loses its connection
          peer.closed = { code: 1006 };
          peer.onclose?.({ code: 1006 });
        }
      }
      expect(a.conn.counters.connects).toBe(2);
      expect(shown(a).map((x) => x.roundNumber)).toEqual(
        Array.from({ length: 12 }, (_, i) => String(14 - i)),
      );
      expect(shown(a).filter((x) => x.outcome === "jackpot")).toEqual([
        expect.objectContaining({ roundNumber: "10", multiplier: "25.5" }),
      ]);
    }, 60_000);

    it("lost frames: nothing wrong, doubled or out of order at any time, and complete at the end", () => {
      const truthful = new Map(resultsAt(many, 1e9).map((x) => [x.roundId, x]));
      for (const x of resultsAt({ ...many, rounds: many.rounds.slice(0, 3) }, 1e9)) {
        truthful.set(x.roundId, x);
      }
      for (let seed = 1; seed <= 4; seed++) {
        const clock = new Clock();
        const server = new Server(many);
        const c = makeClient(clock, server, { delay: 20, jitter: 30, loss: 0.03, seed });
        c.conn.start();
        let last: unknown = null;
        const end = Math.ceil((many.rounds[6]!.openedAt + 60) / FRAME_TICKS) * FRAME_TICKS;
        run(clock, server, [c], end, () => {
          const now = shown(c);
          if (now === last) return;
          last = now;
          const numbers = now.map((x) => Number(x.roundNumber));
          expect(numbers).toEqual([...new Set(numbers)].sort((x, y) => y - x));
          for (const x of now) expect(x).toEqual(truthful.get(x.roundId));
          // Never a hole: the list is the server's, or its older part.
          const want = resultsAt(many, server.tick);
          expect(want.slice(want.length - now.length)).toEqual(now);
        });
        const late = makeClient(clock, server, { delay: 1 });
        late.conn.start();
        for (let i = 0; i < 40 && shown(c).length < 6; i++) run(clock, server, [c, late], 30);
        run(clock, server, [c, late], 30);
        expect(shown(c)).toEqual(shown(late));
      }
    }, 60_000);

    it("a server restart: every client drops the old run's rounds", () => {
      const clock = new Clock();
      const server = new Server(many);
      const a = makeClient(clock, server, { delay: 4 });
      const b = makeClient(clock, server, { delay: 120, seed: 5 });
      a.conn.start();
      b.conn.start();
      into(clock, server, [a, b], 4);
      expect(shown(a)).toHaveLength(4);
      server.up = false;
      server.kill();
      clock.to(clock.now + 3000);
      server.script = script([playEngineRound(1.3, 21), playEngineRound(1.7, 22)], 1, "ff");
      server.tick = 0;
      server.up = true;
      // The first reconnect may take up to 8 s.
      for (let i = 0; i < 20 && shown(a).length + shown(b).length > 0; i++) {
        run(clock, server, [a, b], 24);
      }
      expect([shown(a), shown(b)]).toEqual([[], []]);
      into(clock, server, [a, b], 1);
      expect(shown(a)).toEqual(resultsAt(server.script, server.tick));
      expect(shown(b)).toEqual(shown(a));
      expect(shown(a)).toHaveLength(1);
    });
  });

  it("the server falls silent mid-dive without closing: both notice and hold the last sample", () => {
    const clock = new Clock();
    const server = new Server(rounds);
    const a = makeClient(clock, server, { delay: 4 });
    a.conn.start();
    run(clock, server, [a], 420);
    clock.to(clock.now + 50);
    const view = a.timeline.view();
    for (const p of server.peers) p.auto = false;
    server.up = false;
    for (let i = 0; i < 600; i++) {
      clock.to(clock.now + TICK_MS);
      a.draw();
    }
    expect(a.conn.status).toBe("reconnecting");
    expect(a.timeline.view()).toEqual(view);
    expect(a.replica.getPublicState().phase).toBe("diving");
    expect(a.replica.getPublicState().multiplier).toBe(Number(view.sample!.multiplier));
  });
});

// P8-6 visual synchronization, phase 1: the same round tick is the same picture on every client.
describe("the same picture at the same round tick", () => {
  const VIEW = { w: 390, h: 844 };
  const RESET_FADE_TICKS = 24;
  const KINDS = [
    ...["fishSchool", "octopus", "sealion", "whale", "goldfish", "seahorse", "kelp"],
    ...["jellyfish", "manta", "anglerfish"],
  ];

  /** A 2D context that keeps a hash of everything drawn on it since `start()`. */
  function recordingCanvas() {
    let [h1, h2] = [0, 0];
    let on = false;
    const note = (text: string) => {
      for (let i = 0; i < text.length; i++) {
        h1 = Math.imul(h1 ^ text.charCodeAt(i), 0x01000193);
        h2 = Math.imul(h2, 31) + text.charCodeAt(i);
      }
    };
    const quiet: unknown = new Proxy(() => quiet, {
      get: (_t, key) => (key === "canvas" ? undefined : quiet),
      set: () => true,
    });
    const logged = (name: string): unknown =>
      new Proxy(
        {},
        {
          get: (_t, key) =>
            typeof key === "symbol" || key === "canvas"
              ? undefined
              : !on
                ? quiet
                : (...args: unknown[]) => {
                    // Gradients are made once and kept: not a call of every frame.
                    if (on && !/Gradient|addColorStop/.test(name + key))
                      note(
                        `${name}.${key}(${args.map((a) => (typeof a === "object" ? "#" : String(a)))})`,
                      );
                    return logged(key);
                  },
          set: (_t, key, value) => {
            if (on)
              note(`${name}.${String(key)}=${/^[fo]/.test(typeof value) ? "#" : String(value)}`);
            return true;
          },
        },
      );
    const canvas = { width: 0, height: 0, getContext: () => logged("ctx") };
    return {
      canvas: canvas as unknown as HTMLCanvasElement,
      start: (keep: boolean) => void ([h1, h2, on] = [0, 0, keep]),
      hash: () => `${h1 >>> 0}:${h2 >>> 0}`,
    };
  }

  interface Picture {
    readonly phase: RenderState["phase"];
    readonly exact: boolean;
    readonly animTime: number;
    /** Anchor x, y, angle and both chain ends, as the Actor layer places them. */
    readonly pose: readonly number[];
    readonly worldY: number;
    readonly hud: readonly [number, number];
    readonly breakAt: number | null;
    /** Kind, x, y and size of every creature on the screen, as the World layer places them. */
    readonly sea: readonly number[];
    /** Goldfish in flight towards the anchor. */
    readonly flying: number;
    /** A kept picture of the jackpot burst, or of the fade of a betting opening. */
    readonly burst: boolean;
    readonly fade: boolean;
    /** Every drawing call of the real renderer, the jackpot burst's too (null: not kept). */
    readonly calls: string | null;
  }

  /** Draws a client with the real renderer and keeps the picture of each round tick it shows. */
  function film(c: Client) {
    const { canvas, start, hash } = recordingCanvas();
    const renderer = new SceneRenderer(canvas);
    renderer.resize(VIEW.w, VIEW.h, 1);
    // As the session forwards them (src/ui/session.ts).
    c.replica.events.on("crashed", () => renderer.trigger("crash"));
    c.replica.events.on("bettingOpened", () => renderer.trigger("reset"));
    const camera = new Camera();
    const pictures = new Map<string, Picture>();
    const draw = () => {
      c.draw();
      const state = c.replica.getRenderState();
      const time = c.replica.getRenderTime();
      const tick = c.roundTick();
      // Drawing is slow here: one tick in ten, and one in three of the two short effects.
      const burst = state.shipImpact !== null && state.shipImpact.elapsed < SHIP_IMPACT_FX_SECONDS;
      const fade = state.phase === "idle" && tick !== null && tick < RESET_FADE_TICKS;
      const kept = tick !== null && tick % (burst || fade ? 3 : 10) === 0;
      start(kept);
      if (kept) renderer.frame(state, time);
      if (tick === null) return;
      const view = presentState(state);
      camera.setViewport(VIEW.w, VIEW.h);
      camera.follow(view.worldY);
      camera.setPresentationOffset(presentationOffsetY(view.worldY, VIEW.w, VIEW.h));
      const p = anchorPose(view.worldY, camera, time.animTime, landingSeconds(view));
      const d = c.replica.diagnostics();
      const hud = c.replica.getPublicState();
      const sea: number[] = [];
      let flying = 0;
      for (const f of view.creatures) {
        if (!camera.isVisibleY(f.worldY, 120)) continue;
        let x = f.x * VIEW.w + Math.sin(time.animTime * 0.6 + f.phase) * 12 * f.dir;
        let y = camera.worldToScreenY(f.worldY);
        let size = f.size;
        if (f.consumed) {
          const flight = pickupProgress(f.worldY, view.worldY);
          if (flight >= 1 || view.phase !== "diving") continue;
          flying += 1;
          x += (p.x - x) * pickupBlend(flight);
          y += (p.y - y) * pickupBlend(flight);
          size *= pickupScale(flight);
        }
        sea.push(KINDS.indexOf(f.kind), x, y, size);
      }
      const key = `${d.roundId}:${tick}`;
      const next: Picture = {
        burst: kept && burst,
        fade: kept && fade,
        phase: state.phase,
        exact: d.exact,
        animTime: time.animTime,
        pose: [p.x, p.y, p.swayAngle, p.chainStartX, p.chainStartY, p.chainEndX, p.chainEndY],
        worldY: state.worldY,
        hud: [hud.multiplier, hud.boost],
        sea,
        flying,
        breakAt: (kept && renderer.activeFx("crash")?.startedAt) || null,
        calls: kept ? hash() : null,
      };
      // A repeated frame of one tick (120 Hz) is the same picture.
      const before = pictures.get(key);
      if (before !== undefined && JSON.stringify(next) !== JSON.stringify(before)) {
        expect(next).toEqual(before);
      }
      pictures.set(key, next);
    };
    return { ...c, draw, pictures };
  }
  type Filmed = ReturnType<typeof film>;

  /** Runs in half ticks: a client at 60 Hz draws on every second one, at 120 Hz on each. */
  function play(clock: Clock, server: Server, on: () => readonly [Filmed, 60 | 120][], to: number) {
    while (server.tick < to) {
      for (let i = 0; i < FRAME_TICKS * 2; i++) {
        clock.to(clock.now + TICK_MS / 2);
        for (const [c, hz] of on()) if (hz === 120 || i % 2 === 1) c.draw();
      }
      server.step();
    }
  }

  /** What differs between two clients over the round ticks both have drawn. */
  function compare(a: Filmed, b: Filmed, only: (p: Picture, q: Picture) => boolean = () => true) {
    const d = {
      ticks: 0,
      anchorPx: 0,
      clock: 0,
      depthPx: 0,
      hud: 0,
      calls: 0,
      breaks: 0,
      crash: 0,
      creaturePx: 0,
      creatures: 0,
      flights: 0,
      bursts: 0,
      fades: 0,
    };
    for (const [key, p] of a.pictures) {
      const q = b.pictures.get(key);
      if (q === undefined || !only(p, q)) continue;
      if (q.phase !== p.phase) expect([key, q.phase]).toEqual([key, p.phase]);
      d.ticks += 1;
      d.anchorPx = Math.max(d.anchorPx, ...p.pose.map((v, i) => Math.abs(v - q.pose[i]!)));
      d.clock = Math.max(d.clock, Math.abs(p.animTime - q.animTime));
      d.depthPx = Math.max(d.depthPx, Math.abs(p.worldY - q.worldY));
      d.hud = Math.max(d.hud, ...p.hud.map((v, i) => Math.abs(v - q.hud[i]!)));
      d.creatures += p.sea.length / 4;
      d.flights += p.flying;
      // Another number of creatures is no distance at all: it counts as the whole screen.
      d.creaturePx =
        p.sea.length !== q.sea.length
          ? VIEW.h
          : p.sea.reduce((most, v, i) => Math.max(most, Math.abs(v - q.sea[i]!)), d.creaturePx);
      if (p.burst) d.bursts += 1;
      if (p.fade) d.fades += 1;
      if (p.calls !== q.calls) d.calls += 1;
      if (p.phase === "crashed") d.crash += 1;
      if (p.breakAt !== null && q.breakAt !== null && p.breakAt !== q.breakAt) d.breaks += 1;
    }
    return d;
  }
  const SAME = { anchorPx: 0, clock: 0, depthPx: 0, hud: 0, calls: 0, breaks: 0, creaturePx: 0 };
  const bothExact = (p: Picture, q: Picture) => p.exact && q.exact;
  const inPhase = (phase: RenderState["phase"]) => (p: Picture) => p.phase === phase;

  // A crash, a jackpot and a crash; the last round ends the run.
  let show: Script;
  beforeAll(() => {
    show = script([playEngineRound(1.8, 3), playEngineRound(1e6, 5), playEngineRound(1.5, 9)]);
  });

  it("clients that join at different times, with different delays, draw the same rounds alike", () => {
    const clock = new Clock();
    const server = new Server(show);
    const [first, second] = show.rounds;
    const a = film(makeClient(clock, server, { delay: 5 }));
    const joins = [
      { at: 120, c: film(makeClient(clock, server, { delay: 180, jitter: 40, seed: 2 })) },
      { at: 420, c: film(makeClient(clock, server, { delay: 45, seed: 3 })) },
      { at: first!.round.exit + 30, c: film(makeClient(clock, server, { delay: 90, seed: 4 })) },
      { at: second!.openedAt + 100, c: film(makeClient(clock, server, { delay: 20, seed: 5 })) },
    ].map((j) => ({ ...j, started: false }));
    a.conn.start();
    let lag = 0;
    const on = () => {
      const out: [Filmed, 60][] = [[a, 60]];
      for (const j of joins) {
        if (!j.started && server.tick >= j.at) {
          j.started = true;
          j.c.conn.start();
        }
        if (j.started) out.push([j.c, 60]);
      }
      const [x, y] = [a.roundTick(), joins[0]!.c.roundTick()];
      // Openings fall on different moments too: compare inside a round only.
      if (x !== null && y !== null && x >= y) lag = Math.max(lag, x - y);
      return out;
    };
    play(clock, server, on, show.last - 12);
    // Network delay shows a client the same picture later, never another picture.
    expect(lag).toBeGreaterThan(5);
    expect(lag).toBeLessThan(20);
    for (const { c } of joins) {
      const exact = compare(a, c, bothExact);
      expect(exact).toMatchObject({ ...SAME, depthPx: expect.any(Number) });
      expect(exact.ticks).toBeGreaterThan(2500);
      expect(exact.crash).toBeGreaterThan(100);
      // Around 20 creatures are on the screen during a dive.
      expect(exact.creatures / exact.ticks).toBeGreaterThan(5);
      expect(compare(a, c, inPhase("idle"))).toMatchObject(SAME);
      // Even where boosts were missed: the clock, the swing and the moment of the break agree.
      const all = compare(a, c);
      expect(all).toMatchObject({ clock: 0, breaks: 0 });
    }
  }, 60_000);

  describe("joins inside a dive, a crash and an impact (phase 2)", () => {
    // A jackpot dive with several boosts, then a crash dive with boosts.
    let boosted: Script;
    beforeAll(() => {
      const find = (crashAt: number, least: number) => {
        for (let seed = 1; seed < 400; seed++) {
          const r = playEngineRound(crashAt, seed);
          if (r.boosts.filter((b) => b < r.exit - 120).length >= least) return r;
        }
        throw new Error("no seed with boosts");
      };
      boosted = script([find(1e6, 3), find(2.75, 2)]);
    });

    /** One client from the start and one that joins at each of `joins`; what differs per joiner. */
    const measure = (joins: readonly number[], legacy: boolean) => {
      const clock = new Clock();
      const server = new Server(boosted);
      server.legacy = legacy;
      const a = film(makeClient(clock, server, { delay: 5 }));
      const late = joins.map((at, i) => ({
        at,
        c: film(makeClient(clock, server, { delay: 15 + 20 * i, seed: i + 2 })),
        started: false,
      }));
      a.conn.start();
      const on = () => {
        for (const j of late) {
          if (j.started || server.tick < j.at) continue;
          j.started = true;
          j.c.conn.start();
        }
        return [[a, 60], ...late.filter((j) => j.started).map((j) => [j.c, 60] as const)] as [
          Filmed,
          60,
        ][];
      };
      play(clock, server, on, Math.max(...joins) + 240);
      return late.map(({ c }) => {
        const [id] = [...c.pictures.keys()][0]!.split(":");
        const firstRound = new Map([...c.pictures].filter(([k]) => k.startsWith(id!)));
        const first = [...firstRound][0]!;
        return {
          ...compare(a, { ...c, pictures: firstRound }),
          exact: first[1].exact,
          starts: first[1].phase,
          resets: c.replica.diagnostics().resets,
        };
      });
    };
    /** Around the boosts (round ticks → server ticks), deep in the dive, and in both endings. */
    const points = () => {
      const [floor, crash] = boosted.rounds;
      const [b0, b1] = floor!.round.boosts as [number, number];
      const late = floor!.round.boosts.filter((b) => b < floor!.round.exit - 120).at(-1)!;
      return {
        dive: [b0 - 2, b0 + 1, b1 + 7, late + 40],
        impact: [floor!.round.exit + 30, floor!.round.exit + 200],
        crash: [
          crash!.openedAt + crash!.round.boosts[1]! + 9,
          crash!.openedAt + crash!.round.exit + 50,
        ],
      };
    };

    it("the first picture and every later one equal those of a client that was there", () => {
      const p = points();
      const rows = [...measure([...p.dive, ...p.impact], false), ...measure(p.crash, false)];
      for (const row of rows) {
        // Joined after the camera shake of the crash: that effect of the moment is not played late.
        expect(row).toMatchObject({ anchorPx: 0, clock: 0, depthPx: 0, hud: 0, breaks: 0 });
        expect(row).toMatchObject({ exact: true, resets: 0, calls: 0, creaturePx: 0 });
        expect(row.ticks).toBeGreaterThan(60);
      }
      expect(rows.map((r) => r.starts)).toEqual([
        ...["diving", "diving", "diving", "diving", "cashed", "bonus", "diving", "crashed"],
      ]);
    }, 60_000);

    it("joins and a cut in the middle of one, two and three pickups: the flights go on alike", () => {
      const r = playCraftedRound(1e6, [
        { after: 6, fish: 1 },
        { after: 12, fish: 2 },
        { after: 14, fish: 3 },
      ]);
      const s = script([r, playEngineRound(1.5, 9)]);
      for (const [fish, b] of [...new Set(r.boosts)].entries()) {
        const clock = new Clock();
        const server = new Server(s);
        const a = film(makeClient(clock, server, { delay: 5 }));
        const cut = film(makeClient(clock, server, { delay: 5, seed: 3 }));
        const late = film(makeClient(clock, server, { delay: 5, seed: 4 }));
        a.conn.start();
        cut.conn.start();
        play(
          clock,
          server,
          () => [
            [a, 60],
            [cut, 60],
          ],
          b - 30,
        );
        // Loses its connection before the boosts are published; back while the fish fly.
        const peer = server.peers[1]!;
        peer.closed = { code: 1006 };
        peer.onclose?.({ code: 1006 });
        const on = () => {
          // The picture is 9 ticks behind: the first one falls into the flight.
          if (server.tick >= b + 9 && late.conn.status === "idle") late.conn.start();
          const out: [Filmed, 60][] = [
            [a, 60],
            [cut, 60],
          ];
          return late.conn.status === "idle" ? out : [...out, [late, 60] as [Filmed, 60]];
        };
        play(clock, server, on, b + 120);
        const first = [...late.pictures.values()][0]!;
        expect([first.phase, first.flying]).toEqual(["diving", fish + 1]);
        for (const c of [cut, late]) {
          const d = compare(a, c);
          expect(d).toMatchObject(SAME);
          expect(d.flights).toBeGreaterThan(fish);
          expect(c.replica.diagnostics()).toMatchObject({ exact: true, divergences: 0 });
        }
        expect(cut.conn.counters.connects).toBe(2);
        // A client that comes later still sees none of these fish again.
        const after = film(makeClient(clock, server, { delay: 5, seed: 5 }));
        after.conn.start();
        const next = r.boosts.find((x) => x > b) ?? r.exit;
        play(
          clock,
          server,
          () => [
            [a, 60],
            [after, 60],
          ],
          Math.min(next - 6, b + 180),
        );
        expect(after.pictures.size).toBeGreaterThan(5);
        expect([...after.pictures.values()].every((x) => x.flying === 0)).toBe(true);
      }
    }, 60_000);

    it("a server without the list: approximate, and it says so", () => {
      const p = points();
      const rows = [...measure(p.dive, true), ...measure(p.crash, true)];
      for (const row of rows) expect(row).toMatchObject({ exact: false, clock: 0 });
      expect(Math.max(...rows.map((r) => r.depthPx))).toBeGreaterThan(20);
    }, 60_000);
  });

  describe("joins and cuts inside the short effects (phase 4)", () => {
    /** `late` joins at `join`; `cut` loses its connection at `join` - 30. Both against a witness. */
    const around = (join: number, to: number) => {
      const clock = new Clock();
      const server = new Server(show);
      server.tick = Math.floor((join - 330) / FRAME_TICKS) * FRAME_TICKS;
      const a = film(makeClient(clock, server, { delay: 5 }));
      const cut = film(makeClient(clock, server, { delay: 12, seed: 3 }));
      const late = film(makeClient(clock, server, { delay: 30, seed: 4 }));
      a.conn.start();
      cut.conn.start();
      const two: [Filmed, 60][] = [
        [a, 60],
        [cut, 60],
      ];
      play(clock, server, () => two, join - 30);
      const peer = server.peers[1]!;
      peer.closed = { code: 1006 };
      peer.onclose?.({ code: 1006 });
      play(clock, server, () => two, join);
      late.conn.start();
      play(clock, server, () => [...two, [late, 60]], to);
      expect(cut.conn.counters.connects).toBe(2);
      return { a, cut, late };
    };

    it("the jackpot burst: the same bolts and sparks from the first picture on", () => {
      const p = show.rounds[1]!;
      const exit = p.openedAt + p.round.exit;
      const { a, cut, late } = around(exit + 24, exit + 130);
      for (const c of [cut, late]) {
        const d = compare(a, c);
        expect(d).toMatchObject(SAME);
        expect(d.bursts).toBeGreaterThan(15);
      }
      const first = [...late.pictures.keys()][0]!;
      expect(first.startsWith(p.id)).toBe(true);
      expect(Number(first.split(":")[1]) - p.round.exit).toBeGreaterThan(9);
      // It moves: no two pictures of the burst are alike.
      const shown = [...a.pictures.values()].filter((x) => x.burst).map((x) => x.calls);
      expect(shown.length).toBeGreaterThan(25);
      expect(new Set(shown).size).toBe(shown.length);
    }, 60_000);

    it("the fade of an opening: the rest of it, at the same strength", () => {
      const third = show.rounds[2]!;
      const { a, cut, late } = around(third.openedAt + 12, third.openedAt + 90);
      for (const c of [cut, late]) {
        const d = compare(a, c);
        expect(d).toMatchObject(SAME);
        expect(d.fades).toBeGreaterThan(2);
      }
      const [key] = [...late.pictures.keys()];
      expect(key!.startsWith(third.id)).toBe(true);
      expect(Number(key!.split(":")[1])).toBeGreaterThan(0);
    }, 60_000);

    it("joins after an effect see none of it", () => {
      const p = show.rounds[1]!;
      const exit = p.openedAt + p.round.exit;
      const burst = around(exit + 102, exit + 160);
      const third = show.rounds[2]!;
      const fade = around(third.openedAt + 42, third.openedAt + 90);
      for (const { a, late } of [burst, fade]) {
        expect(compare(a, late)).toMatchObject({ ...SAME, bursts: 0, fades: 0 });
        expect([...late.pictures.values()].some((x) => x.burst || x.fade)).toBe(false);
        expect(late.pictures.size).toBeGreaterThan(20);
      }
    }, 60_000);
  });

  it("60 Hz and 120 Hz draw the same picture at every round tick", () => {
    const clock = new Clock();
    const server = new Server(show);
    const a = film(makeClient(clock, server, { delay: 5 }));
    const fast = film(makeClient(clock, server, { delay: 30, seed: 2 }));
    a.conn.start();
    fast.conn.start();
    play(
      clock,
      server,
      () => [
        [a, 60],
        [fast, 120],
      ],
      show.last - 12,
    );
    const d = compare(a, fast);
    expect(d).toMatchObject(SAME);
    expect(d.ticks).toBeGreaterThan(3000);
  }, 60_000);

  it("a tab hidden into the middle of a crash returns to the break already under way", () => {
    const clock = new Clock();
    const server = new Server(show);
    const third = show.rounds[2]!;
    const back = third.openedAt + third.round.exit + 20;
    const a = film(makeClient(clock, server, { delay: 5 }));
    const hidden = film(makeClient(clock, server, { delay: 30, seed: 2 }));
    a.conn.start();
    hidden.conn.start();
    play(
      clock,
      server,
      () =>
        server.tick > 450 && server.tick < back
          ? [[a, 60]]
          : [
              [a, 60],
              [hidden, 60],
            ],
      show.last - 12,
    );
    const after = compare(a, hidden, inPhase("crashed"));
    expect(after).toMatchObject({ clock: 0, anchorPx: 0, breaks: 0 });
    expect(after.ticks).toBeGreaterThan(80);
    const startedAt = visualOffset(third.id) + third.round.exit;
    for (const [key, p] of hidden.pictures) {
      if (p.breakAt !== null && key.startsWith(third.id)) expect(p.breakAt).toBe(startedAt / 60);
    }
  }, 60_000);
});
