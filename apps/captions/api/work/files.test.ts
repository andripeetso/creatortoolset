import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { WorkFile } from "../../contracts/work";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "work-files-"));
process.env.DATA_DIR = path.join(dir, "data");

const { copyHere, needsOriginal, quickPrint, resolveFiles } = await import("./files");
const { partPath, proxyPath, setCacheAccount } = await import("./cache");
setCacheAccount("tinyacrobatics"); // as a claim answer names it

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const put = (p: string, b: Buffer) => (mkdirSync(path.dirname(p), { recursive: true }), writeFileSync(p, b), p);
const payload = (n: number, seed = 1) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + seed) % 251));

/** A footage route over `data` that honours Range, and counts what it is asked. */
function server(data: Record<string, Buffer>) {
  return vi.fn(async (version: string, init: { headers: Record<string, string> }) => {
    const b = data[version];
    if (!b) return new Response("no", { status: 404 });
    const from = Number(/bytes=(\d+)-/.exec(init.headers.range ?? "")?.[1] ?? 0);
    return new Response(b.subarray(from), { status: from ? 206 : 200 });
  });
}

describe("resolveFiles", () => {
  it("takes a copy already here (index path, fingerprint under the folders, the cache) before downloading only what is left", async () => {
    const a = put(path.join(dir, "disk", "a.mov"), payload(10));
    const bBytes = payload(3 * (1 << 20) + 5, 3);
    const b = put(path.join(dir, "nas", "deep", "b.mov"), bBytes);
    put(proxyPath("vc"), payload(7));
    const d = payload(20, 9);
    const get = server({ vd: d });
    const files: WorkFile[] = [
      { id: "va", title: "a.mov", bytes: 10, path: a, proxy: { bytes: 4 } },
      { id: "vb", title: "b.mov", bytes: bBytes.length, path: path.join(dir, "old", "b.mov"), quick: (await quickPrint(b))!, proxy: { bytes: 4 } },
      { id: "vc", title: "c.mov", bytes: 999, proxy: { bytes: 7 } },
      { id: "vd", title: "d.mov", bytes: 999, proxy: { bytes: 20 } },
    ];
    const seen: number[] = [];
    const out = await resolveFiles({ files }, { folders: [path.join(dir, "nas")], get, signal: new AbortController().signal, progress: (p) => seen.push(p.done) });
    expect(out).toEqual({ va: a, vb: b, vc: proxyPath("vc"), vd: proxyPath("vd") });
    expect(get.mock.calls.map((c) => c[0])).toEqual(["vd"]);
    expect(readFileSync(proxyPath("vd"))).toEqual(d);
    expect(seen.at(-1)).toBe(20);
    // found again by where it was last found
    expect(JSON.parse(readFileSync(path.join(dir, "data", "found.json"), "utf8"))).toEqual({ vb: b });
  });

  it("the path the server gives is not the file when its bytes differ at the same size", async () => {
    const real = payload(3 * (1 << 20), 4);
    const other = put(path.join(dir, "share", "same-size.mov"), payload(3 * (1 << 20), 5));
    const f: WorkFile = { id: "vq", title: "same-size.mov", bytes: real.length, path: other, quick: (await quickPrint(put(path.join(dir, "real", "q.mov"), real)))! };
    expect(await copyHere(f, [])).toBeNull();
    expect(await copyHere({ ...f, quick: (await quickPrint(other))! }, [])).toBe(other);
  });

  it("never asks for an original: a step that needs one it doesn't have fails with one line, before any download", async () => {
    put(proxyPath("ve"), payload(5));
    const get = server({ vf: payload(9) });
    const files: WorkFile[] = [
      { id: "vf", title: "f.mov", bytes: 99, proxy: { bytes: 9 } },
      { id: "ve", title: "e.mov", bytes: 99, path: path.join(dir, "gone.mov"), proxy: { bytes: 5 }, original: true },
    ];
    await expect(resolveFiles({ files }, { folders: [], get, signal: new AbortController().signal })).rejects.toThrow(needsOriginal("e.mov"));
    expect(get).not.toHaveBeenCalled();
  });

  it("resumes a .part with Range", async () => {
    const full = payload(16, 5);
    put(partPath("vr"), full.subarray(0, 6));
    const get = server({ vr: full });
    const out = await resolveFiles({ files: [{ id: "vr", title: "r.mov", bytes: 99, proxy: { bytes: 16 } }] }, { folders: [], get, signal: new AbortController().signal });
    expect(get.mock.calls[0]![1].headers.range).toBe("bytes=6-");
    expect(readFileSync(out.vr!)).toEqual(full);
    expect(existsSync(partPath("vr"))).toBe(false);
  });

  it("Cancel stops a download at once and keeps the .part for the next try", async () => {
    const full = payload(12, 2);
    const ctl = new AbortController();
    // the server sends 4 bytes, then nothing more
    const get = vi.fn(async () => new Response(new ReadableStream({ start: (c) => c.enqueue(full.subarray(0, 4)) }), { status: 200 }));
    const file: WorkFile = { id: "vx", title: "x.mov", bytes: 99, proxy: { bytes: 12 } };
    const run = resolveFiles({ files: [file] }, { folders: [], get, signal: ctl.signal, progress: (p) => p.done >= 4 && ctl.abort() });
    await expect(run).rejects.toThrow();
    expect(readFileSync(partPath("vx"))).toEqual(full.subarray(0, 4));
    expect(existsSync(proxyPath("vx"))).toBe(false);
    const again = server({ vx: full });
    await resolveFiles({ files: [file] }, { folders: [], get: again, signal: new AbortController().signal });
    expect(again.mock.calls[0]![1].headers.range).toBe("bytes=4-");
    expect(readFileSync(proxyPath("vx"))).toEqual(full);
  });

  it("reports a missing local-only file plainly without blaming the server for having no proxy", async () => {
    const get = server({});
    const missing: WorkFile = { id: "vlocal", title: "DJI_0236", bytes: 99, path: path.join(dir, "missing.mov") };
    await expect(resolveFiles({ files: [missing] }, { folders: [], get, signal: new AbortController().signal })).rejects.toThrow("DJI_0236 is not on this computer");
    await expect(resolveFiles({ files: [missing] }, { folders: [], get, signal: new AbortController().signal })).rejects.not.toThrow(/server.*proxy/i);
  });

  it("reuses a completed transfer only after checking its full contents and skipping links", async () => {
    const { keepIn } = await import("./files");
    const { sha256File } = await import("../lib/uploads");
    const src = put(path.join(dir, "new.mov"), payload(100, 2));
    const sha = await sha256File(src);
    const dest = path.join(dir, "transfer");
    put(path.join(dest, "clip.mov"), payload(100, 1));
    symlinkSync(src, path.join(dest, "clip-2.mov"));
    const saved = await keepIn(dest, "clip.mov", src, sha);
    expect(saved).toBe(path.join(dest, "clip-3.mov"));
    expect(await keepIn(dest, "clip.mov", src, sha)).toBe(saved);
    expect(readFileSync(path.join(dest, "clip.mov"))).toEqual(payload(100, 1));
    expect(existsSync(path.join(dest, "clip-4.mov"))).toBe(false);
  });

  it("keepIn strips path traversal segments and rejects dot names", async () => {
    const { keepIn } = await import("./files");
    const src = put(path.join(dir, "keep-src", "clip.mp4"), payload(8));
    const dest = path.join(dir, "keep-dest");
    const kept = await keepIn(dest, "../../escape.mp4", src);
    expect(path.dirname(kept)).toBe(path.resolve(dest));
    expect(path.basename(kept)).toBe("escape.mp4");
    await expect(keepIn(dest, "..", src)).rejects.toThrow("Invalid filename");
    await expect(keepIn(dest, ".", src)).rejects.toThrow("Invalid filename");
  });

  it("copyHere tries every candidate in f.paths even when quick fingerprint is absent", async () => {
    const { copyHere } = await import("./files");
    const data = payload(64, 5);
    const second = put(path.join(dir, "mounted-copy", "clip.mov"), data);
    const stale = path.join(dir, "unmounted", "clip.mov");
    const file: WorkFile = { id: "vpaths", title: "clip.mov", bytes: data.length, path: stale, paths: [stale, second] };
    expect(await copyHere(file, [])).toBe(second);
  });

  it("resolveFiles reuses an offline-cached original (<version>.original) before downloading or failing original-only steps", async () => {
    const { originalPath } = await import("./cache");
    const data = payload(128, 9);
    put(originalPath("vorig"), data);
    const get = server({ vorig: payload(32, 1) });
    const file: WorkFile = { id: "vorig", title: "master.mov", bytes: data.length, proxy: { bytes: 32 }, original: true };
    const resolved = await resolveFiles({ files: [file] }, { folders: [], get, signal: new AbortController().signal });
    expect(resolved.vorig).toBe(originalPath("vorig"));
    expect(get).not.toHaveBeenCalled();
  });
});
