import { afterEach, describe, expect, it, vi } from "vitest";
import { localMediaUrl } from "./local-files";
import { localBytes, playFrom } from "./play-here";

afterEach(() => vi.unstubAllGlobals());

const SERVER = "/api/review/assets/a1/v/2/play?c=1";
const LOCAL = "/Volumes/Tiny Drive/Projects/Handstand/Handstand_A_D2.preview.mp4";
const mac = (mark?: string) => vi.stubGlobal("document", { documentElement: { dataset: mark ? { macLocalFiles: mark } : {} } });
const says = (state: "here" | "not_here" | "disk_away" | "needs_ok") => async () => ({ states: { [LOCAL]: state }, disks: {} });
const never = async (): Promise<never> => {
  throw new Error("not asked");
};
const serves = async () => true;

describe("where a file plays", () => {
  it("plays the local file only when the Mac app says it is here, else the server copy", async () => {
    mac("3");
    expect(await playFrom(SERVER, LOCAL, { said: says("here"), exists: never, serves })).toBe(localMediaUrl(LOCAL));
    for (const state of ["not_here", "disk_away", "needs_ok"] as const) expect(await playFrom(SERVER, LOCAL, { said: says(state), exists: never, serves })).toBe(SERVER);
    // an older app that doesn't answer placesState: a one-byte read decides
    expect(await playFrom(SERVER, LOCAL, { said: async () => null, exists: async () => true, serves })).toBe(localMediaUrl(LOCAL));
    expect(await playFrom(SERVER, LOCAL, { said: async () => null, exists: async () => false, serves })).toBe(SERVER);
  });

  it("plays a Review version's path only while the file there is still that version's (a later render took the path: the server's)", async () => {
    mac("3");
    const file = { path: LOCAL, bytes: 5_000_000 };
    expect(await playFrom(SERVER, file, { said: says("here"), exists: never, serves, size: async () => 5_000_000 })).toBe(localMediaUrl(LOCAL));
    expect(await playFrom(SERVER, file, { said: says("here"), exists: never, serves, size: async () => 5_200_000 })).toBe(SERVER);
    expect(await playFrom(SERVER, file, { said: says("here"), exists: never, serves, size: async () => null })).toBe(SERVER);
    // not here at all: no size is read
    expect(await playFrom(SERVER, file, { said: says("not_here"), exists: never, serves, size: never })).toBe(SERVER);
  });

  it("reads a local file's size from the Mac app's answer to a one-byte read", async () => {
    vi.stubGlobal("fetch", async () => new Response("x", { status: 206, headers: { "Content-Range": "bytes 0-0/5000000" } }));
    expect(await localBytes("ctlocal://media/abc")).toBe(5_000_000);
    vi.stubGlobal("fetch", async () => new Response("", { status: 403 }));
    expect(await localBytes("ctlocal://media/abc")).toBeNull();
  });

  it("never plays locally what the server keeps from this person (a cut waiting for its blur under Blur faces)", async () => {
    mac("3");
    expect(await playFrom(SERVER, LOCAL, { said: says("here"), exists: never, serves: async () => false })).toBe(SERVER);
  });

  it("takes the Mac app's own URL as it is (a library version it found here)", async () => {
    mac();
    expect(await playFrom(SERVER, "ctlocal://media/abc", { said: never, exists: never, serves: never })).toBe("ctlocal://media/abc");
  });

  it("plays the server copy with no local path, in a browser, or in an app that serves no media files", async () => {
    mac("3");
    expect(await playFrom(SERVER, undefined, { said: never, exists: never, serves: never })).toBe(SERVER);
    mac();
    expect(await playFrom(SERVER, LOCAL, { said: never, exists: never, serves: never })).toBe(SERVER);
    mac("2");
    expect(await playFrom(SERVER, LOCAL, { said: never, exists: never, serves: never })).toBe(SERVER);
  });

  it("runs local existence check and server access probe in parallel and aborts the server probe early when local is missing", async () => {
    mac("3");
    const order: string[] = [];
    let aborted = false;
    let resolveSaid!: (v: { states: Record<string, "not_here">; disks: Record<string, never> }) => void;
    const said = vi.fn(() => {
      order.push("said");
      return new Promise<{ states: Record<string, "not_here">; disks: Record<string, never> }>((r) => {
        resolveSaid = r;
      });
    });
    const servesSlow = vi.fn((_u: string, signal?: AbortSignal) => {
      order.push("serves");
      return new Promise<boolean>((resolve) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          resolve(false);
        });
      });
    });
    const pending = playFrom(SERVER, LOCAL, { said, exists: never, serves: servesSlow });
    await Promise.resolve();
    expect(order).toEqual(["said", "serves"]);
    resolveSaid({ states: { [LOCAL]: "not_here" }, disks: {} });
    expect(await pending).toBe(SERVER);
    expect(aborted).toBe(true);
  });

  it("rejects redirected/HTML server responses in the default access probe and accepts 206 media", async () => {
    mac("3");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, type: "opaqueredirect", headers: new Headers() })));
    expect(await playFrom(SERVER, LOCAL, { said: says("here"), exists: never })).toBe(SERVER);

    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } })));
    expect(await playFrom(SERVER, LOCAL, { said: says("here"), exists: never })).toBe(SERVER);

    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
      expect(init?.redirect).toBe("follow");
      return new Response("x", { status: 206, headers: { "content-type": "video/mp4" } });
    }));
    expect(await playFrom(SERVER, LOCAL, { said: says("here"), exists: never })).toBe(localMediaUrl(LOCAL));
  });

  it("reports the exact fallback reason when local playback falls back to HTTP, and stays quiet on local hits", async () => {
    mac("3");
    const reasons: unknown[] = [];
    const onFallback = (info: unknown) => reasons.push(info);
    expect(await playFrom(SERVER, LOCAL, { said: says("here"), exists: never, serves, onFallback })).toBe(localMediaUrl(LOCAL));
    expect(reasons).toEqual([]);

    await playFrom(SERVER, LOCAL, { said: async () => ({ states: { [LOCAL]: "not_granted" }, disks: {} }), exists: never, serves, onFallback });
    await playFrom(SERVER, LOCAL, { said: async () => ({ states: { [LOCAL]: "needs_ok" }, disks: {} }), exists: never, serves, onFallback });
    await playFrom(SERVER, LOCAL, { said: async () => ({ states: { [LOCAL]: "disk_away" }, disks: { [LOCAL]: "Tiny Drive" } }), exists: never, serves, onFallback });
    await playFrom(SERVER, LOCAL, { said: says("not_here"), exists: never, serves, onFallback });
    await playFrom(SERVER, { path: LOCAL, bytes: 5_000 }, { said: says("here"), exists: never, serves, size: async () => 4_000, onFallback });
    await playFrom(SERVER, LOCAL, { said: says("here"), exists: never, serves: async () => false, onFallback });

    expect(reasons).toEqual([
      { reason: "not_granted", path: LOCAL, server: SERVER },
      { reason: "needs_ok", path: LOCAL, server: SERVER },
      { reason: "disk_away", path: LOCAL, server: SERVER, disk: "Tiny Drive" },
      { reason: "not_here", path: LOCAL, server: SERVER },
      { reason: "size_mismatch", path: LOCAL, server: SERVER, expectedBytes: 5_000, actualBytes: 4_000 },
      { reason: "server_probe_failed", path: LOCAL, server: SERVER },
    ]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await playFrom(SERVER, LOCAL, { said: says("needs_ok"), exists: never, serves });
      expect(warn).toHaveBeenCalledWith("[play-here] local playback fell back to HTTP", { reason: "needs_ok", path: LOCAL, server: SERVER });
    } finally {
      warn.mockRestore();
    }
  });
});
