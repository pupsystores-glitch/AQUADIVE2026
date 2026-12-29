// Executable entrypoint (P8-2): read the environment, build the app, listen, handle signals.
//
// Invalid configuration ends the process with exit code 1 and one JSON line
// on stderr naming the offending variables (never their values). A credential of the ledger
// verifier or the recovery tool is one, however its name is spelled (P8-9 B-1). SIGINT and
// SIGTERM start a graceful shutdown (ops/shutdown.ts).
//
// P8-8 (development only): with AQUADIVE_IDENTITY_ENABLED=true the PostgreSQL-backed identity
// (identity-runtime.ts) is started before the app is built and handed to `buildApp`. If it cannot
// start, the process exits with 1 and one JSON line naming the failed stage, without listening.
// The app's onClose hook ends the identity pool. Without the switch the app is built exactly as
// before (`buildApp(config)`).
//
// P8-9 O-6: privilege drift confirmed while running starts the same graceful shutdown and ends the
// process with exit code 8. Do not restart it before the database is corrected: startup refuses too.

import { parseConfig, parseIdentityConfig } from "./config";
import {
  buildAppWithIdentity,
  IdentityStartupError,
  recordCredentials,
  startIdentityRuntime,
  type IdentityRuntime,
} from "./identity-runtime";
import { createShutdown } from "./ops/shutdown";
import { PRIVILEGE_DRIFT_EXIT_CODE } from "./persistence/privilege-monitor";

const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"] as const;

function writeFatal(msg: string, extra: Record<string, unknown> = {}): void {
  process.stderr.write(`${JSON.stringify({ level: "fatal", time: Date.now(), msg, ...extra })}\n`);
}

async function main(): Promise<void> {
  const parsed = parseConfig(process.env);
  if (!parsed.ok) {
    writeFatal("invalid configuration", { errors: parsed.errors });
    process.exitCode = 1;
    return;
  }
  const foreign = recordCredentials(process.env);
  if (foreign.length > 0) {
    writeFatal("invalid configuration", {
      errors: foreign.map((name) => `${name}: not a credential of this program`),
    });
    process.exitCode = 1;
    return;
  }
  const { config } = parsed;
  const identityConfig = parseIdentityConfig(process.env, config);
  if (!identityConfig.ok) {
    writeFatal("invalid configuration", { errors: identityConfig.errors });
    process.exitCode = 1;
    return;
  }

  let identity: IdentityRuntime | undefined;
  if (identityConfig.identity !== null) {
    try {
      identity = await startIdentityRuntime(identityConfig.identity);
    } catch (err) {
      const failure =
        err instanceof IdentityStartupError
          ? { stage: err.stage, detail: err.detail }
          : { error: err instanceof Error ? err.name : "unknown" };
      writeFatal("identity startup failed", failure);
      process.exitCode = 1;
      return;
    }
  }

  const { app, readiness } = await buildAppWithIdentity(config, identity);

  const shutdown = createShutdown({
    app,
    readiness,
    graceMs: config.shutdownGraceMs,
    log: app.log,
    exit: (code) => process.exit(code),
  });
  for (const signal of SHUTDOWN_SIGNALS) process.once(signal, () => void shutdown(signal));
  identity?.privileges?.subscribe((event) => {
    if (event.type === "drift") void shutdown("privilege-drift", PRIVILEGE_DRIFT_EXIT_CODE);
  });

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    app.log.fatal({ err }, "listen failed");
    process.exitCode = 1;
    await app.close();
  }
}

main().catch((err: unknown) => {
  writeFatal("startup failed", { error: err instanceof Error ? err.name : "unknown" });
  process.exitCode = 1;
});
