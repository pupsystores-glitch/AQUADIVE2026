// OD-18.7: the spectator WebSocket client — loopback-only URLs, receive-only, resync on every
// (re)connect, sequence/tick ordering, malformed frames, staleness and jittered backoff.
import { describe, expect, it } from "vitest";
import {
  BACKOFF_MAX_MS,
  CLOSE_PROTOCOL,
  CLOSE_STALE,
  SpectateConnection,
  isLoopbackSpectateUrl,
  type SocketLike,
} from "./spectate-connection";

const URL = "ws://127.0.0.1:8791/dev/spectate/ws";

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  closed: { code?: number; reason?: string } | null = null;
  constructor(readonly url: string) {}
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  /** The client must never send: a call fails the test. */
  send(): never {
    throw new Error("the spectator client sent a frame");
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  deliver(data: unknown) {
    this.onmessage?.({ data });
  }
  serverClose(code = 1006) {
    this.onclose?.({ code });
  }
}

function harness(random = () => 1) {
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number; id: number; live: boolean }[] = [];
  const frames: { lastSeq: number; resync: boolean }[] = [];
  let now = 0;
  let id = 0;
  const conn = new SpectateConnection({
    url: URL,
    createSocket: (u) => {
      const s = new FakeSocket(u);
      sockets.push(s);
      return s;
    },
    onFrame: (f, _at, resync) => frames.push({ lastSeq: f.state.lastSeq, resync }),
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { fn, ms, id: ++id, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { live: boolean }).live = false;
    },
    random,
  });
  const fire = (pred: (t: { ms: number }) => boolean) => {
    const t = timers.find((x) => x.live && pred(x));
    if (!t) throw new Error("no such timer");
    t.live = false;
    now += t.ms;
    t.fn();
    return t.ms;
  };
  return { conn, sockets, timers, frames, fire, last: () => sockets[sockets.length - 1]! };
}

const frame = (o: { join?: boolean; tick: number; lastSeq: number; events?: number[] }) =>
  JSON.stringify({
    t: "spectate.update",
    v: 0,
    join: o.join ?? false,
    events: (o.events ?? []).map((seq) => ({ seq, tick: o.tick, type: "round.boost", round: 1 })),
    state: {
      state: "running",
      tick: o.tick,
      lastSeq: o.lastSeq,
      lastRound: 0,
      round: null,
      halting: null,
      halted: null,
    },
  });

describe("spectator connection", () => {
  it("accepts loopback spectator URLs only", () => {
    expect(isLoopbackSpectateUrl(URL)).toBe(true);
    expect(isLoopbackSpectateUrl("ws://localhost:8791/dev/spectate/ws")).toBe(true);
    expect(isLoopbackSpectateUrl("ws://[::1]:8791/dev/spectate/ws")).toBe(true);
    for (const bad of [
      "ws://192.168.1.20:8791/dev/spectate/ws",
      "ws://0.0.0.0:8791/dev/spectate/ws",
      "wss://127.0.0.1:8791/dev/spectate/ws",
      "ws://127.0.0.1/dev/spectate/ws",
      "ws://127.0.0.1:99999/dev/spectate/ws",
      "ws://localhost.evil.example:8791/dev/spectate/ws",
      "ws://127.0.0.1:8791/dev/spectate/ws?x=1",
      "ws://user@127.0.0.1:8791/dev/spectate/ws",
      "http://127.0.0.1:8791/dev/spectate/ws",
    ]) {
      expect(isLoopbackSpectateUrl(bad), bad).toBe(false);
      expect(() => new SpectateConnection({ url: bad, onFrame: () => {} })).toThrow(/loopback/);
    }
  });

  it("first frame of each connection is a resync; consecutive frames follow; never sends", () => {
    const h = harness();
    h.conn.start();
    expect(h.conn.status).toBe("connecting");
    h.last().open();
    h.last().deliver(frame({ join: true, tick: 100, lastSeq: 7 }));
    h.last().deliver(frame({ tick: 106, lastSeq: 9, events: [8, 9] }));
    h.last().deliver(frame({ tick: 112, lastSeq: 9 }));
    expect(h.conn.status).toBe("live");
    expect(h.frames).toEqual([
      { lastSeq: 7, resync: true },
      { lastSeq: 9, resync: false },
      { lastSeq: 9, resync: false },
    ]);
    expect(h.last().closed).toBeNull();
  });

  for (const [label, bad, reason] of [
    ["an event gap", frame({ tick: 106, lastSeq: 10, events: [9, 10] }), "event-gap"],
    ["a sequence moving without events", frame({ tick: 106, lastSeq: 8 }), "seq-without-events"],
    ["a server tick going backwards", frame({ tick: 99, lastSeq: 7 }), "tick-regressed"],
    ["a join frame mid-stream", frame({ join: true, tick: 106, lastSeq: 7 }), "join-mid-stream"],
    ["a malformed frame", '{"t":', "not-json"],
    ["a binary frame", new Uint8Array([1, 2]), "not-text"],
  ] as const) {
    it(`drops the socket on ${label}, then reconnects and resyncs`, () => {
      const h = harness();
      h.conn.start();
      h.last().open();
      h.last().deliver(frame({ join: true, tick: 100, lastSeq: 7 }));
      const first = h.last();
      first.deliver(bad);
      expect(first.closed?.code).toBe(CLOSE_PROTOCOL);
      expect(h.conn.counters.lastRefusal).toBe(reason);
      expect(h.conn.status).toBe("reconnecting");
      first.deliver(frame({ tick: 120, lastSeq: 7 })); // late frames of the dropped socket are ignored
      const delay = h.fire((t) => t.ms <= 500);
      expect(delay).toBeGreaterThanOrEqual(250);
      expect(h.sockets).toHaveLength(2);
      h.last().open();
      h.last().deliver(frame({ join: true, tick: 130, lastSeq: 12 }));
      expect(h.frames.map((f) => f.resync)).toEqual([true, true]);
      expect(h.conn.status).toBe("live");
    });
  }

  it("a silent socket is stale after 2 s and is replaced", () => {
    const h = harness();
    h.conn.start();
    h.last().open();
    h.last().deliver(frame({ join: true, tick: 100, lastSeq: 7 }));
    h.fire((t) => t.ms === 2000);
    expect(h.sockets[0]!.closed?.code).toBe(CLOSE_STALE);
    expect(h.conn.counters.stale).toBe(1);
  });

  it("backoff doubles from 0.5 s to the 8 s cap, with jitter, and resets after a valid frame", () => {
    const h = harness(() => 1);
    h.conn.start();
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      h.last().serverClose();
      delays.push(h.fire(() => true));
    }
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000]);
    expect(Math.max(...delays)).toBe(BACKOFF_MAX_MS);
    h.last().open();
    h.last().deliver(frame({ join: true, tick: 1, lastSeq: 0 }));
    h.last().serverClose();
    expect(h.fire(() => true)).toBe(500);
    const j = harness(() => 0);
    j.conn.start();
    j.last().serverClose();
    expect(j.fire(() => true)).toBe(250);
  });

  it("stop() closes the socket and never reconnects", () => {
    const h = harness();
    h.conn.start();
    h.last().open();
    h.conn.stop();
    expect(h.sockets[0]!.closed?.code).toBe(1000);
    expect(h.conn.status).toBe("stopped");
    expect(h.timers.filter((t) => t.live)).toHaveLength(0);
  });
});
