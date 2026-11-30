// TEST ONLY: an in-memory protocol v2 Authority peer for the relay's own verification of reveal
// records (launcher.ts). It answers `start`, then each `reveal` with the next record the test
// chooses; there is no process, worker or scheduler. PLAY MONEY ONLY.
//
// The caller mocks `node:child_process` with `spawn` in its own file (vi.mock is per file). A
// process may launch only one relay, so each case that ends its relay has its own test file.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Mock } from "vitest";
import { AuthorityRelay } from "../../src/authority/launcher";
import {
  encodeReady,
  encodeResult,
  FrameDecoder,
  MAX_COMMAND_BYTES,
  parseCommand,
} from "../../src/authority/protocol";

const sha = (hex: string): string => createHash("sha256").update(hex, "hex").digest("hex");

/** A public test chain of `chainLength` links with the random chain's per-round salts. */
export function peerChain(chainLength: number) {
  const seeds = Array<string>(chainLength + 1);
  seeds[chainLength] = createHash("sha256").update("P8-4b-3 relay peer fixture").digest("hex");
  for (let n = chainLength; n > 0; n--) seeds[n - 1] = sha(seeds[n]!);
  const chain = { chainId: seeds[0]!, chainLength, fv: 1 };
  const salt = (n: number): string => {
    const index = Buffer.alloc(8);
    index.writeBigUInt64BE(BigInt(n));
    return createHash("sha256")
      .update("AQUADIVE|scheduler|salt|v1\0")
      .update(Buffer.from(chain.chainId, "hex"))
      .update(index)
      .digest("hex");
  };
  const genuine = (n: number) => ({
    schema: "aquadive.authority.reveal",
    version: 1,
    ...chain,
    round: n,
    chainIndex: n,
    seed: seeds[n]!,
    previousLink: seeds[n - 1]!,
    salt: salt(n),
  });
  return { chain, seeds, genuine, sha };
}

export type PeerAnswer = (round: number) => Record<string, unknown>;

/** Launches and starts a relay whose reveals are answered by `answers`, in order. */
export async function relayWithPeer(
  spawn: Mock,
  chain: { chainId: string; chainLength: number; fv: number },
  answers: readonly PeerAnswer[],
): Promise<AuthorityRelay> {
  const commands = new PassThrough();
  const replies = new PassThrough();
  const peer = Object.assign(new EventEmitter(), {
    stdio: [null, null, null, commands, replies],
    kill: () => peer.emit("exit", null, "SIGTERM"),
  });
  spawn.mockImplementationOnce(() => {
    queueMicrotask(() => replies.write(encodeReady()));
    return peer;
  });
  const decoder = new FrameDecoder(MAX_COMMAND_BYTES);
  let next = 0;
  commands.on("data", (frame: Buffer) => {
    const parsed = parseCommand(decoder.push(frame)[0]!);
    if (!parsed.ok) throw new Error("unexpected command");
    const c = parsed.command;
    if (c.op === "start") {
      replies.write(encodeResult(c.id, c.op, { state: "running", chain }));
      return;
    }
    if (c.op !== "reveal") throw new Error(c.op);
    const record = answers[next++]!(c.round);
    replies.write(encodeResult(c.id, c.op, { round: c.round, status: "revealed", record }));
  });
  const relay = await AuthorityRelay.launch();
  await relay.start({
    mode: "test",
    chain: "random",
    clock: "monotonic",
    chainLength: chain.chainLength,
    vectorSalt: null,
    eventCapacity: null,
  });
  return relay;
}
