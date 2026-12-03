// E0 Classic preservation baseline: the Classic engine bundle and the trusted integrity manifest
// (TEST ONLY). PLAY MONEY ONLY; nothing here is connected.
//
// Pins the Classic V1 engine as built at HEAD 5c972d4 and approved in P8-4a-1 / Stage 1:
//   bundle  engine/engine.cjs  sha256 2d1e5bf8…741d, 38,938 bytes, 21 modules
//   trusted server/integrity/engine-manifest.json  sha256 1380a2b0…3d02 (46 protected files;
//           P8-7 OD-18.10 IPC v4 drain, INSTALLED by OD-18.11 Stage B; before: 7dca2e58…ba5a,
//           P8-4 PERF closure; the bundle above unchanged)
// Builds run ONLY in a fresh temporary directory (test/helpers/engine-build.ts: `tsc -p
// tsconfig.build.json --outDir <tmp>/dist`, then `scripts/build-engine.mjs <tmp>/dist`). The
// checks are read-only: the trusted manifest and the repository's own server/dist are never
// written, regenerated or replaced, and both are hashed before and after to prove it.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENGINE_BUNDLE, buildEngineBundle } from "../../scripts/build-engine.mjs";
import {
  TRUSTED_MANIFEST,
  candidateManifestText,
  verifyAgainstTrusted,
} from "../../scripts/engine-integrity.mjs";
import { SERVER, buildServer } from "../helpers/engine-build";

const BUNDLE_SHA256 = "2d1e5bf8bc808ac10743feb8ad9b5ed438ee71da18f257bb29b7409a62f5741d";
const BUNDLE_BYTES = 38_938;
const MANIFEST_SHA256 = "1380a2b0107188cb9323e109f2d9b28294b131d494e401fde38a77b97c653d02";
const MANIFEST_FILES = 46;

/** The Classic bundle's 21 modules (repository-relative), as approved since P8-4a. */
const CLASSIC_MODULES = [
  "server/engine/entry.ts",
  "server/engine/round-runner.ts",
  "src/engine/clock.ts",
  "src/engine/domain/creatures.ts",
  "src/engine/domain/descent.ts",
  "src/engine/domain/multiplier.ts",
  "src/engine/domain/outcomes.ts",
  "src/engine/domain/tuning.ts",
  "src/engine/events.ts",
  "src/engine/game-engine.ts",
  "src/engine/round-authority.ts",
  "src/engine/simulation.ts",
  "src/engine/state-machine.ts",
  "src/seeded-round/authority.ts",
  "src/seeded-round/errors.ts",
  "src/seeded-round/lifecycle.ts",
  "src/seeded-round/purpose-rng.ts",
  "src/seeded-round/secrecy.ts",
  "src/seeded-round/seeded-round.ts",
  "src/shared/stake.ts",
  "src/shared/world.ts",
];

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const REPO_BUNDLE = join(SERVER, "dist", "engine", "engine.cjs");
const fingerprint = (path: string) => (existsSync(path) ? sha256(readFileSync(path)) : null);

let tmp: string;
let dist: string;
const before = { manifest: "", repoBundle: null as string | null };

beforeAll(() => {
  before.manifest = sha256(readFileSync(TRUSTED_MANIFEST));
  before.repoBundle = fingerprint(REPO_BUNDLE);
  tmp = mkdtempSync(join(tmpdir(), "aquadive-e0-classic-"));
  dist = buildServer(tmp);
}, 240_000);

afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe("E0 Classic bundle baseline", () => {
  it("the trusted manifest is the approved one and pins the Classic bundle", () => {
    const text = readFileSync(TRUSTED_MANIFEST, "utf8");
    expect(sha256(readFileSync(TRUSTED_MANIFEST))).toBe(MANIFEST_SHA256);
    const manifest = JSON.parse(text) as {
      schema: string;
      algorithm: string;
      files: { path: string; bytes: number; sha256: string }[];
    };
    expect(manifest.schema).toBe("aquadive.engine-integrity");
    expect(manifest.algorithm).toBe("sha256");
    expect(manifest.files).toHaveLength(MANIFEST_FILES);
    expect(manifest.files.find((f) => f.path === "engine/engine.cjs")).toEqual({
      path: "engine/engine.cjs",
      bytes: BUNDLE_BYTES,
      sha256: BUNDLE_SHA256,
    });
  });

  it("a clean build of this tree reproduces the Classic bundle byte for byte", () => {
    const bytes = readFileSync(join(dist, ENGINE_BUNDLE));
    expect(bytes.length).toBe(BUNDLE_BYTES);
    expect(sha256(bytes)).toBe(BUNDLE_SHA256);
  });

  it("the whole protected build matches the trusted manifest exactly", () => {
    expect(verifyAgainstTrusted(dist, TRUSTED_MANIFEST)).toEqual([]);
    expect(candidateManifestText(dist)).toBe(readFileSync(TRUSTED_MANIFEST, "utf8"));
  });

  it("the bundle holds exactly the 21 Classic modules, and a rebuild elsewhere is identical", async () => {
    const [chunk] = await buildEngineBundle({ dist: join(tmp, "again"), file: ENGINE_BUNDLE });
    expect(chunk!.modules).toEqual(CLASSIC_MODULES);
    expect(chunk!.modules).toHaveLength(21);
    expect(sha256(readFileSync(chunk!.path))).toBe(BUNDLE_SHA256);
    expect(Buffer.byteLength(chunk!.code, "utf8")).toBe(BUNDLE_BYTES);
    // No Endless module exists in, or is bundled into, the Classic engine (E0 reserves the roots).
    expect(chunk!.modules.filter((m) => /endless/i.test(m))).toEqual([]);
  });

  it("the checks wrote nothing: the trusted manifest and the repository's server/dist are unchanged", () => {
    expect(sha256(readFileSync(TRUSTED_MANIFEST))).toBe(before.manifest);
    expect(before.manifest).toBe(MANIFEST_SHA256);
    expect(fingerprint(REPO_BUNDLE)).toBe(before.repoBundle);
  });
});
