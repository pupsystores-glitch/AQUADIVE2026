# `server/` — AQUADIVE backend skeleton (P8-2)

**Status: P8-2 skeleton, 2026-11-18. Accepted by the owner for local development only. Not production-ready. Not connected to the game. Play money only.** Security review: §11.

**P8-3c, 2026-11-19 (local development only; accepted for local development on 2026-11-23, committed locally, not pushed):** the package also compiles the shared fairness library and contains a node:crypto fairness adapter, a chain vault and a development-only in-memory chain store (`src/fairness.ts`, `src/fairness/`; §12). None of it is imported by the entrypoint, the HTTP routes or the WebSocket gateway: the running server behaves exactly as in P8-2.

**P8-4a, 2026-11-23 (offline development and testing only; accepted for local development only and committed locally, not pushed; M-3 build integrity open):** the engine bundle now exports only a sealed round runner, and `src/round/` precomputes immutable RoundScripts offline from isolated development chains (§14). Nothing in the entrypoint, the HTTP routes or the WebSocket gateway reaches it.

**P8-4a-1, 2026-11-23 / 24 (offline development only; accepted for local development only and committed locally, not pushed):** a reviewed, Git-tracked trusted manifest (`integrity/engine-manifest.json`) of the offline round runtime; the build fails and the loader refuses on any mismatch (§15). M-3 is addressed within the trusted-build model only; the in-process check verifies itself and is not a defence against deliberate tampering of the deployed build, same-process code or a rewritten manifest (§15 "Trust boundaries").

A Fastify service with health endpoints and a WebSocket endpoint that performs the protocol v1 (DRAFT) `hello` → `welcome` handshake and nothing else. There is no round engine, no authentication, no wallet, no ledger, no database and no money. The running game does not talk to it: the frontend stays in local demo mode.

The owner authorized P8-2 as a narrowly scoped Phase 8 implementation exception (2026-11-18) while Phase 7 stays open. Design: `docs/09_BACKEND_ARCHITECTURE.md` §29 P8-2, §8.3–§8.4, §9.1, §9.5, §23.2, §23.4; owner decisions A–D: docs/09 §37.

## 1. What it does, and what it does not

| Does                                                                                                             | Does not                                                 |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `GET /health/live`, `GET /health/ready`                                                                          | Run rounds, ticks, crashes, bonuses or any game state    |
| WebSocket `GET /ws`: Origin check, connection limits, hello timeout, frame-size and frame-rate limits, heartbeat | Authenticate anyone (`auth.resume` is refused)           |
| `hello` → `welcome` with the negotiated protocol, a fresh connection id, the server time and 60 Hz               | Send a round snapshot (only §48) or private player state |
| Refuse every other request with an `error` frame before processing                                               | Place, cash out, pick, settle, pay or store anything     |
| Close connections with documented codes; graceful shutdown                                                       | `pong`; `sync.request` and broadcasts only with §48      |

## 2. Layout

| Path                                 | Responsibility                                                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------- |
| `src/main.ts`                        | Executable entrypoint: environment → config, build, listen, signals                |
| `src/app.ts`                         | `buildApp(config)`: the Fastify instance without listening (used by tests)         |
| `src/config.ts`                      | Environment parsing and validation                                                 |
| `src/protocol.ts`                    | The only bridge to the shared protocol `../src/protocol` (public index only)       |
| `src/http/health.ts`                 | Health routes                                                                      |
| `src/http/error-handlers.ts`         | Fixed-body HTTP error and not-found handling                                       |
| `src/ops/logger.ts`                  | Fastify's built-in pino logger options: redaction, path-only request URLs          |
| `src/ops/readiness.ts`               | Ready / draining state                                                             |
| `src/ops/shutdown.ts`                | Graceful shutdown with a grace period                                              |
| `src/gateway/server.ts`              | Upgrade admission (draining, Origin, capacity) and connection wiring               |
| `src/gateway/connection.ts`          | One connection's lifecycle and frame pipeline                                      |
| `src/gateway/handshake.ts`           | `hello` → `welcome` (pure)                                                         |
| `src/gateway/request-policy.ts`      | The refusal code for each non-hello request                                        |
| `src/gateway/rate-limit.ts`          | Token bucket on a monotonic clock                                                  |
| `src/gateway/connection-registry.ts` | Live connections; total and per-address bounds                                     |
| `src/gateway/origin-policy.ts`       | Exact-match Origin allow-list                                                      |
| `src/gateway/close-codes.ts`         | WebSocket close codes used                                                         |
| `src/gateway/socket.ts`              | The typed subset of a `ws` socket the gateway uses (`ws` has no type declarations) |
| `src/fairness.ts`                    | P8-3c: the only bridge to the shared fairness library `../src/fairness/index.ts`   |
| `src/fairness/`                      | P8-3c: node:crypto adapter, chain vault, chain store, records, audit (§12)         |
| `test/`                              | Unit, real-socket integration, hostile-input, lifecycle and boundary tests         |
| `test/fairness/`                     | P8-3c: build equivalence, adapter, store, vault, failure, secret-handling tests    |
| `engine/entry.ts`                    | P8-4-0: entry of the engine bundle; since P8-4a it re-exports the runner only      |
| `engine/round-runner.ts`             | P8-4a: the sealed round runner inside the bundle (§14)                             |
| `engine/tsconfig.json`               | P8-4-0: type-checks the entry under the root (frontend) configuration              |
| `scripts/build-engine.mjs`           | P8-4-0: rolldown build of `dist/engine/engine.cjs`, fail-closed checks (§13)       |
| `test/engine/`                       | P8-4-0: bundle contents, compiled run time, one fairness instance, replay pins     |
| `src/round/`                         | P8-4a: loader, RoundScript, canonical encoding, offline environment (§14)          |
| `test/round/`                        | P8-4a: RoundScript rules, compiled pipeline, loader refusals, faults, secrecy      |

## 3. Commands (npm, inside `server/`)

```sh
npm ci                # clean install from package-lock.json
npm run typecheck     # tsc -p tsconfig.json (sources, tests, Vitest config), then engine/tsconfig.json
npm test              # vitest run (server tests only)
npm run build         # clean, tsc -p tsconfig.build.json → dist/, then the engine bundle (§13)
npm start             # node dist/server/src/main.js
npm run dev           # tsx watch src/main.ts
```

The root `package.json`, lockfiles, Vite, Vitest and TypeScript configurations are untouched; the root test suite and build ignore this folder.

## 4. Configuration (environment variables)

| Variable                              | Default                              | Range / rule                                                                    |
| ------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------- |
| `AQUADIVE_SERVER_HOST`                | `127.0.0.1`                          | IP literal or `localhost`; **loopback only** unless the next variable is `true` |
| `AQUADIVE_SERVER_ALLOW_NON_LOOPBACK`  | `false`                              | `true` / `false`                                                                |
| `AQUADIVE_SERVER_PORT`                | `8790`                               | 0 – 65535 (0 = ephemeral)                                                       |
| `AQUADIVE_LOG_LEVEL`                  | `info`                               | `fatal` `error` `warn` `info` `debug` `trace` `silent`                          |
| `AQUADIVE_WS_ALLOWED_ORIGINS`         | _(empty: no browser origin allowed)_ | comma-separated canonical `http(s)://host[:port]` origins, exact match          |
| `AQUADIVE_WS_MAX_CONNECTIONS`         | `1000`                               | 1 – 100000                                                                      |
| `AQUADIVE_WS_MAX_CONNECTIONS_PER_IP`  | `32`                                 | 1 – 100000, ≤ the total                                                         |
| `AQUADIVE_WS_HELLO_TIMEOUT_MS`        | `5000`                               | 50 – 60000                                                                      |
| `AQUADIVE_WS_MESSAGE_RATE_PER_SECOND` | `30`                                 | 1 – 1000                                                                        |
| `AQUADIVE_WS_MESSAGE_BURST`           | `60`                                 | 1 – 10000, ≥ the rate                                                           |
| `AQUADIVE_WS_HEARTBEAT_INTERVAL_MS`   | `10000`                              | 50 – 300000                                                                     |
| `AQUADIVE_SHUTDOWN_GRACE_MS`          | `10000`                              | 0 – 120000                                                                      |
| `AQUADIVE_IDENTITY_ENABLED`           | `false`                              | `true` / `false`; P8-8 guest identity, local development only (§25)             |
| `AQUADIVE_IDENTITY_DATABASE_URL`      | _(unset; required when enabled)_     | loopback `postgres://` URL, login `aquadive_identity` only (§31); a secret      |

Integers must be canonical (`8790`, not `08790` or `8790.0`). An unknown `AQUADIVE_*` variable is an error. Invalid configuration exits with code 1 and one JSON line on stderr that names each variable and the kind of problem, **never the value**. The announced tick rate is fixed at 60 Hz (the engine's rate), not configurable.

Example (local development against a Vite dev server on port 5173):

```sh
AQUADIVE_WS_ALLOWED_ORIGINS=http://localhost:5173 npm run dev
```

## 5. HTTP

| Route               | Answer                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `GET /health/live`  | `200 {"status":"live"}`                                                                   |
| `GET /health/ready` | `200 {"status":"ready"}`; `503 {"status":"draining"}` once shutdown began                 |
| anything else       | `404 {"error":"not-found"}`; other failures `{"error":"<kind>"}` with no message or stack |

Every response has `cache-control: no-store` and `x-content-type-options: nosniff`. Request bodies are limited to 1 KiB (no route takes one), requests time out after 10 s, keep-alive after 5 s. "Ready" means only "accepts new WebSocket connections": there is no database or round to be ready for yet.

## 6. WebSocket `/ws`

### 6.1 Upgrade admission (HTTP, before any WebSocket exists)

| Condition                                                                   | Answer |
| --------------------------------------------------------------------------- | ------ |
| Draining                                                                    | `503`  |
| `Origin` header missing, repeated, `null`, or not exactly an allowed origin | `403`  |
| Total or per-address connection limit reached                               | `503`  |

The Origin check stops cross-site use of the socket from browsers. Any non-browser client can send any Origin, so it is **not authentication**.

### 6.2 Frame pipeline

Socket options: `maxPayload` = 4 KiB (the protocol's client frame limit), permessage-deflate off. Then, for every inbound frame (`src/gateway/connection.ts`):

| Step                                                                                                                                                         | Failure → answer, close code                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Size (by `ws`, from the frame header, before the body is buffered)                                                                                           | close `1009`                                                                                                      |
| Valid UTF-8 text, correctly masked frames (by `ws`)                                                                                                          | close `1007` / `1002`                                                                                             |
| Rate: token bucket, 30 / s, burst 60, **before decoding**                                                                                                    | `error rate-limited`, close `4008`                                                                                |
| Text frames only                                                                                                                                             | `error malformed`, close `1003`                                                                                   |
| `decodeClientFrame` (protocol library): size, UTF-8, nesting ≤ 6, JSON, `__proto__` / `constructor` / `prototype` keys, version, strict envelope and payload | `error <code>`: `protocol-unsupported` → `4001`; `frame-too-large` → `1009`; `malformed`, `unknown-type` → `1008` |
| Before the handshake, anything but `hello`                                                                                                                   | close `1008` ("hello required"), no frame                                                                         |
| `hello` with no common protocol major (`negotiateProtocol`)                                                                                                  | `error protocol-unsupported` (`re` = hello id), close `4001`                                                      |
| No `hello` within 5 s                                                                                                                                        | close `1008` ("hello timeout")                                                                                    |
| A second `hello`                                                                                                                                             | `error malformed`, close `1008`                                                                                   |
| Any other valid request after the handshake                                                                                                                  | refused, see 6.4; **the connection stays open**                                                                   |

A peer that does not answer a WebSocket ping within one heartbeat interval is disconnected. A closing socket that does not finish the close handshake within 2 s is destroyed. On shutdown every connection is closed with `1001`, and shutdown waits for them (bounded by the grace period).

### 6.3 The welcome

```jsonc
{
  "v": 1,
  "t": "welcome",
  "seq": 1,
  "ts": "<send time ms>",
  "re": "<hello id>",
  "p": {
    "protocol": 1,
    "sessionId": "<fresh UUID v4>",
    "serverTimeMs": "<build time ms>",
    "tickHz": 60,
  },
}
```

- `sessionId` identifies **this connection** only. No player, account or authenticated session exists.
- **No `snapshot`:** the server has no authoritative round to report (protocol amendment, `src/protocol/README.md` §20). Nothing is invented: no round id, number, commitment, phase or game state.
- **No `player`:** private state is never sent to an unauthenticated connection.
- A welcome without a snapshot authorizes no `bet.place`, `bet.cashout` or `bonus.pick`.

### 6.4 Refused requests

| Request                                  | Answer (`error`, `re` = the request id)                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------ |
| `bet.place`, `bet.cashout`, `bonus.pick` | `auth-required` (money commands need an authenticated session; none can exist) |
| `auth.resume`, `sync.request`, `ping`    | `server-busy` (not available on this server yet; `sync.request`: see §48)      |

Both codes are registered as **transient**: refused before processing, not stored, the same id may be resent. Nothing is looked up, stored or forwarded. The protocol registry has no dedicated "not available" code; adding one would be a further protocol change (an owner decision, see §10).

**These are temporary P8-2 skeleton responses, not permanent contract behavior.** They describe this skeleton only. Each request type gets its real behavior in its own milestone (identity P8-8, resync P8-5 / P8-6, `ping` / `pong` with the client network mode). A client must not treat `server-busy` here as real load, or `auth-required` as the server's lasting answer to a money command. No network client may be built against this skeleton (§11.3).

## 7. Logging

Fastify's built-in pino logger (no separate dependency), JSON lines to stdout. Redacted: `authorization`, `cookie`, `sec-websocket-protocol` headers, and `ticket`, `token`, `password` fields at the top level or one level down. Request URLs are logged as the path only (no query string). The gateway never logs frame contents; it logs connection ids, close codes and decode failure codes with their safe `detail` (a schema path and issue kind, never input values). The logs include pino's default `pid` and `hostname`.

## 8. Dependency resolution (owner condition, Decision B)

The server consumes the original `../src/protocol` source; nothing is copied. Its bare `zod` import must resolve to **this package's** `zod` 3.25.76, never to the root's `node_modules`, and only one `zod` instance may load:

| Stage                      | How `zod` imported by `../src/protocol/*.ts` resolves                                                                                                                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Type-check (`tsc`)         | `tsconfig.json` `paths.zod` → `./node_modules/zod` for every file                                                                                                                                                                                               |
| Build                      | `tsc -p tsconfig.build.json` emits CommonJS for the server **and** the protocol into `dist/` (`dist/server/src/**`, `dist/src/protocol/**`). Node's lookup from `dist/src/protocol/` walks up to `server/node_modules` before any directory outside the package |
| Run (`npm start`)          | as built: every bare import resolves inside `server/`                                                                                                                                                                                                           |
| Dev (`npm run dev`, `tsx`) | `tsx` applies `tsconfig.json` `paths`, so the protocol source gets `server/node_modules/zod`                                                                                                                                                                    |
| Tests (Vitest)             | `vitest.config.ts` `resolve.alias` pins `zod` to `server/node_modules/zod`                                                                                                                                                                                      |

CommonJS output keeps the protocol's extensionless relative imports valid at run time without touching the shared source. Verified in a clean temporary copy holding only the root `package.json`, `src/protocol/` and `server/` with no `node_modules` anywhere (P8-2 report: `npm ci`, type-check, build, 135 tests, a runtime probe listing one `zod` package root inside `server/node_modules`, and the built entrypoint serving health and a handshake). `test/boundaries.test.ts` re-checks the single instance on every run.

`dist/` is Git-ignored (the root `.gitignore` `dist` rule). The root ESLint configuration lints `server/` unchanged; its root-level `dist` ignore does not cover `server/dist/`, whose built files are linted with no finding.

## 9. Dependencies (owner Decision D; exact versions, `package-lock.json`)

| Package              | Version | Kind                                                                                                          |
| -------------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| `fastify`            | 5.12.8  | runtime (brings pino 10.4.0 as its logger)                                                                    |
| `@fastify/websocket` | 11.3.7  | runtime (brings `ws` 8.23.0)                                                                                  |
| `zod`                | 3.25.76 | runtime (the protocol's validator)                                                                            |
| `typescript`         | 5.8.3   | dev                                                                                                           |
| `tsx`                | 4.23.15 | dev (brings esbuild 0.28.2)                                                                                   |
| `vitest`             | 4.1.12  | dev (brings vite 8.3.8)                                                                                       |
| `rolldown`           | 1.2.19  | dev, build only (P8-4-0 engine bundle, §13); already installed through vite, now declared explicitly          |
| `@types/node`        | 22.20.1 | dev, type declarations only (needed for Node and Fastify types; not in the owner's list, see the P8-2 report) |

npm 11 reports that esbuild's `postinstall` script is not covered by `allowScripts` and skips it; `tsx` works without it (esbuild's platform binary comes from its optional dependency). No database, Redis, JWT, ORM, Docker, payment or wallet. The engine bundle (§13) is built but nothing in the running server loads it.

Vitest is 4.1.12 rather than the root's 4.1.10: 4.1.12 fixes two `@vitest/mocker` advisories (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8) and stays within the approved 4.1.x. `npm audit` (2026-11-18) still reports:

- **`zod` 3.25.76 (production), GHSA-mrhx-c7xc-m3w5, high:** memory exhaustion while validating oversized collections; fixed only in zod ≥ 4.6.6, a breaking major the owner has not approved. Review: §11.1.
- **`picomatch` (dev only, via Vitest / Vite), high, ReDoS:** no patched release exists. Review: §11.2.

## 10. Limitations and open items

- Not production-ready: no TLS, no authentication, no metrics endpoint, no per-address connection-rate limit (docs/09 §9.5 "20 / min", only concurrent bounds here), no slow-consumer back-pressure, no load test (docs/09 §29's 5,000-connection target is not measured).
- Windows: `SIGTERM` cannot be delivered to a Node process, so graceful shutdown is tested in process (`createShutdown`); the `SIGINT` / `SIGTERM` handlers in `main.ts` are not exercised by the tests.
- Owner decisions: a dedicated "not available" error code instead of `server-busy` for `auth.resume` / `sync.request` / `ping`; the import rules of docs/09 §6.3 are enforced by a test, not a lint rule (the root ESLint configuration stays unchanged).
- Not done: physical-device testing, production load testing, any deployment.

## 11. Security review (P8-2 final acceptance, 2026-11-18)

Scope: the server as committed, for **local development only**. This review does **not** claim zero vulnerabilities or production security readiness. `npm audit` (2026-11-18): 6 high findings, of which **1 in production dependencies** (zod) and 5 dev-only packages that all trace back to one picomatch advisory.

### 11.1 zod 3.25.76: GHSA-mrhx-c7xc-m3w5 (high, CVSS 4.0 8.2, availability only)

| Item                       | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Advisory                   | zod array parsing records a validation issue for **every failing element**, with no cap or early stop. Memory and time grow with the number of failing elements; a large enough array can exhaust memory. Advisory range `< 4.6.6`; patched in 4.6.6 (zod 4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Affected dependency        | `zod` 3.25.76, a direct production dependency (the protocol's validator). The root application installs the same version; it does not use the protocol                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Confirmed in 3.25.76       | Yes. Measured: `z.array(z.string())` on 2,047 failing elements → 2,047 issues; `.max(32)` does **not** stop it (2,048 issues). A `.max()` bound on an array is therefore no mitigation by itself                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Exploit preconditions here | An unauthenticated client would need a client→server schema that contains an array, and a frame large enough to hold many elements                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Existing mitigations       | (1) The client frame is capped at **4 KiB** before `JSON.parse` and validation (`ws` maxPayload, then the codec), so at most about 2,047 elements fit. (2) **No client→server schema contains an array, set, record or tuple**; arrays exist only in server→client schemas, which this server encodes from its own data. Measured: every hostile 4 KiB array frame (array as payload, as an unknown key, in a known field, as the envelope `t`, top-level, arrays of objects) is refused `malformed` after a **single** type issue, at about 90–370 µs per decode on this laptop (battery). (3) Strict schemas, nesting ≤ 6, prototype-key scan. (4) A token bucket per connection (30 / s, burst 60) applied before decoding, plus total and per-address connection bounds |
| Remaining risk             | Not zero. (a) A future client→server schema that adds an array becomes exposed up to the frame cap; the cap, not `.max()`, is the real bound. (b) The decode cost of hostile maximum-size frames (≈ 0.1–0.4 ms) times the allowed rate and connection count is CPU load that has not been load-tested. (c) A future network client using zod 3 to decode server frames with arrays (snapshots, feeds) is exposed to a hostile or impersonated server up to the server-frame cap                                                                                                                                                                                                                                                                                             |
| Future remediation options | (1) Upgrade to zod ≥ 4.6.6 (breaking; schema and codec review; a protocol-validation architecture decision). (2) Use the `zod/v4` engine shipped inside 3.x only if a release with the fix exists (to be verified). (3) Pre-validate array lengths before zod (structural scan in the codec). (4) Lower the frame cap for message types that need less. None is applied in P8-2 by owner direction                                                                                                                                                                                                                                                                                                                                                                          |
| Mandatory next review gate | **Before any client→server schema gains an array or collection field, before the frame cap is raised, and in any case before P8-3 or any later milestone starts.** Production exposure also needs a load test at the docs/09 §29 target                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Probe: `qa/p8-2-server/final-2026-11-18/zod-advisory-probe.ts` (local QA evidence, Git-ignored).

### 11.2 picomatch 4.0.7: GHSA-fc5q-39xc-vjpf (high, ReDoS, dev only)

ReDoS through repeated single-branch extglobs, range `<= 4.0.7`; 4.0.7 is the latest release, so no patched version exists. It is installed only through dev tooling (Vitest 4.1.12, Vite 8.3.8, tinyglobby, fdir), never in the built server or its runtime dependencies (`npm audit --omit=dev` reports only zod). It evaluates only glob patterns from this package's own configuration, never network input. npm's suggested "fix" (Vitest 3.1.4) is a downgrade outside the approved 4.1.x and is not applied. Remaining risk: a hostile glob in project configuration, which is equivalent to code access. Review again when picomatch publishes a fix or when Vitest changes.

### 11.3 Refusal semantics (§6.4)

Verified on the built server against the protocol's own client decoder and `classifyRequestResponse`: each of the six refused request types returns exactly one `error` frame, with `re` = the request id, the next `seq`, payload `{ code, retryable: true }` only, and outcome **transient**. The connection stays open. Only `welcome` and `error` frames are ever sent. The refusal path is a static table lookup: no lookup, storage, forwarding, round, wallet, ledger or identity logic runs. The registry contract (`src/protocol/README.md` §9.1) makes these answers conservative: "this delivery was refused before processing; keep the request unsettled; resend only the same id". A client therefore never treats a refused bet as accepted or as finally rejected.

Limitations: `server-busy` is semantically imprecise (nothing is busy; the service does not exist yet). A well-behaved client following the contract will back off and retry indefinitely. This is harmless to the server (rate limit, connection bounds), but it is why **no network client may be built against this skeleton**. Before P8-6 each request type needs its real behavior, or the owner authorizes a dedicated code.

## 12. Fairness infrastructure (P8-3c, local development only)

**Status: delivered 2026-11-19; accepted for local development on 2026-11-23 (not production fairness certification); committed locally, not pushed. Not connected to the running server, the gateway or the game. Not production fairness. fv = 1 internal and experimental.** **P8-3c-3 security patch (indeterminate reveal ordering, compromised-chain cache invalidation): delivered and accepted for local development on 2026-11-23 (not production security certification); committed locally, not pushed.** Owner decisions: `docs/09_BACKEND_ARCHITECTURE.md` §40. Local evidence: `qa/p8-3c-server-fairness/` (Git-ignored). Measurements: docs/15.

### 12.1 Build integration (P8-3c-0)

`tsconfig.json` adds `allowImportingTsExtensions` and `rewriteRelativeImportExtensions` (owner-approved), so `tsc` compiles the shared fairness source unchanged: its explicit relative `.ts` imports are emitted as `./x.js` into `dist/src/fairness/`. `src/fairness.ts` is the only bridge: it re-exports a named list from `../../src/fairness/index.ts` (the public barrel), never a private module, never through `@/`. Neither option changes the output of extensionless imports: the 31 P8-2 output files are byte-identical; 20 files are added. `test/fairness/build.test.ts` builds the server into a temporary directory and checks the emitted specifiers, the single compiled copy, the unchanged `main.ts` closure, and that the compiled code loads no `.ts` file and reproduces the full development dump. `npm start` is unchanged and loads no fairness module.

### 12.2 node:crypto adapter (P8-3c-1)

`src/fairness/crypto-node.ts` implements the library's injected `FairnessHashProvider` (SHA-256; HMAC-SHA256 with the key prepared once per round as a `KeyObject`) and `SecureRandomSource` (`randomBytes`). `createNodeFairnessCrypto()` returns it only after `assertFairnessCryptoReady`: the published SHA-256 / HMAC-SHA256 known answers, the fv = 1 development vectors end to end (chain link, round seed, three derived blocks), the HMAC key-copy contract (the provider must not keep the caller's key buffer) and random-source sanity (type, length, not all zero, two draws differ). Failures throw `crypto-provider-failed` or `secure-random-failed`; there is no fallback and no `Math.random`. Every Node `Buffer` is copied into a plain `Uint8Array` and zeroed; the `KeyObject` exists only in the prepared closure.

### 12.3 Chain vault and development store (P8-3c-2)

| Module                  | Responsibility                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `errors.ts`             | `ChainError` with a closed code set; messages carry no secret                                                             |
| `checkpoints.ts`        | Checkpoint geometry: x_N and every multiple of the interval (default 1,024, provisional)                                  |
| `chain-store.ts`        | The `ChainStore` interface, chain states and transitions, dispositions, stated guarantees                                 |
| `memory-chain-store.ts` | **Development-only** in-memory store: refuses production; volatile, single-process, not transactional                     |
| `chain-vault.ts`        | The only owner of chain secrets: new-chain workflow, reservation, round keys, classification, verified reveal, precompute |
| `round-keys.ts`         | `RoundKeys`: the one `RoundDerivation` of a reserved index; disposal; public-only serialization                           |
| `reveal.ts`             | Verification of a revealed seed against the revealed chain, in yielding slices                                            |
| `records.ts`            | Allow-listed public records (commitment, status, reservation, disposition, reveal)                                        |
| `audit.ts`              | Allow-listed audit events; `MemoryAuditSink` (neither durable nor tamper-evident)                                         |

**Round lifecycle.** `createChain({ length })` draws a fresh secure seed and stores the checkpoints → `reserveRound(chainId, requestId)` → `prepareRound(chainId, index, salt)` returns `RoundKeys` (the caller disposes them) → `classifyRound(chainId, index, disposition, reasonCode)` → `revealRound(chainId, index)`. `precompute(chainId, from, count)` caches upcoming seeds ahead of time.

**Rules.**

- Reservation is monotonic and keyed by a request id: a retry returns the same index; an index is never released or reused.
- The public salt is bound to the index before derivation and never changes (`salt-conflict`): a failed preparation cannot be retried with another salt.
- A derivation is issued once per index (`derivation-already-issued`).
- Dispositions `completed` (needs an issued derivation), `aborted`, `voided` and `indeterminate` are evidence only, with reason codes and history; `indeterminate` may be resolved once, by an explicit final classification; final values never change. No settlement or payout rule exists here, and nothing resolves an indeterminate round automatically.
- A reveal needs the round finally classified (`completed`, `aborted` or `voided`) and every earlier reserved index finally classified or revealed, because revealing x_j discloses all earlier seeds (`reveal-order-violation`). **`indeterminate` is not a conclusion (P8-3c-3):** an indeterminate round cannot be revealed (`round-not-concluded`) and blocks every later reveal exactly like an unclassified one until it is resolved. Unreserved (future) indices cannot be revealed. A repeated reveal returns the same record; a reveal that fails verification or contradicts recorded data moves the chain to `compromised`.
- The store compares and records but never hashes; the vault verifies every link before it records a reveal.

**Chain states.**

| State                                            | Reserve | Derive | Reveal / read secrets | Explicit transitions to               |
| ------------------------------------------------ | ------- | ------ | --------------------- | ------------------------------------- |
| `active`                                         | yes     | yes    | yes                   | `suspended`, `retired`, `compromised` |
| `suspended`                                      | no      | no     | yes                   | `active`, `retired`, `compromised`    |
| `exhausted` (automatic, at the last reservation) | no      | yes    | yes                   | `retired`, `compromised`              |
| `retired`                                        | no      | no     | yes                   | `compromised`                         |
| `compromised`                                    | no      | no     | no                    | none                                  |

Classification is recorded in every state.

**Failures and restart.** Nothing is rolled back into a reusable state. A failure before a reservation reserves nothing. A failure after it (an ambiguous result) is retried with the same request id and receives the same index. A failure while preparing round secrets returns no keys; the salt stays bound and a same-salt retry succeeds. If an issued derivation cannot be delivered, its keys are disposed and the index must be classified. A failure during a reveal records nothing; the retry succeeds or replays. **After a process restart every earlier chain is `unknown-chain`**: the in-memory store cannot recover, does not pretend to, and a new chain needs the explicit `createChain` workflow. Durable recovery, cross-process uniqueness and encrypted checkpoints are P8-7 (recorded as `it.todo` contract requirements in `test/fairness/memory-chain-store.test.ts`).

**Production refusal.** `new MemoryChainStore({ mode })` requires `mode` `development` or `test` and refuses unless `NODE_ENV` is unset, `development` or `test`. Its `guarantees` state `durable`, `crossProcessIndexUniqueness`, `multiStepTransactions` and `productionUse` as `false`.

### 12.4 Secret handling (defense in depth)

**Cached seeds (P8-3c-3).** The precompute cache is an optimization, never an authority. The vault disposes a chain's cached seeds as soon as it observes that the chain may no longer derive: on its own transitions, on every chain snapshot it reads, and on every store refusal or integrity error for that chain (`invalid-chain-state`, `reveal-conflict`, `reveal-verification-failed`, `unknown-chain`, `store-closed`), synchronously, before it audits or yields. A store-detected `reveal-conflict` is additionally audited as a `compromised` transition. `precompute` stages seeds privately and installs them only if, after its last yield, the vault is not disposed, the chain may still derive and the chain's cache epoch (advanced by every drop) has not moved; otherwise it disposes them and fails closed. `prepareRound` likewise refuses (`invalid-chain-state`, same-salt retry allowed) if the cache was dropped while it reconstructed a seed. **Limitation:** a vault learns of an out-of-band compromise (another vault, an operator) only on its next interaction with that chain; until then its cached seeds stay in memory.

Chain seeds, checkpoints and unrevealed round seeds exist only as `SecretBytes` or short-lived buffers that are zeroed after use. The vault, the store and `RoundKeys` serialize and inspect as redacted markers; records and audit events have fixed allow-listed fields with no free text; errors carry codes and public indices only. Tests render every object the vault produces (JSON, `String`, template literals, `util.inspect` with hidden fields, keys, error messages and stacks) and find no chain link before its reveal, and only the revealed links after it. Disposed secrets, disposed round keys, a disposed vault and a closed store refuse every later use. **Not protected:** memory inspection, heap snapshots, debuggers, the OpenSSL key behind a `KeyObject` (released by the garbage collector), engine-internal copies and deliberate extraction. Erasure is best effort.

### 12.5 Event loop and performance

Every hash walk (chain creation, precompute, seed reconstruction from a checkpoint, long reveal verification) runs in slices of at most 256 links and yields between slices. With precomputed seeds, preparing and revealing a round needs no hashing beyond the reveal's one-link check (p99 ≈ 0.2 – 0.3 ms measured). Measurements on battery with other load are **informational only; D7 stays NOT VERIFIED** (docs/15). The slice size (measured p99 ≈ 2.04 – 2.10 ms against the provisional 2 ms target) and the checkpoint interval are open tuning decisions. No scheduler, worker pool or background job exists.

### 12.6 Zod S-1: limited gate exception (owner, 2026-11-19)

§11.1 made the zod review a mandatory gate "before P8-3 or any later milestone starts". The owner granted a **narrow exception for this offline, development-only fairness infrastructure only**, conditional on: no new WebSocket handler, no new HTTP endpoint, no frontend network client, no untrusted protocol message decoding, no zod schema change, no expansion of production network exposure, and no connection to the live server lifecycle. P8-3c meets every condition: the fairness modules import neither zod nor the protocol (a source-rule test), the startup / HTTP / gateway import closure never reaches them (a boundary test), and the built entrypoint loads no fairness module (a run-time probe). No dependency changed. **S-1 is not resolved.** It remains mandatory before a new browser network client, before expanding the affected untrusted decoding paths, and before production readiness.

### 12.7 Limitations and open items

- Development only: no durable store, no encryption at rest, no KMS, no PostgreSQL or Redis, no tamper-evident audit, no cross-process index uniqueness (P8-7).
- No round orchestration, no `SeededRoundAuthority` binding, no `GameEngine` on the server, no endpoint, message handler, public commitment or verifier (P8-4 and later).
- Open: public salt source, fv = 1 freeze, Node 22 verification, controlled performance validation (D7), slice size and checkpoint interval, selective-voiding operations, Zod S-1.
- P8-3c-3: an indeterminate round that is never resolved blocks every later reveal of its chain indefinitely (fail closed by design). Who may resolve it, when, and on what evidence is an owner / operations decision (selective voiding, D10), not encoded here. A vault does not learn of an out-of-band compromise before its next interaction with that chain.

## 13. Engine build integration (P8-4-0, local development only)

**Status: delivered 2026-11-23; hardened under owner decisions D-1 (export surface) and D-2 (bundle validation) on 2026-11-23 (docs/09 §41); acceptance gates passed 2026-11-23 under the owner's authorization; committed locally, not pushed. LOCAL DEVELOPMENT ONLY — NOT PRODUCTION ACTIVATION. The bundle EXISTS (`npm run build` writes `dist/engine/engine.cjs`) but the running Fastify server does NOT LOAD it: nothing in the startup, the HTTP routes or the WebSocket gateway requires it. PLAY MONEY ONLY. Zod S-1, E-RISK-1, D7, durable secret persistence and the payout policy stay open. P8-4a is not authorized.**

> **Superseded in part by P8-4a (§14):** the export surface listed below is P8-4-0's. Since P8-4a the bundle exports only the sealed round runner (`ROUND_RUNNER_PROFILE`, `RoundRunnerError`, `runSeededRound`; 21 modules including `engine/round-runner.ts`, without `src/engine/commands.ts`), and the seeded-round exception of the boundary tests belongs to `engine/round-runner.ts`. The rest of this section is unchanged.

The existing engine (`src/engine`) and seeded-round binding (`src/seeded-round`) are reused unchanged. `npm run build` runs `scripts/build-engine.mjs` after `tsc`; it bundles `engine/entry.ts` with rolldown into **`dist/engine/engine.cjs`** (CommonJS, 21 source modules: `src/engine`, `src/shared`, `src/seeded-round`, the entry).

- **`@/` aliases** are resolved at build time; none survives in the output. **Type-only imports** of the rendering layer are erased by the transform, so no rendering, UI, audio or browser module is bundled.
- **One fairness instance.** `@/fairness` is kept external and emitted as `require("../src/fairness/index.js")`: the module `tsc` compiles into `dist/src/fairness/` and that `src/fairness.ts` (the server's bridge) loads. The bundle contains no fairness code, so `SeededRound.bind` (an `instanceof RoundDerivation` check) accepts the server's derivations; a derivation from a second copy is refused.
- **Export surface (D-1):** `GameEngine`, `SNAPSHOT_SCHEMA_VERSION`, `BET_SLOTS`, `ENGINE_STATE_TO_PHASE`, `SeededRound`, `SeededRoundError`, `OUTCOME_DECISIONS`. Not exported: `EngineDriver` (requestAnimationFrame), `createMathRandomRng` (unseeded Math.random), `LocalRoundAuthority` (draws outcomes from any stream it is given) and `SeededRoundAuthority` (built only by `SeededRound`). A server round obtains its authority and world stream only from `SeededRound.create` / `SeededRound.bind` (`round.deps`). Both authority classes are still bundled, unchanged, as `SeededRound`'s internals.
- **Syntax-aware validation (D-2).** `validateEngineCode` parses the emitted executable code with `rolldown/parseAst` (the oxc parser shipped with the declared rolldown dependency; no new package) and checks the syntax tree, so neither a comment nor a string literal can hide code or fake a match (the earlier comment-stripping text scan was blinded by a `"/*"` string literal). Refused:
  - unseeded randomness: `Math.random`, `crypto`, `.getRandomValues`, `.randomUUID`;
  - clocks: `Date`, `performance`, `Intl`, `.now`, locale formatting;
  - process and module-system access: `process`, `Buffer`, `module`, `__dirname`, `__filename`, and any `require` other than a literal call to an allowed specifier (the fairness module; in multi-entry TEST-ONLY builds, that build's own chunks);
  - `eval`, `Function`, `.constructor`, `.__proto__`;
  - timers and asynchronous scheduling: `setTimeout` and its relatives, `queueMicrotask`, `Promise`, async functions, `await`, `for await`, workers, channels, `Atomics`, `WeakRef`, `FinalizationRegistry`;
  - the global object (`globalThis`, `global`, `window`, `self`, …), browser APIs and network APIs;
  - `with`, `import()`, `import.meta`, `new.target`, `@/` and `.ts` specifiers, and code that does not parse.

  `Math` may be read only by a named, non-forbidden property, and `console` only as `console.error` (the EventBus listener firewall). A forbidden name is refused wherever it appears as an identifier (reference, binding or shadowing), and a forbidden property name also as a literal computed key (`x["constructor"]`).

- **Fail closed:** the build refuses (an `Error` whose `problems` lists every reason) if a bundled module is outside the allow-list, if the validation finds anything, or on any rolldown warning. A bundle already at the target is removed before the build starts; the new one is written to a temporary file, renamed into place and re-read. A failed build therefore leaves no bundle, neither a partial nor a stale one. The CLI prints the reasons on stderr and exits 1; `npm run build` (`clean && tsc && build-engine`) starts from an empty `dist/` and stops at the first failing step.
- **Types:** the bundle has no declaration file. `engine/tsconfig.json` type-checks the entry under the root configuration (the engine's type closure reaches the rendering layer, which needs the DOM library); `server/tsconfig.json` does not include it. A typed server-side facade is a P8-4a decision.

`test/engine/engine-bundle.test.ts` builds the server exactly as `npm run build` does into a temporary directory and, in a fresh Node process with Math.random and every browser global poisoned, checks: the module list, the single `require`, the export surface, that seeded authority is reachable only through `SeededRound`, the single fairness instance, all 16 replay pins (A1 – A8, B1 – B8) through `SeededRound.create`, through the server's `RoundDerivation` and through the vault (`reserveRound` → `prepareRound` → `RoundKeys.derivation` → `SeededRound.bind`), agreement with the independent outcome vectors, redaction of a live compiled round, the EventBus's real stderr output for throwing listeners (below), and a deterministic round of the production `GameEngine` over `LocalRoundAuthority` from a TEST-ONLY bundle of its unchanged source module `src/engine/round-authority.ts`. It also tests every validation rule with accepted and refused fixtures, the build-level refusals with their exact reasons (a private fairness module, Math.random, the requestAnimationFrame driver, a Node built-in by either specifier, a resolvable and an unresolvable package, a dynamic import, a string that opens a comment, a clock read) together with the removal of a stale bundle, and the CLI's exit status. The replay runner, pins and vectors are the original `src/seeded-round/test/` files, bundled for the test only (never shipped) on top of the production bundle.

**EventBus and secrets.** The engine's `EventBus` reports a throwing listener with `console.error("[engine] event listener failed:", eventName, error)` (pre-existing engine behavior, unchanged). The test makes every listener of every event throw an error that carries the live seeded round, its authority, world stream, deps and the server's derivation (one listener throws the round itself), runs a bound round to its end and captures what the real `console.error` writes to stderr. Every call holds exactly the prefix, the event name and the value thrown; the round objects render sealed; no seed bytes, record digest, draw count or (before its reveal) outcome appear. No disclosure was found, so the engine is unchanged.

Boundary tests: `test/boundaries.test.ts` (entry imports only the two barrels; the build script only Node built-ins, `rolldown` and `rolldown/parseAst`; nothing in `src/` imports or loads either). `src/seeded-round/security.test.ts` and `src/fairness/security.test.ts` now also scan `engine/` and `scripts/`; the only new exception is `engine/entry.ts` → `@/seeded-round`.

Limitations and residual risks:

- **Reflection.** D-1 removes the authority constructors from the export surface; it is not a hard capability boundary. `SeededRoundAuthority` stays reachable from a live round (`Object.getPrototypeOf(round.authority).constructor`), and `GameEngine` accepts any object with the `RoundAuthority` methods. Closing either needs a change to the unchanged engine or seeded-round source, which is not authorized; P8-4a orchestration must build every `GameEngine` from a `SeededRound`'s `deps`, and its review should check that.
- **Static validation.** A computed property access whose key is not a literal (`o[k]`) cannot be resolved statically. Such a read of Math.random or a browser global is caught only at run time, by the test probe's poisoning; a clock or timer read that way is not caught. The rules apply to the engine bundle, not to the server's own code.
- **Listener errors.** The content of a listener's own error message is that listener's responsibility: a P8-4a server listener must not throw, or must be wrapped.
- No RoundScript, orchestration, scheduling, betting or network integration (P8-4a and later, not authorized).

## 14. Offline RoundScript precomputation (P8-4a, offline development only)

**Status: delivered 2026-11-23 under owner decisions K1 – K12 (docs/09 §42); acceptance corrections M-1, M-2, M-2b, L-1, L-2 and the M-3 documentation applied 2026-11-23; ACCEPTED FOR LOCAL DEVELOPMENT ONLY (2026-11-23) and committed locally, not pushed. The A1 / B1 digest candidates are not independently owner-approved. Build-integrity verification of the engine bundle (M-3) is an OPEN, MANDATORY security gate before any live round scheduler. OFFLINE DEVELOPMENT AND TESTING ONLY — NOT PRODUCTION ACTIVATION. Nothing in the startup, the HTTP routes, the WebSocket gateway, cashout processing or any live loop reaches `src/round/`; no route, protocol message or broadcast carries a RoundScript. PLAY MONEY ONLY. D7, D10 / OD-11, OD-5, OD-9, Zod S-1 and E-RISK-1 stay open.**

Pipeline (one round):

```text
OfflineRoundEnvironment.prepareScript(chainId, requestId, salt)
  → ChainVault.reserveRound → ChainVault.prepareRound → RoundKeys
  → EngineRuntime.run(keys.derivation)          sealed runner inside dist/engine/engine.cjs:
       SeededRound.bind → new GameEngine(round.deps) → advance(1/60) per tick
       → stop at the first entry into crashed / bonus → plain frozen data; round disposed
  → validateRunnerOutput → buildRoundScript (canonical bytes, internal digest)
  → classify completed / offline-script-built → audit script-built → RoundScript
```

| File                          | Responsibility                                                                                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine/round-runner.ts`      | The sealed runner (bundled): `runSeededRound`, `RoundRunnerError`, `ROUND_RUNNER_PROFILE` — the bundle's whole export surface (K2)                   |
| `src/round/engine-runtime.ts` | Loads the bundle from its fixed location; checks surface, profile, one fairness instance and the known answers; hands out a verified `EngineRuntime` |
| `src/round/engine-types.ts`   | The runner contract as the server sees it (types, the expected profile, closed code lists)                                                           |
| `src/round/round-script.ts`   | Field-by-field validation; the immutable, redacted `RoundScript`; parsing of canonical bytes; field-level comparison                                 |
| `src/round/canonical.ts`      | Canonical encoding (RFC 8785 subset) and the internal digest                                                                                         |
| `src/round/prepare.ts`        | `OfflineRoundEnvironment`: private development store, pipeline, offline disposition, audit, verification after a reveal                              |
| `src/round/known-answers.ts`  | A1 / B1 / A7 known answers (independent values; A1 / B1 digest CANDIDATES, not owner-approved)                                                       |
| `src/round/errors.ts`         | `RoundScriptError` (closed codes, at most one fixed reason code, never a cause)                                                                      |

**The runner (K1, K4, K5).** One fresh `GameEngine` per round, built only from `SeededRound.bind(derivation).deps`. Fixed ticks: `advance(1/60)` must move `engine.tickCount` by exactly one, and the runner's own counter must equal it. Betting is exactly 300 ticks (entry diving at tick 300, where the crash point is drawn). It stops on the tick whose resulting state is `crashed` (crash) or `bonus` (floor: impact + 84 ticks, where the chests are rolled), so a second round's crash point is never drawn. It records, for every tick whose resulting state is `diving` (index i = tick 300 + i), the multiplier, boost and worldY; every creature with its attributes, spawn tick and consumption tick; outcome, crash point, jackpot, chests, final world and draw counts. It fails closed (`RoundRunnerError`, fixed code, no cause) on any other event or state sequence, a tick mismatch, more than 2,500 ticks, a snapshot that disagrees with the observations, or a draw count outside the unchanged outcome functions' fixed rules (crash 2, or 1 exactly for a 1.00× crash point; jackpot 2 and chests 6 for a floor round, 0 otherwise; world = 7 × creatures). The engine, its mathematics, its draw order and the stream separation are unchanged; all 16 replay pins reproduce.

**Validation and the RoundScript (K5, K6, K11, K12).** The server never trusts the bundle's result: it re-encodes it canonically (refusing getters, prototypes, −0, NaN, Infinity) into a detached copy and checks every field — exact key sets; the tick accounting; the analytic bound (a dive of at most 1,290 ticks — the boost-free floor dive — and a terminal tick of at most 1,674); value ranges of every outcome function; monotonic depth; samples below the crash point; creature ids, kinds, ranges and lifecycle; final world consistency; the draw-count rules. A `RoundScript` has public metadata (`scriptVersion`, `status: "experimental-internal-offline"`, profile and version, fv, chain id, chain index, salt) and secret content (everything else), readable only through `secretContent()`, `secretDigest()` and `secretCanonicalBytes()` (a fresh copy). `JSON.stringify`, `String`, templates and `util.inspect` show the public part and `[redacted secret]`. It holds no seed, key, stream, derivation, RoundKeys or engine. Canonical bytes: sorted keys, ECMAScript shortest round-trip numbers, ASCII strings without escapes; digest = SHA-256(`"AQUADIVE-ROUNDSCRIPT\0v1\0"` ‖ bytes), INTERNAL (K11).

**The loader.** `loadEngineRuntime(crypto)` takes no path: the bundle is `<build>/engine/engine.cjs`, resolved from the loader's own compiled location `<build>/server/src/round/`. It refuses (`RoundScriptError`): an unloadable or unparsable bundle (`runtime-unavailable`); any other export surface or profile (`runtime-incompatible`); a bundle whose fairness dependency, or any loaded module exporting `RoundDerivation` / `SecretBytes`, is not the bridge's instance — another path, or on Windows another drive-letter case (`runtime-duplicate-fairness`); a failed known answer (`runtime-known-answer-failed`). Only the server's compiled build can run it: under Vitest the server's source and the compiled bundle would be two fairness instances, so the tests run the compiled build in fresh processes.

**The known answers are a regression check, NOT bundle authentication (acceptance finding M-3; unresolved).** The three known answers (A1, B1, A7) catch accidental breakage, but their coverage is incomplete: crash points up to 28.9× only; no 1.00× round, no crash above 100×, no round at the 200× multiplier clamp, no jackpot above 200, no goldfish-consumption path. There is no hash or signature check of `engine.cjs`. **Demonstrated in the acceptance audit:** a bundle whose multiplier clamp `Math.min(m, 200)` was edited to `Math.min(m, 30)` (which changes RTP) loaded with `load: ok`; over 3,000 rounds no crash exceeded 30× (88 do with the real bundle). Anyone who can write the build output can change gameplay mathematics without the loader noticing. **Mandatory security gate, still open: build-integrity verification must exist before the engine is connected to any live round scheduler (P8-4b or later).** Proposal, not implemented: (1) a build-time SHA-256 manifest of `engine.cjs` and the compiled fairness and round modules, produced by the build and checked by the loader against a trusted reference that the build output cannot overwrite (for example a value committed in reviewed source or provisioned by the operator); (2) broader, independently selected known-answer scenarios — a crash above 100×, a 1.00× round, the 200× clamp, each jackpot tier, goldfish consumption — whose expected values come from the spec-only generator, not from this engine. The A1 / B1 digest candidates come from the same engine source and are not independent truth.

**Isolation and the offline disposition (K8).** `createOfflineRoundEnvironment({ mode: "development" | "test" })` creates its own private `MemoryChainStore` (which also refuses a production `NODE_ENV`), vault and audit sink; no outside store or vault can be passed, so no exercise can consume an index of a chain meant for live play. Chains: `createChain` (fresh random development chain) or, in test mode only, `importPublicTestVectorChain` (the public fv = 1 development vectors). Disposition, offline only and **not** the production selective-voiding policy (D10 / OD-11 open): a built script → `completed` / `offline-script-built`; any failure after the reservation → `aborted` / `offline-script-failed`; never `voided` or `indeterminate`. If the classification itself fails the index stays open (it then blocks later reveals: fail closed) and the call throws `disposition-failed`. A request id is used at most once per environment; a replay is refused before the vault is asked.

**Private vault (acceptance correction M-2).** The `ChainVault`, its store and its audit authority are private fields of the environment; nothing returns them. Before the correction a public `env.vault` let a caller reserve and prepare a round, inspect its outcome and then classify it `completed` or `voided` at will (selective voiding). The environment now exposes only: `createChain`, `importPublicTestVectorChain` (test mode), `prepareScript`, `verifyScript`, `chainStatus` (read-only status record), `revealRound` (the vault's concluded-only, in-order reveal, and only for an index this environment prepared and already classified), `restrictChainForTest` (test mode only: one way to `suspended` or `compromised`, fixed reason code `offline-test-restriction`; it changes no round's disposition and a chain can never return to `active`) and `close`. No `classifyRound`, `prepareRound`, `reserveRound` or general `transitionChain` is reachable, so no caller can choose `completed`, `voided`, `aborted` or `indeterminate` after seeing an outcome. This keeps the offline policy above; it is not a production D10 / OD-11 policy. Delegate failures are `chain-unavailable` with the vault's fixed reason code.

**Run-time construction guard (acceptance correction M-2b).** TypeScript's `private` is not a run-time boundary: before the correction, `new OfflineRoundEnvironment("development", crypto, wrapper, sink)` from JavaScript skipped the runtime check, and a wrapper that called the real runtime and threw on unwanted outcomes had them classified `aborted` (selective abort). The JavaScript constructor now requires a module-private construction capability that only `createOfflineRoundEnvironment` / `create` pass, and itself re-checks the mode (`development-only: unsupported-mode`), the crypto provider (`unverified-runtime: unverified-crypto`) and that the runtime is the very object `loadEngineRuntime` verified (`unverified-runtime: unverified-engine-runtime`). Direct construction, `Reflect.construct`, a subclass or `instance.constructor` is refused with `invalid-request: construction-refused` before any store exists; a wrapper, forged runner, copy, prototype child, proxy or bound delegate of a real runtime is refused even though it delegates to it. The loader also binds the bundle's `runSeededRound` and `RoundRunnerError` once, before its known answers: the bundle's exports object is writable, and a per-round lookup let in-process code that replaced the export after verification reproduce the selective abort through a legitimate environment.

**Failure handling.** On every path the RoundKeys and with them the derivation, its streams and the seeded round are disposed; no partial result is returned; every outcome is audited (`script-built`, code null; `script-failed`, one of the fixed `RoundScriptError` codes; K7). Errors name a fixed code and at most one fixed reason code of the failing layer (`chain-unavailable: invalid-chain-state`, `runner-failed: tick-mismatch`, …).

**Verification after a reveal (acceptance corrections M-1, L-1).** `await env.verifyScript(script, revealRecord)` (asynchronous since the correction) trusts only the environment's own records, never the caller's. It reads, without changing anything, the script's chain and index from the private store and refuses (`reveal-mismatch`, identical for every case) unless: the chain exists in this environment and is not `compromised`; the index is finally classified and **already revealed through the vault** (`revealRound`, whose verified reveal the store records); and every field of the caller's record (kind, status, fv, chain id, chain length, index, seed, previous link, salt, disposition) equals the authoritative record. Before the correction it trusted the caller's record: a random chain the environment never had, with internally consistent hashes, verified `match: true`, and so did a false `chainLength: 999`. It then re-checks the authoritative seed against the authoritative commitment (previous link, `SHA-256^j(x_j) = x_0`, j hashes), recomputes the round from the authoritative seed and salt, and compares canonical bytes; on a mismatch it lists the altered field paths (names only; after the reveal the content is public). Verification never reveals, records, classifies, transitions or creates anything, so it cannot publish a seed or move the reveal frontier; an exact, correct record of a concluded but unrevealed round is refused. Every fallible construction (the seed copy, `RoundKeys`) is inside the guarded scope; the temporary `SecretBytes` copy and the `RoundKeys` are disposed in `finally`; construction failures (for example a malformed salt, which before the correction escaped as a raw `FairnessError("invalid-salt")`) map to `reveal-mismatch` with no cause. The loader's known-answer derivations dispose their temporary seed copy the same way. `parseRoundScript(hash, bytes, expectedDigest)` refuses any alteration of stored bytes without detail.

**Tests.** `test/round/canonical.test.ts` and `test/round/round-script.test.ts` (source-level: encoding rules; every validation rule; immutability; redaction; the analytic bound recomputed with the engine's tick arithmetic). `test/round/round-runtime.test.ts` builds the server as `npm run build` does and runs `test/round/round-probe.cjs` in fresh processes with Math.random and every browser global poisoned and console output counted: the export surface; seven tampered bundles refused with their exact codes; the Windows drive-letter duplicate; all 16 replay pins through vault → RoundKeys → runner; the independent outcome vectors; an independent recorder and hand-written encoder reproducing every digest; reversed order and two fresh processes; audit trail; chain states (unknown, malformed, suspended, compromised, exhausted, changed during preparation); 24 concurrent preparations; injected audit faults; four injected runner faults in a patched bundle (tick mismatch, NaN sample, unexpected state, round disposed mid-dive); disposal of every derivation and RoundKeys; redaction of scripts, errors, environments, the runtime and audit records; reveal verification; tamper detection; and that the compiled application module loads no round, engine or fairness module. The `adversarial` probe scenario covers the acceptance corrections: the audit's fabricated 4-link chain and false chain length (M-1), 14 forged reveal fields, an exact record of an unrevealed round with the reveal frontier and audit trail unchanged, a compromised chain; the audit's selective-voiding attempt against every former vault entry point, the environment's surface and the one-way test restriction (M-2); injected `RoundKeys.create` and `SecretBytes.fromBytes` construction failures, malformed salts and the disposal of every temporary seed copy (L-1). The `construction` scenario covers M-2b: direct JavaScript construction with the audit's call shape and eleven invalid capabilities next to otherwise valid arguments, `Reflect.construct`, a subclass and `instance.constructor`; six non-verified runtimes through the factory and `create`; four unverified crypto providers; six unsupported modes; the audit's 30-attempt exploit (0 environments constructed, the wrapper never runs) against a legitimate 30-round run (all `completed`, low crashes included); a bundle export replaced after verification (never reached); defaults and the development / test distinction; the module, class and instance surface; and that false events appended to `env.audit` change no chain state while no seed or salt ever reaches the audit. `test/engine/engine-bundle.test.ts` covers the bundle itself (§13) on the new surface.

**Limitations and residual risks.**

- Offline only: synchronous whole-round precomputation must not run on a live loop, an HTTP / WebSocket handler or at startup (K10). D7 is **NOT VERIFIED**; the numbers in docs/15 are provisional (battery power).
- The digest candidates are **not owner-approved** (K9); the outcome kind of A1 / B1 / A7 comes from the P8-3b reference runner, not from the independent generator.
- **The bundle is not authenticated (M-3, open security gate):** a targeted edit of the multiplier clamp (200× → 30×) passes the loader. Build-integrity verification is mandatory before any live scheduler connection (see "The known answers are a regression check" above). _P8-4a-1 (§15): addressed within the trusted-build model — the trusted manifest now refuses this bundle; the remaining limits are listed in §15 "Trust boundaries"._
- `RoundKeys.create` stays a public static and `RoundDerivation.block()` stays public (P8-3c design); the environment never returns either, but in-process code can still call them.
- In-process code is trusted: code in the same Node process that rewrites shared built-ins (for example `WeakSet.prototype.has`, used by the crypto and runtime registries) or the fairness classes can defeat any in-process check, the construction guard included. Only process isolation would change that.
- The development audit sink is not durable and not tamper-evident: a caller holding `env.audit` can append well-formed but false events (they change no chain state or disposition).
- Inside the bundle, reflection still reaches `SeededRoundAuthority` from a round, and `GameEngine` still accepts any duck-typed authority (§13); since K2 no round leaves the bundle, so this is reachable only by code that is bundled.
- Verification after a reveal hashes j times (offline); it is not a public verifier.
- Erasure stays best effort (JavaScript); memory inspection is out of scope.

## 15. Build integrity of the offline round runtime (P8-4a-1, offline development only)

**Status: delivered 2026-11-23 under owner decisions I1 – I9 (docs/09 §43); ACCEPTED FOR LOCAL DEVELOPMENT ONLY (2026-11-24, final acceptance review) and committed locally as one isolated commit `feat(server): add build integrity verification (P8-4a-1)` on top of `011facc`, not pushed. OFFLINE DEVELOPMENT ONLY — NOT PRODUCTION ACTIVATION; no live scheduler, network, wallet or cashout. PLAY MONEY ONLY. M-3 is addressed within the trusted-build model: an unreviewed change of the protected output fails the build, and the loader refuses an altered engine bundle before any of its code runs. It is NOT a complete defence: the loader's own modules verify themselves (see "Trust boundaries"), and it does not make the in-process runtime tamper-proof.**

**Trusted manifest (I1, I2).** `integrity/engine-manifest.json` — reviewed, Git-tracked, **outside** the generated build (`dist/`) — lists the 29 files of the offline round runtime's actual module closure in the build, each with its size and SHA-256: the engine bundle `engine/engine.cjs`; the loader and pipeline `server/src/round/*.js` (8); the server fairness modules `server/src/fairness/*.js` (10) and the bridge `server/src/fairness.js`; the compiled shared fairness library `src/fairness/*.js` (9). The list is the measured closure: a fresh process that loads `prepare.js` and runs `loadEngineRuntime` loads exactly these 29 build files and nothing else from the build (a compiled-runtime test checks it). Frontend artifacts, `src/protocol`, the HTTP routes and the gateway are not in it.

Schema v1 (canonical text only — `JSON.stringify(manifest, null, 2)` plus one LF):

```json
{
  "schema": "aquadive.engine-integrity",
  "schemaVersion": 1,
  "algorithm": "sha256",
  "files": [{ "path": "engine/engine.cjs", "bytes": 38938, "sha256": "2d1e5bf8…" }]
}
```

Keys in exactly that order; `files` sorted by path, unique; every path must match one fixed pattern (relative POSIX paths in the four protected directories or the bridge; no `..`, absolute path, backslash, subdirectory or other extension); positive sizes; lowercase 64-hex digests. A duplicate key, reordering, CRLF, an extra field or a missing required file (bundle, loader, `integrity.js`, `prepare.js`, bridge, fairness index) is refused.

**Verification.** `src/round/integrity.ts`, called by `loadEngineRuntime`:

1. **Before the bundle loads:** read the trusted manifest from its fixed location (`<build>/../integrity/engine-manifest.json`; a regular file reached without a link), check every protected directory (a plain directory at its own real path, regular files with protected names only, nothing extra) and every listed file (regular, not linked or redirected, same size, same SHA-256 — hashed with the verified fairness hash provider).
2. **After loading:** every module in the module cache that lies in a protected location must be the manifest's file at exactly its path; a protected file loaded twice under another spelling (on Windows another case or drive-letter case) is refused — other Windows spellings of the same file (8.3 short names, `\\?\` or UNC paths) are not recognized as duplicates (see "Trust boundaries"); every module the bundle and the loader required, transitively, must be a manifest file (a bundle that requires anything else is refused).
3. **After the known answers:** the files are hashed again and the module cache is checked again.

Every refusal is `RoundScriptError("runtime-integrity-failed", <reason>)` (I8) with one fixed reason — `manifest-missing`, `manifest-not-regular`, `manifest-malformed`, `manifest-not-canonical`, `manifest-incomplete`, `protected-directory-invalid`, `file-missing`, `file-not-regular`, `file-path-mismatch`, `unexpected-file`, `size-mismatch`, `digest-mismatch`, `unexpected-module`, `duplicate-module-instance` — and never a path, size or digest. The code is in the audit's `script-failed` allow-list.

**Build and update workflow (I1, I4).** `npm run build` ends with `node scripts/engine-integrity.mjs verify`: it recomputes the build's manifest with `node:crypto` (it runs none of the build's code) and requires its canonical text to equal the trusted file byte for byte. On a mismatch it prints only the affected paths (`changed:` / `missing:` / `unexpected:`), removes `dist/engine/engine.cjs`, and exits 1. Nothing in the build writes the trusted manifest. `node scripts/engine-integrity.mjs candidate` prints a candidate to stdout and writes nothing. A legitimate change of protected output therefore needs a deliberate, separately owner-approved update: build a clean checkout, run `candidate`, review the difference to the tracked file, and only after the owner's approval replace `integrity/engine-manifest.json` in its own reviewed change. **Never regenerate it to make a failing build or test pass.** Comment-, whitespace- and line-ending-only engine source changes do not change the protected output (verified by real builds), so they need no update; a fairness source comment does change compiled output (tsc keeps comments) and is refused until the manifest is updated.

**Known answers (I6) — regression, not authentication.** The loader runs nine known answers: the three P8-4a development rounds and six rounds of a new public known-answer chain (`KNOWN_ANSWER_CHAIN_V1`: 2,048 links from a fixed phrase, salts A, B and C) — the 200× clamp, a crash point above 100×, exactly 1×, the 1.01 floor, a tier-3 jackpot floor, and a round that consumes three goldfish. Each is compared value by value and by the **independent record digest of the whole round** (every tick sample, creature, spawn and consumption tick, the final world and the draw counts). The tests compare all 45 independent vectors (16 development rounds and 29 known-answer rounds that cover, for every salt, exact 1×, the 1.01 floor, above 100×, the 200× clamp, a crash during a goldfish boost, all three jackpot tiers, a rare chest, one and two goldfish consumptions). They were selected by a fixed rule — the **first** index per salt and category — and a test proves that no earlier index qualifies. A bundle that is edited to reproduce these rounds would pass them; the trusted manifest is what refuses an altered bundle.

**Independent reference (I5).** `test/independent/` (TEST ONLY; never bundled; imports nothing from `src/` or `server/src/`): `spec-impl.mjs` (the reviewed P8-3a spec-only draw implementation, copied verbatim from the Git-ignored QA area, body blob `4af5b751…`; excluded from Prettier to stay verbatim), `reference-round.mjs` (outcome formulas, world draw order and the diving tick pipeline transcribed from the engine source; it reproduces the production runner's complete output for every round tried — 316 in QA and the 45 vectors in the tests), `generate-vectors.mjs` and its output `vectors-v1.json` (a test regenerates it and compares the data). It is a second, separately written implementation of the same rules: it detects changes of the engine's mathematics, draw order or tick pipeline; it does not prove the rules themselves correct.

**Line endings and reproducibility (I7).** `.gitattributes` keeps the protected sources, build inputs, the trusted manifest and the independent generator LF in every checkout. Evidence on this machine (Windows, Node 24.21.0): the 59-file build is byte-identical from the working tree (26 protected sources CRLF in it) and from a pure-LF `git archive` copy in another directory; real builds of copies with every protected source converted to CRLF, or with comment- or whitespace-only engine edits, verify against the trusted manifest; the 200× → 30× source edit does not. **Linux and Node 22 were not available (no WSL distribution, no Docker, only Node 24.21.0): cross-platform reproducibility and Node 22 compatibility remain unverified (I9 OPEN).**

**Trust boundaries — what this does NOT protect against.**

- **Time of check / time of use.** The files are hashed, then loaded by Node's module loader, which reads them again; a privileged process that swaps a file between the hash and the load, or that restores it afterwards, is not detected. The second hash narrows the window; it does not make check and use atomic. Modules required before `loadEngineRuntime` runs (the fairness library, the round modules, `integrity.ts` itself) are already executing when they are hashed. Loading from the hashed bytes would need a custom module loader (not authorized).
- **The checker verifies itself.** The runtime check is run by protected modules that are already loaded: `engine-runtime.js`, `integrity.js`, the fairness hash provider and, through `prepare.js`, every other protected server and fairness module (28 of the 29 files). Only the engine bundle is verified before any of its code runs. A post-build edit of those modules is detected at load time only while the edit leaves the check itself intact (an accidental or unrelated change); a deliberate edit can disable it — the final acceptance review showed a build with `verifyBuildIntegrity` emptied and a bundle altered for one rare round index loading without error against the unchanged trusted manifest. `node scripts/engine-integrity.mjs verify` (a separate process that runs none of the build's code) refused that build. Against deliberate tampering of the deployed build, rely on that out-of-process verification, a read-only deployment image and trusted CI, not on the in-process check.
- **Windows path spellings.** A protected module loaded a second time under a different drive-letter case is refused, but other spellings of the same file — 8.3 short names, `\\?\` long-path prefixes, UNC administrative shares — are not recognized as the same file (shown in the final acceptance review for a round module). Loading under such a spelling needs code in the same process; a second fairness instance is still refused by class identity.
- **Both build and manifest.** An attacker who can rewrite the build AND the trusted manifest defeats it (the tests show what the remaining defence-in-depth layers still catch, for example the 30× clamp through the expanded known answers; a change limited to rounds the known answers do not play passes them).
- **Same-process code.** Code running in the same Node process can change loaded modules or JavaScript built-ins (for example the `WeakSet`, `fs` or `crypto` functions the checks use); no in-process check can defend against it.
- **Build machine, dependencies and deployment.** A compromised build machine, toolchain (TypeScript, rolldown, Node, `node:crypto`) or deployment environment can subvert the build and the verification itself. The manifest does catch an unreviewed dependency or toolchain change that alters the protected output, because the build then fails. A read-only deployment image, trusted CI that builds from reviewed commits and checks the manifest, and running the engine in a separate process are independent controls, not provided here.

**Tests.** `test/round/integrity.test.ts` (schema, canonical form, 25 malformed manifests, protected-set rules on fake builds, agreement of the build tool with `integrity.ts`, no write path to the trusted manifest); `test/round/round-runtime.test.ts` "build integrity" (the clean build matches; one-byte bundle change, the 200× → 30× clamp at two sizes, changed compiled shared and server fairness code, changed round-preparation code and known answers, missing bundle, server fairness and preparation modules, an extra round module, a second bundle, a nested directory, a protected directory replaced by a junction, a missing / malformed / CRLF / duplicate-key / extra-field / path-traversal / incomplete / stale manifest, a manifest reached through a junction, a mismatch while every known answer passes, the 30× bundle with a rehashed manifest, a bundle that requires an unprotected module, a round module loaded under another drive-letter case, the build tool's verify and cleanup, error sanitization) and "independent known-answer vectors"; `test/round/integrity-build.test.ts` (real builds of source copies: unchanged, all CRLF, comment and whitespace only, the clamp edit, a fairness comment).

## 16. Offline preparation worker (P8-4b-0, offline development only)

**Status: delivered 2026-11-24 under the owner's P8-4b-0 decisions; final hardening and acceptance review 2026-11-24 (owner-approved protected-set expansion, below). ACCEPTED FOR OFFLINE LOCAL DEVELOPMENT ONLY (owner, 2026-11-24, with conditions) after an independent final re-verification (docs/15); committed locally, not pushed. OFFLINE DEVELOPMENT AND TESTING ONLY — no scheduler, no network integration, no cashout, no settlement, no production voiding policy (D10 / OD-11 and C4 / OD-8 stay open). PLAY MONEY ONLY.** Nothing in the application startup, the HTTP routes or the WebSocket gateway reaches it (boundary and run-time tests).

**Components (`src/prep/`).**

- `prep-worker.ts` — the `worker_threads` entry, started only from its fixed compiled location. It creates its own `OfflineRoundEnvironment` (P8-4a), so the engine runtime is loaded and verified **in the worker** (trusted manifest, export surface, profile, one fairness instance, known answers), and the environment's vault, `MemoryChainStore` and audit sink live and die there. It creates its own chain (a fresh random development chain, or in test mode the public fv = 1 vector chain) and prepares requests strictly one at a time; the vault assigns every index.
- `protocol.ts` — the message contract and its validators (exact keys, plain data, fixed codes, in both directions). Main → worker: `prepare { requestId, saltHex }`, `shutdown`. Worker → main: `ready`, `prepared { requestId, chainIndex, digest, bytes }`, `failed { requestId, code, reason, indexState, chainIndex }`, `rejected`, `fatal`, `closed`.
- `controller.ts` — `PrepWorkerController.start({ mode, chain, chainLength?, maxInFlight? })`: no path, entry, code, module or runtime is accepted; production `NODE_ENV` is refused; the build is verified against the trusted manifest on the main thread too; one worker is started with `eval: false` and no inherited `execArgv`; only `start` can construct a controller. `prepare(requestId, saltHex)` refuses a malformed id or salt, a reused id and anything beyond `maxInFlight` (at most 2, the look-ahead bound) **before sending**, so none of them reserves an index. Each result is re-parsed and fully re-validated with `parseRoundScript` and the reported digest, and must belong to the worker's chain with exactly the next index.

**What crosses the thread boundary.** Main → worker: only `prepare { requestId, saltHex }` and `shutdown`; no message names a chain, an index, a path or code, so a caller cannot choose the worker's entry, runtime or chain index. Worker → main: never a seed, RNG, `RoundKeys`, `RoundDerivation`, authority, runtime, function or path (validators refuse every extra key, getters, non-plain prototypes and typed-array subclasses). A prepared round crosses as its canonical RoundScript bytes (a copy, transferred, so the worker's sent buffer is detached) and its internal digest. **Both are outcome-derived and SECRET until the reveal.**

**Secret residency (both sides; no new invariant is weakened).**

- _Worker:_ the private vault holds the chain's seeds, from which every outcome of the chain can be recomputed; that is its purpose. Its own `RoundScript` object of a prepared round becomes unreachable after the post but is not zeroed (garbage-collected, like any P8-4a script). Seeds, keys and derivations are disposed as in P8-4a. All of it dies with the thread.
- _Main thread:_ the controller re-parses the bytes with `parseRoundScript` and the reported digest (full validation; never skipped), zeroes the transferred buffer afterwards and hands the caller a redacted `RoundScript` (`toJSON`, `String` and `inspect` show no content or digest). The digest also exists as an immutable string in the validated message until garbage collection; strings cannot be zeroed. No derivation, `RoundKeys` or seed copy is created on the main thread by preparation (the crypto provider's own public-vector self-test at `start` is the only one, tested).
- Nothing in `src/prep/` logs, writes files, opens a network connection or reaches the HTTP routes, the WebSocket gateway or the audit sink of the main thread; errors are `PrepWorkerError` with a fixed code and a kebab-case reason (never data). The worker's audit records stay in its own sink (P8-4a fixed codes) and are discarded with it.

**Failures (fail closed; not a production policy).** A worker-reported failure carries its fixed code and `indexState`, read from the vault's reservation frontier before and after: `untouched` (nothing reserved), `consumed` (one index reserved; the P8-4a offline disposition classifies it `aborted`) or `unknown`. Anything but `untouched` halts the worker and the controller: nothing later is reserved. (If the frontier cannot be read _before_ a request, the worker halts and reports `chain-unavailable` / `untouched`; the controller learns of the halt from the next refusal, `worker-halted`, which reserves nothing — a low-severity state-reporting gap, recorded for P8-4b-1.) A worker crash, an unexpected exit, a contract violation (including a skipped index or an altered digest) or `terminate()` rejects **every** pending request as INDETERMINATE and ends the controller; it never restarts a worker and never retries. `start` has no timeout (the controller has no clock by design): a worker that hangs during start leaves `start` pending.

**`MemoryChainStore` is not durable.** The worker's store is in memory only: a crash, an exit or `terminate()` loses the chain's seeds, reservations and dispositions, and the outcome and disposition of every pending request become UNKNOWN. **Crash recovery, durable index uniqueness across restarts and a production abort / void policy are NOT provided and NOT claimed** (P8-7; D10 / OD-11 open). Uniqueness of indices holds within one live worker only (the vault's reservation frontier; the controller additionally requires exactly the previous index + 1).

**Selective abort.** The controller's public API (`start`, `prepare`, `close`, `terminate`, `state`, `inFlight`) has no operation that names, voids, re-draws or retries an index, and nothing the main thread sends depends on an outcome; a request id or salt cannot be replayed onto a used index. What it cannot prevent in P8-4b-0: a caller that has seen a prepared outcome can leave it unused (its index stays `prepared` in the worker's store) or end the whole in-memory chain (`terminate` / `close`) and start a new random chain. In this offline prototype no chain is publicly committed, no round is played and nothing is durable, so neither is observable afterwards. Before any live use, a strictly in-order consumer (P8-4b scheduler), public chain commitment before preparation, a durable store (P8-7) and the D10 / OD-11 policy must make every prepared index accountable.

**Not a security boundary.** A worker thread isolates the main event loop from round preparation (performance). It shares the process: compromised code in the same process is not contained.

**Integrity — protected (owner-approved expansion, 2026-11-24).** `server/src/prep` is a protected directory (`PROTECTED_DIRECTORIES` and `PROTECTED_PATH` of `integrity.ts` and `scripts/engine-integrity.mjs`, kept equal by a test). The trusted manifest now lists **32 files**: the 29 files of §15 unchanged except `server/src/round/integrity.js` (its protected-set rules), plus `server/src/prep/controller.js`, `prep-worker.js` and `protocol.js`; the engine bundle is unchanged (`2d1e5bf8…`). The candidate was generated from a clean build, its paths, sizes and SHA-256 values checked independently against two builds, and its difference to the previous manifest is exactly those four entries. Both sides check: the controller requires the manifest to name the worker files, verifies every protected file and checks its own loaded module closure before it creates a worker; the worker loads and verifies the runtime as before, then checks its own loaded closure. A changed byte, a missing or extra file in `src/prep/`, a stale 29-file manifest or an entry that loads a module outside the protected set is refused, and `npm run build` fails and removes the bundle. **A-1 and A-2 apply unchanged** (the in-process checks verify themselves; an attacker who rewrites the build and the manifest, or code in the same process, defeats them).

**Performance (provisional; battery-powered Windows laptop, Node 24.21.0; NOT D7).** Worker start ≈ 0.7 – 1.0 s (the worker runs the loader's known answers). With up to two requests in flight: per-round latency p50 ≈ 22 – 34 ms and p95 ≈ 45 – 58 ms; the main event loop's longest gap ≈ 8 – 12 ms over 10 – 50 rounds. That gap is the main thread's full re-validation of one script (`parseRoundScript` p50 ≈ 2.7 ms, p95 ≈ 8.6 ms for 25 – 73 KB scripts), above the provisional 2 ms slice target. Process RSS grew from ≈ 49 MB to ≈ 185 MB over 61 rounds and stayed ≈ 177 MB after `close` (the benchmark keeps every prepared script reachable; not a leak analysis). The in-process P8-4a baseline blocks the main loop for 17 – 140 ms under load. D7 is **NOT VERIFIED**.

**Known limitations (accepted, open; not resolved by the commit).** The worker can halt before the controller's state reflects it (above); `start()` has no timeout; every used request id stays in the controller's replay set for its lifetime (no bound by design); a caller can still abandon an observed result or terminate the whole development-only chain (above); worker threads give event-loop isolation, not a complete security sandbox; the worker and the controller are OFFLINE ONLY.

**Open gates.** A-1, A-2, D7, D10 / OD-11, P8-7 (durable store, crash recovery), C4 / OD-8, Zod S-1, E-RISK-1, owner approval of the A1 / B1 digest candidates, Node 22 and Linux reproducibility. No scheduler, network integration, settlement or production activation.

**Tests.** `test/prep/protocol.test.ts` (validators, error sanitization); `test/prep/prep-worker.test.ts` with `prep-probe.cjs` on a real build (off-main-thread execution, all 16 replay pins as whole RoundScripts equal to the in-process implementation, the raw message stream, injected configurations / messages / options / constructions, duplicates and backpressure, lifecycle, crashes, an index-consuming failure, forged results; integrity: the clean build accepted by the controller, a raw worker and the out-of-process verifier, one changed byte of each worker file, each worker file missing, an extra file in `src/prep/` or `round/`, a stale 29-file manifest, an unexpected dependency of the worker or the controller, tampered bundle / fairness / round modules; a responsiveness smoke bound that is not D7; startup reachability); `test/round/integrity.test.ts` (the protected set includes `src/prep`); `test/round/round-runtime.test.ts` (the manifest is the 29-file runtime closure plus the 3 worker files); `test/boundaries.test.ts` (imports, the fixed entry, no dynamic code, no route to `src/prep/`).

## 17. Hardened and bounded RoundScript verification (P8-4b-1, offline development only)

**Status: delivered and independently audited 2026-11-24 under the owner's P8-4b-1 authorization. ACCEPTED FOR OFFLINE LOCAL DEVELOPMENT ONLY (owner, 2026-11-24) after the audit's corrections and a root run on AC power (docs/15); committed locally, not pushed. OFFLINE DEVELOPMENT AND TESTING ONLY — no Global Scheduler, no live scheduling, no network integration, no settlement. PLAY MONEY ONLY.**

**Untrusted bytes (`src/round/canonical.ts`).** `snapshotBytes(bytes, maxBytes)` accepts a `Uint8Array` (Buffer included), reads its length with the intrinsic `%TypedArray%` accessor and refuses anything above the cap **before** it copies or allocates; it then takes ONE private copy with the intrinsic `%TypedArray%.prototype.set`. Nothing reads the input again, and neither the input's own nor a subclass `Symbol.iterator`, getter or prototype member is consulted. Everything later — `prescanCanonical`, strict UTF-8 decoding, `JSON.parse`, the canonical check (`CanonicalCheck`, an explicit-stack comparison that accepts exactly the texts `canonicalJson(JSON.parse(text)) === text` accepts) and the digest — reads only that copy. A shared buffer written by another thread therefore cannot make the validated content and the kept bytes differ (P8-4b-0 race, oracle 208 / 400 divergent → 0), and an input whose iterator yields other bytes cannot either (P8-4b-0 kept `Uint8Array.from(bytes)`).

**Byte cap and prescan (`src/round/round-script.ts`).** `MAX_ROUND_SCRIPT_BYTES = 196,608` (protocol `MAX_SCRIPT_BYTES` states the same literal so that `protocol.ts` stays pure; a test keeps them equal). It is proved: a skeleton document with every field at its longest possible text and every array at its longest length bounds every acceptable script at 148,738 bytes (the longest constructed valid script is 145,584 bytes). `ROUND_SCRIPT_SHAPE_LIMITS` bound nesting, array and object sizes and the container count; the prescan only refuses inputs provably outside what the validators accept. A 4 MiB hostile message is refused in ≈ 0.025 ms (P8-4b-0: ≈ 4.1 s or an out-of-memory crash).

**`RoundScriptVerification`.** `begin(provider, bytes, expectedDigest?)` copies, prescans and parses; `step(budget = DEFAULT_VERIFICATION_BUDGET /* 512 */)` performs at most `budget` operations (canonical check, document, dive samples, creatures, tail, freeze, digest) and returns `null` until the last one, which returns the `RoundScript`. Nothing is exposed before the end; `cancel()` or a failed step ends it and zeroes the private copy; a completed one hands the copy to the script. `state` is `running`, `verified`, `failed` or `cancelled`; the object shows its state only. `parseRoundScript` is the same verification run to completion, with the same errors (`script-invalid`, `script-digest-mismatch`, no detail).

**Controller (`src/prep/`).** Every worker event — message, error, exit — is queued and handled one at a time in arrival order. A `prepared` result is verified in 512-operation slices with one event-loop turn between them, and the received buffer is zeroed as soon as the private copy exists; no later event is handled before it finishes. `terminate()` or a terminal failure during a verification cancels it and rejects the request as INDETERMINATE (never retried). The worker reports a frontier read failure before a request as `worker-halted` / `chain-unavailable`, and the controller halts on `worker-halted` (closes the P8-4b-0 gap in §16). `start()` fails with `start-failed` / `startup-timeout` after `PREP_START_TIMEOUT_MS` (30 s, fixed). At most chainLength + `REQUEST_ID_SLACK` (64) request ids are retained, none evicted; then every request is refused with `request-ids-exhausted` before sending. The protocol accepts `prepared.bytes` only as a plain `Uint8Array` that is the whole of its own non-shared, fixed-length `ArrayBuffer`, 2 … 196,608 bytes, checked with intrinsic accessors before any byte is read.

**Delivery is not durability.** A `prepared` result that arrived before a worker `error` / `exit` is still verified and resolved; the failure is processed afterwards in the same drain, before the caller's continuation runs. A fulfilled `prepare()` therefore means _validated content with the expected index sequence_, **not** a durable disposition: the in-memory chain dies with the worker (`MemoryChainStore`, P8-7; D10 / OD-11). While such a loss is queued, `state` still reads `ready` but `prepare()` already refuses (`not-ready` / `worker-lost`). The future scheduler must treat both accordingly.

**Integrity.** The trusted manifest still lists 32 files; exactly 5 entries changed with the owner's approval (`server/src/prep/{controller,prep-worker,protocol}.js`, `server/src/round/{canonical,round-script}.js`), the bundle is unchanged (`2d1e5bf8…`), manifest `d1a022d7…`. A clean `npm run build` verifies, and its `candidate` output is byte-identical to the tracked file. A-1 and A-2 apply unchanged.

**Performance (provisional; battery-powered Windows laptop, Node 24.21.0; NOT D7).** Longest valid script (145 KB): `begin` p50 1.9 / p99 4.8 / max 6.6 ms; one 512-operation slice p50 0.17 / p99 0.95 / max 6.2 ms (GC spikes); 18 slices; digest ≤ 0.9 ms. P8-4b-0's single `parseRoundScript` block: p50 9.8 / max 20 ms. A hostile prescan-passing 196 KB input: 3.4 ms head, 192 slices. A 50-round worker benchmark was inconclusive (GC / noise). D7 is **NOT VERIFIED**.

**Open gates.** D7, A-1, A-2, D10 / OD-11, P8-7, C4 / OD-8, Zod S-1, E-RISK-1, owner approval of the A1 / B1 digest candidates, Node 22 and Linux reproducibility. No Global Scheduler, network integration, settlement or production activation.

**Tests.** `test/round/canonical.test.ts` (snapshot, prescan, `CanonicalCheck` equivalence); `test/round/round-verification.test.ts` (the cap and prescan bounds proved from the validation rules; identical results and errors at every budget; at most `budget` operations per step; zeroed copies on refusal and cancellation; an input whose own or subclass `Symbol.iterator` yields other bytes — the P8-4b-0 oracle keeps the iterator's bytes, the new parser never reads the iterator and keeps exactly the validated bytes and digest; an oversized input refused before any allocation); `test/round/round-race.test.ts` (SharedArrayBuffer writers: oracle diverges, new code never); `test/round/verify-differential.test.ts` with `verify-probe.cjs` and `oracle/head-*.ts` (verbatim `2994be1` copies, hash-checked; corpus, random rounds and mutants; scale with `P84B1_DIFF_RANDOM` / `P84B1_DIFF_MUTANTS`); `test/prep/protocol.test.ts` (whole-buffer rule, cap equality); `test/prep/prep-worker.test.ts` with `prep-probe.cjs` (start timeout, request-id bound, sliced verification and event ordering on a real build).

## 18. Offline deterministic Global Round Scheduler (P8-4b-2, offline development only)

**Status.** Implemented 2026-11-25 under owner decisions SD-1 … SD-10. Independent acceptance audit (2026-11-25): ACCEPT ONLY AFTER SPECIFIC CORRECTIONS. **IMPLEMENTED, SECURITY CORRECTIONS APPLIED (H-1, M-1, L-1, L-2; 2026-11-25), BUT NOT YET FINALLY ACCEPTED** — committed by the owner as `5d90e5f` (on `origin/develop`); the R-1 and R-1b remediations below are **REMEDIATED FOR OFFLINE DEVELOPMENT** in the owner-approved R-1 / R-1b checkpoint (trusted manifest `d2704520…`; `24d3b8df…` superseded). Not production-ready. PLAY MONEY ONLY. Not connected to the startup, HTTP routes or WebSocket gateway (source and run-time boundary tests); it creates no timer or loop, refuses a production `NODE_ENV`, and has no betting, cashout, wallet, settlement or durable storage. It had no reveal protocol at this milestone (SD-7); P8-4b-3 Stage A later added the offline post-round reveal (§20).

**Modules (`src/scheduler/`).** `clock.ts` (injected monotonic bigint clock; `SimulatedClock`; an unwired `process.hrtime` adapter; tick k's instant is `epoch + floor(k · 10⁹ / 60)` ns, never accumulated), `timeline.ts` (the engine's durations: betting 300, impact → bonus 84, crash banner 144, global pick window 360, chest result 132 ticks, zero gap; admission deadline 240), `events.ts` (fixed-code errors; ordered public events; bounded, hash-chained event log), `sealed.ts` (a prepared script is sealed on receipt: only public metadata is readable; opened exactly once), `disclosure.ts` (the only reader of secret content: tick-gated, monotonic, next-tick-only), `core.ts` (pure deterministic tick-domain state machine), `source.ts` (the approved adapter over the unchanged `PrepWorkerController`), `scheduler.ts` (`GlobalRoundScheduler`, the driver; one per process).

**Timeline and admission.** One active round; round n + 1 opens on round n's end tick. Round n + 1 is requested at round n's opening tick S and must be held (delivered and verified) before tick S + 240, inside round n's fixed betting window — never at round n's own (secret) end. Otherwise the scheduler halts after round n: no delay, retry, skip or substitution. Active + held / admitted + requested scripts ≤ 2. Every tick is processed in order, so late or irregular polling never changes an event's tick or an outcome; but a stall of more than 240 ticks after an opening tick halts (fail closed), and a single late poll that crosses an opening tick and its admission tick in one catch-up halts in the same way (the request is only sent at the opening tick). Round ids: SHA-256 over `"AQUADIVE|scheduler|round-id|v1" ‖ 0x00 ‖ chainId ‖ u64be(index) ‖ u64be(round)` (fixed-length fields, injective; collisions only through SHA-256).

**Disclosure.** Each event is public at its own tick: `round.betting` (round id), `round.dive`, `round.boost` (goldfish consumption, no creature data: OD-5), `round.crashed` (crash point), `round.impact` (jackpot), `round.bonus` (no chest values), `round.chests` (the three values when the pick window closes), `round.ended`. A floor round never discloses its crash point. Snapshots show the current tick's multiplier only. Seals, disclosure cursors, the core, the driver and the source print public state only.

**Failures (not a D10 / OD-11 policy).** Deadline miss, chain exhaustion (SD-10), preparation failure, worker loss: the active round finishes, then halt; after a worker loss its reveal is `unavailable` (SD-6). Contract violation, owner stop, an invalid clock reading (`clock-failed`) or an unexpected internal error (`internal-error`, the source is terminated): immediate halt, the active round is interrupted (not a settlement outcome, never "completed"). Nothing is restarted or retried; a source serves one scheduler and only that scheduler can request.

**Security corrections (2026-11-25, after the acceptance audit).**

- **H-1 source substitution (critical, fixed).** `create()` checked `options.source` and then re-read it, so a getter or Proxy could pass the approved source to the check and a forged source (caller-built seals, chosen outcomes) to the scheduler; reproduced in compiled CommonJS (forged chain, crash points 99.99× then 1.00×). Now the options are read exactly once: Proxies and accessor properties are refused, each key's value comes from one descriptor read, the clock's `nowNs` is captured once, and only those verified references are used afterwards. Eight hostile variants are refused in compiled CommonJS; a refusal does not use up the process's scheduler, and the legitimate source and its one-time claim are unchanged.
- **M-1 seal opening capability (fixed).** The static `Symbol("SealedRound.open")` (found by `Object.getOwnPropertySymbols`) and the exported `openSealedRound` are gone. The opener is a closure from the class's static block in a module-private binding; `claimSealedRoundOpener()` hands it out once per module instance, and `disclosure.ts` claims it as it loads, so every other claim is refused (`sealed-misuse: opener-claimed`). A fresh module instance cannot open this instance's seals (private brand). This protects against ordinary callers only, NOT against arbitrary privileged same-process code (loader hooks, a patched build, the inspector; A-1).
- **L-1 clock safety (fixed).** Every reading is checked before use: a throw, a non-bigint, a negative value, a backwards reading or a tick overflow halts at once with `clock-failed` at the last processed tick, nothing of that reading is processed, and `start` / `poll` throw a fixed-code error. Previously a backwards or negative reading was silently ignored (frozen timeline) and a throwing clock leaked its own message. A stalled (equal) reading is valid: no ticks pass.
- **L-2 asynchronous failures (fixed).** Every step and every source result runs inside one fail-closed guard: queued seals are discarded unopened, the interrupted step's pending effects are dropped (no request after a halt), nothing is retried, and results that settle after the halt are discarded. The source additionally contains a throwing listener (script discarded, worker stopped). Previously a clock failure inside a delivery produced an unhandled rejection and dropped the seal without discarding it.

**Integrity (owner-approved expansion).** `server/src/scheduler` is a protected directory (`integrity.ts`, `engine-integrity.mjs`). Trusted manifest 32 → 40 files: + the eight `server/src/scheduler/*.js`, changed `server/src/round/integrity.js`; the other 31 entries and the bundle (`2d1e5bf8…`) unchanged; manifest `3c4fc346…`. After the security corrections still exactly 40 files; 5 entries changed (`core.js`, `disclosure.js`, `scheduler.js`, `sealed.js`, `source.js`; `events.js` is unchanged because the new halt reasons are types only); the bundle, fairness, prep and round entries unchanged; manifest `3c4fc346…` → `421ca5ed…`. The source and the driver also check their own loaded closure. A-1 and A-2 apply unchanged.

**Recorded risk (SD-9).** Round n + 1 is prepared and verified during round n's betting window; both take longer for a longer secret dive, so delivery timing and main-loop jitter are a side channel on the next outcome. Not mitigated: no public or network activation before it is.

**Tests.** `test/scheduler/core.test.ts` (constants recomputed from the engine source; clock arithmetic; phase boundaries; 1.00× crash; longest floor round; goldfish; snapshots around every transition; no early disclosure; 10,000 rounds equal to the independent reference model; lateness; deadlines, failures, halts, exhaustion, residency, retention), `isolation.test.ts`, `scheduler-worker.test.ts` with `scheduler-probe.cjs` (the public vector chain through the real worker against `reference-model.cjs` and `vectors-v1.json`; worker loss; tampering; startup). Correction regressions (compiled CommonJS unless noted): the H-1 source-swap exploit in eight variants (`forge`), seal reflection and a fresh module instance (`sealed`; plus source form in `core.test.ts`), invalid clock readings at start and mid-round (`clock`), clock failure inside an asynchronous delivery, stop / close / worker termination with a request pending, a throwing listener and (patched core) internal errors during a delivery and a poll (`async`); every probe report asserts zero unhandled rejections.

**R-1 source authenticity (remediated 2026-11-25 under the owner's R-1-only authorization on `5d90e5f`; part of the R-1 / R-1b checkpoint).** Found in the post-correction review: same-process code replaced the unfrozen `PrepWorkerRoundSource.prototype.claim`, captured the scheduler's listener and delivered seals made with `sealRoundScript` on the legitimate chain id; reproduced on the compiled `5d90e5f` build: rounds 1 and 2 played a chosen 77.77× (legitimate 1.4537× / 1.6370×). Sixteen further vectors with the same root cause (mutable exports, classes and prototypes on the delivery path) did the same. The correction changes only `src/scheduler/`:

- a source has no public `claim`: it is bound through a module-private binder that `claimSourceBinder()` hands out once per module instance and `scheduler.ts` claims as it loads (a later claim: `invalid-state: binder-claimed`; a scheduler module that finds it claimed cannot load);
- seals are source-authenticated: a private `#origin` set only by the sealing capability that `claimSourceSealing()` hands out once and `source.ts` claims as it loads; the driver admits a prepared result only if its own source made the (unopened) seal for itself, otherwise it is discarded unopened and the scheduler halts as a source contract violation. `sealRoundScript` now makes TEST seals only (the pure core's tests);
- the eight modules freeze their classes, prototypes and CommonJS exports objects as they load;
- the external references the scheduler calls (controller `start` / `prepare` / `state` / `close` / `terminate`, `RoundScript.prototype.secretContent`, integrity functions and protected-file lists, public vector salts, hash helpers, `isProxy`) are bound once at load;
- `isApprovedSource` is a private-field brand (no WeakSet), and a non-configurable process-wide record refuses a second scheduler from a fresh module copy (module cache deleted).

Evidence (compiled CommonJS; probe scenarios `r1`, `r1-preload`, `r1-cache`, `foreign`): 13 of the 17 vectors no longer reach a chosen outcome and the 2 forged-source vectors are refused `source-not-approved`; removing any one defense makes its attack succeed again (mutation check). Validation in a clean-install copy with the candidate manifest: server 29 files / 900 + 6 todo, root 102 / 2,586, pinned digests unchanged, client assets 27 / 27 identical. Manifest candidate `24d3b8df…`: 40 files, the 8 scheduler entries changed, the bundle `2d1e5bf8…` and every other entry unchanged; never approved, superseded by `d2704520…`.

Limits: code that runs before these modules load, or rewrites shared built-ins, the module loader, the inspector or the build, defeats any in-process check (A-1). R-1b (below) was found in this remediation's review.

**R-1b verifier-path authenticity (remediated 2026-11-25 under the owner's R-1b authorization: `src/prep`, `src/round`, R-1 scheduler files and tests, on `5d90e5f`; part of the R-1 / R-1b checkpoint).** The R-1 correction bound the controller's methods, but not what the controller itself calls. In TypeScript's CommonJS output every import is a live `module_1.name` lookup at call time and every exported constant a live `exports.NAME` lookup, and `prep/`, `round/` froze nothing. Reproduced on the compiled R-1 build (attacker running after load, no built-in patched): replacing `RoundScriptVerification` (export), its prototype's `step` (the two reported vectors), its static `begin`, canonical.ts's `CanonicalCheck` (export), its prototype's `value` getter or `decodeUtf8` (the document is parsed from forged text while the digest is computed over the real bytes), protocol.ts's `parseWorkerMessage` (forged bytes and digest), the controller's `PREP_WORKER_ENTRY` export (the worker thread runs a chosen file), `node:worker_threads`' `Worker` export, or setting `process.env.NODE_OPTIONS` (a worker inherits `process.env` at start, and Node applies its `--require` inside the worker before the entry) — each made the source seal a forged script as its own: rounds 1 and 2 played 77.77×. The correction (no game, RNG, fairness, encoding, verification-rule, protocol or worker change):

- `round/canonical.ts`, `round/round-script.ts`: every import bound once at load; CanonicalCheck's static and methods called through bound references (`Reflect.apply`); the digest domain read from a module-private constant; `CanonicalCheck`, `RoundScript`, `RoundScriptVerification`, their prototypes and the CommonJS exports frozen at load;
- `prep/controller.ts`: `join`, `Worker`, the crypto factory, the integrity checks, protected-file lists, the protocol's parsers, constants and error class, and `RoundScriptVerification.begin` / `step` / `cancel` bound at load and called through those references; the worker entry a module-private constant; the worker gets an explicit environment holding `NODE_ENV` only; class, prototype and exports frozen;
- `prep/protocol.ts`: CommonJS exports frozen at load.

Evidence (compiled CommonJS; `scheduler-probe.cjs` `r1` / `r1-unfrozen`, `prep-probe.cjs` `r1b`): before, the 10 R-1b vectors played 77.77× (the controller reached a replaced integrity export too); after, all 29 runs (the 17 original R-1 vectors — two of them the reported R-1b ones — 3 further R-1 variants, the 8 new R-1b vectors and 1 reachability check) leave the legitimate outcomes: 25 replacements are refused (`TypeError`), the patched `WeakSet` source is refused `source-not-approved`, and `Worker`, `NODE_OPTIONS` and the integrity export can be installed but are never reached; the controller alone (no scheduler) yields the independent vectors with unchanged digests. Each layer is tested on its own: with classes, prototypes and exports left unfrozen (`r1-unfrozen`) every replacement is installed and never reached (bindings alone); a mutation matrix of 26 mutants (each freeze removed, each binding removed, both, the explicit environment, the bound `Worker`) is killed by the committed tests, and removing both layers of a vector re-opens its 77.77× attack. Validation: docs/09 §46.

Manifest: candidate `d2704520…` (40 files; vs the trusted `421ca5ed…` 12 entries changed — the 8 scheduler files, `prep/controller.js`, `prep/protocol.js`, `round/canonical.js`, `round/round-script.js`; bundle `2d1e5bf8…` unchanged); the R-1 candidate `24d3b8df…` is superseded.

**R-1 / R-1b checkpoint (owner-approved 2026-11-25).** Independently re-verified (two byte-identical clean-install builds, candidate exactly `d2704520d93db43b48bdef324c5be9567f610e40536c833e656ce6533633c625`, every size and SHA-256 recomputed; the vulnerable `5d90e5f` build is refused, the corrected build accepted) and installed as `integrity/engine-manifest.json`, so `npm run build` and the compiled server tests pass again on the corrected tree. **R-1 and R-1b are REMEDIATED FOR OFFLINE DEVELOPMENT** — not production security readiness.

Remaining limits (impossible in process; NOT fixed): a patch of a SHARED BUILT-IN still forges results — demonstrated on the corrected build: rewriting `EventEmitter.prototype.emit` to replace the worker's `prepared` message plays 77.77× (likewise `Promise.prototype.then`, `MessagePort`, typed arrays, `JSON`, `TextDecoder`); code that runs before these modules load, module loader hooks, the inspector or a patched build (A-1). Exported constants that bound only limits (`MAX_ROUND_SCRIPT_BYTES`, shape limits, timeouts) are protected by the frozen exports alone; `src/fairness` internals are unchanged (they can perturb main-thread digests or salts, not choose an outcome without the secret chain). Closing the built-in class needs process isolation of the scheduler from untrusted code. That isolated authority process is the owner-approved direction (**Stage 1 — Isolated Authority Host**, offline development); authorized 2026-11-26, implemented and accepted for offline local development only 2026-11-27 (§19), and the in-process defenses above stay as defense in depth.

**Still open (no production readiness).** The shared-built-in limit above (process isolation: Stage 1 implemented and accepted for offline local development only, §19; not production-ready). D7 (**NOT VERIFIED**), D10 / OD-11, P8-7, A-1 / A-2, F-1 / F-2 / F-4 and SD-9 / F-6 (as defined in the 2026-11-25 acceptance audit), C4 / OD-8. Audit residuals not addressed by these corrections: delivery latency correlates with the next round's secret dive length (SD-9; at near-threshold miss rates most misses are floor rounds), a second scheduler via module-cache deletion (A-2; closed for the scheduler by the R-1 process record), `residency()` exposes arrival timing (offline diagnostics only), a worker loss noticed by `checkHealth` is applied at the last processed tick, and the closure check does not cover `node:` built-ins under a rehashed manifest.

## 19. Offline Isolated Authority Host (Stage 1, offline development only)

**Status.** Authorized by the owner 2026-11-26 for OFFLINE LOCAL DEVELOPMENT ONLY on baseline `e403f35`. **IMPLEMENTED; ACCEPTED WITH CONDITIONS — OFFLINE LOCAL DEVELOPMENT ONLY** (owner, 2026-11-27; trusted 44-file integrity manifest installed and verified; one local checkpoint commit authorized, not pushed). Final gates: server Vitest 986 passed + 5 todo, 0 failed; root Vitest 2,586 passed, 0 failed; ESLint scoped to the 15 Stage 1 code files 0 errors / 0 warnings; full-project `eslint .` NOT completed (stopped after about 30 minutes; no result claimed; a separate maintenance item); deterministic A / B replay unchanged. Stage 2 is not authorized; P8-4b-3 was not part of Stage 1 (its offline Stage A came later, §20). Not production-ready. PLAY MONEY ONLY. Not connected to the startup, HTTP routes or WebSocket gateway, nor to live gameplay; no betting, cashout, settlement or persistence. The scheduler, source, controller, worker, RoundScript, fairness and engine code are unchanged (byte-identical compiled output; only `round/integrity.js` gains the new protected directory).

_Historical record: the Status above and the Integrity paragraph below describe Stage 1 as of 2026-11-27. The trusted manifest installed since 2026-11-30 is `072e17a6…` (P8-4b-3, §20), which replaced `b44264d2…`._

**What it is.** The offline Global Round Scheduler (§18) and its whole trusted preparation pipeline now run in a dedicated Node.js CHILD PROCESS, the Authority, separate from the untrusted application process. The Authority owns the scheduler, its source, the preparation worker thread, the controller's verification, the sealed scripts, the disclosure cursor, the in-memory chain and the clock. The application process holds only a relay; it never loads scheduler, prep, round, fairness or engine code.

**Modules (`src/authority/`).**

| Module              | Runs in                      | Responsibility                                                                                           |
| ------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `protocol.ts`       | both (pure, imports nothing) | Framing, strict command / reply schemas, event and snapshot shapes, launch flags, environment rule       |
| `authority-main.ts` | Authority                    | Entry: launch self-checks, trusted-manifest and loaded-closure verification, the two pipes, `ready`      |
| `host.ts`           | Authority                    | One scheduler + source + clock; serial command queue; replies with tick-public data only; fail closed    |
| `launcher.ts`       | application                  | `AuthorityRelay`: fixed launch, one command at a time, strict reply validation, sequence + digest checks |

**Launch (fixed; nothing is chosen by a caller).** `process.execPath` with `--permission --allow-fs-read=<server package root> --allow-worker --disable-sigusr1 --disallow-code-generation-from-strings --no-addons` and the compiled `authority-main.js`; environment `{ NODE_ENV }` only (`development` or `test`; production refused); no shell; stdin / stdout / stderr not inherited; two one-way pipes as file descriptors 3 (commands) and 4 (replies) — one direction per pipe, because on Windows a pipe inherited as a file descriptor holds a write while a read on the same handle is pending. The Authority refuses to run (exit 64, before any byte) unless `execArgv` is exactly those flags, no other `NODE_*` variable is set, the permission model denies file writes, child processes, addons and WASI, and there is no Node IPC channel; then it verifies the build against the trusted manifest (which must name its four files) and its loaded module closure (exit 65 otherwise). Under the permission model the Authority cannot open its inspector, spawn processes, write files or evaluate strings. The read grant is the server package root: the integrity check resolves the real path of the package root itself, so a narrower grant (build + manifest only) fails closed.

**IPC protocol (`protocol.ts`).** Frames: 4-byte big-endian length + canonical UTF-8 JSON (`JSON.stringify(parsed)` must equal the text: whitespace, duplicate keys, escaped look-alikes and reordering are refused), at most 1,024 bytes toward the Authority and 128 KiB from it; the decoder refuses an oversized or empty length at the header, before buffering. Commands `{ v: 2, id, op, … }` with fixed keys, `id` strictly increasing: `start` (mode, chain, clock `monotonic` | `replay`, chainLength, vectorSalt, eventCapacity; once), `snapshot`, `events` (after, limit ≤ 256), `reveal` (round; read-only, §20), `stop`, `shutdown`. Protocol version 2 (P8-4b-3): a version-1 frame is fatal. No command carries a script, seal, seed, salt, outcome, clock reading, path or code; replies carry only the scheduler's public snapshot, its public events, the public event-log digest, the chain's public id and, through `reveal`, released reveal records (seed, previous link and salt of an ended round, from its release tick). Replies: `ready`, `result`, `rejected` (fixed code, no state change), `fatal` (the Authority exits). Event retrieval is pull-based and sequence-numbered; the relay requires exactly `cursor + 1, + 2, …`, non-decreasing ticks and no event after the reply's tick, recomputes the scheduler's event-log digest itself and compares it with the snapshot's.

**Clocks.** `monotonic`: the Authority's `process.hrtime` clock, polled by its own loop every 4 ms and before `snapshot`, `events` and `stop` replies. `reveal` does not poll: it reads the last processed tick. `replay` (TEST ONLY: test mode and the public vector chain only): a simulated clock the Authority advances itself one tick at a time, normally holding while a requested script is pending (a held reveal takes priority until its release tick) — the P8-4b-2 vector tests' pacing, so vectors A / B give their pinned digests. No command reads, sets or advances a clock.

**Fail closed.** Malformed frame: `fatal`, exit 67. More than 8 rejected commands, more than 8 queued commands or 1 MiB of unread replies: `fatal`, exit 68. Pipe closed or broken (the application exited, crashed or disconnected): exit 66. Unexpected error: exit 70. Each first halts the scheduler at once (owner stop; the active round is interrupted), terminates the worker (the chain is gone) and exits. The relay kills the Authority and ends `failed` on a malformed reply, an unexpected reply, a timeout, a sequence gap, a digest mismatch, `events-unavailable` (events dropped before it read them) or `fatal`; an Authority that exits ends it `lost`. Nothing is retried; there is no relaunch path, and a second `AuthorityRelay.launch()` in the same process is refused (`duplicate-instance`).

**Integrity (owner-approved Stage 1 expansion).** `server/src/authority` is a protected directory (`integrity.ts`, `engine-integrity.mjs`). Candidate manifest `b44264d28a3642047d68e0c7a4012825741163658a204685c0a0b1902e93c88a`: 40 → 44 files, + the four `server/src/authority/*.js`, changed `server/src/round/integrity.js`; the bundle `2d1e5bf8…` and the other 39 entries unchanged. **Installed** as the trusted manifest (owner-approved) and verified with `npm run integrity:verify`; no further regeneration authorized. Any later change to a protected output (comments included) makes `npm run build` and the compiled server tests fail closed until a new owner-approved manifest is installed.

**Security evidence (compiled build; `test/authority/authority-probe.cjs`, whose process plays the untrusted application).**

- Determinism: vectors A / B through the Authority give exactly the pinned digests `0218d4a2…` / `816b3408…`, the in-process scheduler's events and the independent vectors' outcomes; the relay's recomputed digest agrees.
- Secrecy: every byte received is a valid reply frame; in a replay that makes no `reveal` call, no chain link (round seed), vector seed or salt appears in hex, base64 or raw form; 64-hex values appear only as round ids, the chain id and event-log digests; no event is ahead of its reply's tick.
- Caller mutations: with `EventEmitter.prototype.emit`, `Promise.prototype.then` and `JSON.parse` patched after launch to capture and replace worker messages or scripts (the §18 residual's attack, 77.77× in process), nothing of the kind exists in the application process and the Authority plays the pinned vectors.
- Inspector: the application's own inspector sees no Authority worker or state; `process._debugProcess(<Authority pid>)` opens no inspector; inside, `node:inspector`, `child_process`, file writes and `new Function` are refused.
- `NODE_OPTIONS --require`, `NODE_PATH`, `NODE_DEBUG` set before launch never reach the Authority; launches without the fixed flags, with `--inspect`, `--require`, extra `NODE_*` variables, a wider read grant or production are refused with no byte sent.
- 16 malformed frames (and one mid-run) are fatal; invalid, unknown (`deliver`, `inspect`), argument-injected (a caller salt), duplicate-id and wrong-state commands are rejected without effect; a queue overflow is fatal.
- Authority killed (idle and with a request pending), application process killed, command pipe closed, dropped events, a skipped event and a tampered event (patched host): each fails closed as above; nothing restarts.

**Limits of same-OS-user child-process isolation (NOT addressed by Stage 1).** The Authority runs as the SAME OS user as the application. Code that controls the application process therefore has that user's full OS power outside the IPC interface: it can spawn its own Authority-like process, kill the Authority (denial of service, fail closed), modify the build, the trusted manifest or the Node executable before a launch (A-1: the self-checks vouch only for an unmodified build and runtime), read the Authority's memory with OS debugging APIs open to the same user, or inject code at launch through a mechanism checked only after the entry runs (a `--require` module the permission model lets load runs before the self-check refuses the launch). The permission model does not govern every resource (`--allow-worker` carries Node's own warning). The relay is untrusted code: it can misreport the Authority's events to the rest of its own process. What Stage 1 establishes is a separate JavaScript runtime: patches of the application's built-ins, modules, inspector or environment after (or, for `NODE_OPTIONS`, before) launch cannot reach the Authority's scheduler, worker or secrets through the IPC interface. A separate OS user (or container / host), launched by a supervisor the application cannot control, is required before any network activation (Stage 2, not authorized). SD-9 (delivery timing correlates with the next round's dive length) is unchanged and now also observable as IPC reply timing.

**Tests.** `test/authority/protocol.test.ts` (framing, canonical strictness, schemas, fatal / rejected classes, launch and environment rules, event-shape equality with `EVENT_FIELDS`), `boundaries.test.ts` (imports per side, no dynamic code, listener or file write, one fixed spawn, nothing reaches it), `authority.test.ts` with `authority-probe.cjs` (every scenario above, the real monotonic clock, integrity of the four files, startup isolation). Amended: `test/scheduler/isolation.test.ts` (exactly `host.ts` and `authority-main.ts` may import the scheduler) and the manifest-size and protected-directory assertions (40 → 44).

## 20. Offline post-round reveal (P8-4b-3, offline development only)

_Historical record: the trusted-manifest paragraph below describes P8-4b-3 as of its acceptance. Since 2026-11-30 the installed trusted manifest is `884e102b…` (46 files; P8-4c-1, §21), which replaced `072e17a6…`._ _Recorded 2026-12-01: P8-4b-3 was committed as `31a5fcd` and pushed; since P8-4c-2 Stage B (2026-12-01; uncommitted at acceptance, then committed as `32c13b4` and pushed) the installed trusted manifest is `02e0be24…` (§22)._

**Status.** Stage A (reveal), Stage A.1 (reveal corrections) and Stage B (manifest installation and E0 pin) are **ACCEPTED BY THE OWNER FOR OFFLINE LOCAL DEVELOPMENT ONLY** (2026-11-30). Not production-ready. PLAY MONEY ONLY. Not connected to the startup, HTTP routes, WebSocket gateway or live gameplay. Stage 2 and later milestones are not authorized. Record and open items: backend architecture §48.

The isolated Authority exposes `await relay.reveal(round)` over its existing pipes. Use a one-based index within the chain returned by `start`. The reply has exactly `round`, `status` and `record`. Only `revealed` carries a record. The other statuses are `not-ended`, `pending`, `expired` and `unavailable`.

For an eligible round ending at tick E, the scheduler requests the worker's next reveal before preparing round n+2. It publishes the verified record at E+60. A graceful halt can still release the last ended round. Worker loss or an immediate stop cancels outstanding disclosure. The Authority retains 1,024 released records in memory for the lifetime of the process.

Under the owner-approved RV-11 clarification, callers can request retained rounds in any order. The relay independently verifies chain metadata, expected salt and the seed's SHA-256 proof to the nearest locally authenticated earlier round it retains or the commitment from `start`. An expired predecessor does not invalidate that proof. Malformed or inconsistent records end the relay. A lookup reads the last processed tick. The monotonic timer and the replay driver own tick advancement.

**Failure policy.** If no verified record is held at E+60, the scheduler stops admitting (`reveal-deadline-missed`) and the active round may finish; a successful record that arrives later is discarded. A reveal that **fails** or does not verify halts at once (`reveal-failed`). This also applies to a failure that arrives after the deadline was already missed: **a late terminal reveal failure may interrupt the active round**, which then has no `round.ended` event and is never revealed. This fail-closed behaviour is intentional (owner decision, 2026-11-30, F-3). One worker loss is recorded as one `source.failed` event even when a reveal and a preparation are both pending (F-1).

A malformed reveal can invalidate a pending preparation at the same time. The scheduler checks the controller's terminal reveal fault before advancing time or handling either callback, so it reports `reveal-failed` regardless of which promise settles first.

The reveal changes protected outputs, so they need the trusted manifest `072e17a66629a9e8c7587ed1d8200e9f304d5be88a32de578fcd2855a3e802d1`, installed in P8-4b-3 Stage B with owner approval. It replaces the Stage 1 manifest `b44264d2…` of §19: still 44 files, nine `server/src/{authority,prep,scheduler}/*.js` entries changed, the bundle `2d1e5bf8…` unchanged. A build that differs from it fails closed. Any later change to a protected output (comments included) needs a new owner-approved manifest, and RV-15 couples that installation to the E0 manifest pin update. See the backend architecture §48 for the ratified decisions.

## 21. Offline synthetic betting, cashout timing and lag guard (P8-4c-1, offline development only)

_Historical record: this section describes P8-4c-1 as of its acceptance (2026-11-30). Recorded 2026-12-01: committed as `c19b3da` and pushed. Since P8-4c-2 Stage B (2026-12-01; uncommitted at acceptance, then committed as `32c13b4` and pushed) the installed trusted manifest is `02e0be24…` (46 files, §22), which replaced `884e102b…`; `lagStats()` is joined by the pull-only `lagAlerts(afterSeq)` diagnostic._

**Status.** Stage A (bet book, cashout timing, lag guard), Stage A.1 (tests and documentation only) and Stage B (manifest installation and E0 pin) are **ACCEPTED BY THE OWNER FOR OFFLINE LOCAL DEVELOPMENT ONLY** (2026-11-30). P8-4 as a whole is not complete. Not production-ready. PLAY MONEY ONLY: integer play-money stake units for simulation; no wallet, balance, ledger, persistence or settlement. Not reachable from the Authority protocol, the startup, HTTP routes, the WebSocket gateway or any network path. Owner decisions: OD-8 = L-0 (server monotonic receipt time only), C4/F1 = ALLOW (first-boundary cashout at 1.00×), OD-9 deferred (no bonus-pick change). Record: backend architecture §49.

`GlobalRoundScheduler.submit(command)` decides one synthetic `bet.place` / `bet.cashout` synchronously (`src/scheduler/bet-book.ts`, `src/scheduler/lag-guard.ts`):

- **Receipt.** The first thing `submit` does is one checked clock reading. A receipt in (T_{g−1}, T_g] belongs to boundary g. The core is caught up to g − 1 only, and the decision reads the public snapshot at g − 1.
- **bet.place** is accepted iff the command names the active round and that round is still `betting` at g − 1: receipts in (T_open, T_{open+300}].
- **bet.cashout** at dive boundary k = g − (open + 300) is accepted iff the round is `diving` at g − 1. It applies multiplier m_{k−1}, the snapshot's current sample. It therefore succeeds for k ≤ D, where D is the exit (crash or floor) dive tick, and is refused `not-diving` from k = D + 1 on. That refusal comes only after `round.crashed` / `round.impact` is public. k = 1 pays 1.00×, including in an instant-crash round, exactly as the Classic engine does. Equal boundaries give equal multipliers. A floor-round manual cashout, including at k = D, is never bonus-eligible.
- **Duplicates and invalid input.** A command is read once (accessors refused) and copied. `(player, requestId)` may be used once: a repeat is refused `duplicate-request`, and the id is consumed even when the first command is refused after the malformed / book checks. Rejections use fixed codes in a fixed order (bet-book.ts header). **This offline behaviour is not the future network / ledger idempotency contract** (backend architecture §20.1, P1-D8: a retry with the same id returns the original result). That contract is unchanged; production idempotent replay is separate future work (P8-10) and is not implemented here.
- **Lag guard (LG-1).** Every clock-driven catch-up with a tick due samples its tick lag (reading − instant of the oldest due tick). A sample above `lagThresholdMs` (option, default 250, 1 … 60,000) suspends `bet.place` for the next round to open, and for any round that catch-up opened. So a breach whose catch-up crosses a round's opening tick (round 1's opening at startup included) suspends that round **and** the next one: fail closed, ratified by the owner in Stage A.1 and tested through the compiled driver (`betting-lag-open`). Outcomes, accepted bets and cashouts are never affected. Every catch-up is bounded by one reading. Stale receipts stay refused (`receipt-stale`); `interrupted` bets get no void, refund or settlement policy (D10 / OD-11 open).
- `bets(round)`, `betStats()` and `lagStats()` are internal diagnostics for offline tests.

The two new modules are protected, so the build needs the trusted 46-file manifest `884e102bb51e0edef707cd07f6aa353fffba95905c1872561dc2865e6509e146`. Stage A produced it as a candidate; Stage A.1 changed tests and documentation only, so it stayed the same; Stage B installed it with owner approval, together with the E0 manifest pin (`MANIFEST_SHA256`, `MANIFEST_FILES` = 46). It replaces `072e17a6…` of §20: `bet-book.js` and `lag-guard.js` added, `scheduler.js` and `source.js` changed, the engine bundle `2d1e5bf8…` unchanged. A build that differs from it fails closed; any later change to a protected output (comments included) needs a new owner-approved manifest and the matching E0 pin update. Stage B verification: server Vitest 1,084 passed + 5 todo, 0 failed; root Vitest 2,693 passed, 0 failed (`--maxWorkers=6`); `tsc` and the scoped ESLint clean; vectors A / B unchanged. Tick-lag figures are provisional observations; D7 is **NOT VERIFIED**: the p99 < 10 ms requirement is unchanged, and the idle-loop p99 observed on this Windows host (≈ 15 – 16 ms, near the ≈ 15.6 ms timer quantum) does not meet it. Open items and the unmet P8-4 exit criteria: backend architecture §49 ("Open after acceptance").

_Until 2026-11-30 the paragraph above said that the candidate was not installed and that a build of this tree failed closed against the trusted `072e17a6…` until Stage B._

## 22. Lag alerts, live-record verification and the P8-4 benchmark (P8-4c-2, offline development only)

_Historical record: this section describes P8-4c-2 as of its acceptance (2026-12-01). Recorded 2026-12-01 (P8-4d-0): committed as `32c13b4f3db0dc14e2a104480dd124aa4ff9a553` and pushed to `origin/develop`; the "not committed and not pushed" wording below was true at acceptance. "D7" in this section means the P8-4 item-7 gate, for which P8-4d-0 proposes the name P8-4-PERF (§23)._

**Status.** Stage A and Stage A.1 are completed, independently audited and accepted; Stage B (manifest installation and E0 pin) is installed locally and **ACCEPTED BY THE OWNER FOR OFFLINE LOCAL DEVELOPMENT ONLY** (2026-12-01). **Stage B is not committed and not pushed.** P8-4 as a whole is not complete. Not production-ready. PLAY MONEY ONLY. Not reachable from the Authority protocol, the startup, HTTP routes, the WebSocket gateway or any network path. Record: backend architecture §50.

- **Lag alerts.** Every LG-1 breach (§21) records one `lag-alert` (`seq`, `lateTick`, `toTick`, `lagMs` rounded up to whole ms, `thresholdMs`, `suspendedFrom`, `suspendedTo`; public tick and round numbers only) in a bounded ring of 256 (`LAG_ALERT_CAPACITY`). `seq` keeps counting, so dropped entries show as a gap; `lagStats()` adds `alerts`, `alertsDropped` and `alertFailures`. The suspension is applied **before** the alert is recorded, and `alert()` never throws, so LG-1 stays fail closed if recording fails.
- **Access.** `GlobalRoundScheduler.lagAlerts(afterSeq)` is an internal, pull-only diagnostic for offline tests (an invalid cursor is refused `invalid-argument: invalid-seq`). Alerts are not events: no change to the public event log, its digest (vectors A / B unchanged), the Authority IPC protocol, the gateway, logs or metrics. Routing and metrics (backend architecture §23) are not implemented.
- **Live record = precompute.** Probe scenarios `record` (vectors A / B, compiled driver and real preparation worker, every tick to the chain-exhaustion halt, with boundary cashouts k = 1, D − 1, D, D + 1) and `record-dev` (1,000 real engine rounds of a fresh development chain, compiled core only) compare the whole public snapshot after every tick and the whole event log with an independent reference model. Test-only multiplier-series pins "AQDV-MS1" A `845da111…48e3` / B `72f2a424…d810` cover the per-tick dive multipliers, which the event digest does not contain. A failing `record-dev` run reports its public `chainId` and mismatches but **cannot be replayed** (its seeds are random and never disclosed). Coverage limits (no per-tick comparison across multi-tick catch-ups; tie path not in the gate; real-worker gate on the 8-round vectors only) are listed in backend architecture §50.
- **Benchmark.** `node scripts/bench-p8-4.mjs [--lag-seconds <s>] [--precompute-rounds <n>] [--out <file>] …` (from `server/`, after `npm run build`; see the file header for all options). Diagnostic only: built-ins only, no network, writes only with `--out`, changes no threshold, and refuses a build that does not match the trusted manifest. Precompute is measured on the main thread (not in the preparation worker or under scheduler load); tick lag uses an in-process model of the Authority host loop, not the isolated host process; idle only. On Windows the tick-lag p99 (≈ 15.7 ms) is bounded by the ≈ 15.6 ms timer quantum. **D7 is NOT VERIFIED** (p99 < 10 ms; needs the Linux run); **precompute < 50 ms is PROVISIONAL**.

The two changed protected modules need the trusted 46-file manifest `02e0be24d93fca52aa9a4d8815083311aca4ff9bd5e229fc210dcae68bfa959b`, installed in Stage B with owner approval together with the E0 pin (`MANIFEST_SHA256`; `MANIFEST_FILES` stays 46; the two-line E0 header comment was also updated, an owner-accepted documentation-only deviation). It replaces `884e102b…` of §21: only `lag-guard.js` and `scheduler.js` changed, the engine bundle `2d1e5bf8…` unchanged. A build that differs from it fails closed; any later change to a protected output (comments included) needs a new owner-approved manifest and the matching E0 pin update. Stage B verification (battery power; all 16 gates passed): server Vitest 1,092 passed, 0 failed, 5 todo; root Vitest 2,693 passed, 0 failed (`--maxWorkers=6`); build reproducible; Classic engine unchanged. Open items (D7, precompute, Stage 2, P8-5, D10 / OD-11, §20.1 idempotency, wallet / ledger, Linux / Node 22, operational monitoring): backend architecture §50 ("Open after acceptance").

## 23. P8-4 closeout decision record (P8-4d-0, documentation only)

**Status.** PROPOSED — OWNER APPROVAL PENDING. The owner accepted the P8-4 closeout readiness audit as a planning basis and authorized a documentation-only decision record (2026-12-01, baseline `32c13b4`). **No decision in it is ratified.** No code, test, manifest or E0 pin changed. **P8-4 is INCOMPLETE; Authority Stage 2 is OPEN; P8-5 is BLOCKED.** PLAY MONEY ONLY. Record: backend architecture §52.

- **Exit criteria.** Of the P8-4 exit criteria (backend architecture §29), two are not met: tick lag p99 < 10 ms idle is not verified, and the sign-off that the live record equals the precompute is pending. Precompute < 50 ms is provisional. The matrix is in §52.1.
- **Proposals.** PERF-1 (Linux x86-64, 2 vCPU, 4 GB RAM, Node.js ≥ 22.18.0 reference environment), PERF-2 (measure tick lag inside the Authority process; `scripts/bench-p8-4.mjs` stays supplementary), PERF-3 (worker end-to-end preparation latency under a representative scheduler load, not main-thread `prepareScript`), PERF-4 (targets unchanged), SCOPE-1 (OD-9 to P8-10), SCOPE-2 (D10 / OD-11 stays open), ALERT-1 (pull-only `lagAlerts` / `lagStats` are the offline P8-4 alert; monitoring to P8-13), LG-1 (keep the 250 ms default), NAMING-1 (D7 = P8-3a HMAC gate; the P8-4 item-7 gate becomes P8-4-PERF), GATE-1 (no live-record sign-off before the proposed coverage criteria pass).
- **Future packages, not authorized.** P8-4d-1 (Authority-placement diagnostics; a protected change with a new manifest and E0 pin) and P8-4d-2 (reference-environment run), each with entry criteria in §52.5.

## 24. PostgreSQL persistence and the fenced authority lease (P8-7, first increment, local development only)

Owner directive OD-18.8 (2026-12-03) authorized P8-7 on top of `e84ccae`. **UNCOMMITTED.** PLAY MONEY ONLY: no wallet, bet, ledger or settlement table exists. Loopback only. The protected engine, RNG, fairness, round, scheduler and Authority sources and the integrity manifest (`7dca2e58…`) are unchanged; `npm run build` still verifies.

- **Dependency.** `pg` 8.23.1 (runtime) and `@types/pg` 8.23.1 (dev), pinned exactly, as named in backend architecture §6. `test/boundaries.test.ts` allows `pg` as a runtime package.
- **Migration** `migrations/0001_p8_7_rounds_lease.sql`: `authority_lease`, `seed_chains` (public commitments only), `rounds`, `round_reveals`, `audit_log`. The database enforces four boundaries itself: F-1 every written row carries the current, unexpired lease epoch (`fence_epoch` trigger, SQLSTATE `AQ001`); F-2 round states only move forward along the scheduler's public lifecycle and `ended` / `interrupted` are terminal (`AQ004`); F-3 a reveal is accepted only for an `ended` round at the same chain position whose seed hashes to the record's link (`AQ005`); F-4 `round_reveals` and `audit_log` are append-only (`AQ002`). A chain commitment can be registered once only (`chain-reused`).
- **Runner** `src/persistence/migrate.ts`: plain SQL files in one transaction under an advisory lock; SHA-256 over LF-normalized text; a changed or missing applied migration is refused.
- **Lease** `src/persistence/lease.ts` (backend architecture §21.2 with the §34.9 G1 lock pattern and the §34.6 G4 publish gate): acquire = `SELECT … FOR UPDATE` + epoch + 1 + audit row; renew = non-key `UPDATE` every 1 s; fenced transactions start with `SELECT … FOR KEY SHARE` on the lease row, which a takeover's `FOR UPDATE` must wait for. Local self-fence deadline = send time of the last successful renewal + 3 s (TTL 5 s). `canPublish()` is checked synchronously before every publication; LOST is terminal. Pools set `idle_in_transaction_session_timeout`, so a paused process's open transaction is aborted by the server.
- **Rounds** `src/persistence/round-store.ts`: the scheduler's public events are applied exactly once per chain (`seed_chains.last_seq`). Recovery after acquisition marks earlier epochs' open rounds `interrupted` (`authority-failover`), marks `ended` rounds without a reveal as reveal `lost` (the old chain secret lived only in memory) and retires earlier chains, with one audit row each. Nothing is completed, voided, refunded, resumed or revealed by recovery (OD-11 stays open).
- **Publishing** `src/persistence/fenced-source.ts`: a `SpectateSource` between the Authority relay and the unchanged M1 broadcaster; each event batch is durable before it is returned for broadcast; `gateFrames` drops any frame once the lease cannot publish. `src/persistence/history.ts` reads the public history.
- **Harness** `dev/authority-pg-dev.cjs` (`AQUADIVE_DATABASE_URL`, loopback only): standby → acquire → recover → launch THE Authority → record the chain → publish; self-fence exit 5. `/dev/spectate`, `/dev/rounds`, `/dev/lease`. The server's startup (`main.ts` / `app.ts`) still reaches neither the Authority nor the P8-7 round and lease state; since the P8-8 runtime identity integration (§25) it opens the identity database only when `AQUADIVE_IDENTITY_ENABLED=true`.
- **Tests** (`AQUADIVE_PG_TEST_URL`, a loopback superuser URL; skipped otherwise): `test/persistence/lease.test.ts` (12), `round-store.test.ts` (5), `authority-e2e.test.ts` (1, real Authority processes: pause past the TTL → takeover with no publication after waking; hard kill → recovery).
- **File-scope deviation.** The lease lives in `src/persistence/lease.ts`, not `src/round/lease.ts` (backend architecture §29): `src/round/` is a protected manifest directory, and a new file there would need a manifest regeneration.
- **Open in P8-7 after the first increment** (what OD-18.9 closed and what stays open: §24.1). Planned-deploy drain (§21.5: finish the round, then release; a planned stop now interrupts the open round); durable encrypted chain secrets (OD-4 KMS), so reveals of a failed authority's ended rounds are `lost`; the two database roles (`aquadive_app` / `aquadive_migrate`); `/health/ready` lease state and the §23 metrics; the round-insert target (< 5 ms; measured p99 13.3 ms through the WSL2 port relay); a bound on forward database-clock steps (a step larger than TTL − fence window lets a standby acquire inside the old holder's local window: writes stay fenced, broadcasts would not); P8-11 chaos (database partition, failure in every phase).

### 24.1 P8-7 hardening (OD-18.9, local development only)

Owner directive OD-18.9 (2026-12-03) accepted the first increment as PARTIAL, approved `pg@8.23.1` (exact pin) and `src/persistence/` as the location, and authorized continued implementation. **UNCOMMITTED.** PLAY MONEY ONLY; loopback only. Protected engine, RNG, fairness, round, scheduler and Authority sources, the Authority protocol (v3), the integrity manifest (`7dca2e58…`) and the E0 pins are unchanged. No root `src/` file changed.

- **Clock-independent takeover** (migration `0002_p8_7_lease_observation.sql`, `lease.ts`). The first increment let a standby acquire once the DATABASE clock said `expires_at < now()`; a forward step of that clock shortened the lease in real time while the holder's publish gate ran on its monotonic clock (split-brain broadcasting; writes stayed fenced). Now every acquisition and renewal increments `authority_lease.renewals`, and a standby takes over only after it has SEEN the same `(epoch, renewals)` for a full TTL on its own monotonic clock (or after an explicit release, `expires_at = '-infinity'`). The holder sent the renewal that produced that version before the standby read it, so its self-fence deadline lies at least TTL − fence (2 s) before any takeover, whatever the database clock does. The database clock still bounds renewals and fenced writes, where a forward step only makes the holder fail closed. The holder also keeps its deadline on the WALL clock (whichever passes first: `clock-discontinuity`), which covers a suspended host whose monotonic clock stood still; a wall clock stepped back changes nothing. Renewals count database-clock steps ≥ 1 s (diagnostics only). Cost: a fresh standby waits one TTL after first sight (crash takeover ≈ last renewal + TTL + one poll, as before).
- **Planned drain** (`drain.ts`, harness). Backend architecture §21.5. On SIGINT / SIGTERM, stdin end (`--stop-on-stdin-end 1`) or the debug command `drain`: readiness `draining` (no new spectator; existing ones keep receiving) → wait, bounded by `--drain-max-ms` (45 s, above the longest round), until the round open at the drain request has ENDED and no round of the chain has a deferred reveal → the Authority's immediate `stop` → wait, bounded by `--drain-halt-ms` (5 s), until `scheduler.halted` is durable → close spectators (1001) → shut the Authority down → **release** the lease (the standby acquires at its next poll, no TTL wait). Audit rows `authority.drain-started` / `authority.drain-finished` / `authority.released {planned, drain}`. A second signal stops at once; a timeout stops anyway (`timeout`); a lost lease ends the drain without a release (`lost`). **Limit:** the scheduler opens round n + 1 on round n's end tick (zero gap) and releases round n's reveal 60 ticks later, and Authority protocol v3 has no graceful "finish this round, open no other" command, so the round opened on the target's end tick is interrupted in its betting phase (`owner-stopped`; play money: no bet exists). Zero interrupted rounds needs a protected Authority / scheduler / protocol change (a `drain` op that begins the core's graceful halting after the active round): **not authorized here**.
- **Least-privilege roles** (migration `0003_p8_7_roles.sql`, `roles.ts`, `dev/pg-roles-dev.cjs`). `aquadive_migrator` owns the schema and runs migrations; `aquadive_app` is the Authority's runtime role: `SELECT`/`INSERT` on the five tables, `UPDATE` only on the columns that move, `SELECT` on `schema_migrations`; no `DELETE`, `TRUNCATE`, DDL, `REFERENCES`, `TRIGGER` or ownership, so it cannot drop, disable or replace the F-1 … F-4 triggers; `aquadive_reader` reads `rounds`, `round_reveals`, `seed_chains` only (no lease, audit or migration table; `default_transaction_read_only`). PUBLIC loses `CONNECT`, `TEMPORARY` and `CREATE`. All three: `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, connection limits, role-level timeouts. The bootstrap is an administrator tool (passwords from the environment, never argv or output; `log_statement` must stay `none` while it runs). The harness now requires `AQUADIVE_DATABASE_URL` = `aquadive_app` and REFUSES (exit 2) a superuser, a table owner or any role with delete / truncate / DDL rights (`assertLeastPrivilege`); `--migrate 1` takes `AQUADIVE_MIGRATION_DATABASE_URL` (`aquadive_migrator`). A database migrated by the first increment as a superuser keeps superuser-owned tables: recreate it (development data only) or apply 0002 … 0004 as that superuser.
- **Readiness and metrics** (`readiness.ts`, `metrics.ts`, `ops/readiness.ts`, `http/health.ts`). Backend architecture §23.4. `Readiness` takes an optional gate (installed once, never loosened); without one the P8-2 behaviour is unchanged. The persistence gate checks every 1 s: database reachable, applied migrations equal the expected files by version AND checksum, lease state; a check older than 3 s counts as unknown. `/health/ready`: `ready` (200; authority), `standby` (200; healthy, not the authority — refuses spectators), `not-ready` / `draining` (503). Bodies stay `{status}` only. `/dev/metrics` (harness, loopback): Prometheus text with lease state / lost reason / epoch / remaining self-fence time, renewal and fenced-transaction counters and latency quantiles, database-clock steps, readiness, migrations current, events persisted, reveals stored / lost / pending, drain state. Closed label sets; no holder id, host name, URL, password, query text or secret (asserted in the tests).
- **Round persistence latency** (`round-store.ts`, `lease.ts fencedScript`, migration `0004_p8_7_single_trip.sql`). The multi-round-trip path went from 6 to 3 round trips (BEGIN + fence check + chain-row lock in one message; the cursor update travels with COMMIT). Once a chain's cursor is known, a batch is sent as ONE fenced message: `BEGIN; fence assert (FOR KEY SHARE, AQ001); cursor check-and-advance; one statement per event with its row check; COMMIT`. Checks the multi-trip path makes in TypeScript are made in SQL by `aquadive_assert` (`AQ006`); any miss (moved cursor, replay, unexpected event) rolls the whole message back and the batch repeats on the multi-trip path, which stays authoritative. Statements are built only from strictly validated literals (64-hex ids, integers, finite numbers' text, closed words; anything containing `'`, `\`, `;` or NUL is refused). Same tables, triggers, fencing and durability (`fsync` and `synchronous_commit` on; the benchmark refuses to run otherwise). A test proves both paths write identical rows and audit entries for every event type and batch shape.
- **Measurements** (AMD Ryzen 5 5500U laptop, AC power, PostgreSQL 16.15 in WSL2 Ubuntu 24.04 on the WSL2 virtual disk, Node.js 24.21.0, role `aquadive_app`, 2,000 interleaved samples after 200 warm-up, p50 / p99 ms). Representative = Linux Node inside WSL2 on loopback (no relay); the Windows column adds the WSL2 localhost relay:

  | measure                                                | Linux loopback  | Windows → WSL2 relay |
  | ------------------------------------------------------ | --------------- | -------------------- |
  | `SELECT 1` (one round trip)                            | 0.46 / 0.92     | 0.76 / 1.39          |
  | one durable autocommit INSERT (round trip + WAL flush) | 2.15 / 3.22     | 2.32 / 3.73          |
  | lease renewal (target p99 < 10 ms)                     | 2.50 / 3.76     | 2.58 / 3.95          |
  | **fenced round insert, one-trip path (target < 5 ms)** | **3.04 / 4.74** | **3.11 / 4.69**      |
  | fenced round state update, one-trip path               | 3.21 / 4.91     | 3.26 / 4.98          |
  | fenced round insert, multi-trip path (3 round trips)   | 4.01 / 5.91     | 4.74 / 7.32          |
  | first-increment statement sequence (6 round trips)     | 4.69 / 7.32     | 6.49 / 10.86         |

  A repeat run (same conditions) gave fenced-insert p99 5.70 ms (Linux loopback) / 4.71 ms (relay), with the bare durable commit itself at p99 4.33 ms: the < 5 ms target is **approached, not reliably met** on this disk. The WAL flush on the WSL2 virtual disk (≈ 1.7 ms) dominates, not the relay (≈ 0.3 ms per round trip at p50). The first increment's 13.3 ms p99 was measured as a superuser through the relay. Maxima reach 8 – 45 ms (scheduler / disk stalls). **Not a reference-environment result** (PERF-1 proposes Linux x86-64, 2 vCPU, 4 GB): repeat there before any claim. Tool and raw results: `Desktop\AQUADIVE-EVIDENCE\p8-7-od18-9`.

- **Database-clock simulation in tests.** The cluster clock cannot be stepped without root, so the clock tests give their database `clockjump.now()` (= `pg_catalog.now()` + an offset) ahead of `pg_catalog` in the database's `search_path`: every session and trigger of that database sees the stepped clock.
- **Tests** (real PostgreSQL; `AQUADIVE_PG_TEST_URL`; every keeper connects as `aquadive_app`; the helper bootstraps the roles once per cluster with HMAC-derived passwords and a test-only connection limit): `lease.test.ts` (12, updated for observed takeover; a polling standby never takes over a renewing holder), `round-store.test.ts` (5), `hardening.test.ts` (15: forward / backward database-clock steps, clock-step diagnostics, host suspend, wall clock stepped back, role privileges and an exact privilege allowlist, readiness / health / metrics, drain completed / timeout / lost), `single-trip.test.ts` (5: equivalence, replay and stale-cursor fallback, mismatch rollback, ordering against an in-flight takeover, stale epoch), `authority-e2e.test.ts` (1, extended: standby readiness, metrics without secrets, real drain with immediate hand-over). Mutation check: 8 / 8 mutants killed.
- **OD-4 — the minimal decision for durable encrypted chain secrets (NOT decided; nothing implemented).** Today the chain secret exists only inside the isolated Authority process (protected `fairness/chain-vault`); after a failover the old chain is retired and the reveals of its ended rounds are marked `lost` — never invented. To store them durably the owner must decide exactly four things: **(K1) key custody** — which key-encryption key wraps the per-chain data key (a named managed KMS / HSM key, or an explicitly development-only local key accepted as non-production); **(K2) scope** — whether a recovered secret may only release the reveals of rounds that already ENDED under the failed epoch, with the chain staying retired (recommended), or may also continue the chain (not recommended: §21.4 / C5 selective-voiding exposure); **(K3) the protected change** — authorization for an Authority protocol v4 operation that exports the WRAPPED secret at chain commitment and a reveal-only import after failover (a new integrity manifest and E0 pin; the plaintext never leaves the Authority, and the `aquadive_reader` role is never granted the secret table); **(K4) retention** — destroy the wrapped secret once the chain is retired and every one of its ended rounds is revealed or lost. Until then the current behaviour stands.
- **Residuals.** (R-1) A virtual machine paused with BOTH clocks frozen and no clock resync on resume could publish for up to the fence window (2 s) after resuming; hypervisor clock synchronization is required (standard for KVM / Hyper-V guests). (R-2) Drain interrupts the round opened on the target's end tick (above). (R-3) Latency is measured on a laptop's WSL2 virtual disk only. (R-4) Chain secrets: OD-4 above. (R-5) P8-11 chaos (database partition, failure in every phase) is not done.

### 24.2 P8-7 final safety closure: protected drain and publication fencing (OD-18.10, local development only)

Owner directive OD-18.10 (2026-12-03) approved a controlled implementation, first implemented and verified in an isolated copy (`Desktop\AQUADIVE-EVIDENCE\p8-7-od18-10`). **OD-18.11 Stage B (2026-12-03, accepted by the owner in OD-18.12) integrated it into the main development repository:** the 25 files were copied unchanged, the candidate manifest `1380a2b0…` is installed as the trusted manifest and the E0 pin was updated (evidence `Desktop\AQUADIVE-EVIDENCE\p8-7-od18-11`). P8-7 production readiness remains PARTIAL. PLAY MONEY ONLY; loopback only. Engine math, RNG, economics, fairness and round semantics are unchanged; the engine bundle (`2d1e5bf8…`) is byte-identical.

- **Protected change (minimal, Decision 3).** `scheduler/events.ts` (`HaltReason` + `owner-drained`), `scheduler/core.ts` (`drain()`), `scheduler/scheduler.ts` (`drain()`), `authority/protocol.ts` (**IPC v4**: one new operation `drain`, no arguments, result `{state}`; any other version, v3 included, is fatal), `authority/host.ts` (dispatch), `authority/launcher.ts` (`AuthorityRelay.drain()`). The integrity **candidate** is `1380a2b0…` (46 files; 5 compiled files change: host, launcher, protocol, core, scheduler); it was reproduced identically by four independent builds and the previous trusted manifest `7dca2e58…` refused the new build, as it must. Since OD-18.11 Stage B, `1380a2b0…` is the **installed** trusted manifest (`integrity/engine-manifest.json`) and the E0 pin (`MANIFEST_SHA256` in `test/classic/bundle-baseline.test.ts`) matches it.
- **Drain semantics (Decision 1).** `drain` begins the core's existing graceful halt (`#beginHalting("owner-drained")`): no further round is admitted, an already admitted but NOT yet opened round is discarded (`not-opened`: no betting window was ever shown), the open round runs to its end, and the scheduler halts ON that end tick, before the next round opens. Reveals of every ended round are still released at E + 60 and verified. Repeated drains change nothing (one `scheduler.halting`, one `scheduler.halted`); a drain while halting for another reason, or after the halt, is a no-op; before `start` it is refused (`not-started`). `DrainController` (`persistence/drain.ts`) sends the drain, waits (bounded, `--drain-max-ms` 45 s) until `scheduler.halted` is durable, no round is open and no reveal is deferred, then reports `completed`; on timeout or refusal it falls back to the immediate `stop` (`timeout` / `failed`, fail closed); a lost lease reports `lost` and never releases. Only `completed` with a durable halt releases the lease (`authority.released {planned, drain}`), after the publication gate is closed; the standby acquires at its next poll. Crash recovery is unchanged.
- **Publication gate (Decision 2, `persistence/publication-gate.ts`).** Sits at the actual output boundary: the M1 broadcaster's listener only queues; a frame reaches a socket only after a lease confirmation (`LeaseKeeper.confirm`, a fenced UPDATE that bumps `renewals`) that was SENT AFTER the frame was queued, whose reply arrived within `fenceAfterMs`, with `canPublish()` re-checked synchronously before every frame. A refused or failed confirmation, a late reply, a lost lease, a clock discontinuity or a queue overflow revokes the gate for good: queued frames are dropped and the sockets are destroyed (bytes still buffered in the process are discarded). **Linearization point:** the PostgreSQL COMMIT of the frame's confirmation. A standby takes over only after an explicit release (which follows the gate's close) or after seeing the same `(epoch, renewals)` for a TTL on its own monotonic clock, i.e. more than TTL after that commit; the frame is written within `fenceAfterMs` of the confirmation's send. Strict transaction fencing (`FOR KEY SHARE` + trigger `AQ001`) is unchanged.
- **Clock discontinuity.** `LeaseKeeper` compares the advance of the wall and monotonic clocks at every check; a difference ≥ `discontinuityMs` (1 s) ends the lease (`clock-discontinuity`), so neither clock alone decides leadership. **Observed on this laptop's WSL2 VM:** the guest monotonic clock runs ≈ 8 % fast (40.2 s against 37.1 s host time) and the guest wall clock is stepped back ≈ 3 s every ≈ 30 s; an Authority there fails closed at the first step. Windows showed no step (≤ 5 ms in 90 s).
- **Verified implementation properties** (isolated copy; Windows 11, Node 24.21.0, PostgreSQL 16.15 in WSL2): core drain at every tick of a 2-round span, including E − 1 and E (no opened round interrupted, halt on the end tick, the next round never opens); real Authority process over IPC v4 (monotonic and replay clocks, repeated drains, malformed / early / v3 frames); real-PostgreSQL gate races (takeover with the row lock held, database down, a real event-loop stall, frozen clocks with a takeover); real-Authority failover e2e (drain → `completed`, 0 interrupted, 0 lost reveals, release hand-over, every epoch-3 write ordered before epoch 4); **OS-level freeze** of a real harness (`NtSuspendProcess`) 4 / 4: a 0.4 s freeze survived, a 9 s freeze → standby takes over during it, the frozen holder resumes, publishes 0 frames and self-fences (exit 5), no late epoch-1 write.
- **Assumptions requiring operating-system or infrastructure controls (not provable in-process).** (A-1) A hypervisor pause that freezes the guest's monotonic AND wall clocks together for longer than TTL − fenceAfter inside one synchronous turn is not detectable by the process; hypervisor clock resynchronization on resume is required. (A-2) Clock RATE: each host's monotonic clock must run within (TTL − fenceAfter) / TTL (40 % at the defaults) of real time; the standby's TTL observation uses it. The WSL2 VM above (8 %) is within that bound but is not an acceptable production host (it fails closed). (A-3) PostgreSQL itself is single-primary with synchronous durability; failover of the database is out of scope. (A-4) Kernel socket buffers: bytes already handed to the kernel before a revocation are delivered; the gate guarantees only that nothing is handed over after it.
- **KMS — minimal security contract (Decision 4; nothing implemented).** Until separately authorized: no secret export or import, no plaintext key persistence, no development "KMS", no KMS operation in the Authority protocol. Reveals of a failed authority's ended rounds stay `lost` and its chain stays retired. Any future design must meet: (K-1) the chain secret is wrapped by a key held in a managed KMS / HSM, never by a key on the application host; (K-2) the plaintext never leaves the isolated Authority process and is never logged or persisted; (K-3) a recovered secret may only release the reveals of rounds that ENDED under the failed epoch — a recovered chain never resumes; (K-4) every wrap, unwrap and destruction is audited; the wrapped secret is destroyed when the chain is retired and fully revealed or lost; (K-5) the change is a protected change with its own manifest and E0 checkpoint.
- **Persistence latency (Decision 5).** Unchanged hot path; 9 controlled runs (3 × Windows → WSL2 relay with the unchanged OD-18.9 benchmark, 3 + 3 Linux loopback with a bench-only copy whose sole change relaxes `discontinuityMs` because of the WSL2 clock above), 2,000 interleaved samples each, `fsync` and `synchronous_commit` on, role `aquadive_app`, laptop **on battery**: fenced one-trip round insert p99 **5.75 – 6.19 ms** (p50 4.19 – 4.45); durable autocommit (commit floor) p99 4.24 – 4.63 ms; at p50 the WAL flush is 2.1 – 2.3 ms and the fenced statements and triggers above the commit 1.2 – 1.3 ms; 0 fallbacks. **The < 5 ms target is not met on this hardware**; the commit floor alone is ≈ 4.4 ms at p99. Formal qualification is **OPEN** (no reference Linux host).

## 25. Player identity: guest sessions, WebSocket tickets and `auth.resume` (P8-8, local development only)

Owner directive OD-18.14 (2026-12-03) authorized P8-8 development on `fcdc165`; OD-18.15 (2026-12-07) approved option A (a narrow draft-protocol amendment) and the WebSocket wiring. **Status: PARTIAL, uncommitted.** OD-18.18 (2026-12-07 – 12-08) then implemented, locally and uncommitted: S-2 (database INSERT and UPDATE guards, column-scoped INSERT grants and the 168-hour session cap; see Database rules), S-3 (logout), S-4 (address keying), S-5 (limiter capacity; conditionally accepted for play-money local development only, not as a production security acceptance) and N-1 (sweep-failure logging). **No PostgreSQL test has been run against the current implementation.** The earlier Linux PostgreSQL results (OD-18.14 – OD-18.16) tested the pre-OD-18.18 bytes, including an earlier migration 0005, and are not evidence for the current ones. PostgreSQL qualification is pending on the Linux host. The runtime identity integration in `main.ts` (owner directive of 2026-12-08; see Runtime below) is implemented for local development, uncommitted and disabled by default; its real PostgreSQL qualification is **NOT RUN**, and there is no production activation or final acceptance. PLAY MONEY ONLY; loopback only; no new dependency; no engine, RNG, fairness, scheduler, Authority, manifest or E0 change. The only protocol change is the OD-18.15 `auth.ok` amendment (`src/protocol/README.md` §21). The integrity manifest `1380a2b0…` is unchanged and verifies.

- **Scope implemented (docs/09 §9.2–§9.5, §19.2).** Guest accounts only (I-1, `kind = 'guest'`): the one method common to every OD-13 option that needs no external provider. **OD-13 is NOT decided**; OAuth (I-3), password (I-2) and operator (I-4) are not built. Migration `0005_p8_8_identity.sql` (`players`, `sessions`, `ws_tickets`); `src/identity/` (`IdentityPort`, `IdentityService`, tokens, cookie, limits, socket bindings); `src/persistence/identity-store.ts` (the only `pg` user); routes `src/http/auth.ts` and `src/http/ws-ticket.ts`, registered **only** when `buildApp(config, { identity })` receives an `IdentityService`, which is then also handed to the gateway (`auth.resume`). The default app and the spectator mode are unchanged; without an identity service the gateway behaves exactly as in P8-2 (`auth.resume` → `server-busy`). `main.ts` passes one only when identity is enabled (Runtime below).
- **Runtime (`main.ts`, `src/identity-runtime.ts`; owner directive 2026-12-08; local development only).** Disabled by default: without `AQUADIVE_IDENTITY_ENABLED=true` the executable builds exactly `buildApp(config)`. `config.ts` `parseIdentityConfig` (separate from `ServerConfig`, so the URL never reaches the gateway) refuses `AQUADIVE_IDENTITY_DATABASE_URL` without the switch, and the switch with `NODE_ENV=production`, a non-loopback `AQUADIVE_SERVER_HOST` or no URL. The URL must be a loopback `postgres://` URL (`persistence/db.ts`) of a least-privilege role; it is distinct from the harness's `AQUADIVE_DATABASE_URL` and is never logged. Startup fails closed, checking in order: `migrations-directory`, `database-url`, `database` (reachable within the 5 s timeouts), `migrations` (`schema_migrations` equals the server's migration files by version and checksum; never applied here) and `role` (since §31: role R1 `aquadive_identity` itself, BEFORE `migrations`, then role R2, the exact 0009 privileges). On failure the process exits with code 1 and one JSON line `identity startup failed` naming the stage and a value-free detail, and never listens. The runtime owns its pool (max 4, `application_name` `aquadive-identity`); the app's `onClose` hook stops the sweep, then ends the pool. **Not decided and not built:** `/health/ready` does not include the identity database; with the default empty `AQUADIVE_WS_ALLOWED_ORIGINS` every identity POST is refused with 403; there is no standalone migration command (only `dev/authority-pg-dev.cjs` and the test helpers migrate); a separate identity role (S-1) is adopted by §31 (`aquadive_identity`; no `aquadive_app` fallback). Real role enforcement and connection cleanup are not qualified on PostgreSQL.
- **Routes.** `POST /auth/guest` → 201 `{player:{id}}` + cookie (409 if a live session is presented, 429 at the per-address limit); `GET /auth/session` → 200 `{player:{id,kind}}` / 401; `POST /auth/logout` → 204 and the cookie cleared only once no live session stands behind it (revoked now, already revoked, unknown, or no cookie), closing a revoked session's bound sockets with 4003; 400 for an unreadable cookie, 429 past the logout budget and 503 on a store failure, all three keeping the cookie (OD-18.18 S-3: logout revokes by token digest in one statement, is exempt from the failure lockout and never touches `last_seen_at`); `POST /ws-ticket` → 200 `{ticket, expiresInMs: 30000}` / 401 / 429. Every identity route refuses a query string and a request body (400). POST routes are CSRF-protected: `Origin` must equal a configured origin exactly (the WebSocket allow-list) and `Sec-Fetch-Site` must not be `cross-site` (403). Every authentication failure has the same body (`401 {"error":"unauthorized"}`).
- **Credentials.** 256-bit CSPRNG secrets (43 base64url characters), stored only as SHA-256 digests. Cookie `__Host-aqd_session=…; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`; exactly one well-formed copy counts (duplicates = no session). Session: 24 h idle, 7 d absolute; ticket: 30 s, single use. All validity checks run inside one SQL statement against the database clock. Tokens never appear in URLs, response bodies or logs.
- **Database rules (migration 0005; three kinds of refusal, told apart by SQLSTATE).** No IP address, user agent, e-mail or money column is stored. Identity writes are not lease-fenced (identity is not round state); the P8-7 lease, fencing and triggers are unchanged.
  - **Guard triggers → `AQ020`.** The three guards run `BEFORE INSERT OR UPDATE` and bind every role that cannot disable triggers (the table owner and a superuser can). I-1: a session's id, player, token digest, creation and absolute expiry never change. I-2: revocation is one-way. I-3: `last_seen_at` never moves back. I-4: a ticket's `used_at` goes NULL → value once and nothing else on a ticket changes, so even a ticket UPDATE that changes nothing is refused. I-6: a player's id, tenant, kind and creation never change. I-7 (OD-18.18 S-2): rows are born trusted. Only `kind = 'guest'` players are inserted (OD-13). `created_at`, and a session's first `last_seen_at`, must equal the inserting transaction's database time `now()`. No session is born revoked and no ticket is born used. I-8 (S-2): a moving timestamp takes the database time. A changed `last_seen_at`, a newly set `revoked_at` and a newly set `used_at` must equal `now()`. An unchanged value always passes, so a no-op session update and `GREATEST(last_seen_at, now())` after a database clock step back succeed.
  - **CHECK constraints → `23514`.** The lifetime caps (I-5): a ticket's `expires_at` lies in (`created_at`, `created_at` + 30 s], a session's in (`created_at`, `created_at` + `interval '168 hours'`]. 168 hours is an absolute 604,800 s, the duration the service writes; the earlier calendar `interval '7 days'` depended on the session TimeZone and changed length across DST (OD-18.18 S-2 DST correction). The row-shape rules are CHECKs too: for example, a guest has no `external_ref`, `revoked_at` and `revoked_reason` are set together, and digests are 32 bytes. A row that breaks both a guard and a CHECK reports `AQ020`, because BEFORE triggers run first.
  - **Privileges → `42501`.** _(Update 2026-12-27: this describes `0005`. Since migration `0010`, §33, only `aquadive_identity` holds these privileges and `aquadive_app` holds none of them.)_ `aquadive_app` may SELECT the three tables. It may INSERT only the columns the application supplies: `players (id, kind)`, `sessions (id, player_id, token_hash, expires_at)` and `ws_tickets (ticket_hash, session_id, expires_at)`. Every other column takes its default; naming one (for example `created_at`, `last_seen_at`, `revoked_at`, `used_at`, `status`, `tenant_id` or `external_ref`) is refused before any trigger runs. It may UPDATE only `sessions (last_seen_at, revoked_at, revoked_reason)` and `ws_tickets (used_at)`; it has no UPDATE on `players` and no DELETE, TRUNCATE or DDL, so it cannot disable, drop or replace the guards, and it cannot set `session_replication_role`. `aquadive_reader` and PUBLIC get nothing.
- **Limits (in memory, reset on restart, docs/09 §9.5).** `/ws-ticket` 10 / min per session (approved). **PROVISIONAL — not owner-approved policy, not in the approved table:** guest creation 5 / 10 min per address; 20 failed credentials / min per address, after which every credential from that address is refused (HTTP 429; on the socket `error rate-limited` + close 4008) for the window, except that logout can still revoke the presented session; 10 logout statements / min per address (S-3). Failed `auth.resume` tickets and logouts of an unknown token count against the same per-address failure limit. All three are `IdentityService` options, to be confirmed or replaced by the owner after load tests (§9.5). "Per address" means per `addressKey()` of the socket's peer address (OD-18.18 S-4, `identity/address-key.ts`; no forwarded header is trusted): an IPv4 address, an IPv4-mapped IPv6 address as its IPv4, any other IPv6 address by its /64, and every malformed value under one shared key. Each limiter holds at most 100,000 keys (OD-18.18 S-5, `identity/limits.ts`). When it is full, expired counters are pruned first. Next, the oldest counter still below its limit is evicted into a fixed, secret-keyed table of 131,072 shadow slots, which keeps its count and window end: a key without a counter starts from its slot, so eviction never restarts a window, though keys that share a slot also share its restriction. A counter at its limit is never evicted. If every counter is at its limit, new keys are refused (fail closed), and a failure that happens anyway is still counted in its slot.
- **Revocation.** `SessionBindings` closes a session's bound connections with 4003 at once on a same-process revocation; a 500 ms sweep closes connections whose session was revoked by another process, expired, went idle or whose player was disabled (measured < 1 s). A sweep whose store query fails (database unreachable, statement timeout) closes nothing and is never silent (OD-18.18 N-1, R-10): every failure is counted (`SessionBindings.sweepFailures`) and logged at error level as `identity session sweep failed` with the error's name and the running count only (never its message); the timer keeps running, and the first sweep that succeeds again closes what ended meanwhile. While sweeps fail, sessions ended by another process, by expiry or by idleness therefore stay connected; whether to close bound connections after repeated failures is not decided.
- **Privileged commands fail closed (R-10, P8-9 entry gate; committed locally in 1ccccea, not pushed).** `SessionBindings.eligibility()` answers "eligible" only while the sweep runs (`start()` and no `stop()`; a stop forgets every verification), the connection is still bound, and its session was verified live by the store within `verificationFreshnessMs` (default 2,000 ms, **provisional**; at least two sweep intervals, at most 30 s) on BOTH the monotonic and the wall clock (a suspended host or a wall step in either direction fails closed). A verification is stamped BEFORE its statement is sent: the ticket redemption, or a successful sweep for the sessions it covered and found live. A failed, pending, stopped or late sweep refreshes nothing, an answer naming sessions it was not asked about proves nothing for them, and a newer verification is never replaced by an older one that answers later. Only one sweep query is ever in flight; one pending past the freshness bound is logged once (`identity session sweep overdue`, `SweepOverdueError`, `SessionBindings.overdueSweeps`). The gateway's one entry point for privileged commands (`request-policy.ts` `PRIVILEGE`: `bet.place`, `bet.cashout`, `bonus.pick`; exhaustive, so a new request type must be classified) is `GatewayConnection.onPrivilegedCommand`, which runs the guard `authorizePrivileged()` first; a future handler (P8-9 / P8-10) may only run on its `ok`, with the player it returns. No such handler exists: the answers are unchanged (anonymous `auth-required`, authenticated `server-busy`), and an authenticated refusal because the session is not verified is logged at info level with its reason. No socket is closed for staleness. **Not done:** not qualified on PostgreSQL.
- **Sweep query timeout (R-10 D2; local, uncommitted).** `PgIdentityStore.liveSessions`, the sweep's query, carries a client-side bound (`liveSessionsTimeoutMs`, default 1,500 ms, **provisional**, independent of the 2,000 ms freshness bound) passed to pg@8.23.1 as `query_timeout`; no other statement has one. On timeout the query rejects (`Query read timeout`), so the sweep counts an ordinary failure (`sweepFailures`, `identity session sweep failed`) and refreshes nothing; the driver discards any late answer, and pg-pool releases the client with the error, which removes it from the pool and destroys its socket (the connection is never reused; the slot is free at once). `SessionBindings` never races a query against a timer: one sweep stays in flight until the store settles it. Nothing is cancelled on the server: the statement is expected to end when the backend notices the closed socket or at the unchanged `statement_timeout` / `lock_timeout` (5 s / 2 s). From that, ceil(5,000 / 1,500) = 4 orphaned sweep statements at once is a theoretical **estimate**, NOT a proven or verified maximum: what the backend does with an orphaned statement has not been observed, and the estimate still requires real PostgreSQL qualification. Waiting for a pool client is bounded separately by `connectionTimeoutMillis` (5 s), so one sweep can wait up to 6.5 s in all. Runtime `close()` with a hung sweep pending now completes within the bound instead of waiting on the server. `test/identity/sweep-timeout.test.ts` drives the real driver and pool against a fake wire-protocol server on loopback: NOT PostgreSQL evidence.
- **WebSocket authentication (OD-18.15).** After `welcome`, `auth.resume { ticket }` redeems the ticket once (`IdentityService.redeemTicket`), binds the connection to the session and answers `auth.ok { playerId }` (the amended draft protocol; no `player`, so no wallet state is sent or invented before P8-9). The connection's `identity` (`PlayerContext`: player id, tenant, kind) is frozen and never changes. Answers (`src/gateway/connection.ts`):

  | Case                                                                                                                                               | Answer                                                                            |
  | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
  | Ticket redeemed, session bound                                                                                                                     | `auth.ok { playerId }` (re = request id)                                          |
  | Unknown, reused, expired, malformed ticket; session revoked / expired / idle; player disabled; revoked in this process between redemption and bind | `error auth-failed` + close 4003 (one answer for all: no oracle)                  |
  | Per-address failure limit reached                                                                                                                  | `error rate-limited` + close 4008 (the ticket is not looked up)                   |
  | Store fault, or no answer within 5 s                                                                                                               | `error internal` + close 1011 (indeterminate: the ticket may be consumed)         |
  | Second `auth.resume` (pending or authenticated)                                                                                                    | `error malformed` + close 1008; the second ticket is never looked up              |
  | Socket closing while the ticket is redeemed                                                                                                        | nothing bound, nothing sent (the ticket stays consumed)                           |
  | Session ends later (logout / admin / other process / expiry / idle / disabled)                                                                     | `error auth-expired` (no re) + close 4003: at once in-process, < 1 s by the sweep |

  An authenticated connection's `bet.place` / `bet.cashout` / `bonus.pick` are refused with `server-busy` (no wallet, ledger or bet book behind the gateway yet), never `auth-required`. Anonymous (spectator) connections are unchanged. One player may hold several authenticated connections (the docs/09 §8.4 "4009 superseded" rule is not implemented). Tickets and tokens are never logged.

- **Open.** OD-13 (methods), OD-21 (retention: rows are never purged, nothing personal is stored), the two provisional limits, a separate database role for identity (today `aquadive_app`; _superseded: `aquadive_identity`, §31 and §33_), one-session-per-player / 4009 superseded (docs/09 §8.4 OD-default, not built), whether `auth.ok.playerId` becomes required before release, whether to close bound connections after repeated sweep failures, the R-10 freshness bound (2 s, provisional) and the sweep query timeout (1.5 s, provisional; D2), PostgreSQL qualification of the current implementation on the Linux host (every PostgreSQL test file below, `ws-auth.pg.test.ts` included; see Status), and the P8-7 gates (persistence p99 target, KMS, Linux suspend, A-1, A-4, infrastructure publisher fencing).
- **Tests.** `test/identity/units.test.ts` (16, no database), `store.test.ts` (25: the original 14, plus 6 for S-2 and 5 for its DST correction) and `http.test.ts` (14) against PostgreSQL. Ticket issue over HTTP: p99 8.8 – 11.2 ms in three runs (target < 20 ms; asserted with `AQUADIVE_PERF_ASSERT=1`). OD-18.15: `ws-auth.test.ts` (32, real HTTP + WebSocket over loopback with the in-memory `test/helpers/memory-identity-store.ts`, which mirrors the SQL rules but is NOT database evidence), `connection-auth.test.ts` (11, socket test double: timeout, synchronous fault, late answer, bind refusal, refusal tables) and `ws-auth.pg.test.ts` (10, the same flows against PostgreSQL; skipped without `AQUADIVE_PG_TEST_URL`). `http.test.ts` now asserts that `auth.resume` authenticates and consumes the ticket (it asserted the OD-18.14 refusal before). S-3: `logout.test.ts` (14 with the in-memory store: lockout, already revoked, unknown, missing and unreadable cookies, budget, store failure; 5 against PostgreSQL, skipped without `AQUADIVE_PG_TEST_URL`). N-1: `sweep-errors.test.ts` (7, no database: counting, a throwing report, name-only log lines, and a store outage in the running app with recovery closing the socket with 4003 in < 1 s). R-10: `revocation-fail-closed.test.ts` (21, no database: freshness, failed / hung / late / stopped sweeps, clocks, the gateway guard behind a test-double socket with a real `SessionBindings`, and outage, hang and revocation in the running app). R-10 D2: `sweep-timeout.test.ts` (9, no database: the real pg driver and pool against a fake wire-protocol server: answer, slow answer, server error, no answer, late answer, revocation against a late answer, repeated timeouts without accumulation, runtime shutdown with a hung sweep, and the gateway guard in the running app). S-4: `address-key.test.ts` (24, no database). S-5: `limits.test.ts` (24, no database). Runtime: `runtime.test.ts` (44 without a database: configuration, migration state, the startup decisions and the runtime lifecycle against a FAKE pool, which are not database evidence, and the entrypoint failing closed; 3 against PostgreSQL, skipped without `AQUADIVE_PG_TEST_URL`). The focused runtime run: 168 passed, 16 skipped (PostgreSQL) over nine files.

## 26. Play-money double-entry ledger core (P8-9a, isolated, not wired)

Owner authorization "P8-9a — Play-Money Double-Entry Ledger Core" (2026-12-08): D-A ratified the P8-9 Ledger Core contract L-1 – L-10, with its proposed refinements, for development; D-B confirmed OD-2 (**play money only**: no deposit, withdrawal, fiat or crypto value); D-C left OD-15a open (`AQC` with exponent 2 is only a test fixture); D-D left OD-15b open (no grant amount, no top-up). **Status: committed as a development checkpoint (`299dcee`, pushed to `origin/develop` 2026-12-08). Not wired, not durable, not qualified.** No migration, PostgreSQL code, dependency, protocol, client, gateway, HTTP, identity, startup, Authority, scheduler, betting, engine, RNG, fairness, manifest or E0 change; the R-10 guard and the disabled money commands are unchanged.

- **Files.** `src/ledger/`: `money.ts`, `types.ts`, `posting.ts`, `keys.ts`, `reconcile.ts`, `store.ts` (the `LedgerStore` interface only). `src/settlement/`: `wallet-port.ts`, `internal-ledger-wallet.ts`. Test oracle: `test/helpers/memory-ledger-store.ts` (never imported by `src/`). Tests: `test/ledger/{posting,keys,reconcile,wallet,property,boundaries}.test.ts`.
- **Money (L-1).** Every amount is a `bigint` of minor units; no function accepts a `number`. The only bound is the protocol's representability bound `MAX_MINOR` = 10^18 − 1, **not** an economic stake, payout or balance limit (M1-D10); player balances stay in [0, `MAX_MINOR`], entries are non-zero with magnitude ≤ `MAX_MINOR`. The value and the currency pattern are restated in `money.ts`, because only `src/protocol.ts` may reach `src/protocol` and that bridge does not export them; `test/ledger/boundaries.test.ts` pins both to the protocol's own values.
- **Accounts (L-2).** `player` (one per player and currency; projected balance and `ledgerSeq`); `house`, `escrow` and `issuance` (one each per currency; derived from entries, unbounded). `issuance` funds grants, so its balance is minus all play money granted.
- **Posting rules (L-3, L-6, L-9).** With stake s, payout p, grant a, each in the bet's (or grant's) one currency: grant `issuance −a, player +a`; stake `player −s, escrow +s`; cashout and jackpot `escrow −s, house −(p − s), player +p` (requires p ≥ s: a payout below the stake is a multiplier below 1.00 and never credits, M1-D14); loss `escrow −s, house +s`; void `escrow −s, player +s`. Zero legs are omitted (the house leg when p = s). Every transaction is checked by `validatePosting()`: at least two legs, at most one per account, non-zero representable amounts, each leg in its account's currency, zero sum per currency. Every terminal kind removes exactly the stake from escrow.
- **Idempotency (L-5).** Keys `grant:{playerId}:initial`, `stake:{betId}`, `cashout:{betId}`, `jackpot:{betId}`, `loss:{betId}`, `void:{betId}` (ids are canonical lowercase UUIDs, so no id contains `:`). Each transaction stores a SHA-256 content digest (`aquadive.ledger.v1`, canonical JSON field list). Same key and digest → `replayed` with the original transaction, no effect; same key, other digest → `conflict`, no effect. The authority epoch is recorded but is not content, so a settlement retried by a newer authority replays. A bet has at most one terminal settlement (`already-settled`), and only after a committed stake (`unknown-bet`).
- **WalletPort (L-9).** `grant`, `reserveStake`, `settleWin` (cashout or jackpot, integer payout), `settleLoss`, `voidBet`, `balance → {balanceMinor, currency, ledgerSeq}`. Typed outcomes, never thrown: `ok`, `replayed`, `conflict`, `insufficient-funds`, `unknown-bet`, `already-settled`, `not-representable`, `stale-epoch`, `invalid`, `unavailable`. **`unavailable` is indeterminate for the caller** (A9): `applied: "no"` (did not run, rolled back, or refused by a store constraint) or `"unknown"` (COMMIT unanswered, or an unexpected error); the caller resolves it by retrying the same command. `grant` has no default amount and nothing calls it.

> **Superseded in part (2026-12-27, §34.18).** The unit now locks the player's account first, before the idempotency lookup, and settlements also name their player and currency.
>
> **Superseded in part (2026-12-28, §35).** A new grant now carries an authority epoch and is fenced like the other kinds.

- **Store contract (L-4, L-7).** `LedgerStore.transact(work)` is one atomic unit: idempotency lookup → lock the player row → balance check → append → project. The memory oracle serializes units with one FIFO lock, stages writes and applies them in one synchronous step, fences round-scoped writes by epoch (a fenced unit commits nothing), and re-checks the database constraints as a backstop. **It proves the rules in a test model only; it is no evidence for PostgreSQL isolation, row locks or constraints.**
- **Reconciliation.** `reconcile(snapshot)` is a pure check: per-transaction seq order, key derivation, digest, structure and posting rule; terminal/stake consistency; historic player balance range; per-bet escrow; escrow = open stakes; zero total per currency; projected balance and `ledgerSeq` = derived. No job, metric or alert (P8-9c).
- **Tests (2026-12-08, Node 24.21.0).** 124 passed, 0 failed, 0 skipped: posting 19, keys 11, reconcile 23, wallet 54, property 4, boundaries 13. The property test runs 1,000 seeded sequences × 100 operations (100,000) against an independent reference model, with ~1 % injected store faults, plus 40 × 5 concurrent batches × 50 operations; master seed `0x89a5eed1`; a failure prints its seed. Reproduce: `LEDGER_PROPERTY_SEED=0x… [LEDGER_PROPERTY_SEQUENCE=n] npx vitest run test/ledger/property.test.ts`. Focused mutation check: 18 / 18 mutants killed.
- **Limits (recorded, not decided).** One initial grant per player, whatever the currency (the key names no currency). A credit, including a void refund, that would take a balance above `MAX_MINOR` is refused and leaves the bet open; P8-10 must decide how such a bet ends. A loss has no player leg, so it does not advance the player's `ledgerSeq`. The tenant is not modelled. Request-level idempotency, the `idempotency` and `outbox` tables, the bets table and FI-2 / FI-3 bet states remain P8-10.
- **P8-9b obligations (superseded by §27, P8-9b Stage A; kept as the original record).** Migration `0006` (currencies with a play-money CHECK; accounts with `NULLS NOT DISTINCT` or partial unique indexes and `UNIQUE (id, currency)`; append-only transactions and entries via `append_only()`; deferred per-currency zero-sum trigger; non-zero amount CHECK; unique idempotency key and one terminal per bet as database constraints; `round_number bigint` references; `fence_epoch()` on round-scoped kinds; column-scoped grants for `aquadive_app`), `src/persistence/ledger-store.ts` mapping AQ001 to `stale-epoch` and unique violations to replay / `already-settled`, the 0005 migration pins in `test/identity/runtime.test.ts`, `test/persistence/lease.test.ts` and `hardening.test.ts`, and PostgreSQL concurrency qualification. OD-15a must be decided first.

## 27. PostgreSQL ledger: migration 0006 and `PgLedgerStore` (P8-9b Stage A, local development only, not wired)

Owner authorization "P8-9b Stage A — PostgreSQL LedgerStore and Migration 0006" (2026-12-08), implementing the P8-9b gate contract with its corrections G-1 – G-9. **D-1 (option B):** 0006 creates the currency schema with **no currency row**; `AQC` (exponent 2) exists only in disposable test databases, inserted by `test/helpers/pg-ledger.ts`. OD-15a stays OPEN: the permanent currency and its seed migration need a separate owner approval before any wallet activation. No grant, top-up, deposit, withdrawal, exchange or redemption is authorized (OD-15b open). **D-2:** the exact file allowlist below. **D-3:** PostgreSQL tests only against a disposable loopback test instance. **Status (corrected by P8-9c-1, 2026-12-08): committed as a development checkpoint (`b084fae`, pushed to `origin/develop` 2026-12-08), FIX1 included. Not wired, not activated. Windows development qualification PASSED** on a private, disposable loopback PostgreSQL 16.16 cluster (no Windows service, fail-closed identity guard): the first run failed with 42P08 in the test fixture `addRound` (not in the store); FIX1 (`$3::integer, $3::bigint` in `test/helpers/pg-ledger.ts`) was owner-authorized, and three consecutive runs of `pg-schema` + `pg-store` then passed 24 / 0 / 0 each (schema 10, store 14). This is development evidence on one Windows machine only: Linux qualification, PostgreSQL mutation testing, final financial/security QA and production acceptance remain open. PLAY MONEY ONLY; no dependency, protocol, client, gateway, HTTP, identity, startup, Authority, scheduler, engine, RNG, fairness, manifest or E0 change; P8-9a's posting rules, digests, outcomes and `ledgerSeq` semantics are unchanged.

- **Files.** New: `migrations/0006_p8_9b_ledger.sql`, `src/persistence/ledger-store.ts`, `test/ledger/{pg-schema,pg-store,pg-store-units}.test.ts`, `test/helpers/pg-ledger.ts`. Changed: the migration pins in `test/ledger/boundaries.test.ts`, `test/identity/runtime.test.ts`, `test/persistence/lease.test.ts`, `test/persistence/hardening.test.ts`; the `seq` comment in `src/ledger/types.ts` (comment only, G-5); this README.
- **Schema (0006).** `ledger_currencies` (code, `minor_exponent` 0–18 as display metadata, `is_play_money` CHECK true; immutable); `ledger_accounts` (one player account per player and currency with its projected `balance_minor` ∈ [0, `MAX_MINOR`] and `ledger_seq`; one house, escrow and issuance account per currency, created by a trigger with the currency, with **no stored balance**; partial unique indexes); `ledger_transactions` (identity `seq`; unique idempotency key with a CHECK that it is the key derived from the recorded fact; digest; kind-shape CHECKs; win payout ≥ stake; `entry_count`; foreign keys to `players` and `rounds`); `ledger_entries` (one leg per account per transaction, `leg` = posting order, non-zero amounts within ±`MAX_MINOR`, composite foreign keys that put every leg in both its transaction's and its account's currency). A partial unique index allows one terminal settlement per bet.
- **Database-enforced rules.** R-1 – R-8 in the migration header: guards (AQ030) for a settlement without its matching stake, projection updates that do not apply exactly the entry at the new `ledger_seq` or skip one, entries below the projected `ledger_seq`, a player leg of another player, system-account updates; commit-time checks (AQ031, deferred constraint triggers) for exact leg count and numbering, zero sum per currency (as `numeric`), unprojected player entries and empty player accounts; `append_only()` (AQ002) on currencies, transactions and entries, and against deleting accounts; `fence_epoch('authority_epoch')` (AQ001) on round-scoped kinds. Every new function is `SECURITY INVOKER` with a fixed `search_path`.
- **Privileges.** `aquadive_app`: SELECT on the four tables; INSERT only `ledger_accounts(player_id, currency)`, the eleven supplied `ledger_transactions` columns and `ledger_entries(tx_seq, leg, account_id, currency, amount_minor)`; UPDATE only `ledger_accounts(balance_minor, ledger_seq)` (which also makes `SELECT … FOR UPDATE` legal). Currencies are read-only to it. No DELETE, TRUNCATE, REFERENCES, TRIGGER or DDL. `aquadive_reader` and PUBLIC get nothing; PUBLIC has no EXECUTE on the new functions.

> **Superseded in part (2026-12-27, §34.18).** The subject advisory lock (G-1) in the next point is replaced by the player account row lock, taken before any lookup. A unique violation can now also come from a race between two accounts.
>
> **Superseded in part (2026-12-28, §35).** The lease check now covers every kind, grants included, and the holder's login. A second Authority login, `aquadive_app_b`, has the same privileges as `aquadive_app`.

- **`PgLedgerStore` (one unit = one READ COMMITTED transaction).** Order: subject advisory lock (G-1: the bet, or the player for a grant; its own statement, before any lookup) → lookups → player row `FOR UPDATE` (created 0/0 first if missing, G-4) → for round-scoped kinds the P8-7 lease check `… epoch … FOR KEY SHARE` (G-2; 0 rows or AQ001 → `stale-epoch`) → insert transaction, legs, projection. One subject and one player account per unit; the same lock order everywhere (G-3: P8-10 must not run a ledger unit inside `LeaseKeeper.fenced()`). **COMMIT is sent alone and only after ≥ 1 successful append, no fence and no failed statement; otherwise ROLLBACK** (a refused, replayed or fenced unit leaves nothing). A unit that ended refuses every further statement, so an operation left running cannot reach autocommit. 64-bit values cross the driver as text; no amount is a JavaScript number.
- **Failures.** Before COMMIT: class 22 / 23, AQ0xx, 42501 → `rejected`; anything else, including connection loss → `unavailable` (applied no). COMMIT: class 23 / AQ0xx or a `ROLLBACK` answer → `rejected`; 40001 / 40P01 → `unavailable`; connection lost, no answer, 08xxx, 57P0x, 57014 or anything else → **`indeterminate`** (applied unknown). Nothing is retried by the store; the caller retries the same command and its key decides. Connections in doubt are destroyed, never pooled. A unique violation is a defect (`rejected`), never a replay: README §26's "map 23505 to replay" plan is superseded by G-1.
- **Deviations from the gate contract (recorded).** `ledger_entries.leg` (posting order, so a replay returns exactly the original entries); two additional guards (entries only above the projected `ledger_seq`, with the account row locked; no committed empty player account); `lockPlayerAccount` returns null for an account with no transaction yet (the interface's "none yet", identical to the test oracle) instead of 0/0.
- **Tests (2026-12-08, Node 24.21.0, no PostgreSQL).** Run here: `pg-store-units` 32 (classification table, unit control flow and lock order on a scripted fake connection; NOT database evidence), `boundaries` 14, and the P8-9a ledger suites unchanged. At Stage A time `pg-schema` (Group B) and `pg-store` (Group C: outcomes, atomicity, indeterminate COMMIT through a loopback proxy, fencing, concurrency, seeded differential against the oracle) could not run here; they were run afterwards in the Windows development qualification above (3 × 24 / 0 / 0). The other existing PostgreSQL suites were not re-run there. Run them with `AQUADIVE_PG_TEST_URL` set to a disposable loopback superuser URL.
- **Before activation.** OD-15a (currency and seed migration), OD-15b, the gate's PostgreSQL mutants (Groups B and C have Windows development evidence only), Linux qualification (Q-1 – Q-7), and the rest of P8-9c / P8-10. `dev/authority-pg-dev.cjs --migrate 1` applies every migration, 0006 included: never point it at a long-lived database. Identity and authority readiness report any database still at 0005 as `behind` until 0006 is applied by `aquadive_migrator`.

## 28. Read-only ledger reconciliation (P8-9c-1, local development only, not wired)

Owner authorization "P8-9c-1 — Isolated Read-Only Ledger Reconciliation" (2026-12-08), a technical subdivision of P8-9. **D-1:** an on-demand, unwired, read-only reconciliation library; the scheduled job, automatic alerts, metrics, operational kill-switch and round-stopping integration stay obligations of the broader P8-9 architecture, for later, separately authorized integration. **D-2 (option R-B, local development only):** the existing `aquadive_app` role inside a verified `REPEATABLE READ READ ONLY` transaction. That is transaction-level read-only enforcement, **not** independent least-privilege auditor-role separation; R-B is not suitable for unattended production reconciliation, and R-A (a dedicated auditor role) remains a separate operational security decision before live activation. No new role, no migration 0007, no privilege change (at P8-9c-1; migrations 0007 and 0008 came later with P8-9d, §29). **D-3:** PostgreSQL tests only on the existing private Windows cluster, each in a fresh disposable database. **Status (corrected 2026-12-09, P8-9 documentation reconciliation): committed as a development checkpoint (`550edf5`, pushed to `origin/develop`), FIX1 included. Not wired, not activated. Windows development qualification PASSED after FIX1:** the first real-PostgreSQL run `c1-q1` failed 2 / 17 / 0 on a page-ordering defect in the reader (below); the owner authorized FIX1, and the fresh run `c1fix1-q1` then passed 19 / 0 / 0 on the same private, disposable loopback PostgreSQL 16.16 cluster (evidence `c1`, SHA256SUMS `f252bce7…`; `c1-fix1`, SHA256SUMS `06ac62a2…`). This is development evidence on one Windows machine only: R-A, Linux qualification, PostgreSQL mutation testing, the scheduled job and production acceptance remain open. Since P8-9d-3 and P8-9d-4 the reader's schema gate expects 0001–0008 (§29). _(Until 2026-12-09 this read: "**Status: IMPLEMENTED LOCALLY, uncommitted. Not wired. PostgreSQL qualification FAILED (run `c1-q1`, 2 / 17 / 0): a defect in the reader's page ordering, see below; the fix awaits owner authorization.**" That was the state on 2026-12-08, before FIX1 and before the commit.)_ PLAY MONEY ONLY; no change to `reconcile.ts`, `ledger-store.ts`, `test/helpers/pg-ledger.ts`, migrations 0001–0006, posting rules, digests, WalletPort, gateway or startup (at P8-9c-1).

- **Files.** New: `src/ledger/reconciliation.ts` (pure), `src/persistence/ledger-reconciler.ts` (the reader), `test/ledger/{reconciliation,pg-reconciler-units,pg-reconciler}.test.ts`. Changed: `test/ledger/boundaries.test.ts` (the reader is the second allow-listed ledger client; nothing imports it; it sends no write and no COMMIT; its schema gate equals the migration inventory; money is never a `number` in it), this README.
- **`PgLedgerStore.snapshot()` is unchanged** (P8-9b qualified bytes). It is unbounded, runs one READ ONLY transaction ending in COMMIT, and throws on a malformed row; it is **not** the bounded reconciliation reader. Its comment "P8-9c replaces it with SQL aggregates" is superseded: P8-9c-1 adds the separate reader below instead.
- **One run (`LedgerReconciler.run()`).** `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` → `set_config(…, true)` of `statement_timeout`, `lock_timeout` and `idle_in_transaction_session_timeout` → verification of `transaction_isolation = repeatable read`, `transaction_read_only = on`, both timeouts and no assigned transaction id → `schema_migrations` must be exactly 0001–0006 with their pinned checksums (since P8-9d-3 and P8-9d-4: exactly 0001–0008, in order, §29) → row counts of every table read, **before** any row is loaded, against caps → keyset pages (`ORDER BY key LIMIT pageSize`) of currencies, accounts, transactions and entries, and the referenced rounds by id in chunks of at most `pageSize`, all in the same snapshot (paging by key is exact only within one snapshot: `seq` is not commit order) → the lease row and counts of references to unknown players → a final check (still read-only, still no transaction id) → **ROLLBACK, never COMMIT** → release → only then the pure `reconcileDataset()`, so no snapshot is held open during in-memory work. Every statement is a bounded SELECT without row locks and is preceded by a deadline check; loaded rows must equal the snapshot's counts, no page may exceed its LIMIT and every key must increase.
- **Limits (DEVELOPMENT defaults, not production performance guarantees; a caller may only lower them).** 20,000 transactions; page size 500; deadline 30 s (checked before each statement, so the overrun is at most one statement timeout); statement timeout 5 s; lock timeout 1 s. Derived caps: 16 currencies, accounts ≤ transactions + 48, entries ≤ 4 × transactions, one round per transaction, 16 lease rows. Over a cap → `incomplete` before any row is loaded.
- **Statuses.** `consistent` (a complete, verified snapshot with no discrepancy); `discrepancies` (complete, with findings); `incomplete` (capacity, deadline, schema mismatch, isolation not verified, insufficient privilege 42501, page above its bound, key out of order, loaded ≠ counted, a write detected); `unavailable` (connect, BEGIN, any statement, a lost connection or a failed ROLLBACK). In the last two, whatever was read is discarded: no finding and no consistency is ever reported from a partial read. A doubtful connection is destroyed, never pooled. `run()` never throws.
- **Rules (`reconcileDataset()`).** The P8-9a `reconcile()` is reused unchanged, once per currency (key derivation, digest, posting structure and rule, one terminal per bet, settlement against its stake, historic player balance range, per-bet and total escrow versus open stakes, zero sum per currency, projected balance and `ledgerSeq`), plus: committed completeness (exactly `entry_count` legs numbered 1..`entry_count`; no transaction without legs); orphaned, duplicated, unknown-account or wrong-currency entries; player legs of another player; duplicate keys across currencies; exactly one house, escrow and issuance account per currency; account ownership shape and currency; play-money currencies; empty committed player accounts; references to unknown players or rounds; malformed rows (never an exception). It relies only on the orders the store guarantees: seq follows commit order per player account and per bet, not globally.
- **Authority epochs (necessary conditions only).** A recorded epoch may not exceed the current lease epoch, may not be below its round's admitting epoch, and a settlement's may not be below its stake's. Present lease state cannot prove that an older epoch was the valid lease at the instant it was written; the reconciler does not claim it.
- **Report.** Only safe codes, a count, the currency and at most 20 transaction `seq` samples per code and currency, plus counts and evidence about the run's own transaction (isolation, read-only, role, backend pid, no transaction id, ROLLBACK, statements, pages, elapsed). No player id, bet id, key, digest, amount or balance.
- **Strictly observational.** No credit, refund, balance rewrite, insertion, settlement, void, repair, round stop or game halt. An indeterminate COMMIT is resolved by the existing idempotent business-command retry (its key and subject-lock order), never by an inference from a snapshot. No new financial recovery policy.
- **Tests (2026-12-08, Node 24.21.0).** Without PostgreSQL: `reconciliation` 34 (every rule on rows built from real wallet activity, one corruption at a time; report safety), `pg-reconciler-units` 40 (statement order and bounds, verification, schema gate, caps before loading, page bound and order, error classification, deadline, disposal, computation after release, on a scripted fake connection: **not database evidence**), `boundaries` 16; focused ledger regression (P8-9a suites without the property campaign, `pg-store-units`, the three skipped PostgreSQL suites) 229 passed / 0 failed / 43 skipped. **Real PostgreSQL (`pg-reconciler`, run `c1-q1`, private Windows cluster PostgreSQL 16.16): 19 tests, 2 passed, 17 failed, 0 skipped. Qualification STOPPED** as the authorization requires; evidence and a read-only diagnostic are preserved outside the repository. **After FIX1 (owner-authorized, 2026-12-08):** `pg-reconciler-units` 51 at FIX1 (+11: the keyset WHERE and ORDER BY name the same table-qualified columns, and a fake that models PostgreSQL's alias resolution; the pre-FIX1 source fails 8 of the 51), and a fresh real-PostgreSQL run `c1fix1-q1`: 19 passed, 0 failed, 0 skipped. The figures before "After FIX1" are the pre-FIX1 state; later P8-9d commits changed some of these suites again (§29).
- **Defect found by `c1-q1` (FIXED by FIX1 before the commit; `550edf5`).** Before FIX1, the page queries selected `id::text AS id`, `seq::text AS seq`, `tx_seq::text AS tx_seq` (and `round_number::text AS round_number`) and then `ORDER BY id` etc.: PostgreSQL resolves a bare ORDER BY name to the **output** column, so pages are sorted as text ("1", "10", "11", "2", …) while the keyset predicate compares the bigint input column. From ten rows on, every run fails closed as `incomplete (page-order)`; no run reported a false `consistent`, but none can examine a realistic ledger. The scripted fake sorted numerically, so the unit tests did not catch it. FIX1 (applied as proposed): every keyset WHERE and ORDER BY names its table-qualified source column (`ledger_accounts.id`, …; output aliases unchanged), unit tests pin the qualified ordering, and the fresh run `c1fix1-q1` passed 19 / 0 / 0 (Tests above). _(Until 2026-12-09 this bullet was headed "Open defect (found by `c1-q1`)" and ended: "Proposed FIX1 (not applied): qualify every ORDER BY and keyset column with its table (`ledger_accounts.id`, …), plus a unit test that pins the qualified ordering; then a fresh `pg-reconciler` run.")_
- **Known limitations.** R-B is not an auditor role. One snapshot is read in full (≤ 20,000 transactions); larger ledgers are `incomplete` by design. Epoch checks are necessary conditions only. The lease epoch is monotonic only by the lease protocol (aquadive_app may update it), not by a database rule. _(Since migration 0008, §29: the database refuses every epoch change other than + 1 by an acquisition with its audit row in the same transaction, AQ040 / AQ041; the runtime role can still perform such an acquisition at any time, and the schema owner or a superuser can bypass the guard, §29 "Open security limitations".)_ Counting unknown-player references and the per-run `count(*)` are full scans bounded by the statement timeout.
- **Deferred (later, separately authorized P8-9 integration).** The scheduled reconciliation job, alerts, metrics, the operational kill-switch and stopping new rounds (docs/09 §23.3), R-A, Linux qualification, PostgreSQL mutation testing and production acceptance. docs/09, docs/14 and docs/15 still describe P8-9 as not started: a later documentation-maintenance task. _(Addressed 2026-12-09 by the P8-9 documentation reconciliation: docs/09 §54, docs/14, docs/15 and docs/16.)_ The other items of this bullet remain open after P8-9d (§29).

## 29. Authority fence qualification, epoch-key fencing and lease integrity (P8-9d, local development only, not wired)

Canonical record of the P8-9d technical subdivisions of P8-9 (recorded 2026-12-09 by the P8-9 documentation reconciliation; documentation only). **Status: three development checkpoints, each pushed to `origin/develop`:** `ba4fe5f` (P8-9d-1, test only), `39680ea` (P8-9d-3, migration 0007) and `ed788bef64ea83b09942941e7acd91eaa818fe2e` (P8-9d-4 OD-H2, migration 0008). **Windows development qualification only**, on the private, disposable loopback PostgreSQL 16.16 cluster used since P8-9b (fresh disposable database per run, fail-closed identity guard). This is not a Linux qualification, not a production certification and not a security acceptance. Nothing is wired: `LeaseKeeper` (`src/persistence/lease.ts`), `PgLedgerStore`, the gateway and startup are unchanged by P8-9d. PLAY MONEY ONLY. P8-10 is NOT AUTHORIZED. P8-9d-2 and the OD-H2 design gate were read-only reviews (no repository change).

**Migration inventory (VERIFIED, `server/migrations/`):** `0001` – `0004` (P8-7), `0005` (P8-8), `0006` (P8-9b ledger), `0007_p8_9d_fencing.sql` (SHA-256 `b7565e46…`), `0008_p8_9d_lease_integrity.sql` (SHA-256 `9d93dc87…`). The reconciler's schema gate (`EXPECTED_MIGRATIONS`, §28) expects exactly 0001–0008 in order. Apply 0007 and 0008 only while no Authority is running (both headers; owner decision OD-H4): they lock `authority_lease` (and, for 0008, `audit_log`) until they commit.

- **P8-9d-1 — fence-race qualification (test only, `ba4fe5f`, 1 path).** New `test/ledger/pg-fence-race.test.ts` (skips unless pointed at the identified private cluster), run order T1, T2, T3, T5, then T4 last. **T1** fence → same-epoch renewal → takeover: the epoch cannot advance while a fenced ledger unit is open. **T2** takeover first (COMMIT), then a stale ledger unit: fails closed, nothing applied. **T3** takeover first (ROLLBACK): the epoch-E units proceed, no partial takeover survives. **T5** the real `LeaseKeeper` against `PgLedgerStore`: 200 seeded takeover races (seed `164700198`). **T4** a direct `UPDATE authority_lease SET epoch = epoch + 1` by `aquadive_app`. Run `d1-q1`: 5 / 5 (evidence `d1`, SHA256SUMS `13d23e77…`). **Finding (dynamically demonstrated by T4 on migrations 0001–0006):** the direct epoch update did not wait for the fenced unit, committed a new epoch, and the old-epoch unit then committed under the superseded epoch, because `epoch` was not a key column and F-1 checks the epoch only when a row is written.
- **P8-9d-3 — migration 0007, `UNIQUE (game, epoch)` (`39680ea`, 8 paths).** `ALTER TABLE authority_lease ADD CONSTRAINT authority_lease_epoch_key UNIQUE (game, epoch) NOT DEFERRABLE INITIALLY IMMEDIATE`, plus a catalog self-check (AQ011). The constraint can never reject a row (`game` is the primary key); it makes `epoch` a key column, so PostgreSQL takes the FOR UPDATE row lock for any update that changes the epoch, which conflicts with the FOR KEY SHARE held by a fenced unit: the epoch cannot advance, by any path or role, while a fenced transaction is open. T4 became a regression test (55P03 after waiting on the unit; no bypass). Qualification: first Stage B run `d3` STOPPED at compat 229 / 1 on a `pg-reconciler.test.ts` fixture defect (the epoch-regression case could pick the same bet twice under concurrent seeding; T1–T5 not run; evidence `d3`, `7b42a601…`); the owner-authorized fixture FIX1 (distinct bets; evidence `d3-fix1`, `e8cce1bb…`) was followed by requalification `d3f1`: compat 230 / 0 / 0 over 9 files, catalog probe 27 / 27, T1–T5 5 / 5 in each of `d3f1-q1` and `d3f1-q2` (evidence `d3-fix1-qual`, `07372645…`). PostgreSQL documents this row-lock rule with "this may change in the future": it must be requalified on every PostgreSQL major version used (0007 header).
- **P8-9d-4 OD-H2 — migration 0008, Authority Lease Integrity (`ed788be`, 13 paths).** After 0007, nothing checked _what_ a lease update does while no fence is open. 0008 adds (statements byte-identical to the isolated feasibility SQL, evidence `d4-feas`, `29d3e79c…`; only the header and a catalog self-check, AQ011, are new): **X-A** an AFTER ROW UPDATE guard comparing values, NULL-safe and clock-agnostic (no `now()`); **X-D** INSERT and DELETE of `authority_lease` refused (AQ040), TRUNCATE refused (AQ002); **X-B** a DEFERRABLE INITIALLY DEFERRED constraint trigger, fired only when the epoch changes; **X-C** a partial index on `audit_log (write_epoch) WHERE action = 'authority.acquired'`. Functions are SECURITY INVOKER with a fixed `search_path`; EXECUTE is revoked from PUBLIC and granted to the runtime role (0003–0006 convention). No table, column or role privilege changed.
- **AQ040 / AQ041 (intended behaviour, from the 0008 source).** **AQ040** (at the statement): any lease update other than a value-identical no-op; an acquisition (epoch + 1, renewals + 1, a holder, an acquisition time, a finite expiry); a renewal or confirmation (same epoch, holder and acquisition time, renewals + 1, finite expiry, on a held lease that was not released); or a release (only `expires_at`, to `-infinity`, on a held lease). Also any INSERT or DELETE of the lease row, and any change of `game`. **AQ041** (at COMMIT): an epoch change whose transaction did not write exactly one `authority.acquired` audit row for the new epoch with `actor` = the new holder and `subject` = the game (bound to the same top-level transaction by `audit_log.xmin = pg_current_xact_id()::xid`); nothing commits. `lease.ts` `tryAcquire` already writes that row in the acquiring transaction.
- **Test integration (in `ed788be`).** `test/helpers/pg-ledger.ts` gains `auditedAcquire` / `takeLease`, and `setLease` makes only legal moves (a higher epoch by chained audited acquisitions, the same epoch by a renewal; an epoch regression throws); the takeover fixtures of `publication-gate`, `single-trip`, `hardening` and `pg-store` use audited acquisitions instead of direct epoch updates (the `pg-store` stale / expired case moved to its own disposable database); `hardening` adds the 0008 guard, trigger and function to the objects the runtime role must not reach; `test/persistence/lease.test.ts` gains three PostgreSQL tests (catalog; the AQ040 / AQ041 transition matrix; AQ011 self-check variants); the migration inventory pins move to 0008 (`ledger-reconciler.ts`, `boundaries`, `runtime`, `pg-reconciler-units`, `lease`); T4 now also asserts AQ040 for a direct epoch update, AQ041 for an unaudited acquisition, and success for an audited one.
- **Stage A3 Windows qualification (evidence `d4-a3`, SHA256SUMS `ddf852ab…`).** Gate A (first application of 0008, catalog fingerprint, self-check, upgrade from 0007; a database at 0007 reports `behind` / schema mismatch) 37 / 37. Gate B (12 focused files) 264 / 0 / 0. Gate C (negative security: AQ040 at the statement, AQ041 at commit, 42501 for the runtime role's INSERT, DELETE and TRUNCATE) 68 / 68. Gate D T1–T5 5 / 5 in each of `d4a3-race-q1` and `-q2`; T5 in both: 200 attempts, final epoch 201 with 201 `authority.acquired` rows, 0 reconciliation findings. The 43-case compatibility inventory that the OD-H2 experiment had broken or skipped all passed. **Gate E (15 PostgreSQL files): 221 / 1 — STOPPED** on `test/persistence/os-suspend.test.ts`.
- **FIX1 — Windows OS-suspend correction (test fixture only, in `ed788be`).** The embedded PowerShell freeze helper passed `(Get-Process).Handle`, a raw handle, to `NtResumeProcess`; once the `Process` object was garbage-collected and finalized the handle was closed, and resume returned `0xC0000008` (STATUS_INVALID_HANDLE). Cause confirmed by a separate probe (evidence `d4-a3-fix1`, SHA256SUMS `1953db79…`). FIX1 keeps the `Process` object alive, fails with exit 2 / 3 on a non-zero suspend / resume status and resumes in a `finally` block; the Node side and every assertion are unchanged. Not a lease, fencing or ledger defect.
- **FIX1 requalification (evidence `d4-a3-fix1-qual`, SHA256SUMS `53c67c34…`).** `os-suspend.test.ts` alone, three consecutive passes `d4a3f1-os-q1` – `-q3`, each 1 / 1: the 400 ms control freeze resumed with status 0; in the 9 s freeze the standby took over (epoch 2) before the frozen Authority resumed, the frozen Authority then self-fenced (exit 5), and no frame was published after resume. **Gate E rerun `d4a3f1-gateE`: 222 passed, 0 failed, 0 skipped, 0 todo** over the same 15 files. Gates A – D were not rerun (their sealed evidence still verifies).
- **Final Git checkpoint `ed788bef64ea83b09942941e7acd91eaa818fe2e`** (parent `39680ea`; evidence `d4-checkpoint`, SHA256SUMS `98875061…`, 10 files): `migrations/0008_p8_9d_lease_integrity.sql` (new); `src/persistence/ledger-reconciler.ts`; `test/helpers/pg-ledger.ts`; `test/identity/runtime.test.ts`; `test/ledger/{boundaries,pg-fence-race,pg-reconciler-units,pg-store}.test.ts`; `test/persistence/{hardening,lease,os-suspend,publication-gate,single-trip}.test.ts`.
- **Qualification boundaries.** One Windows development machine and one PostgreSQL 16.16 cluster. **UNQUALIFIED:** Linux PostgreSQL (no authorized Linux host); other PostgreSQL major versions (the 0007 row-lock rule and the 0008 trigger and catalog formats); PostgreSQL mutation testing of 0006 – 0008; ledger performance (docs/09 §29: ledger tx p99 < 20 ms at 500 tx/s, not measured); production load, chaos and suspend behaviour on a reference host.
- **Open security limitations (OD-H2 residuals; NOT fixed by 0008).** Except where stated, these come from static inspection of the migrations and `lease.ts`; no exploit was demonstrated.
  1. **Shared credentials.** The Authority, a standby Authority and the identity runtime all connect as `aquadive_app` (0003; §25, audit finding S-1), and the reconciler uses the same role under R-B (§28). There is no per-component least-privilege separation.
  2. **Holders are not authenticated.** `holder` is a value supplied by the connecting process; the database cannot tell one Authority from another (0008 header).
  3. **Live-lease takeover.** The 0008 acquisition rule is deliberately clock-agnostic: it does not require the current lease to be expired or released. Takeover timing is enforced only by `lease.ts`. By inspection, any holder of the `aquadive_app` credential could therefore perform a correctly audited acquisition while another Authority's lease is live. Epoch fencing still keeps the superseded holder's later fenced writes out (T1 – T5); the residual risk is hijack and availability, not a double write under one epoch.
  4. **Lease renewal is not bounded by the database.** Acquisition and renewal accept any finite `expires_at`; neither its distance into the future nor the renewal rate is limited. By inspection, a credential holder could set an expiry far ahead and so delay a takeover by a standby that respects the expiry.
  5. **Fabricated audit rows.** `aquadive_app` has INSERT on `audit_log` (0003), checked only by the write-epoch fence (0001). In its own acquiring transaction it can write the `authority.acquired` row that satisfies AQ041, and it can append other audit rows under the live epoch. The audit log is not complete-integrity evidence (0008 header).
  6. **Transaction-ID lifecycle.** X-B binds the audit row to its transaction by comparing 32-bit `xmin` values: a transaction-scope check, not a cryptographic identity. Its behaviour across xid wraparound and the freezing of the long-lived append-only `audit_log` is an assumption, recorded as a theoretical lifecycle risk (0008 header), and is not qualified.
  7. **Release audit undecided.** A release writes no required audit row (0008 header). Whether releases or renewals must be audited is an open owner decision.
  8. **Owner and superuser bypass.** The schema owner or a superuser can disable or bypass every guard (for example `session_replication_role = replica` or `ALTER TABLE … DISABLE TRIGGER`).
  9. **Independent R-A auditor not implemented.** Reconciliation runs as `aquadive_app` under R-B (§28); the dedicated auditor role and credential design are open.
  10. **Scheduled reconciliation and stop-new-rounds not implemented.** There is no scheduled job, alert, metric, operational kill switch or round-stopping integration (docs/09 §23.3); reconciliation is on demand only.
- **Still open for P8-9 (not decided here).** R-A role and credential design; scheduled reconciliation; Linux PostgreSQL qualification; the interpretation of the docs/09 §29 property criterion ("10^5 random operation sequences"; P8-9a ran 1,000 seeded sequences × 100 operations, §26); PostgreSQL mutation testing and the ledger performance target; OD-15a (permanent currency) and OD-15b (grants and top-up); final financial-integrity acceptance. **P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**
- **Consistency note (2026-12-10, docs-only reconciliation on `93316d2`; the guarantees and limitations above are unchanged).** Later P8-9 work changes the following statements:
  - Item 1 ("Shared credentials"): the identity runtime now connects only as `aquadive_identity` (§31), and the ledger reconciler accepts only `aquadive_auditor` (§30). The Authority and a standby Authority still share `aquadive_app`. `aquadive_app` still holds its 0005 identity grants, and its password has not been rotated (Migration 0010, §32).
  - Item 9: the R-A auditor role exists (migration 0009, §30); R-B no longer applies to the reconciler.
  - The reconciler's schema gate now expects exactly 0001–0009, not 0001–0008.
  - _(Update 2026-12-27, §33: with migration 0010 the schema gate expects exactly 0001–0010, and `aquadive_app` no longer holds the 0005 identity grants. Its password is still not rotated.)_
  - Items 2–4 are unchanged. Epoch fencing is not holder authentication. Holder-Binding remains an open, mandatory future gate (D-HB, §32).
  - Item 4 wording: the standby in `src/persistence/lease.ts` takes over only after it has seen the same `(epoch, renewals)` for `ttlMs` on its own monotonic clock, or after an explicit release. It does not act on `expires_at`, so continuing renewals keep it out. This is a reading of the code, not a qualified live-takeover test.

## 30. Security & Roles: migration 0009, identity and auditor roles (P8-9 Stage A, local development only, not activated)

Owner authorization "P8-9 — Migration 0009 Stage A" with decisions D-1 – D-6 (2026-12-09), re-issued as "Stage A Restart" with A-1 – A-3 after the first attempt stopped before any write (scope blockers B-1 `test/identity/runtime.test.ts`, B-2 `test/ledger/pg-reconciler.test.ts`). **Status: IMPLEMENTED LOCALLY, uncommitted; static and non-PostgreSQL checks only. PostgreSQL qualification (Stage B) has NOT run; nothing here is qualified until it does.**

> **Status update (2026-12-10; the original status line above is kept as a historical record).** Stage B Windows PostgreSQL 16.16 qualification PASSED: full regression 247/0/0/0. The work was committed as `8517f3e` and pushed to `origin/develop`. Linux qualification is still pending. Nothing here is operationally activated.

> **Status update (2026-12-27).** Two statements below describe the 0009 boundary only. Migration 0010 (§33) revokes the 0005 identity grants from `aquadive_app`, and the reconciler's schema gate now expects exactly 0001 – 0010.

- **Migration `0009_p8_9_security_roles`** (normalized SHA-256 `25c7455c6436d9b587107d1697d407c5d0fa1a3828f3eef243f9b41855111736`). D-1: one expand-only migration, grants only. D-4: nothing revoked from any existing role; `aquadive_app` keeps every privilege of 0003 – 0008. No table, column, function, trigger, index, data or currency; nothing to PUBLIC; 0007's key constraint and 0008's lease guard, audit trigger, functions and EXECUTE grants untouched (the 0008 self-check still holds after 0009). A precondition block (`AQ010`: both roles exist and have CONNECT) and a catalog self-check (`AQ011`: attributes, no membership in either direction, no ownership in the cluster, no CREATE / TEMPORARY, the exact table and column grants, no grant option, no effective write or function EXECUTE beyond the contract, app's privileges and 0007 / 0008 intact) fail the whole migration closed.
- **`aquadive_identity`** (D-3): exactly 0005's identity grants to `aquadive_app` (SELECT on `players`, `sessions`, `ws_tickets`; their column INSERT / UPDATE grants; EXECUTE on the three identity guards) plus SELECT (version, sha256) on `schema_migrations` for the startup check. No lease, round, audit or ledger privilege. **Not used by any runtime yet**: the identity runtime still connects as `aquadive_app` (D-7, the startup role requirement, and the later contract migration that revokes app's identity grants are separate steps). _(Superseded by §31: the identity runtime now requires `aquadive_identity`; app keeps its grants.)_
- **`aquadive_auditor`** (R-A, D-2): SELECT on the four ledger tables; SELECT on `rounds (round_number, authority_epoch)`, `authority_lease (game, epoch)`, `players (id)`, `schema_migrations (version, sha256)`. No write, TRUNCATE, REFERENCES, TRIGGER, EXECUTE, TEMPORARY or CREATE; no row lock (FOR KEY SHARE needs an UPDATE grant), so no lease acquisition, renewal or release and no posting. Read-only and short timeouts by default (`roles.ts`), connection limit 2.
- **Bootstrap (D-6):** `bootstrapRoles` now creates five roles and refuses a non-superuser administrator before changing anything (a PostgreSQL 16 non-superuser CREATEROLE creator would receive an automatic membership, which 0009 refuses). `prepareDatabase` grants CONNECT to the five roles. `dev/pg-roles-dev.cjs` takes `AQUADIVE_IDENTITY_DB_PASSWORD` and `AQUADIVE_AUDITOR_DB_PASSWORD`. Existing databases: stop the identity runtime and the Authority, run the bootstrap and `prepareDatabase` as a superuser, then migrate (one transaction; a failure applies nothing). The bootstrap was NOT executed in Stage A.
- **Reconciler role check (D-5, default on, no bypass):** `LedgerReconciler` now runs a role check right after its transaction verification (step 2b). It accepts only `session_user = current_user = aquadive_auditor`, unelevated and NOINHERIT, with no membership, ownership, database CREATE / TEMPORARY or schema CREATE, no non-SELECT table or column grant to the role or to PUBLIC outside the system schemas, and EXECUTE on no function. Anything else, including `aquadive_app`, `aquadive_reader`, a superuser or a SET ROLE session, ends as `incomplete` (`role-unverified`) before any schema, count or ledger row is read. The schema gate now expects exactly 0001 – 0009. This replaces §28's R-B; the transaction stays `REPEATABLE READ READ ONLY`.
- **Still open:** Stage B Windows PostgreSQL 16.16 qualification (catalog, auditor and identity negatives, full regression, fencing); identity runtime adoption (D-7) and the contract migration; per-Authority-instance roles, holder binding and holder-bound fencing; PUBLIC advisory locks; Linux qualification. **P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

## 31. Identity runtime adoption: `aquadive_identity` only (P8-9 Stage A, local development only)

Owner authorization "P8-9 — Identity Runtime Adoption Stage A" with decisions O-1 – O-5, O-7, O-8 and O-10 (2026-12-10), on `8517f3e`. **Status: IMPLEMENTED LOCALLY, uncommitted; static and non-PostgreSQL checks only. PostgreSQL qualification (Stage B) has NOT run; the catalog queries below are not qualified until it does.** O-6 (re-verification per connection) and O-9 (PUBLIC advisory locks) stay OPEN.

> **Status update (2026-12-10; the original status line above is kept as a historical record).** The PostgreSQL cases for this section HAVE run, on Windows PostgreSQL 16.16 only:
>
> - **Identity Runtime Stage B: PASSED.** Full regression 320/320 (0 failed, 0 skipped, 0 todo); fencing races 5/5 twice.
> - **G-1 Stage B, first attempt: FAILED** at step B1, with 106/108 passing. The cause was a test defect, not a product defect: `test/identity/store.test.ts` (N4) used `sessionAbsoluteSeconds` 1, below the minimum of 2. Steps B2–B5 did not run. This failure record is kept.
> - **G-1 Stage A.1:** the N4 value was corrected (1 → 2) and checked without PostgreSQL.
> - **G-1 Stage B R2: PASSED.** Negative controls 14/14; N4 2/2; focused 108/108; full regression 360/360; fencing races 5/5 twice.
> - Committed as `93316d2` and pushed to `origin/develop`.
> - Linux qualification is still pending.
>
> The decisions on the items still open are recorded in §32.

> **Status update (2026-12-27).** The contract migration named below exists: migration 0010 (§33) revokes the 0005 identity grants from `aquadive_app`. The statements below that `aquadive_app` keeps those grants, and that rollback is a code revert, hold only for a database at 0009. Password rotation, O-6, O-9 and Linux qualification remain open.

> **Status update (2026-12-27, D-O9-4).** Startup now has a further check, **R3**, after R2: the advisory-lock hardening of the database (§34.15). A database that was not prepared is refused.

> **Status update (2026-12-27, D-O9-3).** Startup now has a further check, **R4**, after R3: database isolation (§34.16). A cluster where `aquadive_identity` can connect to a database that is not AQUADIVE's is refused.

- **Only `aquadive_identity` (O-1, O-3).** When `AQUADIVE_IDENTITY_ENABLED=true`, `AQUADIVE_IDENTITY_DATABASE_URL` must log in as `aquadive_identity`. There is no fallback and no new variable: `aquadive_app`, `aquadive_reader`, `aquadive_auditor`, `aquadive_migrator` and a superuser are all refused at startup. Operators who ran identity as `aquadive_app` must switch the URL's login (credentials are the operator's; none is created, printed or rotated here). `aquadive_app` keeps all of its 0005 identity grants until a separately authorized contract migration; rollback is a code revert.
- **Startup order (O-2):** `migrations-directory` → `database-url` → **R1** (role) → `migrations` → **R2** (role). R1 runs before `schema_migrations` is read. The two checks are new functions in `persistence/roles.ts`; `assertLeastPrivilege` and `privilegeReport` (the Authority's check, also used by `dev/authority-pg-dev.cjs`) are unchanged and no longer used by the identity runtime.
- **R1 `verifyIdentityRole`:** `session_user = current_user = aquadive_identity`; not SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS; NOINHERIT; no `pg_auth_members` row in either direction (no inherited privilege, no SET ROLE path); owns nothing (`pg_shdepend` cluster-wide, plus `pg_class`, `pg_namespace`, `pg_proc` and `pg_database`); no CREATE or TEMPORARY on the database and no CREATE on any schema.
- **R2 `verifyIdentityPrivileges` (O-4), against `IDENTITY_CONTRACT`, the committed 0009 lists:** the role's direct ACL entries are exactly the 3 table grants (SELECT on `players`, `sessions`, `ws_tickets`) and 15 column grants (their INSERT / UPDATE columns; SELECT `version`, `sha256` on `schema_migrations`), each exactly once, none with a grant option; no relation or column ACL entry for PUBLIC outside `pg_catalog` / `information_schema`; effective privileges on every relation outside the system schemas match exactly (no Authority, lease, round, audit or ledger privilege; no table-level write, DELETE, TRUNCATE, REFERENCES or TRIGGER; no sequence); EXECUTE outside the system schemas on exactly the three identity guards (one direct grant each, no grant option, no PUBLIC entry), and no direct function grant anywhere else.
- **Fail closed (O-5).** A refusal is stage `role` with exactly one fixed detail: `unexpected-role`, `elevated`, `inherits`, `membership`, `owner`, `create`, `grants` or `functions`. Missing, duplicated, malformed or NULL catalog values fail the check they belong to. A query that fails is stage `database` with its SQLSTATE or Node code; migration problems stay stage `migrations`. The pool is ended after any refusal, the server never listens, and no message carries a URL, user name, password or driver text.
- **Tests (O-7).** `test/identity/runtime.test.ts`: FAKE-catalog decision logic (order, every R1 / R2 detail, malformed results, error classification, pool release; NOT database evidence) and a PostgreSQL block (identity login end to end; every other login refused; committed, database-local widenings in a throwaway database). `test/persistence/security-roles.test.ts`: `IDENTITY_CONTRACT` equals 0009's self-check lists (static), plus PostgreSQL cases for R1 / R2 on the real catalog (role-level changes only inside rolled-back transactions, checked under `SET LOCAL ROLE aquadive_identity`). The PostgreSQL cases were written but NOT run. _(Superseded 2026-12-10: they have since run on Windows PostgreSQL 16.16. See the status update above.)_
- **Not done (separately gated):** Stage B Windows PostgreSQL 16.16 qualification of the catalog assumptions; re-verification per connection or while running (O-6); PUBLIC advisory locks (O-9); revoking app's identity grants (contract migration) and app password rotation; Linux qualification (O-10: before final P8-9 closure). **P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.** _(2026-12-10: the Windows Stage B item is done, see the status update above. Every other item remains open; §32 records its decision and gate.)_

## 32. P8-9 security decision record (owner decisions 2026-12-10; documentation only)

This section records the owner decisions taken after the read-only gate "P8-9 — Remaining Security Obligations and Execution Order", on `93316d2`. It is documentation only: no source, test, migration, grant, credential or deployment changed. **Nothing in this section is a production-readiness claim.**

> **Status update (2026-12-27; the 2026-12-10 record below is unchanged).** Migration 0010 was later implemented and qualified on Windows PostgreSQL 16.16 under separate owner authorizations (§33). This supersedes the statements below that 0010 is not implemented, that `aquadive_app` still holds the identity grants and that `test/identity/http.test.ts` uses the `aquadive_app` pool, and it completes the "next proposed step". Every other decision and gate below is unchanged. Password rotation is still not done.

**Status classification (as of 2026-12-10):**

| Class                                | Items                                                                                                                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Implemented                          | Migration 0009 roles (`aquadive_identity`, `aquadive_auditor`); reconciler role check; identity runtime R1 → migrations → R2 at startup; G-1 per-login PostgreSQL tests                                        |
| Windows-qualified (PostgreSQL 16.16) | 0009 (247/0/0/0); Identity Runtime Stage B (320/320); G-1 R2 (360/360, N4 2/2, races 5/5 ×2)                                                                                                                   |
| Linux-qualified                      | None                                                                                                                                                                                                           |
| Operationally activated              | None. Local development only; no network, public or production activation                                                                                                                                      |
| Risks accepted                       | None                                                                                                                                                                                                           |
| Risks still open                     | O-6 privilege drift after startup; O-9 PUBLIC advisory locks; A10 concurrent-DDL race; Holder-Binding; `aquadive_app` still holding the identity grants with an unrotated password (0010); Linux qualification |

**Owner decision register:**

- **D-O6 — APPROVED CONDITIONALLY.**
  - Strict R1 → M → R2 checks at startup are kept for the current isolated local-development environment.
  - Before any network or public operational activation, a mandatory privilege-drift detection mechanism must be designed and qualified. It must be periodic, or an equivalent fail-closed mechanism.
  - **Ongoing privilege integrity is NOT currently enforced.** Privileges are checked at startup only. _(2026-12-28: periodic detection now exists, qualified on Windows for local development only; see §36.)_
- **D-O9 — HARDENING DIRECTION SELECTED.**
  - PUBLIC advisory-lock interference is not accepted as permanently resolved.
  - A separate read-only feasibility and design gate must come before any implementation. It must investigate:
    - PostgreSQL built-in function privilege semantics;
    - overloads;
    - PUBLIC grants;
    - cross-database CONNECT;
    - compatibility with migrations and the bootstrap;
    - shared-lock-table exhaustion.
  - Simple `REVOKE` statements are not assumed to be sufficient or safe.
  - Security qualification is required before P8-10 ledger activation or any public or network operation.
- **D-A10 — RESIDUAL OPEN.**
  - NULL and dropped-OID catalog behaviour is qualified.
  - The real concurrent-DDL race has NOT been induced. The static argument that it is harmless is a hypothesis, not a guarantee.
  - Before final P8-9 closure, two things are required:
    - a test strategy using a disposable database;
    - a separately approved residual-risk decision.
- **D-HTTP — APPROVED.**
  - The planned Migration 0010 work will include real `aquadive_identity` HTTP coverage. `test/identity/http.test.ts` currently uses the `aquadive_app` pool.
  - The existing HTTP security assertions and latency controls are kept.
- **D-ACT — APPROVED.**
  - Identity activation stays local-only and separately authorized.
  - **No production or network activation is approved.**
- **D-0010 — READINESS REVIEW APPROVED (a read-only review only).**
  - The review must establish:
    - the complete migration and test allowlist (including the tests that pin "0009 is the last migration");
    - the exact grants to revoke from `aquadive_app`;
    - the dependency on the migration version in `LedgerReconciler`'s `EXPECTED_MIGRATIONS`;
    - backward compatibility;
    - a credential-rotation runbook.
  - Changing `src/ledger/ledger-reconciler.ts` is NOT authorized.
  - Implementing Migration 0010, revoking application grants and rotating credentials are all NOT authorized.
- **D-HB — MANDATORY FUTURE GATE.**
  - Holder-Binding is an unresolved security and architecture obligation.
  - Its design, implementation and qualification must be decided BEFORE whichever comes first:
    - P8-10 ledger wiring;
    - a multi-instance Authority;
    - network activation.
  - **Epoch fencing is not proof of holder authentication.**
- **D-LNX — PLANNING APPROVED.**
  - Linux qualification will use the isolated Scaleway/Ubuntu approach.
  - Host, transfer and execution each need separate authorization.
  - The final accepted state will be qualified, not an intermediate one.
  - No host has been connected.
- **D-CLOSE — NOT APPROVED.**
  - **P8-9 is NOT closed.**
  - The final closure gate must enumerate:
    - the mandatory protections;
    - the qualified residual risks;
    - deferred items, each with an enforceable gate;
    - the Linux results.
  - Closure requires separate owner approval.

**Outstanding source-comment correction (not made; outside this documentation-only change):** `dev/pg-roles-dev.cjs` still says "aquadive_identity and aquadive_auditor are NOT used by any runtime yet (P8-9 Stage A)". This is outdated: the identity runtime requires `aquadive_identity` (§31), and the reconciler requires `aquadive_auditor` (§30). Correcting it needs a separate authorization.

**Next proposed step:** a read-only Migration 0010 readiness review (D-0010). Implementation of 0010, O-9 hardening and Holder-Binding are NOT authorized. **P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

## 33. Migration 0010: identity grants revoked from `aquadive_app` (P8-9, local development only, not activated)

**Status (2026-12-27): IMPLEMENTED LOCALLY, uncommitted, on `2af2b67`. Windows PostgreSQL 16.16 Stage B PASSED; the owner accepted the results as Windows development qualification evidence.** This is not production or Linux qualification. Nothing is operationally activated.

> **Checkpoint update (2026-12-27; the status line above and §33 – §33.5 are kept as recorded before the commit).** Migration 0010 and its documentation were then committed and pushed to `origin/develop` as `582068fbd9d087ba7fdb2b6455ac624bf7f15789` (parent `2af2b67`). This changes the Git status only: the qualification level, the limitations and the open items are unchanged.

### 33.1 What changed

- **Migration `0010_p8_9_identity_revoke`** (LF-normalized SHA-256 `985d5c49e4956db12a56de22b15b6093be08a4f1df314b84e9b2db4c513ce580`). It only revokes. It removes exactly the 19 privileges that 0005 granted to `aquadive_app`:
  - 3 table SELECT: `players`, `sessions`, `ws_tickets`;
  - 9 column INSERT: `players (id, kind)`, `sessions (id, player_id, token_hash, expires_at)`, `ws_tickets (ticket_hash, session_id, expires_at)`;
  - 4 column UPDATE: `sessions (last_seen_at, revoked_at, revoked_reason)`, `ws_tickets (used_at)`;
  - 3 function EXECUTE: `identity_players_guard()`, `identity_sessions_guard()`, `identity_tickets_guard()`.
- **Unchanged.** The other privileges of `aquadive_app`, every grant of `aquadive_identity` and `aquadive_auditor`, all data and objects, and the files of migrations 0001 – 0009. A self-check (`AQ011`) fails the whole migration if the end state is wrong.
- **0009's self-check** requires `aquadive_app` to keep its identity grants, so it holds only on a database at 0009. Its tests now run on a database migrated through 0009 only.
- **Reconciler.** `EXPECTED_MIGRATIONS` in `src/persistence/ledger-reconciler.ts` gained the 0010 entry; the schema gate expects exactly 0001 – 0010. The checksum is pinned there and in `test/ledger/boundaries.test.ts` and `test/ledger/pg-reconciler-units.test.ts`.
- **Tests.** The identity suites, including HTTP (D-HTTP), run as `aquadive_identity`. The former `aquadive_app` passes are replaced by refusal tests.

### 33.2 Stages

1. **Stage A:** the migration, the reconciler entry and the tests, without PostgreSQL.
2. **Stage A.1 (2026-12-26), without PostgreSQL:** two self-check defects were corrected. Either one would have made 0010 impossible to apply. The REVOKE statements did not change; the checksum did, and the three pins were updated.
   - `has_any_column_privilege` was asked about DELETE, TRUNCATE and TRIGGER, which it does not accept (`22023`).
   - The check required table-level INSERT on `ledger_transactions` and `ledger_entries`, but 0006 grants INSERT per column.
3. **Stage B (2026-12-27), Windows PostgreSQL 16.16:** PASSED, as follows.

### 33.3 Stage B results

| Check                                                       | Result                              |
| ----------------------------------------------------------- | ----------------------------------- |
| PostgreSQL regression, 16 files                             | 338/338 (0 failed, 0 skipped)       |
| Fence races (`pg-fence-race.test.ts`)                       | 5/5, twice                          |
| Privilege and migration probe                               | 33/35, then 35/35 after a probe fix |
| Sweep timeout (fake wire server, no PostgreSQL)             | 9/9                                 |
| Checksum pin files (no PostgreSQL)                          | 118/118                             |
| PostgreSQL cases skipped when no database URL is configured | all 196 executed and passed         |

- **Skip accounting.** Without a database the same 17 files give 147 passed and 196 skipped (343). With PostgreSQL they give 338 + 5 = 343 passed.
- **338 against the earlier 360 (§31).** The total is lower because the `aquadive_app` passes of the identity tests were replaced by refusal tests.
- **Grants.** Upgrading 0009 → 0010 removed exactly the 19 entries above, all of `aquadive_app`, and added none.
- **Roles.** `aquadive_identity` can still read, insert and update as 0009 allows. The same operations as `aquadive_app` are refused with `42501`.
- **Ledger foreign keys.** `aquadive_app` can create a ledger account for an existing player without any privilege on `players`. An unknown player is refused by the foreign key (`23503`), not by a missing privilege.
- **Upgrade.** An upgraded database and a fresh install have equal grants; existing data is unchanged; a second run applies nothing.
- **Rollback of a failed apply.** With one extra identity grant to `aquadive_app`, 0010 failed its self-check (`AQ011`) and left grants and migration history unchanged.
- **Evidence.** Kept outside the repository as `p89-0010-stage-b`: 43 manifest entries, SHA-256 of `SHA256SUMS` `5a7df2d25aebc394abbb6499b9e6ddf813bf6889c8e57ed1d5c2ace360ee16d2`.

### 33.4 Deviations and limitations

- **Cluster.** Stage B reused the existing private test cluster (loopback only) instead of a new disposable one. Tests and probe used temporary databases, and none was left behind. The cluster is stopped.
- **Test-role credentials.** The existing test helper re-salted the SCRAM verifiers of the five test roles from the same derived passwords. This is not a credential rotation. Role attributes, memberships, settings and grants were equal before and after.
- **Probe.** The first attempt (33/35) named `ledger_accounts.owner_kind`, a column 0006 does not let `aquadive_app` insert. That was a probe defect, not a migration defect. Both attempts are kept.
- **HTTP refusal test.** With an `aquadive_app` pool, `test/identity/http.test.ts` asserts the status (500; 503 for logout), no cookie and unchanged rows. It does not assert that `42501` is the cause; the store, logout and security-roles tests and the probe do.
- **Lint.** `test/identity/http.test.ts` has one `any` lint error that predates this work. It is not fixed here.
- **Rollback after 0010 needs more than a code revert.** Code that knows only 0001 – 0009 sees the database as "ahead": the identity runtime refuses to start, Authority readiness is not-ready, and `migrate()` refuses. Recovery is a forward migration or, for disposable data, a new database. No recovery procedure is decided.

### 33.5 Still open

- Rotation of the `aquadive_app` password.
- O-6 privilege-drift detection, O-9 PUBLIC advisory locks, the A10 concurrent-DDL race and Holder-Binding, each under its §32 gate.
- Linux qualification (D-LNX) and the final closure gate (D-CLOSE).
- The outdated comment in `dev/pg-roles-dev.cjs` (§32).
- The other P8-9 obligations of §29 and docs/09 §54.4.

**P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

## 34. P8-9 O-9 advisory-lock security: decision record (owner decisions 2026-12-27; documentation only)

> **Update (2026-12-27): Option B Stage A is implemented (§34.13) and its Stage B Windows PostgreSQL qualification PASSED (§34.14).** §34.1 – §34.12 are otherwise kept as recorded at decision time. O-9 stays OPEN.
>
> **Update (2026-12-27): D-O9-4 startup enforcement is implemented and passed its Windows PostgreSQL qualification (§34.15).** Statements in §34.2 – §34.14 that no runtime path checks these privileges, or that D-O9-4 is not designed or not authorized, are superseded.
>
> **Update (2026-12-27): D-O9-3 database isolation is implemented and conditionally accepted for local development (§34.16).** Its regression run had one failure, recorded there as an open issue. Statements in §34.2 – §34.15 that CONNECT is not restricted, or that D-O9-3 is not started or not authorized, are superseded; `pg_hba.conf` stays deferred.
>
> **Update (2026-12-27): the regression has since passed with no failure, the 53 ledger PostgreSQL tests passed (the five fence races from an external copy), and the five commits up to `5b0aafb` are published (§34.17).** O-9 stays OPEN.
>
> **Update (2026-12-27): Option C is reviewed, implemented and qualified on Windows (§34.18).** `aquadive_app` holds no advisory-lock function any more. Statements in §34.1 – §34.17 that the app keeps `pg_advisory_xact_lock(bigint)`, that the ledger uses a subject lock, or that Option C is not reviewed or not authorized, are superseded. O-9 stays OPEN.
>
> **Update (2026-12-28): Holder-Binding is implemented and qualified on Windows (§35).** There are now six roles: statements in §34 about "the five roles" and their passwords also apply to `aquadive_app_b`. Holder-Binding is no longer an unstarted item; HB-6 – HB-8 stay open. O-9 stays OPEN.
>
> **Update (2026-12-28): D-O9-5 is decided (§37).** The migrator's advisory lock is no longer provisional. `pg_hba.conf` is now a deployment and network-activation gate, not a separate condition for closing O-9. The current closure evidence is in §37.2. O-9 stays OPEN.

This section records the owner decisions taken after the read-only O-9 architecture review on `582068f`, accepted as the planning basis. It refines D-O9 (§32). **Only this documentation is authorized:** no source, test, migration, SQL, grant, configuration or credential changed, and PostgreSQL was not started. **O-9 stays OPEN. P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

The statements about PostgreSQL behaviour in this section are static (source text and local PostgreSQL 16 catalog files). None has been executed.

### 34.1 The problem

- **Users of advisory locks today.** All use `pg_advisory_xact_lock(bigint)`: the migration runner (`src/persistence/migrate.ts`, as the migrator), the ledger subject lock (`src/persistence/ledger-store.ts`, as `aquadive_app`; not wired) and the role bootstrap (`src/persistence/roles.ts`, as a superuser). The Authority lease, fencing, identity and auditor do not use them.
- **Harm 1, key blocking.** The migration and ledger lock keys are computable, so another role in the same database can hold them and block the owner of the key.
- **Harm 2, lock-table exhaustion.** The shared lock table is cluster-wide, so one session in any database may be able to fill it. This is an availability risk and has NOT been demonstrated.
- Role-level timeouts are not a security boundary: a session can override them.

### 34.2 Owner decisions

- **D-O9-1 — Architecture direction.** Option B (revoke and isolate unnecessary advisory-lock privileges) is APPROVED as the first implementation target. Option C is SELECTED as the preferred later direction, subject to a separate ledger feasibility and correctness review before P8-10 activation. **Option C implementation is NOT authorized.**
- **D-O9-2 — Residual application capability.** The advisory-lock capability that `aquadive_app` keeps under Option B is accepted **temporarily, for isolated local development only**. Option B alone must not be represented as full O-9 closure. No production, public or network acceptance of this residual is granted.
- **D-O9-3 — Database isolation.** The design objective of restricting application roles to their designated databases is APPROVED. CONNECT privileges and `pg_hba.conf` compatibility are to be evaluated, including bootstrap, migration, maintenance and recovery. **No cluster configuration change, CONNECT revocation or `pg_hba.conf` edit is authorized.**
- **D-O9-4 — Startup enforcement.** Fail-closed startup is APPROVED as the intended objective for the relevant runtime paths when the required database hardening is absent or cannot be verified. It is to be designed consistently with the existing identity checks, Authority readiness and the planned O-6 work, keeping initial startup verification distinct from continuous drift detection. **No runtime change is authorized.**
- **D-O9-5 — Qualification and closure.** O-9 closure requires: demonstrated effective privilege restrictions; database isolation; bootstrap and migration compatibility; regression coverage; and an explicit decision on the remaining app and migrator capabilities. Verification is bounded and non-disruptive wherever possible. **Intentional lock-table exhaustion is NOT authorized.** Linux qualification is required before final P8-9 closure.

The §32 rule is unchanged: security qualification is required before P8-10 ledger activation or any public or network operation.

### 34.3 Option B and Option C

|                                      | Option B (first target)                                                          | Option C (preferred later direction)                               |
| ------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Content                              | Revoke PUBLIC advisory-function EXECUTE; grant back only what is needed; isolate | Option B, plus row locks in the ledger instead of the subject lock |
| `aquadive_identity`, auditor, reader | No advisory locks                                                                | No advisory locks                                                  |
| `aquadive_app`                       | Keeps `pg_advisory_xact_lock(bigint)`: **both harms remain for this credential** | No advisory locks                                                  |
| Migrator                             | Keeps `pg_advisory_xact_lock(bigint)`                                            | Keeps it unless decided otherwise                                  |
| Schema                               | No numbered migration, no schema version change                                  | New table and migration; a code revert alone no longer rolls back  |
| Ledger qualification                 | Not affected                                                                     | Ledger gates G-1 and G-3 must be requalified                       |
| Status                               | Stage A implemented; Stage B passed on Windows only (§34.13, §34.14)             | Review required; implementation NOT authorized                     |

Rejected as not viable: a `SECURITY DEFINER` wrapper (a caller can still call it repeatedly and accumulate locks). Rejected as a final answer: accept and monitor only.

**Option B design constraints** (to be confirmed by Stage A and qualified by Stage B):

- Function privileges are per database, so the revocation must run as the administrator, connected to **each** application database.
- It cannot be a numbered migration: the migrator does not own these built-in functions.
- It does not belong in `prepareDatabase`, which may run from any database of the cluster. `prepareSchema` or a new per-database step fits. This corrects the placement suggested by the 2026-12-10 gate.
- `prepareDatabase` already revokes all PUBLIC privileges on the AQUADIVE database. The cross-database gap is the other databases, such as `postgres` and `template1`.

### 34.4 Function inventory (to be verified)

The local PostgreSQL 16 catalog files show **21 signatures** and no built-in revoke:

- **16 acquire:** `pg_advisory_lock`, `pg_advisory_lock_shared`, `pg_advisory_xact_lock`, `pg_advisory_xact_lock_shared`, `pg_try_advisory_lock`, `pg_try_advisory_lock_shared`, `pg_try_advisory_xact_lock`, `pg_try_advisory_xact_lock_shared`, each as `(bigint)` and `(integer, integer)`;
- **5 release:** `pg_advisory_unlock` and `pg_advisory_unlock_shared`, each as `(bigint)` and `(integer, integer)`; `pg_advisory_unlock_all()`.

This list MUST be verified against `pg_proc` on the actual target server version, on each platform. Verification must select the functions from the catalog and fail on any unlisted signature, so that a new version cannot add an unrevoked function unnoticed.

### 34.5 Effective privileges

- Verify **effective** privileges with `has_function_privilege` and `has_database_privilege` for all five login roles, over every signature and database. Reading direct ACL entries is not enough.
- Effective privileges include grants to **PUBLIC** and privileges available through **role membership**. The roles are created `NOINHERIT`, but a membership can still be used through `SET ROLE` or a per-grant inherit option, so verification must also show that the roles have no unexpected membership.
- A NULL (default) ACL on a function means PUBLIC may execute it. It is not evidence of no grant.
- Superusers bypass these checks. The bootstrap and superuser maintenance are therefore unaffected, and a superuser result proves nothing about the other roles.

### 34.6 New databases, templates and restore

- A new database gets its own function and database privileges. Unless it is prepared, or its template is hardened, it may be **open**. `postgres` and `template1` currently allow PUBLIC CONNECT by default.
- Whether dump and restore preserve ACL changes on built-in functions and database-level CONNECT privileges must be **tested**, not assumed, for each method used (a plain database dump, one with `--create`, a cluster-wide dump, a physical copy).
- After any restore, upgrade or re-creation: rerun the per-database preparation, then verify effective privileges before the runtime starts.

### 34.7 Proposed stages (each needs separate authorization)

1. **This decision record.**
2. **Option B Stage A:** implementation and tests, without PostgreSQL.
3. **Option B Stage B:** Windows PostgreSQL qualification.
4. **Documentation and checkpoint commit.**
5. **Startup enforcement** (D-O9-4): design, then implementation and qualification. Whether it joins Stage A is open.
6. **Option C:** feasibility and correctness review; implementation only if then authorized.
7. **Linux qualification** of the final accepted state.

**Proposed Option B Stage A file allowlist** (NOT authorized):

| File                                             | Change                                                           |
| ------------------------------------------------ | ---------------------------------------------------------------- |
| `server/src/persistence/roles.ts`                | Per-database revocation and grant-back                           |
| `server/test/persistence/security-roles.test.ts` | Privilege, refusal and inventory cases                           |
| `server/README.md`                               | Operational record                                               |
| `docs/09_BACKEND_ARCHITECTURE.md`                | Architecture record                                              |
| `server/dev/pg-roles-dev.cjs`                    | Only if a new step is added instead of extending `prepareSchema` |
| `server/test/helpers/pg.ts`                      | Only if a new step is added instead of extending `prepareSchema` |

The outdated comment in `dev/pg-roles-dev.cjs` (§32) needs its own authorization. CONNECT and `pg_hba.conf` changes are not part of this allowlist (D-O9-3).

### 34.8 Proposed startup enforcement scope (design only)

- **Identity runtime:** extend the identity verification (`verifyIdentityRole` / `verifyIdentityPrivileges`, called from `src/identity-runtime.ts`): refuse to start if the login can execute any advisory function, or can CONNECT to a database other than its designated one.
- **Authority path:** `aquadive_app` may execute `pg_advisory_xact_lock(bigint)` only, and no other advisory function. `assertLeastPrivilege` has no caller in `src/` today, so where the Authority enforces this is to be designed together with its readiness.
- **Migration runner:** whether `migrate()` also refuses an unhardened database is open.
- A check that cannot be performed (query error, unexpected inventory) is treated as a failure.
- **Limits:** a session can check the CONNECT privilege of other databases, but it sees function privileges only of the database it is connected to. It cannot normally read `pg_hba.conf` rules. `pg_hba.conf` is therefore a qualification and operations check, unless decided otherwise.
- **Startup is not drift detection.** A later re-grant is not noticed by a startup check. Continuous detection belongs to O-6 (D-O6), which should include these privileges.
- Existing development databases must be prepared before enforcement is enabled, or they will refuse to start.

### 34.9 Acceptance criteria

1. Every advisory signature found on the target server has no PUBLIC EXECUTE in each application database.
2. `aquadive_identity`, `aquadive_auditor` and `aquadive_reader` are refused (`42501`) on all acquire functions.
3. `aquadive_app` and the migrator can use only `pg_advisory_xact_lock(bigint)`.
4. Fresh and concurrent migrations, the bootstrap, the full regression and the fence races pass.
5. Non-superuser roles cannot connect to databases other than their designated ones, once CONNECT or `pg_hba.conf` changes are authorized. Until then this criterion is unmet and O-9 cannot close.
6. New-database, dump and restore, and rollback behaviour is checked (§34.6, §34.10).
7. The remaining app and migrator capabilities are recorded and explicitly decided.
8. Results are qualified on Windows and then on Linux.

Verification is by catalog queries, single bounded lock attempts and refusal tests. No test fills the lock table.

### 34.10 Rollback and recovery

- **Option B rollback:** re-grant EXECUTE on the functions to PUBLIC, per database. No data or schema is touched, and older code keeps working. Rollback reopens the exposure.
- **If enforcement is enabled,** rolling back the privileges alone makes the runtime refuse to start. Privileges and enforcement must be rolled back together, or the hardening reapplied.
- **A missed grant-back** would stop migrations (migrator) and, once wired, ledger writes (app). Recovery is the per-database preparation by a superuser, which does not depend on the hardened privileges.
- **CONNECT and `pg_hba.conf`** (not authorized): a later proposal needs a saved copy of the previous state, a retained superuser access path and a tested recovery procedure, so that an error cannot lock out bootstrap or maintenance.
- **Option C:** a new migration means a code revert is not enough (as in §33.4). No recovery procedure is decided.

### 34.11 Dependencies

| Item                 | Relationship                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------- |
| O-6                  | Its drift detection should cover the advisory and CONNECT privileges                        |
| A10                  | Independent                                                                                 |
| Holder-Binding       | Independent of Option B; to be designed alongside Option C; decided before P8-10            |
| Ledger qualification | Unaffected by Option B; Option C requires requalification of G-1 and G-3                    |
| P8-10                | Blocked until O-9 is qualified, Option C is reviewed (D-O9-1) and Holder-Binding is decided |
| Credential rotation  | Independent; still not done                                                                 |
| Linux                | Qualifies the final state, so O-9 changes come first                                        |

### 34.12 Open decisions

- Whether Option C is implemented, after its review.
- CONNECT revocation versus `pg_hba.conf` (or both), for which databases, and who applies it.
- Whether templates are hardened.
- Which runtime paths enforce at startup, and in which stage.
- The migrator's remaining capability, and the app's if Option C is not implemented.
- What evidence closes O-9 for harm 2, given that exhaustion is not induced.

**Next proposed task** (at decision time): authorization of Option B Stage A, with a decision on whether it extends `prepareSchema` or adds a step. Both were given on 2026-12-27 (§34.13).

### 34.13 Option B Stage A implementation (local only, 2026-12-27)

> **Update (2026-12-27).** This section is kept as recorded at the end of Stage A. Its statements about commit status and missing Windows PostgreSQL verification are superseded by §34.14; the work was committed as `232a5c5` and published on 2026-12-27 (§34.17).

**Status: IMPLEMENTED LOCALLY, uncommitted, on `582068f`. No PostgreSQL was started and no SQL was executed.** The owner chose to extend `prepareSchema`; D-O9-1 – D-O9-5 are unchanged. This is **partial mitigation only. O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

**Scope.** `src/persistence/roles.ts`: `ADVISORY_FUNCTIONS` (the 21 signatures), `ADVISORY_ALLOWED`, `ADVISORY_HARDENING_SQL`, and one added statement in `prepareSchema`. Tests in `test/persistence/security-roles.test.ts`. No migration, schema version, CONNECT, `pg_hba.conf`, credential or runtime change.

**Privilege policy**, per database, over all 21 built-in signatures:

| Grantee                                  | EXECUTE after hardening              |
| ---------------------------------------- | ------------------------------------ |
| PUBLIC                                   | none                                 |
| `aquadive_app`, `aquadive_migrator`      | `pg_advisory_xact_lock(bigint)` only |
| `aquadive_identity`, reader, auditor     | none                                 |
| Superusers                               | unaffected (they bypass the checks)  |
| Other roles with their own direct grants | left as they are                     |

**How it applies.** One `DO` statement: atomic on one connection, with no `BEGIN` or `COMMIT` of its own, so a caller's transaction stays the caller's. Repeat runs give the same result, and concurrent runs of the statement on one database serialize. The two schema statements before it are unchanged and are not part of its atomicity or its lock. It fails closed, changing no advisory privilege:

| SQLSTATE | Refusal                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AQ060`  | The connected role is not a superuser                                                                                                                                     |
| `AQ061`  | The catalog's advisory functions are not exactly the 21 expected built-ins                                                                                                |
| `AQ062`  | The effective result differs from the policy: access or a grant option held directly, through PUBLIC or through any role membership, `SET ROLE` included, or a lost grant |

**Bootstrap requirements.**

- Run `prepareSchema` as a superuser, connected to **each** application database. `dev/pg-roles-dev.cjs` and the test helper already call it; an existing database is hardened only when the script (built from this code) is run on it again.
- `pg_advisory_xact_lock(bigint)` covers the only two non-superuser callers: `migrate.ts` and `ledger-store.ts`.
- A new, cloned-from-unprepared or restored database is open until prepared (§34.6).

**Remaining capability.** `aquadive_app` and the migrator can still hold a computable key against its owner and can still fill the cluster-wide lock table. Every role can still do both in any database that was not prepared, to which it can connect.

**Compatibility and recovery.**

- Any new non-superuser use of another advisory function will fail with `42501`.
- The grants make `aquadive_app` and the migrator referenced by each prepared database: dropping those roles first needs their privileges there removed.
- Rollback, per database: `GRANT EXECUTE ON FUNCTION <the 21 signatures> TO PUBLIC`. No data or schema is involved, and this code does not check the privileges at startup.
- A grant made by another grantor is not removed automatically: the run refuses with `AQ062` until an administrator removes it.

**Outstanding.**

- **Database isolation (D-O9-3):** CONNECT and `pg_hba.conf` for other databases and templates. Not started.
- **Startup enforcement (D-O9-4):** no runtime path checks these privileges. Drift is undetected (O-6).
- **Option C:** not reviewed, not authorized.
- **Qualification:** Windows PostgreSQL (Stage B) and Linux are pending. The PostgreSQL tests are written and were skipped, not passed. Dump and restore behaviour is unverified.

**Stage A checks** (no database): `test/persistence`, `test/identity`, `pg-reconciler-units` and `pg-schema` 391 passed, 149 skipped; server typecheck passed; ESLint and Prettier passed on the two code files.

### 34.14 Option B Stage B: Windows PostgreSQL qualification (2026-12-27)

**Status: PASSED on Windows (PostgreSQL 16.16, Node 24.21.0), after one test-only correction.** Windows development evidence only: not Linux qualification and not production readiness. Nothing is operationally activated. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.** Code, tests and this record are committed together, locally, on top of `582068f`; not pushed at the time of writing. _(Commit `232a5c5`, published 2026-12-27, §34.17.)_

| Run                                                             | Result                                              |
| --------------------------------------------------------------- | --------------------------------------------------- |
| Focused tests (`security-roles.test.ts`)                        | 30 passed, 0 failed (first attempt: 29/30)          |
| Regression (`test/persistence`, `test/identity`, `test/ledger`) | 786 passed, 0 failed, 5 skipped (the 5 fence races) |
| Fence races (`pg-fence-race.test.ts`), run separately           | 5/5, twice                                          |
| Privilege, atomicity and rollback probe                         | 158/158                                             |

- **Skip accounting.** The 149 cases skipped in Stage A were all executed and passed in the regression run, which also contains the focused file.
- **Fence races.** The test file accepts only one pinned PostgreSQL system identifier. Stage B used a new, separate loopback-only cluster, so the file is skipped there. It was run from an external copy of the server tests in which only `PINNED_SYSTEM_ID` was changed. The file in the repository is unchanged.
- **Test-only correction.** In the first attempt the atomicity test timed out: its connection pool allowed one connection, which the test held while querying the same pool. The pool maximum is now 2. `roles.ts` did not change between the attempts. The probe ran at the first attempt and was not repeated.

**Privileges verified.** The server has exactly the 21 expected signatures. PUBLIC executes none. `aquadive_app` and `aquadive_migrator` execute only `pg_advisory_xact_lock(bigint)`; every other call by the five roles, made live, is refused with `42501`. The roles have no memberships, and `SET ROLE` between them is refused. Function privileges outside the 21, and a direct grant to another role, are unchanged. A second run leaves identical privileges.

**Rollback verified.**

- A failure after the REVOKE (`AQ062`) leaves the stored advisory privileges identical, with autocommit and inside a caller's transaction.
- A caller's `ROLLBACK` reverts the hardening; a caller's `COMMIT` keeps it.
- `AQ060` (not a superuser) and `AQ061` (unexpected inventory) refuse as designed.
- Re-granting the 21 signatures to PUBLIC on a hardened database makes all 21 executable by PUBLIC again. Running older code after such a rollback was not tested.

**Known defect, not fixed: concurrent `prepareSchema`.** Parallel calls on one database can fail with `XX000` ("tuple concurrently updated"). The cause is the two older schema statements, which Option B did not change: with 8 parallel callers over 3 rounds, `ALTER SCHEMA … OWNER` succeeded 3 of 24 times and `REVOKE CREATE` 12 of 24, while the hardening statement succeeded 24 of 24. A failed caller gets an error and does not reach the hardening statement. No runtime path calls `prepareSchema`. Until this is corrected, prepare each database from one caller at a time.

**Remaining exposure.** In a database that was not prepared, PUBLIC still executes all 21 functions; this was confirmed for `postgres`. By default every role can connect to `postgres` and `template1` (§34.6), so the cluster-wide lock table stays reachable from there.

**Still open before O-9 can close.**

- Database isolation: CONNECT and `pg_hba.conf` (D-O9-3).
- Startup enforcement (D-O9-4): not designed. Drift detection (O-6).
- The decision on the remaining `aquadive_app` and migrator capability, including the Option C review (D-O9-1, D-O9-5).
- Dump and restore qualification (§34.6): not run.
- The closing evidence for lock-table exhaustion (§34.12); it was not induced.
- Linux qualification.

**Evidence** is kept outside the repository. SHA-256 of each `SHA256SUMS`:

- `p89-o9-option-b-stage-b` (first attempt and probe): `6bface1d5a5a59770603bd7e525a4cdb6a69784d53bc6c6eae3923be7c16bed3`
- `p89-o9-option-b-stage-b-fix1` (passing runs): `25e2c4e76df3108f14be8b7f52976117a22c006aebd355526a4fd7b24d2b7fc6`
- `p89-o9-option-b-stage-b-confirm` (focused tests repeated, 30/30): `b8346188c9f16274425eac5844801aa294b7fa24ee6ce8b13503f0f0d5aac526`

**Next proposed task:** the design of startup enforcement (D-O9-4, §34.8), which needs its own authorization.

### 34.15 D-O9-4 startup enforcement: Stage A and Windows Stage B (2026-12-27)

**Status: IMPLEMENTED; Windows PostgreSQL 16.16 qualification PASSED.** Windows development evidence only: not Linux qualification and not production readiness. Nothing is operationally activated. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.** Code, tests and this record are committed together, locally, on top of `4474cb4`; not pushed at the time of writing. _(Commit `9c9f16f`, published 2026-12-27, §34.17.)_

**Approved architecture.** `verifyAdvisoryPrivileges(db, role)` in `src/persistence/roles.ts` sends one fixed, read-only catalog query and compares the answer with the exact §34.13 policy. A missing grant is refused as well as an extra one. It never takes a lock and never repairs anything. The owner's scope decisions (2026-12-27):

- The migrator is checked by the caller of `migrate()`, not inside `migrate()`.
- A re-check after the lease is acquired, or while running, belongs to O-6.
- CONNECT to other databases belongs to D-O9-3. Large-object locks belong to D-O9-5.

**Startup order.** Each step runs only if the one before it passed.

| Path                                                      | Order                                                                                                                                                                       |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity runtime (`src/identity-runtime.ts`)              | `migrations-directory` → `database-url` → R1 (role) → `migrations` → R2 (identity grants) → **R3 (advisory check as `aquadive_identity`)** → listen                         |
| Authority harness (`dev/authority-pg-dev.cjs`)            | `assertLeastPrivilege` on the data pool → **advisory check as `aquadive_app` on the lease pool, then on the data pool** → **migrations current** → listen (standby) → lease |
| Migration step (`--migrate 1`), before the Authority path | **Advisory check as `aquadive_migrator`** on the migration pool → `migrate()` on the same pool → pool ended                                                                 |

**Migration enforcement.**

- An unhardened database, or a login other than `aquadive_migrator`, is refused before any migration is applied.
- New: the Authority harness refuses to start unless the applied migrations are exactly the expected files. The details are `behind`, `ahead`, `changed` and `missing` (never migrated). Before, this showed only in readiness.
- `migrate()` itself does not check. Any other caller must call `verifyAdvisoryPrivileges` first.

**Refusal and cleanup (fail closed).**

| Stage        | Detail                                                                                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `role`       | `unexpected-role`, `elevated`, `inherits`, `membership`, `advisory-inventory`, `advisory-excess`, `advisory-missing`; also `privileged-role` (Authority) and the R1 / R2 details (identity, §31) |
| `migrations` | `behind`, `ahead`, `changed`, `missing`                                                                                                                                                          |
| `database`   | The SQLSTATE, Node error code or error name of a check that could not be performed                                                                                                               |

- The Authority harness ends its open pools, prints one JSON line (`startup refused`, stage, detail) and exits with code 2. It does not listen and does not touch the lease.
- The identity runtime ends its pool and throws `IdentityStartupError`; the server does not listen.
- No message carries a URL, password or driver text. There is no bypass flag.

**Preparing existing databases (required).** A database that was never hardened used to start; it is now refused with `role` / `advisory-excess`. This applies to every existing, new, cloned or restored database:

1. Build this code (`npm run build`).
2. As a superuser, run `dev/pg-roles-dev.cjs --database <name>`, one database at a time (known `prepareSchema` defect, §34.14). It also sets the five role passwords to the values in its environment.
3. For the Authority harness, apply pending migrations with `--migrate 1`.

Removing the hardening alone now stops startup: roll back privileges and enforcement together (§34.10).

**Results.**

| Run                                                                     | Passed | Failed | Skipped         |
| ----------------------------------------------------------------------- | ------ | ------ | --------------- |
| Stage A, no database                                                    | 186    | 0      | 29 (PostgreSQL) |
| Stage B focused: `runtime` 127, `security-roles` 70, `authority-e2e` 18 | 215    | 0      | 0               |
| Stage B regression: `test/persistence` and `test/identity`, 21 files    | 502    | 0      | 0               |

The 215 focused tests are included in the 502: those three files ran twice, so the totals must not be added. The 29 cases skipped in Stage A ran and passed in Stage B. There were no retries, and no source or test file changed during Stage B.

**Verified on real PostgreSQL.**

- Each of the five real logins passes as itself and is refused as any other role.
- Extra, missing or grantable privileges, unexpected functions, memberships and role attributes are refused. These variants ran in rolled-back transactions through `SET LOCAL ROLE`, with the login name substituted.
- The identity runtime, the Authority harness and `--migrate 1` refuse an unhardened database, and start after `prepareSchema`.
- The harness refuses a wrong role and a database that is behind. The lease row and audit count stay unchanged.

**Limits of the evidence.**

- **Fake driver only (not database evidence):** in the harness, the complete order of checks, that pools are ended, that nothing listens, and that no secret is printed; the harness refusals `changed`, `missing`, `advisory-missing`, `advisory-inventory` and `database`; for `--migrate 1`, a wrong login and a failing check.
- **Not tested in the harness:** the `ahead` refusal. The shared `migrationState` function that decides it is tested through the identity runtime.
- **Initial lease state only:** the real-PostgreSQL harness refusals used a lease row that was never acquired (epoch 0, no holder). Refusal while another Authority holds the lease was not tested.
- **Not run:** ledger suites, fence races, dump and restore, Linux.

**PostgreSQL log finding: expected, caused by a test.** The server log has one `FATAL: terminating connection due to idle-in-transaction timeout` (02:11:57.399, `aquadive_app`).

- It matches `test/persistence/lease.test.ts`, "a paused authority's open transaction is aborted by the server; the standby takes over". That test sets an 800 ms limit and then pauses for 2.5 s inside a transaction, to prove that the server aborts it.
- The session was cut 828 ms after it connected, in the test's own database and during that test. The pool default is 2 s, so a default pool could not have been cut that early. The test passed: the write was refused and the standby took over.
- The same message is in the logs of earlier qualifications, before D-O9-4. The test, `lease.ts` and `db.ts` are unchanged by it.
- **Uncertainty:** the server log does not name the test. The match rests on timing, database, role and the unusual limit; it was not reproduced separately.

**Still open before O-9 can close.**

- **O-6:** the check runs once, at startup. A privilege changed afterwards is not noticed.
- **D-O9-3:** only the connected database is checked. Every role can still take advisory locks in an unprepared database that it can connect to, such as `postgres`.
- **D-O9-5:** closing evidence, large-object locks, and the decision on what `aquadive_app` and the migrator keep.
- **Option C:** not reviewed and not authorized. Until then a compromised `aquadive_app` credential can still cause both harms of §34.1.
- Dump and restore qualification, and Linux qualification: pending.

**Evidence**, outside the repository: `p89-d-o9-4-stage-b`, 31 manifest entries, SHA-256 of `SHA256SUMS` `880fc8275f41acb5adce57744a31689807823d7daff0c52cb1c5f7d7149c7ea3`.

**Next proposed task:** the D-O9-3 database isolation design, read-only. It needs its own authorization.

### 34.16 D-O9-3 database isolation: Stage A and Windows Stage B (2026-12-27)

> Kept as recorded. The failing test has since been corrected in `5b0aafb`, and the complete regression passed with no failure (§34.17).

**Status: IMPLEMENTED; conditionally accepted by the owner for a local development checkpoint.** The isolation behaviour passed on Windows PostgreSQL 16.16. **The regression run was not fully green: 593 passed, 1 failed, 5 skipped** (see "Open test reliability issue"). Windows development evidence only: not Linux qualification and not production readiness. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.** Code, tests and this record are committed together, locally, on top of `9c9f16f`; not pushed at the time of writing. _(Commit `abc6486`, published 2026-12-27, §34.17.)_

**The problem.** PostgreSQL gives PUBLIC the CONNECT privilege on every database, and the five AQUADIVE roles exist in the whole cluster. A role could therefore connect to an unprepared database such as `postgres` and take advisory locks there (§34.14).

**Requirements this introduces.**

- **Dedicated cluster.** AQUADIVE needs a PostgreSQL cluster of its own. Isolation is refused if any other non-superuser login exists.
- **One designated database** in operation, the only one the five roles can connect to. A database is _managed_ if `aquadive_migrator` owns it, it is not a template, and PUBLIC cannot connect to it.
- **Limit:** startup does not refuse a second _managed_ database. Keeping only one is an operational rule.

**Two separate parts.**

| Part                       | Who runs it                                      | What it does                                                                                                                    |
| -------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Runtime enforcement        | Every start, as the runtime role itself          | `verifyDatabaseIsolation`: one read-only catalog query. Refuses to start; never changes a privilege                             |
| Administrative enforcement | A superuser, only on explicit request            | `isolateCluster`, through `dev/pg-roles-dev.cjs --isolate 1`: removes CONNECT from PUBLIC and the five roles on other databases |
| Closed database creation   | A superuser, through `--create 1` (or the tests) | `createPreparedDatabase`: creates the database with connections disabled, removes PUBLIC's CONNECT, and only then opens it      |

No startup isolates a cluster, and ordinary preparation does not either.

**Where startup checks it.**

- **Identity runtime:** new step **R4**, after R3 (§34.15) and before listening.
- **Authority harness:** on the lease pool and the data pool, after both advisory checks and before the migration check, listening and the lease.
- **`--migrate 1`:** as `aquadive_migrator`, after its advisory check and before `migrate()`.

A refusal has stage `role` and one of these details. No message names a database.

| Detail                | Meaning                                                                       |
| --------------------- | ----------------------------------------------------------------------------- |
| `database-inventory`  | The catalog's answer is missing, malformed or ambiguous                       |
| `designated-database` | The connected database is not managed, or is not open to the role             |
| `foreign-database`    | The role can reach a database that is not managed, directly or through a role |

**Isolation procedure (maintenance window required).** A cluster that was never isolated used to start; both runtimes now refuse it with `role` / `foreign-database`. On the dedicated cluster:

1. **Stop every runtime** and close every other session of the five roles. The tool never ends a session.
2. Build this code (`npm run build`).
3. Prepare the designated database: `dev/pg-roles-dev.cjs --database <name>`, with `--create 1` if it does not exist. This also sets the five role passwords from the environment.
4. As a superuser (`AQUADIVE_PG_ADMIN_URL`), run `node dev/pg-roles-dev.cjs --isolate 1 --database <name> --acl-record <new file>`. Add `--also-isolate <database>` for each further database that is expected to exist. **Keep the record file:** it holds the statements that undo the change.
5. Check the exit code (below). Then run `--migrate 1` if migrations are pending, and start the runtimes.

| Exit | Meaning                                                                                                                                                        |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Isolated; no late session seen                                                                                                                                 |
| 1    | A failure, such as an existing record file. Normally rolled back; if the connection was lost during COMMIT the outcome is **unknown**, so check the privileges |
| 2    | Refused, or bad arguments; nothing changed. A refusal prints a fixed reason and counts only                                                                    |
| 3    | Isolated, but sessions opened meanwhile must be ended, or could not be checked                                                                                 |

It refuses if the administrator is not a superuser, the designated database is not managed, a database is unexpected or a named one is missing, another non-superuser login exists, one of the five roles is elevated or linked to another role, or one of the five has a session outside the designated database. The change is one transaction. The effective privileges are verified and the record is saved before the commit.

`template0` is left unchanged: it still lists CONNECT for PUBLIC, but allows no connections.

**Recovery.**

- **Administrator access is kept.** Superusers bypass CONNECT, so isolation cannot lock them out.
- **To undo:** stop the runtimes, then run the `restore` statements of the record file as a superuser. They return exactly the CONNECT grants that were removed. The effective privileges are the same as before, although the stored ACL may be explicit where it was `NULL`.
- **After a restore the runtimes refuse to start** until the cluster is isolated again. Going back permanently needs a code revert as well.
- **A database created later** with a plain `CREATE DATABASE` is open to PUBLIC, and the next start is refused. Use `--create 1`, or isolate again.

**Results.** No source or test file changed during Stage B.

| Run                                                                                               | Passed | Failed | Skipped                      |
| ------------------------------------------------------------------------------------------------- | ------ | ------ | ---------------------------- |
| Stage A, no database (recorded at Stage A; not in the evidence folder)                            | 266    | 0      | 36 (PostgreSQL)              |
| Stage B, open cluster: original state and real startup refusals (checks)                          | 16     | 0      | 0                            |
| Stage B, five isolation-sensitive tests, each file run alone (3 + 1 + 1)                          | 5      | 0      | 0                            |
| Stage B, the real CLI: refusals, isolation, restoration, isolation again (checks)                 | 33     | 0      | 0                            |
| Stage B focused: `security-roles` 135, `runtime` 133, `authority-e2e` 29                          | 297    | 0      | 5 (the isolation tests)      |
| **Stage B regression:** `test/persistence`, `test/identity` and `test/ledger/pg-schema`, 22 files | 593    | **1**  | 5 (the same isolation tests) |
| Diagnosis after the failure: `hardening.test.ts` alone                                            | 19     | 0      | 0                            |
| Diagnosis after the failure: its four "planned drain" tests, run twice                            | 4 + 4  | 0      | 15 (not selected), each run  |

The focused files ran again inside the regression, so the totals must not be added. The diagnosis runs do not turn the regression into a pass.

**Confirmed on real PostgreSQL, with the real CLI.**

- Before: all five roles could connect to `postgres`, `template1` and a third test database.
- On that open cluster, `--migrate 1`, the identity entry point and the Authority harness each refused. Nothing listened, no migration was applied and the lease row did not change.
- After isolation: all 15 logins (five roles, three databases) failed with `42501`. The five roles still reached the designated database, and the superuser reached every one.
- Five kinds of refusal through the CLI changed no privilege and wrote no record. A conflicting session was refused and not ended.
- The record's statements restored the earlier effective privileges exactly. A second run could not overwrite the record, and its change was rolled back.
- After isolating again with a new record, `--migrate 1`, the Authority harness and the identity entry point all started.

**Open test reliability issue (OPEN when recorded; since corrected, §34.17).**

- **What failed:** `test/persistence/hardening.test.ts:717`, "drains without interrupting: the open round ends, its reveal is stored, nothing opens; no stop". It expected `["drain"]` and found `[]`.
- **What is known:** the test waits a fixed 300 ms for the drain call. Before that call, the drain controller first reads the open round and writes an audit record in the database. The test file and `src/persistence/drain.ts` are identical to `9c9f16f`. The file passed 19/19 alone.
- **Hypothesis, not a confirmed root cause:** this run used seven parallel lanes instead of the five used for D-O9-4, and the extra load delayed the call. This was not measured, and the full regression was not repeated.
- **Recommended correction (needs authorization):** in the test, replace the fixed wait with a bounded wait for the condition (the drain call was made), keeping the same assertions. No change to `drain.ts` is proposed.
- **Required before final O-9 acceptance:** a complete regression run with no failure.

**Limits that remain.**

- **Login race.** The isolation transaction blocks database, grant and role changes, but not new logins. A login may complete between the last session check and the commit, and it keeps its access until it ends. Such sessions are reported, but one still logging in may be missed. Only the maintenance window closes this gap.
- **Drift.** Startup sees one moment. A database opened to PUBLIC later is noticed only at the next start (O-6).
- **Not run on PostgreSQL:** exit 3 (sessions found after the commit) and a connection lost during COMMIT. Exit 3 was tested with a fake driver only.
- **Advisory locks inside the designated database** are unchanged: `aquadive_app` and the migrator keep what §34.13 gives them.

**Tests now need an isolated cluster.** Every PostgreSQL suite that starts a runtime needs a cluster that is already isolated. The five isolation-sensitive tests open and isolate the whole cluster, so they run only with `AQUADIVE_PG_ISOLATION_EXCLUSIVE=1`, one file at a time, on a private cluster. `AQUADIVE_PG_ISOLATION_ALSO` names its expected extra databases.

**Also corrected:** the outdated comment in `dev/pg-roles-dev.cjs` listed in §32 and §33.5.

**Still open before O-9 can close.**

- A regression run with no failure, after the test correction above. _(Done 2026-12-27, §34.17.)_
- **`pg_hba.conf`:** deferred, as a separate deployment layer. It was neither changed nor evaluated on a server.
- **Dump and restore** (§34.6): required by the owner before closure; not run.
- **O-6:** drift detection after startup.
- **D-O9-5:** closing evidence, large-object locks, and the decision on what `aquadive_app` and the migrator keep.
- **Option C:** not reviewed and not authorized.
- **Linux qualification.**

**PostgreSQL log.** The 95 `permission denied for database` entries match the refused logins of these tests. The one idle-in-transaction `FATAL` is consistent with the paused-authority test explained in §34.15.

**Evidence**, outside the repository: `p89-d-o9-3-stage-b`, 72 manifest entries, SHA-256 of `SHA256SUMS` `1d3cbfd1904c69c299cf8a609711481db26489cb46801638398f1fceeace090c`.

**Next proposed task** (at the time of writing): the test correction and a clean regression run. Both are done (§34.17).

### 34.17 Final Windows regression, ledger qualification and publication (2026-12-27)

> Kept as recorded. The outdated cluster-ID pin and the Option C review, listed as open below, are done (§34.18).

**Status: Windows qualification of `5b0aafb` PASSED, with the limitation on the fence races described below; accepted by the owner.** Windows PostgreSQL 16.16 and Node 24.21.0 on a private, isolated development cluster. This is not Linux qualification and not production readiness. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

**Regression history.** The first result stays on record and is not replaced by the later one.

| Run                                                        | Commit content                     | Passed | Failed | Skipped                 |
| ---------------------------------------------------------- | ---------------------------------- | ------ | ------ | ----------------------- |
| Original D-O9-3 regression (§34.16)                        | `abc6486`, before it was committed | 593    | **1**  | 5 (the isolation tests) |
| Pre-push regression, the same 22 files                     | `5b0aafb`                          | 594    | 0      | 5 (the isolation tests) |
| Those five isolation-sensitive tests, each file run alone  | `5b0aafb`                          | 5      | 0      | not counted             |
| The remaining 60 server test files, without a database     | `5b0aafb`                          | 1461   | 0      | 59 (explained below)    |
| **Distinct tests passed before the push** (594 + 5 + 1461) | `5b0aafb`                          | 2060   | 0      |                         |

Each run was made once, without a retry. The 59 skipped tests were the 53 ledger PostgreSQL tests qualified below, 5 unimplemented placeholders in `memory-chain-store.test.ts` and 1 check that needs a Linux host. The last six have not run.

**Drain FIX1** (`5b0aafb`, one test file, `test/persistence/hardening.test.ts`).

- **Correction:** the "planned drain" test now waits for the drain call itself, for at most 10 seconds, instead of assuming that it happens within 300 ms. The assertions are the same and `src/persistence/drain.ts` is unchanged.
- **Weakness reproduced:** delaying the drain call by one second made the original test fail exactly as recorded in §34.16 (`[]` instead of `["drain"]`). The corrected test passed with the same delay, and still failed when the drain was never called or when the Authority was stopped too early.
- **Not confirmed:** what delayed the call in the original regression. Load from parallel lanes remains a hypothesis.
- **Result:** the corrected file passed 19/19, and passed again inside the 594.

**Ledger PostgreSQL qualification, after the push.** These 53 tests had last passed before `9c9f16f` and `abc6486` changed `roles.ts` and `test/helpers/pg.ts`.

| File                                | Passed    | Test source                                           |
| ----------------------------------- | --------- | ----------------------------------------------------- |
| `test/ledger/pg-store.test.ts`      | 14/14     | Repository, unmodified                                |
| `test/ledger/pg-reconciler.test.ts` | 34/34     | Repository, unmodified                                |
| `test/ledger/pg-fence-race.test.ts` | 5/5       | **External copy; only the pinned cluster ID changed** |
| **Total**                           | **53/53** |                                                       |

The takeover race test made 200 takeover attempts with 794 ledger units: 204 were accepted and 590 were refused as `stale-epoch`. No unit of a stale authority was reported as accepted after a takeover, and the reconciler found nothing wrong afterwards.

**Limitation: the fence races used an external copy.** `pg-fence-race.test.ts:43` pins the system ID of an older development cluster, so on the current cluster the repository file skips all five tests. With the owner's approval they ran from a copy of the committed files in which that one constant was changed; all other safety guards stayed active. Therefore:

- 2060 + 53 = 2113 distinct tests passed, but **they did not all run from identical, unmodified repository test sources**: 2108 did, and the 5 fence races did not.
- **OPEN, test infrastructure maintenance:** the outdated cluster-ID pin in the repository. Until it is corrected, a normal run on the current cluster reports the fence races as skipped.

**Publication.** Five commits were pushed to `origin/develop` on 2026-12-27 in one fast-forward, `582068f..5b0aafb`:

| Commit    | Content                                               |
| --------- | ----------------------------------------------------- |
| `232a5c5` | Option B, advisory-lock privileges (§34.13, §34.14)   |
| `4474cb4` | Migration 0010 completion status, documentation (§33) |
| `9c9f16f` | D-O9-4, startup enforcement (§34.15)                  |
| `abc6486` | D-O9-3, database isolation (§34.16)                   |
| `5b0aafb` | Drain FIX1, test only                                 |

"Not pushed at the time of writing" in §34.14 – §34.16 was true when written. This record is a later, documentation-only change and is not one of the five commits.

**Still open.** The clean regression required by §34.16 is done. These items are not:

- **Dump and restore** qualification (§34.6).
- **Option C** review; its implementation is not authorized.
- **D-O9-5:** the closure evidence, large-object locks, and the decision on the privileges that `aquadive_app` and the migrator keep.
- **O-6:** detection of privilege drift after startup.
- **`pg_hba.conf`** protection: deferred, as a separate deployment layer.
- **A10:** concurrent schema changes.
- **Holder-Binding.**
- **Linux qualification.**
- **Final P8-9 closure.**

**Evidence**, outside the repository. All entries of the three manifests were verified again before this record was written.

| Folder                | Manifest entries | SHA-256 of `SHA256SUMS`                                            |
| --------------------- | ---------------- | ------------------------------------------------------------------ |
| `p89-drain-test-fix1` | 18               | `b6742d42dc6443dd0af45c5d2e8c2d1e5aefb797b164587b1bedc68f9b2fc3e3` |
| `p89-final-prepush`   | 67               | `b2f6fc2b871aae83649614237efc28fd3c1bc7428990e7a7cf22b9d3c5f90100` |
| `p89-ledger-pg`       | 36               | `83f79da626d0476b3927a55552cd1b6f50007ddae0204c0d64515c14e961dfff` |

**Next proposed task:** the read-only Option C feasibility and correctness review, which prepares the D-O9-5 decision on the remaining privileges. It needs its own authorization.

### 34.18 Option C: ledger serialization by account row, app advisory locks removed (2026-12-27)

**Status: IMPLEMENTED; Windows PostgreSQL 16.16 qualification PASSED on the combined evidence of Stage B and FIX1, accepted by the owner.** Stage B alone had one failed test; it stays on record below. This is Windows development evidence, not Linux qualification and not production readiness. The ledger is still not wired to gameplay. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.** Code, tests and this record are committed together, locally, on top of `55ccc06`; not pushed at the time of writing. _(Commit `b26ebfe`, published 2026-12-27.)_

**What changed.** A ledger unit used to take an advisory lock on its bet (or player). It now locks the player's account row instead, so `aquadive_app` no longer needs any advisory-lock function. There is no migration, no schema change and no change to existing data, posting rules or digests. This differs from the forecast in §34.3, which expected a new table and migration.

**Order inside a unit** (one READ COMMITTED transaction):

1. Lock the account row (player, currency) with `SELECT … FOR UPDATE`. If it does not exist, insert it at 0/0 with `ON CONFLICT DO NOTHING`, then lock it.
2. Look up the idempotency key, the stake and any terminal settlement.
3. For round-scoped kinds, take the lease fence (`FOR KEY SHARE`).
4. Insert the transaction and its entries, then update the balance.
5. `COMMIT` alone, or `ROLLBACK` if nothing was applied.

- **Account before lease, always.** Do not run a ledger unit inside `LeaseKeeper.fenced()`: that would reverse the order (P8-10 must respect this).
- **One account per unit.** A lookup or append before the account lock, a second account, or an append for another account is refused.
- All facts of one bet name the same account, so all commands of one bet serialize, a loss included.

**Settlement commands.** `settleWin`, `settleLoss` and `voidBet` now require `playerId` and `currency`. Both must come from the server's own record of the bet, never from a client. They are compared with the committed stake; a mismatch is a `conflict` with no effect.

**Privileges** (replaces the policy table of §34.13):

| Grantee                                | EXECUTE on the 21 advisory functions                                      |
| -------------------------------------- | ------------------------------------------------------------------------- |
| PUBLIC, app, identity, reader, auditor | none                                                                      |
| `aquadive_migrator`                    | `pg_advisory_xact_lock(bigint)` only, provisional until D-O9-5 is decided |

The startup check follows the same policy: it refuses a database where the app still holds the former grant (`advisory-excess`).

**Guarantees and outcomes.**

| Situation                                                         | Result                                                                                                                               |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Same command retried after a commit                               | `replayed`, no second effect                                                                                                         |
| Same command retried while the first is in flight                 | It waits. First commits: `replayed`. First rolls back: applied once                                                                  |
| Same key, different content                                       | `conflict`, no effect                                                                                                                |
| Void while its stake is in flight                                 | It waits. Stake commits: refunded once. Stake rolls back: `unknown-bet`                                                              |
| Stake with an unknown COMMIT outcome, then a void                 | Refunds the stake if it was committed, otherwise `unknown-bet`                                                                       |
| Loss and cashout in flight on one bet                             | Exactly one settles                                                                                                                  |
| Two units create the same absent account                          | One account row; none if nothing was applied                                                                                         |
| **D3:** one key used at the same moment on two different accounts | If the first commits, the loser gets `store-rejected` (applied "no") and a `conflict` on retry. If it rolls back, the loser proceeds |

D3 (owner decision) covers one bet id used by two players or currencies, and one player's initial grant in two currencies. Units on different accounts do not serialize; only the unique key index stops the second one.

**Limits of the outcomes.**

- **`unknown-bet` speaks only for the account named, at that moment.** With a wrong player or currency it does not prove that no stake exists. It also records nothing, so a stake command that arrives later can still be accepted.
- **`store-rejected` is not always a defect.** It is normal for the loser of a D3 race. A settlement naming a player or currency that does not exist also gets it; before this change the answer was `unknown-bet`.
- **Takeover delay.** The loser of a D3 race on a bet already holds its lease fence while it waits, so it can delay a takeover until the first unit ends or the lock timeout (default 2 s) expires.
- **Batches.** A future unit with several bets (P8-10) could deadlock on crossed bet ids. PostgreSQL would then abort one, with nothing applied.

**Rollout and rollback are coupled.** The old and new startup checks refuse each other's database state, so code and privileges must change together.

- **Never run the old and the new ledger implementation at the same time, not even briefly.** They take different locks, so they do not exclude each other. The old code also fails without its advisory privilege.
- **Rollout:** stop every runtime → deploy the new build → run `prepareSchema` as a superuser on each database (`dev/pg-roles-dev.cjs`, §34.15) → start.
- **Rollback:** stop every runtime → restore the old build → run its `prepareSchema`, which restores the app grant → start. No data is touched. Rollback reopens the exposure of §34.1 for the app credential.

**Qualification record.** Each Stage B and FIX1 run was made once, without a retry.

| Run                                                               | Passed | Failed | Not run                             |
| ----------------------------------------------------------------- | ------ | ------ | ----------------------------------- |
| Stage A, no database: ledger suites                               | 297    | 0      | 72 (PostgreSQL)                     |
| Stage A: ledger property tests                                    | 4      | 0      | 0                                   |
| Stage A: security roles and identity runtime                      | 240    | 0      | 33                                  |
| Stage A: Authority harness                                        | 27     | 0      | 4                                   |
| **Original Stage B**, the focused suites                          | 375    | **1**  | The regression, by the owner's rule |
| **FIX1:** `security-roles` alone                                  | 136    | 0      | 3 (the isolation tests)             |
| FIX1: those 3 isolation tests, run separately                     | 3      | 0      | 0                                   |
| FIX1: remaining regression, 75 files                              | 1754   | 0      | 6 (below)                           |
| **Consolidated, Stage B and FIX1 together, repeats counted once** | 2130   | 0      | 6 (below)                           |

- **The consolidated figure is combined evidence, not one run.** It covers 82 of 82 server test files. The 72 ledger, 31 Authority harness and 134 identity runtime cases come from the original Stage B. They were not repeated in FIX1, because FIX1 changed only one test file.
- **Stage A figures** come from the Stage A report; they are not in an evidence folder. Stage A also passed type checks, ESLint, Prettier, the build and the engine integrity check.
- **Never run (6):** 5 process-restart placeholders (`todo`) in `memory-chain-store.test.ts` and 1 check that needs a Linux host.
- **Ledger PostgreSQL, 72/72:** `pg-store` 23, `pg-schema` 10, `pg-reconciler` 34, `pg-fence-race` 5. The concurrent cases above were observed waiting on real locks (`pg_blocking_pids`), and no ledger unit held an advisory lock.

**The original failure.** `security-roles.test.ts`, table row at line 1773, expected `AQ062` for `GRANT aquadive_app TO aquadive_identity`. That worked only because the app held an advisory function. Now it holds none, so the membership carries no advisory privilege and `prepareSchema` accepts it. The expectation was outdated; the product code was not at fault. **FIX1** changed that one row to grant `aquadive_migrator` instead. `AQ062` and all other assertions are the same.

**Takeover and fencing.** The five fence races passed, this time from the repository file: its cluster-ID pin now names the current development cluster, which closes the maintenance item of §34.17. In the race test, all 200 seeded takeovers refused the old authority's write after the takeover. Of 794 ledger units, 455 were accepted and 339 refused as `stale-epoch`; none was reported as accepted after a takeover. The reconciler found nothing wrong afterwards.

**Not a performance result.** The lock waits and takeover timings seen in these runs establish no performance target. The ledger target of docs/09 §29 is still unmeasured.

**Open findings: role memberships.**

- **`AQ062` is an advisory-privilege refusal,** not a general membership check.
- **`prepareSchema` does not reject every membership.** It used to refuse a membership in `aquadive_app`, as a side effect of the app's advisory grant; it now accepts one. The Authority startup check still refuses it. Membership in `aquadive_migrator` still gives `AQ062`.
- **The reader has no startup check of its own.** If the reader is made a member of a role outside AQUADIVE that has no advisory access, no preparation or startup check refuses it. Only the login check of `isolateCluster` counts it. This was already so before Option C.
- The owner decided not to extend `prepareSchema` now. **Membership coverage needs a final decision before O-9 can close.** _(2026-12-28: covered by O-6 for all six roles and accepted by the owner for the Windows development scope; §36.8.)_

**Still open.**

- **O-6:** detection of privilege drift after startup.
- **D-O9-5:** the closure evidence, and the decision on the migrator's remaining advisory lock. That credential can still block a computable key and fill the lock table.
- **Large objects and the remaining lock-table risks:** other ways to fill the cluster-wide lock table are neither prevented nor inventoried, for the app credential too.
- **Holder-Binding.**
- **A10:** concurrent schema changes.
- **Dump and restore** qualification (§34.6).
- **`pg_hba.conf`:** deferred, as a separate deployment layer.
- **Linux qualification.**
- **Deferred maintenance:** the comment at `src/ledger/reconciliation.ts:20` still says "subject lock". The ordering it describes still holds, now through the account lock.

**Evidence**, outside the repository. Every entry of both manifests was verified again before this record was written, and the committed source and test files match the qualified hashes.

| Folder                         | Manifest entries | SHA-256 of `SHA256SUMS`                                            |
| ------------------------------ | ---------------- | ------------------------------------------------------------------ |
| `p89-account-row-stage-b`      | 58               | `4307078bff5bd5e4e08a6cf029c195d73ce03aef2be39e52fce0ca4c34531a50` |
| `p89-account-row-stage-b-fix1` | 92               | `dd4bca5f35899072c0473b6b65e208395e39fab12aec1a638531560e6ccd67ef` |

**Next proposed task:** a read-only Holder-Binding architecture review. It needs its own authorization.

## 35. Holder-Binding and epoch-fenced grants: migration 0011 (2026-12-28)

**Status: IMPLEMENTED; Windows PostgreSQL 16.16 qualification PASSED on the combined evidence of Stage B and FIX1, accepted by the owner for a local development checkpoint.** Stage B alone had six failed tests; they stay on record in §35.7. This is Windows development evidence, not Linux qualification and not production readiness. The ledger is still not wired to gameplay. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.** Code, tests and this record are committed together, locally, on top of `b26ebfe`; not pushed at the time of writing _(commit `18b5bbd`, published 2026-12-28)_.

### 35.1 The problem

- Every Authority process connected as `aquadive_app`. The database could not tell the lease holder's writes from a standby's: whoever presented the current epoch passed the fence.
- A ledger grant carried no epoch at all, so it needed no lease.

Migration `0011_p8_9_holder_binding.sql` binds the lease to the database login that acquired it, and every new grant to an authority epoch. Its SHA-256 (LF bytes) is `1ee767f48932fac6aa908f099ac214f0e75b46f3310184b1f1720be859c503e0`, pinned in `src/persistence/ledger-reconciler.ts` and in two test files. An earlier draft (`d4147f19…`) was never applied to a retained database; a database that records it is refused with `migration-changed`.

### 35.2 Six roles, two Authority slots

| Role                | Used by                            | Connection limit |
| ------------------- | ---------------------------------- | ---------------- |
| `aquadive_migrator` | Schema owner; runs migrations      | 4                |
| `aquadive_app`      | Authority, **slot a** (`--slot a`) | 32               |
| `aquadive_app_b`    | Authority, **slot b** (`--slot b`) | 32               |
| `aquadive_reader`   | Read-only access                   | 16               |
| `aquadive_identity` | Identity runtime                   | 16               |
| `aquadive_auditor`  | Ledger reconciler                  | 2                |

- The two slots have **separate passwords** and **identical direct privileges**. Neither belongs to another role or has members. `bootstrapRoles` refuses equal passwords.
- Migration 0011 checks the exact privileges of both slots once, when it is applied. At every start, the Authority harness checks that the slots are still configured alike (`verifyAuthoritySlots`). It refuses with stage `role` and `slot-inventory`, `slot-roles` or `slot-privileges`.
- That startup check cannot see passwords. It also accepts a privilege added to **both** slots, unless another startup check refuses it.
- Both pools of one process must use the same slot. Otherwise the keeper refuses to acquire (`slot-mismatch`) and does not retry.

### 35.3 What the database enforces

The login is always `session_user`, the authenticated login. `SET ROLE` does not change it, and no statement of the application roles can supply another value; only a superuser can bypass this.

| Action                                                             | Rule                                                                                 | Refusal |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------- |
| Acquire the lease                                                  | Next epoch, and `holder_login` must be the acquiring session's own login             | `AQ040` |
| Commit an acquisition                                              | Exactly one matching audit row, with the new holder's login, in the same transaction | `AQ041` |
| Renew or release                                                   | Same holder, epoch and login; only the holder's login can do it                      | `AQ040` |
| Fenced write (chains, rounds, reveals, audit, round-scoped ledger) | Epoch current, lease unexpired, and held by this login                               | `AQ001` |
| New ledger grant                                                   | Must name an epoch                                                                   | `AQ042` |
| New ledger grant                                                   | Epoch current, lease unexpired, and held by this login                               | `AQ001` |

- **Audit attribution.** The database stamps `audit_log.db_login` on every new row and overwrites a supplied value.
- **Epoch-fenced grants.** `GrantCommand.authorityEpoch` is required. The caller takes it from its own held lease when it accepts the command, never from a client and never from a fresh read of the lease table. The wallet and the store pass it on unchanged. `AQ001` becomes `stale-epoch`; a command without a valid epoch is `invalid` before it reaches the database.
- **Lock order: account row, then lease row**, now for grants too (§34.18). The grant check locks the lease row `FOR KEY SHARE`, so a takeover waits for a grant that already passed it, and a grant waits for a takeover in progress. Do not run a ledger unit inside `LeaseKeeper.fenced()`.

### 35.4 Restart, handover and takeover

| Situation                        | Behaviour                                                                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Planned handover (A → B → A)     | The holder releases; the other slot can acquire at once, with the next epoch. Only the new holder's login can then write and grant               |
| Crash takeover by the other slot | The standby waits until it has seen the lease unchanged for a full TTL. Afterwards the crashed process can do nothing, with the old or new epoch |
| Restart on the same slot         | Same login, so only the **epoch** separates the processes. The old one is refused, grants included, also after it reconnects                     |
| Holder reconnects                | New sessions of the same login keep its rights, without a new epoch                                                                              |
| Expired lease                    | Authorizes nobody, not even its own login with its own epoch                                                                                     |

**A login is not a process.** Holder-Binding identifies a database login. The epoch stops a **stale** process; it is not a secret. Whoever has the holding slot's credential can read the current epoch and write under it.

### 35.5 Ledger outcomes

- **Historical grants.** A grant committed before 0011 has no epoch (NULL). It stays unchanged and unattributed: there is no backfill, and the reconciler does not report it. Every new grant needs an epoch. A schema owner or superuser who disables the trigger could still store one without; it would look like a historical grant.
- **Replay across epochs.** The epoch is recorded but is not part of the business fact. Repeating a committed grant answers `replayed` with the original epoch, whoever asks, and writes nothing. A changed amount is a `conflict`.
- **Uncertain COMMIT.** If the connection is lost during `COMMIT`, the answer is `unavailable` with `applied: "unknown"`. Nothing is retried automatically. The caller repeats the **same** command; a new holder authorizes it again under its own epoch.

| After an uncertain COMMIT and a takeover | Old process, old epoch | New holder, new epoch             |
| ---------------------------------------- | ---------------------- | --------------------------------- |
| It had committed                         | `replayed`             | `replayed`, original epoch        |
| It had not committed                     | `stale-epoch`          | Applied once, under the new epoch |

- **Expiry is checked at transaction start, not at commit.** "Unexpired" compares `expires_at` with `now()`, which PostgreSQL fixes when the transaction begins. A transaction that began before the expiry can therefore commit shortly after it. What the lock guarantees is the order against a takeover: nothing that passed the check commits after the next epoch does. A release does not wait for such a transaction.

### 35.6 Upgrade and rollback

**Upgrade (maintenance window; the database must be dedicated and prepared as in §34.16):**

1. **Stop every runtime**, both Authority slots and the identity runtime, and close all other sessions of the AQUADIVE roles. The migration takes exclusive table locks. Sessions left open would also survive the password rotation below.
2. Take a backup and **verify that it restores**. It is the basis of any rollback. AQUADIVE's own dump and restore procedure is not yet qualified (§35.9).
3. Build this code (`npm run build`).
4. **Bootstrap the six roles and rotate the credential of `aquadive_app`.** As a superuser, run `dev/pg-roles-dev.cjs --database <name>`, one database at a time, with these environment variables:
   - `AQUADIVE_PG_ADMIN_URL`: the superuser connection;
   - `AQUADIVE_APP_DB_PASSWORD`: a **new** password;
   - `AQUADIVE_APP_B_DB_PASSWORD`: its own password, different from the one above;
   - `AQUADIVE_MIGRATOR_DB_PASSWORD`, `AQUADIVE_READER_DB_PASSWORD`, `AQUADIVE_IDENTITY_DB_PASSWORD`, `AQUADIVE_AUDITOR_DB_PASSWORD`: the tool always sets all six, so supply the current value to keep it.

   This creates `aquadive_app_b` and gives it CONNECT. **It must run before the migration**, which otherwise refuses (`AQ010`).

5. Start slot a with `--slot a --migrate 1`. Its `AQUADIVE_DATABASE_URL` uses `aquadive_app` with the new password; `AQUADIVE_MIGRATION_DATABASE_URL` uses the migrator.
6. Start slot b with `--slot b`; its `AQUADIVE_DATABASE_URL` uses `aquadive_app_b`.

- The migration runs in one transaction and changes no existing value. It refuses, with nothing applied, if a role is missing (`AQ010`), if 0006's constraints are not exactly as expected (`AQ010`), or if the final self-check fails (`AQ011`).
- A lease that was still held before the upgrade belongs to no known login. Nobody can renew it, release it or write under it; a new process takes it over after the usual waiting period.
- **Later rotations:** run step 4 again with a new password for one slot, then restart that slot's process. Sessions that are already open keep running until then. The other slot is not affected.

**Rollback: an old build cannot simply be restored once 0011 is applied.**

- **Allowed:** stop every runtime, then restore the verified pre-migration backup together with the old build. Anything written after the upgrade is lost. The alternative is a new, approved forward migration.
- **Not allowed:** restoring only the old code. Its Authority harness and identity runtime refuse the newer schema (`migrations` / `ahead`), its migration tool refuses the unknown migration, its reconciler reports `schema-mismatch`, and its grants name no epoch (`AQ042`). The first three refusals are read from the code; they were not run with an old build.
- **Not allowed:** removing 0011 by hand. 0006's rule that a grant has no epoch cannot return once a grant carries one.
- **Do not rely on the database to stop old Authority code.** An old acquisition is refused while the lease is unbound (tested) or was last held by slot b. If slot a held it last, reading the guard shows that an old process on `aquadive_app` would be accepted, because the stored login still matches. The header comment of 0011 ("cannot acquire the lease afterwards") is too broad on this point. The startup refusal above is what stops an old build.

### 35.7 Qualification history

**Original Stage B (2026-12-28): CONDITIONAL PASS.** 476 distinct test cases ran: **470 passed, 6 failed**. No failed test was retried. By the owner's rule, the full regression and the five planned grant and takeover runs were not started. Both causes were defects in the tests, not in the product code:

| Test defect                                                                                                                                                                                   | Failed cases                                    | FIX1 correction                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------ |
| `holder-binding.test.ts` read the standby's connection ID **before** a write that must be refused. `pg-pool` drops the connection of a failed query, so the later comparison could never hold | 5: the handover test, and four that followed it | Read the ID after the refusal. No assertion changed    |
| `pg-fence-race.test.ts`, T4, expected only the stake at the old epoch. The funding grant is now recorded there too                                                                            | 1, in all five planned runs                     | Expect both keys: `[key]` became `[grantKey(p!), key]` |

**FIX1** changed those two test files only, one moved line and one expectation. The other 32 files, migration 0011 included, are the bytes that Stage B tested.

**Results.**

| Set                                                      | Passed           | Failed | Note                                                                                                     |
| -------------------------------------------------------- | ---------------- | ------ | -------------------------------------------------------------------------------------------------------- |
| Migration probes (Stage B, external script)              | 35 of 35         | 0      | Upgrade with a held lease and an old grant; fresh and upgraded schemas identical; refusals leave nothing |
| `holder-binding.test.ts` (FIX1)                          | 51 of 51         | 0      | 50 together, the credential rotation separately                                                          |
| `pg-fence-race.test.ts` (FIX1), five runs                | 5 of 5 each      | 0      |                                                                                                          |
| Grant and takeover set (FIX1), five runs                 | 10 of 10 each    | 0      | A selection from `holder-binding.test.ts`                                                                |
| Full regression (FIX1), 83 files                         | 2203             | 0      | 2011 in 80 files, 192 in the 3 files that must run alone; 12 not run                                     |
| **Consolidated, Stage B and FIX1, repeats counted once** | **2209 of 2215** | **0**  | 6 never run                                                                                              |

- **The consolidated figure is combined evidence, not one run.** For a case that ran more than once, the latest result counts. The rows above overlap and must not be added.
- **The 12 cases not run in the regression** are the 6 below and 6 that need the cluster to themselves. Those 6 passed separately: 5 in the original Stage B, the credential rotation in FIX1.
- **Never run (6):**
  - 5 `todo` placeholders in `memory-chain-store.test.ts` (process restart). They have no test body. They name future work: indices and reveals surviving a restart, index uniqueness across processes, atomic reservation and audit, encrypted checkpoints, and classifying rounds left open by a crash.
  - 1 check of the Linux reference host (glibc 2.39), which cannot run on Windows.
- Type checks, ESLint, Prettier, the build and the engine integrity check passed. The server log had no deadlock, and each of the 33 lock timeouts in FIX1 was matched to a test that provokes one on purpose.

**Takeover races (T5), five FIX1 runs together:**

| Measure                                     | Total |
| ------------------------------------------- | ----- |
| Seeded takeover attempts (200 per run)      | 1000  |
| Ledger operations                           | 3974  |
| … accepted                                  | 2058  |
| … refused as `stale-epoch`                  | 1916  |
| **Reported as successful after a takeover** | **0** |
| Reconciliation findings                     | 0     |

- **All five runs used the same seed** (`164700198`). They repeat largely the same schedule with different execution timing; they are not five independent samples.
- **This is correctness evidence, not a benchmark.** The counts, waits and durations establish no throughput, latency or takeover-time figure. The ledger target of docs/09 §29 is still unmeasured.

### 35.8 Evidence

Outside the repository. Every entry of both manifests was verified again before this record was written, and the committed source, test and migration files match the qualified hashes.

| Folder                            | Manifest entries | SHA-256 of `SHA256SUMS`                                            |
| --------------------------------- | ---------------- | ------------------------------------------------------------------ |
| `p89-holder-binding-stage-b`      | 104              | `98e046376fa0e3c4a6d3b2573840b8ad7b60a3efdbf7f632f984509807feb22d` |
| `p89-holder-binding-stage-b-fix1` | 191              | `f2292f2e7b6d0c7a4d0bbae84142b52e1dfe2a2ede0823d668fe069ab0fe2d02` |

### 35.9 Still open

- **HB-6, forced takeover by a compromised standby.** A standby credential can acquire a live lease at any time, because the waiting period is a rule of `lease.ts`, not of the database. It can also hold a lock on the lease row. The takeover is audited under its own login, but not prevented. Accepted for offline local development only; **a separate decision is required before network activation.**
- **HB-7, further authorization controls (deferred):** per-lease secrets and restricted database functions.
- **HB-8 (deferred):** a cap on the lease expiry, and a mandatory audit row for a release.
- **O-6:** detection of privilege drift after startup. `verifyAuthoritySlots` runs at startup only. _(2026-12-28: implemented and qualified on Windows; §36.)_
- **D-O9-5:** closure evidence, the migrator's remaining advisory lock and the other ways to fill the lock table. _(2026-12-28: decided, J-1 – J-7; §37.)_
- **Role membership coverage** (§34.18): needs a final decision before O-9 can close. _(2026-12-28: accepted for the Windows development scope; §36.8.)_
- **A10:** concurrent schema changes.
- **Dump and restore** qualification. The rollback in §35.6 depends on a working restore.
- **`pg_hba.conf`** deployment protection.
- **Linux qualification.**
- **Final P8-9 closure.**
- **Deferred maintenance:** the "subject lock" comment in `src/ledger/reconciliation.ts` (§34.18), and the header comment of 0011 noted in §35.6. An applied migration must not be edited, so the second correction lives here.

**Next proposed task:** a read-only O-6 architecture review. It needs its own authorization. _(Done; §36.)_

## 36. O-6 privilege drift detection (2026-12-28)

**Status: IMPLEMENTED; Windows PostgreSQL 16.16 qualification PASSED on the evidence of Stage B and FIX1, accepted by the owner for a local development checkpoint.** Stage B alone was a conditional pass with one failed test; it stays on record in §36.7. This is Windows development evidence, not Linux qualification and not production readiness. The ledger is still not wired to gameplay. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.** Code, tests and this record are committed together, locally, on top of `18b5bbd`; not pushed at the time of writing.

**This is periodic detection, not continuous protection.** Between two checks, drift is not seen.

### 36.1 The policy

`src/persistence/privilege-policy.ts` holds the exact expected state of the database for the six roles (§35.2), PUBLIC and every other grantee. It is written down independently, from migrations 0001 to 0011 and the role bootstrap. It is never read from a database, and a test derives it a second time from the migration files. Each Authority slot has its own comparison, so the same change to **both** slots is found too (§35.2 could not see that).

| Compared                 | Content                                                                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session                  | The runtime's own login; `session_replication_role`                                                                                                                                   |
| Roles                    | Attributes, membership in either direction and ownership, for all six roles, the reader included                                                                                      |
| Grants and owners        | Database, schemas, tables, columns, sequences and functions, for every grantee; in system schemas, only the grants made to the six roles                                              |
| Fence objects            | Every application trigger and function (body hash included), the three constraints the fence relies on (**since 2026-12-30 the whole schema, §41**), no row security, no rewrite rule |
| Settings                 | Stored settings of the six roles and the database; parameter grants                                                                                                                   |
| Isolation, advisory lock | The checks of §34.16 (all six roles) and §34.15 (the connected role)                                                                                                                  |
| Migrations               | `schema_migrations` equals the server's files                                                                                                                                         |

- A missing, additional or repeated entry is a finding, and so is a malformed or unexpectedly empty answer.
- **Not compared:** passwords, `pg_hba.conf`, connection limits, password expiry, most of the server configuration, PUBLIC grants on system objects other than the advisory-lock functions, other databases' objects, default privileges, types, languages, foreign data and large objects. (Until §41 also every other column, index and constraint.)
- **Correction (2026-12-28, from reading the code; not run).** The line above is too broad about ownership and too short about large objects:
  - **Ownership is covered more widely.** For the five roles other than the migrator, the policy expects that they own nothing in the whole cluster. An object of theirs of any kind, a large object or one in another database included, is therefore a critical `ownership` finding.
  - **Not seen:** large objects owned by the migrator or an administrator, grants on large objects, their content, and PUBLIC's right to execute the large-object functions.
  - **A finding does not say who made the change.** A role may be able to cause a critical finding on its own login and so stop every runtime (§37.4).
- **A new migration needs a matching policy change.** Stop every runtime before changing roles, grants or migrations; a running one reports the change as drift.

### 36.2 Two classes of finding

| Class                  | Meaning                                                                 | Findings                                                                                                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Critical: STOP**     | Ownership, fencing, transactions or durability can no longer be trusted | Excess write or DDL privilege, grant option, ownership, elevated role, role membership, changed trigger, function or constraint, replication role, parameter grant, unsafe or unknown setting, wrong session login, malformed catalog answer |
| **Noncritical: DRAIN** | They can still be trusted                                               | Missing privilege, extra read access, advisory privilege, database isolation, known settings, role attributes such as inheritance, migrations                                                                                                |

- **The first STOP finding is final at once.** The check ends there: no further query is sent, nothing is read a second time, and the check's connection is destroyed.
- **A DRAIN finding is read once more, immediately.** Only a second check that passes clears it. If the second check finds drift, fails or times out, the drift is confirmed. New acquisitions and identity work are blocked meanwhile; the running round continues.
- Confirmed drift is final for the process. It can only rise from DRAIN to STOP.
- **Nothing is ever repaired automatically.**

### 36.3 When it is checked

| Moment                          | Authority harness                                                                                                                               | Identity runtime |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Startup, after the older checks | Any finding refuses: stage `privileges` and the reason. A check that cannot be completed: stage `database`                                      | The same         |
| While running                   | Every 10 s, as standby and as holder                                                                                                            | Every 10 s       |
| Before taking the lease         | Current evidence is required while the lease row is locked, and **again right before COMMIT**. Otherwise the acquisition is rolled back         | n/a              |
| After taking the lease          | A **fresh** check, begun after the acquisition, before recovery or any other write. If it does not pass, the process ends and the lease expires | n/a              |
| Planned handover                | A **final** check, begun after the durable halt, right before the lease is released (§36.4)                                                     | n/a              |

**Evidence.** A passing check counts from its **start**, for at most 30 s, on the monotonic and the wall clock, whichever says more. A clock jump of 1 s or more discards it. A failed or late check, or a new connection, never renews it.

| Provisional timing (approved for development) | Value |
| --------------------------------------------- | ----- |
| Check interval, start to start                | 10 s  |
| Statement timeout                             | 2 s   |
| Deadline of a whole check                     | 5 s   |
| Maximum evidence age                          | 30 s  |

**Connections.** A check is one `REPEATABLE READ, READ ONLY` transaction on the runtime's data pool, always rolled back, without row or advisory locks. Checks never overlap. One that fails, is late or finds a STOP has its connection destroyed. A check that cannot be completed is `unavailable`, not drift: it is repeated at the next interval while the evidence ages.

### 36.4 What the Authority does

| Situation                                                             | Response                                                                                                         | Lease        | Exit |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------ | ---- |
| Startup check refuses                                                 | Never listens, never touches the lease                                                                           | Untouched    | 2    |
| STOP finding, also during a drain                                     | At once: the lease is ended locally, publication is revoked, spectators are cut, the Authority process is killed | Expires      | 8    |
| Confirmed DRAIN finding while publishing                              | Planned drain (§24): the open round completes, then the final check                                              | See below    | 8    |
| Confirmed DRAIN finding, but nothing is being published (standby too) | Ends at once                                                                                                     | Not released | 8    |
| Evidence older than 30 s, publishing                                  | Planned drain, then the final check                                                                              | See below    | 3    |
| Evidence older than 30 s, holder that does not publish yet            | Ends at once                                                                                                     | Expires      | 3    |
| Evidence older than 30 s, standby                                     | Keeps running, but cannot acquire until a check passes                                                           | n/a          | none |

| Final check before a planned release | Lease                 | Exit                            |
| ------------------------------------ | --------------------- | ------------------------------- |
| Passes                               | Released              | Unchanged (0 for a plain drain) |
| Only DRAIN findings                  | Released              | 8                               |
| STOP finding                         | Not released, expires | 8                               |
| Cannot be completed                  | Not released, expires | 3 instead of 0                  |

If the lease is not released, a healthy standby takes over only after the usual waiting period (§35.4).

### 36.5 Readiness and the identity runtime

- **Readiness:** without current evidence, `/health/ready` is `not-ready`, for the Authority harness and the identity runtime. It reads the cached result and sends no query.
- **Identity, no current evidence:** new guests, session checks and tickets are refused with HTTP 503. **Logout keeps working.** Service resumes when a check passes.
- **Identity, confirmed drift:** the runtime shuts down gracefully with exit 8. Until then it refuses the same requests. Logout is refused only after a STOP finding, because the database itself is then in doubt.
- **Identity startup refusal:** exit 1.
- **Logs and metrics** carry fixed reasons, role categories and counters only: `aquadive_privilege_state`, `aquadive_privilege_evidence_age_ms`, `aquadive_privilege_checks_total`, `aquadive_privilege_drift`.

### 36.6 Recovery after exit 8

1. **Do not restart automatically.** While the drift remains, startup refuses.
2. Stop every other runtime that uses the database.
3. Read the reason and the role category from the log. Object names are deliberately not logged; compare the database with the policy to find the object.
4. Find out who made the change and what was written since. **Detection undoes nothing that was already committed.**
5. Correct the database deliberately, as its administrator. If the integrity of the data is in doubt, do not continue on it.
6. Start the runtime again. The startup check and, for the Authority, the check after acquisition must pass.

Exit 3 means that the privileges could not be verified, not that drift was found. Restore database access first.

### 36.7 Qualification history

**Original Stage B (2026-12-28): CONDITIONAL PASS.** Focused set: **254 passed, 1 failed**; 11 cases that need the cluster to themselves passed. By the owner's rule, the full regression was not started.

| Stage B finding                                                                                                                                                                                                                                               | Outcome in FIX1                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **The failed test**, `authority-e2e.test.ts`, O-6 stop case: it expected `privileges` / `privilege-excess`. The restart **was** refused, but by the older least-privilege check, which runs first: `role` / `privileged-role`                                 | Expectation corrected. A second restart, with a disabled trigger, now covers a refusal by the policy itself |
| **A second wrong expectation in the same case**, seen by an external probe: the next epoch is not always +1. A standby may acquire, fail its check after the acquisition and exit, so the next owner gets +2                                                  | The test now accounts for every owner and epoch in the audit log                                            |
| **Confirmation window.** STOP findings were still read twice then. The holder kept writing and publishing in between: about 50 ms normally, **2.2 s with a blocked catalog query**. In that time it stored the end of one round and opened betting on another | Rejected by the owner. **STOP is now immediate**, without confirmation                                      |
| **Release after a short drain.** STOP drift that appeared during a drain shorter than one interval went unnoticed, and the lease was released                                                                                                                 | Final check before every planned release                                                                    |
| **Direct ledger store.** Called directly, the stopped process's store accepted a new grant until the lease expired. A repeated grant was credited once                                                                                                        | **Not changed. Still open** (§36.10)                                                                        |
| **Membership coverage (O6-7).** Membership, elevated attributes, inheritance, unsafe settings and parameter grants were found for each of the six roles, the reader included, from all three runtime logins                                                   | Not repeated (§36.8)                                                                                        |

The clean policy matched exactly for all three runtime logins, on a fresh database and on databases upgraded from 0008 and 0010.

**FIX1** changed 8 of the 18 files. The policy file is unchanged. The five focused files then gave **259 passed, 0 failed**.

**Nine publishing Authorities with a blocked catalog query.** A proxy recorded every statement and reply. After the critical finding had reached the process:

- no newly initiated protected SQL statement or COMMIT;
- no new round, no new betting phase and no spectator frame;
- the blocked query was never sent, the exit code was 8, and the lease was not released;
- **one COMMIT was already on its way.** It had been sent 9 ms before the finding and completed 12 ms after it. A statement already sent cannot be recalled.

In only one of the nine runs was a betting phase due soon enough (about 1.7 s) to be missed within the observed time. It did not open.

**Observed times.** Detection and response are separate; the total exposure is their sum.

| Measure                                                      | Observed                                  |
| ------------------------------------------------------------ | ----------------------------------------- |
| **Detection:** drift committed → finding reached the process | 4–10 s (governed by the 10 s interval)    |
| **Response:** finding → spectators cut off                   | 3–6 ms                                    |
| **Response:** finding → Authority process gone               | 5–10 ms                                   |
| Finding → parent process ended                               | 0.06–2.0 s                                |
| Final check completed → COMMIT of the release sent           | 6–9 ms (81–171 ms after that check began) |

**These are Windows observations, made through a tracing proxy under load. They are not benchmarks and not production guarantees.** With a slow or unavailable database, detection takes longer; the evidence limit of 30 s then ends the work instead.

### 36.8 Regression

**86 server test files, 2409 distinct cases: 2398 passed, 0 failed, 11 not run** in this qualification. The 2398 are 2200 in the main set, 192 in three files run alone and 6 cluster-exclusive cases.

| Not run | Cases                                                    | Reason                                                                           |
| ------- | -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 5       | Six-role drift cases (O6-7) in `privilege-drift.test.ts` | Passed in the original Stage B; not repeated on FIX1, by the owner's instruction |
| 5       | `todo` placeholders in `memory-chain-store.test.ts`      | No test body (§35.7)                                                             |
| 1       | Linux reference host check                               | Cannot run on Windows                                                            |

- **O6-7 is accepted by the owner for the current Windows development scope.** Its evidence is from Stage B only. The policy file has not changed since, but the monitor and that test file have, so **this is not fresh FIX1 evidence**.
- **Two checks of external diagnostic probes failed in FIX1.** They are not repository tests, are not in the figures above, and stay recorded as failures:
  - `authority-stale` looked for a round boundary while a catalog query was blocked. That run had one long round, so there was none. Other traces show writes and lease renewals continuing under the same lock.
  - `fix1-owner` predicted which of two runs would show the extra standby. Both paths (epoch +1 and +2) occurred and are fully explained by the audit log; the prediction was wrong.

### 36.9 Evidence

Outside the repository. Every entry of both manifests was verified again before this record was written, and the 18 committed source and test files match the qualified FIX1 hashes. Migration 0011 is unchanged (§35.1).

| Folder                | Manifest entries | SHA-256 of `SHA256SUMS`                                            |
| --------------------- | ---------------- | ------------------------------------------------------------------ |
| `p89-o6-stage-b`      | 134              | `c898a0226f7e7bc4343e2914e847d79a8d2e89429d0c73270281717eb0995281` |
| `p89-o6-stage-b-fix1` | 256              | `02201ce3c54aae53e3365ff09a416677cf571eed9188018fef3a904a4654d812` |

### 36.10 Still open

- **Direct ledger-store admission after STOP.** The ledger store does not know the monitor. Called directly, it accepts new work until the lease expires.
- **Mandatory for P8-10: synchronous monitor admission.** Every protected ledger unit, retries included, must ask `fresh()` in the same synchronous step that starts it. The contract is a comment in `privilege-monitor.ts`; nothing enforces it yet. An integration test on PostgreSQL must prove it.
- **DRAIN rules for bets.** Admitting new bets and settling bets already accepted need separate rules. After a DRAIN verdict `fresh()` stays false, so settlement needs a rule of its own. Owner decision, with P8-10.
- **Blind window of periodic detection.** Drift is unseen until the next check. Drift that appears and is undone between two checks can be missed.
- **Interval between the final check and the release.** Drift that appears in it can be missed.
- **Restored database:** O-6 was not qualified on one.
- **HB-6, HB-7, HB-8** (§35.9).
- **Pre-0011 compatibility:** the finding on old Authority code (§35.6) needs targeted verification before deployment or network activation.
- **D-O9-5:** closure evidence, the migrator's remaining advisory lock and the residual lock-table risks. _(2026-12-28: decided, J-1 – J-7; §37.)_
- **A10:** concurrent schema changes.
- **Dump and restore** qualification.
- **`pg_hba.conf`** deployment protection.
- **Final Linux qualification.**
- **Final P8-9 closure.**

## 37. D-O9-5: residual-risk decisions and O-9 closure evidence (owner decisions 2026-12-28)

**Status: decisions recorded; one test corrected, NOT yet run on PostgreSQL.** This step changes two documents and `test/persistence/lease.test.ts`. No production source, migration, privilege, O-6 policy or cluster setting changed, and no database was used. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.** Local on top of `eab8c3e`; uncommitted at the time of writing.

**How to read the claims below.**

| Label                 | Meaning                                                                                |
| --------------------- | -------------------------------------------------------------------------------------- |
| **Verified**          | Observed on Windows PostgreSQL 16.16, with a recorded evidence folder                  |
| **Static analysis**   | Read from the code or known from PostgreSQL's documented behaviour; not run here       |
| **Unverified**        | An assumption or scenario that nothing has tested                                      |
| **Local-only accept** | Accepted by the owner for isolated, offline development; not for any network operation |

### 37.1 Owner decisions

- **J-1 — Migrator advisory lock: APPROVED.** Of the six roles, only `aquadive_migrator` keeps `pg_advisory_xact_lock(bigint)`. The migration lock and the O-6 policy stay as they are. The condition is custody of the migrator credential (§37.5). This replaces "provisional until D-O9-5 is decided" (§34.18).
- **J-2 — Large objects: APPROVED FOR LOCAL DEVELOPMENT.** The large-object functions are not revoked now. The risk stays (§37.3), and a separate decision is required before network activation. **Large-object protection is not complete.**
- **J-3 — Lock-table availability: APPROVED FOR LOCAL DEVELOPMENT ONLY.** The residual risk in §37.3 is accepted in the isolated offline environment. Exhaustion must not be induced. Monitoring, credential protection and administrative recovery remain deployment requirements.
- **J-4 — O-6 forced shutdown: APPROVED FOR LOCAL DEVELOPMENT ONLY.** The fail-closed STOP stays. Its availability risk is recorded in §37.4. A separate decision is required before network activation.
- **J-5 — `pg_hba.conf`: APPROVED.** It is a **mandatory deployment and network-activation gate**, not a separate condition for closing O-9 in development. It is still required. Earlier records that list it as open before O-9 can close (§34.14, §34.16) are superseded on that point only.
- **J-6 — O-9 stays OPEN: APPROVED,** until Linux qualification and every remaining applicable O-9 requirement are satisfied.
- **J-7 — Consolidated qualification: APPROVED IN PRINCIPLE.** The remaining Windows work is combined where that is technically sound; Linux qualification runs once, on the final accepted state. Each run needs its own authorization (§37.8).

### 37.2 O-9 closure evidence

The criteria are those of §34.9.

| #   | Criterion                                                   | State                          | Evidence or gap                                                                                                                            |
| --- | ----------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | PUBLIC executes no advisory function in a prepared database | **Verified** (Windows)         | §34.14. An unprepared database stays open; the roles cannot connect to one after isolation (§34.16)                                        |
| 2   | Identity, auditor and reader are refused (`42501`)          | **Verified** (Windows)         | §34.14, live calls                                                                                                                         |
| 3   | Only the needed function remains                            | **Verified** (Windows)         | §34.18: both Authority logins hold none (slot b since §35); only the migrator keeps `pg_advisory_xact_lock(bigint)`                        |
| 4a  | Bootstrap, fresh and upgrade migrations, regression, races  | **Verified** (Windows)         | §34.17, §34.18, §35.7, §36.7, §36.8. Migrations ran as the migrator, one runner at a time                                                  |
| 4b  | **Concurrent** migrations                                   | **GAP, not qualified**         | §37.6: the earlier passes used superuser runners. Test corrected, not run                                                                  |
| 5   | Roles cannot connect to other databases                     | **Verified** (Windows)         | §34.16, by CONNECT privileges on a dedicated cluster. `pg_hba.conf` is a deployment gate (J-5)                                             |
| 6a  | A new database is closed; privilege rollback                | **Verified** (Windows)         | §34.14, §34.16                                                                                                                             |
| 6b  | Dump and restore, and O-6 on a restored database            | **OPEN, not run**              | §34.6, §36.10                                                                                                                              |
| 7   | Remaining app and migrator capabilities decided             | **Decided** (2026-12-28)       | App: none (§34.18). Migrator: J-1. Large objects and the lock table: accepted for local development only (J-2, J-3)                        |
| 8   | Qualified on Windows, then on Linux                         | **OPEN**                       | Windows: 4b and 6b are missing. Linux: not started                                                                                         |
| –   | Startup enforcement (D-O9-4)                                | **Verified** (Windows)         | §34.15, with the limits listed there                                                                                                       |
| –   | Drift detection (O-6) and role membership (O6-7)            | **Verified** (Windows)         | §36.7, §36.8. O6-7 rests on the original Stage B. Periodic, not continuous                                                                 |
| –   | Lock-table exhaustion (harm 2, §34.1)                       | **Not prevented, not induced** | Advisory path closed for five of six roles. The other paths are static analysis (§37.3); no closing measurement will be made by exhaustion |

### 37.3 Residual lock-table and large-object risk

PostgreSQL's shared lock table is one fixed-size table for the whole cluster. If it is full, statements of **every** session can fail with "out of shared memory". That is an availability problem, not a loss of integrity.

**Static analysis; none of this was run, and the list is not claimed to be complete.**

| Path                                                                                                       | Which credential        |
| ---------------------------------------------------------------------------------------------------------- | ----------------------- |
| Many advisory locks in one transaction (also allows blocking the computable migration key)                 | Migrator only (J-1)     |
| Many large objects created and then removed in one transaction: each removal locks one object until COMMIT | Any of the six roles    |
| Many nested savepoints that each write: each open one holds a lock on its own transaction ID               | Any role that can write |
| Many different tables and indexes locked in many sessions; bounded by their number and by the connections  | Any role                |
| Many tables created or locked in one transaction                                                           | Migrator, as the owner  |

- **Large objects** also allow data to be stored outside the AQUADIVE tables, and so disk use. PUBLIC may execute most large-object functions by default, and `prepareSchema` does not change that. `default_transaction_read_only` on the reader and the auditor is a default that a session can switch off, not a protection.
- **What limits the damage today:** separate credentials, connection limits per role, isolation from other databases, loopback only. Role timeouts are defaults that a session can change; they are not a security boundary.
- **What does not exist:** no monitoring of lock-table use, no alert, no cap per role. Do not describe these as operational.

### 37.4 O-6 as an availability risk: forced shutdown

O-6 stops on a critical finding, for **every** runtime of the database: both Authority slots and the identity runtime compare all six roles (§36.1). Startup then refuses until an administrator has corrected the database. So whoever can cause a critical finding can keep the service down.

| Scenario                                                                                                                                                                  | Label                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| An **administrator** stores an unsafe setting on any one of the six roles (`ALTER ROLE … SET synchronous_commit = off`): found from all three runtime logins, as STOP     | **Verified** (§36.7)                               |
| A **role itself** stores such a setting on its own login. PostgreSQL lets an ordinary role change its own session defaults, and the policy does not ask who made a change | **Verified** (2027-01-01, §46.2): all eight logins |
| A role other than the migrator **creates a large object**. It then owns an object, which the policy reports as `ownership`, also STOP                                     | **Verified** (2027-01-01, §46.2): seven logins     |

- One compromised credential, even the reader's, is therefore enough to stop both slots, the identity runtime and the verifier and to block their restart (§46.2).
- This is the intended direction of failure: it costs availability, not integrity.
- **Recovery:** §36.6. Also stop using the credential first and replace it; otherwise the change can simply be repeated. For a stored setting, the administrator's correction is `ALTER ROLE … RESET …`.
- **Before network activation:** decide whether STOP is the right response to these cases. They were tested on 2027-01-01 (§46.2).

### 37.5 Required operational safeguards

**These are requirements for any deployment. None is claimed to be implemented or operating.**

1. **Migrator credential.** Keep it out of every runtime's configuration. Supply it only for a migration, in a maintenance window with all runtimes stopped, then remove it. Rotate it after suspected exposure. It owns the schema, so it is far more powerful than its advisory lock.
2. **All six credentials:** separate, stored as secrets, and rotated with `dev/pg-roles-dev.cjs` or its successor (§35.6).
3. **`pg_hba.conf`** (J-5): allow only the expected role, database and source address.
4. **Monitoring and alerts** for lock-table use, long transactions, long lock waits, unusual connection counts, large objects, and exits 3 and 8.
5. **Administrative recovery:** a reserved superuser path, and a tested procedure to end sessions, disable a compromised login and restore the policy.
6. **Separate owner decisions before network activation:** J-2, J-3, J-4 and HB-6.

### 37.6 Concurrent migration: the gap and the corrected test

**The gap.** `lease.test.ts`, "are recorded once, are idempotent, serialize concurrent runners and refuse changed files", started its four concurrent runners with the **superuser** connection. A superuser bypasses privilege checks, so its earlier passes say nothing about four concurrent `aquadive_migrator` runners. Other suites do migrate as the migrator, but one runner at a time.

**The correction (test only; `src/persistence/migrate.ts` unchanged).**

| Guarantee            | How the test now checks it                                                                                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Role                 | Each of the four sessions logs in as `aquadive_migrator`. `verifyAdvisoryPrivileges` passes, as before `--migrate 1`; `session_user`, `current_user` and "not a superuser" are asserted |
| Real competition     | An administrator session holds the migration lock until all four runner sessions are seen waiting for it. Nothing has been created at that point                                        |
| No duplicates        | Exactly one runner applies all 11 migrations, the other three none. All 11 records were written by one transaction                                                                      |
| Inventory, checksums | Version and SHA-256 of all 11 equal the files; a repeated run applies nothing                                                                                                           |
| Final state          | Owners, grants, triggers, functions and constraints equal the O-6 policy, read by the administrator; no advisory lock is left                                                           |
| Changed file         | Still refused with `migration-changed`                                                                                                                                                  |

- The earlier assertions are all kept. There is no retry.
- **Limits used:** the runners use the migrator's stored limits (statement 60 s, lock 10 s). `--migrate 1` uses the shorter pool defaults (5 s and 2 s). So a second real migration that waits longer than 2 s is expected to fail with a lock timeout and apply nothing (static analysis). It can then be started again by hand.
- **Status: type checks, ESLint and Prettier pass. NOT run on PostgreSQL.** Until it passes there, row 4b of §37.2 stays a gap. _(2026-12-29: passed on Windows with 12 migrations; §38.6.)_

### 37.7 Still open

**Needed for O-9:**

- Concurrent migration qualification (§37.6). _(2026-12-29: passed on Windows; §38.6.)_
- Dump and restore qualification, and O-6 on a restored database.
- Linux qualification of the final accepted state.

**Needed for final P8-9 closure as well:**

- **A10:** concurrent schema changes. It needs a test strategy on a disposable database and a separately approved residual-risk decision (§32, D-A10).
- **OD-15a** (permanent currency and its seed migration) and **OD-15b** (grant amount, top-up). _(2026-12-29: decided and implemented; §38.)_
- **Property tests:** whether 1,000 sequences × 100 operations meets "10^5 random operation sequences" (docs/09 §29, §54.3). _(2026-12-28: decided, 100,000 sequences; run on 2026-12-31, §44.)_
- **Ledger performance:** p99 < 20 ms at 500 tx/s, not measured.
- Also recorded as open in docs/09 §54.4: scheduled reconciliation with alerts and stop-new-rounds, PostgreSQL mutation testing, and final financial-integrity acceptance.
- The final closure gate itself (D-CLOSE).

**Needed before deployment, network activation or P8-10:**

- Pre-0011 compatibility (§35.6): before deployment or network activation.
- HB-6: a decision before network activation. HB-7 and HB-8 stay deferred (§35.9).
- `pg_hba.conf` (J-5) and the safeguards of §37.5.
- For P8-10: synchronous `fresh()` admission of every protected ledger unit, and separate DRAIN rules for new bets and for settling accepted ones (§36.10).

### 37.8 Proposed consolidated qualification (NOT authorized)

One private, isolated Windows cluster and disposable databases. Each step needs the one before it, unless stated otherwise.

1. **Concurrent migration:** the corrected test alone, then the rest of `lease.test.ts`.
2. **Dump:** from a database migrated to 0011 that holds test data. Record its privileges first.
3. **Restore:** for each supported method, check which privileges survive. Then prepare the database again, isolate the cluster, and compare data, checksums and privileges with step 2.
4. **O-6 on the restored database:** the policy check from all three runtime logins, and both runtimes start.
5. **Pre-0011 compatibility:** an old build against a 0011 database, and the documented rollback, which uses the restore method of step 3.
6. **A10:** independent of steps 2 to 5, but only after its strategy is approved. It should run last, on its own database.
7. **Clean full regression** on the resulting state, then **Linux qualification** once, separately authorized.

If a step changes production source, a migration or the policy, the steps that depend on it must be repeated.

**Next proposed task:** the read-only A10 test-strategy design. It needs its own authorization.

## 38. AquaCoin economy: migration 0012, Checkpoint 1 (2026-12-29)

**Status: IMPLEMENTED; focused Windows PostgreSQL 16.16 qualification PASSED on the evidence of Stage B, FIX1 and one isolated rerun (§38.6).** The full regression was **not** run: it is deferred to the consolidated qualification after the remaining checkpoints. This is Windows development evidence, not Linux qualification and not production readiness. Nothing in the server calls the ledger or this economy yet. Local on top of `041d2a0`; uncommitted at the time of writing (since committed locally as `08c7273`). **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

**Play money only:** AQC has no real-money value. It cannot be deposited, withdrawn, converted or transferred between players.

### 38.1 Owner decisions

| Decision   | Content                                                                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OD-15a** | The permanent currency is `AQC` (AquaCoin), exponent 2: 1 AQC = 100 minor units                                                                    |
| **OD-15b** | Initial grant 1,000.00 AQC, once per player. Replenishment 500.00 AQC, on the player's request, below 10.00 AQC, at most once per rolling 24 hours |
| **G2-1**   | The initial grant does **not** start the 24 hours                                                                                                  |
| **G2-2**   | The exact initial amount of a new AQC grant is enforced by the application store **and** the database                                              |
| **G2-3**   | The client may choose a request id, for idempotent retries only. It never decides amount, eligibility, time or account                             |

### 38.2 Migration 0012

`migrations/0012_p8_9_economy.sql`, SHA-256 (LF bytes) `16a9dce1c62a74d79ae97f1dc46269c323e6b8d0ca5a77358f9db60d4d0dfaf0`. It adds:

- the `AQC` row, with its house, escrow and issuance accounts;
- a replacement for the key CHECK of 0006, which now also allows `grant:{player}:replenish:{request}`;
- the trigger `ledger_transactions_grant_rules` with its function `ledger_grant_rules()`. Refusals have SQLSTATE `AQ043`;
- three indexes: transactions by account, grants by player, audit rows by action.

It adds no table and no column, and changes no table or column privilege. `EXECUTE` on the new function goes to both Authority slots and nobody else. The O-6 policy (§36.1) includes the new function, trigger and CHECK.

- **Existing data:** no row is rewritten. A historical initial grant keeps its amount, key, digest and epoch, and counts as the player's initial grant whatever its amount.
- **An existing `AQC` row** is accepted only if it is exactly the approved one. Otherwise the migration stops with `AQ010` and applies nothing.
- **Rollout:** only while no Authority runs. **Rollback:** the verified pre-migration backup, or an approved forward migration. Neither the rollback nor an older build against a 0012 database was tested.

### 38.3 Rules

**Initial grant** (`AquaCoinWallet.grantInitial`): exactly 100,000 minor units, once per player for ever. Its key names neither currency nor amount.

**Replenishment** (`AquaCoinWallet.replenish`): exactly 50,000 minor units, in AQC only, and only if all of these hold:

1. The player has a committed initial AQC grant.
2. No stake of the account lacks its terminal settlement.
3. The balance is strictly below 1,000 minor units.
4. At least 24 hours have passed since the account's latest replenishment. Exactly 24 hours is enough.

The command carries no amount, currency, time or balance. A replenishment is stored as a `grant`, so the epoch fence and the holder binding of 0011 apply to it (§35).

**Time** is the database's. No runtime role may supply `created_at`, and `now()` is the start of the writing transaction.

**Where the rules are enforced:**

| Writer                                     | Wrong initial AQC amount                                                                  | Replenishment that is not allowed           |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------- |
| `AquaCoinWallet`                           | Impossible: the amount is a constant                                                      | `not-eligible`, with the reason             |
| Generic `InternalLedgerWallet.grant()`     | Passed on; `PgLedgerStore` refuses it (`unavailable`, reason `store-rejected`), no effect | Cannot express one                          |
| `PgLedgerStore`, called directly           | Refused before the transaction is written                                                 | Wrong amount or currency refused; then 0012 |
| Direct SQL as a runtime role               | Refused by 0012 (`AQ043`)                                                                 | Refused by 0012 (`AQ043`)                   |
| `MemoryLedgerStore` (**test helper only**) | **Accepted.** The oracle does not mirror this one rule (§38.7)                            | Refused                                     |

### 38.4 Idempotency and concurrency

- **Order inside a unit:** lock the account row, look up the key, check eligibility, take the lease fence, write. This is the order of §34.18. The database trigger locks the same row and checks the rules again.
- **Same request id again:** `replayed`, before any eligibility check and under any later epoch. It credits once.
- **Different request ids at the same time:** one credit; the others are `not-eligible`.
- **Request ids are scoped to one player.** Two players may use the same id.
- **Lost COMMIT answer:** `unavailable`, applied `unknown`. Retry with the **same** id: it credits once in total, whether or not the first attempt had committed.
- **Against a stake:** the two are decided one after the other. A credit never follows an open bet.
- **Stale epoch, or the other slot's login:** `stale-epoch`, nothing credited.
- **Historical initial grant with another amount:** `grantInitial` answers `conflict` and credits nothing.

### 38.5 Reconciliation

`reconcile()` reports `replenishment-rule-violation` for a replenishment with a wrong amount or currency, without an earlier initial grant, with a balance that was not low, or with an open bet. **It does not check the 24 hours, nor the amount of an initial grant** (§38.7).

### 38.6 Qualification history

Windows, PostgreSQL 16.16, private loopback cluster, disposable databases, 2026-12-29.

| Run                                                            | Passed  | Failed |
| -------------------------------------------------------------- | ------- | ------ |
| `pg-economy.test.ts`, original                                 | 16      | **1**  |
| `pg-economy.test.ts`, after FIX1                               | 17      | 0      |
| Focused: ledger, persistence and identity, 19 files            | 758     | 0      |
| Run alone: `pg-fence-race`, `security-roles`, `holder-binding` | 192     | 0      |
| Cluster-exclusive, 5 units                                     | 11      | 0      |
| **Distinct cases at their latest run, 23 files**               | **978** | **0**  |
| Isolated rerun of one exclusive unit (already counted above)   | 5       | 0      |

Some of these files are unit tests that need no database. 65 of the 88 server test files were not part of this stage.

**FIX1: a test defect, not a product defect.** The case "two replenishments in one transaction" raised the player's balance without writing the ledger entries behind the credit. The older guard of 0006 (`ledger_accounts_guard`) correctly refused that with `AQ030`, so the 0012 rule under test was never reached. FIX1 changed only `test/ledger/pg-economy.test.ts`: the case now writes a complete credit, stake and loss. The three expected refusals are unchanged, and it also checks that the valid sequence is accepted. Migration 0012 and the product source did not change.

**Isolation incident.** Two sessions shared the cluster. While the role-drift unit ran, which must run alone, the other session opened two superuser connections that only read. **The isolation rule was broken.** Nothing suggests that the result was affected, but that run is not used as isolated evidence. The unit was repeated alone on the same source: 5 of 5 passed, the server log shows no other client during the unit, and roles, memberships and settings were the same before and after. The original evidence is unchanged.

**Concurrent migration (§37.6).** `lease.test.ts` was part of the focused set. Its corrected case, four `aquadive_migrator` sessions competing for 12 migrations, passed on PostgreSQL for the first time.

**Evidence** (outside the repository, under `%LOCALAPPDATA%\AQUADIVE-PGQ\p8-9b\evidence`):

| Folder                    | Files | SHA-256 of `SHA256SUMS`                                            |
| ------------------------- | ----- | ------------------------------------------------------------------ |
| `p89-economy-stage-b`     | 124   | `f8ef2e778b6ce57e503539d4e811c4d1987647f024db0acc93056c70b448cae5` |
| `p89-economy-stage-b-iso` | 21    | `3f075ff4a3644380f88147f1f87e02604da73291af54fdb61942927d19466d63` |

### 38.7 Limitations and deferred work

**Update, Checkpoint 2 (§39), 2026-12-29:** the test oracle now enforces the initial AQC amount; reconciliation checks the 24 hours; the open-bet query runs only for an account with a low balance whose 24 hours are over; scheduled reconciliation and its stop signal exist but are **not PostgreSQL-qualified**. The text below describes Checkpoint 1.

**Known limitations:**

- **Test oracle:** `MemoryLedgerStore` accepts any initial AQC amount, because older tests grant arbitrary ones. A correction in the helper needs changes in six test files, three of them outside this checkpoint. No product path is affected.
- **Clock:** if the database clock jumps forward, a replenishment can be allowed early. If it steps back, replenishment is refused for longer.
- **Guests:** the limits are per account. A new guest gets a new initial grant. Limiting guest creation belongs to P8-10.
- **Open-bet check (static analysis, not measured):** its cost grows with all bets the account ever placed, and the store runs it for refused requests too, while it holds the account lock. This must be bounded before activation.

**Deferred:**

- The 24-hour rule in reconciliation: Checkpoint 2. The recorded `created_at` is sufficient, and the auditor may already read it.
- Scheduled reconciliation with a fail-closed signal that stops new rounds: Checkpoint 2, not implemented.
- Concurrent schema changes (A10), ledger performance and mutation testing: Checkpoint 3 (§40). Migration timeouts, first listed here too, are implemented and qualified since 2026-12-30 (`2af51eb`, `d54d697`; local).
- Full regression, then Linux qualification: the consolidated qualification.

**Unverified:** Linux; behaviour with long account histories; rollback of 0012; an older build against a 0012 database.

## 39. Scheduled ledger verification and the stop signal, Checkpoint 2 (2026-12-29)

**Status: IMPLEMENTED LOCALLY; focused Windows PostgreSQL 16.16 tests passed; NOT finally accepted.** Stage B: 562 distinct cases passed, conditional pass. Stage C: Correction A implemented, 128 focused cases passed. Stage D: S-1, the in-memory part of S-3 and the R-2 correction implemented, 425 focused cases passed (§39.9). **Correction B-1 (§39.10): IMPLEMENTED LOCALLY; focused Windows PostgreSQL 16.16 qualification PASSED on 2026-12-29 (1,192 distinct cases, migration 0013 unchanged).** **Blocker before P8-10 integration: D-6**, the gap between a record and the Authority's next read. §39.2 to §39.8 describe the code with B-1; the test results of Stages B to D are from before it. The full regression was not run. Uncommitted, on top of `08c7273`. **Not connected to live play:** only the development harness uses it, and only with `--reconcile 1`. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

### 39.1 Owner decisions

| Decision           | Content                                                                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **R-1**            | An incremental check every 60 seconds. Its evidence is valid for at most 3 minutes, counted from the beginning of the check                                                                                                                                                                       |
| **R-2**            | A full check: alert when the last completed one is older than 24 hours, no new round when it is older than 72 hours                                                                                                                                                                               |
| **R-3**            | A discrepancy is cleared manually, with the owner's approval, on record, for exactly that finding, **and only after a new verification of the whole ledger finds nothing.** There is no bypass                                                                                                    |
| **Correction A**   | No round before the running process has itself verified the whole ledger. Repeated after a restart, a takeover or a change of the lease epoch. No record on file and no time limit replaces it                                                                                                    |
| **Correction B-1** | Architecture approved in principle (2026-12-29): an independent verifier, records the Authority's login cannot write, a separate recovery login. Design, migration 0013 and the 32 paths approved the same day (D-1 to D-5, §39.10). Implemented; focused Windows PostgreSQL qualification passed |
| **Correction B-2** | Signed evidence under another administrator is required before any deployment beyond isolated local play-money development. Not required to begin local P8-10 work                                                                                                                                |
| **R-2, clarified** | A failed or incomplete full check stops new rounds at once. The 72 hours bound only a check that makes normal progress; they are never a grace period                                                                                                                                             |
| **S-4**            | **Not approved.** Correction A is not relaxed                                                                                                                                                                                                                                                     |
| **P8-10**          | A database rule that refuses to open a round without valid evidence must be evaluated as a mandatory design decision before live integration                                                                                                                                                      |

The code accepts stricter values for R-1 and R-2, never looser ones.

**Consequence of R-3:** a finding that is still in the ledger cannot be cleared, whoever approves it. The ledger is append-only, so a bad row that cannot be corrected by an approved repair stops new rounds permanently.

### 39.2 Parts

| File                                            | Role                                                                                                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/ledger/verification.ts`                    | Pure: the ledger in consecutive parts by transaction, the hash chain, open stakes, the position on record as a condition, the comparison of both passes |
| `src/ledger/account-verification.ts`            | Pure: the ledger by account (second pass of a full check), the checksum of the rows read                                                                |
| `src/persistence/ledger-verifier.ts`            | Reads one part, by transaction or by account, as `aquadive_auditor`, in a verified read-only snapshot                                                   |
| `src/persistence/reconciliation-monitor.ts`     | The verifier's schedule: one monitor per lease epoch                                                                                                    |
| `src/persistence/verification-records.ts`       | Writes the records as `aquadive_verifier`; reads them; the clearance as `aquadive_recovery`                                                             |
| `src/persistence/verification-admission.ts`     | The Authority's signal `mayOpenRound()`, from the records only                                                                                          |
| `migrations/0013_p8_9_verification_records.sql` | The three protected tables, their guards and grants, the import of old discrepancies                                                                    |
| `dev/ledger-verifier-dev.cjs`                   | The verifier process                                                                                                                                    |
| `dev/ledger-recovery-dev.cjs`                   | The recovery tool, run by hand                                                                                                                          |
| `dev/authority-pg-dev.cjs`                      | Always (since D-6, §43): wait until the records allow a round, then play; when the signal goes false, the planned drain and exit code 9                 |

### 39.3 Checks

The verifier process makes all of them; the Authority makes none.

- **Size:** a part holds at most 20,000 transactions; the ledger may hold any number.
- **At every start, and for every new lease epoch:** read the records, verify the whole ledger from its first transaction and compare its history at the position on record, then verify what came meanwhile. Only then can a round open.
- **Incremental check:** continues from the last verified position. It derives the opening balance of every account it touches from that account's own entries, compares the stored balance, and compares the sum of all balances per currency. PostgreSQL computes the stored sum over every account each time; the derived sum is a running total. A full check also adds up the derived balances again and compares them with that total.
- **Full check:** starts from the first transaction, reads the history twice, by transaction and by account (§39.11), compares every account, and must have the same history (position, count, hash chain, totals, open stakes) as the incremental check at its position. After the one at the start, another begins every 12 hours, in the background. Its progress is not saved: after a restart **or a failure** it begins again from the first transaction, as a new run.
- **Late commits:** a lower `seq` can commit after a higher one. The reader takes the highest visible `seq`, then waits until every transaction that was writing to the ledger at that moment has ended, at most 5 seconds. Otherwise the check is incomplete.
- **24 hours:** `reconcile()` checks them to the microsecond, also when the earlier replenishment lies in an earlier part.
- **Initial AQC grant:** a wrong amount is a discrepancy. A grant from before migration 0012 was applied is historical and keeps its amount.
- **Position on record:** the newest consistent result. For a new verifier or epoch it is only a condition: the full check stops exactly there and must have the same count and chain, however many accounts changed since. No state is made from it. It stays a condition until a full check is complete, also after failures. A ledger that contradicts it, or does not reach it, is a discrepancy that can never be cleared (D-3).

The 12 hours, 5 seconds and exit code 9 are implementation choices, not owner decisions.

### 39.4 The signal

The Authority reads the records every second, in one query. `mayOpenRound()` is synchronous, sends no query, and is `false` unless all six conditions of §39.10 ("What the Authority does") hold. Ages come from the database's clock and count from the **beginning** of a check.

- **A discrepancy, or a check that failed or was incomplete,** stops new rounds at the next read, however fresh the last evidence is. Only a later completed check of the same kind restores the signal; a discrepancy is final for the process.
- **Records that cannot be read** stop new rounds at the first failed read (`records-unavailable`).
- **Silence** (the verifier ended, hangs, or cannot write its records) stops them when the last incremental evidence is 180 seconds old. Retries, restarts and failed checks never extend evidence.
- **A full check that makes normal progress** does not stop anything: a warning when the last completed one is older than 24 hours, a stop when it is older than 72 hours.
- **A lost lease or another epoch** is final for the process (`authority-changed`), also for an answer that arrives afterwards. The successor begins from nothing.
- **The open round** is not touched. The harness lets it finish and releases the lease.
- **Clocks:** the time since a read is taken from the monotonic and the wall clock, and the larger one counts. If the two move apart by 1 second or more, the last read is void and rounds wait for a new one.

### 39.5 Records

The verifier records each check when it begins, **before** it reads the ledger, and when it ends (`verification_runs`, `verification_results`, §39.10). The database stamps time and login. A finding holds codes, currencies, counts and up to 20 transaction seqs per code; no player and no amount.

The `reconciliation.*` rows that Stages B to D wrote to `audit_log` are history. Migration 0013 imports every discrepancy among them as open. Nothing reads them for a decision and nothing writes them any more.

### 39.6 Clearing a discrepancy (R-3)

1. Stop every Authority. Investigate and, if approved, repair.
2. Restart the verifier and wait for its full check. If the finding is still there, it is recorded again and the verifier exits 9.
3. `node dev/ledger-recovery-dev.cjs --list 1` shows the open discrepancies and the newest full result.
4. `node dev/ledger-recovery-dev.cjs --clear <result>:<fingerprint> --evidence-run <run> --approval <reference>`. The reference names a document or ticket, not a person.
5. Exit 0: cleared. Exit 9: refused, nothing changed. Exit 2: not started. Exit 1: failed; look with `--list 1`.

One command clears one discrepancy; every other open one still stops. Do not restart the verifier in a loop: each start records a persisting finding again, and each record needs its own clearance. Lost or rewritten history cannot be cleared at all.

### 39.7 Corrections to Checkpoint 1

- **Open-bet query:** the store now looks for an open bet only if the balance is low and the 24 hours are over. If several reasons apply, a refusal therefore names the open bet last.
- **Test oracle:** `MemoryLedgerStore` enforces the initial AQC amount. Older tests that grant other amounts use a test currency.

### 39.8 Limitations

- **A stolen Authority login** can no longer write a record that counts: this closes the gap of Stages B to D, in which a false journal could hide that the newest history was deleted. Shown on PostgreSQL in Stage B (§39.10).
- **The Authority process** evaluates the signal itself. Whoever controls that process can ignore it, but the database refuses the round itself since migration 0014 (§43; not yet run on PostgreSQL). It no longer holds the auditor's login.
- **There is no way around it since D-6 (§43):** the option `--reconcile` is gone, and a harness without a running verifier never opens a round.
- **Start:** its duration grows with the whole ledger and was not measured. The Authority holds its lease and waits meanwhile.
- **A transient failure in a full check** keeps new rounds closed until a new one, from the first transaction, is complete, which on a large ledger can take long. A single failed read of the records is enough for a playing harness to drain and exit 9.
- **Memory** no longer grows with the number of accounts (§39.11, S-2); measured on PostgreSQL up to 40,000 accounts.
- **The clock** is the database's: a jump forward deceives the store and the check alike.
- **A second settlement** of a bet that was settled in an earlier part is reported as `stake-missing`.

### 39.9 Stages B, C and D (2026-12-29)

History: the state **before** Correction B-1. The journal, the cursor and the harness's clearing described here no longer exist. Tests of B-1: §39.10.

**Stage B, defects fixed.** In production code:

1. An incomplete incremental check did not stop new rounds until the last evidence expired. It now stops them at once.
2. A wrong initial AQC grant was not found. It is now, except for grants from before migration 0012.

In tests: two cases expected one clearance to be enough; the server ended an idle test writer after 2 seconds (the default in `persistence/db.ts`), before the 5-second wait under test was over; a mock made the full check loop; the in-memory ledger's snapshot had creation times that the PostgreSQL one lacks.

**Stage C, Correction A** (`src/persistence/reconciliation-monitor.ts`):

- Admission needs a full check completed by this process, at every start. The recorded age no longer counts.
- The state built from the cursor is replaced by the full check's own before the first incremental check.
- Everything is bound to the lease epoch; loss or change is final, also for results that are still under way.
- A cursor that could not be compared was dropped at the next attempt. It is now compared again.

**Stage C, tests** (o9 cluster, disposable databases):

| Files                                                       | Distinct cases | Passed |
| ----------------------------------------------------------- | -------------- | ------ |
| `reconciliation-monitor.test.ts` (no database)              | 49             | 49     |
| `verification.test.ts` (no database)                        | 25             | 25     |
| `boundaries.test.ts` (no database)                          | 24             | 24     |
| `pg-verifier.test.ts`                                       | 22             | 22     |
| `authority-e2e.test.ts`, the ledger-verification cases only | 8              | 8      |

One end-to-end case failed once and passed after a change to the test. It counted a round that was admitted but never opened as interrupted; a drain withdraws such a round by design. The other 43 end-to-end cases were not run in Stage C. Eight deliberate defects were inserted in memory: seven failed assertions of the monitor tests, and one made the run crash. A probe repeated the Stage B attack: on a damaged ledger, false records allowed a round for 0 ms, and also not when the full check never completes (checked up to 73 hours). The loss of the newest history could still be hidden.

**Stage D, corrections:**

1. **S-1:** the state is no longer rebuilt from the cursor. `resume()`, its three queries and its limit of 20,000 changed accounts are gone; the full check reaches the cursor's position and compares every field there. A repeated start also reads a new horizon; with the old one, a start that failed after more than 20,000 further changes could have stayed closed.
2. **S-3, in memory:** running totals; the balance maps of successive parts share their unchanged part instead of being copied. The SQL sum stays.
3. **R-2:** a failed or incomplete full check stops at once (§39.4).

**Stage D, tests** (o9 cluster, disposable databases):

| Files                                                                                                 | Distinct cases | Passed |
| ----------------------------------------------------------------------------------------------------- | -------------- | ------ |
| `pg-verifier.test.ts`                                                                                 | 24             | 24     |
| `pg-reconciler.test.ts`                                                                               | 34             | 34     |
| `authority-e2e.test.ts`, the ledger-verification case only                                            | 1              | 1      |
| `reconciliation-monitor.test.ts` (no database)                                                        | 57             | 57     |
| `verification.test.ts` (no database)                                                                  | 27             | 27     |
| `boundaries`, `economy`, `pg-reconciler-units`, `reconcile`, `reconciliation`, `wallet` (no database) | 278            | 278    |
| `property.test.ts` (no database)                                                                      | 4              | 4      |

The new case for a restart behind a stale cursor failed once and passed after a change to the test, which had counted the stop of its own `close()`. It opens behind 20,000 and behind 20,001 changed accounts, and stays closed when a row from before the cursor was changed. Thirteen deliberate defects were inserted in memory. Twelve were found; the other one led to a new case, which finds it.

**Deferred:** S-2, any measurement on a large ledger, the full regression, large property runs, Linux.

### 39.10 Correction B-1: independent verification records

**Status: IMPLEMENTED LOCALLY, uncommitted, on top of `08c7273`; focused Windows PostgreSQL 16.16 qualification PASSED (Stage B, 2026-12-29, disposable databases); not finally accepted.** Full regression, Linux and any large ledger: NOT RUN. **Goal:** no Authority login can create, change, delete or approve verification evidence, and no Authority process can start, stop or steer the verifier.

Two changes against the earlier proposal. Each run is recorded when it **begins** as well as when it ends, so that a failed or abandoned one is visible. The cursor is no longer stored as a document: since S-1 a position, a count and a chain are enough.

#### Processes and credentials

| Process                                                        | Database logins                                                             | Must not hold                             |
| -------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------- |
| **Authority** (slot a or b)                                    | `aquadive_app` or `aquadive_app_b`                                          | auditor, verifier, recovery, migrator     |
| **Verifier** (`dev/ledger-verifier-dev.cjs`)                   | `aquadive_auditor` to read the ledger; `aquadive_verifier` to write records | either Authority slot, recovery, migrator |
| **Recovery tool** (`dev/ledger-recovery-dev.cjs`), run by hand | `aquadive_recovery`                                                         | everything else                           |

- Each program refuses to start (exit 2) if the environment holds a credential from its right-hand column. `AQUADIVE_AUDITOR_DATABASE_URL` is removed from the Authority.
- The server (`src/main.ts`) and the identity runtime refuse the verifier's and the recovery tool's credentials, by name and in any spelling, before they connect (exit 1). Windows reads a variable whatever its case; the check for unknown variables only knew the exact names.
- The Authority does not launch, signal or configure the verifier. There is no socket, pipe, file or request row between them. The verifier finds a new epoch by reading the lease row every second.
- **Limit:** two processes under one operating-system account can read each other's environment and end each other. On the isolated development machine this is accepted. Anything beyond it needs separate accounts or hosts (decision D-4).

#### Migration 0013 and the tables

One file, `0013_p8_9_verification_records.sql`: three tables, two guard functions with their triggers, the existing `append_only` triggers, indexes, exact grants, the import of old discrepancies, a self-check. It changes no existing table, trigger, function or index, and does not touch the round tables. It refuses to run without the two new roles.

| Table                     | One row is                                                                                     | Important rules (enforced by the database)                                                                                                                                                                                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verification_runs`       | the **beginning** of a check: verifier instance, kind (`full`, `incremental`), authority epoch | time and login are stamped; the epoch must be the current one; an incremental run needs an earlier consistent full run of the same instance and epoch                                                                                                                                                                                 |
| `verification_results`    | the **end** of one run, at most one per run: `consistent`, `discrepancy` or `incomplete`       | `consistent` needs position, count and chain; `discrepancy` needs fingerprint and findings (codes, currencies, counts, seqs; no player, no amount); `incomplete` needs a fixed word; the epoch must still be current; a consistent position is never lower than an earlier one, and at the same position count and chain are the same |
| `verification_clearances` | the owner's clearance of **one** discrepancy                                                   | at most one per discrepancy; names a consistent **full** run that began after the discrepancy was recorded and is the newest full result; approval reference required                                                                                                                                                                 |

All three are append-only: no UPDATE, DELETE or TRUNCATE for anyone but an administrator who disables the triggers.

Migration 0013, SHA-256: `61dac371f134a62edd48cc7897c787b9d26d1f0aafde5f709ec960a5982cb82e`. SQLSTATEs: `AQ050` run refused, `AQ051` result refused, `AQ052` clearance refused, `AQ010` precondition, `AQ011` self-check, `AQ002` append-only.

#### Where the implementation differs from the approved design

Points 2 to 5 are stricter than the design; the others are clarifications or consequences.

1. A `discrepancy` or `incomplete` result is accepted also after the epoch has changed, so that a finding is not lost. Only `consistent` needs the current epoch.
2. `consistent` is refused if a later run of the same kind, or a run of another instance, has begun since.
3. An instance that recorded a discrepancy may begin no further run of any kind.
4. A clearance is refused also after any **later** discrepancy, and must repeat the fingerprint.
5. **D-3:** `cursor-ledger-mismatch`, `history-chain-mismatch` and `legacy-record-malformed` can never be cleared, not even after the original rows were restored. The design had allowed that last case. Imported journal rows with these codes, which an Authority login could have forged, are permanent stops too.
6. An imported journal row that cannot be read becomes `legacy-record-malformed`; none is dropped.
7. A failed full check begins again from the first transaction. Before, the verified parts stood; on a large ledger a failure now costs the whole duration.
8. The order of the guard checks relies on the connection limit of 1 of `aquadive_verifier`, not on a lock.

#### Privileges

| Role                                                               | `runs`                                 | `results`                                    | `clearances`                                              | Other new privileges                                                                      |
| ------------------------------------------------------------------ | -------------------------------------- | -------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `aquadive_verifier` (new)                                          | SELECT, INSERT (instance, kind, epoch) | SELECT, INSERT (all but the stamped columns) | SELECT                                                    | SELECT `authority_lease (game, epoch)`, `schema_migrations (version, sha256, applied_at)` |
| `aquadive_recovery` (new)                                          | SELECT                                 | SELECT                                       | SELECT, INSERT (result, fingerprint, clean run, approval) | SELECT `schema_migrations (version, sha256)`                                              |
| `aquadive_app`, `aquadive_app_b`                                   | SELECT                                 | SELECT                                       | SELECT                                                    | none                                                                                      |
| `aquadive_auditor`, `aquadive_reader`, `aquadive_identity`, PUBLIC | none                                   | none                                         | none                                                      | none                                                                                      |

- Both new roles: LOGIN, NOINHERIT, no elevated attribute, no membership, no ownership, CONNECT on this database only, no advisory-lock function. Each may execute only the guard functions that its own inserts fire, as in every earlier migration.
- Neither can read the ledger, a player or a session. Only the auditor reads the ledger, and it stays a role that can write nothing.
- `aquadive_verifier` gets a connection limit of 1: a second verifier cannot connect.
- The exact privilege policy (O-6) grows from six to eight roles and covers the new tables, triggers and functions. The verifier runs the same monitor on itself and stops on drift.

#### Verifier life cycle

Exit codes: 2 start refused; 9 a discrepancy is on record; 8 privilege drift; 3 no privilege check for 30 seconds; 0 stopped by SIGINT, SIGTERM or, with `--stop-on-stdin-end 1`, the end of stdin.

1. **Start:** environment check, role and privilege check, migrations check. Any failure: exit, nothing written.
2. **New instance id.** Nothing is taken over from an earlier instance except the condition in step 4.
3. **Wait for an epoch** above 0. For each new epoch: a full check from the first transaction, begun under that epoch, then an incremental one. This keeps Correction A: every restart, takeover or change of epoch repeats the whole verification.
4. **Condition:** the full check must have the recorded count and chain at the newest consistent position on record, and the ledger must reach it.
5. **Periodic:** incremental every 60 seconds, full every 12 hours, as in §39.3. Every run is recorded at its beginning and its end.
6. **Discrepancy:** recorded; the instance makes no further run and exits.
7. **Failure:** recorded as `incomplete` and repeated. If the record cannot be written, the evidence expires.

#### What the Authority does

It reads the records every second in one query, with ages by the database's clock, and adds the time since that query **began**. `mayOpenRound()` stays synchronous and is `false` unless all of this holds:

1. No discrepancy without a clearance, in any epoch.
2. The newest finished full run of the **own** epoch is consistent and began at most 72 hours ago (warning from 24 hours).
3. The newest finished incremental run of the own epoch is consistent, began at most 180 seconds ago, and is of the same instance as that full run.
4. No run after them was abandoned: begun, without a result, and followed by another one of its kind or by another instance.
5. The last read succeeded and is at most 5 seconds old.
6. The lease is held in that epoch.

| Situation                                             | New rounds stop                                                                               |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Discrepancy, or a failed or incomplete run on record  | at the next read: about 1 second                                                              |
| Records cannot be read (database, network, privilege) | at the first failed read; at the latest 5 seconds after the last good one                     |
| Verifier ends, hangs or cannot write                  | when its last incremental evidence is 180 seconds old                                         |
| Verifier restarts                                     | when the new instance begins its first run. For a playing harness that means drain and exit 9 |
| Verifier was never started, or the epoch is new       | nothing opens at all                                                                          |
| Full check runs normally but long                     | warning at 24 hours, stop at 72 hours                                                         |

An open round completes, as today. Between a discrepancy and the next read a round can still open (about 1 second). Only a rule in the database closes that gap and the case of an Authority that ignores the signal; that is the mandatory P8-10 decision. The tables are indexed so that such a rule can read them cheaply. 0013 does not contain it.

#### Evidence and position

- Evidence counts only from the row's **beginning**, stamped by the database, never from a time a process reports.
- The trusted position is the newest consistent result. Only the verifier login can write it, it cannot move backwards, and it is a condition for the next full check, never a replacement for it.
- The `reconciliation.*` rows in `audit_log` stay as history and are no longer read for any decision.

#### Manual recovery

1. Stop every Authority. Investigate; repair only with approval.
2. The verifier, restarted, makes a full check. It can do so without an Authority: the last epoch stays the current one.
3. If that run is consistent, the owner runs the recovery tool with the discrepancy, its fingerprint and the approval reference. The database checks the conditions in the table above.
4. The next Authority start is a new epoch and needs a new full check.

The verifier can prove but not clear; the recovery login can clear but not prove; the Authority can do neither. **R-3 is unchanged:** a finding that is still in the ledger cannot be cleared. Lost or rewritten history does not match the recorded position and is a permanent stop, whatever is restored later (decision D-3).

#### Compatibility and rollback

- **Order, with no Authority, identity runtime or verifier running:** verified backup; role bootstrap with the two new passwords; migration 0013; new build; new credentials; start the verifier, then the Authority. Between bootstrap and migration no older runtime may start: its privilege policy refuses the new roles, as intended.
- **Old code on a 0013 database** and **new code on a 0012 database** both refuse to start (migration check).
- **Import:** every `reconciliation.discrepancy` on record becomes an open discrepancy, including those cleared earlier, because an Authority login could have forged the clearance. Cursors, full-check records and clearances are not imported.
- **Failure of the migration** applies nothing: it is one transaction with a self-check.
- **Rollback:** the verified backup from before 0013, or an approved forward migration that removes the tables, grants and policy entries. Reverting the code is not enough. The two roles belong to the cluster; removing them is a separate step.
- **Growth:** two small rows per minute, about one million a year. No deletion is designed.

#### Exact file allowlist (B-1, approved)

**Production and tools**

- New (5): `migrations/0013_p8_9_verification_records.sql`, `src/persistence/verification-records.ts` (writes and reads the records), `src/persistence/verification-admission.ts` (the Authority's signal), `dev/ledger-verifier-dev.cjs`, `dev/ledger-recovery-dev.cjs`
- Changed (7): `src/ledger/verification.ts` (the cursor document goes), `src/persistence/reconciliation-monitor.ts` (records instead of the journal; clearing goes), `src/persistence/ledger-reconciler.ts` (expected migrations only), `src/persistence/roles.ts`, `src/persistence/privilege-policy.ts`, `dev/authority-pg-dev.cjs`, `dev/pg-roles-dev.cjs`

**Tests**

- New (3): `test/persistence/verification-admission.test.ts` (no database), `test/ledger/pg-verification-records.test.ts`, `test/persistence/verifier-e2e.test.ts`
- Changed (15): `test/helpers/pg.ts`, `test/identity/runtime.test.ts`, `test/ledger/{boundaries,pg-economy,pg-reconciler-units,pg-verifier,verification}.test.ts`, `test/persistence/{authority-e2e,hardening,holder-binding,lease,privilege-drift,privilege-policy,reconciliation-monitor,security-roles}.test.ts`

**Documentation (2):** this file and `docs/09_BACKEND_ARCHITECTURE.md`. Total: 32 paths.

**Added for Stage B (2, approved 2026-12-29), only to refuse credentials:** `src/identity-runtime.ts` and `src/main.ts`.

Each changed test was checked for what it pins: the list of migrations, the roles, the exact grants of `aquadive_app`, the auditor's URL, or the removed journal. No longer on the list, because they pin none of these: `pg-ledger.ts`, `pg-fence-race`, `pg-reconciler`, `pg-schema`. A further file needs a new approval.

#### Tests of Stage A (no database)

| Files                                     | Passed | Skipped (need PostgreSQL) |
| ----------------------------------------- | ------ | ------------------------- |
| `test/ledger` and `identity/runtime`      | 536    | 131                       |
| `test/persistence`, without the two below | 408    | 138                       |
| `verifier-e2e.test.ts`                    | 20     | 3                         |
| `authority-e2e.test.ts`                   | 42     | 8                         |

None failed. Of 24 deliberate defects inserted in memory, 23 were found; three of them only after a test was sharpened. The other one changes nothing: the next line repeats the check.

#### Focused qualification plan (B-1)

Points 1 to 8 are done (results below). Point 9 needs its own authorization.

1. **Without a database:** each admission rule and each row of the failure table; clocks; a late answer after the lease was lost.
2. **Migration:** first run, repetition, refusal without the roles, upgrade from 0012 with open, cleared and false journal records, exact grants, each self-check.
3. **Privileges:** every role against every table with insert, update, delete and truncate; stamped columns supplied by the caller; a stale and a future epoch.
4. **Guards:** result without a run, second result, lower position, another chain at the same position, incremental without a full run, clearance without a later clean run, twice, by the verifier, by an Authority login.
5. **Attacks:** the Stage B and C probes again, the hidden loss of the newest history included, now with the Authority's login and lease.
6. **End to end, separate processes:** verifier never started, killed during each kind of run, restarted, started twice; Authority restart and takeover; a discrepancy during a round; recovery.
7. **Drift:** privilege policy and monitor for eight roles, and for the new triggers.
8. **Backup and restore** of a disposable database.
9. Afterwards, with separate authorization: the consolidated full regression, which a migration requires, then Linux.

#### Results of Stage B (Windows, PostgreSQL 16.16, 2026-12-29)

1,192 distinct cases in 26 test files: 1,192 passed, 0 failed, 0 skipped. Two of them failed first, both through the test, and passed after its correction:

1. `lease.test.ts` did not expect the verifier's SELECT on `authority_lease (game, epoch)`, which 0013 grants on purpose.
2. `privilege-drift.test.ts` left one connection open per check and ran into the recovery role's connection limit of the test cluster.

Production code of B-1 and migration 0013 needed no correction. Beyond the test files, probes with real programs showed:

- **Migration:** on a populated 0012 database every old row, object and sequence stays the same. Only the verifier's lease read and USAGE on the schema for the two roles are added. A killed connection, a lock timeout and two failed self-checks each left nothing behind. Of two concurrent first runs one applies everything, the other nothing.
- **Verifier:** on a takeover the running verifier verifies the new epoch from the beginning, and the successor waits for it. A full check that spans a change of the epoch is recorded as incomplete (`AQ051`). A verifier that was killed leaves a run without a result.
- **Records that cannot be written or read:** without published results no round opens. When reads hung, a playing Authority stopped after 2.4 seconds (limit: 5), let its round finish and ended with exit 9.
- **Recovery:** every wrong clearance was refused. After lost history was put back exactly and verified completely, the clearance was still refused and the Authority still ended with exit 9 (D-3).
- **Backup and restore** (`pg_dump -Fc`, `pg_restore` into a new, prepared, empty database): rows, objects, privileges and sequences identical; open findings stay open; no round before a new full check in a new epoch. The original was not changed. A finding recorded **after** the backup is missing from the restored copy: B-2.

**Corrected since (`2af51eb`, `d54d697`, 2026-12-30; local):** a lost or silent connection is now reported. The text below is the state at the time of B-1.

Known, not changed: `src/persistence/migrate.ts` does not listen for an error on its connection. If the server cuts it during a migration, nothing is applied, but the calling program can end with a raw Node error. The file is not on the list and the behaviour is older than B-1.

#### Repeated findings: proposed design (NOT IMPLEMENTED, needs approval)

Three starts of the verifier on one damaged ledger gave three records with the same fingerprint and the same findings, and so three clearances by hand. The records are correct: each is one observation. Only the work multiplies.

- **Proposal:** the recovery tool gets a second form of `--clear` for **one** named finding and every open record **identical** to it, with the same fingerprint **and** the same findings. It writes one clearance per record, all in one transaction, all naming the same approval and the same clean full run.
- **Nothing is weakened:** the unchanged guard of 0013 judges every single row, the clean run must be later than the last of the records, permanent findings stay permanent, and one refusal rolls everything back. No record is merged, hidden or left out. No migration and no change to the Authority.
- **Shown by a probe:** three identical records were cleared this way; with a different finding among them nothing was cleared.
- **Not proposed:** leaving out the repeated record. The verifier would then have to decide which finding is new, and the newest evidence of a finding would be missing.
- A finding whose counts or samples changed has another fingerprint and stays a case of its own.

#### Owner decisions (2026-12-29)

| No.     | Decision                                                                                                                                                                      |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D-1** | **Approved:** this design, migration 0013 and exactly the 32 paths                                                                                                            |
| **D-2** | **Approved:** every old discrepancy is imported as open, cleared ones included. An old clearance is not trusted evidence                                                      |
| **D-3** | **Approved:** confirmed loss or rewriting of history is a permanent stop. A way to accept a new history needs its own approved design and independent evidence                |
| **D-4** | **Approved:** separate operating-system accounts are deferred for isolated local development only. They and B-2 are mandatory before anything beyond it                       |
| **D-5** | **Approved for local qualification:** at most 180 seconds until a silent verifier stops new rounds. Known failures and unreadable records stop at once                        |
| **D-6** | **Decided 2026-12-30 and implemented** (migration 0014, §43): the database rule for opening a round. Focused Windows run passed. Two entry conditions of P8-10 remain (below) |

#### What remains even with B-1

- The schema owner, a superuser, or the restore of an old backup can change ledger and records together. B-2 answers this: after each full run the verifier signs position, count, chain and run id with a key that is not in the database, and appends them to a store under another administrator's control. At every start a ledger behind that store is a discrepancy.
- A stolen verifier login can write false runs. It cannot clear, move the position back or change the ledger.
- An error in the verifier's own rules is not found by it. Both programs come from the same source tree.
- An Authority can block verification, for example with a transaction that does not end. That stops new rounds; it never opens one.
- **D-6, implemented (§43); focused Windows PostgreSQL 16.16 run passed, not finally accepted.** Once a stop is on record, the database refuses every new opening and stake. **What remains:** an opening that was already stored can still be shown until the Authority has read the discrepancy (it reads once a second; 41 ms observed), and stakes are not yet tied to rounds that were shown (§43.10). Both block P8-10 integration.
- Under one operating-system account a process can read another one's environment or end it (D-4).
- A large jump forward of the clock can end the full evidence until the next full check.

### 39.11 Scalability (nothing was measured)

**State:** S-1 and the in-memory part of S-3 are **implemented**. S-2 is **implemented; focused Windows PostgreSQL 16.16 tests passed** (Stage B, 2026-12-30; see below) and committed locally as `6bb4511`, not pushed. The two limits of open stakes and the recorded history (below) are **implemented and committed locally as `2ca4236`, not pushed; focused Windows PostgreSQL 16.16 tests passed** (their own Stage B, 2026-12-30). The full regression was not run. S-4 is **not approved**. The table keeps the original analysis.

| Problem                                                                                                                                | Proposed correction                                                                                                                                                                                                                                                                                                                                                                                                                                    | Needs                                  |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| **S-1. A start stays closed when more than 20,000 accounts changed since the cursor.** `resume()` reads all of them to rebuild a state | Do not rebuild it. Since Correction A the full check yields the state, and the cursor only has to be reached: position, transaction count and chain. The query and its limit disappear. The full check already compares everything `resume()` did; a contradiction is found at the end of the start instead of its beginning, with admission closed meanwhile                                                                                          | No migration                           |
| **S-2. All balances are held in memory**, twice during a full check, and `reconcile()` copies them for every part                      | Two passes with bounded memory. By `seq`: digests, postings, chain, order, open stakes, system totals. By account, in pages over the existing index `(account_id, tx_seq)`: each account's own history in order, with running balance, range, 24-hour rule and the comparison with the stored balance. Both passes compute a checksum of all entries up to the horizon, keyed with a random value of the run, so that they provably read the same rows | No migration; new rules to qualify     |
| **S-3. Every 60 seconds the sum of all balances is computed**, in SQL and again in memory, and all balances are copied                 | In memory: keep running totals and write only the changed accounts after a part has passed. **Keep the SQL sum:** it alone shows within a minute that an account nobody used was changed. Making it rarer would weaken a guarantee, so measure it first and bring the figures to the owner                                                                                                                                                             | No migration                           |
| **S-4. The start takes as long as a full check** (Correction A)                                                                        | First S-2, whose passes can be divided among connections. Then, only with Correction B: completed segments stored in the verifier's own protected table, so that an interrupted full check continues, and a full check that a standby's verifier makes **before** the takeover, followed by the catch-up in the new epoch                                                                                                                              | Correction B **and** an owner decision |

- **Why S-4 was refused:** both ideas change "a fresh full check after every restart and takeover". A resumed or earlier full check does not see a row that was changed after its segment was verified. Every start verifies everything.
- **What still grows with the ledger:** the duration of a full check, and so of every start; the SQL sum over all accounts, every 60 seconds. Since S-2 no single snapshot has to hold every account any more.
- **Order:** S-2 is measured (below); next is the decision whether the SQL sum can be replaced.

#### S-2: a full check in two passes

1. **By transaction,** in `seq` order: keys, digests, postings, order, hash chain, open stakes, system balances and the totals per currency. It keeps no player's balance.
2. **By account,** ordered by player, currency and id: each account's own entries in order, starting from zero. It checks the range of the balance after every entry, every replenishment (initial grant, open bet, balance, 24 hours to the microsecond, amount), and the stored balance and seq. It also reads the player's transactions, because a loss has no player entry but ends a bet. A long history is split across parts.
3. **Catch-up:** incremental parts up to the position the background incremental checks have reached. Only then is the result recorded, because a recorded position may not go back.

**Why both passes see the same rows.** Every writer below the horizon has ended before the first pass starts, so nothing is added there later. Each pass also adds up a keyed hash (HMAC-SHA256, random key for each run) of every transaction and every player entry, and counts them. The sums, the counts and the totals per currency must be equal. Transactions after the horizon are taken out of a stored balance within the same snapshot.

**Opening balances (S2-D1).** An incremental part sums each concerned account's own entries up to its position. The stored balance is only ever compared.

**What the outcomes mean (S2-D2).**

| Outcome                                                 | On record                                                           | New rounds                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------- |
| A rule is broken, in either pass                        | `discrepancy`                                                       | stopped until cleared (§39.6)                        |
| The passes read different rows                          | `discrepancy`, `pass-disagreement`                                  | stopped until cleared (§39.6)                        |
| The history is another one than the first pass had read | `discrepancy`, `history-chain-mismatch` or `cursor-ledger-mismatch` | stopped for good (D-3)                               |
| Lost connection, timeout, unsettled writer              | `incomplete`                                                        | stopped at once; a complete full check restores them |
| Too many open stakes at the horizon                     | `incomplete`, `open-stake-limit`                                    | stopped at once; a complete full check restores them |
| Too many open stakes where an earlier part ends         | `incomplete`, `open-stake-memory-limit`                             | stopped at once; see the limitations                 |
| A recorded history cannot be read                       | `incomplete`, `recorded-history-malformed`                          | stopped until the record can be read                 |

**A disagreement survives a restart (Stage B).** In Stage A it was only `incomplete`. A restarted verifier did not know what the first pass had read, and its first clean check opened admission again. It is now a discrepancy of its own, so only the owner's clearance ends it. This is stricter than S2-D2, which let a new successful check end it. Below the horizon no ordinary event changes a row, so a disagreement is never an operational failure; those stay `incomplete`.

**Rewritten history is not hidden behind its consequence (Stage B).** While the monitor holds a history that a first pass read and no full check has confirmed, every finding that could be cleared is followed by one more reading:

1. A run for it begins; if an interrupted full check has an open one, that is used.
2. The finding is recorded, which stops new rounds.
3. The history is read again up to that position, without any rule. If it differs, that run records `history-chain-mismatch`, which can never be cleared. If not, it ends as `incomplete`, `history-unchanged`.

If the process dies before step 3 is done, the next verifier makes the comparison, from the record.

**The history is recorded with the finding (owner decision, 2026-12-30).** The finding of step 2 carries the history that no full check has confirmed: its position, transaction count and hash chain.

- **Where:** as one more item of the record's `findings`, code `unconfirmed-history`. Its `samples` are not transactions but the position, the count and the chain in eight 32-bit numbers, because migration 0013 admits only that shape. It is written in the same `INSERT` as the finding and is covered by the same fingerprint. No migration and no new privilege.
- **Next full checks:** each one, of any instance and epoch, reads all discrepancies that are not cleared and must have the same history at every recorded position. Another history is `history-chain-mismatch`, a ledger that ends earlier `cursor-ledger-mismatch`: both are permanent (D-3). If the check finds something else first, it reads the ledger again up to those positions as well.
- **Unreadable:** if a recorded history is malformed, or a finding does not fit its fingerprint, no full check is complete. The fingerprint is also compared when a finding has no history, because the history may have been taken out of the record (corrected in Stage B). Imported records are exempt: their fingerprints prove nothing. That is not a finding and not permanent, but nothing ends it except a readable record.
- **Clearance:** never automatic. The database still requires a consistent full run that began after the discrepancy was recorded. In addition the recovery tool refuses (`history`) if that run came from a build that does not compare recorded histories, or ended before the recorded position.

**Older records and builds**

| Case                                                                                       | Behaviour                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record without a history: older build, imported, or found before a first pass was complete | Sets no condition, because nothing is known. Stays open; can be cleared as before. For an older `pass-disagreement` the owner should assume that the history may have been rewritten                           |
| Older verifier on a newer record                                                           | Ignores the history. Its runs have an instance UUID of version 4, new ones version 8, so the recovery tool does not accept them for such a discrepancy                                                         |
| Older recovery tool                                                                        | Does not have that rule. The database does not enforce it either: do not use an older build of the tool or of the verifier once such a record exists. Enforcing it needs a migration (0014, reviewed with B-2) |
| Older Authority                                                                            | Unaffected: it only asks whether a discrepancy is open                                                                                                                                                         |

**Not covered.** If the verifier ends after the first pass and **before** a finding is on record, what it had read is lost. So is what an unfinished first pass had read. A rewrite of transactions newer than the last consistent record can then go unnoticed. Closing this needs migration 0014 (deferred, with B-2).

**Limits**

| Limit                                              | Value                   |
| -------------------------------------------------- | ----------------------- |
| Transactions, or accounts, in a part               | 20,000                  |
| Rows in a page                                     | 500                     |
| Time for a part                                    | 30 s; 5 s per statement |
| Open stakes at the horizon (S2-D3, operational)    | 16,384, provisional     |
| Open stakes where any other part ends (historical) | 131,072, provisional    |

16,384 is four completely full rounds (4 × `MAX_BETS_PER_ROUND`). Only one round is open at a time, so more open stakes mean that settlement has stopped. The limit applies where a check reaches its horizon: at the end of the first pass, of the catch-up and of every incremental check. A later check has a newer horizon, so the stop ends once enough stakes are settled.

131,072 is 32 full rounds. It only bounds memory, where a part ends on the way to the horizon; those stakes may be settled long since. Approved for local qualification only. After a consistent check at most 26 more rounds could add stakes (evidence expires after 180 s, plus 5 s for the read; the shortest round lasts 7.4 s): 16,384 + 26 × 4,096 = 122,880. **That holds only once the signal controls real rounds (P8-10). Today nothing guarantees it.**

No stake is dropped or left out. An option can lower a limit, never raise it. What the examined parts show comes first: a broken rule, wrong totals, or another history at that position is recorded as a discrepancy, also above a limit. The account pass does not begin above the operational limit; `incomplete` says nothing about what it would have found.

**Memory.** Between two parts a full check keeps the open stakes, one entry per currency, and at most one unfinished account. Within a part it holds that part's rows, and up to 20,000 more open stakes: at most 151,072. It also builds a second index of them while it examines the part. Neither depends on the number of accounts. In memory, without PostgreSQL, an open stake took about 1.0 KB: 125 MB of heap for 131,072, with a peak of 566 MB for the process (403 MB with the heap limited to 256 MB). On PostgreSQL: see the second measurement below.

**Limitations**

- Duration still grows with the ledger, and a full check now reads the history twice.
- An opening sum reads the account's whole earlier history. If that takes longer than 5 seconds, the check is incomplete and new rounds stop.
- **Open stakes in old history.** More than 131,072 of them open exactly where a part ends stops every full check there, for good, although they were settled later. Repeating it changes nothing: no round opens until the code is changed.
- Unless a finding is on record, what the first pass read is in the verifier's memory only. After a failure that is not a finding (a lost connection, for example) a restart forgets it, and only the newest consistent position on record remains as a condition.
- A single wrong stored balance is now usually reported as `projection-total-mismatch` alone, because the first pass ends the check. Two that cancel out are found by the account pass.

**Measured (Stage B, 2026-12-30).** Windows, PostgreSQL 16.16, a new verifier process for each size, default limits. Three transactions for each account, 1,500 stakes open. The fixtures were made by another process. The full check ends 1,500 transactions before the end; the incremental one reads those.

| Accounts                             | Transactions | Peak RSS | Peak JS heap | Full check | Incremental, 1,500 / 0 new |
| ------------------------------------ | ------------ | -------- | ------------ | ---------- | -------------------------- |
| 5,000                                | 15,000       | 211 MB   | 97 MB        | 6.8 s      | 0.31 s / 0.07 s            |
| 10,000                               | 30,000       | 257 MB   | 134 MB       | 14.2 s     | 0.33 s / 0.09 s            |
| 20,000                               | 67,884       | 259 MB   | 135 MB       | 33.7 s     | 0.31 s / 0.08 s            |
| 40,000                               | 127,884      | 263 MB   | 136 MB       | 61.1 s     | 0.33 s / 0.09 s            |
| 40,000, heap limited to 128 MB       | 127,884      | 250 MB   | 115 MB       | 63.0 s     | 0.40 s / 0.11 s            |
| 10,004, while 4 writers were at work | growing      | 259 MB   | 135 MB       | 16.2 s     | 0.35 s / 0.11 s            |

Every result was consistent. The first size is smaller than one part (20,000 transactions); from the second on memory stays level. This shows a bound in the measured range, not constant memory for any ledger. The longest part took 6.1 s of its 30 s, the slowest statement 84 ms of its 5 s.

**Query plans.** Reading by account and by transaction uses the indexes. These read a whole table each time: the sums over all accounts (34 ms at 40,000 accounts) and the search for unknown players (32 ms, once for each part). Both grow with the number of accounts. For small tables PostgreSQL may prefer a scan elsewhere too. The opening sum of one account with 1,000,000 entries took about 0.5 s, all in memory; from a cold disk it was not measured.

**Tests on PostgreSQL (Stage B).** `pg-verifier.test.ts`: 29 cases. Among them: the same findings, counts and samples as the unchanged `LedgerReconciler` on the same database, valid and with 12 kinds of damage; a connection lost during the account pass; 16,383, 16,384 and 16,385 open stakes; and a disagreement followed by a restart. These ran before the two limits and the recorded history existed.

**Tests on PostgreSQL of the two limits and the recorded history (2026-12-30).** One below, exactly at and one above each limit; an excess that was settled later, exactly where a part ends; a broken digest, which is reported before either limit; a check refused at one horizon and consistent at a newer one. A verifier process that was really killed after its finding; two discrepancies open at once, each needing its own clearance; unchanged, rewritten, shortened, malformed and unreadable history; the refusals of the recovery tool; records of older builds.

**Measured at the historical limit (2026-12-30).** One Windows machine with 7 GB of memory; the verifier in a process of its own. This is not a capacity guarantee.

| Case                                                                      | Peak RSS | Peak heap | Time                       |
| ------------------------------------------------------------------------- | -------: | --------: | -------------------------- |
| Full check of 271,072 transactions, 131,072 stakes open where a part ends |   419 MB |    275 MB | 94.1 s; longest part 5.8 s |
| First pass up to 131,072 open, then a part with 20,000 more (151,072)     |   431 MB |         – | that part 3.0 s            |
| The same, with every further refusal in one process                       |   530 MB |    379 MB | –                          |
| The same, with the old generation of the heap limited to 256 MB           |   432 MB |    287 MB | –                          |

The full check was consistent. 151,072 open stakes are refused as designed. Between two parts 157 MB of heap stay in use at 131,072. The slowest statement took 80 ms. While a part is examined, its index of the open stakes and the new state exist beside the old state for a short time.

**Tests (Stage A, no database).** 400 generated ledgers, valid and damaged, are compared with the unchanged `reconcileDataset()` (`test/ledger/verification-differential.test.ts`). Further cases cover parts and pages of many sizes, writers during the account pass, changed rows and the open-stake limit.

## 40. Checkpoint 3: concurrent schema changes, performance, database mutation (2026-12-30)

**Status: TESTS WRITTEN; focused Windows PostgreSQL 16.16 run (Stage B, 2026-12-30): 31 cases passed, 0 failed, 0 skipped.** Three test files and this section, on top of `2ca4236`. No production source, migration, privilege or dependency changed. A passed case means that the outcome was the one written down in advance, not that it is acceptable: **the A10 residual risks (cases 2 and 3) were explicitly NOT accepted;** what became of them: §42. The performance result is a **smoke run, not a measurement**. No full regression, no Linux. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

### 40.1 Scope and state

| Item                                   | File or place                                | State                                                                                     |
| -------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A10, concurrent schema changes         | `test/persistence/concurrent-ddl.test.ts`    | 12 cases passed (Windows). Residual risk since then: §42.4                                |
| Ledger performance                     | `test/ledger/pg-performance.test.ts`         | 8 cases passed (Windows), **`smoke` profile only**. The target is not measured            |
| Database mutation                      | `test/ledger/pg-mutation.test.ts`            | 11 cases passed (Windows): 69 mutants, three sweeps                                       |
| Migration timeouts and connection loss | `migration-timeouts`, `migration-connection` | **Implemented and qualified** (Windows, focused, 2026-12-30): `2af51eb`, `d54d697`, local |
| Other mandatory qualification          | §40.6                                        | Gaps, listed there                                                                        |

### 40.2 A10: the seven cases

The privilege check (O-6) reads the catalog in several queries. A schema change can commit between them. Each case makes that overlap happen at a known point and names every outcome in advance. **In Stage B all seven ended exactly as listed.**

| #   | Case                                                        | Expected and observed                                                                                                   |
| --- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1   | A trigger is dropped and recreated identically              | This check stops (`catalog`), a new one passes                                                                          |
| 2   | A trigger is disabled after the check's snapshot            | **This check passes**; the next one stops (`trigger-integrity`)                                                         |
| 3   | Two wrong definitions combine into a correct one            | A check on the first stops. **The check during the second passes**; the next one stops                                  |
| 4   | A bad change between the startup checks                     | Identity runtime and Authority both refuse to start (`trigger-integrity`)                                               |
| 5   | A migration is open and uncommitted, then rolled back       | Checks pass, before and after; the migration reports `migration-connection-lost`                                        |
| 6   | A migration is committed under a running monitor            | Data only: drain (`migrations`). A structural change: stop, without a second reading                                    |
| 7   | A trigger is dropped while a ledger unit is open on a table | The drop waits: it fails with `55P03`, or succeeds after the unit committed under its guards; then the next check stops |

- **Residual risk, cases 2 and 3: NOT ACCEPTED (owner, 2026-12-30).** One check passes although the state is wrong. That the tests observed what they expected does not resolve it.
  - **Case 2:** the check describes its snapshot, and the change came just after it. Every periodic check has this gap.
  - **Case 3 is more serious:** the check approved a combination that never existed. The definitions are read at different moments, although the transaction has one snapshot. It needs two crafted changes by the table's owner.
  - **Exposure with the default timing:** until the next check, about 10 s. If later checks cannot be completed, the last pass counts for at most 30 s.
- **Rule for isolated local development (owner, 2026-12-30): change the schema only while every runtime is stopped.** This keeps the overlap from arising; it does not detect it.
- **Remaining exposure in the other cases:** case 4, a change after the last startup check is case 2; case 6, the time until the next check; case 7, the table is unguarded from the drop until the next check.
- **Never acceptable, and a failure of the test:** a wrong state that passes a second check, a startup accepted in a wrong state, any other outcome than the listed one.
- **Real overlap:** changes are committed between two named queries, or while the server reports a session as waiting. The check's open transaction is seen in `pg_stat_activity` before and after the change. No case depends on a delay.
- **Isolation:** one database for each case, dropped afterwards and checked to be gone. The extra migration of cases 5 and 6 exists only in a temporary directory.

### 40.3 Performance: method

**Target: 500 ledger transactions per second with p99 ≤ 20 ms.**

- **Open loop:** arrivals follow a fixed schedule that never waits. Latency counts from the scheduled arrival, so waiting behind a slow transaction is included.
- **Failures count:** an arrival that failed, got no answer or could not be issued has an unbounded latency and is missing from the throughput. The load is never reduced.
- **Load:** stakes and settlements alternate over 1,000 players, 45 % cash-outs, 45 % losses, 5 % jackpots, 5 % voids. Each runs through the wallet and the store with the runtime's own limits and role.
- **Recorded:** offered and achieved rate; successful, failed and not issued; p50, p95, p99 and maximum of the end-to-end latency, the wait for a connection, the rest, and the lateness of the generator; SQLSTATEs; CPU, memory, event-loop delay; commits, rollbacks, deadlocks, WAL, checkpoints.
- **Afterwards:** `LedgerVerifier` examines the whole ledger in both passes, and the stored rows are compared with the answers.
- **Refused:** a cluster with `fsync`, `full_page_writes` or `synchronous_commit` off.

| Profile       | Load                                                                                                          | Meaning                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `smoke`       | 50/s for 5 s                                                                                                  | Shows that the test works. Never a measurement                                 |
| `development` | 500/s; 15 s warm-up; 3 runs of 60 s, then one of `checkpoint_timeout` + 60 s, which must contain a checkpoint | Recorded, not enforced. Windows results are developmental                      |
| `linux`       | The same                                                                                                      | Enforced. Refuses any other system, and needs the approved environment's label |

**Limits:** arrivals are evenly spaced. The burst of settlements at the end of a round and the stakes of a full round are workloads of their own (§47). The generator runs in the process it measures and polls, so its CPU time is included. The environment for the final measurement is not decided.

**Smoke run (Stage B). This is NOT the qualification at 500 transactions per second and says nothing about it.** One tenth of the target rate, for 5 s, on a Windows laptop:

| Check         | Smoke result (50/s for 5 s)                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Arrivals      | 250 of 250 succeeded; 0 failed, 0 not issued                                                                                                        |
| Latency       | p50 5.1 ms, p95 7.1 ms, p99 7.4 ms, maximum 8.2 ms                                                                                                  |
| Verdict       | `not-a-measurement`; the target is neither met nor missed                                                                                           |
| Ledger        | 1,350 transactions stored, 1,350 answered; consistent                                                                                               |
| Queue, errors | The smoke run formed no queue and had no error. A separate probe forced a wait (212 ms recorded), an error (counted) and 40 of 50 not issued        |
| Not shown     | Sustained load, a checkpoint (none occurred), growth of the ledger, the burst at the end of a round, Linux. `wal_sync` stays 0 with this WAL method |

The smoke run was done twice, because it showed two defects of the test itself, both corrected: the event-loop delay contained its own sampling interval of 10 ms, and arrivals that were never issued did not fail the smoke profile.

### 40.4 Database mutation: inventory

Each mutant removes one protection in a transaction that is always rolled back, then tries to break the rule with raw SQL. Expected are: the refusal with the protection, the result without it, what O-6 finds and what reconciliation finds. **A mutant that nothing notices fails the test and is reported, and so does any difference.** There are 69 mutants; **in Stage B all ended as expected, with no survivor**:

| Area                      | What is removed or weakened                                                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| History                   | Append-only and no-truncate rules of transactions, entries, currencies and the audit log; no deletion of accounts                                   |
| Stored balance (FI-5)     | Projection guard, its amount, applied once, no skipped entry, no balance at birth, range, one account per player                                    |
| Legs (FI-4, FI-6)         | Sum of zero, number of legs, legs added later, a transaction without legs, foreign keys, own player only, integer amounts                           |
| Settlements (FI-7, FI-8)  | Needs a stake, matches it, one for each bet, a win not below its stake                                                                              |
| Idempotency (FI-8)        | Unique key, key derived from the fact                                                                                                               |
| Epoch and login           | Fence: trigger, epoch, expiry, login; grants without an epoch                                                                                       |
| Economy                   | Both amounts, initial grant, low balance, open bet, unprojected settlement, 24 hours                                                                |
| Lease                     | Transitions, release by the holder only, audited acquisition, the row stays, login, epoch as a key (its locking effect: `pg-fence-race.test.ts` T4) |
| Rounds, reveals, identity | Lifecycle, fence, reveal link and time; player identity, final revocation, single-use tickets                                                       |
| Verification records      | Epoch of a run, full before incremental, position never lower, writer, clearance guard                                                              |
| Privileges                | Three grants the runtime role must not have; row security                                                                                           |

- **Sweeps:** every trigger is disabled, every function changed, and every key, CHECK, foreign key and unique index dropped, one at a time.

**Detection (Stage B).** Seen by O-6 as it is at this checkpoint:

| Changed one at a time          | Total | Seen by O-6 | Not seen |
| ------------------------------ | ----: | ----------: | -------: |
| Mutants                        |    69 |          61 |        8 |
| Triggers                       |    45 |          45 |        0 |
| Functions                      |    23 |          23 |        0 |
| Constraints and unique indexes |   123 |           7 |  **116** |

- **The 8 mutants O-6 missed:** reconciliation found 6, only after the damage was committed; the next layer of the database refused the other 2.
- **O-6 is the only detector of 28 mutants,** among them the rules of the fence, the lease, reveals and identity.
- **Coverage gaps of O-6:** it names 7 constraints. If the unique idempotency key, one settlement for each bet, or the balance range is lost, O-6 stays silent and a duplicate credit, a second settlement or an overdraft can be committed. A separate probe showed that it also misses a dropped NOT NULL, a changed column type, default or identity, a CHECK weakened under its own name, a unique index replaced by a plain one, and tables set to UNLOGGED (emptied after a crash). The extension of the policy (§41) closes these gaps since then: it finds all 69 mutants.
- **Limit of the suite:** it uses `reconcile()`, which does not notice a wrong number of legs. The scheduled verifier does (`entry-count-mismatch`).
- **Found, not changed:** the Authority's login can insert a round directly as `betting`, `chests` or `ended`, because `rounds_transition` guards only updates; and the database does not tie a stake to the state of its round. Both belong to D-6.
- **Not covered:** changes to NOT NULL, roles or cluster settings (the last two: `privilege-drift.test.ts`); FI-9, which no schema change can show (`boundaries.test.ts`).

### 40.5 Prerequisites, isolation, evidence

- **Cluster:** the private PostgreSQL 16.16 test cluster, isolated (§34.16), no other client. `AQUADIVE_PG_TEST_URL` and `AQUADIVE_PG_EXPECT_SYSTEM_ID` must name the same one.
- **Order:** one file at a time, never beside another suite. The performance test needs the machine for itself, on mains power.
- **Opt-in:** without its settings the A10 suite is skipped. Performance needs `AQUADIVE_PG_PERFORMANCE=1` and `AQUADIVE_PERF_PROFILE`, mutation `AQUADIVE_PG_MUTATION=1`; asked for with anything missing, they fail.
- **Windows:** start Vitest from a path with a capital drive letter (`C:\…`). From `c:\…` it loads itself twice and every file fails before its first test.
- **Evidence to keep:** hashes of the source, migrations and tests; the command and its settings without credentials; the complete output with the `A10-OBS`, `MUTANT-OBS` and `PERF-OBS` lines; the server's log; databases, roles and settings before and after; checksums of all of it.

**Evidence of Stage B:** outside the repository, `p89-ckpt3-stage-b`, 58 files; SHA-256 of `SHA256SUMS`: `d6b0b96f71a69f18dc99b155e4f94864c3fab87ef474d88ab4cb5293d76a3ada`. The cluster's roles, memberships and settings ended as they began.

**Acceptance:** all seven A10 cases with exactly the listed outcomes; no surviving mutant and no unexpected result; nothing left behind; a consistent ledger after every performance run. The performance target is accepted only from the `linux` profile in the approved environment. A skipped test is not a passed one.

### 40.6 Mandatory qualification that is missing

| Requirement                                                                   | State                                                                                                                                                                 |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Property test: 100,000 independent sequences** (approved 2026-12-28)        | **PASSED on 2026-12-31 (§44)**, against the in-memory store: 100,000 sequences of 100 operations, with replenishments. This decision replaces the open interpretation |
| **Dump and restore; privileges and O-6 on a restored database** (O-9, §37.8)  | **PASSED on 2026-12-31 (§45)**, focused, on Windows. Limits: §45.4                                                                                                    |
| **Older build against a newer database, and the documented rollback** (§37.8) | **PASSED on 2026-12-31 (§45)**, focused, on Windows, with builds of 0010 and 0013                                                                                     |
| FI-4 to FI-9 as acceptance criteria                                           | FI-4, FI-5, FI-6 and FI-8 have mutants, passed on Windows. FI-7: only "a win is not below its stake"; the calculation of a payout is P8-10. FI-9: static tests only   |
| A10                                                                           | Case 3 corrected (§42). The rest of case 2 is accepted only for isolated local development (§42.4)                                                                    |
| O-6: constraints, indexes, columns, durability                                | Gaps above, closed by the extension (§41): focused PostgreSQL tests passed on Windows                                                                                 |
| Performance: 500/s with p99 ≤ 20 ms                                           | **Not measured** (smoke only); the Linux environment is not approved                                                                                                  |
| Full regression on Windows, then Linux once                                   | Not run                                                                                                                                                               |
| J-4 (§37.4): a role storing its own unsafe setting, or owning a large object  | **Verified on 2027-01-01 (§46.2)** on Windows: both stop every runtime. The owner's decision for a network is open                                                    |

### 40.7 D-6: the design as it was proposed (since decided, implemented and tested on Windows PostgreSQL: §43)

**D-6 must be decided and implemented before the consolidated Windows and Linux qualification** (owner, 2026-12-30), because it changes the schema, the policy and the way a round opens. It stays a mandatory blocker before any P8-10 integration. **Migration 0014 is reserved for D-6, migration 0015 provisionally for B-2** (§39 and earlier records still name 0014 for B-2).

The proposal, kept for its own review:

- **Guarantee:** no round enters `betting` unless the database itself finds valid evidence in the same transaction.
- **Atomic admission:** a trigger on `rounds` with the caller's rights. Only `admitted` rounds may be inserted. `admitted` → `betting` requires the current, unexpired lease of this login, its row locked so that a takeover waits; no uncleared discrepancy in any epoch; the newest finished full and incremental runs consistent, from this epoch and one verifier instance; no later run abandoned or begun by another instance; the full run begun at most 72 hours ago, the incremental one at most 180 s ago, neither in the future. It uses the real clock and requires `READ COMMITTED`. Anything missing or unreadable refuses, with an SQLSTATE of its own.
- **Concurrent findings:** a discrepancy committed before the trigger reads always blocks the opening. One committed between that read and the round's commit counts as later. Closing that gap needs a lock shared with the verifier.
- **Active rounds:** later transitions, settlement and interruption are not checked. `RoundStore` can commit the end of one round together with the opening of the next, so a refusal would undo the end: the opening needs a transaction of its own.
- **Stakes:** proposed that the database also refuses a stake unless its round is `betting`.
- **Privileges:** the only new grant is EXECUTE for the two Authority logins. The schema owner, a superuser and an old backup remain (B-2).
- **Open decisions:** the ordering at read time or the shared lock; stakes here or as a P8-10 entry condition; bets in an open round after a stop; no bypass for development runs.

**Deferred, unchanged:** B-2, evidence under another administrator, is required before any deployment beyond isolated local development.

## 41. O-6 extension: the whole schema (2026-12-30)

**Status: IMPLEMENTED; the focused PostgreSQL qualification (Stage B) PASSED on Windows, PostgreSQL 16.16 (§41.6).** Not run: Linux, the full regression. Two wrong states can still combine into one pass (§41.3). No migration, privilege, setting or dependency changed. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

### 41.1 What is compared now

The checks of sessions, roles, grants, triggers, functions, settings, isolation, advisory locks and migrations are unchanged.

| Query         | Entries | Content                                                                                                                                                        | Finding                |
| ------------- | ------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `constraints` |     120 | Every primary key, UNIQUE, foreign key and CHECK: definition, validated, its index valid and checked at once. Before: 7. Also no row security, no rewrite rule | `constraint-integrity` |
| `indexes`     |      42 | Every index: unique or not, valid and ready, columns and their order, condition of a partial index, default operators                                          | `constraint-integrity` |
| `columns`     |     130 | Every column of the 16 tables: type, NOT NULL, identity, generated, default, collation                                                                         | `column-integrity`     |
| `storage`     |  16 + 7 | Every table and identity sequence: logged (kept after a crash); access method and tablespace; how the sequence counts                                          | `storage-integrity`    |

- **Idempotency:** the unique key, and the CHECK that derives it from the fact. **One settlement for each bet:** the partial unique index with its condition. **Balance range:** the CHECK. Losing or weakening any of them, also under its own name, is now a finding.
- **Response: STOP, for every one of them,** on the first finding and without confirmation, with the same consequences as before: a startup is refused, a running Authority or identity runtime ends with exit 8, the lease is not released (§36.4, §36.5). `column-integrity` and `storage-integrity` are new reasons; a missing or additional object is a finding too.
- **An index that only serves speed counts as well.** Any difference means that the schema is not the one that was qualified.

### 41.2 Where the expected side comes from

- It is written in `privilege-policy.ts` and never read from a database.
- A test derives it a second time from migrations 0001 to 0013 and the `schema_migrations` statement of `migrate.ts`: it parses the DDL, applies PostgreSQL's rules for generated names, prints each expression as version 16 does, and demands exactly the same text. A form of SQL it does not know fails the test.
- A separate comparison with the catalog recorded in Checkpoint 3 Stage B (§40.5) found all 120 constraints, 42 indexes, 130 columns and 23 tables and sequences identical.

### 41.3 One snapshot, but not one consistent observation

- The four queries read catalog **rows** in the check's one snapshot. They do not use `pg_get_indexdef`, which reads the current state. A constraint, index, column or table that is changed or repaired during a check is seen as it was at the snapshot (run on PostgreSQL).
- **Correction (Stage B): case 3 of §40.2 is not excluded for constraints.** An earlier version of this section said it was. Three parts of the check still read the **current** catalog, and through each of them two wrong states were combined into a pass:

| Read from the current catalog                                 | Combination that passed                                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The printed definition of a trigger                           | Case 3 of §40.2                                                                                                                                         |
| The names of columns inside a printed expression              | A CHECK on `rounds.opened_tick` in the place of the one on `admitted_tick`; during the check the two columns swap their names, so it prints as expected |
| Whether a role may execute an advisory-lock function (§34.15) | PUBLIC may execute one; during the check that is revoked and DELETE on `rounds` is granted to an Authority login                                        |

- The check before and the check after each of them refused. Each needs a wrong state and a second change, by the owner or a superuser, committed during the check. **Case 3 stays open and is not accepted** (§41.5).
- Two settings that change how definitions are printed (`IntervalStyle`, `quote_all_identifiers`) are fixed for the check, so a server's own choice is not taken for drift.
- Printing a CHECK or a default needs a brief ACCESS SHARE lock on its table, now for every table. While another session holds ACCESS EXCLUSIVE, the check is `unavailable`, not drift.
- `REINDEX CONCURRENTLY` and `CREATE INDEX CONCURRENTLY` create an additional index for a while, which is a STOP. As for every schema change: stop all runtimes first.

### 41.4 Limits

- **PostgreSQL 16 only.** Printed expressions, generated names and catalog columns are those of version 16. Version 18, for example, lists every NOT NULL in `pg_constraint`. Another version is refused, not accepted: review the policy before an upgrade.
- **A new migration needs its change in the policy** (0014 and 0015 included). The derivation test fails until then.
- **Not compared:** the current value of a sequence, the order of columns, statistics targets, storage parameters (fillfactor, autovacuum), the tablespace of an index, internal foreign-key triggers that are missing altogether, and the list of §36.1.
- **Still periodic:** drift is unseen until the next check. Detection undoes nothing.
- **A restored database** is not qualified (§40.6).

### 41.5 A10: proposal to reduce the remaining risk

**Point 1 is implemented since then and passed its focused Windows run (§42).** Points 2 and 3 are not implemented.

1. **Case 3, to be closed in the check.** Record the row versions (`oid`, `xmin`) of the application's rows in `pg_trigger`, `pg_proc`, `pg_constraint`, `pg_index`, `pg_attrdef`, `pg_attribute` and `pg_class` at the start, and read them again in a **new snapshot** after the last query. Every change leaves a new row version, also one that is undone. If anything differs, the check does not pass and is repeated. This needs no migration and no privilege.
2. **Case 2, to be made harder to reach.** The migration tool refuses to start while a lease is live or a runtime is connected. The rule of §40.2 becomes a check; it binds only that tool.
3. **Case 2, the rest.** No periodic check can remove it. Only the database can, for example a schema generation that DDL raises and the fence compares in each protected transaction. That needs a superuser's event trigger and a migration: to be reviewed with B-2.

Remaining after 1 and 2: a change by the owner or a superuser that bypasses the tool, until the next check (about 10 s; at most 30 s if checks cannot be completed). **It stays unaccepted until the owner decides.**

### 41.6 PostgreSQL qualification (Stage B, 2026-12-30)

Windows, a private PostgreSQL 16.16 cluster on loopback. **122 different tests in 7 files passed, none failed.** The qualified code is that of this section; afterwards only comments, one test title and documentation changed.

| File                         | Passed | What it shows                                                                                                                                                              |
| ---------------------------- | -----: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `privilege-drift.test.ts`    |     63 | 22 new kinds of schema drift, each found from all five runtime logins; another printing style is not drift; a change and a repair during a check                           |
| `pg-mutation.test.ts`        |     15 | O-6 finds **69 of 69** mutants, the 8 it had missed included, and **630 of 630** single changes of the sweeps (constraints, indexes, columns, defaults, tables, sequences) |
| `lease.test.ts`              |     20 | The lease with the extended policy                                                                                                                                         |
| `concurrent-ddl.test.ts`     |     12 | The seven cases of §40.2, with the same outcomes: **cases 2 and 3 still pass once**                                                                                        |
| `authority-e2e.test.ts`      |      7 | Selected: competing Authorities, drift under a running Authority, refused startups                                                                                         |
| `migration-timeouts.test.ts` |      3 | Selected                                                                                                                                                                   |
| `verifier-e2e.test.ts`       |      2 | Selected                                                                                                                                                                   |

- **Duration of the queries of one check:** median 33 ms on a warm connection, 123 ms on a new one; the slowest of five at once 256 ms. The limit is 5 s.
- **Probes outside the repository** proved the assumptions of Stage A, and disproved one: §41.3.
- **Evidence** (outside the repository): `p89-o6x-stage-b`, 73 files, SHA-256 of its `SHA256SUMS` `5a61d2b58428ba0014eeb4bcb5d3c4250d61f296c1acf7198557476b7da30f67`.

## 42. A10: one consistent observation of the catalog (Stages A and B, 2026-12-30)

**Status: IMPLEMENTED; focused Stage B run on Windows PostgreSQL 16.16 passed (§42.6). A10 is NOT fully resolved:** the round-opening defect of §42.7 is corrected with D-6, and that passed its focused run on Windows PostgreSQL 16.16 (§43.9, §43.11); but the rest of case 2 is accepted only for isolated local development (§42.4). No migration, privilege, setting or dependency changed. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

### 42.1 The rule

A check passes only between two equal observations of the catalog.

1. **First observation:** the first query of the check's transaction. It takes the snapshot that all later queries share.
2. The whole policy, unchanged (§36.1, §41.1), then the end of that transaction.
3. **Second observation:** the only query of a new transaction, so with a new snapshot.

An observation (`CATALOG_STAMP_SQL`) is one line for each of 15 catalogs: the number of rows and a SHA-256 over the key and `xmin` of each row. `xmin` is the transaction that wrote the row. A committed change leaves another value, **also a change that was undone**. The observation says whether something changed, never whether it is right.

### 42.2 If the observations differ

| Situation                                      | Result                                                                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| First difference                               | No pass. **Earlier evidence is withdrawn at once.** The whole check is repeated once, on the same connection               |
| The repeat is consistent and correct           | Pass. The evidence counts from the start of the **first** check                                                            |
| The repeat finds drift                         | As always (§36.2): a STOP finding is final at once                                                                         |
| The repeat differs too, fails or is late       | `unavailable` (`inconsistent`, an SQLSTATE or `deadline`), and the evidence stays withdrawn                                |
| A deviation was found in an inconsistent check | It counts. A DRAIN finding goes to its confirmation, which gets a repeat of its own only if the first check did not use it |
| An observation is malformed or incomplete      | STOP finding (`catalog`)                                                                                                   |

- **Time:** both observations, the check and the repeat share the one deadline of 5 s. Each query keeps its 2 s. (A DRAIN finding is confirmed by a second run with a deadline of its own, as before.)
- **At startup:** refused, stage `database`, detail `inconsistent`. This holds for the Authority, the identity runtime, the verifier and the recovery tool.
- **Without evidence while running,** the existing rules for expired evidence apply **at once instead of after up to 30 s** (§36.4, §36.5): a publishing Authority drains and ends with exit 3, **but only once the repeat has ended without a pass (§42.7)**; a holder that does not publish yet ends; a standby cannot acquire; the identity runtime refuses until a check passes; the verifier ends with exit 3.
- **Before a planned release:** an inconsistent check does not release the lease; it expires.

### 42.3 What it covers

- **Rows of the application's schemas:** `pg_class`, `pg_attribute`, `pg_attrdef`, `pg_constraint`, `pg_index`, `pg_trigger`, `pg_rewrite`, `pg_sequence`. So tables, columns, defaults, constraints, indexes, triggers, rules, sequences, their owners and privileges.
- **All rows:** `pg_namespace` (without temporary schemas), `pg_proc` (the advisory-lock functions included), `pg_database`, `pg_auth_members`, `pg_db_role_setting`, `pg_parameter_acl`, and the visible content of `pg_roles`.
- **The three known mixtures (§41.3)** each change at least one of these rows, so the check that passed before must now be repeated, and the repeat sees the second wrong state.
- **Case 2 becomes narrower:** a change committed between the snapshot and the second observation no longer passes.
- **Not a change:** ledger work, `nextval`, `ANALYZE`, `VACUUM`, temporary tables, DDL that is rolled back. Confirmed in Stage B: 563 checks by the five runtime logins during 1,060 ledger units and 21 maintenance rounds caused no repeat.
- **Any other DDL in the application's schemas causes a repeat,** harmless DDL too; so does creating or dropping any database of the cluster.
- **Later migrations need no change here.** The observation names no object, so the triggers and functions of 0014 (D-6) are covered as soon as they exist. The policy itself still needs its change (§41.4).

### 42.4 What stays outside

- **Case 2, the rest:** a change committed after the second observation. The check passes; the next one finds it, after about 10 s. The evidence counts for at most 30 s. No periodic check can remove this. Reproduced in Stage B (case 11).
  **Owner decision, 2026-12-30: accepted only for isolated local play-money development,** and only if every runtime is stopped before schema maintenance or administrative changes. It is not accepted for any network or public deployment.
- **Role attributes** (`pg_roles`) are compared by content, because runtimes cannot read `pg_authid`. A change that is made and undone between the two observations is not seen.
- **An object that is created and dropped again between the two observations** leaves no row and is not seen.
- **Not observed, but read by the policy in its snapshot:** the content of `schema_migrations`; grants on system tables, views and columns; what a role owns in other databases; built-in types, languages, access methods and operator classes. A change to one of them during a check is found by the next check.
- **The administrator:** the owner or a superuser can change the schema, or the catalog directly, at any time. Detection undoes nothing. This risk is not accepted; it stays open and belongs to B-2.
- **The list of §36.1** (passwords, `pg_hba.conf`, server configuration …) is unchanged.
- **Assumption about PostgreSQL:** a session learns of another session's committed change before it answers later queries of the check. The two are not one atomic step in the server.

**Rule, unchanged: change the schema only while every runtime is stopped.** A change under a running Authority can now end it.

### 42.5 Tests without a database

- `privilege-monitor.test.ts`: the order of the queries, one repeat and no third check, the shared deadline, no renewal by a failed or incomplete check, malformed observations, drift found by the repeat, no release.
- `privilege-policy.test.ts`: the observation covers every catalog that the policy reads, except those named in §42.4; it uses row versions and no function that reads the current catalog.
- **Startup, against a scripted driver:** identity runtime (`runtime.test.ts`), Authority (`authority-e2e.test.ts`), verifier and recovery tool (`verifier-e2e.test.ts`).

### 42.6 Stage B on PostgreSQL (2026-12-30, Windows, PostgreSQL 16.16)

**139 distinct cases passed, 0 failed: 41 on PostgreSQL and 98 without a database.** This was a focused run, not a full regression. In `privilege-drift.test.ts`, 49 cases were not selected, because repeated sweeps were excluded: 44 single-drift cases and 5 cluster-role cases. In the Authority, verifier and identity files only the cases that concern A10 were run.

| File                      | Cases                                                                                                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `concurrent-ddl.test.ts`  | 12 of 12. 1 and 4 to 7: as in §40.2. **2 and 3: the check during the change now refuses**                                                             |
|                           | 8, 9: the other two mixtures of §41.3 are refused                                                                                                     |
|                           | 10: a harmless change during the check passes after the repeat; one in each check gives `inconsistent` and no evidence                                |
|                           | 11: a change after the second observation passes once (the residual risk), and the next check stops                                                   |
|                           | 12: ledger units, `ANALYZE`, `VACUUM` and a temporary table during a check cause no repeat                                                            |
| `privilege-drift.test.ts` | The observation is equal for all five runtime logins and shows ten kinds of change, each made and undone. The existing cases; the duration of a check |

- **Withdrawal:** in 275 samples taken while a repeat was pending, the evidence was never fresh and the identity runtime never admitted. A failed, late or abandoned repeat restored nothing.
- **Without consistency:** three real Authorities completed the open round, opened no later one, ended with exit 3 and did not release the lease.
- **Time limit:** a check and its repeat stopped together at 5,014 ms.
- **Duration** (laptop on battery, old and new version measured side by side, not a performance qualification):

| Situation                         | Before       | Now          |
| --------------------------------- | ------------ | ------------ |
| Existing connection, median / max | 63 / 83 ms   | 103 / 111 ms |
| New connection, median / max      | 229 / 245 ms | 261 / 373 ms |
| Five logins at once, median / max | 73 / 87 ms   | 117 / 133 ms |
| With one repeat, median / max     | –            | 208 / 260 ms |

### 42.7 Confirmed production defect: a round can open while a repeat is pending

**Corrected with D-6 (§43.3), committed locally as `8d23b8d` and `b6c3444`; the focused Stage B on Windows PostgreSQL 16.16 passed:** all 10 openings that were due while a repeat was pending were refused (§43.9). Not run: Linux, the full regression. What follows describes the state before it.

The evidence is withdrawn at the first difference, but nothing asks the monitor when the scheduler of an Authority that **already publishes** opens a round. Lease acquisition, readiness and the identity runtime do ask. Only the drain stops new rounds, and it begins when the repeat has ended without a pass.

- **Reproduced in Stage B:** 2 openings in 17 pending windows, on two real Authorities.
- **Exposure:** as long as the repeat, at most the rest of the 5 s.
- **Not accepted.** Owner decision, 2026-12-30: it must be corrected together with D-6. If a round is due while a repeat is pending, the round is not opened and the Authority drains; an active round is completed.

## 43. D-6: the database admits rounds and stakes (Migration 0014, Stages A and B, 2026-12-30)

**Status: IMPLEMENTED; the focused Stage B run on Windows PostgreSQL 16.16 passed (§43.9). The publication gate was corrected afterwards (§43.11). Stake visibility is open (§43.10).** No full regression, no Linux run, no performance qualification. Committed locally as `8d23b8d`, the gate correction as `b6c3444`; not pushed. SHA-256 of migration 0014: `4cc7d3829ccf171e8d2f98639e65ec99251a020796dde9e01e8cbdcb92789a85`. Local play-money development only. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

### 43.1 Rounds

- **A round begins as `admitted`,** written by its own epoch, with nothing disclosed. Any other insert is refused (`AQ070`).
- **`admitted` → `betting`** needs all of the following when the database checks it:
  - **Lease:** its current epoch, held by the login of this session, not expired by the real clock (`AQ001`). The row is locked, so a takeover waits for the writer and the other way round.
  - **Evidence** (`AQ070`): the rules of §39.10, now in the database. In this epoch, the newest finished full and incremental runs are consistent and of one verifier instance; no other instance has begun; no run was abandoned; no discrepancy is uncleared. The full run began at most 72 hours ago, the incremental one at most 180 seconds ago.
- **Isolation:** only `READ COMMITTED`. An older snapshot could answer with evidence that no longer holds.
- **Every other transition is unchanged.** An open round plays to its end, whatever the evidence says.

### 43.2 Stakes

- **A new stake** needs the same lease and evidence, and its round must be `betting` and admitted in the stake's epoch (`AQ071`).
- **Closing the betting** and a stake exclude each other through the round's row: the closing waits for a stake that has passed, and a stake that waited for the closing is refused. The row is locked `FOR NO KEY UPDATE`, so the stakes of a round and its closing take turns (§43.9).
- **Lock order:** player account → lease → round.
- **Not concerned:** settlement, void, grants, and the replay of a stake that is on record. Accepted bets are settled after a stop.
- **In the store:** `PgLedgerStore` takes `mayStake`, asked synchronously right before a new stake is sent; anything but `true` refuses. The store is still wired nowhere. **P8-10 must supply `mayStake` from the Authority's own evidence,** which the database cannot see.

### 43.3 The Authority: the A10 gap closed

The scheduler still opens a round by itself on the end tick of the one before. That opening counts for nobody until it is stored and shown. `FencedRoundSource` asks twice, synchronously and without a query:

1. **before the opening is sent** to the database;
2. **after it was stored, before it is shown.** No I/O lies between this answer and the frame.

It asks `PrivilegeMonitor.fresh()` (O-6, A10) and `VerificationAdmission.mayOpenRound()` (§39.4). While a catalog repeat is pending, `fresh()` is false, so a round that is due then is refused at once. It does not wait for the repeat, so no betting time is lost. **A refusal is final for the process,** also if the repeat passes.

### 43.4 Separate transactions, refusal and recovery

An opening is always a transaction of its own. What came before it, the end of the previous round included, is committed first.

| Situation                                  | Result                                                                                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Refused by the Authority or the database   | The previous round's end is stored and shown. The new round becomes `interrupted` (`opening-refused`), never shown. Drain                  |
| Evidence lost after the opening was stored | The round becomes `interrupted` (`opening-withdrawn`), never shown, also if its frame already waits in the gate (§43.11). Drain            |
| COMMIT of the opening without an answer    | Not a refusal: nothing is shown or repeated, the broadcast ends, exit 3. The next Authority's recovery interrupts the round, stored or not |
| Refused before the broadcaster runs        | The process ends at once and releases the lease. A round that was stored is interrupted by the next Authority's recovery                   |
| Marking the refused round fails            | The broadcast ends without a release. Recovery interrupts the round                                                                        |

**After a refusal:** the reveals of ended rounds are stored first, then the scheduler is stopped, and its halt is recorded. The spectators see the state between the two rounds. **Exit code:** 3 without privilege evidence, 9 for the verification or a refusal by the database.

### 43.5 The verifier is mandatory

`dev/authority-pg-dev.cjs` always waits for the independent verifier. The option `--reconcile` is gone and there is no switch to replace it. Tests write valid evidence with the verifier's login, or run the verifier.

### 43.6 Privileges

| Role                             | New in 0014                                                      |
| -------------------------------- | ---------------------------------------------------------------- |
| `aquadive_app`, `aquadive_app_b` | `EXECUTE` on `round_admission_guard()` and `stake_round_guard()` |
| Every other role, and `PUBLIC`   | Nothing                                                          |

No table, column, index or table privilege changes. Both functions run with the caller's rights and a fixed `search_path`. O-6 pins 25 functions, 49 triggers and 80 grants for each Authority slot. The migration checks its functions, grants, triggers and conditions itself, and fails as a whole.

### 43.7 Limits

- **From the read to the commit.** The evidence is read in one statement of the writing transaction. A discrepancy or an expiry that comes between that read and the COMMIT does not undo the write; it stops the next one. This is **not a commit-time guarantee**. A lock shared with the verifier would close the interval, but needs new privileges: to be evaluated before any deployment.
- **What the Authority has not read yet.** It reads the verifier's records once a second. A discrepancy that was recorded but not read yet does not hold an opening back (§43.11). The database refuses new stakes and openings from the record on.
- **The database does not see the privilege evidence** of the Authority's process. That part binds only an Authority that runs this code.
- **The scheduler does not know of a refusal.** The refused round runs on in its process, unseen, until the reveals are stored and it is stopped.
- **Stakes of one round take turns** from the lock on the round's row to their COMMIT. That keeps constant stakes from holding up the closing of the betting (a shared lock did, §43.9), and limits how many stakes a round can take per second. Accepted provisionally, for isolated development only (owner, 2026-12-30); the final decision needs the Linux performance qualification with concurrent stakes and settlements.
- **Cost:** each opening is one more transaction, and each stake reads the evidence. Not measured.
- **Not covered:** the schema owner, a superuser, a stolen verifier login (B-2).
- **Upgrade and rollback:** only while no Authority, identity runtime or verifier runs. An older build refuses the new schema. Going back needs the verified backup from before the migration, or an approved forward migration.

### 43.8 Tests

- **Without a database (run):** `round-admission.test.ts` drives the real store, source, broadcaster and privilege monitor over a scripted database: order, both kinds of refusal, withdrawal, a lost COMMIT, a pending repeat, the reveal before the stop, stakes. The policy, the pins and the harness's startup are in their existing files.
- **PostgreSQL (run in Stage B):** the same file has each evidence condition by itself, the lease and a takeover, invalid inserts and stake times, closing against stakes, settlement after a stop, the refused opening, the pending repeat, the lost COMMIT with recovery, the self-check, and the upgrade from 0013 with a failed attempt. `pg-mutation.test.ts` has eight new mutants. The existing ledger and Authority suites were adapted to need evidence.
- **`os-suspend.test.ts`** runs the independent verifier beside both Authorities since Stage B. Its suspension, takeover and recovery assertions are unchanged.

### 43.9 Stage B on Windows PostgreSQL 16.16 (2026-12-30)

| Run                                                        | Passed | Failed | Skipped |
| ---------------------------------------------------------- | ------ | ------ | ------- |
| 20 files against PostgreSQL, final migration               | 636    | 0      | 11      |
| Pins and units without a database, final code              | 295    | 0      | 0       |
| Other units, run before the lock change, not touched by it | 282    | 0      | 0       |

- **Skipped, not run:** 9 cases that change the whole cluster, 2 memory measurements.
- **Catalog:** 23 functions became 25, 45 triggers became 49, nothing was removed. The only new privilege is the one of §43.6.
- **Production defect found and corrected: constant stakes held up the closing of the betting.** The stake guard locked the round `FOR SHARE`. PostgreSQL lets new shared locks overtake a waiting writer, so the closing waited as long as stakes kept coming. `FOR NO KEY UPDATE` makes both queue; it needs no new privilege. The migration's checksum before the correction was `c7b7b198…`.

| Concurrent stakers | Longest closing, `FOR SHARE`                 | Longest closing, `FOR NO KEY UPDATE` |
| ------------------ | -------------------------------------------- | ------------------------------------ |
| 8                  | 252 ms                                       | 39 ms                                |
| 16                 | 2,968 ms                                     | 74 ms                                |
| 32                 | 3 of 4 closings failed at the 5 s time limit | 188 ms                               |

- **The price:** at 32 stakers the median stake took 143 ms instead of 47 ms, roughly 200 stakes per second in one round. This was a small check on a laptop on battery, **not a performance qualification**. The target of 500 transactions per second is **not** shown to be reached.
- **A10, the defect of §42.7, on real Authority processes:** 29 windows with a pending repeat, 10 openings due inside them (2 by themselves, 8 with forced timing). All 10 were refused, 6 before they were stored and 4 before they were shown. None was shown, none opened later. The round before ended and was revealed each time, and the lease was released only after the scheduler's halt was stored.
- **Suspended process (Windows):** takeover 6.1 s after the freeze, no frame after the resume, exit 5.
- **Evidence** (outside the repository): `p89-d6-stage-b`, 152 files, SHA-256 of its `SHA256SUMS` `6eb7a7733102ce2ae3492e34c491d67972a560b47dcfcca5ec7fc5b4cb5ef7be`.

### 43.10 Gaps found in Stage B

1. **A queued opening: corrected (§43.11).** Stage B found that an opening that waited in the publication gate was still sent if the evidence was withdrawn meanwhile. Forced twice: the round was shown 7 ms and 39 ms after the withdrawal. From stored to shown it normally takes about 4 to 11 ms.
2. **A stake for a round that nobody was shown.** Once an opening is stored, the database takes stakes for it, also if the Authority ends before showing it: until the lease expires (about 3 s with the test's timing) or the round is interrupted. After the recovery they are refused. The database does not know what was published. **Owner decision, 2026-12-30: a mandatory entry condition of P8-10.** New stakes only for a round whose opening was published and that is still eligible, through `mayStake`. Whether the database must enforce it too is to be assessed then.

**Open requirements (owner, 2026-12-31).** The gate correction is accepted as a local development checkpoint only. **The requirement that no invalid opening is ever shown is NOT fully satisfied.**

| Open                                                                                                             | Needed                                                |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| An opening is shown before the Authority has learned of a discrepancy that is already on record (41 ms observed) | A decision on closing or accepting the interval       |
| The database takes stakes for a round that is stored but was not shown                                           | Solved before P8-10                                   |
| `mayStake` is optional, and leaving it out allows stakes                                                         | Mandatory, before P8-10                               |
| The database does not know what was published                                                                    | Assess a durable publication record (a new migration) |
| `concurrent-ddl.test.ts`, case 12, sometimes ran into its time limit (§43.11)                                    | Corrected in the test on 2027-01-01 (§46.3)           |

### 43.11 The publication gate checks openings (2026-12-30)

**Published** means: the frame with the round's `round.betting` was handed to a listener. `PublicationGate` decides that once per round, for all spectators:

- **The last check.** When the lease's confirmation has arrived, the gate checks the lease and asks `mayOpen()` again (§43.3), both synchronous. Nothing is awaited between the answers and the hand-over.
- **While the opening waits,** `mayOpen()` is asked in every turn of the event loop. Evidence that went and came back meanwhile has still withdrawn the opening.
- **A withdrawal is final.** From then on nothing from that opening on leaves the gate: not in frames that are queued, not in later ones, not for a spectator who joins. Such a frame carries only the events before the opening, so the previous round's end and its disclosures arrive, and the state between the two rounds. The frame format is unchanged.
- **Then as in §43.4:** the round becomes `interrupted` (`opening-withdrawn`), the reveals still due are stored, the scheduler is stopped, exit 3 or 9. Nothing is tried again.
- **Until the gate has decided,** the source reads no further events. Nothing more of the round is stored or shown. Reveals of earlier rounds go on.
- **Nobody watches:** `gate.witness` queues each opening for nobody, so that it is decided all the same. It costs one confirmation per round.
- **A published round plays on,** whatever the evidence says later.
- **A lost lease is no withdrawal.** Nothing more is sent, and the next Authority's recovery interrupts the round (`authority-failover`). The same follows if the COMMIT of the withdrawal gets no answer.
- **Ends the publishing:** a frame the gate cannot read, two undecided openings at once, or a round whose opening never came by.

**Limits:**

- A withdrawal counts from when the Authority knows of it. In one run a discrepancy was recorded while the opening waited, but not read yet: the round was shown 41 ms later.
- If reading and storing fall behind by a whole betting window, the withdrawal can no longer be recorded. The Authority then ends (exit 3) and recovery interrupts the round.

**Results (Windows, 2026-12-30 and 31; focused, no full regression):**

| Run                                                                  | Passed | Failed | Skipped |
| -------------------------------------------------------------------- | ------ | ------ | ------- |
| 7 files against PostgreSQL 16.16, final code                         | 205    | 0      | 2       |
| 9 further unit files without a database                              | 253    | 0      | 0       |
| Faulty variants of the gate and the source that the tests must catch | 8 of 8 |        |         |

- **The two scenarios of Stage B,** repeated on PostgreSQL with a real catalog repeat, confirmation 7 ms and 39 ms after the withdrawal, the repeat pending or already passed: all 4 refused, never shown.
- **Real processes:** 12 openings whose evidence was gone, as far as the Authority knew, before they were sent: 12 refused, 0 shown. In 6 of them the gate's own state was recorded and shows that the gate refused. In 4 crashes between storing and showing, recovery interrupted the round.
- **Not caused by this change:** case 12 of `concurrent-ddl.test.ts` failed twice and then passed. Its `VACUUM` waits to truncate `pg_shdepend` while the check under test holds a transaction open, and runs into its time limit. It happens only if that shared catalog has empty pages at its end (reproduced). Corrected since (§46.3).
- **Skipped:** 2 cases that change the whole cluster.
- **Evidence** (outside the repository): `p89-d6-gate`.

## 44. Property qualification: 100,000 operation sequences (2026-12-31)

**Status: PASSED. 100,000 of 100,000 sequences, 10,000,000 operations, 0 failures; no production defect found.** Committed locally as `d868d2f`; only `test/ledger/property.test.ts` and the documentation changed. **This is no PostgreSQL evidence:** the store is the in-memory oracle (§44.4). **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

### 44.1 What a sequence is

- **100 operations** by four players: two with AQC, two with test currencies whose amounts reach the representability bound.
- **Operations:** initial grants, replenishments, stakes, cash-outs, jackpots, losses, voids, balance reads, the clock (rarely backwards), and a new lease epoch.
- **The reference model** predicts every outcome on its own. The approved values are literals in the test: 1,000.00 AQC once, 500.00 AQC, below 10.00 AQC, 24 hours. No production rule or constant is imported.
- **After every operation:** balances, sequence numbers, transaction count, house, escrow and issuance equal the model's, and every currency sums to zero.
- **After every sequence:** the full reconciliation finds nothing, and the grants on record are read directly: at most one initial grant per player, exact amounts, 24 hours apart.
- **Faults** hit about 1 % of the operations: the store is unreachable, or a COMMIT gets no answer and was or was not applied. Most of these commands are sent again, some of them by the next lease holder.
- **A failure** reports seed, sequence and step, and is reduced to the few steps that still fail the same way.

### 44.2 Running it

```sh
# Routine: 1,000 sequences and the concurrent batches (part of npm test, a few seconds)
npx vitest run test/ledger/property.test.ts
# One range (first index : count); its record goes to an existing directory, never over an old one
LEDGER_PROPERTY_RANGE=0:5000 LEDGER_PROPERTY_OUT=<dir> npx vitest run test/ledger/property.test.ts
# All ranges done: each index of 0 to 99,999 exactly once, passed, coverage reached; prints the totals
LEDGER_PROPERTY_VERIFY=<dir> npx vitest run test/ledger/property.test.ts --reporter=verbose
# One sequence again
LEDGER_PROPERTY_SEED=0x89a5eed1 LEDGER_PROPERTY_SEQUENCE=<index> npx vitest run test/ledger/property.test.ts
```

- **Seeds:** the first 16 bytes of the SHA-256 of `aquadive.ledger-property.v2|89a5eed1|serial|<index>`. The master seed is `0x89a5eed1`.
- **Record of a range:** `.seq` has one line per sequence (index, seed, operations, SHA-256 of its transcript); `.json` has the counts, the hash of the `.seq` file, and a hash of the test, the oracle, the wallet and `src/ledger/`. The check refuses records of other code.
- **Another machine** must give the same `.seq` files. Times and process numbers are only in the `.json` files.

### 44.3 Results (Windows laptop, Node 24.21.0)

| Run                                          | Sequences | Operations | Failed | Duration                    |
| -------------------------------------------- | --------- | ---------- | ------ | --------------------------- |
| Pilot, indices 100,000 to 101,999            | 2,000     | 200,000    | 0      | 5 s, 4 processes            |
| **Primary, indices 0 to 99,999** (20 ranges) | 100,000   | 10,000,000 | 0      | 163 s, up to 4 processes    |
| Repeat of 35,000 to 39,999 in a new process  | 5,000     | 500,000    | 0      | 22 s; record byte-identical |

The pilot and the repeat do not count towards the 100,000. All 100,000 seeds and transcripts differ. SHA-256 over the primary `.seq` files in index order: `2f2a339136bcb38f9cd54f2415553fd2dc2a8fe6ec705740d8882f27c072653d`. A process used at most 131 MiB, and at least 1.2 GiB of memory stayed free.

**Operations by outcome, primary run** ("other": malformed or not representable; "no answer": an injected fault):

| Operation     | Total     | Applied   | Replayed | Conflict | Already settled | Unknown bet | Refused by a rule | Stale epoch | Other   | No answer |
| ------------- | --------- | --------- | -------- | -------- | --------------- | ----------- | ----------------- | ----------- | ------- | --------- |
| Initial grant | 419,930   | 185,061   | 127,820  | 86,108   |                 |             |                   | 310         | 16,671  | 3,960     |
| Generic grant | 621,748   | 205,931   | 65,414   | 264,578  |                 |             | 12,875            | 1,058       | 66,468  | 5,424     |
| Replenishment | 1,499,622 | 424,939   | 56,178   |          |                 |             | 952,264           | 1,545       | 50,164  | 14,532    |
| Stake         | 3,255,184 | 1,986,641 | 391,372  | 173,075  |                 |             | 560,351           | 45,100      | 66,494  | 32,151    |
| Cash-out      | 812,410   | 322,372   | 80,969   | 94,989   | 135,913         | 56,471      |                   | 8,926       | 105,516 | 7,254     |
| Jackpot       | 413,195   | 106,985   | 26,953   | 37,924   | 147,931         | 57,039      |                   | 2,977       | 29,500  | 3,886     |
| Loss          | 1,612,926 | 1,150,279 | 265,879  | 30,312   | 36,061          | 67,948      |                   | 13,599      | 33,139  | 15,709    |
| Void          | 391,308   | 108,003   | 26,901   | 17,298   | 142,228         | 56,556      |                   | 3,000       | 33,808  | 3,514     |

The rest: 340,434 balance reads, 505,488 clock steps, 127,755 epoch changes. "Refused by a rule" is, for a stake, too little balance; for a generic grant, a wrong initial AQC amount.

| Required situation                                 | Count            |
| -------------------------------------------------- | ---------------- |
| Replenishment 1 ms before the 24 hours: refused    | 50,249           |
| Exactly at 24 hours: credited                      | 117,514          |
| 1 ms after: credited; later: credited              | 38,038; 95,557   |
| First replenishment, no wait                       | 173,830          |
| Balance 9.99: credited; balance 10.00: refused     | 123,911; 197,971 |
| Refused: balance not low; 24 hours not over        | 435,436; 113,623 |
| Refused: open bet; no initial grant                | 86,648; 316,557  |
| A committed command sent again: always replayed    | 442,078          |
| COMMIT applied, no answer, sent again: replayed    | 11,533           |
| COMMIT not applied, no answer, sent again: applied | 9,516            |
| Settlement that names another account: refused     | 87,362           |

The test demands a minimum for 82 outcomes and situations, per 1,000 sequences and set before the pilot. Each was reached at least 2.2 times over.

**Does it find errors?** In a copy outside the repository, 12 rules of the economy and the wallet were broken one at a time, for example the threshold, the 24 hours by 1 ms, an amount, or the replay. All 12 were found, within the first 5 sequences.

**Two errors in the test itself** were found and corrected before the pilot, so no result had to be discarded: in the concurrent part the model named the sequence number of a balance too early, and balance reads were sent again as if they were commits.

**Evidence** (outside the repository): `p89-property-100k`.

### 44.4 Limits

- **In memory only.** The oracle runs one unit at a time. Constraints, triggers, row locks, isolation, the lease and the round rules of 0014 are tested only by the PostgreSQL files, with far fewer operations.
- **Sequences are serial.** Concurrent batches are in the routine test only (40 sequences, about 10,000 operations).
- **A replenishment cannot conflict:** its key and the fixed amount are its whole content.
- **Not covered:** payout calculation (P8-10), more than four players in one ledger, long histories, several units of one player at the database at once.
- **Noticed while reading, not changed:** `reconcile()` accepts a replenishment if the player has an initial grant in any currency; the wallet requires one in AQC. The wallet is the stricter of the two, and AQC is the only permanent currency. _(2026-12-31, tested on PostgreSQL: only the incremental check misses it, and only if the other grant lies before the part it examines. The database (`AQ043`), the wallet, the full check and the reconciler all refuse or find it. Corrected since, §46.1. This section's 100,000 sequences ran on the code before that correction.)_

## 45. Backup, restore and older builds (2026-12-31)

**Status: PASSED on Windows, PostgreSQL 16.16 (focused; 18 tests, 0 failed, 0 skipped in the final runs).** Committed locally as `04726aa`; not pushed. Only tests and documentation were added: no production source, migration, privilege or dependency changed. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

**In short:** a dump restored into a new, prepared database is the same database, and it opens no round before a new verification. Two limits need care: what is missing from an old backup is not noticed (B-2), and a copy must not be used before the lease inside it has expired (§45.4).

### 45.1 How to restore

**Every step is required.** The tests follow this procedure. There is no operational backup tool.

1. **Dump** with `pg_dump --format=custom`, the same major version as the server. It may run while the Authority works. If there is a choice, end the Authority with a planned drain first: the lease in the dump is then released, and step 5 is met at once.
2. **Stop** every Authority, verifier and identity runtime that could reach the restored database.
3. **Create a new, prepared, empty database** (`dev/pg-roles-dev.cjs --database <name> --create 1`). Never restore over an existing one, and never into one made with a plain `CREATE DATABASE` (§45.3).
4. **Restore** as the superuser with `pg_restore --single-transaction --exit-on-error`: everything or nothing.
5. **Show that the lease in the copy has expired,** as the superuser, before any runtime is given the copy's address: `SELECT holder, epoch, expires_at <= clock_timestamp() AS expired FROM authority_lease`. Go on only if `expired` is true. It takes 5 s by default, at most 60 s, counted from the dump, but the clock of the **restoring** server decides: if that clock is behind, it takes that much longer.
6. **Compare the date of the backup** with what is known outside the database: findings and transactions recorded after it are missing (§45.4).
7. **Start the independent verifier, then the Authority.** It gets a new epoch and waits for a full and an incremental check.

The dump holds no roles and no passwords. On another cluster the eight logins must be created first; this was not tested.

### 45.2 What was shown

| Question                            | Result                                                                                                                                                                                                                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is the copy the same?               | Yes, for two dumps (115 and 131 rows): all 16 tables row by row, 7 sequences, the versions and checksums of the 14 migrations, and 893 catalog entries (constraints, indexes, columns, functions, triggers, persistence, all privileges). `pg_dump`'s own definitions are identical too |
| Would a difference be noticed?      | Yes: 12 kinds of single changes were each seen. What O-6 does not judge, such as a function's planner cost, only the second comparison sees                                                                                                                                             |
| Do the runtime logins accept it?    | All five (both Authority slots, identity, verifier, recovery) pass their start checks with O-6 and A10. A disabled trigger in the copy is found by all five                                                                                                                             |
| New rounds and stakes               | Refused in the new epoch until a new full and incremental check has passed (`AQ070`, `AQ071`). The old epoch is refused (`AQ001`); its evidence, which came with the dump, opens nothing                                                                                                |
| Stakes that were open in the backup | A void and a loss were settled at once, before any verification, each exactly once                                                                                                                                                                                                      |
| Open findings                       | Stay open and block, also after a clean new verification. Evidence from before the restore clears nothing. A permanent finding cannot be cleared, and records cannot be changed or deleted                                                                                              |
| A dump during writes                | One consistent moment: 5 grants before it, 37 in it, 78 when it ended; reconciliation clean                                                                                                                                                                                             |
| Damaged dump, or a target in use    | Refused; the target stays empty, or unchanged. No password in any message                                                                                                                                                                                                               |
| The original database               | Unchanged throughout                                                                                                                                                                                                                                                                    |

The database held every kind of transaction, both forms of grant, grants from before 0011, an imported and cleared finding, played and open rounds, reveals, sessions and tickets.

### 45.3 A database that was not prepared

- The dump brings the owners and privileges of the schema, tables, sequences and functions, the hardened advisory-lock functions included. **It does not bring those of the database itself:** it belongs to the administrator and is open to PUBLIC.
- All five logins refuse it (`designated-database`; O-6: ownership and privileges).
- **While it exists, they refuse every other database of the cluster as well** (`foreign-database`), and a running O-6 check reports `isolation`. A careless restore can therefore stop a healthy service.
- Preparing it afterwards made it equal to the original, and all five logins passed.

### 45.4 Limits

- **B-2, a rollback is not noticed.** A backup from before a finding does not contain it. After a new clean verification rounds open, and nothing in the database says that a finding or later transactions ever existed. Shown by a test. Only evidence outside the database can close this (B-2, required before any deployment beyond isolated local development).
- **An unexpired lease comes along.** The copy cannot know that it is a copy. Until the lease in it expires, a process with the holder's login and epoch passes the rules for stakes there, on the old evidence. Shown by a test; openings follow the same rule. In operation this needs a dump and a restore within the lease's 5 s (at most 60 s) and an Authority that is pointed at the copy: steps 2 and 5 of §45.1 exclude it. Step 2 is what counts: a process that still holds that lease could also renew it in the copy, and it would then not expire (from reading the code, not run). Any new Authority ends it at once.
- **Small databases, one cluster, one PostgreSQL version.** Not tested: another cluster or major version, large dumps, duration, encryption or storage of backups, point-in-time recovery, Linux.

### 45.5 Older builds against a database of 0014

Two builds were made from their commits, with their own build steps, in temporary directories: `3ebb257` (migrations to 0013) and `b26ebfe` (to 0010).

| Program                      | `3ebb257`                            | `b26ebfe`                            |
| ---------------------------- | ------------------------------------ | ------------------------------------ |
| Authority (each slot it has) | refused, `migrations: ahead`, exit 2 | refused, `migrations: ahead`, exit 2 |
| Authority with `--migrate 1` | refused, `migration-missing`, exit 1 | refused, `migration-missing`, exit 1 |
| Verifier, recovery tool      | refused, `migrations: ahead`, exit 2 | do not exist yet                     |
| Identity runtime             | refused, `migrations: ahead`, exit 1 | refused, `migrations: ahead`, exit 1 |

None of them changed anything. Today's programs refuse a database of 0013 in the same way (`behind`).

### 45.6 The way back from 0014

**There are no down-migrations. The way back is the backup from before the upgrade, restored into another database, with the older build.** Tested with real processes:

1. A 0013 database on which `3ebb257` had played a round was dumped.
2. An upgrade that failed (`AQ011`) left it exactly as it was.
3. The upgrade to 0014 then succeeded, and one more grant was written.
4. The backup was restored into another database: identical to the state before the upgrade. There `3ebb257` started its identity runtime, recovery tool, verifier and Authority, played a round in a new epoch and ended with exit 0.
5. The upgraded original was untouched, and the copy could be upgraded again.

**The loss:** every transaction after the backup is missing from the copy. The grant of step 3 existed only in the original. So stop all runtimes before the dump, upgrade at once, and decide about a way back before new transactions are accepted. Keep the upgraded database: it is the only record of what came later.

### 45.7 Running the tests

```sh
# Besides AQUADIVE_PG_TEST_URL (a private, isolated cluster on 127.0.0.1); without all three they are skipped
AQUADIVE_PG_BIN_DIR=<absolute path of pg_dump and pg_restore> AQUADIVE_PG_EXPECT_SYSTEM_ID=<cluster> \
  npx vitest run test/persistence/backup-restore.test.ts       # ALONE: one test opens a database to PUBLIC
  npx vitest run test/persistence/build-compatibility.test.ts  # needs git and its history
```

- Only databases named `aqd_t_<12 hex>` on the expected cluster are dumped or restored into, and only an empty one is a target.
- **Failed first, through the tests alone:** wrongly expected names of findings, an incomplete layout of today's build, and four unsuitable changes in the comparison test (one that O-6 does not judge, one without effect, one of a table that does not exist, one that the schema refuses). No production defect was found.
- **Evidence** (outside the repository): `p89-backup-restore`.

## 46. Three focused corrections (2027-01-01)

**Status: IMPLEMENTED; focused Windows runs on PostgreSQL 16.16 PASSED.** Uncommitted, on top of `04726aa`. Production source changed in two files only, for §46.1; §46.2 and §46.3 are tests. No migration, privilege, setting or dependency changed. **O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.**

### 46.1 An initial grant counts only in its own currency

- **The defect (production).** A replenishment needs an earlier initial grant in AQC. `reconcile()` looked only for the key `grant:{player}:initial`, which names the player but not the currency. In an incremental check, an initial grant in another currency that lay before the examined part was therefore enough, and an unfounded credit of 500.00 AQC passed.
- **Who was affected.** Only the incremental check. The wallet and the database (`AQ043`) refuse such a replenishment, and the full check and the reconciler found it. It takes damage below the database's rules, and only test currencies besides AQC exist.
- **The correction.** `reconcile()` keeps the accounts (player **and** currency) that have an initial grant. `LedgerVerifier` reads player and currency together with the earlier keys, in the same query.
- **Unchanged:** one key is used once across all currencies (`duplicate-key`), and a historical initial AQC grant counts whatever its amount and without an epoch.

| Layer, for an AQC replenishment after an XTS grant only                     | Before        | Now     |
| --------------------------------------------------------------------------- | ------------- | ------- |
| Wallet; database                                                            | refused       | refused |
| Reconciler; full check, in parts of any size                                | found         | found   |
| `reconcile()` by itself, over several currencies                            | **not found** | found   |
| Incremental check, grant before the part, from every position of the ledger | **not found** | found   |
| A new verifier that continues from a verified position                      | **not found** | found   |

- **The tests detect the old fault.** With the old source, two of the new cases of `reconcile.test.ts`, the new one of `verification.test.ts`, the one on PostgreSQL and the comparison of 400 random ledgers fail. That comparison had given the verifier AQC keys only, which hid the fault; it now gives it what the database does.
- **The 100,000 sequences of §44 ran on the code before this correction.** The routine 1,000 passed on the new code. **The full property qualification is to be repeated on the final code, in the consolidated qualification.**

### 46.2 J-4: a role stops every runtime by itself

Both cases that §37.4 had only expected are confirmed, with the real logins. Nothing in the policy was changed.

| A role, on its own login                               | Works for                                  | Found by all five runtime logins as                             |
| ------------------------------------------------------ | ------------------------------------------ | --------------------------------------------------------------- |
| `ALTER ROLE CURRENT_USER SET synchronous_commit = off` | All eight                                  | `unsafe-setting` and the role: STOP, final at the first finding |
| Creates a large object, **also in another database**   | All eight; the migrator's is not a finding | `ownership` and the role: STOP, final at the first finding      |

- **Read-only does not prevent it.** The reader and the auditor begin read-only and are refused at first (`25006`). That is a default of the session, which the role can lift itself.
- **The setting is a real loss,** not only a deviation: new sessions of that login no longer commit durably.
- **Real programs, with the reader's login alone:** both Authority slots, the identity runtime and the verifier ended with exit 8, about 1 to 10 s after the change (the check runs every 10 s). The lease was not released but left to expire. Every restart was refused, the recovery tool's too, and wrote nothing to the audit log. After the administrator's correction the four programs started again.
- **Availability:** each of the eight credentials can stop the whole service, as often as it likes, until it is replaced. Integrity is not affected. A large object stops the runtimes of every database in the cluster.
- **To lock out the login, do not use `NOLOGIN`:** that is itself a finding (`role-attributes`) and keeps the runtimes down. `CONNECTION LIMIT 0` is not a finding. So: limit to 0, end the role's sessions, undo its change (`ALTER ROLE … RESET …`, `lo_unlink`), replace the password, restore the limit. Only the two findings were tested, not this whole sequence.
- **Cannot be prevented completely:** PostgreSQL has no privilege that keeps a role from storing its own settings. Creating large objects could be revoked from `PUBLIC`, which alone would not help.
- **Recommended decision:** keep the STOP, for local development and as the default for a network. Before network activation require the safeguards of §37.5 (separate secrets, `pg_hba.conf`, an alert on exit 8) and a rehearsed recovery. **The decision is the owner's and is open.**

### 46.3 Concurrent schema changes, case 12

- **A defect of the test, not of production.** Its plain `VACUUM` also tries to cut empty pages off the end of a table. For `pg_shdepend`, which the check under test has read in its open transaction, it waits for that transaction, which waits for the test: until the limit of 5 s.
- **The correction** is `VACUUM (TRUNCATE false)`. Only the cutting is left out. Every assertion and every time limit is unchanged: the ledger units succeed, the check passes, and it is not repeated.

| With empty pages at the end of `pg_shdepend`                      | Result                                 |
| ----------------------------------------------------------------- | -------------------------------------- |
| The plain `VACUUM` beside a transaction that has read it, 5 times | 5 times the time limit                 |
| `VACUUM (TRUNCATE false)` in the same state, 5 times              | 5 times done, in about 10 ms           |
| Case 12 as it was                                                 | 3 of 6 runs failed                     |
| Case 12 corrected                                                 | **15 of 15 passed**, each in about 4 s |
| Case 12 corrected, with one real catalog change added (must fail) | Failed: the check was repeated         |

Without that state, 5 of 5 passed, and so did the whole file.

### 46.4 Runs

| Run (Windows, final code)                                                                                                                                          | Passed | Failed | Skipped |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ | ------ | ------- |
| 9 files in the PostgreSQL environment: verifier, reconciler (2), verification records, economy, store, round admission, privilege drift, concurrent schema changes | 407    | 0      | 2       |
| 14 files without a database, among them the 1,000 property sequences and the 400 random ledgers                                                                    | 515    | 0      | 2       |

- **Skipped:** two memory measurements and the two entry points of the large property run, all opt-in.
- **Run alone:** privilege drift, with the five cases of O6-7 that change the cluster's roles (§36.8): fresh evidence for them, and for all eight roles.
- **Failed on the way, through the tests alone:** a wrongly expected status of the wallet; the read-only default of two logins, not considered at first; and a test build without its migrations directory.
- **Afterwards** the cluster's roles, connection limits, memberships and settings were as before, no test database was left, and the cluster was stopped.
- **Not run:** the full regression, the 100,000 sequences, Linux, performance.
- **Evidence** (outside the repository): `p89-final-corrections`.

## 47. Settlement bursts, full rounds and the Linux harness (2027-01-01)

**Status: test tooling only, uncommitted, on top of `c0591c7`.** No production source, migration, privilege, setting or dependency changed. **The performance qualification stays OPEN:** nothing was measured, neither on Windows nor on Linux. O-9 stays OPEN, P8-9 stays IN PROGRESS, P8-10 is NOT AUTHORIZED.

### 47.1 Workloads

`pg-performance.test.ts` runs one workload at a time, chosen by `AQUADIVE_PERF_WORKLOAD`. Settings, profiles and method are those of §40.3.

| Workload              | Load (`development` and `linux`)                                                                                                                         | Criterion (owner, 2027-01-01), enforced by `linux`                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `sustained` (default) | 500/s, unchanged                                                                                                                                         | p99 ≤ 20 ms, at least 99 % of the rate, nothing failed or not issued, consistent ledger                                                         |
| `burst`               | 500, 1,250 and 4,096 settlements due at one moment, all losses or the mix of §40.3, 5 times each. From 2.4 s on, for 5 s, 250 stakes/s in the next round | Nothing failed or not issued; the burst done within 7.4 s; p99 of the stakes ≤ 20 ms; every bet settled once, balances exact, consistent ledger |
| `capacity`            | 4,096 stakes in one round, evenly over 5 s (819.2/s), 5 times                                                                                            | **None approved.** It reports whether the round kept up and never fails for it. Only an inconsistent ledger fails                               |

- **Nothing is held back:** the whole burst is issued at once, without a limit in flight. Latency counts from the moment it was due.
- **Players:** 2,048 with two bets each, the two slots of the game.
- **The stakes are judged twice:** over their whole window, and over the part that overlapped the burst if that has at least 100 stakes. A quiet rest cannot hide a slow part.
- **Recorded in addition:** the distribution of the settlements, the queue every 200 ms, the time of the last settlement, WAL write and flush time, and the start and end of each run.
- **New for every workload:** each bet has one stake and at most one settlement, and each player's balance is the sum of what the wallet answered, kept separately from the ledger.
- **Limits:** the bets of a burst are placed before it, unmeasured. The rounds are fixtures without a dive, and no game decides the results. The stakes of a full round are evenly spaced; real players bunch.

### 47.2 What the burst criteria imply

Derived from the code and the schedule, not measured.

- **About 5 s, not 7.4 s.** The pool gives up after 5 s without a connection (`connectionTimeoutMillis`), and that is a failed settlement. So the last of 4,096 needs its connection by then: some 820/s.
- **About 2.5 s, for the stakes.** They begin at 2.4 s and wait in the same queue as the rest of the burst. For a p99 of 20 ms the burst must be over by about 2.47 s: some 1,660/s.

### 47.3 The Linux harness

Outside the repository, `%LOCALAPPDATA%\AQUADIVE-PGQ\harness-linux`: host check, private cluster, runner, sampler (waits every 100 ms, host every second), totals, manifests, cleanup. Its runbook and the host requirements are in the evidence folder `p89-linux-tooling`.

- **A new cluster must be isolated first.** Every runtime refuses a cluster that is open to PUBLIC. `security-roles.test.ts`, run exclusively, leaves it isolated, so it comes before every other PostgreSQL suite.
- **Lock waits are estimates from samples.** PostgreSQL 16 does not add up lock wait time itself.

### 47.4 Local checks (Windows)

- Without a database: 12 of 12 cases of the file, among them bursts and rounds on a virtual clock.
- On the private PostgreSQL 16.16 cluster, profile `smoke` only: each workload passed, with a consistent ledger and equal balances. **Smoke runs are not measurements.**
- The harness has never run on Linux.

## 48. Protocol v1 public round stream (P8-5, 2027-01-02)

**Status: IMPLEMENTED LOCALLY, uncommitted.** Play money only, loopback development only. **P8-5 is not complete** (§48.5). OD-5, Stage 2 and SD-9 stay open. The Linux qualification covers `0f63d69` and says nothing about this code.

`/ws` can deliver the live round in protocol v1. The v0 channel (`/dev/spectate`) is unchanged.

### 48.1 Path

Authority relay → `SpectateBroadcaster` → `PublicationGate` → `PublicRoundStream` → every open connection. The new part starts behind the gate, as one of its listeners. Gate, broadcaster, Authority and scheduler are unchanged.

| File in `src/gateway/` | Does                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `broadcast.ts`         | Checks an approved frame again, turns its events into v1 messages, keeps the live round |
| `snapshot-builder.ts`  | Builds the public snapshot from the live round                                          |
| `sync.ts`              | Snapshot and completed rounds in `welcome`; answer to `sync.request`                    |

### 48.2 Rules

- **One frame, one turn.** A frame is checked completely, then applied, then sent. A snapshot is exactly the state after the messages its connection already has, so nothing is lost or repeated around a phase change.
- **Join, reconnect, resync** are the same: a full snapshot, then the stream. `lastSeq` and `roundId` of a request are ignored. Without a live round the answer is `server-busy`.
- **Completed rounds (P8-6 FIX1).** The stream keeps the last 12 rounds whose `round.ended` it published, with the exact values of that message, and sends them as `recentResults` in `welcome` (also without a live round) and `sync.snapshot`. Live, withdrawn and interrupted rounds never enter. In memory only: a restart begins with an empty list.
- **`round.sync`** is sent once per frame while diving, at the broadcaster's 10 Hz, whatever the round will do.
- **Older frames** change nothing. A gap, a contradiction or an unreadable frame ends the stream for good; its connections are closed with 1011. A revoked gate does the same.
- **Early facts stay inside:** `round.admitted` precedes its opening and is not sent, so a withdrawn opening leaves no trace in v1.
- **Slow readers** are closed with 1013 above 1 MiB unsent.
- **Commands** are refused as before. `feed` says 0 players because no bet can be placed here.
- **Server times** are derived from ticks and the local clock. They are for display, late by the delivery delay. Ticks are exact.

### 48.3 Switching it on

There is no configuration variable, and `main.ts` never does it. Only the harness can:

```
node dev/spectate-dev.cjs --protocol-v1 1 --allow-origin http://127.0.0.1:5173
```

- Refused: any other value, no `--allow-origin`, `NODE_ENV=production`, a bind address that is not loopback (even with `AQUADIVE_SERVER_ALLOW_NON_LOOPBACK`). Upgrades from another machine get 403.
- It needs no PostgreSQL. **The harness therefore gives the gate a stand-in lease and stand-in evidence that always agree.** This shows the path, not the gate's guarantees; those rest on §43.11.

### 48.4 Tests

`test/gateway/public-stream.test.ts`, 31 cases: 1,000 scripted rounds through the real broadcaster, gate and connections, with random joins and resyncs; secrecy and rhythm; withdrawn openings; faults; the restrictions; a real loopback socket; and the harness with the real Authority on vector chain A.

### 48.5 Still missing in P8-5

- Creatures and the world stream (OD-5), delivery of the seed, boost and depth.
- 5,000 connections within one tick (p99). Each connection validates and encodes its own frames today.
- A message for an interrupted round: clients only notice that `round.sync` stops (OD-11).
- `authority-pg-dev.cjs` does not serve v1, so the stream has not run behind a gate with a real lease.
- SD-9 and Stage 2, before any network.
