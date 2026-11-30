// Exercise the relay's public API against a deterministic, in-memory v2 peer. The peer models
// expiry but has no worker or scheduler. Count only the relay's hashes to distinguish a proof
// against a locally verified earlier round from a full walk back to the commitment.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { AuthorityRelay } from "../../src/authority/launcher";
import {
  encodeReady,
  encodeResult,
  FrameDecoder,
  MAX_COMMAND_BYTES,
  parseCommand,
} from "../../src/authority/protocol";

const fixture = vi.hoisted(() => ({ spawn: vi.fn(), hashes: 0 }));
vi.mock("node:child_process", () => ({ spawn: fixture.spawn }));
vi.mock("node:crypto", async (load) => {
  const crypto = await load<typeof import("node:crypto")>();
  return {
    ...crypto,
    createHash: (...args: Parameters<typeof crypto.createHash>) => {
      fixture.hashes++;
      return crypto.createHash(...args);
    },
  };
});

it("authenticates sparse, consecutive and repeated reads after predecessor expiry", async () => {
  const { createHash } = await vi.importActual<typeof import("node:crypto")>("node:crypto");
  const chainLength = 1040;
  const seeds = Array<string>(chainLength + 1);
  seeds[chainLength] = createHash("sha256").update("RV-11 public fixture").digest("hex");
  for (let n = chainLength; n > 0; n--) {
    seeds[n - 1] = createHash("sha256").update(seeds[n], "hex").digest("hex");
  }
  const chain = { chainId: seeds[0], chainLength, fv: 1 };
  const commands = new PassThrough();
  const replies = new PassThrough();
  const peer = Object.assign(new EventEmitter(), {
    stdio: [null, null, null, commands, replies],
    kill: () => peer.emit("exit", null, "SIGTERM"),
  });
  fixture.spawn.mockImplementationOnce(() => {
    queueMicrotask(() => replies.write(encodeReady()));
    return peer;
  });
  const decoder = new FrameDecoder(MAX_COMMAND_BYTES);
  const requested: number[] = [];
  commands.on("data", (frame: Buffer) => {
    const parsed = parseCommand(decoder.push(frame)[0]!);
    if (!parsed.ok) throw new Error("unexpected command");
    const c = parsed.command;
    if (c.op === "start") {
      replies.write(encodeResult(c.id, c.op, { state: "running", chain }));
      return;
    }
    if (c.op !== "reveal") throw new Error(c.op);
    const n = c.round;
    requested.push(n);
    const index = Buffer.alloc(8);
    index.writeBigUInt64BE(BigInt(n));
    const record = {
      schema: "aquadive.authority.reveal",
      version: 1,
      ...chain,
      round: n,
      chainIndex: n,
      seed: seeds[n],
      previousLink: seeds[n - 1],
      salt: createHash("sha256")
        .update("AQUADIVE|scheduler|salt|v1\0")
        .update(Buffer.from(chain.chainId, "hex"))
        .update(index)
        .digest("hex"),
    };
    // The final request presents a self-consistent link from a different position in the chain.
    if (n === chainLength) {
      record.seed = seeds[n - 1];
      record.previousLink = seeds[n - 2];
    }
    const result =
      n <= chainLength - 1024
        ? { round: n, status: "expired", record: null }
        : { round: n, status: "revealed", record };
    replies.write(encodeResult(c.id, c.op, result));
  });
  const relay = await AuthorityRelay.launch();
  try {
    await relay.start({
      mode: "test",
      chain: "random",
      clock: "monotonic",
      chainLength,
      vectorSalt: null,
      eventCapacity: null,
    });
    expect(await relay.reveal(16)).toEqual({ round: 16, status: "expired", record: null });
    // Each proof also hashes the salt once. Repeats check the immediate link and cached seed.
    for (const [round, proofSteps] of [
      [19, 19],
      [20, 1],
      [31, 11],
      [25, 5],
      [27, 2],
      [17, 17],
    ]) {
      fixture.hashes = 0;
      const lookup = await relay.reveal(round);
      expect(lookup.record?.seed).toBe(seeds[round]);
      expect(Object.isFrozen(lookup.record)).toBe(true);
      expect(Object.isFrozen(lookup)).toBe(true);
      expect(fixture.hashes).toBe(proofSteps + 1);
    }
    const first = JSON.stringify(await relay.reveal(27));
    for (let n = 0; n < 1000; n++) expect(JSON.stringify(await relay.reveal(27))).toBe(first);
    expect(requested).toEqual([16, 19, 20, 31, 25, 27, 17, ...Array(1001).fill(27)]);
    await expect(relay.reveal(chainLength)).rejects.toMatchObject({
      code: "protocol-violation",
      reason: "invalid-link",
    });
    expect(relay.state).toBe("failed");
  } finally {
    await relay.terminate();
  }
});
