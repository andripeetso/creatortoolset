import { describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ pathOnMac: vi.fn(), importCopy: vi.fn(), rows: vi.fn(async () => [] as string[]) }));
vi.mock("@/pages/library/Import", () => ({ sourceRowsHere: m.rows }));
vi.mock("@/lib/thisMac", async (orig) => ({ ...(await orig<typeof import("@/lib/thisMac")>()), pathOnMac: m.pathOnMac, importCopy: m.importCopy, importProgress: vi.fn(async () => ({ bytes: 0, of: 0 })), importCancel: vi.fn(async () => ({})) }));
const { copyIn, defaultPieceId, sendEach } = await import("./AddFinalDialog");

describe("a final dropped from this Mac (copyIn)", () => {
  const file = new File(["x"], "final.mp4");
  const at = "/Volumes/Studio/FOOTAGE/Shoot/final.mp4";

  it("a file in another library's Media folder is refused as the Mac app says, never uploaded instead", async () => {
    m.pathOnMac.mockResolvedValue(at);
    const said = `${at} is in the Media folder /Volumes/Studio/FOOTAGE: drop the folder with the footage itself`;
    m.importCopy.mockResolvedValue({ copied: [], failed: [{ from: at, error: said }] });
    await expect(copyIn(file, "/Volumes/Tiny/Projects/Reel", new AbortController().signal, () => {})).rejects.toThrow(said);
  });

  it("a file the Mac app can't vouch for as dropped here is refused too, never uploaded instead", async () => {
    m.pathOnMac.mockResolvedValue(at);
    m.importCopy.mockResolvedValue({ copied: [], failed: [{ from: at, error: "Not a file from a drop or a pick in this window." }] });
    await expect(copyIn(file, "/Volumes/Tiny/Projects/Reel", new AbortController().signal, () => {})).rejects.toThrow("Not a file from a drop");
  });

  it("a final in this workspace's own Media folder: null, it goes up from where it is (no copy asked)", async () => {
    m.importCopy.mockClear();
    m.rows.mockResolvedValueOnce(["/Volumes/Tiny/Media"]);
    m.pathOnMac.mockResolvedValue("/Volumes/Tiny/Media/Finals/final.mp4");
    expect(await copyIn(file, "/Volumes/Tiny/Projects/Reel", new AbortController().signal, () => {})).toBeNull();
    expect(m.importCopy).not.toHaveBeenCalled();
  });

  it("a folder the Mac app doesn't copy into: null, so the file is uploaded as before", async () => {
    m.pathOnMac.mockResolvedValue("/Users/tiny/Downloads/final.mp4");
    m.importCopy.mockResolvedValue({ copied: [], failed: [{ from: "/Users/tiny/Downloads/final.mp4", error: "Not a folder this app copies into." }] });
    expect(await copyIn(file, "/Volumes/Tiny/Projects/Reel", new AbortController().signal, () => {})).toBeNull();
  });
});

describe("several finals dropped at once (sendEach)", () => {
  const video = (name: string) => new File(["x"], name, { type: "video/mp4" });
  const img = (name: string) => new File(["x"], name, { type: "image/png" });

  it("accepts mixed videos and images in natural name order, uploads all first then links in order, and keeps going after one failure", async () => {
    const events: string[] = [];
    const upload = vi.fn(async (f: File) => {
      events.push(`up:${f.name}`);
      if (f.name === "5.mp4") throw new Error("Could not upload");
      return `ast_${f.name}`;
    });
    const link = vi.fn(async (assetId: string) => {
      events.push(`link:${assetId}`);
    });
    const res = await sendEach(
      [img("10.png"), video("5.mp4"), img("2.png"), new File(["x"], "notes.txt", { type: "text/plain" }), video("1.mov")],
      upload,
      link,
      new AbortController().signal,
    );
    expect(events).toEqual(["up:1.mov", "up:2.png", "up:5.mp4", "up:10.png", "link:ast_1.mov", "link:ast_2.png", "link:ast_10.png"]);
    expect(res).toEqual({ added: 3, failed: ["notes.txt: Not an image or video", "5.mp4: Could not upload"] });
  });

  it("Cancel during upload or link stops the rest immediately", async () => {
    const ctl = new AbortController();
    const upload = vi.fn(async (f: File) => `ast_${f.name}`);
    const link = vi.fn(async () => ctl.abort());
    expect(await sendEach([video("A.mp4"), video("B.mp4")], upload, link, ctl.signal)).toBeNull();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(link).toHaveBeenCalledTimes(1);
  });

  it("a Cancel before the copy starts copies nothing", async () => {
    m.pathOnMac.mockResolvedValue("/Users/tiny/Movies/final.mp4");
    m.importCopy.mockClear();
    const ctl = new AbortController();
    ctl.abort();
    await expect(copyIn(new File(["x"], "final.mp4"), "/Volumes/Tiny/Projects/Reel", ctl.signal, () => {})).rejects.toThrow();
    expect(m.importCopy).not.toHaveBeenCalled();
  });

  it("defaultPieceId prefers the active tab, else the first unlinked piece", () => {
    const pieces = [
      { id: "d_ad", kind: "ad" as const, title: "Ad copy", linked: true },
      { id: "d_car", kind: "carousel" as const, title: "Carousel", linked: false },
    ];
    expect(defaultPieceId(pieces, "d_ad")).toBe("d_ad");
    expect(defaultPieceId(pieces, "d_car")).toBe("d_car");
    expect(defaultPieceId(pieces, "notes_id")).toBe("d_car");
    expect(defaultPieceId(pieces)).toBe("d_car");
  });

  it("putFinal aborts immediately while waiting between 202 polls without another request", async () => {
    const { putFinal } = await import("@/lib/workshop");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ waiting: true }), { status: 202, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const ctl = new AbortController();
      const pending = putFinal("s_1", "ast_1", { docId: "d_car", signal: ctl.signal });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      ctl.abort();
      await expect(pending).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
