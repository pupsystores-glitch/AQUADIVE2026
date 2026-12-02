// P8-5 increment (OD-18.6): the development spectator routes over real loopback sockets, fed by a
// scripted public source (the real Authority is exercised in e2e.test.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { buildApp } from "../../src/app";
import { SpectateBroadcaster, type SpectateSource } from "../../src/gateway/spectate/broadcaster";
import {
  registerSpectateRoutes,
  SPECTATE_PAGE_PATH,
  SPECTATE_SCRIPT_PATH,
  SPECTATE_WS_PATH,
} from "../../src/gateway/spectate/route";
import { connect, type TestClient } from "../helpers/client";
import { startServer, testConfig, waitFor } from "../helpers/server";

const RID = "c".repeat(64);

class TickingSource implements SpectateSource {
  tick = 0;
  seq = 0;
  failing = false;
  async snapshot() {
    if (this.failing) throw new Error("authority gone");
    this.tick += 6;
    return {
      snapshot: {
        schema: "aquadive.scheduler.snapshot",
        version: 1,
        state: "running",
        tick: this.tick,
        lastSeq: this.seq,
        lastRound: 1,
        round: {
          number: 1,
          roundId: RID,
          chainIndex: 1,
          openedAtTick: 0,
          bettingClosesAtTick: 0,
          phase: "diving",
          phaseStartTick: 0,
          phaseEndsAtTick: null,
          multiplier: 1 + this.tick / 1000,
          crashAt: null,
          jackpot: null,
          chests: null,
          boosts: 0,
          reveal: null,
        },
        halting: null,
        halted: null,
      },
    };
  }
  async events() {
    return { events: [], more: false };
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.unstubAllEnvs();
});

async function spectateServer() {
  const config = testConfig({ AQUADIVE_LOG_LEVEL: "silent" });
  const server = await buildApp(config);
  const source = new TickingSource();
  let handle: Awaited<ReturnType<typeof registerSpectateRoutes>> | null = null;
  const broadcaster = new SpectateBroadcaster(source, {
    intervalMs: 50,
    onFailure: () => handle?.failAll(),
  });
  let origins: string[] = [];
  handle = await registerSpectateRoutes(server.app, {
    broadcaster,
    host: config.host,
    origins: () => origins,
    readiness: server.readiness,
    maxConnections: 4,
    maxConnectionsPerIp: 4,
  });
  await server.app.listen({ host: config.host, port: 0 });
  const { port } = server.app.server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  origins = [origin];
  broadcaster.start();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await server.app.close();
  };
  cleanups.push(close);
  return {
    ...server,
    source,
    broadcaster,
    handle,
    origin,
    http: origin,
    ws: `ws://127.0.0.1:${port}${SPECTATE_WS_PATH}`,
    close,
  };
}

const open = (url: string, origin: string | null): TestClient => {
  const c = connect(url, { origin });
  cleanups.push(() => c.close());
  return c;
};
const frames = (c: TestClient) => c.messages.map((m) => JSON.parse(m));

describe("development spectator routes", () => {
  it("are never part of the normal server", async () => {
    const plain = await startServer({ AQUADIVE_LOG_LEVEL: "silent" });
    cleanups.push(() => plain.close());
    expect((await fetch(`${plain.httpUrl}${SPECTATE_PAGE_PATH}`)).status).toBe(404);
    expect((await fetch(`${plain.httpUrl}${SPECTATE_SCRIPT_PATH}`)).status).toBe(404);
  });

  it("refuse a non-loopback bind and NODE_ENV=production", async () => {
    const server = await buildApp(testConfig({ AQUADIVE_LOG_LEVEL: "silent" }));
    cleanups.push(() => server.app.close());
    const b = new SpectateBroadcaster(new TickingSource());
    const base = {
      broadcaster: b,
      origins: () => [],
      readiness: server.readiness,
      maxConnections: 1,
      maxConnectionsPerIp: 1,
    };
    await expect(registerSpectateRoutes(server.app, { ...base, host: "0.0.0.0" })).rejects.toThrow(
      /loopback/,
    );
    await expect(
      registerSpectateRoutes(server.app, { ...base, host: "192.168.1.10" }),
    ).rejects.toThrow(/loopback/);
    vi.stubEnv("NODE_ENV", "production");
    await expect(
      registerSpectateRoutes(server.app, { ...base, host: "127.0.0.1" }),
    ).rejects.toThrow(/production/);
  });

  it("serve the HUD with a strict CSP; the script writes text only", async () => {
    const s = await spectateServer();
    const page = await fetch(`${s.http}${SPECTATE_PAGE_PATH}`);
    expect(page.status).toBe(200);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain(`ws://127.0.0.1:${new URL(s.http).port}`);
    expect(await page.text()).toContain(`<script src="${SPECTATE_SCRIPT_PATH}"></script>`);
    const script = await (await fetch(`${s.http}${SPECTATE_SCRIPT_PATH}`)).text();
    expect(script).toContain("textContent");
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/);
  });

  it("refuse a socket from a foreign or missing Origin", async () => {
    const s = await spectateServer();
    expect(await open(s.ws, "http://evil.example").opened).toBe(false);
    expect(await open(s.ws, null).opened).toBe(false);
    expect(await open(s.ws, "http://localhost:5173").opened).toBe(false);
    expect(s.handle.connectionCount()).toBe(0);
  });

  it("two spectators get a join frame, then byte-identical frames", async () => {
    const s = await spectateServer();
    const a = open(s.ws, s.origin);
    const b = open(s.ws, s.origin);
    expect(await a.opened).toBe(true);
    expect(await b.opened).toBe(true);
    await waitFor(() => a.messages.length >= 6 && b.messages.length >= 6);
    expect(frames(a)[0].join).toBe(true);
    expect(frames(b)[0].join).toBe(true);
    const shared = (c: TestClient) => c.messages.filter((m) => JSON.parse(m).join === false);
    const [sa, sb] = [shared(a), shared(b)];
    // Both saw the same broadcast sequence from the later one's first frame on.
    const start = Math.max(JSON.parse(sa[0]!).state.tick, JSON.parse(sb[0]!).state.tick);
    const from = (xs: string[]) => xs.filter((m) => JSON.parse(m).state.tick >= start).slice(0, 4);
    expect(from(sa)).toEqual(from(sb));
    expect(from(sa)).toHaveLength(4);
  });

  it("a reconnecting spectator resumes from the current state", async () => {
    const s = await spectateServer();
    const a = open(s.ws, s.origin);
    const b = open(s.ws, s.origin);
    await waitFor(() => a.messages.length >= 3);
    a.close();
    await a.closed;
    await waitFor(() => s.handle.connectionCount() === 1);
    const again = open(s.ws, s.origin);
    await waitFor(() => again.messages.length >= 1);
    const join = JSON.parse(again.messages[0]!);
    expect(join.join).toBe(true);
    expect(join.state.tick).toBeGreaterThanOrEqual(JSON.parse(a.messages.at(-1)!).state.tick);
    // The join state is exactly the latest state everyone else received.
    await waitFor(() =>
      b.messages.some((m) => JSON.stringify(JSON.parse(m).state) === JSON.stringify(join.state)),
    );
  });

  it("close a spectator that sends anything (send-only channel)", async () => {
    const s = await spectateServer();
    const a = open(s.ws, s.origin);
    expect(await a.opened).toBe(true);
    a.send(JSON.stringify({ t: "bet.place" }));
    expect((await a.closed).code).toBe(1008);
  });

  it("enforce the connection limit at the upgrade", async () => {
    const s = await spectateServer();
    const four = [1, 2, 3, 4].map(() => open(s.ws, s.origin));
    for (const c of four) expect(await c.opened).toBe(true);
    expect(await open(s.ws, s.origin).opened).toBe(false);
  });

  it("close every spectator 1011 when the round source fails, and refuse new ones", async () => {
    const s = await spectateServer();
    const a = open(s.ws, s.origin);
    expect(await a.opened).toBe(true);
    s.source.failing = true;
    expect((await a.closed).code).toBe(1011);
    expect(s.broadcaster.state).toBe("failed");
    expect(await open(s.ws, s.origin).opened).toBe(false);
  });

  it("close every spectator 1001 on shutdown", async () => {
    const s = await spectateServer();
    const a = open(s.ws, s.origin);
    expect(await a.opened).toBe(true);
    await s.close();
    expect((await a.closed).code).toBe(1001);
    expect(s.broadcaster.state).toBe("stopped");
  });
});
