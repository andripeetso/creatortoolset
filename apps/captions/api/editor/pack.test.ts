import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "ct-pack-test-"));
process.env.APP_SECRET = "pack-test-secret";
process.env.CT_SERVER = "mac";

const { appendRejectedNote, buildEditPack, packDirOf } = await import("./pack");
const { createEdit, saveEdit } = await import("./store");
const { libraryDb } = await import("../library/db");
const { ensureLibrary } = await import("../library/access");

describe("Edit Workspace Pack (load by path)", () => {
  it("materializes brief, footage with localPath, full transcripts, progress.md, and deduplicated rejected.md", async () => {
    const libId = await ensureLibrary("alex");
    expect(libId).toBeTruthy();
    const db = libraryDb();
    const now = Date.now();
    const clipPath = path.join(process.env.DATA_DIR!, "clip1.mp4");
    writeFileSync(clipPath, "fake-mp4");
    db.prepare(
      "INSERT INTO assets (id, library_id, title, kind, roll, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("a1", libId!, "Intro Take", "video", "a", now, "alex");
    db.prepare(
      "INSERT INTO asset_versions (id, asset_id, n, sha256, source_key, source_path, state, probe, bytes, created_at, created_by) VALUES (?, ?, 1, ?, ?, ?, 'ready', ?, 1024, ?, ?)",
    ).run(
      "v1_src",
      "a1",
      "sha_v1_src",
      "k1",
      clipPath,
      JSON.stringify({ duration: 12.5, width: 1080, height: 1920, fps: 30, vcodec: "h264", acodec: "aac" }),
      now,
      "alex",
    );
    db.prepare("UPDATE assets SET current_version_id = ? WHERE id = ?").run("v1_src", "a1");
    db.prepare("INSERT INTO transcripts (version_id, provider, language, text, segments, words, created_at) VALUES (?, 'local', 'en', ?, ?, ?, ?)").run(
      "v1_src",
      "Hello world from Creator Toolset",
      JSON.stringify([{ start: 0, end: 2.1, text: "Hello world from Creator Toolset" }]),
      JSON.stringify([{ text: "Hello", start: 0, end: 0.4 }, { text: "world", start: 0.5, end: 1.0 }]),
      now,
    );

    const edit = await createEdit("alex", {
      name: "Demo Cut",
      brief: "Tight energetic intro",
      sources: ["v1_src"],
      mode: "agent",
    });
    expect(edit).not.toBeNull();
    await saveEdit(edit!);

    const pack = buildEditPack(edit!.id);
    expect(pack).not.toBeNull();
    expect(pack!.packDir).toBe(packDirOf(edit!.id));
    expect(pack!.clipCount).toBe(1);
    expect(pack!.transcriptCount).toBe(1);
    expect(existsSync(pack!.files.brief)).toBe(true);
    expect(existsSync(pack!.files.footage)).toBe(true);
    expect(existsSync(pack!.files.progress)).toBe(true);
    expect(existsSync(pack!.files.rejected)).toBe(true);

    const footage = JSON.parse(readFileSync(pack!.files.footage, "utf-8")) as {
      clips: Array<{ versionId: string; localPath?: string; transcriptFile?: string; wordCount?: number }>;
    };
    expect(footage.clips[0]?.versionId).toBe("v1_src");
    expect(footage.clips[0]?.localPath).toBe(clipPath);
    expect(footage.clips[0]?.wordCount).toBe(2);
    expect(footage.clips[0]?.transcriptFile && existsSync(footage.clips[0].transcriptFile)).toBe(true);

    // appendRejectedNote deduplicates identical entries while preserving prior lines
    appendRejectedNote(edit!.id, "v1 rejected: slow intro");
    appendRejectedNote(edit!.id, "v1 rejected: slow intro");
    const rejText = readFileSync(pack!.files.rejected, "utf-8");
    expect(rejText.split("v1 rejected: slow intro").length - 1).toBe(1);

    // Rebuilding pack preserves custom progress.md notes
    mkdirSync(pack!.packDir, { recursive: true });
    writeFileSync(pack!.files.progress, "# Progress\n- Tried custom LUT\n", "utf-8");
    buildEditPack(edit!.id);
    expect(readFileSync(pack!.files.progress, "utf-8")).toContain("Tried custom LUT");
  });
});
