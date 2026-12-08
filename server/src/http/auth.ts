// Identity HTTP routes (P8-8; docs/09 §9.2–§9.4). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
//   POST /auth/guest    201 { player: { id } } + session cookie   | 409 conflict (a live session
//                       was presented) | 403 | 429
//   GET  /auth/session  200 { player: { id, kind } }              | 401 | 429
//   POST /auth/logout   204 + cookie cleared, only once no live session stands behind the cookie
//                       (revoked now, already revoked, unknown, or no cookie); a revoked
//                       session's sockets close with 4003           | 400 cookie unreadable | 403
//                       | 429 logout budget | 503 store failure. 400, 429 and 503 keep the cookie
//                       (the session is not known to be dead). Logout is exempt from the failure
//                       lockout (OD-18.18 S-3, identity/service.ts).
//   POST /ws-ticket     see ws-ticket.ts
//
// Request rules on every identity route (checked before any lookup):
//   - no query string (400): a credential is never accepted from, or placed in, a URL;
//   - no request body (400): none of these routes takes input;
//   - state-changing (POST) routes: CSRF protection. The `Origin` header must equal one of the
//     configured origins exactly (the WebSocket allow-list, gateway/origin-policy.ts) and
//     `Sec-Fetch-Site` must not be `cross-site` (403). A missing Origin is refused. Together with
//     the SameSite=Lax cookie, a cross-site page cannot make the browser perform these requests
//     with the player's cookie.
// Responses never contain the session token (cookie only), and every authentication failure has
// the same body (401 { error: "unauthorized" }): no oracle between unknown, expired, idle, revoked.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { OriginPolicy } from "../gateway/origin-policy";
import { clearSessionCookie, sessionCookie } from "../identity/cookie";
import type { IdentityService, LogoutOutcome } from "../identity/service";
import { errorKind } from "./error-handlers";

export const AUTH_GUEST_PATH = "/auth/guest";
export const AUTH_SESSION_PATH = "/auth/session";
export const AUTH_LOGOUT_PATH = "/auth/logout";

export const refuse = (reply: FastifyReply, status: 400 | 401 | 403 | 409 | 429 | 503) =>
  reply.code(status).send({ error: errorKind(status) });

/** Pre-handler checks shared by every identity route; true when the request was refused. */
export function refuseIdentityRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  origins: OriginPolicy,
): boolean {
  if (request.url.includes("?") || request.url.includes("#")) {
    refuse(reply, 400);
    return true;
  }
  const length = request.headers["content-length"];
  if (
    (length !== undefined && length !== "0") ||
    request.headers["transfer-encoding"] !== undefined
  ) {
    refuse(reply, 400);
    return true;
  }
  if (request.method !== "GET") {
    const site = request.headers["sec-fetch-site"];
    if (!origins.allows(request.headers.origin) || site === "cross-site") {
      request.log.info("identity request refused: csrf");
      refuse(reply, 403);
      return true;
    }
  }
  return false;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  identity: IdentityService,
  allowedOrigins: readonly string[],
): void {
  const origins = new OriginPolicy(allowedOrigins);
  const guard = async (request: FastifyRequest, reply: FastifyReply) => {
    if (refuseIdentityRequest(request, reply, origins)) return reply;
  };

  app.post(AUTH_GUEST_PATH, { preValidation: guard }, async (request, reply) => {
    const outcome = await identity.createGuest(request.headers.cookie, request.ip);
    if (outcome.kind === "rate-limited") return refuse(reply, 429);
    if (outcome.kind === "already-authenticated") return refuse(reply, 409);
    request.log.info("guest created");
    reply.header("set-cookie", sessionCookie(outcome.token, outcome.maxAgeSeconds));
    return reply.code(201).send({ player: { id: outcome.playerId } });
  });

  app.get(AUTH_SESSION_PATH, { preValidation: guard }, async (request, reply) => {
    const auth = await identity.sessionFromCookie(request.headers.cookie, request.ip);
    if (auth.kind === "rate-limited") return refuse(reply, 429);
    if (auth.kind !== "ok") return refuse(reply, 401);
    return { player: { id: auth.session.playerId, kind: auth.session.kind } };
  });

  app.post(AUTH_LOGOUT_PATH, { preValidation: guard }, async (request, reply) => {
    let outcome: LogoutOutcome;
    try {
      outcome = await identity.logout(request.headers.cookie, request.ip);
    } catch {
      // Fail closed: the revocation is not known to have happened, so the client is not told it
      // is logged out and keeps its cookie (it may retry). The error itself is not logged.
      request.log.error({ statusCode: 503 }, "logout failed: session store unavailable");
      return refuse(reply, 503);
    }
    if (outcome.kind === "rate-limited") return refuse(reply, 429);
    if (outcome.kind === "unreadable") return refuse(reply, 400);
    if (outcome.revoked) request.log.info("session revoked: logout");
    reply.header("set-cookie", clearSessionCookie());
    return reply.code(204).send();
  });
}
