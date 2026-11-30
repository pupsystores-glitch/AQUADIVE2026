// P8-4b-3 (RV-11): a round verified once must return the same seed. The substitute is internally
// consistent (SHA-256(seed) = previousLink, right chain and salt), so only the relay's memory of
// the verified seed can refuse it. One relay per process (test/helpers/relay-peer.ts).
import { expect, it, vi } from "vitest";
import { peerChain, relayWithPeer } from "../helpers/relay-peer";

const fixture = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: fixture.spawn }));

it("rejects a repeated read that substitutes another self-consistent seed", async () => {
  const { chain, genuine, sha } = peerChain(8);
  const other = "cd".repeat(32);
  const relay = await relayWithPeer(fixture.spawn, chain, [
    genuine,
    genuine,
    (n) => ({ ...genuine(n), seed: other, previousLink: sha(other) }),
  ]);
  try {
    expect((await relay.reveal(5)).record).toEqual(genuine(5));
    expect((await relay.reveal(5)).record).toEqual(genuine(5)); // control: an identical repeat
    await expect(relay.reveal(5)).rejects.toMatchObject({
      code: "protocol-violation",
      reason: "invalid-link",
    });
    expect(relay.state).toBe("failed");
  } finally {
    await relay.terminate();
  }
});
