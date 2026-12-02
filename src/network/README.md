# src/network

Round service boundary (frontend side).

## Status — OD-18.7 development spectator (loopback only, off by default)

**PLAY MONEY ONLY. LOOPBACK DEVELOPMENT ONLY. Not protocol v1, not production.** The Classic
screen can be driven by the server's authoritative round instead of the local engine, in
spectator mode (no bets). Nothing here is reachable unless every gate in `net-flag.ts` holds: a
DEV build, `VITE_AQUADIVE_NET_DEV=1`, `?net=spectate` in the page URL, and a loopback page host.
The server address is fixed to `ws://127.0.0.1:<port>/dev/spectate/ws`.

| File                     | Responsibility                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `spectate-wire.ts`       | Strict decoder for the `spectate.update` v0 frame; 64-hex round id preserved; secret isolation; never throws |
| `spectate-connection.ts` | Receive-only WebSocket client: loopback URL guard, sequence/tick ordering, staleness, jittered backoff       |
| `spectate-replica.ts`    | Rebuilds the engine's projections and events per authoritative tick from public facts only                   |
| `spectator-runtime.ts`   | Connection + replica + rAF loop with the EngineDriver sink contract                                          |
| `net-flag.ts`            | The disabled-by-default feature flag                                                                         |
| `test/engine-rounds.ts`  | Test only: real-engine rounds and the frames the server would send for them                                  |

The session (`src/ui/session.ts`) drives the existing SceneRenderer, stores, audio host and FX
from the runtime exactly as it does from the local engine. The protected engine is unchanged and
not run in spectator mode; the replica reuses its pure curve and descent functions (read-only)
and a test requires identical multiplier, boost and depth to the real engine on every tick.

Open decisions this does not take: OD-5 (no creatures are drawn: no world stream is public),
protocol v1 round-id form (v1 `RoundIdSchema` is still a UUID), commitment display, reveal
display, bets (P8-10).

### Running it (two windows)

```sh
# server (from server/, after a build into <dist>):
node dev/spectate-dev.cjs --dist <dist> --chain vectors-A --allow-origin http://127.0.0.1:8095
# game page (from the repo root), loopback bind:
VITE_AQUADIVE_NET_DEV=1 node node_modules/vite/bin/vite.js dev --host 127.0.0.1 --port 8095 --strictPort
# open http://127.0.0.1:8095/?net=spectate in two browser windows
```

A URL that asks for spectator mode but does not resolve — e.g. `?net=spectate%26netport=8795`
(an encoded `%26` makes the whole tail the value of `net`), a bad `netport`, `netport` without
`net=spectate`, `VITE_AQUADIVE_NET_DEV` unset, or a non-loopback page host — no longer falls back
silently to the local engine. In DEV builds the page shows a blocking "spectator URL configuration
error" panel with a reason code (`diagnoseSpectatorConfig` in `net-flag.ts`), logs it to the
console, and never attaches the local engine. Validation is strict (owner directive 2026-12-03):
only lowercase `net` and `netport`, each at most once, separated by a literal `&`; misspelled or
differently-cased keys (`netPort`, `amp;netport`), duplicate keys (even with equal values), encoded
separators (`%26`, `%3D`, `%3F`, `%23`) and ports outside 1024–65535 are all configuration errors.
Unrelated parameters such as `audiodebug` are ignored and never block local Classic.

## Responsibility

Defines how the game receives authoritative round events and sends player
commands: the `RoundService` interface, a local offline implementation
(today's client-side rounds behind tomorrow's server API), and — in a later
phase — the WebSocket client that talks to the real backend.

## Boundaries

- Protocol-shaped events in, player commands out; no game logic.
- No React; consumers subscribe through the engine's event bus/stores.
- Server code never lives here — this is the client edge only.

## Planned contents (per the approved architecture blueprint)

`RoundService` interface and `LocalRoundService` (blueprint milestone M2);
`WsRoundService`, reconnect/resync, protocol validation (milestone M5).
