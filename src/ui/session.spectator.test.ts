// OD-18.7: the Classic session driven by the loopback spectator runtime. The real SpectatorRuntime
// (connection + replica) is fed server frames through a fake socket; the session's own round
// store, renderer sink and FX wiring must follow the server round, and no command may reach
// anything (spectator mode: the server is authoritative, no bets).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BALANCE } from "@/game/constants";
import type { SocketLike } from "@/network/spectate-connection";
import { SpectatorRuntime } from "@/network/spectator-runtime";
import { endTick, frameTexts, playEngineRound } from "@/network/test/engine-rounds";
import {
  FRAME_TICKS,
  messagesBetween,
  resultsAt,
  script,
  ServerPeer,
} from "@/network/test/v1-rounds";
import { createSpectatorSession, type CanvasRenderer } from "./session";

const host = globalThis as unknown as {
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
  window?: { devicePixelRatio: number };
};
let pending: Map<number, FrameRequestCallback>;
let nextId: number;
beforeEach(() => {
  pending = new Map();
  nextId = 1;
  host.requestAnimationFrame = (cb) => {
    pending.set(nextId, cb);
    return nextId++;
  };
  host.cancelAnimationFrame = (id) => void pending.delete(id);
  host.window = { devicePixelRatio: 1 };
});
afterEach(() => {
  delete host.requestAnimationFrame;
  delete host.cancelAnimationFrame;
  delete host.window;
});
const fire = (ts: number) => {
  const cbs = [...pending.values()];
  pending.clear();
  for (const cb of cbs) cb(ts);
};

describe("spectator session (Classic screen driven by the server round)", () => {
  it("follows phase, multiplier and crash; drops every command; sends nothing", () => {
    const round = playEngineRound(2.25, 3, 150);
    const frames = frameTexts(round, round.exit + 20);
    let socket: (SocketLike & { deliver(d: string): void }) | null = null;
    let now = 0;
    const runtime = new SpectatorRuntime({
      url: "ws://127.0.0.1:8791/dev/spectate/ws",
      now: () => now,
      createSocket: () => {
        const s = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          close() {},
          send() {
            throw new Error("sent");
          },
          deliver(d: string) {
            s.onmessage?.({ data: d });
          },
        } as SocketLike & { deliver(d: string): void };
        socket = s;
        return s;
      },
    });
    const triggers: string[] = [];
    const rendered: string[] = [];
    const session = createSpectatorSession(runtime, {
      createRenderer: (): CanvasRenderer => ({
        resize: () => {},
        frame: (state) => void rendered.push(state.phase),
        dispose: () => {},
        trigger: (k) => void triggers.push(k),
      }),
      audio: { createContext: () => null } as never,
    });
    expect(socket).toBeNull(); // nothing connects before a canvas attaches (SSR-safe)
    const detach = session.attachCanvas({
      clientWidth: 400,
      clientHeight: 800,
    } as HTMLCanvasElement);
    expect(socket).not.toBeNull();

    const phases = new Set<string>();
    let crashSeen = false;
    for (const f of frames) {
      now = f.tick / 0.06;
      socket!.deliver(f.text);
      now = (f.tick + 9.5) / 0.06;
      fire(now);
      const r = session.round.get();
      phases.add(r.phase);
      if (r.phase === "crashed") {
        crashSeen = true;
        expect(r.multiplier).toBe(round.crashAt);
      }
      if (f.tick === 350) expect(r.multiplier).toBe(round.ticks[349]!.multiplier);
      // Spectator mode: every command is dropped, at any phase.
      session.submit({ type: "placeBet", slot: 0, amount: 1 });
      session.submit({ type: "cashOut", slot: 0 });
      session.submit({ type: "pickChest", chestId: 1 });
    }
    expect([...phases]).toEqual(["idle", "diving", "crashed"]);
    expect(crashSeen).toBe(true);
    expect(triggers).toContain("crash");
    expect(rendered).toContain("crashed");
    // v0 publishes no completed rounds: the strip stays on the wallet's history.
    expect(session.history.get()).toBe(session.wallet.get().history);
    expect(session.history.get()).toEqual([{ mult: round.crashAt, crashed: true }]);
    expect(session.wallet.get().balance).toBe(DEFAULT_BALANCE);
    expect(session.round.get().participants).toEqual([null, null]);
    expect(runtime.status().connection).toBe("live");
    expect(runtime.status().replica.exact).toBe(true);
    expect(runtime.status().replica.divergences).toBe(0);
    detach();
    runtime.stop();
  });

  it("protocol v1 (P8-6): the same session follows two rounds and sends only hello", () => {
    const first = playEngineRound(2.25, 3, 150);
    const s = script([first, playEngineRound(1.6, 4, 150)]);
    const clock = { now: 0, tick: 0 };
    let peer: ServerPeer | null = null;
    const runtime = new SpectatorRuntime({
      protocol: "v1",
      url: "ws://127.0.0.1:8791/ws",
      now: () => clock.now,
      createSocket: (url) => (peer = new ServerPeer(url, () => ({ tick: clock.tick, script: s }))),
    });
    const triggers: string[] = [];
    const session = createSpectatorSession(runtime, {
      createRenderer: (): CanvasRenderer => ({
        resize: () => {},
        frame: () => {},
        dispose: () => {},
        trigger: (k) => void triggers.push(k),
      }),
      audio: { createContext: () => null } as never,
    });
    expect(peer).toBeNull();
    const detach = session.attachCanvas({
      clientWidth: 400,
      clientHeight: 800,
    } as HTMLCanvasElement);
    peer!.open();
    const phases: string[] = [];
    const until = s.rounds[1]!.openedAt + 360;
    for (let t = 1; t <= until; t++) {
      clock.now = t / 0.06;
      if (t % FRAME_TICKS === 0) {
        clock.tick = t;
        for (const m of messagesBetween(s, t - FRAME_TICKS, t)) peer!.push(m);
      }
      clock.now = (t + 0.5) / 0.06;
      fire(clock.now);
      const r = session.round.get();
      if (phases.at(-1) !== r.phase) phases.push(r.phase);
      if (r.phase === "crashed") expect(r.multiplier).toBe(first.crashAt);
      // The DOM's crash shake runs from the published crash tick.
      const since =
        r.phase === "crashed" ? runtime.status().replica.renderedTick! - first.exit : -1;
      if (since >= 0) expect(session.crashElapsed()).toBeCloseTo(since / 60, 9);
      else expect(session.crashElapsed()).toBeNull();
      if (t === 420) {
        const status = runtime.status();
        const rendered = status.replica.renderedTick!;
        expect(r.multiplier).toBe(first.ticks[rendered - 1]!.multiplier);
        expect(status.server).toMatchObject({
          phase: "diving",
          roundId: s.rounds[0]!.id,
          sample: { tick: 120 },
          boost: "unavailable",
          depth: "unavailable",
        });
        expect(status.visual).toMatchObject({ phase: "diving", exact: true });
        expect(status.visual.depth).toBe(first.ticks[rendered - 1]!.worldY);
      }
      session.submit({ type: "placeBet", slot: 0, amount: 1 });
      session.submit({ type: "cashOut", slot: 0 });
    }
    expect(phases).toEqual(["idle", "diving", "crashed", "idle", "diving"]);
    expect(until).toBeGreaterThan(endTick(first));
    expect(triggers).toContain("crash");
    expect(peer!.received.map((m) => m.t)).toEqual(["hello"]);
    expect(session.wallet.get().balance).toBe(DEFAULT_BALANCE);
    expect(runtime.status()).toMatchObject({ protocol: "v1", connection: "live" });
    expect(runtime.status().server?.previous).toMatchObject({
      outcome: "crash",
      multiplier: "2.25",
    });
    expect(runtime.status().replica.divergences).toBe(0);
    detach();
    runtime.stop();
  });

  it("protocol v1 (P8-6 FIX1): the history is the server's, without a drawn frame or an animation", () => {
    const s = script([
      playEngineRound(1.234567, 3),
      playEngineRound(1e6, 5),
      playEngineRound(1.6, 4),
      playEngineRound(1.9, 6),
    ]);
    const clock = { now: 0, tick: 0 };
    const open = (tick: number) => {
      clock.tick = tick;
      clock.now = tick / 0.06;
      let peer: ServerPeer | null = null;
      const runtime = new SpectatorRuntime({
        protocol: "v1",
        url: "ws://127.0.0.1:8791/ws",
        now: () => clock.now,
        createSocket: (url) =>
          (peer = new ServerPeer(url, () => ({ tick: clock.tick, script: s }))),
      });
      const session = createSpectatorSession(runtime, {
        createRenderer: (): CanvasRenderer => ({
          resize: () => {},
          frame: () => {},
          dispose: () => {},
        }),
        audio: { createContext: () => null } as never,
      });
      let changes = 0;
      session.history.subscribe(() => void (changes += 1));
      expect(session.history.get()).toEqual([]);
      session.attachCanvas({ clientWidth: 400, clientHeight: 800 } as HTMLCanvasElement);
      peer!.open();
      return { session, peer: peer!, runtime, changes: () => changes };
    };
    const second = Math.ceil((s.rounds[1]!.openedAt + 30) / FRAME_TICKS) * FRAME_TICKS;
    const fourth = Math.ceil((s.rounds[3]!.openedAt + 30) / FRAME_TICKS) * FRAME_TICKS;
    // A tab that stays hidden: no animation frame is ever run.
    const hidden = open(second);
    expect(hidden.session.history.get()).toEqual([{ mult: 1.234567, crashed: true }]);
    for (let t = second + FRAME_TICKS; t <= fourth; t += FRAME_TICKS) {
      clock.tick = t;
      clock.now = t / 0.06;
      for (const m of messagesBetween(s, t - FRAME_TICKS, t)) hidden.peer.push(m);
    }
    const want = [
      { mult: 1.6, crashed: true },
      { mult: 25.5, crashed: false },
      { mult: 1.234567, crashed: true },
    ];
    expect(resultsAt(s, fourth).map((r) => Number(r.multiplier))).toEqual(want.map((w) => w.mult));
    expect(hidden.session.history.get()).toEqual(want);
    expect(hidden.changes()).toBe(3);
    // Nothing was animated, so the wallet knows none of them.
    expect(hidden.session.wallet.get().history).toEqual([]);
    // A page opened (or refreshed) now shows the same.
    const late = open(fourth);
    expect(late.session.history.get()).toEqual(want);
    hidden.runtime.stop();
    late.runtime.stop();
  });
});
