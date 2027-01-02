// OD-18.7: the spectator feature flag is off by default and loopback-only.
import { describe, expect, it } from "vitest";
import { diagnoseSpectatorConfig, resolveSpectatorConfig } from "./net-flag";

const on = { dev: true, envFlag: "1", search: "?net=spectate", hostname: "127.0.0.1" };

describe("spectator feature flag", () => {
  it("is on only with DEV, VITE_AQUADIVE_NET_DEV=1, ?net=spectate and a loopback page host", () => {
    expect(resolveSpectatorConfig(on)).toEqual({
      protocol: "v0",
      url: "ws://127.0.0.1:8791/dev/spectate/ws",
      port: 8791,
    });
    expect(resolveSpectatorConfig({ ...on, hostname: "localhost" })).not.toBeNull();
    expect(resolveSpectatorConfig({ ...on, dev: false })).toBeNull();
    expect(resolveSpectatorConfig({ ...on, envFlag: undefined })).toBeNull();
    expect(resolveSpectatorConfig({ ...on, envFlag: "true" })).toBeNull();
    expect(resolveSpectatorConfig({ ...on, search: "" })).toBeNull();
    expect(resolveSpectatorConfig({ ...on, search: "?net=play" })).toBeNull();
    for (const host of ["192.168.1.5", "10.0.0.2", "aquadive.example", "0.0.0.0", undefined]) {
      expect(resolveSpectatorConfig({ ...on, hostname: host })).toBeNull();
    }
  });

  it("chooses only the port; the host is always 127.0.0.1", () => {
    expect(resolveSpectatorConfig({ ...on, search: "?net=spectate&netport=9100" })?.url).toBe(
      "ws://127.0.0.1:9100/dev/spectate/ws",
    );
    for (const p of ["80", "0", "70000", "9100@evil", "9100/x", "-1", "8791.5"]) {
      expect(
        resolveSpectatorConfig({ ...on, search: `?net=spectate&netport=${encodeURIComponent(p)}` }),
      ).toBeNull();
    }
  });
});

describe("protocol v1 mode (P8-6, S-1)", () => {
  const v1 = { ...on, search: "?net=spectate-v1" };

  it("is a separate value with its own fixed address, behind the same gates", () => {
    expect(resolveSpectatorConfig(v1)).toEqual({
      protocol: "v1",
      url: "ws://127.0.0.1:8791/ws",
      port: 8791,
    });
    expect(resolveSpectatorConfig({ ...v1, search: "?net=spectate-v1&netport=9100" })?.url).toBe(
      "ws://127.0.0.1:9100/ws",
    );
    expect(resolveSpectatorConfig({ ...v1, dev: false })).toBeNull();
    expect(resolveSpectatorConfig({ ...v1, envFlag: undefined })).toBeNull();
    expect(resolveSpectatorConfig({ ...v1, hostname: "192.168.1.5" })).toBeNull();
  });

  it("is as strict as v0: anything close to it is an error, never the other mode", () => {
    for (const search of [
      "?net=spectate-V1",
      "?net=spectate-v2",
      "?net=spectate_v1",
      "?net=spectate-v1%20",
      "?net=spectate-v1%26netport=8795",
      "?net=spectate-v1&net=spectate",
      "?net=spectate-v1&netport=80",
    ]) {
      expect(resolveSpectatorConfig({ ...on, search }), search).toBeNull();
      expect(diagnoseSpectatorConfig({ ...on, search }), search).not.toBeNull();
    }
  });
});

describe("malformed spectator URLs are reported, not silently local (owner QA 2026-12-03)", () => {
  const code = (over: Partial<typeof on>) => diagnoseSpectatorConfig({ ...on, ...over })?.code;

  it("reports nothing for valid URLs, for URLs with no spectator intent, and outside DEV", () => {
    expect(code({ search: "?net=spectate&netport=8795" })).toBeUndefined();
    expect(code({ search: "?net=spectate" })).toBeUndefined();
    expect(code({ search: "" })).toBeUndefined();
    expect(code({ search: "?audiodebug=1" })).toBeUndefined();
    expect(code({ envFlag: undefined, search: "?audiodebug=1" })).toBeUndefined();
    expect(code({ dev: false, search: "?net=spectate%26netport=8795" })).toBeUndefined();
  });

  it("flags the observed %26 URL and its variants", () => {
    expect(resolveSpectatorConfig({ ...on, search: "?net=spectate%26netport=8795" })).toBeNull();
    expect(code({ search: "?net=spectate%26netport=8795" })).toBe("encoded-separator");
    expect(code({ search: "?net=spectate%26netport%3D8795" })).toBe("encoded-separator");
    expect(code({ search: "?net%3Dspectate%26netport%3D8795" })).toBe("encoded-separator");
  });

  it("flags each other misconfiguration with its own code", () => {
    expect(code({ search: "?net=spectate&netport=1&netport=2" })).toBe("duplicate-parameter");
    expect(code({ search: "?NET=spectate" })).toBe("unknown-parameter");
    expect(code({ search: "?net=" })).toBe("bad-net-value");
    expect(code({ search: "?net=Spectate" })).toBe("bad-net-value");
    expect(code({ search: "?net=spectator" })).toBe("bad-net-value");
    expect(code({ search: "?mode=spectate" })).toBe("bad-net-value");
    expect(code({ search: "?netport=8795" })).toBe("netport-without-net");
    for (const p of ["80", "70000", "abc", ""]) {
      expect(code({ search: "?net=spectate&netport=" + p })).toBe("bad-netport");
    }
    expect(code({ envFlag: undefined, search: "?net=spectate" })).toBe("env-flag-off");
    expect(code({ hostname: "192.168.1.5", search: "?net=spectate" })).toBe("non-loopback-host");
  });

  it("rejects misspelled and differently-cased spectator keys (strict, owner directive 2026-12-03)", () => {
    for (const search of [
      "?net=spectate&amp;netport=8795",
      "?net=spectate&netPort=8795",
      "?net=spectate&NETPORT=8795",
      "?net=spectate&net_port=8795",
      "?net=spectate&netprot=8795",
      "?Net=spectate",
      "?spectate=1",
    ]) {
      expect(resolveSpectatorConfig({ ...on, search })).toBeNull();
      expect(code({ search })).toBe("unknown-parameter");
    }
  });

  it("rejects duplicate spectator keys, even with identical values", () => {
    for (const search of [
      "?net=spectate&net=spectate",
      "?net=spectate&netport=8795&netport=8795",
      "?netport=8795&net=spectate&netport=8796",
    ]) {
      expect(resolveSpectatorConfig({ ...on, search })).toBeNull();
      expect(code({ search })).toBe("duplicate-parameter");
    }
  });

  it("rejects every encoded separator form", () => {
    for (const search of [
      "?net=spectate%26netport=8795",
      "?net=spectate&netport=8795%26x=1",
      "?net=spectate%3Fnetport=8795",
      "?net=spectate%23x",
      "?net%3Dspectate",
      "?audiodebug=1%26net=spectate",
    ]) {
      expect(resolveSpectatorConfig({ ...on, search })).toBeNull();
      expect(code({ search })).toBe("encoded-separator");
    }
  });

  it("rejects invalid ports", () => {
    for (const p of [
      "0",
      "1023",
      "65536",
      "99999",
      "08795",
      "8795.0",
      "+8795",
      " 8795",
      "8795 ",
      "0x2265",
      "1e4",
    ]) {
      const search = `?net=spectate&netport=${encodeURIComponent(p)}`;
      expect(resolveSpectatorConfig({ ...on, search })).toBeNull();
      expect(code({ search })).toBe("bad-netport");
    }
    expect(resolveSpectatorConfig({ ...on, search: "?net=spectate&netport=1024" })?.port).toBe(
      1024,
    );
    expect(resolveSpectatorConfig({ ...on, search: "?net=spectate&netport=65535" })?.port).toBe(
      65535,
    );
  });

  it("preserves unrelated parameters: they never block, enable or change spectator mode", () => {
    for (const search of ["?audiodebug=1", "?audiodebug=1&foo=bar", "?internet=1", "?x=network"]) {
      expect(resolveSpectatorConfig({ ...on, search })).toBeNull();
      expect(code({ search })).toBeUndefined();
    }
    for (const search of [
      "?net=spectate&netport=8795&audiodebug=1",
      "?audiodebug=1&net=spectate&netport=8795",
    ]) {
      expect(resolveSpectatorConfig({ ...on, search })?.port).toBe(8795);
      expect(code({ search })).toBeUndefined();
    }
  });

  it("never yields a config for a URL it reports", () => {
    const d = diagnoseSpectatorConfig({ ...on, search: "?net=spectate%26netport=8795" });
    expect(d?.message).toMatch(/%26/);
    expect(d?.message).toMatch(/net=spectate&netport=/);
  });
});
