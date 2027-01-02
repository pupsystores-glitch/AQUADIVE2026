// OD-18.7 (development only): spectator-mode badge. Rendered only when the loopback spectator
// runtime exists (src/ui/network-instance.ts); otherwise it renders nothing. Shows the connection
// state, the server's round number, the Authority's full 64-hex round id, the rendered/server
// ticks and the replica checks, so two windows can be compared. Text only; nothing from the wire
// is ever rendered as HTML. With protocol v1 (P8-6) it also shows, apart from each other, what the
// server published and what is drawn from it.
//
// A malformed spectator URL (DEV only, src/ui/network-instance.ts) renders a full-page blocking
// configuration error instead; the local engine is not started (CanvasStage).

import { useEffect, useState, useSyncExternalStore } from "react";
import type { SpectatorStatus } from "@/network/spectator-runtime";
import { spectatorConfigError, spectatorRuntime } from "@/ui/network-instance";

const noopSubscribe = () => () => {};
const zero = () => 0;

export function DevNetworkBadge() {
  const runtime = spectatorRuntime;
  useSyncExternalStore(
    runtime ? (l) => runtime.subscribe(l) : noopSubscribe,
    runtime ? () => runtime.statusVersion : zero,
    zero,
  );
  // The server renders no badge (no runtime there): render only after hydration, never during it.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  if (import.meta.env.DEV && !runtime && spectatorConfigError) {
    return (
      <DevNetworkConfigError
        code={spectatorConfigError.code}
        message={spectatorConfigError.message}
      />
    );
  }
  if (!runtime) return null;
  const s = runtime.status();
  const r = s.replica;
  const live = s.connection === "live";
  return (
    <div
      data-testid="dev-network-badge"
      data-connection={s.connection}
      data-round={r.roundNumber ?? ""}
      data-round-id={r.roundId ?? ""}
      data-rendered-tick={r.renderedTick ?? ""}
      data-exact={String(r.exact)}
      data-divergences={r.divergences}
      data-protocol={s.protocol}
      className="pointer-events-none absolute bottom-2 left-2 z-30 max-w-[calc(100%-1rem)] rounded-md bg-black/60 px-2 py-1 font-mono text-[10px] leading-tight text-white"
    >
      <div>
        <span className={live ? "text-emerald-300" : "text-amber-300"}>
          ● SPECTATOR{s.server ? " v1 DRAFT" : ""} (loopback dev) · {s.connection}
        </span>{" "}
        · bets disabled
      </div>
      <div>
        round #{r.roundNumber ?? "–"} · tick {r.renderedTick ?? "–"}/{r.serverTick ?? "–"} ·{" "}
        {r.exact ? "exact" : "approx"} · div {r.divergences} · chk {r.samplesChecked}
      </div>
      <div className="break-all opacity-80">id {r.roundId ?? "–"}</div>
      {s.server && <V1Lines server={s.server} visual={s.visual} seaLife={r.seaLife} />}
      {s.counters.refused > 0 && (
        <div className="text-amber-300">
          refused {s.counters.refused} (last: {s.counters.lastRefusal}) · reconnects{" "}
          {Math.max(0, s.counters.connects - 1)}
        </div>
      )}
    </div>
  );
}

type Server = NonNullable<SpectatorStatus["server"]>;
type Result = NonNullable<Server["result"]>;

const resultText = (r: Result) =>
  r.outcome === "unknown"
    ? `#${r.roundNumber} ending not received`
    : `#${r.roundNumber} ${r.outcome} ${r.multiplier}× at tick ${r.tick}`;

/** Protocol v1: the published state and the drawn one, never mixed. */
function V1Lines({
  server,
  visual,
  seaLife,
}: {
  server: Server;
  visual: SpectatorStatus["visual"];
  seaLife: SpectatorStatus["replica"]["seaLife"];
}) {
  const { phase, sample, result, previous } = server;
  return (
    <>
      <div
        data-testid="dev-network-server"
        data-phase={phase}
        data-round={server.roundNumber ?? ""}
        data-round-id={server.roundId ?? ""}
        data-sample={sample ? `${sample.tick}:${sample.multiplier}` : ""}
        data-result={result ? resultText(result) : ""}
        data-previous={previous ? resultText(previous) : ""}
      >
        server: {phase === "none" ? "waiting for round" : `#${server.roundNumber} ${phase}`}
        {phase === "diving" && sample && ` · tick ${sample.tick} · ${sample.multiplier}×`}
        {result && ` · ${resultText(result)}`} · boost/depth {server.boost}
      </div>
      {previous && <div>previous: {resultText(previous)}</div>}
      <div data-testid="dev-network-visual">
        drawn ({visual.exact ? "exact" : "approx"}): {visual.phase} · {visual.multiplier.toFixed(4)}
        × · boost {visual.boost.toFixed(2)} · depth {Math.round(visual.depth)}
      </div>
      <div
        data-testid="dev-network-sea-life"
        data-decorative={seaLife?.decorative ?? ""}
        data-pickups={seaLife?.pickups ?? ""}
      >
        sea life: decorative, from the round id (not the server&apos;s creatures)
        {seaLife && ` · ${seaLife.decorative} · goldfish = boosts: ${seaLife.pickups}`}
      </div>
    </>
  );
}

function DevNetworkConfigError({ code, message }: { code: string; message: string }) {
  return (
    <div
      role="alert"
      data-testid="dev-network-config-error"
      data-code={code}
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 p-4 font-mono text-white"
    >
      <div className="max-w-xl rounded-md border border-red-400 bg-red-950/90 p-4 text-xs leading-relaxed">
        <div className="mb-2 text-sm font-bold text-red-300">
          SPECTATOR URL CONFIGURATION ERROR (dev only)
        </div>
        <div className="mb-2 break-words">{message}</div>
        <div className="opacity-80">
          code: {code} · the local engine was not started (no silent fallback). Fix the URL and
          reload.
        </div>
        <div className="mt-2 break-all opacity-60">page: {window.location.href}</div>
      </div>
    </div>
  );
}
