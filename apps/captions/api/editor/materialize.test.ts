import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  it("decomposes mixed native/baked manifest: V1 framing, card reuse, baked effects on V2..V9, A2 ducking, A3..A9 SFX", async () => {
    const edit = (await createEdit("mira", { name: "Decompose Test" }, false, undefined, homeOf("mira")))!;
    const cardPath = path.join(editDir(edit.id), "cards", "v1", "c1.webm");
    mkdirSync(path.dirname(cardPath), { recursive: true });
    writeFileSync(cardPath, "fake-webm-card");

    const manifest: ClosedManifest = {
      version: 1,
      generator: "unified_canvas",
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
        // Baked V1 scene (requiresBake)
        { id: "scene:2", kind: "scene", track: "V1", label: "3D Outro", startFrame: 150, durationFrames: 100, requiresBake: true },
        // Graphic referencing existing card file cards/v1/c1.webm -> reused natively
        { id: "graphic:1", kind: "graphic", track: "V2", label: "Stat Card", startFrame: 25, durationFrames: 75, meta: { cardId: "c1" } },
        // Unsupported particle/shader effect overlapping V2 -> baked onto V3 with baked:true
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

    expect(result.durationFrames).toBe(250);
    expect(result.nativeCount).toBe(5); // scene:1, graphic:1 (card reuse), voice:1, music:1, sfx:1
    expect(result.bakedCount).toBe(3); // scene:2, effect:1, sfx:2

    // V1 native framing + baked fallback
    const v1 = result.timeline.tracks.V1.items as MaterializedItem[];
    expect(v1).toHaveLength(2);
    expect(v1[0]!.src).toBe("src-cam-1");
    expect(v1[0]!.in).toBe(50); // 2s * 25fps
    expect(v1[0]!.zoom).toBeGreaterThan(3); // 16:9 filled into 9:16
    expect(v1[0]!.baked).toBeUndefined();
    expect(v1[1]!.baked).toBe(true);
    expect(v1[1]!.symbolId).toBe("scene:2");
    expect(v1[1]!.manifestRef).toBe("drafts/v1.manifest.json");

    // V2 reused card + V3 baked effect (non-overlapping lane allocation)
    const v2 = result.timeline.tracks.V2.items as MaterializedItem[];
    const v3 = (result.timeline.tracks.V3?.items ?? []) as MaterializedItem[];
    expect(v2).toHaveLength(1);
    expect(result.timeline.sources[v2[0]!.src]?.file).toBe("cards/v1/c1.webm");
    expect(v2[0]!.baked).toBeUndefined();
    expect(v3).toHaveLength(1);
    expect(v3[0]!.baked).toBe(true);
    expect(v3[0]!.symbolId).toBe("effect:1");
    expect(result.timeline.sources[v3[0]!.src]?.alpha).toBe(true);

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

  it("enforces parity verification gate: rejects >1 frame drift, preserves materialized=false and Review untouched", async () => {
    const added = (await addVersion(
      undefined,
      { owner: "mira", name: "Parity Asset", mime: "video/mp4", bytes: 10 },
      async (dest) => writeFileSync(dest, "fake"),
    ))!;

    const driftedManifest: ClosedManifest = {
      version: 1,
      generator: "animator",
      width: 1080,
      height: 1920,
      fps: 25,
      durationFrames: 300, // expects 300 frames, but symbols only span 120 frames (drift = 180 > 1)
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

    // Trigger materialize twice -> idempotent 202 with same jobId, no duplicate rows
    const r1 = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize`, { method: "POST", headers: { cookie } });
    expect(r1.status).toBe(202);
    const b1 = (await r1.json()) as { status: string; jobId: number; editorHref: string };
    expect(b1.status).toBe("running");
    expect(b1.editorHref).toBe(`/editor/${edit.id}/v1`);

    const r2 = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize`, { method: "POST", headers: { cookie } });
    expect(r2.status).toBe(202);
    const b2 = (await r2.json()) as { status: string; jobId: number };
    expect(b2.jobId).toBe(b1.jobId);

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

  it("exposes timeline_map_emit in MCP core tools, dispatches to /symbolic-map, and includes Closed-First guidance in EDITOR_GUIDE", async () => {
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
    expect(seen[0]!.body).toMatchObject({ generator: "unified_canvas", durationFrames: 120 });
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

  it("enforces ±1 frame duration parity and ±1.5 LUFS loudness parity in verifyMaterializeParity", async () => {
    const ok = await verifyMaterializeParity({
      expectedFrames: 250,
      actualFrames: 251,
      masterPath: "/virtual/master.mp4",
      materializedAudioPath: "/virtual/mat.wav",
      measureLufs: async (p) => (p.includes("master") ? -14.2 : -15.4),
    });
    expect(ok).toEqual({ ok: true, masterLufs: -14.2, materializedLufs: -15.4 });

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
  });
});
