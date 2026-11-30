// P8-4b-3: the source's own verification of a worker reveal record (source.ts), at source level
// against a stand-in controller that answers with chosen records. PLAY MONEY ONLY; offline only.
//
// The record under test is internally consistent (SHA-256(seed) = previousLink, right index,
// chain and salt) but comes from the wrong chain position, so only the continuity check against
// the previous VERIFIED seed (the chain id for round 1) can refuse it.
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { FAIRNESS_DEV_VECTORS_V1 as V } from "../../src/fairness";

const worker = vi.hoisted(() => ({ records: [] as unknown[] }));
vi.mock("../../src/round/integrity", () => ({
  assertLoadedClosure: () => {},
  readTrustedManifest: () => ({}),
  verifyBuildIntegrity: () => ({}),
}));
vi.mock("../../src/prep/controller", async () => {
  const { FAIRNESS_DEV_VECTORS_V1 } = await import("../../src/fairness");
  class PrepWorkerController {
    readonly chain = { chainId: FAIRNESS_DEV_VECTORS_V1.linksHex[0], chainLength: 8, fv: 1 };
    static async start() {
      return new PrepWorkerController();
    }
    get state() {
      return "ready";
    }
    get revealProtocolFailed() {
      return false;
    }
    prepare() {
      // Only the reveal lane is under test: each request fails, so the next one may be sent.
      return Promise.reject(new Error("not under test"));
    }
    revealNext() {
      return Promise.resolve(worker.records.shift());
    }
    close() {
      return Promise.resolve({});
    }
    terminate() {
      return Promise.resolve();
    }
  }
  return { PrepWorkerController };
});

/** Round `round`'s record carrying the public vector chain's pair at position `position`. */
const record = (round: number, position: number) => ({
  chainIndex: round,
  chainId: V.linksHex[0],
  chainLength: 8,
  fv: 1,
  seed: V.linksHex[position]!,
  previousLink: V.linksHex[position - 1]!,
  salt: V.saltAHex,
});

/** A fresh source (and module instance) asked for rounds 1 … n and their reveals, in order. */
async function reveals(records: ReturnType<typeof record>[]) {
  worker.records = [...records];
  vi.resetModules();
  const source = await import("../../src/scheduler/source");
  const s = await source.PrepWorkerRoundSource.start({
    mode: "test",
    chain: "public-test-vectors",
    vectorSalt: "A",
  });
  const events: { kind: string; roundNumber: number }[] = [];
  const access = source.claimSourceBinder()(s, (e) => events.push(e));
  const settled = () => new Promise((r) => setImmediate(r));
  for (let n = 1; n <= records.length; n++) {
    access.request(n); // a round must have been requested before its reveal
    await settled();
    access.reveal(n);
    await settled();
  }
  // The stand-in's failed preparations are expected; report everything about the reveals.
  return events.filter((e) => e.kind !== "failed").map((e) => `${e.roundNumber}:${e.kind}`);
}

it("control: the genuine round-1 record is accepted", async () => {
  expect(await reveals([record(1, 1)])).toEqual(["1:revealed"]);
});

it("refuses a hash-consistent record that does not continue from the chain id", async () => {
  const wrong = record(1, 2);
  expect(createHash("sha256").update(wrong.seed, "hex").digest("hex")).toBe(wrong.previousLink);
  expect(await reveals([wrong])).toEqual(["1:reveal-failed"]);
});

it("refuses a hash-consistent record that does not continue the verified seed", async () => {
  expect(await reveals([record(1, 1), record(2, 2)])).toEqual(["1:revealed", "2:revealed"]);
  expect(await reveals([record(1, 1), record(2, 3)])).toEqual(["1:revealed", "2:reveal-failed"]);
});
