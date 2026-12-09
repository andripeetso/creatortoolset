import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthVars } from "../auth";

vi.mock("../ai-complete", async (real) => {
  const m = await real<typeof import("../ai-complete")>();
  return {
    ...m,
    aiFor: vi.fn(m.aiFor),
    chosenKey: vi.fn(m.chosenKey),
    completeWithFallback: vi.fn(m.completeWithFallback),
  };
});

vi.mock("./learn", async (real) => {
  const m = await real<typeof import("./learn")>();
  return { ...m, learnSoon: vi.fn() };
});

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-learn-"));
process.env.DATA_DIR = dir;
delete process.env.APP_SECRET; // solo install: "local" is the admin
delete process.env.ANTHROPIC_API_KEY;

const { libraryDb } = await import("./db");
const { saveDescribed } = await import("./describe");
const { LEARN_LABEL, learnAll, learnSoon, learnTag } = await import("./learn");
const { fileSaved } = await import("./routes");
const { searchApp } = await import("./search");
const { aiFor, completeWithFallback, chosenKey } = await import("../ai-complete");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: c.req.header("x-user") ?? "", role: "admin" } as never);
  return next();
});
app.route("/api/library", searchApp);

const patchAsset = (libraryId: string, assetId: string, body: unknown) =>
  app.request(`/api/library/${libraryId}/assets/${assetId}`, {
    method: "PATCH",
    headers: { "x-user": "local", "content-type": "application/json" },
    body: JSON.stringify(body),
  });

function seedAsset(libId: string, id: string, kind: "video" | "image" | "audio", title: string, description?: string) {
  const d = libraryDb();
  const verId = `ver-${id}`;
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'local', 1)").run(
    id,
    libId,
    kind,
    title,
    verId,
  );
  d.prepare(
    "INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, ?, '{}', 'ready', 'local', 1)",
  ).run(verId, id, `sha-${id}`);
  if (description) saveDescribed(d, verId, { description, tags: [] }, "test");
  return verId;
}

beforeAll(() => {
  libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_vis', 'local', 'Visual', 'local', 0)").run();
});

beforeEach(() => {
  const d = libraryDb();
  d.prepare("DELETE FROM tag_notes").run();
  d.prepare("DELETE FROM tag_rejections").run();
  d.prepare("DELETE FROM asset_tags").run();
  d.prepare("DELETE FROM descriptions").run();
  d.prepare("DELETE FROM asset_versions").run();
  d.prepare("DELETE FROM assets").run();
  vi.clearAllMocks();
  vi.mocked(chosenKey).mockReturnValue(null);
});

describe("visual-only library tag learning", () => {
  it("audio assets tagged 'music' or 'sound effect' do not trigger learnTag or learnAll and delete stale audio-only tag_notes", async () => {
    const d = libraryDb();
    seedAsset("lib_vis", "aud-1", "audio", "Lo-fi beat.mp3");
    seedAsset("lib_vis", "aud-2", "audio", "Whoosh.wav");
    d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('aud-1', 'music', 'user')").run();
    d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('aud-2', 'sound effect', 'user')").run();
    // Pre-existing stale audio-only tag_notes rows
    d.prepare("INSERT INTO tag_notes (library_id, tag, note, seen, clips, made_at) VALUES ('lib_vis', 'music', 'stale music note', 1, 'aud-1', 1)").run();
    d.prepare("INSERT INTO tag_notes (library_id, tag, note, seen, clips, made_at) VALUES ('lib_vis', 'sound effect', 'stale sfx note', 1, 'aud-2', 1)").run();

    expect(await learnTag(d, "lib_vis", "music", "local")).toBe(false);
    expect(vi.mocked(completeWithFallback)).not.toHaveBeenCalled();
    expect(d.prepare("SELECT tag FROM tag_notes WHERE library_id = 'lib_vis' AND tag = 'music'").get()).toBeUndefined();

    // learnAll cleans up remaining stale audio-only tag_notes without calling AI
    expect(await learnAll(d, "lib_vis", "local")).toBe(0);
    expect(vi.mocked(completeWithFallback)).not.toHaveBeenCalled();
    expect(d.prepare("SELECT tag FROM tag_notes WHERE library_id = 'lib_vis'").all()).toEqual([]);
  });

  it("visual video and image assets tagged 'camera', 'paper', and 'music' still learn normally and ignore co-tagged audio assets", async () => {
    const d = libraryDb();
    seedAsset("lib_vis", "vid-cam", "video", "Camera rig", "Close-up of a cinema camera on a tripod.");
    seedAsset("lib_vis", "img-pap", "image", "Paper sketch", "Top-down shot of hand-drawn storyboard notes on paper.");
    seedAsset("lib_vis", "vid-mus", "video", "Studio jam", "Musician playing an acoustic guitar in a studio.");
    seedAsset("lib_vis", "aud-mus", "audio", "Background track.mp3");

    d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('vid-cam', 'camera', 'user')").run();
    d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('img-pap', 'paper', 'user')").run();
    d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('vid-mus', 'music', 'user')").run();
    d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('aud-mus', 'music', 'user')").run();

    vi.mocked(aiFor).mockReturnValue({ only: ["mac"] });
    vi.mocked(completeWithFallback).mockImplementation(async (_s, user, _c, parse) => {
      if (user.includes('tagged this clip "camera"')) return parse('{"note": "a physical camera in frame", "seen": false}') as never;
      if (user.includes('tagged this clip "paper"')) return parse('{"note": "paper sheets or sketches", "seen": false}') as never;
      if (user.includes('tagged this clip "music"')) {
        expect(user).toContain("Studio jam");
        expect(user).not.toContain("Background track.mp3");
        return parse('{"note": "a person playing a musical instrument", "seen": false}') as never;
      }
      throw new Error(`unexpected prompt: ${user}`);
    });

    expect(await learnAll(d, "lib_vis", "local")).toBe(3);

    const notes = d
      .prepare("SELECT tag, note, clips FROM tag_notes WHERE library_id = 'lib_vis' ORDER BY tag")
      .all() as { tag: string; note: string; clips: string }[];
    expect(notes).toEqual([
      { tag: "camera", note: "a physical camera in frame", clips: "vid-cam" },
      { tag: "music", note: "a person playing a musical instrument", clips: "vid-mus" },
      { tag: "paper", note: "paper sheets or sketches", clips: "img-pap" },
    ]);
  });

  it("passes { maxEffort: 'low' } to aiFor and 'low' to chosenKey", async () => {
    const d = libraryDb();
    seedAsset("lib_vis", "vid-1", "video", "Gym clip", "A gymnast landing on a mat.");
    d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('vid-1', 'landing', 'user')").run();

    vi.mocked(aiFor).mockReturnValue({ only: ["mac"] });
    vi.mocked(completeWithFallback).mockImplementationOnce(async (_s, _u, _c, parse) =>
      parse('{"note": "a gymnast landing on a mat", "seen": false}') as never,
    );

    expect(await learnTag(d, "lib_vis", "landing", "local")).toBe(true);
    expect(vi.mocked(chosenKey)).toHaveBeenCalledWith("local", "library", LEARN_LABEL, "low");
    expect(vi.mocked(aiFor)).toHaveBeenCalledWith(expect.anything(), "library", LEARN_LABEL, undefined, { maxEffort: "low" });
  });

  it("PATCH /assets/:assetId skips learnSoon for audio assets but triggers it for video and image assets", async () => {
    seedAsset("lib_vis", "aud-patch", "audio", "Click.wav");
    seedAsset("lib_vis", "vid-patch", "video", "Vlog.mp4");
    seedAsset("lib_vis", "img-patch", "image", "Still.jpg");

    const rAudio = await patchAsset("lib_vis", "aud-patch", { tags: ["sound effect", "whoosh"] });
    expect(rAudio.status).toBe(200);
    expect(vi.mocked(learnSoon)).not.toHaveBeenCalled();

    const rVideo = await patchAsset("lib_vis", "vid-patch", { tags: ["camera"] });
    expect(rVideo.status).toBe(200);
    expect(vi.mocked(learnSoon)).toHaveBeenCalledWith("lib_vis", ["camera"], "local");

    vi.mocked(learnSoon).mockClear();
    const rImage = await patchAsset("lib_vis", "img-patch", { tags: ["paper"] });
    expect(rImage.status).toBe(200);
    expect(vi.mocked(learnSoon)).toHaveBeenCalledWith("lib_vis", ["paper"], "local");
  });

  it("fileSaved writes sound classification tags with source = 'ai'", () => {
    const d = libraryDb();
    const vMusic = seedAsset("lib_vis", "aud-song", "audio", "Song.mp3");
    const vSfx = seedAsset("lib_vis", "aud-sfx", "audio", "Boom.wav");

    fileSaved(d, "aud-song", vMusic, "local", { footage: false, sound: "music", sources: [] });
    fileSaved(d, "aud-sfx", vSfx, "local", { footage: false, sound: "effect", sources: [] });

    const tags = d
      .prepare("SELECT asset_id, tag, source FROM asset_tags ORDER BY asset_id")
      .all() as { asset_id: string; tag: string; source: string }[];
    expect(tags).toEqual([
      { asset_id: "aud-sfx", tag: "sound effect", source: "ai" },
      { asset_id: "aud-song", tag: "music", source: "ai" },
    ]);
  });
});
