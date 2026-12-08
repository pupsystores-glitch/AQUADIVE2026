// The session cookie (P8-8; docs/09 §9.3). PLAY MONEY ONLY.
//
// `__Host-aqd_session=<token>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=<s>`
//
// - HttpOnly: page scripts cannot read the token. Secure + the `__Host-` prefix: browsers accept
//   the cookie only from a secure context (https, or loopback http), only without a Domain
//   attribute and only with Path=/, so a sibling subdomain cannot plant or overwrite it.
// - SameSite=Lax: not sent on cross-site subrequests (POST included); CSRF protection on
//   state-changing routes is additionally enforced by the Origin check (http/auth.ts).
// - The token is never placed in a URL, a response body or a log line.
//
// Reading is strict: the header must hold exactly ONE cookie of this name with a well-formed
// value. Two copies (cookie tossing / shadowing) or a malformed value count as no session.

import { isWellFormedSecret } from "./tokens";

export const SESSION_COOKIE = "__Host-aqd_session";

const MAX_COOKIE_HEADER = 4096;

/** The session token in a Cookie header, or null (absent, duplicated, malformed). */
export function readSessionCookie(header: string | string[] | undefined): string | null {
  if (typeof header !== "string" || header.length > MAX_COOKIE_HEADER) return null;
  let found: string | null = null;
  let count = 0;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    count += 1;
    found = part.slice(eq + 1).trim();
  }
  return count === 1 && isWellFormedSecret(found) ? found : null;
}

/** Set-Cookie value that stores `token` for `maxAgeSeconds`. */
export function sessionCookie(token: string, maxAgeSeconds: number): string {
  if (!isWellFormedSecret(token)) throw new TypeError("token");
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 1) throw new RangeError("maxAge");
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

/** Set-Cookie value that deletes the session cookie. */
export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}
