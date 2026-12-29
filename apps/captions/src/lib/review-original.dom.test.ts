// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localMediaUrl } from "./local-files";
import { quickPrint } from "./onMac";
import { playFrom } from "./play-here";
import { uploadReviewFile, type ReviewVersion } from "./review";
import { captureReviewFiles, rememberOriginal, reviewOriginal } from "./review-original";
import { chunkedUpload } from "./uploads";

vi.mock("./uploads", async (original) => ({
  ...(await original<typeof import("./uploads")>()), chunkedUpload: vi.fn(),
}));

const path = "/Volumes/Footage/Cut.mp4";
const file = new File(["abcd"], "Cut.mp4");
const version = { versionId: "cut", bytes: 4, name: file.name } as ReviewVersion;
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
  const local = reviewOriginal({ ...version, n: 3 });
  expect(local).toEqual({ path, bytes: 4, quick: await quickPrint(file) });
  expect(reviewOriginal({ ...version, versionId: undefined })).toBeUndefined();
  expect(reviewOriginal({ ...version, versionId: "other" })).toBeUndefined();
  const check = { said: async () => ({ states: { [path]: "here" as const }, disks: {} }), serves: async () => true, onFallback: vi.fn() };
  postMessage.mockResolvedValueOnce({ prints: { [path]: await quickPrint(file) } });
  expect(await playFrom("/play", local, check)).toBe(localMediaUrl(path));
  postMessage.mockResolvedValueOnce({ prints: { [path]: await quickPrint(new Blob(["abce"])) } });
  expect(await playFrom("/play", local, check)).toBe("/play");
});

it("rejects a different local file of the same size for an existing version", async () => {
  postMessage.mockResolvedValueOnce({ files: [{ name: file.name, path, size: 4 }] });
  captureReviewFiles([file]);
  expect(await rememberOriginal(file, { ...version, quick: await quickPrint(new Blob(["abce"])) })).toBeUndefined();
  expect(reviewOriginal(version)).toBeUndefined();
});
