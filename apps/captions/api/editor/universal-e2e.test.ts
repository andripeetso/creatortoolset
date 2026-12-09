import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Item, Sentence, Timeline } from "../../contracts/editor";
import { resolveEditPolicy } from "../../contracts/editor-policy";
import { WORKING_SIZES } from "../../contracts/editor-styles";
import { handCheck } from "../../src/lib/nle/check";
import { toNle } from "../../src/lib/nle/draft";
import type { PictureRead } from "../library/look";
import type { Gaze } from "./lookaway";
import type { RenderItem } from "./preview";

/**
 * 8-Format Universal Certification E2E Test Suite (WS-18B):
 * Proves all 8 target editing archetypes + multi-editor agency workflow end-to-end
 * against real in-process routes, SQLite databases, NLE exporters/importers, and policy engines.
 */

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "universal-e2e-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "universal-e2e-test-secret";

const CLIENT_A = "aaaaaaaa-1111-4000-8000-000000000001";
const CLIENT_B = "bbbbbbbb-2222-4000-8000-000000000002";

// Seed Workshop client brand workspaces and agency team before importing boot/routes
mkdirSync(path.join(dir, "workshop", "projects"), { recursive: true });
mkdirSync(path.join(dir, "workshop", "users"), { recursive: true });
writeFileSync(
  path.join(dir, "workshop", "projects", `${CLIENT_A}.json`),
  JSON.stringify({ id: CLIENT_A, owner: "agency_owner", name: "Client Alpha", createdAt: 1, updatedAt: 1 }),
);
writeFileSync(
  path.join(dir, "workshop", "projects", `${CLIENT_B}.json`),
  JSON.stringify({ id: CLIENT_B, owner: "agency_owner", name: "Client Beta", createdAt: 2, updatedAt: 2 }),
);
writeFileSync(path.join(dir, "workshop", "users", "agency_owner.json"), JSON.stringify({ currentProjectId: CLIENT_A }));
writeFileSync(path.join(dir, "workshop", "users", "editor_a.json"), JSON.stringify({ currentProjectId: CLIENT_A }));
writeFileSync(path.join(dir, "workshop", "users", "editor_b.json"), JSON.stringify({ currentProjectId: CLIENT_B }));
writeFileSync(
  path.join(dir, "workspaces.json"),
  JSON.stringify({
    workspaces: [
      {
        id: "agency-prime",
        name: "Agency Prime",
        plan: "team",
        comped: false,
        createdAt: 1,
        members: [
          { username: "agency_owner", role: "owner", ai: "own", budgetUsd: 50, joinedAt: 1 },
          {
            username: "editor_a",
            role: "member",
            ai: "own",
            budgetUsd: 25,
            joinedAt: 2,
            workspaces: [CLIENT_A],
            workspaceRoles: { [CLIENT_A]: "editor" },
          },
          {
            username: "editor_b",
            role: "member",
            ai: "own",
            budgetUsd: 25,
            joinedAt: 3,
            workspaces: [CLIENT_B],
            workspaceRoles: { [CLIENT_B]: "editor" },
          },
        ],
      },
    ],
    invites: [],
    spend: {},
  }),
);

// Pre-load library/routes before editor/routes (standard module init order)
await import("../library/routes");
const { createUser, setOff } = await import("../users");
const app = (await import("../boot")).default;
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { libraryDb, newLibrarySettings } = await import("../library/db");
const {
  canReferenceLibraryFromWorkspace,
  homeOf,
  isOrgSharedLibrary,
  setLibrarySharedAcrossOrg,
} = await import("../library/access");
const { CX, CY, isScreenUi, junkOf, looks, shotsOf } = await import("../library/look");
const { canClaimFor, deviceOf, pairDevice, setDeviceScope } = await import("../lib/devices");
const { rowsWorkspace } = await import("./broll");
const { emptyTracks } = await import("./timeline");
const { facePresenceRatio, MIN_FACE_PRESENCE, stretches } = await import("./lookaway");
const { qaOf } = await import("./qa");
const { rhythmReport } = await import("./rhythm");
const { MAX_VISION_SHEETS, MAX_VISION_SHOTS, selectCritiqueShots, withFlaws } = await import("./critique");
const { buildClipUnits, isLongFormTranscript, planLongFormScript } = await import("./script");
const { findMomentsChunked, momentWindows } = await import("./moments");
const { voiceChannelArgs } = await import("./sync");
const { angleSwitches, diarizedTurns, mapSpeakersToAngles } = await import("./speakers");
const { layBed, speechSpansOf } = await import("./bed");
const {
  buildOverlayComposite,
  buildVisualChain,
  fadeFilter,
  gainFilter,
  isOpaqueFullFrame,
  normalizeBlendMode,
  rendersOf,
  shotFilter,
} = await import("./preview");
const { toFcpxml } = await import("./fcpxml");
const { toOtio } = await import("./otio");
const { formatOf, fromSentBack } = await import("./sent-back");
const { importTimeline, timelineSources } = await import("../../contracts/timeline-import");
const { buildCardsDraw } = await import("./cards/device");
const { cardAudioFile, scriptFile } = await import("./cards/state");
const { readEdit } = await import("./store");
const { reviewJobsDone } = await import("../review");

const cookies: Record<string, string> = {};
async function login(username: string, role: "user" | "admin" = "user") {
  setOff(createUser(username, "password123", { role }), []);
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "password123" }),
  });
  expect(res.status).toBe(200);
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}

const call = (user: string, method: string, url: string, body?: unknown, extraHeaders: Record<string, string> = {}) =>
  app.request(url, {
    method,
    headers: {
      cookie: cookies[user]!,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const VIDEO_PROBE_16X9 = JSON.stringify({
  duration: 60,
  width: 1920,
  height: 1080,
  fps: 30,
  rotation: 0,
  format: "mp4",
  vcodec: "h264",
  pixFmt: "yuv420p",
  acodec: "aac",
});
const AUDIO_PROBE = JSON.stringify({
  duration: 90,
  width: 0,
  height: 0,
  fps: 0,
  rotation: 0,
  format: "mp3",
  vcodec: "",
  pixFmt: "",
  acodec: "mp3",
});
const IMAGE_PROBE = JSON.stringify({
  duration: 0,
  width: 1920,
  height: 1080,
  fps: 0,
  rotation: 0,
  format: "png_pipe",
  vcodec: "png",
  pixFmt: "rgba",
  acodec: "",
});

beforeAll(async () => {
  for (const u of ["agency_owner", "editor_a", "editor_b", "outsider"]) {
    await login(u);
  }
  const db = libraryDb();
  const now = Date.now();
  db.prepare(
    "INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("lib_client_a", homeOf("agency_owner"), "Client Alpha Media", "local", newLibrarySettings({ projectId: CLIENT_A }), now);
  db.prepare(
    "INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("lib_client_b", homeOf("agency_owner"), "Client Beta Private", "local", newLibrarySettings({ projectId: CLIENT_B }), now);
  db.prepare(
    "INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("lib_agency_sfx", homeOf("agency_owner"), "Agency Shared SFX", "local", newLibrarySettings({ projectId: CLIENT_A }), now);

  // Seed ready media assets across video, screen recording, stills, music, and SFX
  const seedAsset = (id: string, verId: string, libId: string, kind: string, title: string, probe: string) => {
    const key = `key-${verId}`;
    const dest = path.join(dir, "media", title);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from(`media:${verId}`));
    db.prepare(
      "INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
    ).run(id, libId, kind, title, "agency_owner", now);
    db.prepare(
      "INSERT INTO asset_versions (id, asset_id, n, source_key, source_path, bytes, sha256, state, probe, created_by, created_at) VALUES (?, ?, 1, ?, ?, 1024, ?, 'ready', ?, ?, ?)",
    ).run(verId, id, key, dest, `sha-${verId}`, probe, "agency_owner", now);
  };

  seedAsset("ast_vlog", "ver_vlog", "lib_client_a", "video", "Tallinn_POV_Vlog.mp4", VIDEO_PROBE_16X9);
  seedAsset("ast_screen", "ver_screen", "lib_client_a", "video", "SaaS_Dashboard_Demo.mp4", VIDEO_PROBE_16X9);
  seedAsset("ast_cam", "ver_cam", "lib_client_a", "video", "Founder_Webcam_PiP.mp4", VIDEO_PROBE_16X9);
  seedAsset("ast_img1", "ver_img1", "lib_client_a", "image", "Photo_01_Sunrise.png", IMAGE_PROBE);
  seedAsset("ast_img2", "ver_img2", "lib_client_a", "image", "Photo_02_Harbor.jpg", IMAGE_PROBE);
  seedAsset("ast_music", "ver_music", "lib_client_a", "audio", "Ambient_Bed.mp3", AUDIO_PROBE);
  seedAsset("ast_broll", "ver_broll", "lib_client_a", "video", "Broll_City.mp4", VIDEO_PROBE_16X9);
  seedAsset("ast_card_bg", "ver_card_bg", "lib_client_a", "video", "Card_Overlay.mp4", VIDEO_PROBE_16X9);
  seedAsset("ast_sfx", "ver_sfx", "lib_agency_sfx", "audio", "Whoosh_Clean.wav", AUDIO_PROBE);
  seedAsset("ast_beta_priv", "ver_beta_priv", "lib_client_b", "video", "Beta_Confidential.mp4", VIDEO_PROBE_16X9);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Universal 8-Format Certification E2E Suite", () => {
  // ───────────────────────────────────────────────────────────────────────────
  // Archetype 1: 20-min mixed-language (et, en) POV vlog
  // ───────────────────────────────────────────────────────────────────────────
  describe("Archetype 1: 20-min mixed-language (et, en) POV vlog", () => {
    it("resolves vlog_pov policy, suppresses false lookaway on POV footage, exempts handheld/low-light flaws, and passes QA/rhythm with audio gaps", async () => {
      const policy = resolveEditPolicy(
        {
          brief: "Edit my 20-minute Tallinn walking POV vlog in Estonian and English, keep natural pauses and chronological flow",
          targetS: 1200,
        },
        { portrait: false },
      );
      expect(policy.format).toBe("vlog_pov");
      expect(policy.chronology).toBe("preserve");
      expect(policy.silenceCut.enabled).toBe(false);
      expect(policy.punchIn.enabled).toBe(false);
      expect(policy.lookawayCover).toBe(false);
      expect(policy.qaRules.allowAudioGaps).toBe(true);
      expect(policy.qaRules.allowLongHolds).toBe(true);

      // POV footage has mostly no face (25% face presence < MIN_FACE_PRESENCE = 0.6)
      const povSamples: Gaze["samples"] = Array.from({ length: 40 }, (_, i) =>
        i % 4 === 0 ? [2, 1, 0.5] : null,
      );
      expect(facePresenceRatio(povSamples)).toBeLessThan(MIN_FACE_PRESENCE);
      // Even without explicit policy, face presence gate suppresses false lookaways; with vlog_pov policy too
      expect(stretches({ fps: 30, step: 8, samples: povSamples })).toEqual([]);
      expect(stretches({ fps: 30, step: 8, samples: povSamples }, policy)).toEqual([]);

      // 20-min mixed Estonian/English POV timeline with natural silent walking gaps & long holds
      const tl: Timeline = {
        name: "vlog_pov_v1",
        fps: 30,
        width: 1920,
        height: 1080,
        sources: {
          vlog: { versionId: "ver_vlog", name: "Tallinn_POV_Vlog.mp4", fps: 30, tc: 0, dur: 36000, w: 1920, h: 1080 },
        },
        tracks: {
          ...emptyTracks(),
          V1: {
            name: "V1",
            items: [
              { src: "vlog", in: 0, len: 18000, rec: 0 },
              { src: "vlog", in: 18000, len: 18000, rec: 18000 },
            ],
          },
          A1: {
            name: "A1",
            items: [
              { src: "vlog", in: 0, len: 6000, rec: 0 },
              // Intentional 10s walking ambient silence gap (6000..6300)
              { src: "vlog", in: 6300, len: 11700, rec: 6300 },
              { src: "vlog", in: 18000, len: 18000, rec: 18000 },
            ],
          },
        },
        markers: [{ rec: 0, name: "Tere hommikust — starting in Old Town", color: "BLUE", note: "" }],
      };

      const qa = qaOf(tl, {}, policy);
      expect(qa.notes).toEqual([]);

      const mixedWords = [
        { w: "Tere", s: 0.2, e: 0.5 },
        { w: "hommikust,", s: 0.5, e: 1.0 },
        { w: "today", s: 1.1, e: 1.4 },
        { w: "we're", s: 1.4, e: 1.7 },
        { w: "walking", s: 1.7, e: 2.2 },
        { w: "läbi", s: 2.2, e: 2.5 },
        { w: "vanalinna.", s: 2.5, e: 3.1 },
      ];
      const rhythm = rhythmReport(tl, { vlog: mixedWords }, policy);
      expect(rhythm.durationS).toBe(1200);
      expect(rhythm.staticStretches).toEqual([]);
      expect(rhythm.beats.length).toBeGreaterThan(0);

      // Handheld "shaky" and twilight "too dark" flaws are exempt under vlog_pov critique
      const critique = withFlaws(
        { round: 1, ok: true, fails: [] },
        [{ a: 0, b: 600, motion: 0.4, flaws: ["shaky", "too dark"] }],
        [{ at: 0, dur: 600 }],
        policy,
      );
      expect(critique.ok).toBe(true);
      expect(critique.fails).toEqual([]);

      if (!rootReplaced) {
        const res = await call("agency_owner", "POST", "/api/editor", {
          name: "Tallinn POV Vlog",
          sources: ["ver_vlog"],
          mode: "auto",
          policy: { format: "vlog_pov" },
          projectId: CLIENT_A,
        });
        expect([200, 201]).toContain(res.status);
        const created = (await res.json()) as { id: string };
        expect(created.id).toBeTruthy();
        expect(readEdit(created.id)?.policy?.format).toBe("vlog_pov");
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Archetype 2: 60-sec talking-head Reel
  // ───────────────────────────────────────────────────────────────────────────
  describe("Archetype 2: 60-sec talking-head Reel", () => {
    it("enforces short_talking policy, detects lookaways on direct-to-camera takes, validates punch-in + B-roll + cards, and exports multi-track NLE", () => {
      const policy = resolveEditPolicy(
        { policy: { format: "short_talking" }, targetS: 60 },
        { portrait: true },
      );
      expect(policy.format).toBe("short_talking");
      expect(policy.silenceCut.enabled).toBe(true);
      expect(policy.punchIn.enabled).toBe(true);
      expect(policy.lookawayCover).toBe(true);
      expect(policy.brollPolicy).toBe("talking_head_cadence");
      expect(policy.qaRules.allowAudioGaps).toBe(false);
      expect(policy.qaRules.allowLongHolds).toBe(false);

      // Talking-head take with 100% face presence looking away on frames 12..19
      const thSamples: Gaze["samples"] = Array.from({ length: 30 }, (_, i) =>
        i >= 12 && i <= 19 ? [22, 14, 0.78] : [0, 0, 0.5],
      );
      expect(facePresenceRatio(thSamples)).toBe(1);
      const aways = stretches({ fps: 30, step: 8, samples: thSamples }, policy);
      expect(aways).toEqual([[96, 153]]);

      // Clean 60s talking-head Reel with varied V1 punch-ins, V2 B-roll, V3 card, A1 voice, A2 music, A3 SFX
      const tl: Timeline = {
        name: "reel_v1",
        fps: 30,
        width: 1080,
        height: 1920,
        sources: {
          cam: { versionId: "ver_cam", name: "Hook_Take.mp4", fps: 30, tc: 0, dur: 2400, w: 1080, h: 1920 },
          broll: { versionId: "ver_broll", name: "Broll_City.mp4", fps: 30, tc: 0, dur: 1800, w: 1920, h: 1080 },
          card: { versionId: "card-c1", name: "StatCard", fps: 30, tc: 0, dur: 120, w: 1080, h: 1920, file: "cards/v1/c1.webm", alpha: true, sound: false },
          music: { versionId: "ver_music", name: "Beat.mp3", fps: 30, tc: 0, dur: 2700, w: 0, h: 0 },
          sfx: { versionId: "ver_sfx", name: "Whoosh.wav", fps: 30, tc: 0, dur: 60, w: 0, h: 0 },
        },
        tracks: {
          ...emptyTracks(),
          V1: {
            name: "V1",
            items: [
              { src: "cam", in: 0, len: 90, rec: 0, zoom: 1.0 },
              { src: "cam", in: 90, len: 105, rec: 90, zoom: 1.08 },
              { src: "cam", in: 195, len: 105, rec: 195, zoom: 1.0 },
            ],
          },
          V2: {
            name: "V2",
            items: [{ src: "broll", in: 0, len: 75, rec: 105 }],
          },
          V3: {
            name: "V3",
            items: [{ src: "card", in: 0, len: 60, rec: 210 }],
          },
          A1: {
            name: "A1",
            items: [{ src: "cam", in: 0, len: 300, rec: 0 }],
          },
          A2: {
            name: "A2",
            items: [{ src: "music", in: 0, len: 300, rec: 0, gainDb: -18 }],
          },
          A3: {
            name: "A3",
            items: [{ src: "sfx", in: 0, len: 30, rec: 105, gainDb: -6 }],
          },
        },
        markers: [
          { rec: 0, name: "Hook", color: "GREEN", note: "" },
          { rec: 105, name: "B-roll beat", color: "BLUE", note: "" },
        ],
      };

      expect(qaOf(tl, {}, policy).notes).toEqual([]);
      const rhythm = rhythmReport(tl, {}, policy);
      expect(rhythm.staticStretches).toEqual([]);
      expect(rhythm.flatRuns).toEqual([]);

      // Multi-track FCPXML + OTIO both carry V1..V3 + A1..A3 + gain + markers
      const files = {
        cam: "file:///media/Hook_Take.mp4",
        broll: "file:///media/Broll_City.mp4",
        card: "file:///media/card-c1.webm",
        music: "file:///media/Beat.mp3",
        sfx: "file:///media/Whoosh.wav",
      };
      const fcpxml = toFcpxml(tl, files);
      expect(fcpxml).toContain('lane="1"');
      expect(fcpxml).toContain('lane="2"');
      expect(fcpxml).toContain('lane="-1"');
      expect(fcpxml).toContain('lane="-2"');
      expect(fcpxml).toContain("-18dB");
      expect(fcpxml).toContain('value="Hook"');

      const otio = toOtio(tl, files) as { tracks: { children: { name: string }[] } };
      expect(otio.tracks.children.map((t) => t.name)).toEqual(["V1", "V2", "V3", "A1", "A2", "A3"]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Archetype 3: Long-form YouTube (30 min, 16:9)
  // ───────────────────────────────────────────────────────────────────────────
  describe("Archetype 3: Long-form YouTube (30 min, 16:9)", () => {
    it("supports 1920x1080 landscape, runs 2-stage Map-Reduce chapter scripting, chunks moments, and caps Vision critique to <= 4 sheets (32 shots)", async () => {
      expect(WORKING_SIZES.some((s) => s.w === 1920 && s.h === 1080)).toBe(true);

      const policy = resolveEditPolicy(
        {
          brief: "30-minute YouTube deep-dive video in 16:9 with chapters",
          targetS: 1800,
        },
        { portrait: false },
      );
      expect(policy.format).toBe("youtube_long");
      expect(policy.chronology).toBe("preserve");
      expect(policy.lookawayCover).toBe(false);

      // Build a realistic 30-minute (1800s), 420-sentence transcript across 6 raw clips
      const sentences: Sentence[] = [];
      const titles: Record<string, string> = {};
      for (let clip = 0; clip < 6; clip++) {
        const src = `clip_${clip + 1}`;
        titles[src] = `Part ${clip + 1}.mp4`;
        for (let k = 0; k < 70; k++) {
          const n = clip * 70 + k + 1;
          const s = k * 4.2;
          sentences.push({
            n,
            src,
            w0: k * 8,
            w1: k * 8 + 7,
            s,
            e: s + 3.8,
            text: `Chapter ${clip + 1} point ${k + 1} explaining the architecture in detail.`,
          });
        }
      }

      expect(isLongFormTranscript(sentences)).toBe(true);
      const units = buildClipUnits(sentences, titles);
      expect(units.length).toBeGreaterThanOrEqual(6);

      // Stage 1 + Stage 2 Map-Reduce (stubbed LLM calls, real normalizeOutline + stitchChapterScripts)
      let stage1Calls = 0;
      let stage2Calls = 0;
      const stitched = await planLongFormScript(
        {
          sentences,
          titles,
          brief: "30-minute YouTube deep dive",
          script: "",
          versions: 1,
          targetS: 1200,
          chronology: "preserve",
          concurrency: 3,
        },
        async () => {
          stage1Calls++;
          // Intentionally return chapters out of order to prove chronology="preserve" enforces ascending order
          return [
            { id: "C2", title: "Second Half", units: [4, 5, 6], goal: "Deep dive" },
            { id: "C1", title: "First Half", units: [1, 2, 3], goal: "Intro & setup" },
          ];
        },
        async (_sys, user) => {
          stage2Calls++;
          // Extract first sentence number listed in this chapter's prompt
          const m = user.match(/\n(\d+)\s+S\d+\s+/);
          const first = m ? Number(m[1]) : 1;
          return {
            lines: [
              { id: "L1", text: `Chapter beat at #${first}`, textOmitted: false, takes: [{ first, last: first + 2, score: 0.92 }] },
            ],
            versions: [{ name: "Main Cut", lines: ["L1"] }],
          };
        },
      );

      expect(stage1Calls).toBe(1);
      expect(stage2Calls).toBeGreaterThanOrEqual(2);
      expect(stitched.versions).toHaveLength(1);
      // Verify strictly ascending sentence numbers across stitched chapters (chronology preserved)
      const firstNums = stitched.lines.map((l) => l.takes[0]!.first);
      for (let i = 1; i < firstNums.length; i++) {
        expect(firstNums[i]!).toBeGreaterThan(firstNums[i - 1]!);
      }

      // Chunked moments discovery on 30-min transcript
      const windows = momentWindows(sentences);
      expect(windows.length).toBeGreaterThan(1);
      const discovered = await findMomentsChunked(
        { sentences, titles, brief: "Best standalone takeaways", count: 5, targetS: 45 },
        async (_sys, user) => {
          const m = user.match(/\n(\d+)\s+S\d+\s+/);
          const first = m ? Number(m[1]) : 1;
          return [{ first, last: first + 8, title: `Highlight #${first}`, score: 0.88 }];
        },
      );
      expect(discovered.length).toBeGreaterThan(1);

      // Vision critique shot selection caps a 180-shot 30-min cut to <= MAX_VISION_SHOTS (32 shots / 4 sheets)
      const longShots = Array.from({ length: 180 }, (_, k) => ({ at: k * 10, dur: k === 90 ? 0.2 : 10 }));
      const selected = selectCritiqueShots(longShots, { policy });
      expect(MAX_VISION_SHEETS).toBe(4);
      expect(MAX_VISION_SHOTS).toBe(32);
      expect(selected.length).toBeLessThanOrEqual(MAX_VISION_SHOTS);
      // Preserves opening 3, closing 3, and flagged micro-clip anomaly at index 90
      expect(selected).toEqual(expect.arrayContaining([0, 1, 2, 90, 177, 178, 179]));
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Archetype 4: Multi-cam dual-mic podcast / documentary
  // ───────────────────────────────────────────────────────────────────────────
  describe("Archetype 4: Multi-cam dual-mic podcast / documentary", () => {
    it("preserves dual-mic stereo, maps 3 diarized speakers + wide shot across camera angles, ducks across all speech tracks, and exempts moody documentary footage", () => {
      // Dual-mic stereo preservation in sync.ts
      expect(voiceChannelArgs("stereo")).toEqual(["-ac", "2"]);
      expect(voiceChannelArgs(0)).toEqual(["-af", "pan=mono|c0=c0"]);
      expect(voiceChannelArgs(1)).toEqual(["-af", "pan=mono|c0=c1"]);
      expect(voiceChannelArgs(null)).toEqual(["-ac", "1"]);

      // Audio-diarized 3-speaker podcast turns -> 3 close-up angles + wide shot for speaker 0
      const diarized = diarizedTurns([
        { s: 0, e: 4.5, speaker: "host" },
        { s: 4.6, e: 10.2, speaker: "guest_1" },
        { s: 10.3, e: 10.7, speaker: "host" }, // brief 0.4s "uh-huh" backchannel -> absorbed by minHoldS=1.5
        { s: 10.8, e: 16.0, speaker: "guest_2" },
        { s: 16.8, e: 20.0, speaker: null }, // off-camera / group laugh (> RUN_GAP 0.35s) -> wide shot
      ]);
      expect(diarized).not.toBeNull();
      const angles = ["cam_host", "cam_guest1", "cam_guest2", "cam_wide"];
      const map = mapSpeakersToAngles(diarized!, angles, { wideAngle: "cam_wide" });
      expect(map[1]).toBe("cam_host");
      expect(map[2]).toBe("cam_guest1");
      expect(map[3]).toBe("cam_guest2");
      expect(map[0]).toBe("cam_wide");

      const switches = angleSwitches(diarized!, angles, { wideAngle: "cam_wide", minHoldS: 1.5 });
      expect(switches.map((s) => s.angle)).toEqual(["cam_host", "cam_guest1", "cam_guest2", "cam_wide"]);

      // Documentary / podcast policy + moody lighting exemption + multi-track voice ducking
      const docPolicy = resolveEditPolicy({ policy: { format: "documentary" }, targetS: 900 });
      expect(docPolicy.lookawayCover).toBe(false);
      expect(docPolicy.qaRules.targetLufs).toBe(-16);
      const docCritique = withFlaws({ round: 1, ok: true, fails: [] }, [{ a: 0, b: 12, motion: 0.2, flaws: ["too dark"] }], [{ at: 0, dur: 12 }], docPolicy);
      expect(docCritique.ok).toBe(true);

      const podPolicy = resolveEditPolicy({ policy: { format: "podcast_interview" }, targetS: 1800 });
      const tl: Timeline = {
        name: "podcast_v1",
        fps: 30,
        width: 1920,
        height: 1080,
        sources: {
          host: { versionId: "ver_cam", name: "Host.mp4", fps: 30, tc: 0, dur: 1800, w: 1920, h: 1080 },
          guest: { versionId: "ver_vlog", name: "Guest.mp4", fps: 30, tc: 0, dur: 1800, w: 1920, h: 1080 },
          bed: { versionId: "ver_music", name: "PodcastBed.mp3", fps: 30, tc: 0, dur: 2700, w: 0, h: 0 },
        },
        tracks: {
          ...emptyTracks(),
          V1: { name: "V1", items: [{ src: "host", in: 0, len: 600, rec: 0 }] },
          A1: { name: "Host Mic", items: [{ src: "host", in: 0, len: 180, rec: 0 }] },
          A4: { name: "Guest Mic", items: [{ src: "guest", in: 300, len: 180, rec: 300 }] },
        },
        markers: [],
      };
      // speechSpansOf detects BOTH A1 (Host) and A4 (Guest Mic)
      const spans = speechSpansOf(tl);
      expect(spans).toEqual([[0, 180], [300, 480]]);

      const withBed = layBed(tl, tl.sources.bed!, { policy: podPolicy });
      const bedItem = withBed.tracks.A2.items[0] as RenderItem;
      expect(bedItem).toBeDefined();
      expect(bedItem.keys?.gain_db?.length).toBeGreaterThanOrEqual(4);
      // Verify bed ducks down to base (-12) + duck (-14) = -26 dB during speech and swells back to -12 dB in silence
      const minDb = Math.min(...bedItem.keys!.gain_db!.map((k) => k[1]));
      const maxDb = Math.max(...bedItem.keys!.gain_db!.map((k) => k[1]));
      expect(minDb).toBe(-26);
      expect(maxDb).toBe(-12);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Archetype 5: 16:9 SaaS screen recording demo
  // ───────────────────────────────────────────────────────────────────────────
  describe("Archetype 5: 16:9 SaaS screen recording demo", () => {
    it("tags static UI frames neutrally (never junk), resolves screen_demo fit policy, and saves keyframed zoom-to-region + PiP webcam Edj v2 timeline", async () => {
      // Static crisp SaaS desktop frame -> neutral tags, NEVER junk
      const page = new Float32Array(64 * 36).fill(235);
      for (let x = 4; x < 54; x++) page[5 * 64 + x] = 28;
      for (let y = 18; y < 36; y++) for (let x = 26; x < 64; x++) page[y * 64 + x] = (x * 41 + y * 89) % 255;
      const stats = looks(page, 64, 36, new Float32Array(64 * 36).fill(8));
      expect(junkOf(stats)).toBe("");
      expect(isScreenUi(stats)).toBe(true);

      const n = 50;
      const uiRead: PictureRead = {
        fps: 25,
        step: new Float32Array(n),
        cut: new Float32Array(n),
        lag: new Float32Array(n),
        junk: Array(n).fill(""),
        ui: Array(n).fill(true),
        maps: new Uint8Array(n * CX * CY),
      };
      const [uiShot] = shotsOf(uiRead, 2);
      expect(uiShot!.junk).toBeUndefined();
      expect(uiShot!.tags).toEqual(["screen_ui", "static_shot"]);

      const policy = resolveEditPolicy({
        brief: "16:9 SaaS screen recording tutorial walkthrough with cursor zoom and webcam PiP",
        targetS: 180,
      });
      expect(policy.format).toBe("screen_demo");
      expect(policy.framingMode).toBe("fit");
      expect(policy.lookawayCover).toBe(false);

      // Edj v2 timeline: keyframed zoom-to-region on V1 + corner PiP webcam on V2
      const demoTl: Timeline = {
        name: "demo_v1",
        fps: 30,
        width: 1920,
        height: 1080,
        sources: {
          ver_screen: { versionId: "ver_screen", name: "SaaS_Dashboard_Demo.mp4", fps: 30, tc: 0, dur: 1800, w: 1920, h: 1080 },
          ver_cam: { versionId: "ver_cam", name: "Founder_Webcam_PiP.mp4", fps: 30, tc: 0, dur: 1800, w: 1920, h: 1080 },
        },
        tracks: {
          ...emptyTracks(),
          V1: {
            name: "Screen",
            items: [
              {
                src: "ver_screen",
                in: 0,
                len: 300,
                rec: 0,
                keys: {
                  zoom: [
                    [0, 1.0, "ease"],
                    [30, 1.85, "ease"],
                    [240, 1.85, "hold"],
                    [270, 1.0, "ease"],
                  ],
                  pan: [
                    [0, 0, "ease"],
                    [30, -320, "ease"],
                    [270, 0, "ease"],
                  ],
                  tilt: [
                    [0, 0, "ease"],
                    [30, 180, "ease"],
                    [270, 0, "ease"],
                  ],
                },
              } as unknown as Item,
            ],
          },
          V2: {
            name: "Webcam PiP",
            items: [
              {
                src: "ver_cam",
                in: 0,
                len: 300,
                rec: 0,
                zoom: 0.28,
                pan: 640,
                tilt: -340,
                crop: [0.12, 0, 0.12, 0],
              } as unknown as Item,
            ],
          },
          A1: {
            name: "Voice",
            items: [{ src: "ver_cam", in: 0, len: 300, rec: 0 }],
          },
        },
        markers: [{ rec: 30, name: "Zoom into Billing Settings", color: "BLUE", note: "" }],
      };

      // Validate Edj v2 handCheck + FFmpeg filter compilation
      const nle = toNle(demoTl);
      expect(handCheck(nle, rendersOf(demoTl))).toEqual([]);
      const zoomChain = buildVisualChain("0:v", "v1_out", demoTl, demoTl.tracks.V1.items[0] as RenderItem, {
        prep: "",
        frames: 300,
        from: 0,
        speed: 1,
        clear: false,
        prefix: "demo",
      });
      expect(zoomChain.join(";")).toContain("scale=w='trunc");
      expect(zoomChain.join(";")).toContain("eval=frame");
      expect(isOpaqueFullFrame(demoTl, demoTl.tracks.V2.items[0] as RenderItem)).toBe(false);
      expect(shotFilter(demoTl, demoTl.tracks.V2.items[0] as RenderItem, undefined, undefined, 0, true)).toContain("crop=");

      // Save through real HTTP POST /api/editor/empty + PUT /timeline
      if (!rootReplaced) {
        const emptyRes = await call("agency_owner", "POST", "/api/editor/empty", {
          name: "SaaS Demo",
          projectId: CLIENT_A,
          policy: { format: "screen_demo" },
        });
        expect(emptyRes.status).toBe(201);
        const created = (await emptyRes.json()) as { id: string };
        const putRes = await call("agency_owner", "PUT", `/api/editor/${created.id}/drafts/v1/timeline`, {
          timeline: nle,
          render: false,
        });
        expect(putRes.status).toBe(200);
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Archetype 6: Still-image photo essay / slideshow
  // ───────────────────────────────────────────────────────────────────────────
  describe("Archetype 6: Still-image photo essay / slideshow", () => {
    it("accepts PNG/JPG stills via POST /empty and PUT /timeline with Ken Burns keyframes + crossfades and uniform pacing", async () => {
      const policy = resolveEditPolicy(
        {
          brief: "Create a photo slideshow essay from these PNG and JPG photographs with gentle Ken Burns motion",
          targetS: 30,
        },
        { portrait: false },
      );
      expect(policy.format).toBe("slideshow");
      expect(policy.framingMode).toBe("blur_bg");
      expect(policy.qaRules.allowBeatMetronome).toBe(true);
      expect(policy.qaRules.allowLongHolds).toBe(true);

      const slideTl: Timeline = {
        name: "slideshow_v1",
        fps: 30,
        width: 1920,
        height: 1080,
        sources: {
          ver_img1: { versionId: "ver_img1", name: "Photo_01_Sunrise.png", fps: 1, tc: 0, dur: 0, w: 1920, h: 1080, mediaKind: "image", sound: false },
          ver_img2: { versionId: "ver_img2", name: "Photo_02_Harbor.jpg", fps: 1, tc: 0, dur: 0, w: 1920, h: 1080, mediaKind: "image", sound: false },
          ver_music: { versionId: "ver_music", name: "Ambient_Bed.mp3", fps: 30, tc: 0, dur: 2700, w: 0, h: 0 },
        },
        tracks: {
          ...emptyTracks(),
          V1: {
            name: "Photos",
            items: [
              {
                src: "ver_img1",
                in: 0,
                len: 120,
                rec: 0,
                fade_in: 15,
                fade_out: 15,
                keys: {
                  zoom: [[0, 1.0, "linear"], [4, 1.12, "linear"]],
                  pan: [[0, -30, "linear"], [4, 30, "linear"]],
                },
              } as unknown as Item,
              {
                src: "ver_img2",
                in: 0,
                len: 120,
                rec: 120,
                fade_in: 15,
                fade_out: 15,
                keys: {
                  zoom: [[0, 1.1, "linear"], [4, 1.0, "linear"]],
                },
              } as unknown as Item,
            ],
          },
          A2: {
            name: "Music",
            items: [{ src: "ver_music", in: 0, len: 240, rec: 0, gainDb: -8, fade_out: 30 }],
          },
        },
        markers: [],
      };

      const nle = toNle(slideTl);
      expect(handCheck(nle, rendersOf(slideTl))).toEqual([]);

      // Ken Burns chain + fades compile cleanly, and uniform 4s slide pacing produces zero flat-pacing warnings
      const kbChain = buildVisualChain("0:v", "kb_out", slideTl, slideTl.tracks.V1.items[0] as RenderItem, {
        prep: "",
        frames: 120,
        from: 0,
        speed: 1,
        clear: false,
        prefix: "kb",
        fadeArgs: fadeFilter(slideTl.tracks.V1.items[0]!, 0, 120, 30, false, false),
      });
      expect(kbChain.join(";")).toContain("fade=t=in:s=0:n=15");
      expect(kbChain.join(";")).toContain("fade=t=out:s=105:n=15");
      expect(rhythmReport(slideTl, {}, policy).flatRuns).toEqual([]);

      if (!rootReplaced) {
        // Real HTTP POST /api/editor/empty with still image library sources lays them on V1 automatically
        const emptyRes = await call("agency_owner", "POST", "/api/editor/empty", {
          name: "Photo Essay",
          sources: ["ver_img1", "ver_img2"],
          projectId: CLIENT_A,
          policy: { format: "slideshow" },
        });
        expect(emptyRes.status).toBe(201);
        const created = (await emptyRes.json()) as { id: string };

        // Update with Ken Burns + crossfades + music bed
        const saveRes = await call("agency_owner", "PUT", `/api/editor/${created.id}/drafts/v1/timeline`, {
          timeline: nle,
          render: false,
        });
        expect(saveRes.status).toBe(200);
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Archetype 7: Background video + audio-reactive visualizer
  // ───────────────────────────────────────────────────────────────────────────
  describe("Archetype 7: Background video + audio-reactive visualizer", () => {
    it("composites alpha WebM overlay with blend_mode='screen' over V1, feeds audio envelope into card draw, and compiles dynamic gain_db filter", () => {
      const policy = resolveEditPolicy({
        brief: "Looping background video with an audio-reactive spectrum visualizer overlay",
        targetS: 30,
      });
      expect(policy.format).toBe("visualizer_graphic");
      expect(policy.graphicsStyle).toBe("visualizer");
      expect(policy.lookawayCover).toBe(false);
      expect(policy.qaRules.allowBeatMetronome).toBe(true);

      const vizTl: Timeline = {
        name: "viz_v1",
        fps: 30,
        width: 1920,
        height: 1080,
        sources: {
          bg: { versionId: "ver_broll", name: "Bg_Loop.mp4", fps: 30, tc: 0, dur: 900, w: 1920, h: 1080 },
          viz: { versionId: "card-viz1", name: "Spectrum", fps: 30, tc: 0, dur: 900, w: 1920, h: 1080, file: "cards/v1/viz1.webm", alpha: true, sound: false },
          track: { versionId: "ver_music", name: "Synth_Track.mp3", fps: 30, tc: 0, dur: 900, w: 0, h: 0 },
        },
        tracks: {
          ...emptyTracks(),
          V1: { name: "V1", items: [{ src: "bg", in: 0, len: 300, rec: 0 }] },
          V2: {
            name: "Visualizer",
            items: [{ src: "viz", in: 0, len: 300, rec: 0, blend_mode: "screen", opacity: 0.9 } as unknown as Item],
          },
          A2: {
            name: "Music",
            items: [
              {
                src: "track",
                in: 0,
                len: 300,
                rec: 0,
                keys: {
                  gain_db: [
                    [0, -6, "linear"],
                    [90, -14, "linear"],
                    [210, -6, "linear"],
                  ],
                },
              } as unknown as Item,
            ],
          },
        },
        markers: [],
      };

      const overlayItem = vizTl.tracks.V2.items[0] as RenderItem;
      // Alpha + screen blend mode MUST NOT cull V1 underneath
      expect(isOpaqueFullFrame(vizTl, overlayItem)).toBe(false);
      const bm = normalizeBlendMode(overlayItem.blend_mode);
      expect(bm).toBe("screen");

      const comp = buildOverlayComposite("v1", "v2", "comp_out", bm, "s0");
      expect(comp.join(";")).toContain("blend=all_mode=screen");
      expect(comp.join(";")).toContain("alphaextract");
      expect(comp.join(";")).toContain("alphamerge");

      // Audio-reactive envelope (`rms`, `bass`, `beats`, `fps`) sidecar flows through buildCardsDraw into CardsDraw payload
      const editId = "ed-viz-e2e";
      const sf = scriptFile(editId, "v1");
      const af = cardAudioFile(editId, "v1", "c1")!;
      mkdirSync(path.dirname(sf), { recursive: true });
      mkdirSync(path.dirname(af), { recursive: true });
      writeFileSync(sf, "export default function draw(ctx, p) { /* audio-reactive */ }");
      writeFileSync(
        af,
        JSON.stringify({
          fps: 30,
          rms: Array.from({ length: 30 }, (_, i) => Number((0.2 + 0.7 * Math.abs(Math.sin(i / 4))).toFixed(3))),
          bass: Array.from({ length: 30 }, (_, i) => Number((0.1 + 0.8 * Math.abs(Math.cos(i / 3))).toFixed(3))),
          beats: Array.from({ length: 30 }, (_, i) => (i % 10 === 0 ? 1 : 0)),
        }),
      );
      const drawPayload = buildCardsDraw(
        editId,
        "v1",
        {
          style: "spectrum",
          calls: 1,
          draws: 0,
          width: 1920,
          height: 1080,
          fps: 30,
          cards: [{ id: "c1", text: "NOW PLAYING", seconds: 1, mode: "overlay", at: { from: 0, to: 1 } }],
          drawn: [],
          liked: [],
          kept: [],
        },
        vizTl,
      );
      expect(drawPayload).not.toBeNull();
      expect(drawPayload!.cards[0]?.transparent).toBe(true);
      expect(drawPayload!.cards[0]?.content.audio?.rms).toHaveLength(30);
      expect(drawPayload!.cards[0]?.content.audio?.beats[0]).toBe(1);

      // Animated gain_db filter compiles cleanly for FFmpeg audio evaluation
      const gf = gainFilter(vizTl.tracks.A2.items[0] as RenderItem, 0, 30, 10);
      expect(gf).toContain("volume='pow(10,");
      expect(gf).toContain("eval=frame");
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Archetype 8: Multi-editor agency workflow
  // ───────────────────────────────────────────────────────────────────────────
  describe("Archetype 8: Multi-editor agency workflow", () => {
    it("(a) an editor writes from the Mac app's window; the same sign-in in a plain browser (Firefox/Chrome) is view-only", async () => {
      if (rootReplaced) return;
      const macApp = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
      const res = await call("editor_a", "POST", "/api/editor/empty", { name: "Mac Write Test", projectId: CLIENT_A }, { "user-agent": macApp, "x-ct-workspace": CLIENT_A });
      expect(res.status).toBe(201);
      const created = (await res.json()) as { id: string };
      expect(created.id).toBeTruthy();

      for (const ua of [
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:135.0) Gecko/20100101 Firefox/135.0",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
      ]) {
        const refused = await call("editor_a", "PATCH", `/api/editor/${created.id}`, { name: "Browser Rename" }, { "user-agent": ua, "x-ct-workspace": CLIENT_A });
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ code: "READ_ONLY" });
      }
      const renamed = await call("editor_a", "PATCH", `/api/editor/${created.id}`, { name: "Mac Rename OK" }, { "user-agent": macApp, "x-ct-workspace": CLIENT_A });
      expect(renamed.status).toBe(200);
    });

    it("(b) allows workspace-scoped Studio Mac to claim teammate's job while isolating Client B and outsiders", () => {
      const studio = pairDevice("agency_owner", "Client Alpha Studio Mac");
      setDeviceScope(studio.device.id, "workspace", [CLIENT_A]);
      const studioDev = deviceOf(studio.device.id)!;

      expect(canClaimFor(studioDev, { actor: "agency_owner", workspaceId: CLIENT_A })).toBe(true);
      expect(canClaimFor(studioDev, { actor: "editor_a", workspaceId: CLIENT_A })).toBe(true);
      expect(canClaimFor(studioDev, { actor: "editor_b", workspaceId: CLIENT_B })).toBe(false);
      expect(canClaimFor(studioDev, { actor: "outsider" })).toBe(false);
    });

    it("(c) allows attaching org-shared agency SFX library to Client A while blocking Client B private library", () => {
      expect(isOrgSharedLibrary("lib_agency_sfx")).toBe(false);
      expect(setLibrarySharedAcrossOrg("lib_agency_sfx", true)).toBe(true);
      expect(isOrgSharedLibrary("lib_agency_sfx")).toBe(true);

      // Org-shared SFX is accessible from Client A (by both owner and editor_a), blocked for outsider
      expect(canReferenceLibraryFromWorkspace("agency_owner", "lib_agency_sfx", CLIENT_A)).toBe(true);
      expect(canReferenceLibraryFromWorkspace("editor_a", "lib_agency_sfx", CLIENT_A)).toBe(true);
      expect(canReferenceLibraryFromWorkspace("outsider", "lib_agency_sfx", CLIENT_A)).toBe(false);

      // Client B's private library is BLOCKED from Client A
      expect(canReferenceLibraryFromWorkspace("agency_owner", "lib_client_b", CLIENT_A)).toBe(false);
      expect(canReferenceLibraryFromWorkspace("editor_a", "lib_client_b", CLIENT_A)).toBe(false);

      const fakeRow = (library_id: string, id: string) =>
        ({
          id,
          asset_id: `a-${id}`,
          library_id,
          title: id,
          probe: null,
          filed_roll: "b",
        }) as Parameters<typeof rowsWorkspace>[1][number];

      // Mixing Client A clip + org-shared SFX succeeds; mixing Client A + Client B private clip is rejected
      expect(
        rowsWorkspace("agency_owner", [fakeRow("lib_client_a", "ver_vlog"), fakeRow("lib_agency_sfx", "ver_sfx")], CLIENT_A),
      ).toBe(homeOf("agency_owner"));
      expect(
        rowsWorkspace("agency_owner", [fakeRow("lib_client_a", "ver_vlog"), fakeRow("lib_client_b", "ver_beta_priv")], CLIENT_A),
      ).toBeNull();
    });

    it("(d) enforces password-protected comment-scoped Review share link (200 on comment, 403 scope_forbidden on approval)", async () => {
      // Upload a Review asset in Client A via real chunked Review upload flow
      const bytes = Buffer.from("fake-video:AgencyCut.mp4");
      const initRes = await call(
        "agency_owner",
        "POST",
        "/api/review/uploads",
        { name: "AgencyCut.mp4", size: bytes.length },
        { "x-ct-workspace": CLIENT_A },
      );
      expect(initRes.status).toBe(200);
      const init = (await initRes.json()) as { id: string; partSize: number };
      const partRes = await app.request(`/api/review/uploads/${init.id}/parts/1`, {
        method: "POST",
        headers: {
          cookie: cookies["agency_owner"]!,
          "x-ct-workspace": CLIENT_A,
          "upload-length": String(bytes.length),
          "upload-part-size": String(init.partSize),
          "content-length": String(bytes.length),
        },
        body: bytes,
      });
      expect(partRes.status).toBe(200);
      const doneRes = await app.request(`/api/review/uploads/${init.id}/complete`, {
        method: "POST",
        headers: { cookie: cookies["agency_owner"]!, "x-ct-workspace": CLIENT_A },
      });
      expect(doneRes.status).toBe(200);
      await reviewJobsDone();
      const asset = (await doneRes.json()) as { id: string };

      // Enable password-protected share link with scope: "comment"
      const patch = await call(
        "agency_owner",
        "PATCH",
        `/api/review/assets/${asset.id}`,
        { share: { enabled: true, scope: "comment", password: "client-review-secret" } },
        { "x-ct-workspace": CLIENT_A },
      );
      expect(patch.status).toBe(200);
      const patched = (await patch.json()) as { share: { token: string; scope: string; hasPassword: boolean } };
      expect(patched.share.scope).toBe("comment");
      expect(patched.share.hasPassword).toBe(true);
      const token = patched.share.token;

      // Without password -> 401
      const locked = await app.request(`/api/review/s/${token}`);
      expect(locked.status).toBe(401);

      // Unlock with password -> 200 + HttpOnly cookie
      const unlocked = await app.request(`/api/review/s/${token}/unlock`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "client-review-secret" }),
      });
      expect(unlocked.status).toBe(200);
      const shareCookie = unlocked.headers.get("set-cookie")!.split(";")[0]!;

      // Comment succeeds (200)
      const commentRes = await app.request(`/api/review/s/${token}/comments`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: shareCookie,
          "x-review-key": "client-reviewer-key-123456",
        },
        body: JSON.stringify({ version: 1, text: "Trim 0:04 slightly tighter", author: "Client Reviewer" }),
      });
      expect(commentRes.status).toBe(200);

      // Approval is forbidden (403 scope_forbidden)
      const approveRes = await app.request(`/api/review/s/${token}/approval`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: shareCookie },
        body: JSON.stringify({ status: "approved", author: "Client Reviewer" }),
      });
      expect(approveRes.status).toBe(403);
      expect(await approveRes.json()).toMatchObject({ code: "scope_forbidden" });
    });

    it("(e) enforces optimistic locking (baseRev) on concurrent timeline PUTs (first 200, stale second 409 version_conflict) and (f) exports & round-trips multi-track V1..V3 + A1..A3 + gain + markers", async () => {
      if (rootReplaced) return;
      const emptyRes = await call(
        "agency_owner",
        "POST",
        "/api/editor/empty",
        { name: "Agency Multi-Track Edit", projectId: CLIENT_A },
        { "x-ct-workspace": CLIENT_A },
      );
      expect(emptyRes.status).toBe(201);
      const created = (await emptyRes.json()) as { id: string };

      const multiTrack: Timeline = {
        name: "Agency Multi-Track Edit",
        fps: 30,
        width: 1920,
        height: 1080,
        sources: {
          ver_vlog: { versionId: "ver_vlog", name: "Tallinn_POV_Vlog.mp4", fps: 30, tc: 0, dur: 1800, w: 1920, h: 1080 },
          ver_broll: { versionId: "ver_broll", name: "Broll_City.mp4", fps: 30, tc: 0, dur: 1800, w: 1920, h: 1080 },
          ver_card_bg: { versionId: "ver_card_bg", name: "Card_Overlay.mp4", fps: 30, tc: 0, dur: 1800, w: 1920, h: 1080 },
          ver_music: { versionId: "ver_music", name: "Ambient_Bed.mp3", fps: 30, tc: 0, dur: 2700, w: 0, h: 0 },
          ver_sfx: { versionId: "ver_sfx", name: "Whoosh_Clean.wav", fps: 30, tc: 0, dur: 2700, w: 0, h: 0 },
        },
        tracks: {
          ...emptyTracks(),
          V1: { name: "V1", items: [{ src: "ver_vlog", in: 0, len: 300, rec: 0, link: "l1" }] },
          V2: { name: "V2", items: [{ src: "ver_broll", in: 0, len: 90, rec: 60 }] },
          V3: { name: "V3", items: [{ src: "ver_card_bg", in: 0, len: 60, rec: 180 }] },
          A1: { name: "A1", items: [{ src: "ver_vlog", in: 0, len: 300, rec: 0, link: "l1", gainDb: 1.5 }] },
          A2: { name: "A2", items: [{ src: "ver_music", in: 0, len: 300, rec: 0, gainDb: -16 }] },
          A3: { name: "A3", items: [{ src: "ver_sfx", in: 0, len: 30, rec: 60, gainDb: -5 }] },
        },
        markers: [
          { rec: 60, name: "B-roll In", color: "GREEN", note: "" },
          { rec: 180, name: "Lower Third", color: "BLUE", note: "" },
        ],
      };

      // (e) Read initial rev, save #1 with baseRev succeeds (200), stale save #2 with same baseRev returns 409 version_conflict
      const rev0Res = await call("agency_owner", "GET", `/api/editor/${created.id}/drafts/v1`, undefined, {
        "x-ct-workspace": CLIENT_A,
      });
      expect(rev0Res.status).toBe(200);
      const rev0 = ((await rev0Res.json()) as { rev: number }).rev;

      const nle = toNle(multiTrack);
      const put1 = await call(
        "agency_owner",
        "PUT",
        `/api/editor/${created.id}/drafts/v1/timeline`,
        { timeline: nle, baseRev: rev0, render: false },
        { "x-ct-workspace": CLIENT_A },
      );
      expect(put1.status).toBe(200);
      const body1 = (await put1.json()) as { rev: number };
      expect(body1.rev).toBeGreaterThan(rev0);

      const put2Stale = await call(
        "editor_a",
        "PUT",
        `/api/editor/${created.id}/drafts/v1/timeline`,
        { timeline: nle, baseRev: rev0, render: false },
        { "x-ct-workspace": CLIENT_A },
      );
      expect(put2Stale.status).toBe(409);
      expect(await put2Stale.json()).toMatchObject({ code: "version_conflict" });

      // (f) HTTP multi-track export (manifest + FCPXML + OTIO) and universal round-trip via sentBack()
      const manifestRes = await call(
        "agency_owner",
        "GET",
        `/api/editor/${created.id}/drafts/v1/export?format=manifest&ttlDays=14&relative=1`,
        undefined,
        { "x-ct-workspace": CLIENT_A },
      );
      expect(manifestRes.status).toBe(200);
      const manifest = (await manifestRes.json()) as {
        version: number;
        ttlDays: number;
        renewable: boolean;
        relativeMap: Record<string, { relative: string; original: string }>;
      };
      expect(manifest.version).toBe(1);
      expect(manifest.ttlDays).toBe(14);
      expect(manifest.renewable).toBe(true);
      expect(Object.keys(manifest.relativeMap).length).toBeGreaterThanOrEqual(4);

      const fcpxmlRes = await call(
        "agency_owner",
        "GET",
        `/api/editor/${created.id}/drafts/v1/export?format=fcpxml`,
        undefined,
        { "x-ct-workspace": CLIENT_A },
      );
      expect(fcpxmlRes.status).toBe(200);
      const fcpxmlText = await fcpxmlRes.text();
      expect(fcpxmlText).toContain('lane="1"');
      expect(fcpxmlText).toContain('lane="2"');
      expect(fcpxmlText).toContain('lane="-1"');
      expect(fcpxmlText).toContain('lane="-2"');
      expect(fcpxmlText).toContain("-16dB");
      expect(fcpxmlText).toContain('value="B-roll In"');

      const otioRes = await call(
        "agency_owner",
        "GET",
        `/api/editor/${created.id}/drafts/v1/export?format=otio`,
        undefined,
        { "x-ct-workspace": CLIENT_A },
      );
      expect(otioRes.status).toBe(200);
      const otioText = await otioRes.text();

      // Round-trip BOTH exported FCPXML and OTIO back through fromSentBack()
      const exportFiles = Object.fromEntries(
        Object.entries(manifest.relativeMap).map(([k, v]) => [k, v.original]),
      );
      const rtFcpxml = fromSentBack(
        multiTrack,
        exportFiles,
        importTimeline("agency.fcpxml", fcpxmlText),
        timelineSources("agency.fcpxml", fcpxmlText),
        formatOf(fcpxmlText),
      );
      expect(rtFcpxml.tracks.V1.items).toHaveLength(1);
      expect(rtFcpxml.tracks.V2.items).toHaveLength(1);
      expect(rtFcpxml.tracks.V3?.items).toHaveLength(1);
      expect(rtFcpxml.tracks.A2.items).toHaveLength(1);
      expect(rtFcpxml.tracks.A3.items).toHaveLength(1);
      expect(rtFcpxml.markers.map((m) => m.name)).toEqual(["B-roll In", "Lower Third"]);

      const rtOtio = fromSentBack(
        multiTrack,
        exportFiles,
        importTimeline("agency.otio", otioText),
        timelineSources("agency.otio", otioText),
        formatOf(otioText),
      );
      expect(rtOtio.tracks.V1.items).toHaveLength(1);
      expect(rtOtio.tracks.V2.items).toHaveLength(1);
      expect(rtOtio.tracks.V3?.items).toHaveLength(1);
      expect(rtOtio.tracks.A1.items).toHaveLength(1);
      expect(rtOtio.tracks.A2.items).toHaveLength(1);
      expect(rtOtio.tracks.A3.items).toHaveLength(1);
      expect(rtOtio.markers.map((m) => m.name)).toEqual(["B-roll In", "Lower Third"]);
    });
  });
});
