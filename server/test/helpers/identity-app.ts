// TEST ONLY (P8-8): a real app with an IdentityService on an ephemeral loopback port, plus the
// HTTP and WebSocket steps of guest authentication (cookie → /ws-ticket → hello → auth.resume).
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { buildApp, type ServerApp } from "../../src/app";
import { SESSION_COOKIE } from "../../src/identity/cookie";
import { IdentityService, type IdentityOptions } from "../../src/identity/service";
import type { IdentityStore } from "../../src/identity/store";
import { decodeServerFrame } from "../../../src/protocol";
import { clientFrame, handshake, type TestClient } from "./client";
import { TEST_ORIGIN, testConfig } from "./server";

/** A decoded server frame. */
export interface Frame {
  readonly t: string;
  readonly re?: string;
  readonly p: Readonly<Record<string, unknown>>;
}

export interface Res {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
  json(): unknown;
}

export function req(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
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
    r.end();
  });
}

export const ORIGIN = { origin: TEST_ORIGIN };

export const withCookie = (token: string, extra: Record<string, string> = ORIGIN) => ({
  ...extra,
  cookie: `${SESSION_COOKIE}=${token}`,
});

export function tokenOf(res: Res): string {
  const set = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  const m = new RegExp(`^${SESSION_COOKIE}=([A-Za-z0-9_-]{43});`).exec(set[0] ?? "");
  if (!m) throw new Error(`no session cookie (status ${res.status})`);
  return m[1]!;
}

export interface IdentityApp extends ServerApp {
  readonly port: number;
  readonly wsUrl: string;
  readonly logs: string[];
  readonly identity: IdentityService;
  close(): Promise<void>;
  /** POST /auth/guest → { token, playerId }. */
  guest(): Promise<{ token: string; playerId: string }>;
  /** POST /ws-ticket with the cookie → the ticket (throws unless 200). */
  ticket(token: string): Promise<string>;
}

export async function startIdentityApp(
  store: IdentityStore,
  options: IdentityOptions = {},
): Promise<IdentityApp> {
  const identity = new IdentityService(store, options);
  const logs: string[] = [];
  const config = testConfig();
  const server = await buildApp(config, {
    identity,
    logStream: { write: (l: string) => logs.push(l) },
  });
  await server.app.listen({ host: config.host, port: 0 });
  const port = (server.app.server.address() as AddressInfo).port;
  return {
    ...server,
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    logs,
    identity,
    close: () => server.app.close(),
    async guest() {
      const r = await req(port, "POST", "/auth/guest", ORIGIN);
      if (r.status !== 201) throw new Error(`guest: ${r.status}`);
      return { token: tokenOf(r), playerId: (r.json() as { player: { id: string } }).player.id };
    },
    async ticket(token) {
      const r = await req(port, "POST", "/ws-ticket", withCookie(token));
      if (r.status !== 200) throw new Error(`ws-ticket: ${r.status}`);
      return (r.json() as { ticket: string }).ticket;
    },
  };
}

/** A parsed frame, validated by the CLIENT-side protocol decoder (as a real client would). */
export function decoded(text: string): Frame {
  const r = decodeServerFrame(text);
  if (!r.ok) throw new Error(`server frame does not decode: ${r.code} ${r.detail}`);
  return r.msg as unknown as Frame;
}

/** Open + hello + welcome. */
export async function openSession(app: IdentityApp): Promise<TestClient> {
  const { client, welcome } = await handshake(app.wsUrl, { origin: TEST_ORIGIN });
  if (welcome.t !== "welcome") throw new Error("no welcome");
  return client;
}

/** Send auth.resume with `ticket`; the request id. */
export function sendResume(client: TestClient, ticket: string, id?: string): string {
  const frame = clientFrame("auth.resume", { ticket }, id);
  client.send(frame);
  return (JSON.parse(frame) as { id: string }).id;
}

/** Wait until the socket is closed or `ms` elapsed; the close info or null. */
export async function closedWithin(client: TestClient, ms: number) {
  return Promise.race([client.closed, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
}
