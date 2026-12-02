// OD-18.7: the Classic session driven by the loopback spectator runtime. The real SpectatorRuntime
// (connection + replica) is fed server frames through a fake socket; the session's own round
// store, renderer sink and FX wiring must follow the server round, and no command may reach
// anything (spectator mode: the server is authoritative, no bets).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BALANCE } from "@/game/constants";
import type { SocketLike } from "@/network/spectate-connection";
import { SpectatorRuntime } from "@/network/spectator-runtime";
import { frameTexts, playEngineRound } from "@/network/test/engine-rounds";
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
    expect(session.wallet.get().balance).toBe(DEFAULT_BALANCE);
    expect(session.round.get().participants).toEqual([null, null]);
    expect(runtime.status().connection).toBe("live");
    expect(runtime.status().replica.exact).toBe(true);
    expect(runtime.status().replica.divergences).toBe(0);
    detach();
    runtime.stop();
  });
});
