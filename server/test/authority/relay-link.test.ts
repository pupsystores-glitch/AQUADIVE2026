// P8-4b-3 (RV-11): the relay checks a record's own immediate link, not only its seed's proof.
// One relay per process, so this case has its own file (test/helpers/relay-peer.ts).
import { expect, it, vi } from "vitest";
import { peerChain, relayWithPeer } from "../helpers/relay-peer";

const fixture = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: fixture.spawn }));

it("rejects a correct seed that carries a false previousLink", async () => {
  const { chain, genuine } = peerChain(8);
  const relay = await relayWithPeer(fixture.spawn, chain, [
    genuine,
    (n) => ({ ...genuine(n), previousLink: "ab".repeat(32) }),
  ]);
  try {
    expect((await relay.reveal(4)).record).toEqual(genuine(4)); // control
    await expect(relay.reveal(5)).rejects.toMatchObject({
      code: "protocol-violation",
      reason: "invalid-reveal",
    });
    expect(relay.state).toBe("failed");
  } finally {
    await relay.terminate();
  }
});
