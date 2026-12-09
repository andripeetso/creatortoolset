import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthVars } from "../auth";
import type { SfxSound } from "./sfx";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-sfx-make-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-sfx-make-test-secret";
process.env.ELEVENLABS_API_KEY = "";

// the library's sounds as the test sets them: the reuse path reads these, so the generate path never probes fake bytes
let library: SfxSound[] = [];
let libraryById: Record<string, SfxSound[]> | null = null;
const librarySoundsMock = vi.fn((libraryId: string) => (libraryById ? (libraryById[libraryId] ?? []) : library));
vi.mock("./sfx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sfx")>()),
  librarySounds: (libraryId: string) => librarySoundsMock(libraryId),
}));

const { createUser, setOff, setRead } = await import("../users");
const { ffmpegCommand } = await import("../ffmpeg-runtime");
const { libraryDb } = await import("../library/db");
const { ensureLibrary } = await import("../library/access");
const { setCurrentProjectId } = await import("../lib/workshop/workspace");
const { saveMyKey } = await import("../my-keys");
const { makeSfx, findSfx, findSfxSemantic, sfxSimilarity, SFX_REUSE_THRESHOLD, SfxError } = await import("./sfx-make");
const { voiceApp } = await import("./voice");

/** ElevenLabs as the docs describe it: sound generation answers audio bytes. Every call is kept. */
const calls: { url: string; key: string; body?: Record<string, unknown> }[] = [];
let answer: () => Response = () => new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { headers: { "content-type": "audio/mpeg" } });
const elevenLabs = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (!url.startsWith("https://api.elevenlabs.io/")) throw new Error(`unexpected fetch ${url}`);
  calls.push({ url, key: new Headers(init?.headers).get("xi-api-key") ?? "", ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
  return answer();
});

const user = createUser("tiny", "password1", { role: "user" });
setOff(user, []);
const nokey = createUser("nokey", "password1", { role: "user" });
setOff(nokey, []);
const multi = createUser("multi", "password1", { role: "user" });
setOff(multi, []);
const reader = createUser("reader", "password1", { role: "user" });
setOff(reader, []);
setRead(reader, ["media"]);

beforeAll(async () => {
  saveMyKey("tiny", "ELEVENLABS_API_KEY", "tinys-own");
  saveMyKey("multi", "ELEVENLABS_API_KEY", "multis-own");
  saveMyKey("reader", "ELEVENLABS_API_KEY", "readers-own");
  // the library the server keeps here (Upload all), as voice.test.ts sets it up
  libraryDb().prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all') WHERE id = ?").run(await ensureLibrary("tiny"));
  await ensureLibrary("nokey");
  vi.stubGlobal("fetch", elevenLabs);
});
afterEach(() => {
  calls.length = 0;
  library = [];
  libraryById = null;
  librarySoundsMock.mockClear();
  answer = () => new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { headers: { "content-type": "audio/mpeg" } });
});
afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const sound = (name: string, type: SfxSound["type"] = null): SfxSound => ({
  type,
  src: { versionId: `v_${name.replace(/\W+/g, "_")}`, name, fps: 30, tc: 0, dur: 60, w: 0, h: 0 },
});

describe("a sound effect made from a prompt", () => {
  it("without an ElevenLabs key of their own, the answer says where to add one and nothing is asked of ElevenLabs", async () => {
    await expect(makeSfx(nokey, { prompt: "Tiny Acrobatics door creak" })).rejects.toThrow(SfxError);
    expect(calls).toHaveLength(0);
  });

  it("generates with the person's key, saves the sound in their library as a sound effect, and returns its version", async () => {
    const made = await makeSfx(user, { prompt: "Tiny Acrobatics door creak", seconds: 2 });
    expect("versionId" in made && made.title).toBe("Tiny Acrobatics door creak");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.elevenlabs.io/v1/sound-generation");
    expect(calls[0]!.key).toBe("tinys-own");
    expect(calls[0]!.body).toEqual({ text: "Tiny Acrobatics door creak", duration_seconds: 2 });
    if (!("versionId" in made)) throw new Error("expected a saved sound");
    const tags = libraryDb().prepare("SELECT t.tag FROM asset_versions v JOIN asset_tags t ON t.asset_id = v.asset_id WHERE v.id = ?").all(made.versionId) as { tag: string }[];
    expect(tags.map((t) => t.tag)).toContain("sound effect");
  });

  it("clamps the length to what ElevenLabs takes, and leaves it out when none is asked", async () => {
    await makeSfx(user, { prompt: "Tiny Acrobatics long hum", seconds: 90 });
    await makeSfx(user, { prompt: "Tiny Acrobatics short tick", seconds: 0.1 });
    await makeSfx(user, { prompt: "Tiny Acrobatics open hum" });
    expect(calls.map((c) => c.body)).toEqual([
      { text: "Tiny Acrobatics long hum", duration_seconds: 30 },
      { text: "Tiny Acrobatics short tick", duration_seconds: 0.5 },
      { text: "Tiny Acrobatics open hum" },
    ]);
  });

  it("ends the call when its signal is aborted, and says it ran out of time", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    elevenLabs.mockImplementationOnce(async (_input, init) => {
      init?.signal?.throwIfAborted();
      return answer();
    });
    await expect(makeSfx(user, { prompt: "Tiny Acrobatics zxqwhistle", signal: ctrl.signal })).rejects.toThrow(/ran out of time/);
  });

  it("refuses a refused key with the sentence that says where to check it", async () => {
    answer = () => Response.json({ detail: { status: "invalid_api_key", message: "bad key" } }, { status: 401 });
    await expect(makeSfx(user, { prompt: "Tiny Acrobatics bell" })).rejects.toThrow(/refused the key \(bad key\)/);
  });

  it("reuses a library sound that closely matches the prompt, and asks ElevenLabs for nothing", async () => {
    library = [sound("Tiny Acrobatics Door Creak")];
    const made = await makeSfx(user, { prompt: "an old door creaking" });
    expect(made).toEqual({ versionId: "v_Tiny_Acrobatics_Door_Creak", title: "Tiny Acrobatics Door Creak", seconds: 2 });
    expect(calls).toHaveLength(0);
  });

  it("takes a free sound the app ships for a plain name, with its source, and asks ElevenLabs for nothing", async () => {
    const made = await makeSfx(user, { prompt: "whoosh" });
    if (!("versionId" in made)) throw new Error("expected a saved sound");
    expect(calls).toHaveLength(0);
    const db = libraryDb();
    const asset = db.prepare("SELECT asset_id AS id FROM asset_versions WHERE id = ?").get(made.versionId) as { id: string };
    const tags = (db.prepare("SELECT tag FROM asset_tags WHERE asset_id = ?").all(asset.id) as { tag: string }[]).map((t) => t.tag);
    expect(tags).toEqual(expect.arrayContaining(["sound effect", "whoosh"]));
    expect(db.prepare("SELECT license FROM asset_sources WHERE asset_id = ?").get(asset.id)).toEqual({ license: "CC0" });
    // binned, it is not put back: the next free whoosh is taken, another sound
    db.prepare("UPDATE assets SET trashed_at = 1 WHERE id = ?").run(asset.id);
    const next = await makeSfx(user, { prompt: "whoosh" });
    if (!("versionId" in next)) throw new Error("expected a saved sound");
    expect(next.title).not.toBe(made.title);
    expect(db.prepare("SELECT COUNT(*) AS n FROM assets WHERE title = ? AND trashed_at IS NULL").get(made.title)).toEqual({ n: 0 });
    expect(calls).toHaveLength(0);
  });

  it("makes a new one when the free ones are under half the length asked", async () => {
    // the free risers run under a second
    await makeSfx(user, { prompt: "riser", seconds: 10 });
    expect(calls.map((c) => c.body)).toEqual([{ text: "riser", duration_seconds: 10 }]);
    calls.length = 0;
    const short = await makeSfx(user, { prompt: "riser", seconds: 1.5 });
    expect("versionId" in short && short.title).toMatch(/^Force field/);
    expect(calls).toHaveLength(0);
  });

  it("never reuses 'door whoosh' for 'heavy wooden door slam' and instead generates a fresh sound", async () => {
    library = [sound("door whoosh", "whoosh")];
    const made = await makeSfx(user, { prompt: "heavy wooden door slam", seconds: 1.5 });
    expect("versionId" in made && made.title).toBe("heavy wooden door slam");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ text: "heavy wooden door slam", duration_seconds: 1.5 });
  });
});

describe("finding a sound already in the library", () => {
  it("matches high-similarity names or types (>= 0.78), ignores words shorter than three letters, and rejects brittle 1-word overlap", () => {
    library = [sound("bell ring"), sound("pop 02", "pop"), sound("door whoosh", "whoosh")];
    expect(findSfx("lib", ["pop"])?.src.name).toBe("pop 02");
    expect(findSfx("lib", ["bell", "ring"])?.src.name).toBe("bell ring");
    expect(findSfx("lib", ["an", "of"])).toBeNull();
    expect(findSfx("lib", ["thunder"])).toBeNull();

    // Brittle 1-word noun overlap with conflicting acoustic action must NEVER reuse
    expect(sfxSimilarity(["heavy", "wooden", "door", "slam"], "door whoosh", "whoosh")).toBeLessThan(0.2);
    expect(findSfx("lib", ["heavy", "wooden", "door", "slam"])).toBeNull();
    expect(sfxSimilarity(["heavy", "wooden", "door", "slam"], "wooden door slam", "hit")).toBeGreaterThanOrEqual(SFX_REUSE_THRESHOLD);
  });

  it("prefers the sound with the highest similarity", () => {
    library = [sound("door bell"), sound("door creak")];
    expect(findSfx("lib", ["door", "creak"])?.src.name).toBe("door creak");
  });

  it("uses semantic embedding cosine similarity (>= 0.78) when an embedder is configured", async () => {
    library = [sound("door whoosh", "whoosh"), sound("heavy oak slam", "hit")];
    const embed = vi.fn(async (texts: string[]) =>
      texts.map((t) => {
        if (t.includes("heavy wooden door slam")) return new Float32Array([1, 0]);
        if (t.includes("door whoosh")) return new Float32Array([0.3, Math.sqrt(1 - 0.09)]); // cosine = 0.30 < 0.78
        if (t.includes("heavy oak slam")) return new Float32Array([0.92, Math.sqrt(1 - 0.92 * 0.92)]); // cosine = 0.92 >= 0.78
        return new Float32Array([0, 1]);
      }),
    );
    const hit = await findSfxSemantic("lib", "heavy wooden door slam", { embed });
    expect(hit?.src.name).toBe("heavy oak slam");

    // When best embedding cosine is below 0.78, returns null instead of false reuse
    library = [sound("door whoosh", "whoosh")];
    const miss = await findSfxSemantic("lib", "heavy wooden door slam", { embed });
    expect(miss).toBeNull();

    // makeSfx forwards custom embedder and reuses on >= 0.78 without calling ElevenLabs
    library = [sound("heavy oak slam", "hit")];
    const reused = await makeSfx(user, { prompt: "heavy wooden door slam", embed });
    expect(reused).toEqual({ versionId: "v_heavy_oak_slam", title: "heavy oak slam", seconds: 2 });
    expect(calls).toHaveLength(0);
  });
});

describe("probe seeding, workspace isolation, and read-only media checks", () => {
  it("populates probe and state='ready' in SQLite immediately when generating a valid MP3 sound effect", async () => {
    const mp3 = execFileSync(ffmpegCommand(), [
      "-v", "error",
      "-f", "lavfi",
      "-i", "sine=frequency=440:duration=1",
      "-c:a", "libmp3lame",
      "-f", "mp3",
      "-",
    ]);
    answer = () => new Response(new Uint8Array(mp3), { headers: { "content-type": "audio/mpeg" } });

    const made = await makeSfx(user, { prompt: "Tiny Acrobatics sine chime", seconds: 1 });
    if (!("versionId" in made)) throw new Error("expected a saved sound");
    expect(made.seconds).not.toBeNull();
    expect(made.seconds!).toBeGreaterThan(0.5);

    const row = libraryDb()
      .prepare("SELECT state, probe FROM asset_versions WHERE id = ?")
      .get(made.versionId) as { state: string; probe: string | null } | undefined;
    expect(row?.state).toBe("ready");
    expect(row?.probe).not.toBeNull();
    const parsed = JSON.parse(row!.probe!) as { duration: number; acodec: string };
    expect(parsed.duration).toBeGreaterThan(0.5);
    expect(parsed.acodec).toBe("mp3");
  });

  it("searches and saves in the projectId workspace's library even when another workspace is active", async () => {
    const projDir = path.join(dir, "workshop", "projects");
    mkdirSync(projDir, { recursive: true });
    const projA = randomUUID();
    const projB = randomUUID();
    const now = Date.now();
    for (const [id, name, t] of [
      [projA, "Brand Alpha", now - 2000],
      [projB, "Brand Beta", now - 1000],
    ] as const) {
      writeFileSync(
        path.join(projDir, `${id}.json`),
        JSON.stringify({ id, owner: "multi", name, audience: "", voice: "", cta: "", notes: "", createdAt: t, updatedAt: t }),
      );
    }

    const libA = await ensureLibrary("multi", projA);
    const libB = await ensureLibrary("multi", projB);
    expect(libA).toBeTruthy();
    expect(libB).toBeTruthy();
    expect(libA).not.toBe(libB);
    for (const libId of [libA!, libB!]) {
      libraryDb().prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all') WHERE id = ?").run(libId);
    }

    // Active UI workspace is Brand Beta, while the edit belongs to Brand Alpha
    await setCurrentProjectId(multi, projB);

    // 1. Reuse path: searches Brand Alpha's library (libA), NOT active Brand Beta's (libB)
    libraryById = {
      [libA!]: [sound("Alpha whoosh")],
      [libB!]: [sound("Beta whoosh")],
    };
    const reused = await makeSfx(multi, { prompt: "fast whoosh", projectId: projA });
    expect(librarySoundsMock).toHaveBeenCalledWith(libA);
    expect(reused).toEqual({ versionId: "v_Alpha_whoosh", title: "Alpha whoosh", seconds: 2 });
    expect(calls).toHaveLength(0);

    // 2. Generate path: saves into Brand Alpha's library (libA), NOT active Brand Beta's (libB)
    libraryById = { [libA!]: [], [libB!]: [sound("Beta thunder")] };
    answer = () => new Response(new Uint8Array([0x49, 0x44, 0x33, 0x09, 0x01]), { headers: { "content-type": "audio/mpeg" } });
    const created = await makeSfx(multi, { prompt: "distant thunder", projectId: projA });
    if (!("versionId" in created)) throw new Error("expected a saved sound");
    expect(calls).toHaveLength(1);
    const savedRow = libraryDb()
      .prepare("SELECT a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?")
      .get(created.versionId) as { library_id: string } | undefined;
    expect(savedRow?.library_id).toBe(libA);
  });

  it("rejects a media-read-only user on POST /api/editor/voice with 403 READ_ONLY without calling ElevenLabs", async () => {
    const testApp = new Hono<{ Variables: AuthVars }>();
    testApp.use("*", (c, next) => {
      c.set("user", reader);
      return next();
    });
    testApp.route("/api/editor/voice", voiceApp);

    const res = await testApp.request("/api/editor/voice", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello world", voice: "Sam" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Media Library is read-only for your account", code: "READ_ONLY" });
    expect(calls).toHaveLength(0);
  });
});
