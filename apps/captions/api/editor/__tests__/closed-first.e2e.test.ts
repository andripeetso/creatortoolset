import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "../../../contracts/assistant";
import type { ClosedManifest } from "../../../contracts/closed-manifest";
import type { Item, Timeline } from "../../../contracts/editor";
import type { ItemEdit } from "../../../contracts/edit-timeline";
import type { JobRow } from "../../library/jobs";
import type { MaterializedItem } from "../materialize";
import type { SfxSound } from "../sfx";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "closed-first-e2e-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "closed-first-e2e-secret";
process.env.PUBLIC_ORIGIN = "https://closed-first.example";

const E2E_MASTER_MP4 = path.join(dir, "e2e-master.mp4");
execFileSync(
  "ffmpeg",
  [
    "-y",
    "-f", "lavfi", "-i", "color=c=#335577:s=160x284:r=25:d=10",
    "-an",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    E2E_MASTER_MP4,
  ],
  { stdio: "pipe" },
);

// Tiny test tool that opens a running cut work card (`cut:<editId>:<variant>`) in chat for Scenario D's `runEnded` check
const { MODULES } = await import("../../mcp-tools");
MODULES.push({
  defs: [
    {
      name: "e2e_cut_card",
      description: "Starts a test cut work card.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" }, variant: { type: "string" } },
      },
    },
  ],
  handlers: { e2e_cut_card: async (a) => ({ id: a.id }) },
  work: (name, a) =>
    name === "e2e_cut_card"
      ? {
          card: {
            id: `cut:${a.id}:${a.variant}`,
            kind: "edit" as const,
            title: "Closed-first edit",
            href: `/editor/${a.id}`,
            status: "running" as const,
          },
        }
      : null,
});

const { createUser } = await import("../../users");
const app = (await import("../../boot")).default;
const { pairDevice } = await import("../../lib/devices");
const { saveSettings } = await import("../../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../../contracts/providers");
const { libraryDb } = await import("../../library/db");
const { homeOf } = await import("../../library/access");
const { enqueueJob } = await import("../../library/jobs");
const { writeWorkPrefs } = await import("../../work-prefs");
const { addVersion, readMeta } = await import("../../review");

const { parseEbur128Output } = await import("../audio-qc");
const { cutEnd, cutMoments, laySfx } = await import("../bed");
const { normalizeCardCues, readCardCues, writeCardCues } = await import("../cards/state");
const { sanitizeItemEdits } = await import("../edits");
const { BACKGROUND_KINDS, cutMedia, runEnded } = await import("../ended");
const { nextFor, nextKinds } = await import("../engine");
const { fitted, panLimit, tiltLimit } = await import("../framing");
const { arrangeTimelineSections, mixTimelineAudio, reframeTimeline } = await import("../intent");
const { getMaterializeStatus, materializeStep } = await import("../materialize");
const { compileSymbolicDeltas, readReviewTimelineView } = await import("../revise");
const { SFX_TRACKS } = await import("../sfx");
const { createEdit, editDir, readDraft, saveDraft, saveStep } = await import("../store");
const {
  buildClosedManifest,
  draftManifestPath,
  fileSymbolicReviewMap,
  writeClosedManifest,
} = await import("../symbolic");
const { emptyTracks } = await import("../timeline");

createUser("claire", "password1");
createUser("diego", "password1");
const diegoMac = pairDevice("diego", "Diego's Mac");
await saveSettings(
  {
    ...structuredClone(DEFAULT_SETTINGS),
    instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: diegoMac.device.id }],
  },
  "diego",
);

async function cookieOf(username: string): Promise<string> {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "password1" }),
  });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

const jsonInit = (body: unknown, extra: Record<string, string> = {}) => ({
  headers: { "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});

function blankTimeline(name: string, fps = 30, width = 1080, height = 1920): Timeline {
  return {
    name,
    fps,
    width,
    height,
    sources: {},
    tracks: emptyTracks(),
    markers: [],
  };
}

async function createStubReviewAsset(owner: string, name: string) {
  const added = await addVersion(
    undefined,
    { owner, name, mime: "video/mp4", bytes: 16 },
    async (dest) => writeFileSync(dest, "stub-mp4-payload"),
  );
  expect(added).not.toBeNull();
  return added!;
}

describe("Closed-First Full E2E Harness (T11)", () => {
  describe("Scenario A — Christmas Video 3 (Unified Papercraft / Custom Motion + 0 ms Card-Cue SFX Sync + Audio QC)", () => {
    it("normalizes card cues, syncs SFX on A3..A9 within ±1 frame (0 on A2), flags +12 dB spike & passes -14 LUFS QC, and files symbolic Review map", async () => {
      const edit = (await createEdit("claire", { name: "Christmas Video 3" }, false, undefined, homeOf("claire")))!;
      expect(edit).toBeTruthy();

      const fps = 30;
      const durationFrames = 600; // 20.0 s @ 30 fps

      // 1. Card-cue normalization & persistence (`cue(1.42, "pop", "gift lands")`, `cue(15.0, "tear", "paper wipe")`)
      const rawCues = [
        { at: 15.0, kind: "tear", label: "paper wipe" },
        { at: 1.42, kind: "pop", label: "gift lands" },
        { at: 1.43, kind: "pop", label: "duplicate bounce within 40ms" }, // deduplicated by normalizeCardCues
        { at: -1, kind: "pop", label: "invalid negative" },
      ];
      const normalized = normalizeCardCues(rawCues, 20);
      expect(normalized).toEqual([
        { at: 1.42, kind: "pop", label: "gift lands" },
        { at: 15, kind: "tear", label: "paper wipe" },
      ]);

      await writeCardCues(edit.id, "v1", "c1", rawCues, 20);
      const persistedCues = readCardCues(edit.id, "v1", "c1", 20);
      expect(persistedCues).toEqual(normalized);

      // 2. Timeline card-cue SFX extraction (`cutMoments` + `laySfx`) & track-hygiene sanitizer (`sanitizeItemEdits`)
      const cardTl: Timeline = {
        name: "Christmas Video 3",
        fps,
        width: 1080,
        height: 1920,
        sources: {
          "card-c1": {
            versionId: "card-c1",
            name: "Papercraft Card",
            fps,
            tc: 0,
            dur: durationFrames,
            w: 1080,
            h: 1920,
            file: "cards/v1/c1.webm",
          },
          "music-bed": {
            versionId: "music-bed",
            name: "Sleigh Bells Backing Music",
            fps,
            tc: 0,
            dur: durationFrames,
            w: 0,
            h: 0,
          },
          "sfx-raw": {
            versionId: "sfx-raw",
            name: "Pop Foley SFX",
            fps,
            tc: 0,
            dur: 30,
            w: 0,
            h: 0,
          },
        },
        tracks: {
          ...emptyTracks(),
          V2: {
            name: "Graphics",
            items: [{ src: "card-c1", in: 0, len: durationFrames, rec: 0 }],
          },
          A2: {
            name: "Music",
            items: [{ src: "music-bed", in: 0, len: durationFrames, rec: 0, gainDb: -18 }],
          },
        },
        markers: [],
      };

      const moments = cutMoments(cardTl, { editId: edit.id, variant: "v1" });
      expect(moments).toHaveLength(2);
      expect(moments[0]).toMatchObject({ at: 1.42, kind: "pop", label: "gift lands", source: "card-cue" });
      expect(moments[1]).toMatchObject({ at: 15, kind: "tear", label: "paper wipe", source: "card-cue" });

      const sounds: SfxSound[] = [
        {
          type: "pop",
          src: { versionId: "sfx-pop-1", name: "Pop Crisp", fps, tc: 0, dur: 15, w: 0, h: 0 },
        },
        {
          type: "paper",
          src: { versionId: "sfx-paper-1", name: "Paper Tear", fps, tc: 0, dur: 18, w: 0, h: 0 },
        },
      ];
      const withSfx = laySfx(cardTl, sounds, { editId: edit.id, variant: "v1" });

      // Zero SFX on A2; all card-cue SFX placed on A3..A9 within ±1 frame of cue timestamps
      expect(withSfx.tracks.A2.items).toHaveLength(1);
      expect(withSfx.tracks.A2.items[0]!.src).toBe("music-bed");
      const placedSfx = SFX_TRACKS.flatMap((tid) => (withSfx.tracks[tid]?.items ?? []).map((it) => ({ track: tid, it })));
      expect(placedSfx).toHaveLength(2);
      expect(Math.abs(placedSfx[0]!.it.rec - Math.round(1.42 * fps))).toBeLessThanOrEqual(1);
      expect(Math.abs(placedSfx[1]!.it.rec - Math.round(15.0 * fps))).toBeLessThanOrEqual(1);

      // Sanitizer also enforces A2->A3..A9 track hygiene and clamps rogue +24 dB SFX spikes
      const sanitized = sanitizeItemEdits(cardTl, [
        {
          key: "A2:new1",
          label: "Gift Pop SFX",
          gain: 24,
          add: { track: "A2", src: "sfx-raw", in: 0, len: 15, rec: Math.round(1.42 * fps) },
        },
      ]);
      expect(sanitized.edits[0]!.add?.track).toMatch(/^A[3-9]$/);
      expect(sanitized.edits[0]!.gain).toBeLessThanOrEqual(12);

      // 3. Deterministic Audio QC (`parseEbur128Output`)
      const spikyStderr = [
        "[Parsed_ebur128_0 @ 0x1] t: 0.500000 TARGET:-23 LUFS M: -16.2 S: -16.0 I: -16.0 LUFS LRA: 3.1 LU FTPK: -3.2 -3.1 dBFS TPK: -3.1 -3.1 dBFS",
        "[Parsed_ebur128_0 @ 0x1] t: 1.420000 TARGET:-23 LUFS M: -2.0 S: -4.0 I: -16.0 LUFS LRA: 8.5 LU FTPK: +0.4 +0.2 dBFS TPK: +0.4 +0.2 dBFS",
        "[Parsed_ebur128_0 @ 0x1] t: 15.000000 TARGET:-23 LUFS M: -15.5 S: -15.8 I: -16.0 LUFS LRA: 8.5 LU FTPK: -2.5 -2.6 dBFS TPK: +0.4 +0.2 dBFS",
        "Summary:",
        "  Integrated loudness:",
        "    I:         -16.0 LUFS",
        "  Loudness range:",
        "    LRA:         8.5 LU",
        "  True peak:",
        "    Peak:       +0.4 dBFS",
      ].join("\n");
      const spikyReport = parseEbur128Output(spikyStderr, { hasAudioClips: true });
      expect(spikyReport.issues.map((i) => i.code)).toContain("SFX_SPIKE");
      expect(spikyReport.issues.map((i) => i.code)).toContain("CLIPPING");
      const spikeIssue = spikyReport.issues.find((i) => i.code === "SFX_SPIKE")!;
      expect(spikeIssue.atS).toBeCloseTo(1.42, 2);

      const cleanStderr = [
        "[Parsed_ebur128_0 @ 0x1] t: 0.500000 TARGET:-23 LUFS M: -14.2 S: -14.1 I: -14.0 LUFS LRA: 3.0 LU FTPK: -2.0 -2.1 dBFS TPK: -2.0 -2.1 dBFS",
        "[Parsed_ebur128_0 @ 0x1] t: 1.420000 TARGET:-23 LUFS M: -11.5 S: -11.8 I: -14.0 LUFS LRA: 3.4 LU FTPK: -1.5 -1.6 dBFS TPK: -1.5 -1.6 dBFS",
        "[Parsed_ebur128_0 @ 0x1] t: 15.000000 TARGET:-23 LUFS M: -12.1 S: -12.4 I: -14.0 LUFS LRA: 3.6 LU FTPK: -1.7 -1.8 dBFS TPK: -1.5 -1.6 dBFS",
        "Summary:",
        "  Integrated loudness:",
        "    I:         -14.0 LUFS",
        "  Loudness range:",
        "    LRA:         3.6 LU",
        "  True peak:",
        "    Peak:       -1.5 dBFS",
      ].join("\n");
      const cleanReport = parseEbur128Output(cleanStderr, { hasAudioClips: true });
      expect(cleanReport.integratedLufs).toBe(-14.0);
      expect(cleanReport.truePeakDbtp).toBe(-1.5);
      expect(cleanReport.issues).toEqual([]);

      // 4. Build closed manifest + file symbolic Review map (`fileSymbolicReviewMap`)
      const manifest = await buildClosedManifest({
        fps,
        width: 1080,
        height: 1920,
        durationFrames,
        generator: "unified_canvas",
        recipeRef: "recipes/christmas-video-3.json",
        declaredSymbols: [
          { id: "scene:1", kind: "scene", track: "V1", label: "Papercraft Intro", startFrame: 0, durationFrames: 300 },
          { id: "scene:2", kind: "scene", track: "V1", label: "Gift Reveal", startFrame: 300, durationFrames: 300 },
          { id: "graphic:1", kind: "graphic", track: "V2", label: "Holiday Banner", startFrame: 30, durationFrames: 120, meta: { cardId: "c1" } },
          { id: "music:1", kind: "music", track: "A2", label: "Festive Music Bed", startFrame: 0, durationFrames, src: "music-bed" },
        ],
        cardCues: persistedCues.map((c) => ({ ...c, cardId: "c1" })),
        detectCuts: false,
      });

      const reviewAsset = await createStubReviewAsset("claire", "Christmas Video 3.mp4");
      const { view } = await fileSymbolicReviewMap({
        assetId: reviewAsset.meta.id,
        versionN: reviewAsset.n,
        manifest,
        editId: edit.id,
        variant: "v1",
        materialized: false,
      });

      // Review version meta reflects symbolic unmaterialized state
      const meta = (await readMeta(reviewAsset.meta.id))!;
      const version = meta.versions.find((v) => v.n === reviewAsset.n)!;
      expect(version.symbolic).toMatchObject({
        generator: "unified_canvas",
        materialized: false,
        editId: edit.id,
        variant: "v1",
      });
      expect(view.symbolic?.materialized).toBe(false);

      // Zero SFX on A2; all cue SFX on A3..A9 within ±1 frame of cue timestamps
      const a2Track = view.tracks.find((t) => t.id === "A2");
      expect(a2Track?.items.every((it) => it.symbolKind !== "sfx")).toBe(true);

      const sfxViewItems = view.tracks
        .filter((t) => (SFX_TRACKS as readonly string[]).includes(t.id))
        .flatMap((t) => t.items);
      expect(sfxViewItems).toHaveLength(2);
      const popItem = sfxViewItems.find((it) => it.label.includes("gift lands"))!;
      const tearItem = sfxViewItems.find((it) => it.label.includes("paper wipe"))!;
      expect(popItem).toBeDefined();
      expect(tearItem).toBeDefined();
      expect(Math.abs(popItem.rec - Math.round(1.42 * fps))).toBeLessThanOrEqual(1);
      expect(Math.abs(tearItem.rec - Math.round(15.0 * fps))).toBeLessThanOrEqual(1);

      // Every TimelineView item carries a clickable `symbolId` matching the manifest
      const manifestIds = new Set(manifest.symbols.map((s) => s.id));
      const allViewItems = view.tracks.flatMap((t) => t.items);
      expect(allViewItems.length).toBe(manifest.symbols.length);
      for (const it of allViewItems) {
        expect(typeof it.symbolId).toBe("string");
        expect(it.symbolId!.length).toBeGreaterThan(0);
        expect(manifestIds.has(it.symbolId!)).toBe(true);
      }
    });
  });

  describe("Scenario B — Costa Rica Vlog 2 (150-Clip 9:16 Bulk Reframe + Atomic Section Arrange)", () => {
    it("reframes 150 16:9-in-9:16 clips safely within pan/tilt bounds and rearranges 4 marker sections with 0-frame AV drift", () => {
      const fps = 30;
      const width = 1080;
      const height = 1920;
      const clipLen = 30; // 1 s per clip -> 150 clips = 4500 frames (2.5 min)
      const totalClips = 150;
      const totalFrames = totalClips * clipLen;

      // 4 marker sections covering all 150 clips: Intro (38), Jungle (38), Volcano (38), Beach (36)
      const sectionDefs = [
        { name: "Intro", startClip: 0, clipCount: 38 },
        { name: "Jungle", startClip: 38, clipCount: 38 },
        { name: "Volcano", startClip: 76, clipCount: 38 },
        { name: "Beach", startClip: 114, clipCount: 36 },
      ] as const;

      const sources: Timeline["sources"] = {
        "cam-16x9": { versionId: "cam-16x9", name: "Sony A7 4K", fps, tc: 0, dur: 20_000, w: 1920, h: 1080 },
        "ov-badge": { versionId: "ov-badge", name: "Location Tag", fps, tc: 0, dur: 600, w: 1080, h: 1920 },
        "sfx-whoosh": { versionId: "sfx-whoosh", name: "Whoosh Transition", fps, tc: 0, dur: 30, w: 0, h: 0 },
        "music-vlog": { versionId: "music-vlog", name: "Tropical Music Bed", fps, tc: 0, dur: totalFrames + 300, w: 0, h: 0 },
      };

      const v1Items: Item[] = [];
      const a1Items: Item[] = [];
      for (let i = 0; i < totalClips; i++) {
        const rec = i * clipLen;
        const link = `clip_${i}`;
        v1Items.push({
          src: "cam-16x9",
          in: i * clipLen,
          len: clipLen,
          rec,
          link,
          // Deliberately inject extreme out-of-bounds pan/tilt on alternating clips to verify clamping
          ...(i % 3 === 0 ? { pan: 5000, tilt: -5000 } : i % 3 === 1 ? { pan: -4500, tilt: 4500 } : {}),
        });
        a1Items.push({
          src: "cam-16x9",
          in: i * clipLen,
          len: clipLen,
          rec,
          link,
        });
      }

      // One V2 overlay and one A3 SFX per section, pinned at known frame offsets inside each section
      const v2Items: Item[] = sectionDefs.map((sec, idx) => ({
        src: "ov-badge",
        in: 0,
        len: 45,
        rec: sec.startClip * clipLen + 60, // anchored at +60 frames into the section (clip startClip + 2)
        link: `ov_${idx}`,
      }));
      const a3Items: Item[] = sectionDefs.map((sec, idx) => ({
        src: "sfx-whoosh",
        in: 0,
        len: 18,
        rec: sec.startClip * clipLen + 150, // anchored at +150 frames into the section (clip startClip + 5)
        gainDb: -12,
        link: `sfx_${idx}`,
      }));

      const vlogTimeline: Timeline = {
        name: "Costa Rica Vlog 2",
        fps,
        width,
        height,
        sources,
        tracks: {
          ...emptyTracks(),
          V1: { name: "Speaker", items: v1Items },
          V2: { name: "Overlays", items: v2Items },
          A1: { name: "Voice", items: a1Items },
          A2: {
            name: "Music",
            items: [{ src: "music-vlog", in: 0, len: totalFrames, rec: 0, gainDb: -16 }],
          },
          A3: { name: "SFX", items: a3Items },
        },
        markers: sectionDefs.map((sec) => ({
          rec: sec.startClip * clipLen,
          name: sec.name,
          color: "BLUE",
          note: "",
        })),
      };

      // 1 atomic bulk reframe across all 150 clips
      const reframed = reframeTimeline(vlogTimeline, { mode: "fill" });
      expect(reframed.updated).toBe(150);
      expect(reframed.skipped).toBe(0);

      const srcFit = fitted(sources["cam-16x9"]!, width, height);
      for (const item of reframed.timeline.tracks.V1.items) {
        const z = item.zoom ?? 1;
        expect(z).toBeGreaterThan(3); // 16:9 filling 9:16 canvas (~3.1605x)
        const pLim = panLimit(srcFit.w, width, z);
        const tLim = tiltLimit(srcFit.h, height, z);
        expect(Number.isFinite(item.pan ?? 0)).toBe(true);
        expect(Number.isFinite(item.tilt ?? 0)).toBe(true);
        expect(Math.abs(item.pan ?? 0)).toBeLessThanOrEqual(pLim);
        expect(Math.abs(item.tilt ?? 0)).toBeLessThanOrEqual(tLim);
      }

      // 1 atomic section rearrange: Volcano -> Beach -> Intro -> Jungle
      const desiredOrder = ["Volcano", "Beach", "Intro", "Jungle"];
      const arranged = arrangeTimelineSections(reframed.timeline, desiredOrder);
      expect(arranged.sectionsMoved).toBe(4);
      expect(arranged.timeline.markers.map((m) => m.name)).toEqual(desiredOrder);

      // Compute expected new section start frames
      const byName = new Map(sectionDefs.map((s) => [s.name, s]));
      const expectedStarts = new Map<string, number>();
      let cursor = 0;
      for (const name of desiredOrder) {
        expectedStarts.set(name, cursor);
        cursor += byName.get(name)!.clipCount * clipLen;
      }
      expect(cursor).toBe(totalFrames);
      expect(arranged.timeline.markers.map((m) => m.rec)).toEqual(
        desiredOrder.map((name) => expectedStarts.get(name)!),
      );

      // Verify all 150 V1 & A1 clips remain intact with exact 0-frame AV drift
      const outV1 = arranged.timeline.tracks.V1.items;
      const outA1 = arranged.timeline.tracks.A1.items;
      expect(outV1).toHaveLength(totalClips);
      expect(outA1).toHaveLength(totalClips);
      for (let i = 0; i < totalClips; i++) {
        expect(outV1[i]!.link).toBe(outA1[i]!.link);
        expect(outV1[i]!.rec).toBe(outA1[i]!.rec);
        expect(outV1[i]!.len).toBe(outA1[i]!.len);
      }

      // Verify V2 overlays and A3 SFX moved in lockstep (0-frame drift relative to their host V1 clip)
      const v1ByLink = new Map(outV1.map((it) => [it.link!, it]));
      const outV2ByLink = new Map(arranged.timeline.tracks.V2.items.map((it) => [it.link!, it]));
      const outA3ByLink = new Map(arranged.timeline.tracks.A3.items.map((it) => [it.link!, it]));

      sectionDefs.forEach((sec, idx) => {
        const expectedSectionStart = expectedStarts.get(sec.name)!;
        const hostV1ForOverlay = v1ByLink.get(`clip_${sec.startClip + 2}`)!;
        const hostV1ForSfx = v1ByLink.get(`clip_${sec.startClip + 5}`)!;
        const ov = outV2ByLink.get(`ov_${idx}`)!;
        const sfx = outA3ByLink.get(`sfx_${idx}`)!;

        expect(ov.rec).toBe(expectedSectionStart + 60);
        expect(ov.rec - hostV1ForOverlay.rec).toBe(0);
        expect(sfx.rec).toBe(expectedSectionStart + 150);
        expect(sfx.rec - hostV1ForSfx.rec).toBe(0);
      });

      // Continuous multi-section A2 music bed stayed intact; audio mix keeps 0 SFX on A2 and adds ducking
      expect(arranged.timeline.tracks.A2.items).toHaveLength(1);
      expect(arranged.timeline.tracks.A2.items[0]!.rec).toBe(0);
      expect(arranged.timeline.tracks.A2.items[0]!.len).toBe(totalFrames);

      const mixed = mixTimelineAudio(arranged.timeline, { preset: "voice_first" });
      expect(mixed.duckPoints).toBeGreaterThan(0);
      expect(mixed.timeline.tracks.A2.items).toHaveLength(1);
      expect(mixed.timeline.tracks.A2.items[0]!.src).toBe("music-vlog");
    });
  });

  describe("Scenario C — Symbolic Review Tweak -> /cut 409 Guard -> AI Revise (SymbolicDelta[]) -> Materialize (Baked-Layer Fallback) -> Parity Gate -> Ready", () => {
    async function setupSymbolicScenario(durationFrames = 250, actualEndFrames = 250) {
      const cookie = await cookieOf("claire");
      const edit = (await createEdit("claire", { name: "Symbolic E2E Cut" }, false, undefined, homeOf("claire")))!;
      const reviewAsset = await createStubReviewAsset("claire", "Symbolic E2E Cut.mp4");

      const manifest: ClosedManifest = await buildClosedManifest({
        mp4Path: E2E_MASTER_MP4,
        fps: 25,
        width: 1080,
        height: 1920,
        durationFrames,
        generator: "unified_canvas",
        recipeRef: "recipes/symbolic-e2e.json",
        declaredSymbols: [
          { id: "scene:1", kind: "scene", track: "V1", label: "Opening Scene", startFrame: 0, durationFrames: 125, src: "src-cam-1", inSec: 1 },
          { id: "scene:2", kind: "scene", track: "V1", label: "Papercraft Outro", startFrame: 125, durationFrames: Math.max(1, actualEndFrames - 125), requiresBake: true },
          { id: "effect:1", kind: "effect", track: "V2", label: "3D Paper Fold Shader", startFrame: 40, durationFrames: 60, requiresBake: true },
          { id: "voice:1", kind: "voice", track: "A1", label: "Narration", startFrame: 0, durationFrames: Math.min(200, actualEndFrames), src: "src-voice-1" },
          { id: "music:1", kind: "music", track: "A2", label: "Acoustic Bed", startFrame: 0, durationFrames: actualEndFrames, src: "src-music-1", gainDb: -10 },
          { id: "sfx:1", kind: "sfx", track: "A3", label: "Fold Pop", startFrame: 40, durationFrames: 15, src: "src-sfx-1" },
        ],
        detectCuts: false,
      });

      await writeClosedManifest(draftManifestPath(edit.id, "v1"), manifest);
      await saveDraft(edit.id, "v1", {
        timeline: blankTimeline(`${edit.name} v1`, 25, 1080, 1920),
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
      await saveStep(edit.id, "review", {
        v1: { assetId: reviewAsset.meta.id, n: reviewAsset.n, by: "claire" },
      });
      const { view } = await fileSymbolicReviewMap({
        assetId: reviewAsset.meta.id,
        versionN: reviewAsset.n,
        manifest,
        editId: edit.id,
        variant: "v1",
        materialized: false,
      });

      return { cookie, edit, reviewAsset, manifest, view };
    }

    it("guards POST /cut with HTTP 409 SYMBOLIC_DRAFT on an unmaterialized symbolic draft", async () => {
      const { cookie, edit, view } = await setupSymbolicScenario();
      const firstScene = view.tracks.find((t) => t.id === "V1")!.items[0]!;

      const res = await app.request(`/api/editor/${edit.id}/drafts/v1/cut`, {
        method: "POST",
        ...jsonInit({ edits: [{ key: firstScene.key, label: firstScene.label, tail: -10 }] }, { cookie }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "SYMBOLIC_DRAFT" });
    });

    it("compiles SymbolicDelta[] with symbolIds via POST /revise when submitting real fileSymbolicReviewMap item keys", async () => {
      const { cookie, edit, reviewAsset, view } = await setupSymbolicScenario();
      const sceneItem = view.tracks.find((t) => t.id === "V1")!.items[0]!;
      const effectItem = view.tracks.find((t) => t.id === "V2")!.items[0]!;

      // Direct unit check on compileSymbolicDeltas with the real filed TimelineView
      const filedView = await readReviewTimelineView(reviewAsset.meta.id, reviewAsset.n);
      expect(filedView).not.toBeNull();
      const directDeltas = compileSymbolicDeltas(filedView!, [
        { key: sceneItem.key, label: sceneItem.label, tail: -15 },
        { key: effectItem.key, label: effectItem.label, remove: true },
      ]);
      expect(directDeltas).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ symbolId: "scene:1", action: "trim_tail", deltaFrames: -15 }),
          expect.objectContaining({ symbolId: "effect:1", action: "delete" }),
        ]),
      );

      // End-to-end HTTP POST /revise submitting the exact keys Review's UI sends from `fileSymbolicReviewMap`
      const reviseRes = await app.request(`/api/editor/${edit.id}/drafts/v1/revise`, {
        method: "POST",
        ...jsonInit(
          {
            asset: reviewAsset.meta.id,
            n: reviewAsset.n,
            symbolic: true,
            edits: [
              { key: sceneItem.key, label: sceneItem.label, tail: -15 },
              { key: effectItem.key, label: effectItem.label, remove: true },
            ] satisfies ItemEdit[],
          },
          { cookie },
        ),
      });
      expect(reviseRes.status).toBe(200);
      const reviseBody = (await reviseRes.json()) as {
        deltas?: Array<{ symbolId?: string; action: string; deltaFrames?: number }>;
      };
      expect(reviseBody.deltas).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ symbolId: "scene:1", action: "trim_tail", deltaFrames: -15 }),
          expect.objectContaining({ symbolId: "effect:1", action: "delete" }),
        ]),
      );
    });

    it("materializes idempotently (202 on double-click), runs materializeStep with baked-layer fallback, passes ±1 frame parity gate, flips materialized: true on Draft & Review, and reports ready", async () => {
      const { cookie, edit, reviewAsset, manifest } = await setupSymbolicScenario();

      // Double-click POST /materialize -> idempotent 202 with identical jobId and single DB row
      const m1 = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize`, {
        method: "POST",
        headers: { cookie },
      });
      expect(m1.status).toBe(202);
      const b1 = (await m1.json()) as { status: string; jobId: number; editorHref: string };
      expect(b1.status).toBe("running");
      expect(b1.editorHref).toBe(`/editor/${edit.id}/v1`);

      const m2 = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize`, {
        method: "POST",
        headers: { cookie },
      });
      expect(m2.status).toBe(202);
      const b2 = (await m2.json()) as { status: string; jobId: number };
      expect(b2.jobId).toBe(b1.jobId);

      const jobCount = (
        libraryDb()
          .prepare("SELECT COUNT(*) as c FROM edit_jobs WHERE version_id = ? AND kind = 'materialize'")
          .get(`${edit.id}:v1`) as { c: number }
      ).c;
      expect(jobCount).toBe(1);

      const runningStatus = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize/status`, {
        headers: { cookie },
      });
      expect(runningStatus.status).toBe(200);
      expect(await runningStatus.json()).toMatchObject({ status: "running", jobId: b1.jobId });

      // Run materializeStep directly with the queued job
      const matJob = libraryDb()
        .prepare("SELECT * FROM edit_jobs WHERE id = ?")
        .get(b1.jobId) as unknown as JobRow;
      await materializeStep(edit.id, "v1", {
        edit,
        job: matJob,
        variant: "v1",
        signal: new AbortController().signal,
      });

      // Verify V1/V2/A1..A3 decomposition, baked-layer fallback provenance, and ±1 frame parity
      const draft = readDraft(edit.id, "v1")!;
      expect(draft.symbolic?.materialized).toBe(true);
      expect(draft.symbolic?.materializing).toBe(false);
      expect(Math.abs(cutEnd(draft.timeline) - manifest.durationFrames)).toBeLessThanOrEqual(1);

      const v1 = draft.timeline.tracks.V1.items as MaterializedItem[];
      const v2 = draft.timeline.tracks.V2.items as MaterializedItem[];
      const a1 = draft.timeline.tracks.A1.items as MaterializedItem[];
      const a2 = draft.timeline.tracks.A2.items as MaterializedItem[];
      const a3 = draft.timeline.tracks.A3.items as MaterializedItem[];

      // Option A: opaque closed-only effect:1 [40..100) splices honestly into V1 as baked_plate; V2 has zero opaque overlays
      expect(v1.map((it) => [it.rec, it.len])).toEqual([
        [0, 40],
        [40, 60],
        [100, 25],
        [125, 125],
      ]);
      expect(v1[0]).toMatchObject({ symbolId: "scene:1" });
      expect(v1[0]!.baked).toBeUndefined();
      expect(v1[1]).toMatchObject({ baked: true, symbolId: "effect:1" });
      expect(draft.timeline.sources[v1[1]!.src]?.name).toContain("baked_plate");
      expect(v1[3]).toMatchObject({ baked: true, symbolId: "scene:2" });
      expect(v2).toHaveLength(0);

      // Every emitted baked/ file exists on disk with non-zero bytes and SHA-256 rev
      const bakedSrcs = Object.values(draft.timeline.sources).filter((s) => s.file?.startsWith("baked/"));
      expect(bakedSrcs.length).toBeGreaterThanOrEqual(2);
      for (const src of bakedSrcs) {
        const abs = path.join(editDir(edit.id), src.file!);
        expect(existsSync(abs)).toBe(true);
        expect(statSync(abs).size).toBeGreaterThan(0);
        expect(String(src.rev ?? "")).toMatch(/^[0-9a-f]{12}$/);
      }

      expect(a1).toHaveLength(1);
      expect(a1[0]).toMatchObject({ symbolId: "voice:1" });

      expect(a2).toHaveLength(1);
      expect(a2[0]).toMatchObject({ symbolId: "music:1" });
      expect(a2[0]!.keys?.gain_db?.length).toBeGreaterThanOrEqual(3);

      expect(a3).toHaveLength(1);
      expect(a3[0]).toMatchObject({ symbolId: "sfx:1", rec: 40 });

      // Both Review version meta and GET .../materialize/status report ready / materialized: true
      const revMeta = (await readMeta(reviewAsset.meta.id))!;
      const revVer = revMeta.versions.find((v) => v.n === reviewAsset.n)!;
      expect(revVer.symbolic?.materialized).toBe(true);

      const readyStatus = await app.request(`/api/editor/${edit.id}/drafts/v1/materialize/status`, {
        headers: { cookie },
      });
      expect(readyStatus.status).toBe(200);
      expect(await readyStatus.json()).toMatchObject({
        status: "ready",
        editId: edit.id,
        variant: "v1",
        editorHref: `/editor/${edit.id}/v1`,
      });
      expect(getMaterializeStatus(edit.id, "v1").status).toBe("ready");
    });

    it("rejects >1 frame drift at the parity gate and keeps Draft & Review unmaterialized", async () => {
      const { edit, reviewAsset } = await setupSymbolicScenario(250, 140); // 110-frame drift > 1
      const fakeJob: JobRow = {
        id: 999999,
        library_id: edit.workspaceId,
        edit_id: edit.id,
        version_id: `${edit.id}:v1`,
        kind: "materialize",
        actor: "claire",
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

      await expect(
        materializeStep(edit.id, "v1", {
          edit,
          job: fakeJob,
          variant: "v1",
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/parity/i);

      expect(readDraft(edit.id, "v1")!.symbolic?.materialized).toBe(false);
      const revMeta = (await readMeta(reviewAsset.meta.id))!;
      expect(revMeta.versions.find((v) => v.n === reviewAsset.n)!.symbolic?.materialized).toBe(false);
    });
  });

  describe("Scenario D — Settings always_materialize Strict 2nd Pass & BACKGROUND_KINDS Isolation", () => {
    it("chains materialize strictly after file only when timelineMode=always_materialize, and runEnded settles In Review immediately while materialize is queued/running", async () => {
      const cookie = await cookieOf("diego");
      const edit = (await createEdit("diego", { name: "Always Materialize Cut" }, false, undefined, homeOf("diego")))!;
      const reviewAsset = await createStubReviewAsset("diego", "Always Materialize Cut.mp4");

      const manifest = await buildClosedManifest({
        fps: 25,
        width: 1080,
        height: 1920,
        durationFrames: 150,
        generator: "closed_pipeline",
        recipeRef: "recipes/pass2.json",
        declaredSymbols: [
          { id: "scene:1", kind: "scene", track: "V1", label: "Scene 1", startFrame: 0, durationFrames: 150, requiresBake: true },
        ],
        detectCuts: false,
      });

      const symbolicMeta = {
        generator: "closed_pipeline" as const,
        materialized: false,
        manifestRef: "drafts/v1.manifest.json",
        editId: edit.id,
        variant: "v1",
        materializing: true,
      };
      await writeClosedManifest(draftManifestPath(edit.id, "v1"), manifest);
      await saveDraft(edit.id, "v1", {
        timeline: blankTimeline(`${edit.name} v1`, 25, 1080, 1920),
        notes: [],
        symbolic: symbolicMeta,
      });
      await saveStep(edit.id, "review", {
        v1: { assetId: reviewAsset.meta.id, n: reviewAsset.n, by: "diego" },
      });

      const next = nextKinds();

      // 1. symbolic_first (default): file chains to []
      writeWorkPrefs("diego", { timelineMode: "symbolic_first" });
      expect(
        nextFor("file", edit, next, [], false, false, { actor: "diego", draft: { symbolic: symbolicMeta } }),
      ).toEqual([]);

      // 2. always_materialize: file chains strictly to ["materialize"] for unmaterialized symbolic drafts
      writeWorkPrefs("diego", { timelineMode: "always_materialize" });
      expect(
        nextFor("file", edit, next, [], false, false, { actor: "diego", draft: { symbolic: symbolicMeta } }),
      ).toEqual(["materialize"]);
      expect(
        nextFor("file", edit, next, [], false, false, {
          actor: "diego",
          draft: { symbolic: { ...symbolicMeta, materialized: true } },
        }),
      ).toEqual([]);
      expect(nextFor("file", edit, next, [], false, false, { actor: "diego", draft: {} })).toEqual([]);

      // 3. BACKGROUND_KINDS isolates Pass-2 materialize so runEnded on `file` settles "In Review" immediately
      expect(BACKGROUND_KINDS.has("materialize")).toBe(true);

      // Open a running chat cut card `cut:<editId>:v1` for diego
      const turnRes = await app.request("/api/assistant/turn", {
        method: "POST",
        ...jsonInit({ text: "Build closed-first draft" }, { cookie }),
      });
      expect(turnRes.status).toBe(202);
      const relayJob = (await (
        await app.request("/api/devices/relay/wait", {
          method: "POST",
          ...jsonInit({}, { authorization: `Bearer ${diegoMac.token}` }),
        })
      ).json()) as { id: string; mcp: { token: string } };

      const mcpRes = await app.request("/api/mcp", {
        method: "POST",
        ...jsonInit(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "e2e_cut_card", arguments: { id: edit.id, variant: "v1" } },
          },
          { authorization: `Bearer ${relayJob.mcp.token}` },
        ),
      });
      expect(((await mcpRes.json()) as { result: { isError?: boolean } }).result.isError).toBeFalsy();
      await app.request(`/api/devices/relay/${relayJob.id}/done`, {
        method: "POST",
        ...jsonInit({ text: "Started." }, { authorization: `Bearer ${diegoMac.token}` }),
      });

      // Seed DB with `file` = done and `materialize` = running (Pass 2 mid-flight)
      const db = libraryDb();
      const vid = `${edit.id}:v1`;
      enqueueJob(db, edit.workspaceId, vid, "file", "diego", false, "edit_jobs");
      db.prepare("UPDATE edit_jobs SET state = 'done' WHERE version_id = ? AND kind = 'file'").run(vid);
      const fileJob = db
        .prepare("SELECT * FROM edit_jobs WHERE version_id = ? AND kind = 'file'")
        .get(vid) as unknown as JobRow;

      enqueueJob(db, edit.workspaceId, vid, "materialize", "diego", false, "edit_jobs");
      db.prepare("UPDATE edit_jobs SET state = 'running' WHERE version_id = ? AND kind = 'materialize'").run(vid);
      const matJob = db
        .prepare("SELECT * FROM edit_jobs WHERE version_id = ? AND kind = 'materialize'")
        .get(vid) as unknown as JobRow;

      // runEnded on `file` MUST immediately settle the chat card to "done" / "In Review" despite running `materialize`
      runEnded(fileJob);

      const chatBody = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as {
        messages: AssistantMessage[];
      };
      const cutCard = chatBody.messages
        .flatMap((m) => m.work ?? [])
        .find((w) => w.id === `cut:${edit.id}:v1`);
      expect(cutCard).toBeDefined();
      expect(cutCard!.status).toBe("done");
      expect(cutCard!.detail).toBe("In Review");

      // cutMedia exposes symbolic metadata including materializing: true for chat UI attach-to-progress
      const media = cutMedia(edit, "v1");
      expect(media?.cut?.symbolic).toMatchObject({
        generator: "closed_pipeline",
        materialized: false,
        materializing: true,
      });

      // Even if Pass-2 materialize fails later, runEnded ignores it (never breaks Review/chat card)
      db.prepare("UPDATE edit_jobs SET state = 'failed', error = 'parity mismatch' WHERE id = ?").run(matJob.id);
      const failedMat = db.prepare("SELECT * FROM edit_jobs WHERE id = ?").get(matJob.id) as unknown as JobRow;
      expect(() => runEnded(failedMat)).not.toThrow();

      const afterMatFail = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as {
        messages: AssistantMessage[];
      };
      const stillInReview = afterMatFail.messages
        .flatMap((m) => m.work ?? [])
        .find((w) => w.id === `cut:${edit.id}:v1`);
      expect(stillInReview?.status).toBe("done");
      expect(stillInReview?.detail).toBe("In Review");
    });
  });

  describe("Scenario E — Real-FFmpeg Closed-First Multi-Scene Pipeline (REM-21 Gate 1)", () => {
    it("runs detectSceneBoundaries -> buildClosedManifest -> materializeStep -> verifyMaterializeParity on a real multi-scene master.mp4 with zero virtual stubs", async () => {
      const { detectSceneBoundaries } = await import("../symbolic");
      const { verifyMaterializeParity } = await import("../materialize");

      const edit = (await createEdit("claire", { name: "Real Multi-Scene Master" }, false, undefined, homeOf("claire")))!;
      const fps = 25;
      const multiMaster = path.join(dir, "real-multi-scene-master.mp4");
      // 3 high-luma-contrast scenes (2 s dark, 2 s bright white, 2 s dark navy = 6 s / 150 frames) + real audio track
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f", "lavfi", "-i", `color=c=#080808:s=160x284:r=${fps}:d=2`,
          "-f", "lavfi", "-i", `color=c=#f5f5f5:s=160x284:r=${fps}:d=2`,
          "-f", "lavfi", "-i", `color=c=#0a1428:s=160x284:r=${fps}:d=2`,
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
          "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
          "-map", "[v]", "-map", "3:a",
          "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "128k", "-shortest",
          multiMaster,
        ],
        { stdio: "pipe" },
      );

      // 1. Real FFmpeg scene-boundary detection detects the 2s (frame 50) and 4s (frame 100) scene cuts
      const cuts = await detectSceneBoundaries(multiMaster, fps, 150);
      expect(cuts.length).toBeGreaterThanOrEqual(4);
      expect(cuts.some((f) => Math.abs(f - 50) <= 2)).toBe(true);
      expect(cuts.some((f) => Math.abs(f - 100) <= 2)).toBe(true);

      // 2. Build real ClosedManifest from detected scene boundaries (no /virtual/master.mp4)
      const manifest = await buildClosedManifest({
        fps,
        width: 160,
        height: 284,
        durationFrames: 150,
        generator: "closed_pipeline",
        recipeRef: "recipes/real-multi-scene.json",
        mp4Path: multiMaster,
        detectCuts: true,
      });
      expect(manifest.masterPath).toBe(multiMaster);
      expect(manifest.symbols.filter((s) => s.track === "V1").length).toBeGreaterThanOrEqual(3);

      const reviewAsset = await createStubReviewAsset("claire", "Real Multi-Scene Master.mp4");
      await writeClosedManifest(draftManifestPath(edit.id, "v1"), manifest);
      await saveDraft(edit.id, "v1", {
        timeline: blankTimeline(`${edit.name} v1`, fps, 160, 284),
        notes: [],
        symbolic: {
          generator: "closed_pipeline",
          materialized: false,
          manifestRef: "drafts/v1.manifest.json",
          editId: edit.id,
          variant: "v1",
        },
      });
      await saveStep(edit.id, "review", {
        v1: { assetId: reviewAsset.meta.id, n: reviewAsset.n, by: "claire" },
      });

      // 3. Run real materializeStep (bakes real plate + real audio stems via FFmpeg, runs real verifyMaterializeParity)
      const fakeJob: JobRow = {
        id: 901,
        library_id: "",
        edit_id: edit.id,
        version_id: `${edit.id}:v1`,
        kind: "materialize",
        state: "running",
        actor: "claire",
        attempts: 1,
        run_after: 0,
        lease_until: null,
        device: null,
        error: null,
        created_at: Date.now(),
        started_at: Date.now(),
        done_at: null,
      };
      await materializeStep(edit.id, "v1", {
        edit,
        job: fakeJob,
        variant: "v1",
        signal: new AbortController().signal,
      });

      const afterDraft = readDraft(edit.id, "v1")!;
      expect(afterDraft.symbolic?.materialized).toBe(true);
      expect(afterDraft.timeline.tracks.V1.items.length).toBeGreaterThanOrEqual(3);
      // Verify real parity check against the real master.mp4 passes with verified audio loudness parity
      const actualFrames = Math.max(0, ...afterDraft.timeline.tracks.V1.items.map((i) => i.rec + i.len));
      const parity = await verifyMaterializeParity({
        expectedFrames: 150,
        actualFrames,
        masterPath: multiMaster,
        timeline: afterDraft.timeline,
        editId: edit.id,
      });
      expect(parity.ok).toBe(true);
      if (parity.ok) expect(parity.audioParity).toBe("verified");
    }, 60_000);
  });
});

