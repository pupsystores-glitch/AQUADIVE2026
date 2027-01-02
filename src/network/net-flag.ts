// Network spectator feature flag (OD-18.7). PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY.
//
// Disabled by default. Spectator mode is on only when ALL of these hold:
//   1. a DEV build (production builds fold the flag to false and drop the network code path);
//   2. the build-time switch VITE_AQUADIVE_NET_DEV=1 (unset by default);
//   3. `?net=spectate` (the v0 channel) or `?net=spectate-v1` (protocol v1, a DRAFT; P8-6) in the
//      page URL, with the spectator parameters strictly well-formed
//      (see parseSpectatorQuery);
//   4. the page itself is served from a loopback host (127.0.0.1, localhost, [::1]).
// The server address is fixed to ws://127.0.0.1:<port>/dev/spectate/ws (v0) or
// ws://127.0.0.1:<port>/ws (v1); only the port may be
// chosen (`?netport=`, default 8791). Nothing here can point the client at a LAN or public host.
//
// Strict spectator parameters (owner directive 2026-12-03). Spectator-specific parameters are
// `net` and `netport`, each at most once, lowercase, with a literal "&" between parameters. A
// query that touches spectator mode in any other way — a misspelled or differently-cased key
// (`netPort`, `amp;netport`, `NET`), a duplicate key, an encoded separator (`%26`, `%3D`), a bad
// `net` value or an invalid port — is a configuration error: never spectator mode, never a silent
// fallback. Unrelated parameters (e.g. `audiodebug`) are ignored and never affect the result.

export const DEFAULT_SPECTATE_PORT = 8791;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** `net` value → what the client speaks and the server's fixed path. */
const MODES = {
  spectate: { protocol: "v0", path: "/dev/spectate/ws" },
  "spectate-v1": { protocol: "v1", path: "/ws" },
} as const;
type Mode = keyof typeof MODES;
export type SpectatorProtocol = (typeof MODES)[Mode]["protocol"];

export interface SpectatorConfig {
  readonly protocol: SpectatorProtocol;
  readonly url: string;
  readonly port: number;
}

export interface FlagInputs {
  readonly dev: boolean;
  readonly envFlag: unknown;
  readonly search: string | undefined;
  readonly hostname: string | undefined;
}

export type SpectatorConfigErrorCode =
  | "encoded-separator"
  | "duplicate-parameter"
  | "unknown-parameter"
  | "bad-net-value"
  | "netport-without-net"
  | "bad-netport"
  | "env-flag-off"
  | "non-loopback-host";

export interface SpectatorConfigError {
  readonly code: SpectatorConfigErrorCode;
  readonly message: string;
}

type QueryVerdict =
  | { readonly kind: "none" }
  | { readonly kind: "ok"; readonly mode: Mode; readonly port: number }
  | { readonly kind: "error"; readonly code: SpectatorConfigErrorCode; readonly reason: string };

const KNOWN_KEYS = ["net", "netport"] as const;
const PORT_RE = /^[1-9][0-9]{3,4}$/;

/**
 * A key that is, or looks like an attempt at, a spectator parameter: after lowercasing and
 * dropping everything but letters and digits it starts with "net" (optionally after an "amp" left
 * by an HTML-escaped "&amp;") or mentions "spectat". `audiodebug` and other app keys never match.
 */
function isSpectatorKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return /^(amp)?net/.test(k) || k.includes("spectat");
}

/**
 * The strict reading of the page query's spectator parameters. Pure; never throws.
 *   none  — the query does not touch spectator mode (no spectator-like key, no "spectate" value);
 *   ok    — exactly `net=spectate` or `net=spectate-v1`, and at most one valid `netport`;
 *   error — anything else that touches spectator mode.
 */
function parseSpectatorQuery(search: string): QueryVerdict {
  let entries: [string, string][];
  try {
    entries = [...new URLSearchParams(search)];
  } catch {
    return {
      kind: "error",
      code: "unknown-parameter",
      reason: "The URL query could not be parsed.",
    };
  }
  const touching = entries.filter(([k, v]) => isSpectatorKey(k) || /spectat/i.test(v));
  if (touching.length === 0) return { kind: "none" };
  const fail = (code: SpectatorConfigErrorCode, reason: string): QueryVerdict => ({
    kind: "error",
    code,
    reason,
  });

  for (const known of KNOWN_KEYS) {
    if (entries.filter(([k]) => k === known).length > 1) {
      return fail("duplicate-parameter", `The parameter "${known}" appears more than once.`);
    }
  }
  if (touching.some(([k, v]) => /[&=?#]/.test(k) || /[&=?#]/.test(v))) {
    return fail(
      "encoded-separator",
      'A spectator parameter contains "&", "=", "?" or "#" — the URL was probably written with ' +
        'an encoded separator (%26 / %3D). Separate parameters with a literal "&".',
    );
  }
  const stray = touching.find(
    ([k]) => isSpectatorKey(k) && !(KNOWN_KEYS as readonly string[]).includes(k),
  );
  if (stray !== undefined) {
    return fail(
      "unknown-parameter",
      `Unrecognized parameter "${stray[0]}" (only lowercase "net" and "netport" are accepted).`,
    );
  }
  const net = entries.find(([k]) => k === "net")?.[1];
  const rawPort = entries.find(([k]) => k === "netport")?.[1];
  if (net === undefined) {
    if (rawPort !== undefined) {
      return fail("netport-without-net", '"netport" was given without "net=spectate".');
    }
    return fail("bad-net-value", '"spectate" appears in the URL but not as "net=spectate".');
  }
  if (net !== "spectate" && net !== "spectate-v1") {
    return fail(
      "bad-net-value",
      `"net" must be exactly "spectate" or "spectate-v1" (got "${net}").`,
    );
  }
  if (rawPort === undefined) return { kind: "ok", mode: net, port: DEFAULT_SPECTATE_PORT };
  const port = Number(rawPort);
  if (!PORT_RE.test(rawPort) || port < 1024 || port > 65535) {
    return fail("bad-netport", `"netport" must be an integer 1024–65535 (got "${rawPort}").`);
  }
  return { kind: "ok", mode: net, port };
}

/** The spectator configuration, or null when spectator mode is off. Pure. */
export function resolveSpectatorConfig(inputs: FlagInputs): SpectatorConfig | null {
  if (inputs.dev !== true || inputs.envFlag !== "1") return null;
  if (typeof inputs.hostname !== "string" || !LOOPBACK_HOSTS.has(inputs.hostname)) return null;
  const q = parseSpectatorQuery(inputs.search ?? "");
  if (q.kind !== "ok") return null;
  const { protocol, path } = MODES[q.mode];
  return Object.freeze({ protocol, url: `ws://127.0.0.1:${q.port}${path}`, port: q.port });
}

/** The page's flag inputs (browser only; null on the server). */
export function browserSpectatorConfig(): SpectatorConfig | null {
  if (!import.meta.env.DEV) return null;
  if (typeof window === "undefined") return null;
  return resolveSpectatorConfig({
    dev: import.meta.env.DEV,
    envFlag: import.meta.env.VITE_AQUADIVE_NET_DEV,
    search: window.location?.search,
    hostname: window.location?.hostname,
  });
}

// ---------------------------------------------------------------------------------------------
// Configuration errors (owner QA 2026-12-03). A URL that touches spectator mode but does not
// resolve (e.g. `?net=spectate%26netport=8795`, where `%26` makes the whole tail the value of
// `net`) used to fall back silently to the local engine, which looks like a working multiplayer
// page. In DEV builds such a URL is a configuration error instead: the page shows it and does not
// start the local engine. Production builds never report (and never reach) this.

const EXAMPLE_URL = "http://127.0.0.1:<vite-port>/?net=spectate&netport=<server-port>";

/**
 * Why a URL that touches spectator mode does not resolve, or null when it resolves or does not
 * touch spectator mode at all. DEV only: returns null whenever `dev` is not true. Pure.
 */
export function diagnoseSpectatorConfig(inputs: FlagInputs): SpectatorConfigError | null {
  if (inputs.dev !== true) return null;
  const err = (code: SpectatorConfigErrorCode, message: string): SpectatorConfigError =>
    Object.freeze({ code, message: `${message} Expected: ${EXAMPLE_URL}` });
  const q = parseSpectatorQuery(inputs.search ?? "");
  if (q.kind === "none") return null;
  if (q.kind === "error") return err(q.code, q.reason);
  if (inputs.envFlag !== "1") {
    return err(
      "env-flag-off",
      "Spectator mode was requested, but this dev server was not started with " +
        "VITE_AQUADIVE_NET_DEV=1.",
    );
  }
  if (typeof inputs.hostname !== "string" || !LOOPBACK_HOSTS.has(inputs.hostname)) {
    return err(
      "non-loopback-host",
      `Spectator mode runs only on a loopback page host (got "${String(inputs.hostname)}").`,
    );
  }
  return null;
}

/** The page's spectator configuration error (DEV browser only; null otherwise). */
export function browserSpectatorConfigError(): SpectatorConfigError | null {
  if (!import.meta.env.DEV) return null;
  if (typeof window === "undefined") return null;
  return diagnoseSpectatorConfig({
    dev: import.meta.env.DEV,
    envFlag: import.meta.env.VITE_AQUADIVE_NET_DEV,
    search: window.location?.search,
    hostname: window.location?.hostname,
  });
}
