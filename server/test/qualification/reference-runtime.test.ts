// Reference-runtime qualification (OD-18.1, R1). PLAY MONEY ONLY; offline only. TEST ONLY.
//
// The P8-4 reference runtime is exactly Node.js 24.21.0 (OD-R-a). Node 24 takes Math.pow from the
// platform maths library and Node 22 does not, so the pinned known-answer vectors only reproduce on
// the reference runtime (Linux Node 22 fails kat-v1 A/145 and B/72; docs/09 §16.9, OD-18). This
// file is the qualification-specific enforcement (OD-R-c); no production code checks the version.
//
// - the pin is stated once and agrees everywhere: server/.node-version, package.json `engines`,
//   the lockfile's mirrored root entry, and `engine-strict` in server/.npmrc (OD-R-b);
// - this process runs the reference Node.js version;
// - on Linux the reference HOST also needs glibc 2.39 (the libm the Linux reference was measured
//   with). That is a qualification requirement of the reference host, NOT an application
//   requirement: nothing outside this file checks it, and other platforms are not judged here;
// - the known-answer runtime smoke: a fresh build (beforeAll, exactly as `npm run build`) loads
//   through the production loader in a fresh Node process. Built first, so the smoke always has a
//   compiled build to run against; a missing build fails, it is never skipped. Bounded in time.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SERVER, buildServer } from "../helpers/engine-build";

const REFERENCE_NODE = "24.21.0";
const REFERENCE_GLIBC = "2.39";

let tmp = "";
let dist = "";

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "aquadive-reference-runtime-"));
  dist = buildServer(tmp);
}, 300_000);

afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const read = (rel: string) => readFileSync(join(SERVER, rel), "utf8");

describe("reference runtime pin (OD-18.1)", () => {
  it("server/.node-version, engines, the lockfile root entry and engine-strict agree", () => {
    expect(read(".node-version")).toBe(`${REFERENCE_NODE}\n`);
    expect(JSON.parse(read("package.json")).engines).toEqual({ node: REFERENCE_NODE });
    expect(JSON.parse(read("package-lock.json")).packages[""].engines).toEqual({
      node: REFERENCE_NODE,
    });
    const npmrc = read(".npmrc")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("#") && !l.startsWith(";"));
    expect(npmrc).toContain("engine-strict=true");
  });

  it(`this process runs Node.js ${REFERENCE_NODE}`, () => {
    expect(
      process.versions.node,
      `OD-18.1: qualification needs Node.js ${REFERENCE_NODE} (the pinned known answers do not ` +
        `reproduce on other runtimes, see docs/09 §16.9)`,
    ).toBe(REFERENCE_NODE);
  });

  it.runIf(process.platform === "linux")(
    `Linux reference host: glibc ${REFERENCE_GLIBC} (host qualification, not an app requirement)`,
    () => {
      const header = (process.report.getReport() as { header: Record<string, unknown> }).header;
      expect(header.glibcVersionRuntime, "OD-18.1: Linux reference host glibc").toBe(
        REFERENCE_GLIBC,
      );
    },
  );
});

describe("known-answer runtime smoke on the compiled build (OD-18.1)", () => {
  it("a fresh process loads the engine runtime: integrity, surface and every known answer", () => {
    expect(existsSync(join(dist, "engine", "engine.cjs")), "compiled build missing").toBe(true);
    const smoke = [
      '"use strict";',
      "const path = require('node:path');",
      "const dist = path.resolve(process.argv[1]);",
      "const load = (rel) => require(path.join(dist, rel));",
      "const { createNodeFairnessCrypto } = load('server/src/fairness/crypto-node.js');",
      "const { loadEngineRuntime } = load('server/src/round/engine-runtime.js');",
      "let r;",
      "try { loadEngineRuntime(createNodeFairnessCrypto()); r = { ok: true }; }",
      "catch (e) { r = { ok: false, name: e && e.name, code: e && e.code }; }",
      "r.node = process.versions.node;",
      "process.stdout.write(JSON.stringify(r));",
    ].join("\n");
    const t0 = Date.now();
    const run = spawnSync(process.execPath, ["-e", smoke, dist], {
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(run.error, "smoke exceeded its 60 s bound").toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, node: REFERENCE_NODE });
    expect(Date.now() - t0).toBeLessThan(60_000);
  }, 90_000);
});
