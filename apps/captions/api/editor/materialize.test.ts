import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ClosedManifest } from "../../contracts/closed-manifest";
import type { Timeline } from "../../contracts/editor";
import type { MaterializedItem } from "./materialize";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-materialize-"));
process.env.APP_SECRET = "editor-materialize-secret";
process.env.PUBLIC_ORIGIN = "https://mat.example";

const { createUser } = await import("../users");
const app = (await import("../boot")).default;
const { libraryDb } = await import("../library/db");
const { homeOf } = await import("../library/access");
const { writeWorkPrefs } = await import("../work-prefs");
const { addVersion, readMeta } = await import("../review");
const { BACKGROUND_KINDS, runEnded } = await import("./ended");
const { nextFor, nextKinds } = await import("./engine");
const {
  decomposeManifestToTimeline,
  enqueueMaterialize,
  getMaterializeStatus,
  materializeStep,
  verifyMaterializeParity,
} = await import("./materialize");
const { createEdit, editDir, readDraft, readStep, saveDraft, saveStep } = await import("./store");
const {
  draftManifestPath,
  fileSymbolicReviewMap,
  readClosedManifest,
  reviewManifestPath,
  writeClosedManifest,
} = await import("./symbolic");
const { emptyTracks } = await import("./timeline");
const { cancelPendingMaterialize, tick } = await import("./worker");
const { annotationsOf, handle, listToolsForSession, pluginToolsOf } = await import("../mcp");

createUser("mira", "password1");
createUser("alex", "password1");

const FIXTURE_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-mat-media-"));
const MASTER_VIDEO_AUDIO = path.join(FIXTURE_DIR, "master-va.mp4");
const MASTER_VIDEO_ONLY = path.join(FIXTURE_DIR, "master-vonly.mp4");
const VOICE_WAV = path.join(FIXTURE_DIR, "voice-a1.wav");
const MUSIC_WAV = path.join(FIXTURE_DIR, "music-a2.wav");
const ALPHA_CARD_WEBM = path.join(FIXTURE_DIR, "alpha-card.webm");

// Generate fast, tiny real FFmpeg media fixtures once for the suite
execFileSync(
  "ffmpeg",
  [
    "-y",
    "-f", "lavfi", "-i", "color=c=#224466:s=160x284:r=25:d=10",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10",
    "-filter:a", "volume=-16dB",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "96k",
    MASTER_VIDEO_AUDIO,
  ],
  { stdio: "pipe" },
);
execFileSync(
  "ffmpeg",
  [
    "-y",
    "-f", "lavfi", "-i", "color=c=#224466:s=160x284:r=25:d=10",
    "-an",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    MASTER_VIDEO_ONLY,
  ],
  { stdio: "pipe" },
);
execFileSync(
  "ffmpeg",
  [
    "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
    "-filter:a", "volume=-16dB",
    "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
    VOICE_WAV,
  ],
  { stdio: "pipe" },
);
execFileSync(
  "ffmpeg",
  [
    "-y",
    "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=10",
    "-filter:a", "volume=-34dB",
    "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
    MUSIC_WAV,
  ],
  { stdio: "pipe" },
);
execFileSync(
  "ffmpeg",
  [
    "-y",
    "-f", "lavfi", "-i", "color=c=0x00ff00@0.5:s=160x284:r=25:d=3,format=yuva420p",
    "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-auto-alt-ref", "0",
    ALPHA_CARD_WEBM,
  ],
  { stdio: "pipe" },
);

const cookieOf = async (username: string): Promise<string> => {
  const r = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "password1" }),
  });
  return r.headers.get("set-cookie")!.split(";")[0]!;
};

const jsonReq = (body: unknown, cookie: string) => ({
  headers: { "content-type": "application/json", cookie },
  body: JSON.stringify(body),
});

function baseTimeline(name = "Test v1"): Timeline {
  return {
    name,
    fps: 25,
    width: 1080,
    height: 1920,
    sources: {},
    tracks: emptyTracks(),
    markers: [],
  };
}

async function createSymbolicDraftEdit(
  owner: string,
  manifest: ClosedManifest,
  opts?: { reviewAsset?: { assetId: string; n: number } },
) {
  const edit = (await createEdit(owner, { name: "Closed Edit" }, false, undefined, homeOf(owner)))!;
  expect(edit).toBeTruthy();
  await writeClosedManifest(draftManifestPath(edit.id, "v1"), manifest);
  await saveDraft(edit.id, "v1", {
    timeline: baseTimeline(`${edit.name} v1`),
    notes: [],
    symbolic: {
      generator: manifest.generator,
      materialized: false,
      manifestRef: "drafts/v1.manifest.json",
      editId: edit.id,
      variant: "v1",
      materializing: false,
    },
  });
  if (opts?.reviewAsset) {
    await saveStep(edit.id, "review", { v1: { assetId: opts.reviewAsset.assetId, n: opts.reviewAsset.n, by: owner } });
    await fileSymbolicReviewMap({
      assetId: opts.reviewAsset.assetId,
      versionN: opts.reviewAsset.n,
      manifest,
      editId: edit.id,
      variant: "v1",
      materialized: false,
    });
  }
  return edit;
}

describe("T9: Materializer Service, Lossless Baked Fallback & Pass-2 Worker", () => {
  it("decomposes mixed native/baked manifest honestly (Option A): V1 framing + spliced opaque plate, alpha card on V2, zero opaque overlays on V2..V9, A2 ducking, A3..A9 SFX", async () => {
    const edit = (await createEdit("mira", { name: "Decompose Test" }, false, undefined, homeOf("mira")))!;
    const cardPath = path.join(editDir(edit.id), "cards", "v1", "c1.webm");
    mkdirSync(path.dirname(cardPath), { recursive: true });
    writeFileSync(cardPath, statSync(ALPHA_CARD_WEBM).size > 0 ? Buffer.from("card-placeholder") : Buffer.alloc(1));
    // Copy real alpha webm card so it's a real non-zero media file
    const { copyFileSync } = await import("node:fs");
    copyFileSync(ALPHA_CARD_WEBM, cardPath);

    const manifest: ClosedManifest = {
      version: 1,
      generator: "unified_canvas",
      masterPath: MASTER_VIDEO_AUDIO,
      width: 1080,
      height: 1920,
      fps: 25,
      durationFrames: 250,
      recipeRef: "recipes/demo.json",
      markers: [{ frame: 0, label: "Hook", color: "#ff0" }],
      createdAt: Date.now(),
      symbols: [
        // Native 16:9 clip on 9:16 canvas -> should get fillZoom > 1 from frameForMode
        { id: "scene:1", kind: "scene", track: "V1", label: "Intro", startFrame: 0, durationFrames: 150, src: "src-cam-1", inSec: 2 },
        // Baked V1 scene (requiresBake) — also intentionally overshoots durationFrames to verify end-frame clamping
        { id: "scene:2", kind: "scene", track: "V1", label: "3D Outro", startFrame: 150, durationFrames: 140, requiresBake: true },
        // Graphic referencing existing alpha card file cards/v1/c1.webm -> reused natively on V2 with alpha: true
        { id: "graphic:1", kind: "graphic", track: "V2", label: "Stat Card", startFrame: 25, durationFrames: 75, meta: { cardId: "c1" } },
        // Closed-only opaque effect with no alpha asset -> MUST splice honestly onto V1 (baked_plate), NEVER opaque on V2..V9
        { id: "effect:1", kind: "effect", track: "V2", label: "3D Particle Burst", startFrame: 40, durationFrames: 60, requiresBake: true },
        // Voice on A1
        { id: "voice:1", kind: "voice", track: "A1", label: "Host Voice", startFrame: 10, durationFrames: 200, src: "src-voice-1" },
        // Music bed on A2 -> must receive dynamic gain_db ducking keyframes under A1 speech
        { id: "music:1", kind: "music", track: "A2", label: "Lo-Fi Bed", startFrame: 0, durationFrames: 250, src: "src-music-1", gainDb: -10 },
        // Two overlapping SFX (even if manifest mis-tagged track A2) -> MUST land on A3 and A4, never A2
        { id: "sfx:1", kind: "sfx", track: "A2", label: "Whoosh", startFrame: 25, durationFrames: 20, src: "src-sfx-1" },
        { id: "sfx:2", kind: "sfx", track: "A3", label: "Pop", startFrame: 30, durationFrames: 15, requiresBake: true },
      ],
    };

    const result = await decomposeManifestToTimeline(manifest, {
      editId: edit.id,
      variant: "v1",
      framingMode: "fill",
      resolveSource: (id) => {
        if (id === "src-cam-1") return { versionId: id, name: "Cam 1", fps: 25, tc: 0, dur: 500, w: 1920, h: 1080 };
        if (id === "src-voice-1") return { versionId: id, name: "Voice", fps: 25, tc: 0, dur: 500, w: 0, h: 0 };
        if (id === "src-music-1") return { versionId: id, name: "Music", fps: 25, tc: 0, dur: 1000, w: 0, h: 0 };
        if (id === "src-sfx-1") return { versionId: id, name: "Whoosh", fps: 25, tc: 0, dur: 50, w: 0, h: 0 };
        return null;
      },
    });

    // End-frame clamping kept total duration at 250 (not 290)
    expect(result.durationFrames).toBe(250);
    expect(result.nativeCount).toBe(5); // scene:1, graphic:1 (card reuse), voice:1, music:1, sfx:1
    expect(result.bakedCount).toBe(3); // scene:2, effect:1 (spliced V1 plate), sfx:2

    // Every emitted baked/ file exists on disk with non-zero bytes and a 12-hex-char SHA-256 rev
    const bakedSources = Object.values(result.timeline.sources).filter((s) => s.file?.startsWith("baked/"));
    expect(bakedSources.length).toBeGreaterThanOrEqual(3);
    for (const src of bakedSources) {
      const abs = path.join(editDir(edit.id), src.file!);
      expect(existsSync(abs)).toBe(true);
      expect(statSync(abs).size).toBeGreaterThan(0);
      expect(typeof src.rev).toBe("string");
      expect(src.rev).toMatch(/^[0-9a-f]{12}$/);
    }

    // V1 has native intro split around the spliced opaque baked plate [40..100), plus clamped baked outro [150..250)
    const v1 = result.timeline.tracks.V1.items as MaterializedItem[];
    expect(v1.map((it) => [it.rec, it.len])).toEqual([
      [0, 40],
      [40, 60],
      [100, 50],
      [150, 100],
    ]);
    expect(v1[0]!.src).toBe("src-cam-1");
    expect(v1[0]!.in).toBe(50); // 2s * 25fps
    expect(v1[0]!.zoom).toBeGreaterThan(3); // 16:9 filled into 9:16
    expect(v1[0]!.baked).toBeUndefined();
    expect(v1[1]!.baked).toBe(true);
    expect(v1[1]!.symbolId).toBe("effect:1");
    expect(result.timeline.sources[v1[1]!.src]?.name).toContain("baked_plate");
    expect(v1[2]!.src).toBe("src-cam-1");
    expect(v1[2]!.in).toBe(150); // 50 + 100 frames into clip
    expect(v1[3]!.baked).toBe(true);
    expect(v1[3]!.symbolId).toBe("scene:2");
    expect(v1[3]!.manifestRef).toBe("drafts/v1.manifest.json");
    expect(result.warnings.some((w) => w.includes("baked_plate"))).toBe(true);

    // V2..V9 NEVER contain any alpha: false clip; V2 holds the real alpha card
    const v2 = result.timeline.tracks.V2.items as MaterializedItem[];
    expect(v2).toHaveLength(1);
    expect(result.timeline.sources[v2[0]!.src]?.file).toBe("cards/v1/c1.webm");
    expect(result.timeline.sources[v2[0]!.src]?.alpha).toBe(true);
    expect(v2[0]!.baked).toBeUndefined();
    for (const tid of ["V2", "V3", "V4", "V5", "V6", "V7", "V8", "V9"] as const) {
      for (const it of result.timeline.tracks[tid]?.items ?? []) {
        expect(result.timeline.sources[it.src]?.alpha).not.toBe(false);
      }
    }

    // A2 music bed ONLY has music (no SFX), with dynamic gain_db ducking keyframes
    const a2 = result.timeline.tracks.A2.items as MaterializedItem[];
    expect(a2).toHaveLength(1);
    expect(a2[0]!.src).toBe("src-music-1");
    expect(a2[0]!.keys?.gain_db?.length).toBeGreaterThanOrEqual(3);
    const minGain = Math.min(...a2[0]!.keys!.gain_db!.map((k) => k[1]));
    expect(minGain).toBeLessThan(-15); // ducked below base -10 dB

    // SFX strictly on A3..A9, non-overlapping at exact startFrame
    const a3 = result.timeline.tracks.A3.items as MaterializedItem[];
    const a4 = (result.timeline.tracks.A4?.items ?? []) as MaterializedItem[];
    expect(a3).toHaveLength(1);
    expect(a3[0]!.rec).toBe(25);
    expect(a3[0]!.gainDb).toBe(-12);
    expect(a4).toHaveLength(1);
    expect(a4[0]!.rec).toBe(30);
    expect(a4[0]!.baked).toBe(true);
    expect(a4[0]!.gainDb).toBe(-12);

    // Markers preserved
    expect(result.timeline.markers).toEqual([{ rec: 0, name: "Hook", color: "#ff0", note: "" }]);
  });

  it("fails cleanly without emitting phantom 404 baked/ sources when masterPath is missing (REM-10)", async () => {
    const edit = (await createEdit("mira", { name: "Missing Master" }, false, undefined, homeOf("mira")))!;
    const manifest: ClosedManifest = {
      version: 1,
      generator: "closed_pipeline",
      width: 1080,
      height: 1920,
      fps: 25,
      durationFrames: 100,
      recipeRef: "recipes/missing.json",
      createdAt: Date.now(),
      symbols: [
        { id: "scene:1", kind: "scene", track: "V1", label: "Baked Scene", startFrame: 0, durationFrames: 100, requiresBake: true },
      ],
    };

    await expect(
      decomposeManifestToTimeline(manifest, { editId: edit.id, variant: "v1" }),
    ).rejects.toThrow(/closed master file is missing/i);
  });

  it("enforces parity verification gate: rejects >1 frame drift, preserves materialized=false and Review untouched", async () => {
    const added = (await addVersion(
      undefined,
      { owner: "mira", name: "Parity Asset", mime: "video/mp4", bytes: 10 },
      async (dest) => writeFileSync(dest, "fake"),
    ))!;

    const driftedManifest: ClosedManifest = {
      version: 1,
      generator: "animator",
      masterPath: MASTER_VIDEO_ONLY,
      width: 1080,
      height: 1920,
      fps: 25,
      durationFrames: 250, // expects 250 frames, but symbols only span 120 frames (drift = 130 > 1)
      recipeRef: "recipes/drifted.json",
      createdAt: Date.now(),
      symbols: [
        { id: "scene:1", kind: "scene", track: "V1", label: "Short Scene", startFrame: 0, durationFrames: 120, requiresBake: true },
      ],
    };

    const edit = await createSymbolicDraftEdit("mira", driftedManifest, {
      reviewAsset: { assetId: added.meta.id, n: added.n },
    });

    const enq = await enqueueMaterialize(edit, "v1", "mira");
    expect(enq?.status).toBe("running");

    // Run worker tick -> parity gate must fail terminally on first attempt
    const ran = await tick();
    expect(ran).toBe(true);

    const status = getMaterializeStatus(edit.id, "v1");
    expect(status.status).toBe("failed");
    expect(status.error).toMatch(/parity/i);

    // Draft remains unmaterialized and materializing cleared
    const draft = readDraft(edit.id, "v1")!;
    expect(draft.symbolic?.materialized).toBe(false);
    expect(draft.symbolic?.materializing).toBe(false);
    expect(draft.timeline.tracks.V1.items).toHaveLength(0);

    // Review version remains symbolic/unmaterialized
    const meta = (await readMeta(added.meta.id))!;
    const ver = meta.versions.find((x) => x.n === added.n)!;
    expect(ver.symbolic?.materialized).toBe(false);
  });

  it("materializes via HTTP idempotently, updates Review on pass, and supports standalone Review manifest bootstrap", async () => {
    const cookie = await cookieOf("mira");
    const added = (await addVersion(
      undefined,
      { owner: "mira", name: "Good Cut", mime: "video/mp4", bytes: 10 },
      async (dest) => writeFileSync(dest, "fake"),
    ))!;

    const goodManifest: ClosedManifest = {
      version: 1,
      generator: "closed_pipeline",
      masterPath: MASTER_VIDEO_ONLY,
      width: 1080,
      height: 1920,
      fps: 25,
      durationFrames: 200,
      recipeRef: "recipes/good.json",
      createdAt: Date.now(),
      symbols: [
        { id: "scene:1", kind: "scene", track: "V1", label: "Scene 1", startFrame: 0, durationFrames: 200, requiresBake: true },
        { id: "effect:1", kind: "effect", track: "V2", label: "Glow", startFrame: 20, durationFrames: 80, requiresBake: true },
      ],
    };

    const edit = await createSymbolicDraftEdit("mira", goodManifest, {
      reviewAsset: { assetId: added.meta.id, n: added.n },
    });

    // Initial status: unmaterialized
    const s0 = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize/status`, { headers: { cookie } });
    expect(s0.status).toBe(200);
    expect(await s0.json()).toMatchObject({ status: "unmaterialized", editId: edit.id, variant: "v1", editorHref: `/editor/${edit.id}/v1` });

    // Trigger materialize 5 times concurrently -> idempotent 202 with same jobId, strictly 1 DB row (REM-12)
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.request(`/api/editor/${edit.id}/drafts/v1/materialize`, { method: "POST", headers: { cookie } }),
      ),
    );
    const bodies = (await Promise.all(concurrent.map((r) => r.json()))) as Array<{ status: string; jobId: number; editorHref: string }>;
    for (const r of concurrent) expect(r.status).toBe(202);
    for (const b of bodies) {
      expect(b.status).toBe("running");
      expect(b.jobId).toBe(bodies[0]!.jobId);
      expect(b.editorHref).toBe(`/editor/${edit.id}/v1`);
    }
    const b1 = bodies[0]!;

    const rowCount = (
      libraryDb()
        .prepare("SELECT COUNT(*) as c FROM edit_jobs WHERE version_id = ? AND kind = 'materialize'")
        .get(`${edit.id}:v1`) as { c: number }
    ).c;
    expect(rowCount).toBe(1);

    // Status while queued: running
    const s1 = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize/status`, { headers: { cookie } });
    expect(await s1.json()).toMatchObject({ status: "running", jobId: b1.jobId });

    // Execute worker tick -> materializes draft and upgrades Review version
    expect(await tick()).toBe(true);

    const s2 = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize/status`, { headers: { cookie } });
    expect(await s2.json()).toMatchObject({ status: "ready", editId: edit.id, variant: "v1" });

    // Re-calling POST materialize after completion returns 200 ready
    const r3 = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize`, { method: "POST", headers: { cookie } });
    expect(r3.status).toBe(200);
    expect(await r3.json()).toMatchObject({ status: "ready", editorHref: `/editor/${edit.id}/v1` });

    // GET draft includes symbolic.materialized === true
    const draftRes = await app.request(`/api/editor/${edit.id}/drafts/v1`, { headers: { cookie } });
    expect(draftRes.status).toBe(200);
    const draftJson = (await draftRes.json()) as { symbolic?: { materialized: boolean } };
    expect(draftJson.symbolic?.materialized).toBe(true);

    // Review version upgraded to materialized: true
    const meta = (await readMeta(added.meta.id))!;
    expect(meta.versions.find((x) => x.n === added.n)?.symbolic?.materialized).toBe(true);

    // Standalone Review version with v<n>/manifest.json and NO version.draft -> bootstraps Edit + links draft
    const standalone = (await addVersion(
      undefined,
      { owner: "mira", name: "Standalone Closed", mime: "video/mp4", bytes: 10 },
      async (dest) => writeFileSync(dest, "fake"),
    ))!;
    await writeClosedManifest(reviewManifestPath(standalone.meta.id, standalone.n), goodManifest);

    const revMat = await app.request(`/api/review/assets/${standalone.meta.id}/v/${standalone.n}/materialize`, {
      method: "POST",
      headers: { cookie },
    });
    expect(revMat.status).toBe(202);
    const revMatBody = (await revMat.json()) as { status: string; editId: string; variant: string; editorHref: string };
    expect(revMatBody.status).toBe("running");
    expect(revMatBody.variant).toBe("v1");
    expect(revMatBody.editorHref).toBe(`/editor/${revMatBody.editId}/v1`);
    expect(readClosedManifest(draftManifestPath(revMatBody.editId, "v1"))).toBeTruthy();
    expect(readStep(revMatBody.editId, "review")?.v1).toMatchObject({ assetId: standalone.meta.id, n: standalone.n });

    // Standalone Review version with NO draft and NO manifest -> 404
    const plain = (await addVersion(
      undefined,
      { owner: "mira", name: "Plain Upload", mime: "video/mp4", bytes: 10 },
      async (dest) => writeFileSync(dest, "fake"),
    ))!;
    const plainRes = await app.request(`/api/review/assets/${plain.meta.id}/v/${plain.n}/materialize`, {
      method: "POST",
      headers: { cookie },
    });
    expect(plainRes.status).toBe(404);
    expect(await plainRes.json()).toEqual({ error: "No timeline or manifest available to materialize for this version" });
  });

  it("enforces strict 2nd-pass chaining (WorkPrefs.timelineMode), BACKGROUND_KINDS isolation, and stale cancellation", async () => {
    const symbolicDraft = {
      symbolic: {
        generator: "closed_pipeline" as const,
        materialized: false,
        manifestRef: "drafts/v1.manifest.json",
      },
    };
    const dummyEdit = { style: undefined, moments: undefined, animation: undefined, createdBy: "alex" };
    const next = nextKinds();

    // Default timelineMode is symbolic_first -> file chains to []
    writeWorkPrefs("alex", { timelineMode: "symbolic_first" });
    expect(nextFor("file", dummyEdit, next, [], false, false, { actor: "alex", draft: symbolicDraft })).toEqual([]);

    // Opt-in always_materialize -> file chains to ["materialize"] ONLY for unmaterialized symbolic drafts
    writeWorkPrefs("alex", { timelineMode: "always_materialize" });
    expect(nextFor("file", dummyEdit, next, [], false, false, { actor: "alex", draft: symbolicDraft })).toEqual(["materialize"]);
    expect(
      nextFor("file", dummyEdit, next, [], false, false, {
        actor: "alex",
        draft: { symbolic: { ...symbolicDraft.symbolic, materialized: true } },
      }),
    ).toEqual([]);
    expect(nextFor("file", dummyEdit, next, [], false, false, { actor: "alex", draft: {} })).toEqual([]);

    // BACKGROUND_KINDS isolates materialize from ended.ts
    expect(BACKGROUND_KINDS.has("materialize")).toBe(true);

    // Cancel pending materialize clears queued job to Stopped and status returns "unmaterialized" (not "failed")
    const manifest: ClosedManifest = {
      version: 1,
      generator: "external_closed",
      masterPath: MASTER_VIDEO_ONLY,
      width: 1080,
      height: 1920,
      fps: 25,
      durationFrames: 100,
      recipeRef: "recipes/cancel.json",
      createdAt: Date.now(),
      symbols: [{ id: "scene:1", kind: "scene", track: "V1", label: "S1", startFrame: 0, durationFrames: 100, requiresBake: true }],
    };
    const edit = await createSymbolicDraftEdit("alex", manifest);
    const enq = await enqueueMaterialize(edit, "v1", "alex");
    expect(enq?.status).toBe("running");

    // Failed/queued materialize does not throw when passed to runEnded
    const matRow = libraryDb()
      .prepare("SELECT * FROM edit_jobs WHERE version_id = ? AND kind = 'materialize'")
      .get(`${edit.id}:v1`) as { id: number; version_id: string; kind: string; state: string; error: string | null };
    expect(() => runEnded(matRow as never)).not.toThrow();

    cancelPendingMaterialize(edit.id, "v1");
    const afterCancel = libraryDb()
      .prepare("SELECT state, error FROM edit_jobs WHERE version_id = ? AND kind = 'materialize'")
      .get(`${edit.id}:v1`) as { state: string; error: string | null };
    expect(afterCancel).toEqual({ state: "failed", error: "Stopped" });
    expect(getMaterializeStatus(edit.id, "v1").status).toBe("unmaterialized");

    // Queueing again via POST /symbolic-map works cleanly and sets symbolic on draft
    const cookie = await cookieOf("alex");
    const emitRes = await app.request(
      `/api/editor/${edit.id}/drafts/v1/symbolic-map`,
      {
        method: "POST",
        ...jsonReq(
          {
            generator: "animator",
            durationFrames: 150,
            symbols: [{ kind: "scene", track: "V1", label: "Animated", startFrame: 0, durationFrames: 150, requiresBake: true }],
          },
          cookie,
        ),
      },
    );
    expect(emitRes.status).toBe(200);
    const emitBody = (await emitRes.json()) as { ok: boolean; symbolCount: number; durationFrames: number; symbolic: { generator: string; materialized: boolean } };
    expect(emitBody.ok).toBe(true);
    expect(emitBody.symbolCount).toBe(1);
    expect(emitBody.durationFrames).toBe(150);
    expect(emitBody.symbolic).toMatchObject({ generator: "animator", materialized: false });
    expect(readClosedManifest(draftManifestPath(edit.id, "v1"))?.durationFrames).toBe(150);
  });

  it("exposes timeline_map_emit with masterPath in MCP core tools, forwards masterPath, and stores validated masterPath (REM-09)", async () => {
    const core = listToolsForSession({});
    expect(core.some((t) => t.name === "timeline_map_emit")).toBe(true);
    expect(annotationsOf("timeline_map_emit")).toMatchObject({ readOnlyHint: false, destructiveHint: false });

    const seen: Array<{ path: string; method: string; body: unknown }> = [];
    const call = async (p: string, init: RequestInit): Promise<Response> => {
      seen.push({ path: p, method: (init.method ?? "GET").toUpperCase(), body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({ ok: true, symbolCount: 2, manifestRef: "drafts/v1.manifest.json" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const user = { username: "mira", role: "admin" as const, cloud: false, off: [] };
    const initRes = (await handle(
      call,
      new Headers({ authorization: "Bearer ctk_mat_test" }),
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      "https://mat.example",
      user,
      pluginToolsOf([]),
    )) as { result: { instructions: string } };
    expect(initRes.result.instructions).toContain("Closed-First");
    expect(initRes.result.instructions).toContain("timeline_map_emit");
    expect(initRes.result.instructions).toContain("masterPath");
    expect(initRes.result.instructions).toContain("timeline_reframe");

    const editId = randomUUID();
    const callRes = (await handle(
      call,
      new Headers({ authorization: "Bearer ctk_mat_test" }),
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "timeline_map_emit",
          arguments: {
            edit: editId,
            version: "v1",
            generator: "unified_canvas",
            masterPath: "renders/custom-master.mp4",
            durationFrames: 120,
            symbols: [{ kind: "scene", track: "V1", label: "Main", startFrame: 0, durationFrames: 120 }],
          },
        },
      },
      "https://mat.example",
      user,
      pluginToolsOf([]),
    )) as { result: { isError?: boolean } };

    expect(callRes.result.isError).toBeFalsy();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.path).toBe(`/api/editor/${editId}/drafts/v1/symbolic-map`);
    expect(seen[0]!.body).toMatchObject({
      generator: "unified_canvas",
      masterPath: "renders/custom-master.mp4",
      durationFrames: 120,
    });

    // End-to-end HTTP POST /symbolic-map persists valid custom masterPath and rejects missing/traversal paths
    const cookie = await cookieOf("mira");
    const edit = (await createEdit("mira", { name: "Master Path Test" }, false, undefined, homeOf("mira")))!;
    await saveDraft(edit.id, "v1", { timeline: baseTimeline("Master Path Test"), notes: [] });
    const customRel = "renders/custom-master.mp4";
    const customAbs = path.join(editDir(edit.id), customRel);
    mkdirSync(path.dirname(customAbs), { recursive: true });
    const { copyFileSync } = await import("node:fs");
    copyFileSync(MASTER_VIDEO_ONLY, customAbs);

    const okMaster = await app.request(`/api/editor/${edit.id}/drafts/v1/symbolic-map`, {
      method: "POST",
      ...jsonReq({
        generator: "unified_canvas",
        masterPath: customRel,
        durationFrames: 250,
        detectCuts: false,
      }, cookie),
    });
    expect(okMaster.status).toBe(200);
    expect(readClosedManifest(draftManifestPath(edit.id, "v1"))?.masterPath).toBe(customAbs);

    const missingMaster = await app.request(`/api/editor/${edit.id}/drafts/v1/symbolic-map`, {
      method: "POST",
      ...jsonReq({
        generator: "unified_canvas",
        masterPath: "renders/does-not-exist.mp4",
        durationFrames: 250,
      }, cookie),
    });
    expect(missingMaster.status).toBe(400);
  });

  it("serves baked layer clips with Range support and rejects invalid masterPath with 400", async () => {
    const cookie = await cookieOf("mira");
    const edit = (await createEdit("mira", { name: "Baked Clip Serve" }, false, undefined, homeOf("mira")))!;
    expect(edit).toBeTruthy();
    const id = edit.id;
    await saveDraft(id, "v1", {
      timeline: { name: "Baked Clip Serve", fps: 25, width: 1080, height: 1920, sources: {}, tracks: emptyTracks(), markers: [] },
      notes: [],
    });

    // Invalid masterPath traversal returns 400 instead of 500
    const badMaster = await app.request(`/api/editor/${id}/drafts/v1/symbolic-map`, {
      method: "POST",
      ...jsonReq({
        generator: "unified_canvas",
        masterPath: "../../etc/passwd",
        durationFrames: 50,
      }, cookie),
    });
    expect(badMaster.status).toBe(400);

    // Seed a baked clip file and verify 200 + 206 Range serving
    const bakedDir = path.join(editDir(id), "baked", "v1");
    mkdirSync(bakedDir, { recursive: true });
    writeFileSync(path.join(bakedDir, "effect_1.webm"), Buffer.from("0123456789abcdef"));

    const fullRes = await app.request(`/api/editor/${id}/baked/v1/effect_1.webm`, {
      headers: { cookie },
    });
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("content-type")).toBe("video/webm");
    expect(await fullRes.text()).toBe("0123456789abcdef");

    const rangeRes = await app.request(`/api/editor/${id}/baked/v1/effect_1.webm`, {
      headers: { cookie, range: "bytes=2-5" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe("bytes 2-5/16");
    expect(await rangeRes.text()).toBe("2345");

    const traversalRes = await app.request(`/api/editor/${id}/baked/v1/..secret.mp4`, {
      headers: { cookie },
    });
    expect(traversalRes.status).toBe(404);
  });

  it("enforces ±1 frame duration parity and real multi-track A1+A2 ±1.5 LUFS loudness parity (REM-11)", async () => {
    // Unit callback check
    const ok = await verifyMaterializeParity({
      expectedFrames: 250,
      actualFrames: 251,
      masterPath: "/virtual/master.mp4",
      materializedAudioPath: "/virtual/mat.wav",
      measureLufs: async (p) => (p.includes("master") ? -14.2 : -15.4),
    });
    expect(ok).toEqual({ ok: true, masterLufs: -14.2, materializedLufs: -15.4, audioParity: "verified" });

    const badFrames = await verifyMaterializeParity({
      expectedFrames: 250,
      actualFrames: 253,
    });
    expect(badFrames.ok).toBe(false);
    if (!badFrames.ok) expect(badFrames.error).toContain("expected 250 frames (±1)");

    const badLufs = await verifyMaterializeParity({
      expectedFrames: 250,
      actualFrames: 250,
      masterPath: "/virtual/master.mp4",
      materializedAudioPath: "/virtual/mat.wav",
      measureLufs: async (p) => (p.includes("master") ? -14.0 : -16.8),
    });
    expect(badLufs.ok).toBe(false);
    if (!badLufs.ok) expect(badLufs.error).toContain("±1.5 LUFS");

    // Real FFmpeg video-only master -> explicit audioParity: "no_audio"
    const videoOnlyParity = await verifyMaterializeParity({
      expectedFrames: 250,
      actualFrames: 250,
      masterPath: MASTER_VIDEO_ONLY,
    });
    expect(videoOnlyParity).toMatchObject({ ok: true, audioParity: "no_audio" });

    // Real FFmpeg 2-clip A1 + 1-clip A2 timeline vs real FFmpeg master.mp4 (-16 dBFS sine)
    const buildMultiTrackTl = (a1GainDb: number): Timeline => ({
      name: "Parity Multi-Track",
      fps: 25,
      width: 160,
      height: 284,
      sources: {
        voice: { versionId: "voice", name: "Voice", fps: 25, tc: 0, dur: 100, w: 0, h: 0 },
        music: { versionId: "music", name: "Music", fps: 25, tc: 0, dur: 250, w: 0, h: 0 },
      },
      tracks: {
        ...emptyTracks(),
        A1: {
          name: "A1",
          items: [
            { src: "voice", in: 0, len: 100, rec: 0, gainDb: a1GainDb },
            { src: "voice", in: 0, len: 100, rec: 100, gainDb: a1GainDb },
          ],
        },
        A2: {
          name: "A2",
          items: [{ src: "music", in: 0, len: 250, rec: 0, gainDb: 0 }],
        },
      },
      markers: [],
    });

    const resolveAudioFile = (key: string) => (key === "voice" ? VOICE_WAV : key === "music" ? MUSIC_WAV : null);

    // Matching loudness passes within ±1.5 LUFS
    const realPass = await verifyMaterializeParity({
      expectedFrames: 250,
      actualFrames: 250,
      masterPath: MASTER_VIDEO_AUDIO,
      timeline: buildMultiTrackTl(0),
      resolveAudioFile,
    });
    expect(realPass.ok).toBe(true);
    if (realPass.ok) {
      expect(realPass.audioParity).toBe("verified");
      expect(typeof realPass.masterLufs).toBe("number");
      expect(typeof realPass.materializedLufs).toBe("number");
      expect(Math.abs(realPass.materializedLufs! - realPass.masterLufs!)).toBeLessThanOrEqual(1.5);
    }

    // Intentional +6 dB drift in A1 MUST FAIL real multi-track parity gate
    const realFail = await verifyMaterializeParity({
      expectedFrames: 250,
      actualFrames: 250,
      masterPath: MASTER_VIDEO_AUDIO,
      timeline: buildMultiTrackTl(6),
      resolveAudioFile,
    });
    expect(realFail.ok).toBe(false);
    if (!realFail.ok) expect(realFail.error).toContain("±1.5 LUFS");
  });

  it("enforces PUT /timeline 409 SYMBOLIC_DRAFT, preserves d.symbolic on /cut and /duplicate, and allows /cut during background materialize (REM-13)", async () => {
    const cookie = await cookieOf("mira");
    const manifest: ClosedManifest = {
      version: 1,
      generator: "unified_canvas",
      masterPath: MASTER_VIDEO_ONLY,
      width: 1080,
      height: 1920,
      fps: 25,
      durationFrames: 100,
      recipeRef: "recipes/guards.json",
      createdAt: Date.now(),
      symbols: [
        { id: "scene:1", kind: "scene", track: "V1", label: "Scene 1", startFrame: 0, durationFrames: 100, requiresBake: true },
      ],
    };

    const edit = await createSymbolicDraftEdit("mira", manifest);

    // 1) PUT /timeline MUST return 409 SYMBOLIC_DRAFT on unmaterialized symbolic draft (both compose & NLE save)
    const putComposeBlocked = await app.request(`/api/editor/${edit.id}/drafts/v1/timeline`, {
      method: "PUT",
      ...jsonReq({ compose: true, timeline: baseTimeline("Blocked") }, cookie),
    });
    expect(putComposeBlocked.status).toBe(409);
    expect(await putComposeBlocked.json()).toMatchObject({ code: "SYMBOLIC_DRAFT" });

    const putNleBlocked = await app.request(`/api/editor/${edit.id}/drafts/v1/timeline`, {
      method: "PUT",
      ...jsonReq(
        {
          timeline: {
            timeline: { name: "Blocked", fps: 25, width: 1080, height: 1920 },
            sources: {},
            tracks: emptyTracks(),
            markers: [],
          },
        },
        cookie,
      ),
    });
    expect(putNleBlocked.status).toBe(409);
    expect(await putNleBlocked.json()).toMatchObject({ code: "SYMBOLIC_DRAFT" });

    // 2) Unmaterialized symbolic drafts return 409 SYMBOLIC_DRAFT on /duplicate, /render, /review, /sent-back, /visual
    const dupBlocked = await app.request(`/api/editor/${edit.id}/drafts/v1/duplicate`, {
      method: "POST",
      headers: { cookie },
    });
    expect(dupBlocked.status).toBe(409);
    expect(await dupBlocked.json()).toMatchObject({ code: "SYMBOLIC_DRAFT" });

    const renderBlocked = await app.request(`/api/editor/${edit.id}/drafts/v1/render`, {
      method: "POST",
      ...jsonReq({}, cookie),
    });
    expect(renderBlocked.status).toBe(409);
    expect(await renderBlocked.json()).toMatchObject({ code: "SYMBOLIC_DRAFT" });

    const reviewBlocked = await app.request(`/api/editor/${edit.id}/drafts/v1/review`, {
      method: "POST",
      headers: { cookie },
    });
    expect(reviewBlocked.status).toBe(409);
    expect(await reviewBlocked.json()).toMatchObject({ code: "SYMBOLIC_DRAFT" });

    const sentBackBlocked = await app.request(`/api/editor/${edit.id}/drafts/v1/sent-back`, {
      method: "POST",
      ...jsonReq({ file: "edit.edl", text: "TITLE: Test\n001  AX       V     C        00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00\n" }, cookie),
    });
    expect(sentBackBlocked.status).toBe(409);
    expect(await sentBackBlocked.json()).toMatchObject({ code: "SYMBOLIC_DRAFT" });

    const visualBlocked = await app.request(`/api/editor/${edit.id}/drafts/v1/visual`, {
      method: "POST",
      ...jsonReq({ style: "waveform", from_s: 0, to_s: 2, render: false }, cookie),
    });
    expect(visualBlocked.status).toBe(409);
    expect(await visualBlocked.json()).toMatchObject({ code: "SYMBOLIC_DRAFT" });

    // 3) Materialize v1, verify /duplicate succeeds once materialized, and verify /cut on v1 succeeds during background materialize on v3
    await enqueueMaterialize(edit, "v1", "mira");
    while (await tick()) {
      if (readDraft(edit.id, "v1")?.symbolic?.materialized) break;
    }
    expect(readDraft(edit.id, "v1")?.symbolic?.materialized).toBe(true);

    const dupRes = await app.request(`/api/editor/${edit.id}/drafts/v1/duplicate`, {
      method: "POST",
      headers: { cookie },
    });
    expect(dupRes.status).toBe(201);
    const { name: dupName } = (await dupRes.json()) as { name: string };
    expect(dupName).toBe("v2");
    const dupDraft = readDraft(edit.id, dupName)!;
    expect(dupDraft.symbolic).toMatchObject({
      generator: "unified_canvas",
      materialized: true,
      variant: "v2",
      manifestRef: "drafts/v2.manifest.json",
    });

    // Seed an unmaterialized v3 and queue background materialize on v3 (leave it queued)
    await writeClosedManifest(draftManifestPath(edit.id, "v3"), manifest);
    await saveDraft(edit.id, "v3", {
      timeline: baseTimeline("Symbolic v3"),
      notes: [],
      symbolic: { generator: "unified_canvas", materialized: false, manifestRef: "drafts/v3.manifest.json", editId: edit.id, variant: "v3" },
    });
    await enqueueMaterialize(edit, "v3", "mira");
    const { draftView } = await import("./edits");
    const v1Draft = readDraft(edit.id, "v1")!;
    const v1ViewItem = draftView(v1Draft.timeline).tracks.find((t) => t.id === "V1")!.items[0]!;
    expect(v1ViewItem).toBeTruthy();

    const cutRes = await app.request(`/api/editor/${edit.id}/drafts/v1/cut`, {
      method: "POST",
      ...jsonReq(
        {
          edits: [{ key: v1ViewItem.key, label: v1ViewItem.label, tail: -5 }],
          render: false,
        },
        cookie,
      ),
    });
    expect(cutRes.status).toBe(200);
    const afterCut = readDraft(edit.id, "v1")!;
    expect(afterCut.symbolic).toMatchObject({
      generator: "unified_canvas",
      materialized: true,
      variant: "v1",
    });
  });

  it("aborts materializeStep cleanly via expectedRev when draft is modified concurrently (REM-12)", async () => {
    const manifest: ClosedManifest = {
      version: 1,
      generator: "closed_pipeline",
      masterPath: MASTER_VIDEO_ONLY,
      width: 1080,
      height: 1920,
      fps: 25,
      durationFrames: 100,
      recipeRef: "recipes/race.json",
      createdAt: Date.now(),
      symbols: [
        { id: "scene:1", kind: "scene", track: "V1", label: "Scene 1", startFrame: 0, durationFrames: 100, requiresBake: true },
      ],
    };
    const edit = await createSymbolicDraftEdit("mira", manifest);

    // Bump draft rev concurrently during materialize by saving a new draft right before saveDraft would commit:
    // Simulate by checking expectedRev directly via a concurrent saveDraft in a microtask after materializeStep starts.
    const ac = new AbortController();
    const fakeJob = {
      id: 77777,
      library_id: edit.workspaceId,
      edit_id: edit.id,
      version_id: `${edit.id}:v1`,
      kind: "materialize",
      actor: "mira",
      state: "running",
      attempts: 1,
      run_after: 0,
      lease_until: null,
      device: null,
      error: null,
      created_at: Date.now(),
      started_at: Date.now(),
      done_at: null,
    };

    const runPromise = materializeStep(edit.id, "v1", {
      edit,
      job: fakeJob as never,
      variant: "v1",
      signal: ac.signal,
    });
    // watched from the start: the step can refuse while the save below is still being awaited, and a refusal nobody
    // is listening for yet fails the whole run as an unhandled error with every test passed (12-10)
    const refused = expect(runPromise).rejects.toThrow(/modified concurrently/i);
    // Concurrently save a newer revision while ffmpeg slicing is in flight
    const cur = readDraft(edit.id, "v1")!;
    await saveDraft(edit.id, "v1", { ...cur, notes: [...cur.notes, "Concurrent edit"] });

    await refused;
    // Concurrent note was preserved (not clobbered)
    expect(readDraft(edit.id, "v1")!.notes).toContain("Concurrent edit");
  });

  it("copies reused bakedAssetRef (layers/ & generated/) into baked/<variant>/, probes dimensions/fps, honors inSec, and serves via GET /:id/baked/:variant/:file", async () => {
    const cookie = await cookieOf("mira");
    const manifest: ClosedManifest = {
      version: 1,
      generator: "render_sandbox",
      masterPath: MASTER_VIDEO_ONLY,
      width: 1080,
      height: 1920,
      fps: 25,
      durationFrames: 50,
      recipeRef: "drafts/v1.recipe.json",
      createdAt: Date.now(),
      symbols: [
        {
          id: "layer:0",
          kind: "graphic",
          track: "V2",
          label: "Sandbox Alpha Overlay",
          startFrame: 0,
          durationFrames: 25,
          requiresBake: true,
          bakedAssetRef: "layers/v1-layer-0.webm",
          inSec: 0.4,
        },
        {
          id: "anim:1",
          kind: "graphic",
          track: "V3",
          label: "Animator Overlay",
          startFrame: 10,
          durationFrames: 25,
          requiresBake: true,
          bakedAssetRef: "generated/animator-1.webm",
        },
      ],
    };

    const edit = await createSymbolicDraftEdit("mira", manifest);
    const { ffmpeg } = await import("../library/media/run");
    const layerPath = path.join(editDir(edit.id), "layers", "v1-layer-0.webm");
    const genPath = path.join(editDir(edit.id), "generated", "animator-1.webm");
    mkdirSync(path.dirname(layerPath), { recursive: true });
    mkdirSync(path.dirname(genPath), { recursive: true });
    await ffmpeg([
      "-y",
      "-f", "lavfi", "-i", "color=c=0x22cc88@0.8:s=320x480:r=24:d=2,format=yuva420p",
      "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "200k",
      layerPath,
    ]);
    await ffmpeg([
      "-y",
      "-f", "lavfi", "-i", "color=c=0xff4488@0.8:s=240x360:r=30:d=1,format=yuva420p",
      "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "200k",
      genPath,
    ]);

    // Guard: GET /:id/drafts/:name/export MUST return 409 SYMBOLIC_DRAFT before materialization
    const exportBlocked = await app.request(`/api/editor/${edit.id}/drafts/v1/export?format=otio`, {
      headers: { cookie },
    });
    expect(exportBlocked.status).toBe(409);
    expect(await exportBlocked.json()).toEqual({
      code: "SYMBOLIC_DRAFT",
      error: "Open in Editor to materialize this cut before exporting the timeline.",
    });

    const result = await decomposeManifestToTimeline(manifest, {
      editId: edit.id,
      variant: "v1",
    });

    const v2Item = result.timeline.tracks.V2!.items[0]!;
    const v3Item = result.timeline.tracks.V3!.items[0]!;
    const v2Src = result.timeline.sources[v2Item.src]!;
    const v3Src = result.timeline.sources[v3Item.src]!;

    // Both copied under baked/v1/ (fixing Media Offline in Web NLE & Mac Native Editor)
    expect(v2Src.file).toMatch(/^baked\/v1\/[a-zA-Z0-9._-]+\.webm$/);
    expect(v3Src.file).toMatch(/^baked\/v1\/[a-zA-Z0-9._-]+\.webm$/);
    expect(v2Src.alpha).toBe(true);
    expect(v3Src.alpha).toBe(true);

    // Probed actual dimensions/fps rather than blindly falling back to 1080x1920@25
    expect(v2Src.w).toBe(320);
    expect(v2Src.h).toBe(480);
    expect(Math.round(v2Src.fps)).toBe(24);
    expect(v3Src.w).toBe(240);
    expect(v3Src.h).toBe(360);
    expect(Math.round(v3Src.fps)).toBe(30);

    // Honored sym.inSec (0.4s * 24fps = 10 frames) instead of hardcoding in: 0
    expect(v2Item.in).toBe(Math.round(0.4 * v2Src.fps));
    expect(v3Item.in).toBe(0);

    // Served cleanly by GET /:id/baked/:variant/:file
    for (const rel of [v2Src.file!, v3Src.file!]) {
      const fileName = rel.split("/").pop()!;
      const res = await app.request(`/api/editor/${edit.id}/baked/v1/${fileName}`, {
        headers: { cookie },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("video/webm");
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
  });

  it("buildPlanClosedManifest marks retimed A1 clips requiresBake and preserves V1 zoom/pan/tilt/focus/frame through materialize", async () => {
    const { buildPlanClosedManifest } = await import("./symbolic");
    const tl: Timeline = {
      name: "Planned Framing",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {
        ver_v1: { versionId: "ver_v1", name: "Clip 1", fps: 25, tc: 0, dur: 250, w: 1920, h: 1080 },
      },
      tracks: {
        ...emptyTracks(),
        V1: {
          name: "V1",
          items: [
            {
              src: "ver_v1",
              in: 0,
              len: 100,
              rec: 0,
              zoom: 1.45,
              pan: -40,
              tilt: 25,
              focus: { x: 0.6, y: 0.4 },
              frame: "fit",
            },
          ],
        },
        A1: {
          name: "A1",
          items: [
            { src: "ver_v1", in: 0, len: 50, rec: 0, speed: 1.5 },
            { src: "ver_v1", in: 50, len: 50, rec: 50, speed: 1 },
          ],
        },
      },
      markers: [],
    };

    const manifest = buildPlanClosedManifest(tl, { fps: 25, w: 1080, h: 1920, shots: [] }, { variant: "v1" });
    const a1Retimed = manifest.symbols.find((s) => s.track === "A1" && s.startFrame === 0);
    const a1Normal = manifest.symbols.find((s) => s.track === "A1" && s.startFrame === 50);
    expect(a1Retimed?.requiresBake).toBe(true);
    expect(a1Normal?.requiresBake).toBeUndefined();

    const v1Sym = manifest.symbols.find((s) => s.track === "V1")!;
    expect(v1Sym.meta).toMatchObject({
      zoom: 1.45,
      pan: -40,
      tilt: 25,
      focus: { x: 0.6, y: 0.4 },
      frame: "fit",
    });

    const materialized = await decomposeManifestToTimeline(manifest, {
      resolveSource: (id) => tl.sources[id] ?? null,
      bakeClip: async (sym) => ({ file: `baked/v1/${sym.id.replace(/:/g, "_")}.wav`, fps: 25, dur: sym.durationFrames }),
    });
    const matV1 = materialized.timeline.tracks.V1.items[0]!;
    expect(matV1.zoom).toBe(1.45);
    expect(matV1.pan).toBe(-40);
    expect(matV1.tilt).toBe(25);
    expect(matV1.focus).toEqual({ x: 0.6, y: 0.4 });
    expect(matV1.frame).toBe("fit");
  });

  it("enforces DRAFT regex in saveDraft, markDraft, markDraftSync, and draftManifestPath", async () => {
    const { markDraft, markDraftSync } = await import("./store");
    const edit = (await createEdit("mira", { name: "Draft Name Guard" }, false, undefined, homeOf("mira")))!;
    const tl = baseTimeline("Guard");
    for (const bad of ["../../../users", "hero", "v0", "s0", "v100", "../v1"]) {
      await expect(saveDraft(edit.id, bad, { timeline: tl, notes: [] })).rejects.toThrow(/Invalid draft name/i);
      await expect(markDraft(edit.id, bad, { timeline: tl, notes: [] })).rejects.toThrow(/Invalid draft name/i);
      expect(() => markDraftSync(edit.id, bad, { timeline: tl, notes: [] })).toThrow(/Invalid draft name/i);
      expect(() => draftManifestPath(edit.id, bad)).toThrow(/Invalid draft name/i);
    }
    for (const good of ["v10", "s1", "s12"]) {
      await expect(saveDraft(edit.id, good, { timeline: tl, notes: [] })).resolves.toBeUndefined();
      expect(draftManifestPath(edit.id, good)).toContain(`${good}.manifest.json`);
    }
  });

  it("rejects cross-workspace symbols[].src in POST /symbolic-map with 403", async () => {
    const cookie = await cookieOf("mira");
    const edit = (await createEdit("mira", { name: "Cross WS Guard" }, false, undefined, homeOf("mira")))!;
    await saveDraft(edit.id, "v1", { timeline: baseTimeline("Cross WS Guard"), notes: [] });

    libraryDb().exec(`
      INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, settings, created_at)
      VALUES ('lib_alex_ws', '${homeOf("alex")}', 'Alex Private', 'local', '{"upload":"all"}', 0);
      INSERT OR IGNORE INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at)
      VALUES ('ast_alex_1', 'lib_alex_ws', 'video', 'Private Clip', 'alex', 0, NULL);
      INSERT OR IGNORE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at)
      VALUES ('ver_alex_secret', 'ast_alex_1', 1, 'k_alex', 100, 'sha_alex', 'ready', 'alex', 0);
    `);

    const res = await app.request(`/api/editor/${edit.id}/drafts/v1/symbolic-map`, {
      method: "POST",
      ...jsonReq(
        {
          generator: "unified_canvas",
          durationFrames: 100,
          symbols: [
            {
              id: "scene:foreign",
              kind: "scene",
              track: "V1",
              label: "Foreign Clip",
              startFrame: 0,
              durationFrames: 100,
              src: "ver_alex_secret",
            },
          ],
        },
        cookie,
      ),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "forbidden" });
  });

  it("deduplicates baked filenames on disk when distinct symbol IDs normalize to the same stem (fx:1 vs fx_1)", async () => {
    const edit = (await createEdit("mira", { name: "Bake Collision" }, false, undefined, homeOf("mira")))!;
    const manifest: ClosedManifest = {
      version: 1,
      generator: "unified_canvas",
      masterPath: MASTER_VIDEO_ONLY,
      width: 160,
      height: 284,
      fps: 25,
      durationFrames: 100,
      recipeRef: "recipes/collision.json",
      createdAt: Date.now(),
      symbols: [
        { id: "fx:1", kind: "scene", track: "V1", label: "FX Colon", startFrame: 0, durationFrames: 50, requiresBake: true },
        { id: "fx_1", kind: "scene", track: "V1", label: "FX Underscore", startFrame: 50, durationFrames: 50, requiresBake: true },
      ],
    };

    const mat = await decomposeManifestToTimeline(manifest, {
      editId: edit.id,
      variant: "v1",
      workspaceId: edit.workspaceId,
    });
    const v1Items = mat.timeline.tracks.V1.items;
    expect(v1Items).toHaveLength(2);
    const fileA = mat.timeline.sources[v1Items[0]!.src]?.file;
    const fileB = mat.timeline.sources[v1Items[1]!.src]?.file;
    expect(fileA).toBeTruthy();
    expect(fileB).toBeTruthy();
    expect(fileA).not.toBe(fileB);
    expect(existsSync(path.join(editDir(edit.id), fileA!))).toBe(true);
    expect(existsSync(path.join(editDir(edit.id), fileB!))).toBe(true);
  });

  it("buildAnimatorClosedManifest emits full comp duration for single-layer comp shorter than meta.seconds and passes verifyMaterializeParity", async () => {
    const { buildAnimatorClosedManifest } = await import("./symbolic");
    const manifest = buildAnimatorClosedManifest(
      {
        id: "anim_short_layer",
        name: "Short Layer Title",
        width: 1080,
        height: 1920,
        fps: 30,
        seconds: 3,
        mode: "cutaway",
        layers: [{ index: 1, name: "Title", type: "text", inPoint: 0.5, outPoint: 2.0, enabled: true }],
      },
      { masterPath: "previews/v1.mp4" },
    );

    expect(manifest.durationFrames).toBe(90);
    expect(manifest.symbols).toHaveLength(1);
    expect(manifest.symbols[0]!.startFrame).toBe(0);
    expect(manifest.symbols[0]!.durationFrames).toBe(90);
    expect(manifest.symbols[0]!.meta?.layers).toEqual([
      expect.objectContaining({ name: "Title", inPoint: 0.5, outPoint: 2.0 }),
    ]);

    const mat = await decomposeManifestToTimeline(manifest, {
      bakeClip: async (sym) => ({ file: `baked/v1/${sym.id.replace(/:/g, "_")}.mp4`, fps: 30, dur: sym.durationFrames }),
    });
    expect(mat.durationFrames).toBe(90);
    const parity = await verifyMaterializeParity({
      expectedFrames: manifest.durationFrames,
      actualFrames: mat.durationFrames,
    });
    expect(parity.ok).toBe(true);
  });

  it("does not double-duck A2 music symbols marked preDucked in Pass 1", async () => {
    const manifest: ClosedManifest = {
      version: 1,
      generator: "render_sandbox",
      masterPath: "previews/v1.mp4",
      width: 1080,
      height: 1920,
      fps: 30,
      durationFrames: 90,
      recipeRef: "drafts/v1.recipe.json",
      createdAt: Date.now(),
      symbols: [
        { id: "scene:1", kind: "scene", track: "V1", label: "Host", startFrame: 0, durationFrames: 90, src: "src-v1" },
        { id: "voice:1", kind: "voice", track: "A1", label: "Voice", startFrame: 0, durationFrames: 90, src: "src-v1", gainDb: 2.5 },
        { id: "music:1", kind: "music", track: "A2", label: "Bed", startFrame: 0, durationFrames: 90, src: "src-music", gainDb: -26, meta: { preDucked: true } },
      ],
    };

    const mat = await decomposeManifestToTimeline(manifest);
    const musicItem = mat.timeline.tracks.A2.items[0]!;
    expect(musicItem.gainDb).toBe(-26);
    expect((musicItem as { keys?: { gain_db?: unknown } }).keys?.gain_db).toBeUndefined();
  });

  it("verifyMaterializeParity uses chunked audio mixdown cleanly when materialized timeline has > 24 audio clips", async () => {
    // 30 sequential 8-frame clips (= 240 frames = 9.6s at 25fps) exceeds SFX_MIX_CHUNK_SIZE (24)
    const clipCount = 30;
    const clipFrames = 8;
    const totalFrames = clipCount * clipFrames;
    const tl: Timeline = {
      name: "Long Cut Parity",
      fps: 25,
      width: 160,
      height: 284,
      sources: {
        master_va: { versionId: "master_va", name: "Master VA", fps: 25, tc: 0, dur: 250, w: 160, h: 284, sound: true },
      },
      tracks: {
        ...emptyTracks(),
        A1: {
          name: "A1",
          items: Array.from({ length: clipCount }, (_, idx) => ({
            src: "master_va",
            in: idx * clipFrames,
            len: clipFrames,
            rec: idx * clipFrames,
          })),
        },
      },
      markers: [],
    };

    const parity = await verifyMaterializeParity({
      expectedFrames: totalFrames,
      actualFrames: totalFrames,
      masterPath: MASTER_VIDEO_AUDIO,
      timeline: tl,
      resolveAudioFile: () => MASTER_VIDEO_AUDIO,
    });
    expect(parity.ok).toBe(true);
    if (parity.ok) {
      expect(parity.audioParity).toBe("verified");
      expect(parity.masterLufs).not.toBeNull();
      expect(parity.materializedLufs).not.toBeNull();
    }
  }, 45_000);

  it("materializeStep cleans up stale revise-req.json sidecar after marking symbolic.materialized = true", async () => {
    const { reviseReqPath } = await import("./revise");
    const manifest: ClosedManifest = {
      version: 1,
      generator: "render_sandbox",
      masterPath: MASTER_VIDEO_AUDIO,
      width: 160,
      height: 284,
      fps: 25,
      durationFrames: 50,
      recipeRef: "drafts/v1.recipe.json",
      createdAt: Date.now(),
      symbols: [
        { id: "scene:1", kind: "scene", track: "V1", label: "Scene 1", startFrame: 0, durationFrames: 50, requiresBake: true },
      ],
    };
    const edit = await createSymbolicDraftEdit("mira", manifest);
    const reqPath = reviseReqPath(edit.id, "v1");
    mkdirSync(path.dirname(reqPath), { recursive: true });
    writeFileSync(reqPath, JSON.stringify({ note: "stale pre-materialize revise request" }));
    expect(existsSync(reqPath)).toBe(true);

    await materializeStep(edit.id, "v1", {
      edit,
      variant: "v1",
      job: {
        id: 901,
        workspace_id: edit.workspaceId,
        edit_id: edit.id,
        version_id: `${edit.id}:v1`,
        kind: "materialize",
        state: "running",
        actor: "mira",
        attempts: 1,
        error: null,
        created_at: 0,
        lease_until: null,
        line: null,
      } as never,
      signal: new AbortController().signal,
    });

    expect(readDraft(edit.id, "v1")?.symbolic?.materialized).toBe(true);
    expect(existsSync(reqPath)).toBe(false);
  }, 45_000);
});


