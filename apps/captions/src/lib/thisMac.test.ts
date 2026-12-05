import { afterEach, describe, expect, it, vi } from "vitest";
import { setCurrentWorkspace } from "./current-workspace";
import { allowOtherDevices, cacheFolder, chooseCacheFolder, chooseCopyFolderOnMac, droppedOnMac, installInMacAi, onThisMac, pathOnMac } from "./thisMac";

const bridgeWith = (postMessage: (m: string) => Promise<unknown>) => vi.stubGlobal("window", { webkit: { messageHandlers: { thisMac: { postMessage } } } });

afterEach(() => vi.unstubAllGlobals());

it("asks the Mac app for access and shows what it answers, nothing when it is on", async () => {
  const asked: string[] = [];
  bridgeWith(async (m) => (asked.push(m), { aiOn: true, paired: true, problem: "Choose this computer's password to turn it on." }));
  expect(await allowOtherDevices()).toBe("Choose this computer's password to turn it on.");
  expect(asked).toEqual(["access"]);
  bridgeWith(async () => ({ aiOn: true, paired: true, problem: null }));
  expect(await allowOtherDevices()).toBeNull();
});

it("says what to do in a browser, where there is no Mac app", async () => {
  vi.stubGlobal("window", {});
  expect(await allowOtherDevices()).toContain("Creator Toolset Mac app");
});

it("says the app could not be reached when the bridge fails", async () => {
  bridgeWith(async () => {
    throw new Error("gone");
  });
  expect(await allowOtherDevices()).toContain("Could not reach the Creator Toolset Mac app");
});

const withBridge = (answer: unknown) => vi.stubGlobal("window", { webkit: { messageHandlers: { thisMac: { postMessage: vi.fn(async () => answer) } } } });
afterEach(() => vi.unstubAllGlobals());

describe("Install through the Mac app", () => {
  it("is done when the Mac app says ok, and says why when it could not", async () => {
    withBridge({ ok: true });
    expect(await installInMacAi("claude", "ctk_0123456789abcdef")).toBe(true);
    withBridge({ ok: false, problem: "Codex isn't on this Mac." });
    expect(await installInMacAi("codex", "ctk_0123456789abcdef")).toBe("Codex isn't on this Mac.");
  });

  it("is left to the page (the line to run) in a browser and in a Mac app from before it could install", async () => {
    vi.stubGlobal("window", {});
    expect(await installInMacAi("claude", "ctk_0123456789abcdef")).toBeUndefined();
    // an older Mac app answers every unknown question with its state: no `ok` in it
    withBridge({ aiOn: false, paired: false });
    expect(await installInMacAi("claude", "ctk_0123456789abcdef")).toBeUndefined();
  });

  it("asks with the app and the key only", async () => {
    const postMessage = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("window", { webkit: { messageHandlers: { thisMac: { postMessage } } } });
    await installInMacAi("codex", "ctk_0123456789abcdef");
    expect(postMessage).toHaveBeenCalledWith("install:codex:ctk_0123456789abcdef");
  });
});

describe("where a picked file is on this Mac", () => {
  const file = (name: string, size: number, lastModified = 1_700_000_000_000) => new File([new Uint8Array(size)], name, { lastModified });
  const at = (path: string, size: number, modified = 1_700_000_000_000) => ({ path, name: path.split("/").pop(), size, modified });

  it("matches by name and size, and by the time it changed when two picked files share both", async () => {
    withBridge({ files: [at("/a/C0001.MP4", 10), at("/b/C0001.MP4", 10, 1_600_000_000_000), at("/a/C0002.MP4", 20)] });
    expect(await pathOnMac(file("C0002.MP4", 20))).toBe("/a/C0002.MP4");
    expect(await pathOnMac(file("C0001.MP4", 10))).toBe("/a/C0001.MP4");
    expect(await pathOnMac(file("C0001.MP4", 10, 1_600_000_000_500))).toBe("/b/C0001.MP4");
    expect(await pathOnMac(file("C0001.MP4", 11))).toBeUndefined(); // another file of that name
    // the Mac may spell an accented letter as two characters, the page as one
    withBridge({ files: [at("/a/Jõgi.mp4".normalize("NFD"), 30)] });
    expect(await pathOnMac(file("Jõgi.mp4".normalize("NFC"), 30))).toBe("/a/Jõgi.mp4".normalize("NFD"));
  });

  it("leaves it to an upload when it is not sure, in a browser, and in a Mac app from before it could say", async () => {
    withBridge({ files: [at("/a/C0001.MP4", 10), at("/b/C0001.MP4", 10)] });
    expect(await pathOnMac(file("C0001.MP4", 10))).toBeUndefined();
    withBridge({ aiOn: false, paired: false });
    expect(await pathOnMac(file("C0001.MP4", 10))).toBeUndefined();
    vi.stubGlobal("window", {});
    expect(await pathOnMac(file("C0001.MP4", 10))).toBeUndefined();
  });
});

describe("a call that needs a Mac of the person's own", () => {
  const away = (device?: { id: string; name: string }) => Object.assign(new Error(device ? `${device.name} is unreachable` : "Needs a Mac with Creator Toolset on"), { code: "no_mac", device });
  const studio = { id: "dev-studio", name: "Ana's Mac Studio" };

  it("inside the Mac app, says which Mac is unreachable, switches this Mac on and makes the call again until the server sees it", async () => {
    const asked: string[] = [];
    bridgeWith(async (m) => (asked.push(m), { aiOn: true, paired: true, device: "dev-air" }));
    let calls = 0;
    const said: string[] = [];
    const run = async () => {
      if (++calls < 3) throw away(studio);
      return "split";
    };
    expect(await onThisMac(run, { wait: 1, onHere: (t) => said.push(t) })).toBe("split");
    expect([asked, calls, said]).toEqual([["state", "start"], 3, ["Ana's Mac Studio is unreachable. Doing it on this Mac."]]);
  });

  it("when the Mac it can't reach is this one, or this Mac is not on this server yet, says this Mac isn't connected", async () => {
    // this Mac is the one the server named; and this Mac has no id on this server (the one named may be it, paired by an older app)
    for (const device of ["dev-studio", null]) {
      bridgeWith(async (m) => (m === "state" ? { aiOn: false, paired: false, device } : { aiOn: true, paired: true, device: "dev-new" }));
      const said: string[] = [];
      let calls = 0;
      await onThisMac(async () => (++calls < 2 ? Promise.reject(away(studio)) : "ok"), { wait: 1, onHere: (t) => said.push(t) });
      expect(said, String(device)).toEqual(["This Mac isn't connected to this server. Connecting it and doing it here."]);
    }
  });

  it("Stop ends the waiting", async () => {
    bridgeWith(async () => ({ aiOn: true, paired: true }));
    const stop = new AbortController();
    const going = onThisMac(async () => Promise.reject(away()), { wait: 5, signal: stop.signal, onHere: () => stop.abort() });
    await expect(going).rejects.toThrow();
    expect(stop.signal.aborted).toBe(true);
  });

  it("says why when this Mac can't be switched on, and gives any other answer as it is", async () => {
    bridgeWith(async () => ({ aiOn: false, paired: false, problem: "Could not add this Mac: offline" }));
    await expect(onThisMac(async () => Promise.reject(away()), { wait: 1 })).rejects.toThrow("This Mac could not start taking work from this server: Could not add this Mac: offline");
    const asked: string[] = [];
    bridgeWith(async (m) => (asked.push(m), { aiOn: true, paired: true }));
    await expect(onThisMac(async () => Promise.reject(new Error("Needs the newest Creator Toolset Mac app")), { wait: 1 })).rejects.toThrow("Needs the newest");
    expect(asked).toEqual([]);
  });

  it("in a browser, the call's own answer", async () => {
    vi.stubGlobal("window", {});
    await expect(onThisMac(async () => Promise.reject(away(studio)), { wait: 1 })).rejects.toThrow("Ana's Mac Studio is unreachable");
  });
});

it("asks this Mac for its Cache folder and answers its path, none, or nothing in a browser", async () => {
  const asked: string[] = [];
  bridgeWith(async (m) => (asked.push(m), { path: "/Volumes/SSD/Creator Toolset Cache" }));
  expect(await cacheFolder()).toEqual({ path: "/Volumes/SSD/Creator Toolset Cache" });
  bridgeWith(async (m) => (asked.push(m), { path: null }));
  expect(await chooseCacheFolder()).toEqual({ path: null });
  expect(asked).toEqual(["cache:location", "cache:choose"]);
  vi.stubGlobal("window", {});
  expect(await cacheFolder()).toBeNull();
});

it("a chat's drop tells the Mac app the workspace it was made in, so the AI Editor copies it in only for that workspace", async () => {
  const asked: string[] = [];
  bridgeWith(async (m) => (asked.push(m), m === "dropped" ? { items: [{ path: "/Users/tiny/Downloads/a.mp4", folder: false }] } : { kept: 1 }));
  setCurrentWorkspace("ws_tiny");
  expect(await droppedOnMac({ chosen: true })).toEqual([{ path: "/Users/tiny/Downloads/a.mp4", folder: false }]);
  expect(asked).toEqual(["dropped", `import:chosen:${JSON.stringify({ workspace: "ws_tiny", paths: ["/Users/tiny/Downloads/a.mp4"] })}`]);
  asked.length = 0;
  await droppedOnMac();   // setup's folder or the Library's own drop: nothing for the AI Editor to copy
  expect(asked).toEqual(["dropped"]);
  setCurrentWorkspace(null);
});

it("chooseCopyFolderOnMac asks folder:copy, returns null on cancel, falls back to folder on older Mac apps, and undefined in a browser", async () => {
  const asked: string[] = [];
  bridgeWith(async (m) => (asked.push(m), { path: "/Volumes/SSD/Media" }));
  expect(await chooseCopyFolderOnMac()).toBe("/Volumes/SSD/Media");
  bridgeWith(async (m) => (asked.push(m), { path: null }));
  expect(await chooseCopyFolderOnMac()).toBeNull();
  // older Mac app answers unknown asks with state (no `path` key) -> falls back to "folder"
  bridgeWith(async (m) => (asked.push(m), m === "folder:copy" ? { aiOn: false, paired: false } : { path: "/Volumes/SSD/Old" }));
  expect(await chooseCopyFolderOnMac()).toBe("/Volumes/SSD/Old");
  expect(asked).toEqual(["folder:copy", "folder:copy", "folder:copy", "folder"]);
  vi.stubGlobal("window", {});
  expect(await chooseCopyFolderOnMac()).toBeUndefined();
});

it("macMediaUrl appends ?ws= only when a non-empty workspace is given, and importCopy forwards workspace", async () => {
  const { importCopy, macMediaUrl } = await import("./thisMac");
  const base = macMediaUrl("/Users/tiny/Movies/a.mp4");
  expect(base).toMatch(/^ctlocal:\/\/media\/[A-Za-z0-9_-]+$/);
  expect(macMediaUrl("/Users/tiny/Movies/a.mp4", "")).toBe(base);
  expect(macMediaUrl("/Users/tiny/Movies/a.mp4", "ws 1/a")).toBe(`${base}?ws=ws%201%2Fa`);

  const asked: string[] = [];
  bridgeWith(async (m) => (asked.push(m), { copied: [{ from: "/a.mp4", to: "/b.mp4" }], failed: [] }));
  vi.stubGlobal("document", { documentElement: { dataset: { macImport: "1" } } });
  await importCopy("c1", [{ from: "/a.mp4", to: "/b.mp4" }]);
  await importCopy("c2", [{ from: "/a.mp4", to: "/b.mp4" }], "ws_tiny");
  expect(asked).toEqual([
    `import:copy:${JSON.stringify({ id: "c1", files: [{ from: "/a.mp4", to: "/b.mp4" }] })}`,
    `import:copy:${JSON.stringify({ id: "c2", files: [{ from: "/a.mp4", to: "/b.mp4" }], workspace: "ws_tiny" })}`,
  ]);
});
