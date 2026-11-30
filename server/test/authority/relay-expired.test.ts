// P8-4b-3 (RV-7): the relay refuses a `revealed` record older than the 1,024-record window of
// the latest round it verified; the Authority must report such a round `expired`. One relay per
// process (test/helpers/relay-peer.ts).
import { expect, it, vi } from "vitest";
import { peerChain, relayWithPeer } from "../helpers/relay-peer";

const fixture = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: fixture.spawn }));

it("accepts the oldest retained round and rejects the one before it", async () => {
  const { chain, genuine } = peerChain(1040);
  const relay = await relayWithPeer(fixture.spawn, chain, [genuine, genuine, genuine]);
  try {
    expect((await relay.reveal(1030)).record).toEqual(genuine(1030));
    expect((await relay.reveal(7)).record).toEqual(genuine(7)); // 1030 − 1024 + 1
    await expect(relay.reveal(6)).rejects.toMatchObject({
      code: "protocol-violation",
      reason: "expired-record",
    });
    expect(relay.state).toBe("failed");
  } finally {
    await relay.terminate();
  }
});
