import { afterEach, describe, expect, it, vi } from "vitest";
import { addFromMac, frameAt, indexOnMac, pathsInDrop, quickPrint } from "./onMac";

const file = (name: string, rel = "") => {
  const f = new File(["x"], name);
  if (rel) Object.defineProperty(f, "webkitRelativePath", { value: rel });
  return f;
};

describe("pathsInDrop", () => {
  it("joins a file inside a dropped folder to the folder's place, and finds loose files by name", () => {
    const inside = file("a.mp4", "FOOTAGE/day 1/a.mp4");
    const loose = file("b.mov");
    const twice = file("c.mp4", "Twice/c.mp4");
    const got = pathsInDrop([inside, loose, twice], [
      { path: "/Volumes/Tiny Drive/Tiny Acrobatics/FOOTAGE", folder: true },
      { path: "/Users/me/Desktop/b.mov", folder: false },
      { path: "/Volumes/A/Twice", folder: true },
      { path: "/Volumes/B/Twice", folder: true },
    ]);
    expect(got.get(inside)).toBe("/Volumes/Tiny Drive/Tiny Acrobatics/FOOTAGE/day 1/a.mp4");
    expect(got.get(loose)).toBe("/Users/me/Desktop/b.mov");
    expect(got.has(twice)).toBe(false);
  });
});

describe("quickPrint", () => {
  it("differs when the size or the ends differ", async () => {
    const a = await quickPrint(new Blob(["hello"]));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await quickPrint(new Blob(["hello"]))).toBe(a);
    expect(await quickPrint(new Blob(["hellp"]))).not.toBe(a);
  });
});

it("frameAt takes the middle of each share, as the server's strip does", () => {
  expect(frameAt(0, 4, 40)).toBe(5);
  expect(frameAt(3, 4, 40)).toBe(35);
});

describe("indexOnMac and addFromMac", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("skips full SHA-256 hashing for audio files even when blur is on", async () => {
    const messages: unknown[] = [];
    vi.stubGlobal("document", { documentElement: { dataset: { macImport: "1" } } });
    vi.stubGlobal("window", {
      webkit: {
        messageHandlers: {
          thisMac: {
            postMessage: async (m: unknown) => {
              messages.push(m);
              if (m === "state") return { device: "dev_1" };
              return { hashes: { "/Volumes/Card/clip.mp4": "abc123" } };
            },
          },
        },
      },
    });
    const fetchMock = vi.fn(async () => Response.json({ assetId: "a1" }));
    vi.stubGlobal("fetch", fetchMock);

    await indexOnMac("lib_1", { url: "ctlocal://media/x", name: "voice.wav", size: 10, quick: "q1" }, "/Volumes/Card/voice.wav", undefined, undefined, true);
    expect(messages.some((m) => typeof m === "string" && m.startsWith("import:hash:"))).toBe(false);

    await indexOnMac("lib_1", { url: "ctlocal://media/y", name: "clip.mp4", size: 10, quick: "q2" }, "/Volumes/Card/clip.mp4", undefined, undefined, true);
    expect(messages.some((m) => typeof m === "string" && m.startsWith("import:hash:"))).toBe(true);
  });

  it("routes camera RAW straight to /on-mac in addFromMac even when originals are hosted", async () => {
    vi.stubGlobal("window", { webkit: { messageHandlers: { thisMac: { postMessage: async () => ({ device: "dev_1" }) } } } });
    const fetchMock = vi.fn(async (_url: RequestInfo | URL) => Response.json({ assetId: "raw1" }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await addFromMac("lib_1", { url: "ctlocal://media/r", name: "shot.CR3", size: 10, quick: "qr" }, "/Volumes/Card/shot.CR3", undefined, "all")).toEqual({ assetId: "raw1" });
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual(["/api/library/lib_1/on-mac"]);
  });
});
