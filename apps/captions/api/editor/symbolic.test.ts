import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ClosedManifest } from "../../contracts/closed-manifest";
import type { Timeline } from "../../contracts/editor";
import type { TimelineView } from "../../contracts/edit-timeline";
import type { EditMeta } from "./store";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-symbolic-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-symbolic-secret";

const { createUser, setOff } = await import("../users");
const app = (await import("../boot")).default;
const { addVersion, fileTimelineView, readMeta, reviewVersionDir } = await import("../review");
const {
  buildClosedManifest,
  detectSceneBoundaries,
  draftManifestPath,
  fileSymbolicReviewMap,
  manifestToTimelineView,
  readClosedManifest,
  reviewManifestPath,
  writeClosedManifest,
} = await import("./symbolic");
const { saveDraft, saveEdit, saveStep, readStep } = await import("./store");
const { fileInReview, previewFile } = await import("./preview");
const { cutMedia } = await import("./ended");
const { emptyTracks } = await import("./timeline");

let cookie = "";

beforeAll(async () => {
  setOff(createUser("symmaker", "password1", { role: "user" }), []);
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "symmaker", password: "password1" }),
  });
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("symbolic closed-first manifest builder & TimelineView projection", () => {
  it("builds a deterministic ClosedManifest with declared scenes, graphics, effects, non-overlapping A3..A9 card cues, and voice span", async () => {
    const manifest = await buildClosedManifest({
      fps: 30,
      width: 1080,
      height: 1920,
      durationFrames: 300,
      generator: "closed_pipeline",
      recipeRef: "recipes/hook-v1.json",
      declaredSymbols: [
        { id: "", kind: "scene", track: "V1", label: "Hook", startFrame: 0, durationFrames: 120, src: "cam_1", inSec: 1.5 },
        { id: "", kind: "scene", track: "V1", label: "Body", startFrame: 120, durationFrames: 180, src: "cam_1", inSec: 5.5 },
        { id: "", kind: "graphic", track: "V2", label: "Title Card", startFrame: 15, durationFrames: 60 },
        { id: "", kind: "effect", track: "V3", label: "Whip Flash", startFrame: 115, durationFrames: 12 },
      ],
      cardCues: [
        // Two overlapping cues at t=1.0s (frame 30) and t=1.1s (frame 33) -> must split across A3 and A4
        { cardId: "c1", offsetS: 0.5, at: 0.5, kind: "pop", label: "badge lands" },
        { cardId: "c1", offsetS: 0.5, at: 0.6, kind: "whoosh", label: "card slides in" },
        // A later non-overlapping cue at t=4.0s (frame 120) -> reuses A3
        { cardId: "c2", offsetS: 3.0, at: 1.0, kind: "impact", label: "stat slam" },
      ],
      words: [
        { w: "Here", at: 0.2, end: 0.5 },
        { w: "is", at: 0.5, end: 0.7 },
        { w: "the", at: 0.7, end: 0.9 },
        { w: "point", at: 8.5, end: 9.2 },
      ],
      markers: [{ frame: 120, label: "Beat drop", color: "Red" }],
    });

    expect(manifest.version).toBe(1);
    expect(manifest.generator).toBe("closed_pipeline");
    expect(manifest.fps).toBe(30);
    expect(manifest.durationFrames).toBe(300);
    expect(manifest.recipeRef).toBe("recipes/hook-v1.json");
    expect(manifest.markers).toEqual([{ frame: 120, label: "Beat drop", color: "Red" }]);

    const byId = new Map(manifest.symbols.map((s) => [s.id, s]));
    expect(byId.get("scene:1")).toMatchObject({
      kind: "scene",
      track: "V1",
      label: "Hook",
      startFrame: 0,
      durationFrames: 120,
      src: "cam_1",
      inSec: 1.5,
    });
    expect(byId.get("scene:1")?.requiresBake).toBeUndefined();
    expect(byId.get("scene:2")).toMatchObject({ kind: "scene", track: "V1", startFrame: 120, durationFrames: 180 });
    expect(byId.get("graphic:1")).toMatchObject({ kind: "graphic", track: "V2", label: "Title Card", startFrame: 15, durationFrames: 60 });
    // Effects always require bake
    expect(byId.get("effect:1")).toMatchObject({ kind: "effect", track: "V3", label: "Whip Flash", requiresBake: true });

    // Voice span emitted on A1 covering 0.2s..9.2s -> frames 6..276
    expect(byId.get("voice:1")).toMatchObject({
      kind: "voice",
      track: "A1",
      label: "Voice",
      startFrame: 6,
      durationFrames: 270,
    });

    // SFX cues on non-overlapping A3..A9 lanes
    const sfx = manifest.symbols.filter((s) => s.kind === "sfx");
    expect(sfx).toHaveLength(3);
    const sfx1 = byId.get("sfx:1")!;
    const sfx2 = byId.get("sfx:2")!;
    const sfx3 = byId.get("sfx:3")!;
    expect(sfx1.startFrame).toBe(30);
    expect(sfx2.startFrame).toBe(33);
    expect(sfx3.startFrame).toBe(120);
    expect(sfx1.track).toBe("A3");
    expect(sfx2.track).toBe("A4");
    expect(sfx3.track).toBe("A3");
    expect(sfx1.meta).toEqual({ cueKind: "pop", cardId: "c1", cueLabel: "badge lands" });
  });

  it("falls back to a single scene:1 spanning 0..durationFrames when zero symbols are declared and detectCuts is false", async () => {
    const manifest = await buildClosedManifest({
      fps: 25,
      width: 1920,
      height: 1080,
      durationFrames: 250,
      generator: "unified_canvas",
      recipeRef: "canvas/scene.json",
      detectCuts: false,
    });

    expect(manifest.symbols).toEqual([
      {
        id: "scene:1",
        kind: "scene",
        track: "V1",
        label: "Scene 1",
        startFrame: 0,
        durationFrames: 250,
        requiresBake: true,
      },
    ]);
  });

  it("gracefully degrades detectSceneBoundaries to [0, durationFrames] when mp4 does not exist", async () => {
    const cuts = await detectSceneBoundaries(path.join(dir, "does-not-exist.mp4"), 30, 180);
    expect(cuts).toEqual([0, 180]);
  });

  it("projects ClosedManifest into sorted Review tracks with symbolic metadata, symbolId, symbolKind, and baked flags", async () => {
    const manifest = await buildClosedManifest({
      fps: 25,
      width: 1080,
      height: 1920,
      durationFrames: 200,
      generator: "animator",
      recipeRef: "animator/episode-1.json",
      declaredSymbols: [
        { id: "scene:1", kind: "scene", track: "V1", label: "Intro", startFrame: 0, durationFrames: 100 },
        { id: "scene:2", kind: "scene", track: "V1", label: "Outro", startFrame: 100, durationFrames: 100, src: "native_clip_2" },
        { id: "graphic:1", kind: "graphic", track: "V2", label: "Lower Third", startFrame: 10, durationFrames: 50 },
        { id: "effect:1", kind: "effect", track: "V3", label: "Glow", startFrame: 20, durationFrames: 30, src: "fx_src" },
        { id: "music:1", kind: "music", track: "A2", label: "Theme", startFrame: 0, durationFrames: 200, src: "song_1" },
      ],
      cardCues: [{ at: 1.0, kind: "pop", label: "logo pop" }],
      detectCuts: false,
    });

    const view = manifestToTimelineView(
      manifest,
      {
        materialized: false,
        manifestRef: "review/a1/v1/manifest.json",
        editId: "edit-1",
        variant: "v1",
      },
      { words: [{ t: "Hello", rs: 0, re: 10 }] },
    );

    expect(view.symbolic).toEqual({
      generator: "animator",
      materialized: false,
      manifestRef: "review/a1/v1/manifest.json",
      editId: "edit-1",
      variant: "v1",
    });
    expect(view.tracks.map((t) => t.id)).toEqual(["V1", "V2", "V3", "A2", "A3"]);
    expect(view.tracks.map((t) => t.name)).toEqual(["Scenes", "Graphics", "Effects", "Music", "SFX"]);

    const v1 = view.tracks[0]!.items;
    expect(v1[0]).toMatchObject({
      key: "V1:scene:1",
      track: "V1",
      rec: 0,
      len: 100,
      label: "Intro",
      symbolId: "scene:1",
      symbolKind: "scene",
      baked: true, // animator without native src
    });
    expect(v1[1]).toMatchObject({
      key: "V1:scene:2",
      track: "V1",
      rec: 100,
      len: 100,
      label: "Outro",
      src: "native_clip_2",
      symbolId: "scene:2",
      symbolKind: "scene",
      baked: false, // native src present
    });

    // Effect always baked even with src
    expect(view.tracks[2]!.items[0]).toMatchObject({
      key: "V3:effect:1",
      symbolId: "effect:1",
      symbolKind: "effect",
      baked: true,
    });

    expect(view.words).toEqual([{ t: "Hello", rs: 0, re: 10 }]);
  });

  it("reads and writes ClosedManifest atomically and returns null for corrupt files", async () => {
    const file = path.join(dir, "manifests", "roundtrip.manifest.json");
    const manifest = await buildClosedManifest({
      fps: 24,
      width: 1280,
      height: 720,
      durationFrames: 120,
      generator: "external_closed",
      recipeRef: "ext/cut.json",
      detectCuts: false,
    });
    await writeClosedManifest(file, manifest);
    expect(readClosedManifest(file)).toEqual(manifest);

    const corrupt = path.join(dir, "manifests", "bad.json");
    writeFileSync(corrupt, "{not valid json");
    expect(readClosedManifest(corrupt)).toBeNull();
    expect(readClosedManifest(path.join(dir, "manifests", "missing.json"))).toBeNull();
  });
});

describe("fileSymbolicReviewMap, Review version symbolic summary & cutMedia", () => {
  const createStubAsset = async (name: string) => {
    const srcTmp = path.join(dir, `${randomUUID()}.mp4`);
    writeFileSync(srcTmp, "stub-mp4-bytes");
    const added = await addVersion(
      undefined,
      { owner: "symmaker", name, mime: "video/mp4", bytes: 14 },
      async (dest) => {
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, "stub-mp4-bytes");
      },
    );
    expect(added).not.toBeNull();
    return added!;
  };

  it("writes manifest.json + stamps version.symbolic via fileSymbolicReviewMap while leaving legacy versions clean", async () => {
    const editId = randomUUID();
    const variant = "v1";

    // 1) Symbolic Review version
    const symAdded = await createStubAsset("Symbolic Cut.mp4");
    const manifest: ClosedManifest = await buildClosedManifest({
      fps: 25,
      width: 1080,
      height: 1920,
      durationFrames: 150,
      generator: "unified_canvas",
      recipeRef: "canvas/v1.json",
      detectCuts: false,
    });

    const filed = await fileSymbolicReviewMap({
      assetId: symAdded.meta.id,
      versionN: symAdded.n,
      manifest,
      editId,
      variant,
      materialized: false,
    });

    expect(filed.manifestPath).toBe(reviewManifestPath(symAdded.meta.id, symAdded.n));
    expect(filed.manifestPath).toBe(path.join(reviewVersionDir(symAdded.meta.id, symAdded.n), "manifest.json"));
    expect(existsSync(filed.manifestPath)).toBe(true);
    expect(readClosedManifest(filed.manifestPath)).toEqual(manifest);
    // Also persisted beside the draft
    expect(readClosedManifest(draftManifestPath(editId, variant))).toEqual(manifest);

    // Check Review metadata on disk
    const meta = await readMeta(symAdded.meta.id);
    const ver = meta?.versions.find((v) => v.n === symAdded.n);
    expect(ver?.timelineFile).toBe("symbolic.view.json");
    expect(ver?.symbolic).toEqual({
      materialized: false,
      generator: "unified_canvas",
      editId,
      variant,
    });

    // Check GET /api/review/assets/:id exposes symbolic to manage user
    const res = await app.request(`/api/review/assets/${symAdded.meta.id}`, {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { asset: { versions: Array<{ n: number; symbolic?: unknown; timelineFile?: string }> } };
    expect(body.asset.versions[0]?.timelineFile).toBe("symbolic.view.json");
    expect(body.asset.versions[0]?.symbolic).toEqual({
      materialized: false,
      generator: "unified_canvas",
      editId,
      variant,
    });

    // 2) Legacy non-symbolic Review version leaves version.symbolic === undefined
    const legacyAdded = await createStubAsset("Legacy Cut.mp4");
    const legacyView: TimelineView = {
      name: "Legacy",
      fps: 25,
      duration: 100,
      width: 1080,
      height: 1920,
      tracks: [{ id: "V1", name: "Speaker", items: [{ key: "V1:0", track: "V1", rec: 0, len: 100, label: "Clip 1" }] }],
      markers: [],
      words: [],
      flags: [],
    };
    await fileTimelineView(legacyAdded.meta.id, legacyAdded.n, "v1-1.view.json", legacyView);

    const legacyMeta = await readMeta(legacyAdded.meta.id);
    const legacyVer = legacyMeta?.versions.find((v) => v.n === legacyAdded.n);
    expect(legacyVer?.timelineFile).toBe("v1-1.view.json");
    expect(legacyVer?.symbolic).toBeUndefined();

    const legacyRes = await app.request(`/api/review/assets/${legacyAdded.meta.id}`, {
      headers: { cookie },
    });
    const legacyBody = (await legacyRes.json()) as { asset: { versions: Array<{ n: number; symbolic?: unknown }> } };
    expect(legacyBody.asset.versions[0]?.symbolic).toBeUndefined();
  });

  it("includes draft.symbolic on Cut returned by cutMedia and omits it for legacy drafts", async () => {
    const editId = randomUUID();
    const edit: EditMeta = {
      id: editId,
      name: "Symbolic Cut Media",
      brief: "",
      script: "",
      versions: 1,
      targetS: 30,
      brollCollectionId: null,
      framing: { punch: 1 },
      flags: {},
      workspaceId: "symmaker",
      createdBy: "symmaker",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sources: [],
      bundle: { designSystem: "plain", grade: "none", voiceMix: "level", sfxSet: "none" },
    };
    await saveEdit(edit);

    const tl: Timeline = {
      name: "Symbolic Cut Media",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {},
      tracks: emptyTracks(),
      markers: [],
    };

    const symMeta = {
      generator: "closed_pipeline" as const,
      materialized: false,
      manifestRef: `review/asset-1/v1/manifest.json`,
      editId,
      variant: "v1",
    };

    await saveDraft(editId, "v1", { timeline: tl, notes: [], symbolic: symMeta });
    await saveDraft(editId, "v2", { timeline: tl, notes: [] });
    await saveStep(editId, "review", {
      v1: { assetId: "asset-1", n: 1 },
      v2: { assetId: "asset-2", n: 1 },
    });

    const symCut = cutMedia(edit, "v1");
    expect(symCut?.cut?.symbolic).toEqual(symMeta);

    const legacyCut = cutMedia(edit, "v2");
    expect(legacyCut?.cut).toBeDefined();
    expect(legacyCut?.cut?.symbolic).toBeUndefined();
  });

  it("files symbolic TimelineView from ClosedManifest in fileInReview for unmaterialized symbolic drafts", async () => {
    const editId = randomUUID();
    const edit: EditMeta = {
      id: editId,
      name: "Symbolic Preview Filing",
      brief: "",
      script: "",
      versions: 1,
      targetS: 30,
      brollCollectionId: null,
      framing: { punch: 1 },
      flags: {},
      workspaceId: "symmaker",
      createdBy: "symmaker",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sources: [],
      bundle: { designSystem: "plain", grade: "none", voiceMix: "level", sfxSet: "none" },
    };
    await saveEdit(edit);

    const tl: Timeline = {
      name: "Symbolic Preview Filing",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {},
      tracks: emptyTracks(),
      markers: [],
    };
    const manifest = await buildClosedManifest({
      fps: 25,
      width: 1080,
      height: 1920,
      durationFrames: 125,
      generator: "animator",
      recipeRef: "animator/preview.json",
      declaredSymbols: [
        { id: "scene:1", kind: "scene", track: "V1", label: "Opening", startFrame: 0, durationFrames: 125 },
        { id: "effect:1", kind: "effect", track: "V3", label: "Glitch", startFrame: 50, durationFrames: 10 },
      ],
      detectCuts: false,
    });
    await writeClosedManifest(draftManifestPath(editId, "v1"), manifest);
    await saveDraft(editId, "v1", {
      timeline: tl,
      notes: [],
      symbolic: {
        generator: "animator",
        materialized: false,
        manifestRef: "drafts/v1.manifest.json",
        editId,
        variant: "v1",
      },
    });

    const out = previewFile(editId, "v1");
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, "stub-mp4-bytes");

    await fileInReview(edit, "v1", tl, [], "symmaker");

    const rev = readStep(editId, "review")?.v1;
    expect(rev).toBeDefined();
    const meta = await readMeta(rev!.assetId);
    const ver = meta?.versions.find((v) => v.n === rev!.n);
    expect(ver?.timelineFile).toBe("symbolic.view.json");
    expect(ver?.symbolic).toEqual({
      materialized: false,
      generator: "animator",
      editId,
      variant: "v1",
    });
    expect(readClosedManifest(reviewManifestPath(rev!.assetId, rev!.n))).toEqual(manifest);
  });
});
