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
      targetS: 12,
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

    // When a draft exists, buildEditPack defaults to the newest draft and writes timeline.json + timeline-words.json
    const { saveDraft } = await import("./store");
    const { packContent } = await import("./pack");
    await saveDraft(edit!.id, "v1", {
      timeline: {
        name: "Demo Cut",
        fps: 30,
        width: 1080,
        height: 1920,
        sources: {
          v1_src: {
            name: "clip1.mp4",
            versionId: "v1_src",
            localPath: "/Users/alex/private/clip1.mp4",
            file_path: "/tmp/cache/clip1.mp4",
            fps: 30,
            tc: 0,
            dur: 375,
            w: 1080,
            h: 1920,
          } as unknown as import("../../contracts/editor").TimelineSource,
        },
        tracks: {
          V1: { name: "Speaker", items: [{ src: "v1_src", rec: 0, len: 60, in: 0 }] },
          V2: { name: "B-roll", items: [] },
          A1: { name: "Voice", items: [{ src: "v1_src", rec: 0, len: 60, in: 0 }] },
          A2: { name: "Music", items: [] },
          A3: { name: "SFX", items: [] },
        },
        markers: [{ rec: 0, name: "Hook", color: "BLUE", note: "Open strong" }],
      },
      notes: ["initial cut"],
    });

    const withDraft = buildEditPack(edit!.id);
    expect(withDraft?.version).toBe("v1");
    expect(withDraft?.runtime).toEqual({ duration_s: 2, target_s: 12, difference_s: -10 });
    expect(withDraft?.speechEdges?.ending?.last_words).toBe("Hello world");
    expect(withDraft?.files.timeline && existsSync(withDraft.files.timeline)).toBe(true);
    expect(withDraft?.files.timelineWords && existsSync(withDraft.files.timelineWords)).toBe(true);
    expect(withDraft?.timelineWordCount).toBe(2);

    const tlJson = JSON.parse(readFileSync(withDraft!.files.timeline!, "utf-8")) as { version: string; durationS: number; timeline: { markers: unknown[] } };
    expect(tlJson.version).toBe("v1");
    expect(tlJson.durationS).toBe(2);
    expect(tlJson.timeline.markers).toHaveLength(1);

    const twJson = JSON.parse(readFileSync(withDraft!.files.timelineWords!, "utf-8")) as { wordCount: number; words: Array<{ w: string; at: number; end: number }> };
    expect(twJson.wordCount).toBe(2);
    expect(twJson.words.map((w) => w.w)).toEqual(["Hello", "world"]);

    const remoteOwner = packContent(withDraft!, "alex") as {
      timeline?: { version: string; timeline: { sources: Record<string, Record<string, unknown>> } };
      timelineWords?: { wordCount: number };
    };
    expect(remoteOwner.timeline?.version).toBe("v1");
    expect(remoteOwner.timeline?.timeline.sources.v1_src?.localPath).toBe("/Users/alex/private/clip1.mp4");
    expect(remoteOwner.timeline?.timeline.sources.v1_src?.file_path).toBeUndefined();
    expect(remoteOwner.timelineWords?.wordCount).toBe(2);

    // Non-owner teammates must never receive the owner's localPath or cache paths in inline or on-demand timeline payloads
    const remoteTeammate = packContent(withDraft!, "teammate") as {
      timeline?: { timeline: { sources: Record<string, Record<string, unknown>> } };
    };
    expect(remoteTeammate.timeline?.timeline.sources.v1_src?.localPath).toBeUndefined();
    expect(remoteTeammate.timeline?.timeline.sources.v1_src?.file_path).toBeUndefined();
    const onDemandTl = packContent(withDraft!, "teammate", "timeline") as {
      timeline: { sources: Record<string, Record<string, unknown>> };
    } | null;
    expect(onDemandTl?.timeline.sources.v1_src?.localPath).toBeUndefined();
    expect(onDemandTl?.timeline.sources.v1_src?.file_path).toBeUndefined();

    const onDemandWords = packContent(withDraft!, "alex", "timeline-words") as { wordCount: number } | null;
    expect(onDemandWords?.wordCount).toBe(2);

    const { editingComputer } = await import("../library/places");
    const away = editingComputer.run("another-computer", () => packContent(withDraft!, "alex", "timeline")) as typeof onDemandTl;
    expect(away?.timeline.sources.v1_src?.localPath).toBeUndefined();
    const { readDraft } = await import("./store");
    await saveDraft(edit!.id, "v2", readDraft(edit!.id, "v1")!);
    expect(buildEditPack(edit!.id, "v2")?.otherDrafts).toMatchObject({
      versions: ["v1"], reuse: { voice: { screen_s: 2 }, pictures: { screen_s: 2 } },
    });
    const single = buildEditPack(edit!.id, "v2", { compareDrafts: false })!;
    expect(single.otherDrafts).toBeUndefined();
    const shifted = readDraft(edit!.id, "v2")!;
    const tl = shifted.timeline;
    tl.sources.extra = { ...tl.sources.v1_src!, versionId: "extra" };
    tl.tracks.V2.items.push({ src: "extra", rec: 0, in: 0, len: 60, pan: 540, zoom: 1 });
    tl.tracks.A2.items.push({ src: "v1_src", rec: 0, in: 0, len: 360, enabled: false });
    await saveDraft(edit!.id, "v2", shifted);
    expect(buildEditPack(edit!.id, "v2")).toMatchObject({
      runtime: { duration_s: 2 }, otherDrafts: { reuse: { pictures: { screen_s: 2 } } },
    });
    expect(packContent(single, "alex", "v1_src")).toMatchObject({ versionId: "v1_src", words: [{ text: "Hello" }, { text: "world" }] });
    expect(packContent(single, "alex", "unknown")).toBeNull();
  });

  it("preserves human corrections from earlier filed cuts and attributes a decision to the right version", async () => {
    const { saveStep, saveFiled } = await import("./store");
    const { randomUUID } = await import("node:crypto");
    const edit = await createEdit("alex", { name: "History", brief: "New takes", sources: ["v1_src"], mode: "agent" });
    await saveEdit(edit!);
    const assetId = randomUUID();
    const dir = path.join(process.env.DATA_DIR!, "review", assetId);
    mkdirSync(dir, { recursive: true });
    await saveStep(edit!.id, "review", { v1: { assetId, n: 3 } });
    await saveFiled(edit!.id, assetId, 1, { variant: "v1", timeline: {} as import("../../contracts/editor").Timeline });
    writeFileSync(path.join(dir, "meta.json"), JSON.stringify({
      versions: [1, 2, 3].map(n => ({ n, createdAt: n })), approval: { of: 3, status: "needs_review" },
      approvals: [{ stage: "internal", version: 1, status: "rejected", by: "alex", at: new Date(1).toISOString() }],
    }));
    writeFileSync(path.join(dir, "comments.json"), JSON.stringify([
      { version: 1, text: "Remove the outline" }, { version: 1, ai: true, text: "Keep it" },
      { version: 2, text: "Another edit" }, { version: 3, text: "Fix the ending" },
    ]));
    const pack = buildEditPack(edit!.id)!;
    const notes = JSON.parse(readFileSync(pack.files.reviewNotes, "utf8"));
    expect(notes.reviews).toMatchObject([
      { current: false, approval: "rejected", comments: [{ text: "Remove the outline" }] },
      { current: true, comments: [{ text: "Fix the ending" }] },
    ]);
    expect(notes.reviews[1].approval).toBe("needs_review");
    expect(pack.rejectedCount).toBe(1);
    expect(pack.openCommentCount).toBe(1);
  });

  it("reports near-static holds in runRenderCheck advisory notes without failing ok", async () => {
    const { execFileSync } = await import("node:child_process");
    const { ffmpegCommand } = await import("../ffmpeg-runtime");
    const { runRenderCheck } = await import("./pack");
    const clip = path.join(process.env.DATA_DIR!, "slow-zoom.mp4");
    // 2.6s slow zoompan over a smooth gradient: near-static (not frozen), with clean -16 LUFS tone
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=gray:s=320x240:r=1:d=1,geq=lum='60+X/3+Y/3':cb=128:cr=128",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2.6,volume=2",
      "-filter_complex", "[0:v]zoompan=z='1+0.001*on':d=65:s=320x240:fps=25[v]",
      "-map", "[v]", "-map", "1:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
      clip,
    ]);
    const qc = await runRenderCheck(clip);
    expect(qc.pictures?.still.length).toBeGreaterThan(0);
    expect(qc.pictures?.still[0]?.kind).toBe("near_static");
    expect(qc.notes?.some((n) => n.includes("near_static"))).toBe(true);
    expect(qc.ok, JSON.stringify(qc.issues)).toBe(true);
  });
});
