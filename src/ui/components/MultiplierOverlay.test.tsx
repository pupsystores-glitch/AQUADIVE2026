// P8-6 phase 4: the crash shake of the readout starts at the age the crash already has. Local play
// does not know an age (null), and its markup is what it was.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "@/ui/store/store";

const fake = vi.hoisted(() => ({ session: null as unknown as Record<string, unknown> }));
vi.mock("@/ui/session", () => ({
  get gameSession() {
    return fake.session;
  },
}));

const slot = { participating: false, hasCashed: false, roundBet: 0 };
const calm = { phase: "diving", multiplier: 1.5, boost: 0, countdownSeconds: 0 };
let round: ReturnType<typeof createStore<typeof calm>>;
let elapsed: number | null;

beforeEach(() => {
  round = createStore(calm);
  elapsed = null;
  fake.session = {
    ...{ round, wallet: createStore({ slots: [slot, slot] }) },
    crashElapsed: () => elapsed,
  };
  vi.resetModules();
});
afterEach(cleanup);

async function mount() {
  const { MultiplierOverlay } = await import("./MultiplierOverlay");
  const { container } = render(<MultiplierOverlay />);
  const readout = () => container.querySelector<HTMLElement>(".multiplier-glow")!;
  const show = (next: Partial<typeof calm>, age: number | null) => {
    elapsed = age;
    act(() => round.set({ ...round.get(), ...next }));
  };
  return { readout, show };
}

describe("the readout's crash shake", () => {
  it("starts at the crash's age, and keeps that start while the crash is shown", async () => {
    const { readout, show } = await mount();
    expect(readout().style.animationDelay).toBe("");
    show({ phase: "crashed", multiplier: 2 }, 0.25);
    expect(readout().className).toContain("crash-shake");
    expect(readout().style.animationDelay).toBe("-0.25s");
    // The animation runs on its own clock: a later frame must not move it.
    show({ multiplier: 2.01 }, 0.5);
    expect(readout().style.animationDelay).toBe("-0.25s");
    show({ phase: "idle" }, null);
    expect(readout().className).not.toContain("crash-shake");
    expect(readout().style.animationDelay).toBe("");
    show({ phase: "diving" }, null);
    show({ phase: "crashed" }, 0);
    expect(readout().style.animationDelay).toBe("0s");
  });

  it("a crash that is long over starts past the end of the 0.7 s shake", async () => {
    elapsed = 1.2;
    round.set({ ...calm, phase: "crashed" });
    const { readout } = await mount();
    expect(readout().style.animationDelay).toBe("-1.2s");
  });

  it("local play: no delay, and the same style as in a dive", async () => {
    const { readout, show } = await mount();
    const before = readout().getAttribute("style");
    show({ phase: "crashed" }, null);
    expect(readout().className).toContain("crash-shake text-danger");
    expect(readout().getAttribute("style")).toBe(before);
  });
});
