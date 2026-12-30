// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localMediaUrl } from "./local-files";
import { playFrom } from "./play-here";
import { uploadReviewFile, type ReviewVersion } from "./review";
import { captureReviewFiles, reconnectOriginal, reviewOriginal } from "./review-original";
import { chunkedUpload } from "./uploads";

vi.mock("./uploads", async (original) => ({
  ...(await original<typeof import("./uploads")>()), chunkedUpload: vi.fn(),
}));

const path = "/Volumes/Footage/Cut.mp4";
const file = new File(["abcd"], "Cut.mp4");
const version = { versionId: "cut", sha256: "original", bytes: 4, name: file.name } as ReviewVersion;
const postMessage = vi.fn();

beforeEach(() => {
  Object.assign(document.documentElement.dataset, { macLocalFiles: "3", macImport: "1" });
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k), setItem: (k: string, v: string) => store.set(k, v) });
  vi.stubGlobal("webkit", { messageHandlers: { thisMac: { postMessage } } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.macLocalFiles;
  delete document.documentElement.dataset.macImport;
  postMessage.mockReset();
});

it.each([false, true])("uses the uploaded original after the next selection and stack move (drop %s)", async (drop) => {
  postMessage.mockResolvedValueOnce(drop ? { items: [{ path, folder: false }] } : { files: [{ name: file.name, path, size: 4 }] });
  captureReviewFiles([file], drop);
  expect(postMessage).toHaveBeenCalledWith(drop ? "dropped" : "picked");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: "chunked" })));
  vi.mocked(chunkedUpload).mockResolvedValueOnce({ versions: [version] });
  await uploadReviewFile(file, () => {});
  expect(reviewOriginal({ ...version, sha256: undefined })).toBeUndefined();
  const local = reviewOriginal({ ...version, n: 3 });
  expect(local).toEqual({ path, bytes: 4, sha256: version.sha256 });
  expect(reviewOriginal({ ...version, versionId: undefined })).toBeUndefined();
  expect(reviewOriginal({ ...version, versionId: "other" })).toBeUndefined();
  const check = { said: async () => ({ states: { [path]: "here" as const }, disks: {} }), serves: async () => true, onFallback: vi.fn() };
  postMessage.mockResolvedValueOnce({ hashes: { [path]: version.sha256 } });
  expect(await playFrom("/play", local, check)).toBe(localMediaUrl(path));
  postMessage.mockResolvedValueOnce({ hashes: { [path]: "other" } });
  expect(await playFrom("/play", local, check)).toBe("/play");
});

it("remembers a verified replacement path and retries it on each explicit selection", async () => {
  const moved = { ...version, local: "/Volumes/Old/Cut.mp4" };
  const pick = () => {
    postMessage.mockResolvedValueOnce({ files: [{ name: file.name, path, size: 4 }] });
    postMessage.mockResolvedValueOnce({ hashes: { [path]: version.sha256 } });
    return reconnectOriginal(file, moved);
  };
  const first = await pick();
  expect(first?.path).toBe(path);
  expect(reviewOriginal(moved)).toEqual({ path, bytes: 4, sha256: version.sha256 });
  expect((await pick())?.selection).not.toEqual(first?.selection);
});

it("rejects a different local file of the same size for an existing version", async () => {
  postMessage.mockResolvedValueOnce({ files: [{ name: file.name, path, size: 4 }] });
  postMessage.mockResolvedValueOnce({ hashes: { [path]: "other" } });
  expect(await reconnectOriginal(file, version)).toBeUndefined();
  expect(reviewOriginal(version)).toBeUndefined();
});

it("uses the compatible playback copy when Review converted the upload", async () => {
  const converted = { ...version, playBytes: 3, local: path };
  expect(await reconnectOriginal(file, converted)).toBeUndefined();
  expect(reviewOriginal(converted)).toBeUndefined();
  expect(postMessage).not.toHaveBeenCalled();
});
