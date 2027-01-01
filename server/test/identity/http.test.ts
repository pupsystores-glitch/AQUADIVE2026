// P8-8 identity over HTTP: a real app (buildApp + IdentityService + PostgreSQL as
// aquadive_identity, migration 0009) on an ephemeral loopback port. aquadive_app, which migration 0010
// left without any identity privilege, fails closed on every route. CSRF, cookie attributes, fixation, token-not-in-URL, brute force,
// ticket rate limit, logout, restart, log hygiene, gateway/spectator behaviour unchanged,
// ticket-issue latency.
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type ServerApp } from "../../src/app";
import { SESSION_COOKIE } from "../../src/identity/cookie";
import { IdentityService, type IdentityOptions } from "../../src/identity/service";
import { PgIdentityStore } from "../../src/persistence/identity-store";
import { clientFrame, handshake } from "../helpers/client";
import { describePg, freshDatabase, type TestDatabase } from "../helpers/pg";
import { startServer, TEST_ORIGIN, testConfig } from "../helpers/server";

/** What the routes answer with (src/http/auth.ts, ws-ticket.ts); each test reads the fields of its route. */
interface Body {
  player: { id: string; kind?: string };
  ticket: string;
  expiresInMs: number;
}

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: () => Body;
}

function req(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          text,
          json: () => JSON.parse(text),
        }),
      );
    });
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

const ORIGIN = { origin: TEST_ORIGIN };
const tokenOf = (res: Res) => {
  const set = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  const m = new RegExp(`^${SESSION_COOKIE}=([A-Za-z0-9_-]{43});`).exec(set[0] ?? "");
  if (!m) throw new Error("no session cookie");
  return m[1]!;
};
const withCookie = (token: string, extra: Record<string, string> = ORIGIN) => ({
  ...extra,
  cookie: `${SESSION_COOKIE}=${token}`,
});

let db: TestDatabase;
interface Running extends ServerApp {
  port: number;
  logs: string[];
  identity: IdentityService;
}
const running: Running[] = [];

async function start(
  options: IdentityOptions = {},
  pool: Pool = db.rolePool("identity", { max: 4 }),
): Promise<Running> {
  const identity = new IdentityService(new PgIdentityStore(pool), options);
  const logs: string[] = [];
  const config = testConfig();
  const server = await buildApp(config, {
    identity,
    logStream: { write: (l: string) => logs.push(l) },
  });
  await server.app.listen({ host: config.host, port: 0 });
  const r = { ...server, port: (server.app.server.address() as AddressInfo).port, logs, identity };
  running.push(r);
  return r;
}

describePg("P8-8 identity HTTP", () => {
  beforeAll(async () => {
    db = await freshDatabase();
  }, 60_000);
  afterEach(async () => {
    await Promise.all(running.splice(0).map((r) => r.app.close()));
  });
  afterAll(async () => {
    await db?.drop();
  });

  it("guest → cookie → session → ticket; the token appears only in Set-Cookie", async () => {
    const s = await start();
    const g = await req(s.port, "POST", "/auth/guest", ORIGIN);
    expect(g.status).toBe(201);
    const token = tokenOf(g);
    const set = ([] as string[]).concat(g.headers["set-cookie"] ?? [])[0]!;
    expect(set).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800$/);
    expect(g.text).not.toContain(token);
    const playerId = g.json().player.id as string;
    expect(Object.keys(g.json())).toEqual(["player"]);
    expect(g.headers["cache-control"]).toBe("no-store");

    const me = await req(s.port, "GET", "/auth/session", withCookie(token, {}));
    expect([me.status, me.json()]).toEqual([200, { player: { id: playerId, kind: "guest" } }]);

    const t = await req(s.port, "POST", "/ws-ticket", withCookie(token));
    expect(t.status).toBe(200);
    const { ticket, expiresInMs } = t.json();
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresInMs).toBe(30_000);
    expect(await s.identity.redeemTicket(ticket, "x")).toMatchObject({
      kind: "ok",
      session: { playerId },
    });

    // Log hygiene: neither credential is ever written to the log.
    const logs = s.logs.join("\n");
    expect(logs).not.toContain(token);
    expect(logs).not.toContain(ticket);
  });

  it("CSRF: POST without Origin, with a foreign Origin, or cross-site fetch metadata → 403", async () => {
    const s = await start();
    const token = tokenOf(await req(s.port, "POST", "/auth/guest", ORIGIN));
    for (const headers of [
      { cookie: `${SESSION_COOKIE}=${token}` },
      withCookie(token, { origin: "http://evil.example" }),
      withCookie(token, { origin: "null" }),
      withCookie(token, { origin: `${TEST_ORIGIN}.evil.example` }),
      withCookie(token, { ...ORIGIN, "sec-fetch-site": "cross-site" }),
    ]) {
      for (const path of ["/ws-ticket", "/auth/logout", "/auth/guest"]) {
        const r = await req(s.port, "POST", path, headers);
        expect([path, r.status, r.json()]).toEqual([path, 403, { error: "forbidden" }]);
        expect(r.headers["set-cookie"]).toBeUndefined();
      }
    }
    // The session survived every refused logout.
    expect((await req(s.port, "GET", "/auth/session", withCookie(token, {}))).status).toBe(200);
    // same-origin fetch metadata is fine
    expect(
      (
        await req(
          s.port,
          "POST",
          "/ws-ticket",
          withCookie(token, { ...ORIGIN, "sec-fetch-site": "same-site" }),
        )
      ).status,
    ).toBe(200);
  });

  it("token-in-URL: identity routes refuse any query string and never read credentials from it", async () => {
    const s = await start();
    const token = tokenOf(await req(s.port, "POST", "/auth/guest", ORIGIN));
    for (const [m, p] of [
      ["GET", `/auth/session?token=${token}`],
      ["GET", `/auth/session?${SESSION_COOKIE}=${token}`],
      ["POST", `/ws-ticket?session=${token}`],
      ["POST", "/auth/guest?x=1"],
    ] as const) {
      const r = await req(s.port, m, p, m === "POST" ? ORIGIN : {});
      expect([p.split("?")[0], r.status]).toEqual([p.split("?")[0], 400]);
    }
    // And a URL-borne token alone authenticates nothing.
    expect(s.logs.join("\n")).not.toContain(token);
  });

  it("a request body is refused (no identity route takes input)", async () => {
    const s = await start();
    const r = await req(
      s.port,
      "POST",
      "/auth/guest",
      { ...ORIGIN, "content-type": "application/json" },
      '{"playerId":"x"}',
    );
    expect(r.status).toBe(400);
    expect(r.text).not.toContain("playerId");
  });

  it("session fixation: an unknown cookie is never adopted; a live one blocks a second guest", async () => {
    const s = await start();
    const planted = "A".repeat(43);
    const g = await req(s.port, "POST", "/auth/guest", withCookie(planted));
    expect(g.status).toBe(201);
    const token = tokenOf(g);
    expect(token).not.toBe(planted);
    expect((await req(s.port, "GET", "/auth/session", withCookie(planted, {}))).status).toBe(401);
    const again = await req(s.port, "POST", "/auth/guest", withCookie(token));
    expect([again.status, again.json()]).toEqual([409, { error: "conflict" }]);
    expect(again.headers["set-cookie"]).toBeUndefined();
    // Shadowed cookie (two copies) = no session.
    const dup = await req(s.port, "GET", "/auth/session", {
      cookie: `${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${planted}`,
    });
    expect(dup.status).toBe(401);
  });

  it("every 401 has one body: unknown, malformed, missing, revoked", async () => {
    const s = await start();
    const token = tokenOf(await req(s.port, "POST", "/auth/guest", ORIGIN));
    await req(s.port, "POST", "/auth/logout", withCookie(token));
    const bodies = new Set<string>();
    for (const headers of <Record<string, string>[]>[
      {},
      { cookie: `${SESSION_COOKIE}=x` },
      { cookie: `${SESSION_COOKIE}=${"B".repeat(43)}` },
      { cookie: `${SESSION_COOKIE}=${token}` },
    ]) {
      const r = await req(s.port, "GET", "/auth/session", headers);
      expect(r.status).toBe(401);
      bodies.add(r.text);
    }
    expect([...bodies]).toEqual(['{"error":"unauthorized"}']);
  });

  it("brute force: 20 failed credentials from one address lock it out (429), valid ones included", async () => {
    const s = await start();
    const token = tokenOf(await req(s.port, "POST", "/auth/guest", ORIGIN));
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) {
      const guess = `${String(i).padStart(2, "0")}${"C".repeat(41)}`;
      statuses.push(
        (await req(s.port, "GET", "/auth/session", { cookie: `${SESSION_COOKIE}=${guess}` }))
          .status,
      );
    }
    expect(statuses.slice(0, 20).every((x) => x === 401)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
    expect((await req(s.port, "GET", "/auth/session", withCookie(token, {}))).status).toBe(429);
    expect((await req(s.port, "POST", "/ws-ticket", withCookie(token))).status).toBe(429);
  });

  it("/ws-ticket: 10 per session per minute (docs/09 §9.5), then 429; other sessions unaffected", async () => {
    const s = await start();
    const a = tokenOf(await req(s.port, "POST", "/auth/guest", ORIGIN));
    const statuses = [];
    for (let i = 0; i < 12; i++)
      statuses.push((await req(s.port, "POST", "/ws-ticket", withCookie(a))).status);
    expect(statuses).toEqual([...Array(10).fill(200), 429, 429]);
    const b = tokenOf(await req(s.port, "POST", "/auth/guest", ORIGIN));
    expect((await req(s.port, "POST", "/ws-ticket", withCookie(b))).status).toBe(200);
  });

  it("guest creation is limited per address (provisional 5 / 10 min)", async () => {
    const s = await start();
    const statuses = [];
    for (let i = 0; i < 6; i++)
      statuses.push((await req(s.port, "POST", "/auth/guest", ORIGIN)).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });

  it("logout: 204, cookie cleared, session dead, bound sockets closed 4003 at once", async () => {
    const s = await start();
    const token = tokenOf(await req(s.port, "POST", "/auth/guest", ORIGIN));
    const t = (await req(s.port, "POST", "/ws-ticket", withCookie(token))).json().ticket;
    const redeemed = await s.identity.redeemTicket(t, "x");
    if (redeemed.kind !== "ok") throw new Error("redeem");
    const closes: number[] = [];
    s.identity.bindings.bind(redeemed.session.sessionId, {
      closeForIdentity: (c) => closes.push(c),
    });
    const out = await req(s.port, "POST", "/auth/logout", withCookie(token));
    expect(out.status).toBe(204);
    expect(([] as string[]).concat(out.headers["set-cookie"] ?? [])[0]).toMatch(
      /^__Host-aqd_session=; .*Max-Age=0$/,
    );
    expect(closes).toEqual([4003]);
    expect((await req(s.port, "GET", "/auth/session", withCookie(token, {}))).status).toBe(401);
    expect((await req(s.port, "POST", "/ws-ticket", withCookie(token))).status).toBe(401);
    // Logout without a session is harmless and gives no oracle.
    expect((await req(s.port, "POST", "/auth/logout", ORIGIN)).status).toBe(204);
  });

  it("restart: a new app on the same database honours the existing cookie", async () => {
    const s1 = await start();
    const token = tokenOf(await req(s1.port, "POST", "/auth/guest", ORIGIN));
    await s1.app.close();
    const s2 = await start();
    expect((await req(s2.port, "GET", "/auth/session", withCookie(token, {}))).status).toBe(200);
    expect((await req(s2.port, "POST", "/ws-ticket", withCookie(token))).status).toBe(200);
  });

  it("migration 0010: with an aquadive_app pool every identity route fails closed (500; logout 503), sets no cookie and changes nothing", async () => {
    const live = await start();
    const token = tokenOf(await req(live.port, "POST", "/auth/guest", ORIGIN));
    const admin = db.pool({ max: 1 });
    const rows = async () =>
      (
        await admin.query(
          `SELECT (SELECT count(*)::int FROM players) AS players,
                  (SELECT count(*)::int FROM ws_tickets) AS tickets,
                  (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM sessions s) AS sessions`,
        )
      ).rows[0];
    const before = await rows();
    const s = await start({}, db.rolePool("app", { max: 2 }));
    for (const [method, path, headers, status, error] of [
      ["POST", "/auth/guest", ORIGIN, 500, "internal"],
      ["GET", "/auth/session", withCookie(token, {}), 500, "internal"],
      ["POST", "/ws-ticket", withCookie(token), 500, "internal"],
      ["POST", "/auth/logout", withCookie(token), 503, "unavailable"],
    ] as const) {
      const r = await req(s.port, method, path, headers);
      expect([path, r.status, r.json()]).toEqual([path, status, { error }]);
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
    expect(await rows()).toEqual(before);
    expect(s.logs.join("\n")).not.toContain(token);
    // The same cookie still works through the identity login.
    expect((await req(live.port, "GET", "/auth/session", withCookie(token, {}))).status).toBe(200);
  });

  // OD-18.15 (2026-12-07) replaced the OD-18.14 assertion "auth.resume still refused and does NOT
  // consume the ticket": with an identity service the gateway now redeems the ticket.
  it("gateway: hello/welcome without player; auth.resume authenticates and consumes the ticket", async () => {
    const s = await start();
    const g = await req(s.port, "POST", "/auth/guest", ORIGIN);
    const token = tokenOf(g);
    const ticket = (await req(s.port, "POST", "/ws-ticket", withCookie(token))).json()
      .ticket as string;
    const { client, welcome } = await handshake(`ws://127.0.0.1:${s.port}/ws`, {
      origin: TEST_ORIGIN,
    });
    expect(welcome.t).toBe("welcome");
    expect((welcome.p as Record<string, unknown>).player).toBeUndefined();
    client.send(clientFrame("auth.resume", { ticket }));
    const ok = JSON.parse(await client.next());
    expect(ok).toMatchObject({ t: "auth.ok", p: { playerId: g.json().player.id } });
    expect(ok.p.player).toBeUndefined();
    client.close();
    await client.closed;
    expect(await s.identity.redeemTicket(ticket, "x")).toEqual({ kind: "refused" }); // consumed
  });

  it("ticket issue latency p99 < 20 ms (docs/09 P8-8 performance; HTTP, 300 sequential)", async () => {
    const s = await start({ ticketsPerSession: { max: 1_000, windowMs: 60_000 } });
    const token = tokenOf(await req(s.port, "POST", "/auth/guest", ORIGIN));
    const ms: number[] = [];
    for (let i = 0; i < 330; i++) {
      const t0 = performance.now();
      const r = await req(s.port, "POST", "/ws-ticket", withCookie(token));
      const dt = performance.now() - t0;
      expect(r.status).toBe(200);
      if (i >= 30) ms.push(dt); // warm-up excluded
    }
    ms.sort((a, b) => a - b);
    const p = (q: number) => ms[Math.min(ms.length - 1, Math.ceil(q * ms.length) - 1)]!;
    console.log(
      `[P8-8 perf] /ws-ticket n=${ms.length} p50=${p(0.5).toFixed(2)}ms p99=${p(0.99).toFixed(2)}ms max=${ms.at(-1)!.toFixed(2)}ms`,
    );
    if (process.env.AQUADIVE_PERF_ASSERT === "1") expect(p(0.99)).toBeLessThan(20);
  }, 60_000);
});

describe("P8-8 identity routes are absent without an identity service", () => {
  it("the default app (P8-2 skeleton) has no /auth or /ws-ticket route", async () => {
    const s = await startServer();
    try {
      for (const [m, p] of [
        ["POST", "/auth/guest"],
        ["GET", "/auth/session"],
        ["POST", "/auth/logout"],
        ["POST", "/ws-ticket"],
      ] as const) {
        const r = await req(s.port, m, p, ORIGIN);
        expect([p, r.status]).toEqual([p, 404]);
      }
    } finally {
      await s.close();
    }
  });
});
