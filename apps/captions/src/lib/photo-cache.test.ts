import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetCard } from "@contracts/library";
import { setCurrentWorkspace } from "./current-workspace";
import { clearAccountCache, clearLocalCache } from "./local-cache";
import { localMediaUrl } from "./local-files";
import { clearPhotoCache, photoKey, readPhoto, warmPhoto } from "./photo-cache";

const card: AssetCard = {
  id: "a1", libraryId: "lib", versionId: "v2", versionN: 2, title: "Beach", kind: "image", state: "ready",
  photoPath: "/Volumes/footage/Blurred/beach.jpg", tags: [], aiTags: [],
};
const url = localMediaUrl(card.photoPath!);
const key = () => photoKey("tiny", card, url)!;
const jpeg = () => new Response("full photo", { headers: { "Content-Type": "image/jpeg" } });
const fetchFile = vi.fn(async () => jpeg());

beforeEach(() => {
  vi.stubGlobal("document", { documentElement: { dataset: { macDevice: "dev_mine", macLocalFiles: "3" } } });
  vi.stubGlobal("fetch", fetchFile.mockReset());
});
afterEach(() => {
  clearPhotoCache();
  setCurrentWorkspace(null);
  vi.unstubAllGlobals();
});

describe("full-size photos on this Mac", () => {
  it("shares the adjacent photo's read with a click and a repeat open, including after the server goes away", async () => {
    warmPhoto("tiny", card);
    const first = readPhoto(key(), url);
    expect(readPhoto(key(), url)).toBe(first);
    const blob = await first;
    expect(await blob.text()).toBe("full photo");
    expect(await readPhoto(key(), url)).toBe(blob);
    expect(fetchFile.mock.calls).toHaveLength(1);
    expect(fetchFile).toHaveBeenCalledWith(url, expect.anything());
  });

  it("isolates the current version, path, computer, account, library and workspace", () => {
    const initial = key();
    expect(photoKey("tiny", { ...card, versionId: "v3" }, url)).not.toBe(initial);
    expect(photoKey("tiny", card, localMediaUrl("/Volumes/footage/original.jpg"))).not.toBe(initial);
    expect(photoKey("other", card, url)).not.toBe(initial);
    expect(photoKey("tiny", { ...card, libraryId: "lib2" }, url)).not.toBe(initial);
    document.documentElement.dataset.macDevice = "dev_other";
    expect(key()).not.toBe(initial);
    document.documentElement.dataset.macDevice = "dev_mine";
    setCurrentWorkspace("tinyacrobatics");
    expect(key()).not.toBe(initial);
  });

  it("never fetches a server original, a video or a file for a plain browser", () => {
    warmPhoto("tiny", { ...card, kind: "video" });
    warmPhoto("tiny", { ...card, photoPath: undefined });
    warmPhoto(undefined, card);
    expect(photoKey("tiny", card, "/api/library/media/v2/source")).toBeUndefined();
    delete document.documentElement.dataset.macLocalFiles;
    warmPhoto("tiny", card);
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("drops failures, in-flight reads at sign-out and saved copies at Clear", async () => {
    fetchFile.mockResolvedValueOnce(new Response("", { status: 404 }));
    await expect(readPhoto(key(), url)).rejects.toThrow();
    const pending = readPhoto(key(), url);
    await clearLocalCache();
    await pending;
    await readPhoto(key(), url);
    clearAccountCache("tiny");
    await readPhoto(key(), url);
    expect(fetchFile).toHaveBeenCalledTimes(4);
  });

  it.each([-1, 0, 1])("only preloads photos that fit the cache (limit plus %i bytes)", async (delta) => {
    const size = 64 * 1024 * 1024 + delta;
    const asset = { ...card, bytes: size };
    fetchFile.mockResolvedValue({ ok: true, blob: async () => ({ size, type: "image/jpeg" }) } as Response);
    warmPhoto("tiny", asset);
    const k = photoKey("tiny", asset, url);
    if (k) await readPhoto(k, url, size);
    expect(!!k).toBe(delta <= 0);
    expect(fetchFile).toHaveBeenCalledTimes(delta <= 0 ? 1 : 0);
  });

  it("evicts least recently viewed photos by byte size and still opens oversized files", async () => {
    const sized = (mb: number) => ({ ok: true, blob: async () => ({ size: mb * 1024 * 1024, type: "image/jpeg" }) }) as Response;
    fetchFile.mockResolvedValue(sized(30));
    for (const k of ["a", "b", "a", "c", "a", "b"]) await readPhoto(k, url);
    expect(fetchFile).toHaveBeenCalledTimes(4);
    fetchFile.mockResolvedValue(sized(70));
    await readPhoto("huge", url);
    await readPhoto("huge", url);
    await readPhoto("b", url);
    expect(fetchFile).toHaveBeenCalledTimes(6);
  });
});
