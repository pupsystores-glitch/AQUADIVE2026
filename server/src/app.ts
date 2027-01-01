// Application construction, separate from the executable entrypoint (P8-2).
//
// `buildApp` creates a configured Fastify instance without listening, so
// integration tests start it on an ephemeral loopback port and close it
// again. `main.ts` is the only place that reads the environment, listens and
// handles signals.

import Fastify, { type FastifyInstance } from "fastify";
import type { ServerConfig } from "./config";
import type { PublicRoundStream } from "./gateway/broadcast";
import { registerGateway, type GatewayHandle } from "./gateway/server";
import { registerAuthRoutes } from "./http/auth";
import { registerErrorHandlers } from "./http/error-handlers";
import { registerHealthRoutes } from "./http/health";
import { registerWsTicketRoute } from "./http/ws-ticket";
import type { IdentityService } from "./identity/service";
import { loggerOptions, type LogDestination } from "./ops/logger";
import { Readiness } from "./ops/readiness";

/** HTTP limits: no route accepts a body, and slow or idle HTTP clients are cut off. */
export const HTTP_LIMITS = {
  bodyLimitBytes: 1024,
  requestTimeoutMs: 10_000,
  keepAliveTimeoutMs: 5_000,
} as const;

/** Headers on every HTTP response. */
const RESPONSE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

export interface AppOptions {
  /** Capture log lines instead of writing them to stdout (tests). */
  readonly logStream?: LogDestination;
  /**
   * P8-8 identity (guest sessions, /ws-ticket, WebSocket `auth.resume`). Without it no identity
   * route exists and `auth.resume` is refused (the P8-2 skeleton and the spectator mode are
   * unchanged). The caller owns the store and its pool; the
   * app starts and stops the revocation sweep with its own lifecycle.
   */
  readonly identity?: IdentityService;
  /**
   * P8-5 protocol v1 public round stream on /ws: LOOPBACK DEVELOPMENT ONLY, off unless given.
   * `main.ts` never gives one; `buildApp` rejects it with NODE_ENV=production or a non-loopback
   * host (gateway/server.ts). Independent of `identity`, of PostgreSQL and of the ledger.
   */
  readonly rounds?: PublicRoundStream;
}

export interface ServerApp {
  readonly app: FastifyInstance;
  readonly readiness: Readiness;
  readonly gateway: GatewayHandle;
}

export async function buildApp(config: ServerConfig, options: AppOptions = {}): Promise<ServerApp> {
  const app = Fastify({
    logger: loggerOptions(config.logLevel, options.logStream),
    bodyLimit: HTTP_LIMITS.bodyLimitBytes,
    requestTimeout: HTTP_LIMITS.requestTimeoutMs,
    keepAliveTimeout: HTTP_LIMITS.keepAliveTimeoutMs,
    trustProxy: false,
    return503OnClosing: true,
  });
  const readiness = new Readiness();

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.headers(RESPONSE_HEADERS);
    return payload;
  });
  registerErrorHandlers(app);
  registerHealthRoutes(app, readiness);
  const { identity, rounds } = options;
  if (identity !== undefined) {
    registerAuthRoutes(app, identity, config.allowedOrigins);
    registerWsTicketRoute(app, identity, config.allowedOrigins);
    app.addHook("onReady", async () => identity.start(app.log)); // sweep failures are logged
    app.addHook("onClose", async () => identity.stop());
  }
  const gateway = await registerGateway(app, { config, readiness, identity, rounds });

  return { app, readiness, gateway };
}
