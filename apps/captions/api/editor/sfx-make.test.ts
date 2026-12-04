import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { SfxSound } from "./sfx";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-sfx-make-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-sfx-make-test-secret";
process.env.ELEVENLABS_API_KEY = "";

// the library's sounds as the test sets them: the reuse path reads these, so the generate path never probes fake bytes
let library: SfxSound[] = [];
vi.mock("./sfx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sfx")>()),
  librarySounds: () => library,
}));

const { createUser, setOff } = await import("../users");
const { libraryDb } = await import("../library/db");
const { ensureLibrary } = await import("../library/access");
const { saveMyKey } = await import("../my-keys");
const { makeSfx, findSfx, SfxError } = await import("./sfx-make");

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

beforeAll(async () => {
  saveMyKey("tiny", "ELEVENLABS_API_KEY", "tinys-own");
  // the library the server keeps here (Upload all), as voice.test.ts sets it up
  libraryDb().prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all') WHERE id = ?").run(await ensureLibrary("tiny"));
  await ensureLibrary("nokey");
  vi.stubGlobal("fetch", elevenLabs);
});
afterEach(() => {
  calls.length = 0;
  library = [];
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

  it("reuses a library sound that matches the prompt's words, and asks ElevenLabs for nothing", async () => {
    library = [sound("Tiny Acrobatics Door Creak")];
    const made = await makeSfx(user, { prompt: "an old door creaking" });
    expect(made).toEqual({ versionId: "v_Tiny_Acrobatics_Door_Creak", title: "Tiny Acrobatics Door Creak", seconds: 2 });
    expect(calls).toHaveLength(0);
  });
});

describe("finding a sound already in the library", () => {
  it("matches the words of the name or the type, and ignores words shorter than three letters", () => {
    library = [sound("Tiny Acrobatics bell"), sound("pop 02", "pop")];
    expect(findSfx("lib", ["pop"])?.src.name).toBe("pop 02");
    expect(findSfx("lib", ["bell", "ring"])?.src.name).toBe("Tiny Acrobatics bell");
    expect(findSfx("lib", ["an", "of"])).toBeNull();
    expect(findSfx("lib", ["thunder"])).toBeNull();
  });

  it("prefers the sound with the most matching words", () => {
    library = [sound("door bell"), sound("door creak")];
    expect(findSfx("lib", ["door", "creak"])?.src.name).toBe("door creak");
  });
});
