import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Critique } from "../../contracts/edit-plan";
import { defaultPolicyFor, type Timeline, type TimelineSource } from "../../contracts/editor";
import type { DraftFile } from "./store";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "talking-fix-"));
process.env.APP_SECRET = "talking-fix-secret";

vi.mock("../ai-complete", async () => {
  const m = await vi.importActual<typeof import("../ai-complete")>("../ai-complete");
  return { ...m, aiFor: vi.fn(m.aiFor), completeWithFallback: vi.fn(m.completeWithFallback) };
});

const { aiFor, completeWithFallback } = await import("../ai-complete");
const { libraryDb } = await import("../library/db");
const { createUser } = await import("../users");
const { wordSlips } = await import("./checks");
const { emptyTracks } = await import("./timeline");
const { createEdit } = await import("./store");
const { fixTalkingCut } = await import("./talking-fix");

const src = (id: string, name: string, w = 1080, h = 1920, dur = 300, fps = 25, file?: string): TimelineSource => ({
  versionId: id,
  name,
  fps,
  tc: 0,
  dur,
  w,
  h,
  ...(file ? { file } : {}),
});

function baseTimeline(): Timeline {
  const tracks = emptyTracks();
  tracks.V1.items = [{ src: "spk", in: 0, len: 250, rec: 0, link: "c1" }];
  tracks.V2.items = [
    { src: "bad_broll", in: 0, len: 75, rec: 50 },
    { src: "card_1", in: 0, len: 50, rec: 175 },
  ];
  tracks.A1.items = [{ src: "spk", in: 0, len: 250, rec: 0, link: "c1" }];
  return {
    name: "Talk v1",
    fps: 25,
    width: 1080,
    height: 1920,
    sources: {
      spk: src("spk", "Speaker", 1080, 1920, 600, 25),
      bad_broll: src("bad_broll", "Hound Plank Drills", 1080, 1920, 300, 25),
      card_1: src("card_1", "Offer Card", 1080, 1920, 100, 25, "/tmp/card_1.mov"),
    },
    tracks,
    markers: [],
  };
}

describe("talking-head pre-Review self-fix (talking-fix)", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("drops contradictory V2 B-roll cutaways back to speaker while leaving V1, A1, and drawn cards untouched", async () => {
    createUser("fix_u1", "pw123456");
    const edit = (await createEdit("fix_u1", { sources: ["spk"], brief: "Tiny Acrobatics promo" }))!;
    const draft: DraftFile = { timeline: baseTimeline(), notes: [] };
    // pictureShots: 1=speaker(0-2s), 2=bad_broll(2-5s), 3=speaker(5-7s), 4=card_1(7-9s), 5=speaker(9-10s)
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [
        { n: 2, why: "hound doing drills contradicts the line", fix: "drop", at: 2, dur: 3 },
        { n: 4, why: "card looks bright", fix: "drop", at: 7, dur: 2 },
      ],
    };

    const fixed = await fixTalkingCut(edit, "fix_u1", draft, verdict, {});
    expect(fixed).not.toBeNull();
    // bad_broll is dropped, drawn card_1 is NEVER dropped, V1/A1 stay intact
    expect(fixed!.timeline.tracks.V2.items.map((i) => i.src)).toEqual(["card_1"]);
    expect(fixed!.timeline.tracks.V1.items).toEqual(draft.timeline.tracks.V1.items);
    expect(fixed!.timeline.tracks.A1.items).toEqual(draft.timeline.tracks.A1.items);
    expect(fixed!.timeline.sources.bad_broll).toBeUndefined();
    expect(fixed!.notes.some((n) => n.startsWith("Self-fix before Review:"))).toBe(true);
  });

  it("fixes letterboxed landscape B-roll in place via coverZoom when failure is framing-only", async () => {
    createUser("fix_u2", "pw123456");
    const edit = (await createEdit("fix_u2", { sources: ["spk"], brief: "Tiny Acrobatics promo" }))!;
    const tl = baseTimeline();
    tl.sources.bad_broll = src("bad_broll", "Puppy Floor Wide", 1920, 1080, 300, 25);
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 2, why: "black letterbox bars above and below uncropped landscape clip", at: 2, dur: 3 }],
    };

    const fixed = await fixTalkingCut(edit, "fix_u2", { timeline: tl, notes: [] }, verdict, {});
    expect(fixed).not.toBeNull();
    expect(fixed!.timeline.tracks.V2.items[0]?.src).toBe("bad_broll");
    expect(fixed!.timeline.tracks.V2.items[0]?.zoom).toBeGreaterThan(3);
  });

  it("replaces a failed cutaway using AI pick + coverZoom when fix is replace and a clean unused clip exists", async () => {
    createUser("fix_u3", "pw123456");
    const db = libraryDb();
    const landProbe = JSON.stringify({ duration: 10, fps: 25, width: 1920, height: 1080, hasAudio: false });
    const spkProbe = JSON.stringify({ duration: 20, fps: 25, width: 1080, height: 1920, hasAudio: true });
    db.exec(`
      INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_tf', 'fix_u3', 'Lib', 'local', 0);
      INSERT INTO collections (id, library_id, parent_id, name, kind, query, created_at, created_by) VALUES ('col_tf', 'lib_tf', NULL, 'B-roll', 'manual', NULL, 0, 'fix_u3');
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES
        ('ast_tf_spk', 'lib_tf', 'video', 'Speaker', 'fix_u3', 0),
        ('ast_tf_good', 'lib_tf', 'video', 'Puppy Mat Rolling', 'fix_u3', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES
        ('ver_tf_spk', 'ast_tf_spk', 1, 'k0', 1, 'x0', 'ready', '${spkProbe}', 'fix_u3', 0),
        ('ver_tf_good', 'ast_tf_good', 1, 'k1', 1, 'x1', 'ready', '${landProbe}', 'fix_u3', 0);
      UPDATE assets SET current_version_id = 'ver_tf_spk' WHERE id = 'ast_tf_spk';
      UPDATE assets SET current_version_id = 'ver_tf_good' WHERE id = 'ast_tf_good';
      INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_tf', 'ast_tf_good', 0, 'fix_u3');
    `);

    const edit = (await createEdit("fix_u3", { sources: ["ver_tf_spk"], brollCollectionId: "col_tf", brief: "Tiny Acrobatics promo" }))!;
    const tl = baseTimeline();
    tl.sources.spk = src("ver_tf_spk", "Speaker", 1080, 1920, 600, 25);
    tl.tracks.V1.items[0]!.src = "ver_tf_spk";
    tl.tracks.A1.items[0]!.src = "ver_tf_spk";

    vi.mocked(aiFor).mockReturnValueOnce({ only: ["anthropic"], apiKey: "test", mac: { label: "Editor B-roll fix" } });
    vi.mocked(completeWithFallback).mockImplementationOnce(async (_s, _u, _sig, parse) =>
      parse(JSON.stringify({ picks: [{ n: 1, clip: "C1" }] })),
    );

    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 2, why: "wrong subject hound", fix: "replace", want: "puppy rolling on mat", at: 2, dur: 3 }],
    };

    const fixed = await fixTalkingCut(edit, "fix_u3", { timeline: tl, notes: [] }, verdict, {});
    expect(fixed).not.toBeNull();
    expect(fixed!.timeline.tracks.V2.items[0]?.src).toBe("ver_tf_good");
    // Landscape replacement in 1080x1920 vertical timeline gets coverZoom
    expect(fixed!.timeline.tracks.V2.items[0]?.zoom).toBeGreaterThan(3);
  });

  it("closes a flagged sub-second speaker flash squeezed between two V2 cutaways", async () => {
    createUser("fix_u4", "pw123456");
    const edit = (await createEdit("fix_u4", { sources: ["spk"], brief: "Tiny Acrobatics promo" }))!;
    const tl = baseTimeline();
    tl.sources.b2 = src("b2", "Puppy Smile", 1080, 1920, 300, 25);
    tl.tracks.V2.items = [
      { src: "bad_broll", in: 0, len: 50, rec: 25 }, // 1.0-3.0s
      // 0.4s speaker flash at 3.0-3.4s (frames 75..85)
      { src: "b2", in: 25, len: 50, rec: 85 }, // 3.4-5.4s
    ];
    // pictureShots: 1=spk(0-1), 2=bad_broll(1-3), 3=spk(3-3.4), 4=b2(3.4-5.4), 5=spk(5.4-10)
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 3, why: "brief 0.4s speaker flash between cutaways", at: 3, dur: 0.4 }],
    };

    const fixed = await fixTalkingCut(edit, "fix_u4", { timeline: tl, notes: [] }, verdict, {});
    expect(fixed).not.toBeNull();
    expect(fixed!.timeline.tracks.V2.items[0]?.len).toBe(60); // extended across 10-frame gap
  });

  it("trims a duplicated word across a V1/A1 speech cut and verifies the slip is gone", async () => {
    createUser("fix_u5", "pw123456");
    const edit = (await createEdit("fix_u5", { sources: ["spk"], brief: "Tiny Acrobatics promo" }))!;
    const tracks = emptyTracks();
    tracks.V1.items = [
      { src: "spk", in: 0, len: 50, rec: 0, link: "c1" }, // 0..2s
      { src: "spk", in: 100, len: 75, rec: 50, link: "c2" }, // 4..7s
    ];
    tracks.A1.items = [
      { src: "spk", in: 0, len: 50, rec: 0, link: "c1" },
      { src: "spk", in: 100, len: 75, rec: 50, link: "c2" },
    ];
    const tl: Timeline = {
      name: "Talk v1",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: { spk: src("spk", "Speaker", 1080, 1920, 500, 25) },
      tracks,
      markers: [],
    };
    const words = {
      spk: [
        { w: "Owners", s: 0.1, e: 0.6 },
        { w: "buy", s: 0.7, e: 1.0 },
        { w: "toys", s: 1.2, e: 1.7 },
        // second take starts at 4.0s repeating "toys"
        { w: "toys", s: 4.05, e: 4.45 },
        { w: "every", s: 4.6, e: 5.0 },
        { w: "year", s: 5.2, e: 5.8 },
      ],
    };
    expect(wordSlips(tl, words)).toHaveLength(1);

    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 2, why: "said twice across a cut: “toys | toys”", at: 2, dur: 3 }],
    };

    const fixed = await fixTalkingCut(edit, "fix_u5", { timeline: tl, notes: [] }, verdict, words);
    expect(fixed).not.toBeNull();
    expect(wordSlips(fixed!.timeline, words)).toHaveLength(0);
    // V1 and A1 stayed strictly in sync
    expect(fixed!.timeline.tracks.V1.items[1]).toMatchObject({
      in: fixed!.timeline.tracks.A1.items[1]!.in,
      len: fixed!.timeline.tracks.A1.items[1]!.len,
      rec: fixed!.timeline.tracks.A1.items[1]!.rec,
    });
  });

  it("returns null when no fixable issue exists so unfixable cuts are filed immediately", async () => {
    createUser("fix_u6", "pw123456");
    const edit = (await createEdit("fix_u6", { sources: ["spk"], brief: "Tiny Acrobatics promo" }))!;
    const tl = baseTimeline();
    tl.tracks.V2.items = [];
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 1, why: "the video ends on black", at: 0, dur: 10 }],
    };
    expect(await fixTalkingCut(edit, "fix_u6", { timeline: tl, notes: [] }, verdict, {})).toBeNull();
  });

  it("trims a duplicated word across linked external-mic V1/A1 cuts cleanly", async () => {
    createUser("fix_u7", "pw123456");
    const edit = (await createEdit("fix_u7", { sources: ["cam", "mic"], brief: "Tiny Acrobatics promo" }))!;
    const tracks = emptyTracks();
    tracks.V1.items = [
      { src: "cam", in: 0, len: 50, rec: 0, link: "c1" },
      { src: "cam", in: 100, len: 75, rec: 50, link: "c2" },
    ];
    tracks.A1.items = [
      { src: "mic", in: 0, len: 50, rec: 0, link: "c1" },
      { src: "mic", in: 100, len: 75, rec: 50, link: "c2" },
    ];
    const tl: Timeline = {
      name: "Talk ext-mic v1",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {
        cam: src("cam", "Camera", 1080, 1920, 500, 25),
        mic: src("mic", "Boom Mic", 0, 0, 500, 25),
      },
      tracks,
      markers: [],
    };
    const words = {
      mic: [
        { w: "Puppies", s: 0.1, e: 0.6 },
        { w: "love", s: 0.7, e: 1.0 },
        { w: "mats", s: 1.2, e: 1.7 },
        { w: "mats", s: 4.05, e: 4.45 },
        { w: "every", s: 4.6, e: 5.0 },
        { w: "day", s: 5.2, e: 5.8 },
      ],
    };
    expect(wordSlips(tl, words)).toHaveLength(1);
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 2, why: "said twice across a cut: “mats | mats”", at: 2, dur: 3 }],
    };
    const fixed = await fixTalkingCut(edit, "fix_u7", { timeline: tl, notes: [] }, verdict, words);
    expect(fixed).not.toBeNull();
    expect(wordSlips(fixed!.timeline, words)).toHaveLength(0);
    expect(fixed!.timeline.tracks.V1.items[1]!.len).toBe(fixed!.timeline.tracks.A1.items[1]!.len);
    expect(fixed!.timeline.tracks.V1.items[1]!.in).toBe(fixed!.timeline.tracks.A1.items[1]!.in);
  });

  it("never mutates, zooms, or drops an intro reaction PIP on V2", async () => {
    createUser("fix_u8", "pw123456");
    const edit = (await createEdit("fix_u8", { sources: ["spk"], brief: "Intro reaction edit" }))!;
    const tracks = emptyTracks();
    // Intro on V1 (0..100) with reaction PIP on V2 (50..100, zoom 0.3), followed by speaker (100..250) and bad B-roll (150..200)
    tracks.V1.items = [
      { src: "intro_clip", in: 0, len: 100, rec: 0, link: "intro" },
      { src: "spk", in: 0, len: 150, rec: 100, link: "c1" },
    ];
    tracks.A1.items = [
      { src: "intro_clip", in: 0, len: 100, rec: 0, link: "intro" },
      { src: "spk", in: 0, len: 150, rec: 100, link: "c1" },
    ];
    tracks.V2.items = [
      { src: "react_pip", in: 0, len: 15, rec: 85, zoom: 0.3, pan: -300, tilt: -500 }, // < 0.8s corner PIP inside intro
      { src: "bad_broll", in: 0, len: 50, rec: 150 },
    ];
    const tl: Timeline = {
      name: "Intro v1",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {
        intro_clip: src("intro_clip", "Intro", 1080, 1920, 200, 25),
        react_pip: src("react_pip", "Reaction", 1920, 1080, 200, 25),
        spk: src("spk", "Speaker", 1080, 1920, 250, 25),
        bad_broll: src("bad_broll", "Bad B-roll", 1080, 1920, 200, 25),
      },
      tracks,
      markers: [],
    };
    // Shot 2 is the intro reaction PIP (flagged for framing & drop), shot 4 is the mismatched B-roll
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [
        { n: 2, why: "black bars and awkward frame crop", at: 3.4, dur: 0.6 },
        { n: 4, why: "contradicts what is being said", fix: "drop", at: 6, dur: 2 },
      ],
    };
    const fixed = await fixTalkingCut(edit, "fix_u8", { timeline: tl, notes: [] }, verdict, {});
    expect(fixed).not.toBeNull();
    // Bad B-roll dropped, but intro reaction PIP kept untouched (even though < 0.8s and landscape zoom 0.3)
    expect(fixed!.timeline.tracks.V2.items).toEqual([
      { src: "react_pip", in: 0, len: 15, rec: 85, zoom: 0.3, pan: -300, tilt: -500 },
    ]);
  });

  it("shifts A3 sound effects and speakers spans when trimming a duplicated word", async () => {
    createUser("fix_u9", "pw123456");
    const edit = (await createEdit("fix_u9", { sources: ["spk"], brief: "Tiny Acrobatics promo" }))!;
    const tracks = emptyTracks();
    tracks.V1.items = [
      { src: "spk", in: 0, len: 50, rec: 0, link: "c1" },
      { src: "spk", in: 100, len: 75, rec: 50, link: "c2" },
    ];
    tracks.A1.items = [
      { src: "spk", in: 0, len: 50, rec: 0, link: "c1" },
      { src: "spk", in: 100, len: 75, rec: 50, link: "c2" },
    ];
    tracks.A3.items = [{ src: "sfx1", in: 0, len: 10, rec: 90, gainDb: -6 }];
    const tl: Timeline = {
      name: "Talk A3 v1",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {
        spk: src("spk", "Speaker", 1080, 1920, 500, 25),
        sfx1: src("sfx1", "Whoosh", 0, 0, 50, 25),
      },
      tracks,
      markers: [],
      speakers: [
        { rec: 0, len: 50, speaker: 1 },
        { rec: 50, len: 75, speaker: 2 },
      ],
    };
    const words = {
      spk: [
        { w: "Owners", s: 0.1, e: 0.6 },
        { w: "buy", s: 0.7, e: 1.0 },
        { w: "toys", s: 1.2, e: 1.7 },
        { w: "toys", s: 4.05, e: 4.45 },
        { w: "every", s: 4.6, e: 5.0 },
        { w: "year", s: 5.2, e: 5.8 },
      ],
    };
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 2, why: "said twice across a cut: “toys | toys”", at: 2, dur: 3 }],
    };
    const fixed = await fixTalkingCut(edit, "fix_u9", { timeline: tl, notes: [] }, verdict, words);
    expect(fixed).not.toBeNull();
    const trimF = 75 - fixed!.timeline.tracks.V1.items[1]!.len;
    expect(trimF).toBeGreaterThan(0);
    expect(fixed!.timeline.tracks.A3.items[0]!.rec).toBe(90 - trimF);
    expect(fixed!.timeline.speakers).toEqual([
      { rec: 0, len: 50, speaker: 1 },
      { rec: 50, len: 75 - trimF, speaker: 2 },
    ]);
  });

  it("fills the tail when a voice-only cover replacement clip is shorter than the failed slot", async () => {
    createUser("fix_u10", "pw123456");
    const db = libraryDb();
    const shortProbe = JSON.stringify({ duration: 1.2, fps: 25, width: 1080, height: 1920, hasAudio: false });
    const voiceProbe = JSON.stringify({ duration: 4, fps: 25, width: 0, height: 0, hasAudio: true });
    db.exec(`
      INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_cov', 'fix_u10', 'Lib', 'local', 0);
      INSERT INTO collections (id, library_id, parent_id, name, kind, query, created_at, created_by) VALUES ('col_cov', 'lib_cov', NULL, 'B-roll', 'manual', NULL, 0, 'fix_u10');
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES
        ('ast_vo', 'lib_cov', 'audio', 'Voice', 'fix_u10', 0),
        ('ast_badc', 'lib_cov', 'video', 'Bad Cover', 'fix_u10', 0),
        ('ast_sh1', 'lib_cov', 'video', 'Short Clip A', 'fix_u10', 0),
        ('ast_sh2', 'lib_cov', 'video', 'Short Clip B', 'fix_u10', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES
        ('ver_vo', 'ast_vo', 1, 'k0', 1, 'x0', 'ready', '${voiceProbe}', 'fix_u10', 0),
        ('ver_badc', 'ast_badc', 1, 'k1', 1, 'x1', 'ready', '${shortProbe}', 'fix_u10', 0),
        ('ver_sh1', 'ast_sh1', 1, 'k2', 1, 'x2', 'ready', '${shortProbe}', 'fix_u10', 0),
        ('ver_sh2', 'ast_sh2', 1, 'k3', 1, 'x3', 'ready', '${shortProbe}', 'fix_u10', 0);
      UPDATE assets SET current_version_id = 'ver_vo' WHERE id = 'ast_vo';
      UPDATE assets SET current_version_id = 'ver_badc' WHERE id = 'ast_badc';
      UPDATE assets SET current_version_id = 'ver_sh1' WHERE id = 'ast_sh1';
      UPDATE assets SET current_version_id = 'ver_sh2' WHERE id = 'ast_sh2';
      INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES
        ('col_cov', 'ast_badc', 0, 'fix_u10'),
        ('col_cov', 'ast_sh1', 1, 'fix_u10'),
        ('col_cov', 'ast_sh2', 2, 'fix_u10');
    `);
    const edit = (await createEdit("fix_u10", { sources: ["ver_vo"], brollCollectionId: "col_cov", brief: "Voice cover" }))!;
    const tracks = emptyTracks();
    tracks.V1.items = [{ src: "ver_vo", in: 0, len: 75, rec: 0 }];
    tracks.A1.items = [{ src: "ver_vo", in: 0, len: 75, rec: 0 }];
    tracks.V2.items = [{ src: "ver_badc", in: 0, len: 75, rec: 0 }]; // 3.0s slot; replacements are only 1.2s (30f) each
    const tl: Timeline = {
      name: "Cover v1",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {
        ver_vo: src("ver_vo", "Voice", 0, 0, 100, 25),
        ver_badc: src("ver_badc", "Bad Cover", 1080, 1920, 100, 25),
      },
      tracks,
      markers: [],
    };
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 1, why: "off-topic footage", fix: "replace", at: 0, dur: 3 }],
    };
    const fixed = await fixTalkingCut(edit, "fix_u10", { timeline: tl, notes: [] }, verdict, {});
    expect(fixed).not.toBeNull();
    const v2 = fixed!.timeline.tracks.V2.items;
    expect(v2.every((i) => i.src !== "ver_badc")).toBe(true);
    // Total coverage spans the full 75 frames with zero black gap
    expect(v2.reduce((n, i) => n + i.len, 0)).toBe(75);
    expect(v2[0]!.rec).toBe(0);
    for (let i = 1; i < v2.length; i++) {
      expect(v2[i]!.rec).toBe(v2[i - 1]!.rec + v2[i - 1]!.len);
    }
  });

  it("prevents adjacent V2 cards from overlapping and re-slices cV.path + clamps fades when trimming a duplicated word", async () => {
    createUser("fix_u11", "pw123456");
    const edit = (await createEdit("fix_u11", { sources: ["spk"], brief: "Card overlap & path test" }))!;
    const tracks = emptyTracks();
    // V1/A1: [0..50) + [50..125) (25fps -> 5.0s total). Second clip has a reframed path and large fades.
    tracks.V1.items = [
      { src: "spk", in: 0, len: 50, rec: 0, link: "c1" },
      {
        src: "spk",
        in: 100,
        len: 75,
        rec: 50,
        link: "c2",
        zoom: 1.78,
        path: [
          { t: 0, x: 0.2 },
          { t: 1.0, x: 0.8 },
          { t: 3.0, x: 0.5 },
        ],
        fade_in: 40,
        fade_out: 40,
      },
    ];
    tracks.A1.items = [
      { src: "spk", in: 0, len: 50, rec: 0, link: "c1" },
      { src: "spk", in: 100, len: 75, rec: 50, link: "c2", fade_in: 40, fade_out: 40 },
    ];
    // Card 1 starts inside trimmed region [50..64) -> snaps to 50 with len 30 -> [50..80).
    // Card 2 starts after trimmed region at 82 -> shifts left by ~14 to 68 -> would overlap Card 1 [50..80) near timeline end!
    tracks.V2.items = [
      { src: "card_a", in: 0, len: 30, rec: 54 },
      { src: "card_b", in: 0, len: 43, rec: 82 },
    ];
    const tl: Timeline = {
      name: "Card overlap v1",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {
        spk: src("spk", "Speaker", 1920, 1080, 500, 25),
        card_a: src("card_a", "Card A", 1080, 1920, 100, 25, "/tmp/card_a.mov"),
        card_b: src("card_b", "Card B", 1080, 1920, 100, 25, "/tmp/card_b.mov"),
      },
      tracks,
      markers: [],
    };
    const words = {
      spk: [
        { w: "Owners", s: 0.1, e: 0.6 },
        { w: "buy", s: 0.7, e: 1.0 },
        { w: "toys", s: 1.2, e: 1.7 },
        { w: "toys", s: 4.05, e: 4.45 },
        { w: "every", s: 4.6, e: 5.0 },
        { w: "year", s: 5.2, e: 5.8 },
      ],
    };
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 2, why: "said twice across a cut: “toys | toys”", at: 2, dur: 3 }],
    };

    const fixed = await fixTalkingCut(edit, "fix_u11", { timeline: tl, notes: [] }, verdict, words);
    expect(fixed).not.toBeNull();
    const outTl = fixed!.timeline;

    // V2 cards must NEVER overlap and must stay within new V1 end
    const v1End = Math.max(...outTl.tracks.V1.items.map((i) => i.rec + i.len));
    const v2 = outTl.tracks.V2.items;
    expect(v2).toHaveLength(2);
    expect(v2[0]!.rec + v2[0]!.len).toBeLessThanOrEqual(v2[1]!.rec);
    expect(v2[1]!.rec + v2[1]!.len).toBeLessThanOrEqual(v1End);

    // cV.path was re-sliced to start at t=0 and end at cV.len / fps (with interior key shifted left)
    const v1Trimmed = outTl.tracks.V1.items[1]!;
    const a1Trimmed = outTl.tracks.A1.items[1]!;
    const trimS = (75 - v1Trimmed.len) / outTl.fps;
    expect(v1Trimmed.path).toBeDefined();
    expect(v1Trimmed.path![0]!.t).toBe(0);
    expect(v1Trimmed.path![0]!.x).toBeGreaterThan(0.2); // interpolated past t=0
    expect(v1Trimmed.path!.at(-1)!.t).toBeCloseTo(v1Trimmed.len / outTl.fps, 2);
    expect(v1Trimmed.path!.some((k) => Math.abs(k.t - (1.0 - trimS)) < 0.01 && k.x === 0.8)).toBe(true);

    // Fades on both trimmed V1 and A1 are clamped to fit within the shortened length
    expect((v1Trimmed.fade_in ?? 0) + (v1Trimmed.fade_out ?? 0)).toBeLessThanOrEqual(v1Trimmed.len);
    expect((a1Trimmed.fade_in ?? 0) + (a1Trimmed.fade_out ?? 0)).toBeLessThanOrEqual(a1Trimmed.len);
  });

  it("preserves non-fill framingMode (fit) on V2 and V1 without center-cropping UI, and fixes mixed-aspect V1 in fill mode", async () => {
    createUser("fix_u12", "secret123", { role: "user" });
    const screenEdit = {
      ...(await createEdit("fix_u12", { sources: ["spk"], name: "Screen demo" }))!,
      policy: defaultPolicyFor("screen_demo"),
    };
    const tracks = emptyTracks();
    tracks.V1.items = [{ src: "spk", in: 0, len: 150, rec: 0, link: "c1", zoom: 1.8 }];
    tracks.A1.items = [{ src: "spk", in: 0, len: 150, rec: 0, link: "c1" }];
    // Landscape screen recording on V2 accidentally zoomed/cropped in a portrait frame
    tracks.V2.items = [{ src: "ui_clip", in: 0, len: 60, rec: 40, zoom: 3.16 }];
    const tl: Timeline = {
      name: "Screen v1",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {
        spk: src("spk", "Webcam", 1920, 1080, 300, 25),
        ui_clip: src("ui_clip", "Dashboard UI", 1920, 1080, 300, 25),
      },
      tracks,
      markers: [],
    };
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [
        { n: 1, why: "cropped frame cuts off the UI edges", at: 0, dur: 1.6 },
        { n: 2, why: "black bars or clipped aspect crop on dashboard", at: 1.6, dur: 2.4 },
      ],
    };
    const fixed = await fixTalkingCut(screenEdit, "fix_u12", { timeline: tl, notes: [] }, verdict, {});
    expect(fixed).not.toBeNull();
    // Both V1 and V2 preserve full frame (frame: "fit", no forced crop zoom)
    expect(fixed!.timeline.tracks.V1.items[0]!.frame).toBe("fit");
    expect(fixed!.timeline.tracks.V1.items[0]!.zoom).toBeUndefined();
    expect(fixed!.timeline.tracks.V2.items[0]!.frame).toBe("fit");
    expect(fixed!.timeline.tracks.V2.items[0]!.zoom).toBeUndefined();

    // Now test fill mode on mixed-aspect V1: letterboxed landscape speaker in portrait canvas gets fillZoom
    const fillEdit = (await createEdit("fix_u12", { sources: ["spk"], name: "Talking fill" }))!;
    const tracks2 = emptyTracks();
    tracks2.V1.items = [{ src: "spk", in: 0, len: 100, rec: 0, link: "c1" }];
    tracks2.A1.items = [{ src: "spk", in: 0, len: 100, rec: 0, link: "c1" }];
    const tl2: Timeline = {
      name: "Fill V1",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: { spk: src("spk", "Landscape Speaker", 1920, 1080, 300, 25) },
      tracks: tracks2,
      markers: [],
    };
    const fillVerdict: Critique = {
      ok: false,
      round: 1,
      fails: [{ n: 1, why: "letterboxed with black bars top and bottom", at: 0, dur: 4 }],
    };
    const fillFixed = await fixTalkingCut(fillEdit, "fix_u12", { timeline: tl2, notes: [] }, fillVerdict, {});
    expect(fillFixed).not.toBeNull();
    expect(fillFixed!.timeline.tracks.V1.items[0]!.zoom).toBeGreaterThan(3);
  });

  it("shifts V3+ and A4+ overlay tracks on duplicate-word trim and closes speaker slivers using still-image B-roll", async () => {
    createUser("fix_u13", "secret123", { role: "user" });
    const edit = (await createEdit("fix_u13", { sources: ["spk"], name: "Multi-track + Still" }))!;
    const tracks = emptyTracks();
    tracks.V1.items = [
      { src: "spk", in: 0, len: 50, rec: 0, link: "c1" },
      { src: "spk", in: 100, len: 75, rec: 50, link: "c2" },
    ];
    tracks.A1.items = [
      { src: "spk", in: 0, len: 50, rec: 0, link: "c1" },
      { src: "spk", in: 100, len: 75, rec: 50, link: "c2" },
    ];
    // Two still-image cutaways with a 0.4s (10-frame) speaker sliver between them on V2
    tracks.V2.items = [
      { src: "still_1", in: 0, len: 30, rec: 10 },
      { src: "still_2", in: 0, len: 40, rec: 50 },
    ];
    tracks.V3 = { name: "Video 3", items: [{ src: "still_2", in: 0, len: 25, rec: 85 }] };
    tracks.A4 = { name: "Audio 4", items: [{ src: "sfx1", in: 0, len: 10, rec: 90 }] };

    const tl: Timeline = {
      name: "Multi-track v1",
      fps: 25,
      width: 1080,
      height: 1920,
      sources: {
        spk: src("spk", "Speaker", 1080, 1920, 500, 25),
        still_1: { versionId: "still_1", name: "Slide A", fps: 30, tc: 0, dur: 0, w: 1080, h: 1920, sound: false, mediaKind: "image" },
        still_2: { versionId: "still_2", name: "Slide B", fps: 30, tc: 0, dur: 0, w: 1080, h: 1920, sound: false, mediaKind: "image" },
        sfx1: src("sfx1", "Whoosh", 0, 0, 25, 25),
      },
      tracks,
      markers: [],
    };
    const words = {
      spk: [
        { w: "Buy", s: 0.1, e: 0.5 },
        { w: "now", s: 1.2, e: 1.7 },
        { w: "now", s: 4.05, e: 4.45 },
        { w: "today", s: 4.6, e: 5.0 },
      ],
    };
    const verdict: Critique = {
      ok: false,
      round: 1,
      fails: [
        { n: 3, why: "brief 0.4s speaker flash sliver between slides", at: 1.6, dur: 0.4 },
        { n: 4, why: "said twice across a cut: “now | now”", at: 2.0, dur: 3.0 },
      ],
    };
    const fixed = await fixTalkingCut(edit, "fix_u13", { timeline: tl, notes: [] }, verdict, words);
    expect(fixed).not.toBeNull();
    const outTl = fixed!.timeline;
    const trimF = 75 - outTl.tracks.V1.items[1]!.len;
    expect(trimF).toBeGreaterThan(0);
    // Still image slide A extended across the 10-frame sliver cleanly (even though dur === 0)
    expect(outTl.tracks.V2.items[0]!.len).toBe(40);
    // V3 and A4 shifted left by trimF
    expect(outTl.tracks.V3!.items[0]!.rec).toBe(85 - trimF);
    expect(outTl.tracks.A4!.items[0]!.rec).toBe(90 - trimF);
  });
});
