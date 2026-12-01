import { afterEach, describe, expect, it, vi } from "vitest";
import { addVideo, cancelUpload, droppedByPath, droppedFiles, EMPTY_DRAFT, filesPending, isPicture, MAX_PASTED, readContextFile, removeUpload, startUploads, type Upload } from "./draft";

const file = (name: string) => ({ isFile: true, isDirectory: false, name, file: (ok: (f: File) => void) => ok(new File(["x"], name)) });
// a folder whose reader hands its entries over in batches of two, then an empty one
const dir = (name: string, inside: unknown[]) => ({
  isFile: false,
  isDirectory: true,
  name,
  createReader: () => {
    let i = 0;
    return { readEntries: (ok: (b: unknown[]) => void) => ok(inside.slice(i, (i += 2))) };
  },
});
const drop = (entries: unknown[], files: File[] = []) => ({ items: entries.map((e) => ({ webkitGetAsEntry: () => e })), files }) as unknown as DataTransfer;

describe("droppedFiles", () => {
  it("opens a dropped folder and its folders into their files, in name order, skipping hidden ones", async () => {
    const got = await droppedFiles(drop([dir("Shoot", [file("clip 10.mov"), file(".DS_Store"), file("clip 2.mov"), dir("More", [file("clip 1.mp4")])])]));
    expect(got.folder).toBe(true);
    expect(got.files.map((f) => f.name)).toEqual(["clip 1.mp4", "clip 2.mov", "clip 10.mov"]);
  });

  it("keeps plain files as the drop gave them", async () => {
    const f = new File(["x"], "a.mov");
    expect(await droppedFiles(drop([file("a.mov")], [f]))).toEqual({ files: [f], folder: false, folders: [], paths: new Map() });
  });

  it("in the Mac app a loose file carries its path, matched by a name only one dropped item has", async () => {
    const [a, b] = [new File(["x"], "walkthru-1.mp4"), new File(["x"], "take.mov")];
    const got = await droppedFiles(drop([file("walkthru-1.mp4"), file("take.mov")], [a, b]), async () => [
      { path: "/Users/you/Movies/walkthru-1.mp4", folder: false },
      { path: "/Users/you/A/take.mov", folder: false },
      { path: "/Users/you/B/take.mov", folder: false },
    ]);
    expect(got.paths.get(a)).toBe("/Users/you/Movies/walkthru-1.mp4");
    expect(got.paths.has(b)).toBe(false);
  });

  it("in the Mac app a folder comes as its path and is not read; the loose files beside it still are", async () => {
    const got = await droppedFiles(drop([dir("Shoot", [file("clip.mov")]), file("notes.mov")]), async () => [{ path: "/Users/you/Movies/Shoot", folder: true }, { path: "/Users/you/Movies/notes.mov", folder: false }]);
    expect(got).toMatchObject({ folder: false, folders: ["/Users/you/Movies/Shoot"] });
    expect(got.files.map((f) => f.name)).toEqual(["notes.mov"]);
    expect([...got.paths.values()]).toEqual(["/Users/you/Movies/notes.mov"]);
  });
});

describe("filesPending", () => {
  const withFile = (f: Record<string, unknown>) => ({ ...EMPTY_DRAFT, files: [{ key: "k", name: "a.mov", size: 1, pct: 10, ...f }] });
  it("lets a message go once its video's upload is made, before the video is all in", () => {
    // not sent yet: Send is what uploads it
    expect(filesPending(withFile({ file: new File(["x"], "a.mov") }))).toBe(false);
    // its upload started on Send, not made yet
    expect(filesPending(withFile({}))).toBe(true);
    expect(filesPending(withFile({ id: "u1" }))).toBe(false);
    expect(filesPending(withFile({ id: "u1", error: "Network" }))).toBe(true);
    // dropped in the Mac app: its path is all it needs
    expect(filesPending(withFile({ path: "/Users/you/a.mov", done: true }))).toBe(false);
  });
});

describe("a video in the box", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("dropped in the Mac app is kept by its path and sends nothing", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const f = new File(["x"], "walkthru-1.mp4");
    const patch = vi.fn();
    addVideo(f, "/Users/you/Movies/walkthru-1.mp4", patch);
    expect(patch).toHaveBeenCalledWith({ path: "/Users/you/Movies/walkthru-1.mp4", pct: 100, done: true });
    expect(droppedByPath.get("/Users/you/Movies/walkthru-1.mp4")).toBe(f);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("added in a browser is kept in memory and sends nothing; its X before Send sends nothing either", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const f = new File(["x"], "take.mov");
    const patch = vi.fn();
    addVideo(f, undefined, patch);
    expect(patch).toHaveBeenCalledWith({ file: f });
    const uploads = new Map<string, Upload>();
    removeUpload({ key: "k", name: "take.mov", size: 1, pct: 0, file: f }, uploads);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uploads on Send, once per chip, and a path chip never", async () => {
    const fetch = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetch);
    const f = new File(["x"], "take.mov");
    const draft = { ...EMPTY_DRAFT, files: [{ key: "k", name: "take.mov", size: 1, pct: 0, file: f }, { key: "p", name: "a.mov", size: 1, pct: 100, path: "/Users/you/a.mov" }] };
    const uploads = new Map<string, Upload>();
    const patches: unknown[] = [];
    startUploads(draft, uploads, (key) => (p) => patches.push([key, p]));
    startUploads(draft, uploads, () => () => {});
    await new Promise((r) => setTimeout(r, 0));
    expect([...uploads.keys()]).toEqual(["k"]);
    expect(patches).toEqual([["k", { file: undefined }]]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]).toMatchObject(["/api/assistant/files", { method: "POST" }]);
    uploads.get("k")!.ctl.abort();
  });

  it("its X aborts the upload and deletes the server copy", () => {
    const fetch = vi.fn(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", fetch);
    const u = { ctl: new AbortController(), id: "0b6a2f4e-1d2c-4e5f-8a9b-0c1d2e3f4a5b" };
    cancelUpload(u);
    expect(u.ctl.signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledWith("/api/assistant/files/0b6a2f4e-1d2c-4e5f-8a9b-0c1d2e3f4a5b", { method: "DELETE" });
  });
});

describe("readContextFile", () => {
  it("reads Markdown, SVG, extensionless UTF-8 text, and UTF-16 text files", async () => {
    const md = new File(["# Notes\n- Idea one"], "brief.md", { type: "text/markdown" });
    expect(await readContextFile(md, 6)).toEqual({ kind: "text", name: "brief.md", text: "# Notes\n- Idea one" });

    const svg = new File(['<svg><text>Hi</text></svg>'], "diagram.svg", { type: "image/svg+xml" });
    expect(isPicture(svg)).toBe(false);
    expect(await readContextFile(svg, 6)).toEqual({ kind: "text", name: "diagram.svg", text: "<svg><text>Hi</text></svg>" });

    const readme = new File(["Run pnpm dev to start."], "README");
    expect(await readContextFile(readme, 6)).toEqual({ kind: "text", name: "README", text: "Run pnpm dev to start." });

    // UTF-16LE with BOM ("Hi")
    const utf16 = new File([new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00])], "export.txt", { type: "text/plain" });
    expect(await readContextFile(utf16, 6)).toEqual({ kind: "text", name: "export.txt", text: "Hi" });
  });

  it("refuses binary files as unsupported and reports empty or oversized text files", async () => {
    const bin = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff])], "archive.zip", { type: "application/zip" });
    expect(await readContextFile(bin, 6)).toEqual({ kind: "unsupported" });

    await expect(readContextFile(new File([""], "empty.md", { type: "text/markdown" }), 6)).rejects.toThrow(/empty/);
    await expect(readContextFile(new File(["a".repeat(MAX_PASTED * 4 + 10)], "huge.txt", { type: "text/plain" }), 6)).rejects.toThrow(/too long/);
    // unknown-extension huge binary is still classified unsupported rather than "too long"
    const bigBin = new File([new Uint8Array(MAX_PASTED * 4 + 10)], "disk.dmg");
    expect(await readContextFile(bigBin, 6)).toEqual({ kind: "unsupported" });
  });

  it("extracts text from PDFs and falls back to page images for scanned PDFs", async () => {
    const pdfText = vi.fn<() => Promise<string>>();
    const pdfPages = vi.fn<() => Promise<string[]>>();
    vi.doMock("@/lib/pdf-text", () => ({
      pdfText,
      pdfPages,
      onlyPageMarks: (t: string) => !t.replace(/\[page \d+\]/g, "").trim(),
    }));
    const pdf = new File(["%PDF-1.4"], "brief.pdf", { type: "application/pdf" });
    pdfText.mockResolvedValueOnce("[page 1]\nHello from PDF");
    expect(await readContextFile(pdf, 4)).toEqual({ kind: "text", name: "brief.pdf", text: "[page 1]\nHello from PDF" });

    pdfText.mockResolvedValueOnce("[page 1]\n");
    pdfPages.mockResolvedValueOnce(["AAAA", "BBBB"]);
    expect(await readContextFile(pdf, 4)).toEqual({
      kind: "images",
      images: [
        { name: "brief p1.jpg", type: "image/jpeg", data: "AAAA" },
        { name: "brief p2.jpg", type: "image/jpeg", data: "BBBB" },
      ],
    });
    expect(pdfPages).toHaveBeenCalledWith(pdf, 4);

    pdfText.mockResolvedValueOnce("[page 1]\n");
    await expect(readContextFile(pdf, 0)).rejects.toThrow(/up to 6 pictures/);
    vi.doUnmock("@/lib/pdf-text");
  });
});

