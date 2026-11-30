// Explicit Vite configuration for the TanStack Start app (L-1).
//
// Replaces the @lovable.dev/vite-tanstack-config 2.7.1 wrapper with the same
// upstream plugins, in the same order, configured directly:
//   tailwindcss → tsconfig paths → TanStack Start → nitro (build only) → React.
// Dropped from the wrapper: Lovable's component tagger, dev-server bridge, HMR
// gate, preview asset proxy, dev SSR / server-function error relays, build
// error diagnostics and the TanStack devtools source injection. None of them
// changes the production build; all were Lovable editor/sandbox tooling.
import { fileURLToPath, URL } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";
import tsConfigPaths from "vite-tsconfig-paths";

export default defineConfig(({ command, mode }) => {
  const isDevBuild = command === "build" && mode === "development";

  return {
    plugins: [
      tailwindcss(),
      tsConfigPaths({ projects: ["./tsconfig.json"] }),
      tanstackStart({
        server: { entry: "server" },
        // Security boundary: client bundles must never import the backend
        // package (server/**) or any `*.server.*` module. A user-supplied
        // `client.files` list REPLACES TanStack's default file rule, so its
        // default `**/*.server.*` pattern is restated here; specifiers are
        // added to TanStack's defaults (`@tanstack/*-start/server`).
        importProtection: {
          behavior: "error",
          client: {
            files: ["**/server/**", "**/*.server.*"],
            specifiers: ["server-only"],
          },
        },
      }),
      // Deployment adapter. Build only, as before; the target stays the
      // Cloudflare Worker module until a hosting decision changes it.
      ...(command === "build" ? [nitro({ defaultPreset: "cloudflare-module" })] : []),
      viteReact(),
    ],
    // Lightning CSS in dev as well as build, so dev matches the built CSS.
    css: { transformer: "lightningcss" },
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
      },
      dedupe: [
        "react",
        "react-dom",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "@tanstack/react-query",
        "@tanstack/query-core",
      ],
    },
    optimizeDeps: {
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
      ],
      ignoreOutdatedRequests: true,
    },
    server: {
      host: "::",
      port: 8080,
      watch: {
        awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 },
      },
    },
    preview: {
      allowedHosts: true,
      port: process.env.PORT ? parseInt(process.env.PORT) : 4173,
      host: true,
    },
    // `vite build --mode development` (npm run build:dev): development React
    // on the client only. (The wrapper also set `esbuild.keepNames`; Vite 8
    // drops that option when converting esbuild options to Oxc, so it had no
    // effect and is not carried over.)
    ...(isDevBuild
      ? {
          environments: {
            client: { define: { "process.env.NODE_ENV": JSON.stringify("development") } },
          },
        }
      : {}),
  };
});
