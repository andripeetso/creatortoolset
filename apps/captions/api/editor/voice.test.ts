import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { MadeVoice, VoicesView } from "../../contracts/editor";
import { VOICE_LIMITS } from "../../contracts/voice-direction";
import { ACTION_NEEDED } from "../../contracts/library";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-voice-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-voice-test-secret";
process.env.ELEVENLABS_API_KEY = "";

const { createUser, newApiKey, setOff } = await import("../users");
const app = (await import("../boot")).default;
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { libraryDb } = await import("../library/db");
const { ensureLibrary } = await import("../library/access");
const { registerLibrarySlot, resetLibrarySlots } = await import("../library/sources");
const { saveMyKey } = await import("../my-keys");
const { MAX_VOICE_CHARS } = await import("./voice");
const { addMember, createWorkspace, pendingWorkspaceWrites, setMemberWorkspaceRole, workspaceOf } = await import("../lib/workspaces");
const { findUser } = await import("../users");

const cookies: Record<string, string> = {};
const keys: Record<string, string> = {};
async function login(username: string) {
  const user = createUser(username, "password1", { role: "user" });
  setOff(user, []);
  keys[username] = `Bearer ${newApiKey(user, "full")}`;
  const res = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}
const call = (user: string, method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { cookie: cookies[user]!, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const read = async <T = { error: string }>(r: Response | Promise<Response>): Promise<{ status: number; body: T }> => {
  const res = await r;
  return { status: res.status, body: (await res.json()) as T };
};

/** ElevenLabs as the docs describe it: the voice list (v2) and text to speech (v1, audio bytes back). Every call is kept. */
const calls: { url: string; key: string; body?: unknown }[] = [];
let speech: () => Response = () => new Response(new Uint8Array([0x49, 0x44, 0x33, calls.length]), { headers: { "content-type": "audio/mpeg" } });
const professionalVoice = "vTXE4HycltDRUu5VX8bb";
let lookupStatus = 200;
const elevenLabs = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (!url.startsWith("https://api.elevenlabs.io/")) throw new Error(`unexpected fetch ${url}`);
  calls.push({ url, key: new Headers(init?.headers).get("xi-api-key") ?? "", ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
  if (url.includes("/v2/voices")) {
    return Response.json({
      voices: [
        { voice_id: "v_stock", name: "Sam", category: "premade", preview_url: "https://example.com/sam.mp3", labels: { accent: "british" } },
        { voice_id: "v_mine", name: "Jordan", category: "cloned", preview_url: null },
      ],
      has_more: false,
    });
  }
  if (url.includes("/v1/shared-voices")) {
    return Response.json({
      has_more: new URL(url).searchParams.get("page") === "0",
      voices: [
        { voice_id: "vTXE4HycltDRUu5VX8bb", public_owner_id: "owner_mateo", name: "Mateo", category: "professional", fine_tuning: { state: { eleven_v4: "queued", eleven_multilingual_v2: "fine_tuned" } }, preview_url: "https://example.com/mateo.mp3", accent: "polish" },
      ],
    });
  }
  if (url.includes("/v1/voices/vTXE4HycltDRUu5VX8bb")) {
    if (lookupStatus !== 200) return Response.json({ detail: { message: "refused" } }, { status: lookupStatus });
    return Response.json({ voice_id: professionalVoice, name: "Mateo", category: "professional", fine_tuning: { state: { eleven_v4: "fine_tuned" } }, labels: { accent: "polish" } });
  }
  if (url.includes("/v1/voices/")) {
    return Response.json({ detail: { status: "voice_not_found", message: "Voice not found" } }, { status: 404 });
  }
  return speech();
});

beforeAll(async () => {
  for (const u of ["jordan", "nokey", "robin", "wren"]) await login(u);
  saveMyKey("jordan", "ELEVENLABS_API_KEY", "jordans-own");
  saveMyKey("robin", "ELEVENLABS_API_KEY", "robins-own");
  saveMyKey("wren", "ELEVENLABS_API_KEY", "wrens-own");
  // robin's Media Library is set up (setupAt): voice_make answers the setup card until it is (UNIFIED-PRD 4.8)
  libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_robin', 'robin', 'Library', 'local', ?, 0)").run(JSON.stringify({ setupAt: "2026-11-01T00:00:00.000Z", upload: "all" }));
  // the server keeps the voices here (Upload all); under none they go to a computer (library/save-on-computer.test.ts)
  for (const u of ["jordan", "wren"]) libraryDb().prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all') WHERE id = ?").run(await ensureLibrary(u));
  vi.stubGlobal("fetch", elevenLabs);
});
afterEach(() => {
  lookupStatus = 200;
  calls.length = 0;
  speech = () => new Response(new Uint8Array([0x49, 0x44, 0x33, Math.floor(Math.random() * 255), Math.floor(Math.random() * 255)]), { headers: { "content-type": "audio/mpeg" } });
});
afterAll(async () => {
  await pendingWorkspaceWrites();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(rootReplaced)("AI Editor: a voice made from text", () => {
  it("without an ElevenLabs key of their own, the answer says where to add one and nothing is asked of ElevenLabs", async () => {
    for (const r of [call("nokey", "GET", "/api/editor/voice"), call("nokey", "POST", "/api/editor/voice", { text: "Hello", voice: "Sam" })]) {
      const { status, body } = await read(r);
      expect(status).toBe(400);
      expect(body.error).toMatch(/Settings → API keys/);
    }
    expect(calls).toEqual([]);
  });

  it("lists the account's voices on its own key, its own voices first, and none used last yet", async () => {
    const { status, body } = await read<VoicesView>(call("jordan", "GET", "/api/editor/voice"));
    expect(status).toBe(200);
    expect(body).toEqual({
      voices: [
        { id: "v_mine", name: "Jordan", own: true, category: "cloned", link: "https://elevenlabs.io/app/voice-library?voiceId=v_mine" },
        { id: "v_stock", name: "Sam", own: false, category: "premade", preview: "https://example.com/sam.mp3", accent: "british", link: "https://elevenlabs.io/app/voice-library?voiceId=v_stock" },
      ],
      last: null,
      libraryUrl: "https://elevenlabs.io/app/voice-library",
    });
    expect(calls).toEqual([{ url: "https://api.elevenlabs.io/v2/voices?page_size=100&include_total_count=false", key: "jordans-own" }]);
  });

  it("with no voice named and none used before, asks which, naming them; a name nobody has is answered the same way", async () => {
    const none = await read(call("jordan", "POST", "/api/editor/voice", { text: "Roll the mat out." }));
    expect(none).toEqual({ status: 400, body: { error: "Which voice? Give voice: Jordan (your own), Sam." } });
    const wrong = await read(call("jordan", "POST", "/api/editor/voice", { text: "Roll the mat out.", voice: "Robin" }));
    expect(wrong.body.error).toBe("No voice called “Robin”. Give voice: Jordan (your own), Sam.");
    expect(calls.some((c) => c.url.includes("text-to-speech"))).toBe(false);
  });

  it("speaks the text in the voice named, saves the recording in the library as a take, and remembers the voice", async () => {
    const { status, body } = await read<MadeVoice>(call("jordan", "POST", "/api/editor/voice", { text: "  Roll the mat out. Then the ramp goes down, slowly, onto the floor.  ", voice: "jordan" }));
    expect(status).toBe(200);
    expect(body).toMatchObject({ name: "Voice: Roll the mat out. Then the ramp", voice: { id: "v_mine", name: "Jordan" } });
    const said = calls.find((c) => c.url.includes("text-to-speech"))!;
    expect(said).toEqual({ url: "https://api.elevenlabs.io/v1/text-to-speech/v_mine", key: "jordans-own", body: { model_id: "eleven_v4", text: "Roll the mat out. Then the ramp goes down, slowly, onto the floor." } });
    const row = libraryDb().prepare("SELECT a.kind, a.title, a.filed_roll, a.created_by, v.id FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.id = ?").get(body.assetId);
    expect(row).toMatchObject({ kind: "audio", title: "Voice: Roll the mat out. Then the ramp", filed_roll: null, created_by: "jordan", id: body.versionId });
    // the recording is a source an edit takes
    const edit = await read(call("jordan", "POST", "/api/editor", { sources: [body.versionId], script: "Roll the mat out." }));
    expect(edit.status).toBe(200);
    // the voice used last: listed as such, and used when none is named
    expect((await read<VoicesView>(call("jordan", "GET", "/api/editor/voice"))).body.last).toBe("v_mine");
    calls.length = 0;
    const again = await read<MadeVoice>(call("jordan", "POST", "/api/editor/voice", { text: "Try it today.", name: "Outro", model_id: "eleven_multilingual_v2", speed: 1.1 }));
    expect(again.body).toMatchObject({ name: "Outro", voice: { id: "v_mine" } });
    expect(calls.find((c) => c.url.includes("text-to-speech"))).toEqual({
      url: "https://api.elevenlabs.io/v1/text-to-speech/v_mine",
      key: "jordans-own",
      body: { model_id: "eleven_v4", text: "Try it today." },
    });
  });

  it("refuses no text and a text over the limit before anything is spent", async () => {
    expect((await read(call("jordan", "POST", "/api/editor/voice", { text: "   ", voice: "Sam" }))).body.error).toBe("Give the text the voice says.");
    const long = await read(call("jordan", "POST", "/api/editor/voice", { text: "a".repeat(MAX_VOICE_CHARS + 1), voice: "Sam" }));
    expect(long.status).toBe(400);
    expect(long.body.error).toMatch(/^The text is 5,001 characters, and one voice recording takes up to 5,000/);
    expect(calls).toEqual([]);
  });

  it.each([
    [401, "refused the key"],
    [403, "refused the key"],
    [429, "ElevenLabs is busy"],
    [404, "No voice called"],
  ] as const)("reports a voice lookup failure (%i) before recording", async (status, message) => {
    lookupStatus = status;
    const result = await read(call("jordan", "POST", "/api/editor/voice", { text: "Try this", voice: "vTXE4HycltDRUu5VX8bb" }));
    expect(result.body.error).toContain(message);
    expect(calls.some((c) => c.url.includes("text-to-speech"))).toBe(false);
  });

  it("says in words when ElevenLabs refuses the key, is out of credits, or is busy", async () => {
    speech = () => Response.json({ detail: { status: "missing_permissions", message: "The API key you used is missing the permission text_to_speech" } }, { status: 401 });
    expect((await read(call("jordan", "POST", "/api/editor/voice", { text: "Hello", voice: "Sam" }))).body.error).toBe(
      "ElevenLabs refused the key (The API key you used is missing the permission text_to_speech): check it in Settings → API keys (a limited key needs Text to Speech and Voices)",
    );
    speech = () => Response.json({ detail: { status: "quota_exceeded", message: "This request exceeds your quota." } }, { status: 401 });
    expect(await read(call("jordan", "POST", "/api/editor/voice", { text: "Hello", voice: "Sam" }))).toEqual({ status: 402, body: { error: "The ElevenLabs account is out of credits: add credits at elevenlabs.io" } });
    speech = () => new Response("slow down", { status: 429 });
    expect(await read(call("jordan", "POST", "/api/editor/voice", { text: "Hello", voice: "Sam" }))).toEqual({ status: 500, body: { error: "ElevenLabs is busy: try again in a minute" } });
    expect(libraryDb().prepare("SELECT COUNT(*) AS n FROM assets WHERE title = 'Voice: Hello'").get()).toEqual({ n: 0 });
  });

  it("rejects invalid directions before a provider call and empty audio before import", async () => {
    for (const bad of [{ clone_strength: -0.1 }, { clone_strength: 1.3 }, { clone_strength: "1" }, { stability: 1.3 }, { stability: -0.1 }, { stability: "high" }, { next_text: 7 }, { previous_text: "a".repeat(5001) }]) {
      expect((await read(call("jordan", "POST", "/api/editor/voice", { text: "Hello", voice: professionalVoice, ...bad }))).status).toBe(400);
    }
    expect(calls).toHaveLength(0);
    speech = () => new Response(null);
    expect((await read(call("jordan", "POST", "/api/editor/voice", { text: "Hello", voice: "Sam" }))).body.error).toContain("no recording");
  });

  it("resumes a paid take with word times, separating delivery, users and intentional pickups", async () => {
    speech = () => Response.json({ audio_base64: Buffer.from([73, 68, 51, calls.length]).toString("base64"),
      alignment: { characters: ["G", "o", " ", "on"], character_start_times_seconds: [0, 0.1, 0.2, 0.6], character_end_times_seconds: [0.1, 0.2, 0.6, 0.9] } });
    const make = (options = {}, user = "jordan") => read<MadeVoice>(call(user, "POST", "/api/editor/voice", {
      text: "Go on", voice: professionalVoice, timestamps: true, reuse: true, ...options,
    }));
    const first = (await make()).body;
    expect(calls.at(-1)?.url).toMatch(/with-timestamps$/);
    const { wordsOf } = await import("../library/transcribe");
    expect(wordsOf(libraryDb(), first.versionId)).toEqual([{ w: "Go", s: 0, e: 0.2 }, { w: "on", s: 0.6, e: 0.9 }]);
    expect((await make({ name: "Another name" })).body).toMatchObject({ versionId: first.versionId, reused: true });
    expect((await make({ stability: 0.35 })).body.versionId).not.toBe(first.versionId);
    const custom = (await make({ clone_strength: 0 })).body;
    expect(custom.versionId).not.toBe(first.versionId);
    expect(calls.at(-1)?.body).toMatchObject({ voice_settings: { clone_strength: 0 } });
    expect((await make({ clone_strength: 0 })).body).toMatchObject({ versionId: custom.versionId, reused: true });
    expect((await make({ clone_strength: 0.5 })).body.versionId).not.toBe(custom.versionId);
    expect((await make({}, "wren")).body.versionId).not.toBe(first.versionId);
    const pickup = (await make({ retake: true })).body;
    expect(pickup.versionId).not.toBe(first.versionId);
    expect((await make()).body.versionId).toBe(pickup.versionId);
    expect(calls.filter(c => c.url.includes("text-to-speech"))).toHaveLength(6);
  });

  it("keeps the recording if provider timings are incomplete and retries a definite refusal", async () => {
    const make = () => read<MadeVoice>(call("jordan", "POST", "/api/editor/voice", {
      text: "Look again.", voice: "Jordan", reuse: true, timestamps: true,
    }));
    speech = () => new Response("busy", { status: 429 });
    expect((await make()).status).toBeGreaterThanOrEqual(400);
    speech = () => Response.json({ audio_base64: Buffer.from([73, 68, 51, 33, 25]).toString("base64"),
      alignment: { characters: ["Look"], character_start_times_seconds: [], character_end_times_seconds: [0.3] } });
    const { versionId } = (await make()).body;
    expect(versionId).toBeTruthy();
    expect(libraryDb().prepare("SELECT provider FROM transcripts WHERE version_id = ?").get(versionId)).toBeUndefined();
    expect((await make()).body.versionId).toBe(versionId);
    expect(calls.filter(c => c.url.includes("text-to-speech"))).toHaveLength(2);
  });

  it("recovers an exact voice ID before looking up a voice or starting a new paid read", async () => {
    const make = () => read<MadeVoice>(call("jordan", "POST", "/api/editor/voice", {
      text: "Same delivery.", voice: "v_mine", timestamps: true, reuse: true,
    }));
    const first = (await make()).body;
    calls.length = 0;
    expect((await make()).body).toMatchObject({ versionId: first.versionId, reused: true, voice: { name: "Jordan" } });
    expect(calls).toHaveLength(0);
    elevenLabs.mockRejectedValueOnce(new Error("offline"));
    const list = await read<VoicesView>(call("jordan", "GET", "/api/editor/voice"));
    expect(list.body).toMatchObject({ last: "v_mine", notice: expect.stringContaining("Could not reach") });
    expect((await make()).body.versionId).toBe(first.versionId);
    expect(calls).toHaveLength(0);
  });

  it("checks storage before paying when no computer can save the recording", async () => {
    const db = libraryDb();
    const lib = await ensureLibrary("wren");
    const upload = db.prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', ?) WHERE id = ?");
    upload.run("none", lib);
    try {
      const result = await read(call("wren", "POST", "/api/editor/voice", { text: "Check storage.", voice: "Jordan", reuse: true }));
      expect(result.body.error).toContain("Add a computer");
      expect(calls.filter(c => c.url.includes("text-to-speech"))).toHaveLength(0);
    } finally {
      upload.run("all", lib);
    }
  });

  it.each([true, false])("keeps the entire documentary read through the first draft (reused recording: %s)", async (reuse) => {
    const { readEdit, readStep, readDraft } = await import("./store");
    const { analyzeStep, energyFile } = await import("./analyze");
    const { scriptStep } = await import("./script");
    const { draftStep } = await import("./timeline");
    const { saveAlignment } = await import("./voice-alignment");
    const sources: string[] = [];
    const lines = ["We tried again. We tried again.", "Again.", "Next.", "Again."];
    for (const [i, name] of ["Zulu", "Alpha", "Bravo", "Charlie"].entries()) {
      if (reuse && i === 3) {
        sources.push(sources[1]!);
        continue;
      }
      const text = lines[i]!;
      const { body } = await read<MadeVoice>(call("jordan", "POST", "/api/editor/voice", { text, name, voice: "Jordan" }));
      const id = body.versionId;
      sources.push(id);
      libraryDb().prepare("UPDATE asset_versions SET probe = ?, state = 'ready' WHERE id = ?")
        .run(JSON.stringify({ acodec: "mp3", duration: 3 }), id);
      saveAlignment(id, text.split(" ").map((w, j) => ({ w, s: 0.5 + j * 0.3, e: 0.7 + j * 0.3 })));
      mkdirSync(path.dirname(energyFile(id)), { recursive: true });
      writeFileSync(energyFile(id), new Float32Array(300).fill(0.2));
    }
    const result = await read<{ id: string }>(call("jordan", "POST", "/api/editor", {
      sources, script: lines.join("\n\n"), versions: 1, targetS: 0, policy: { format: "documentary" },
    }));
    const edit = readEdit(result.body.id)!;
    expect(edit.sources).toEqual(sources);
    const ctx = { edit, job: { actor: "jordan" }, variant: "v1", signal: new AbortController().signal } as Parameters<typeof analyzeStep>[0];
    await analyzeStep(ctx);
    expect(readStep(edit.id, "analysis")?.sentences.map(s => s.src)).toEqual([sources[0], ...sources]);
    await scriptStep(ctx);
    expect(readStep(edit.id, "plan")?.lines.map(l => l.text)).toEqual(lines);
    await draftStep(ctx);
    const timeline = readDraft(edit.id, "v1")!.timeline;
    expect(timeline).toMatchObject({ width: 1920, height: 1080, fps: 30 });
    const expected = sources.map((src, i) => ({ src, in: 0, rec: i * 90, len: 90 }));
    expect(timeline.tracks.V1.items).toMatchObject(expected);
    expect(timeline.tracks.A1.items).toMatchObject(expected);
    await draftStep({ ...ctx, edit: { ...edit, size: { w: 1080, h: 1080 } } });
    expect(readDraft(edit.id, "v1")?.timeline).toMatchObject({ width: 1080, height: 1080 });
  });

  it("uses supplied timings in automatic analysis even when a paid transcription key exists", async () => {
    const { createEdit } = await import("./store");
    const { analyzeGate } = await import("./analyze");
    const { saveAlignment } = await import("./voice-alignment");
    const { body } = await read<MadeVoice>(call("wren", "POST", "/api/editor/voice", { text: "Hello.", voice: "Jordan" }));
    const db = libraryDb();
    db.prepare("UPDATE asset_versions SET probe = ?, state = 'ready' WHERE id = ?")
      .run(JSON.stringify({ acodec: "mp3", duration: 1 }), body.versionId);
    saveAlignment(body.versionId, [{ w: "Hello.", s: 0.2, e: 0.9 }]);
    const edit = await createEdit("wren", { sources: [body.versionId], script: "Hello." });
    saveMyKey("wren", "DEEPGRAM_API_KEY", "stub-only");
    const gate = await analyzeGate({ edit: edit!, job: { actor: "wren" } as never });
    expect(gate.ready[0]?.words).toEqual([{ w: "Hello.", s: 0.2, e: 0.9 }]);
    expect(db.prepare("SELECT state FROM jobs WHERE version_id = ? AND kind = 'transcribe'").get(body.versionId)).toBeUndefined();
  });

  it("never silently buys another take after an ambiguous provider failure", async () => {
    speech = () => { throw new Error("disconnected"); };
    const make = (retake = false) => read(call("jordan", "POST", "/api/editor/voice", { text: "The next turn.", voice: "Jordan", reuse: true, retake }));
    expect((await make()).body.error).toContain("Could not reach ElevenLabs");
    expect((await make()).body.error).toContain("Record again");
    expect(calls.filter(c => c.url.includes("text-to-speech"))).toHaveLength(1);
    speech = () => new Response(new Uint8Array([73, 68, 51, 15, 8]));
    expect((await make(true)).status).toBe(200);
    expect(calls.filter(c => c.url.includes("text-to-speech"))).toHaveLength(2);
  });

  it("voice_make, the AI's tool: says what to give, names the voices to ask about, then hands over the take editor_create makes the video from", async () => {
    const rpc = async (method: string, params: unknown = {}) =>
      (await (await app.request("/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: keys.robin! }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as {
        result: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean };
      };
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await rpc("tools/call", { name, arguments: args })).result;
      const text = r.content![0]!.text;
      return { error: !!r.isError, text, value: r.isError || !/^[[{]/.test(text) ? null : (JSON.parse(text) as Record<string, string>) };
    };
    const toolNames = (await rpc("tools/list")).result.tools!.map((t) => t.name);
    expect(toolNames).toContain("voice_favorite");
    const bookmark = { id: "v_stock", name: "Sam", notes: "Let the last word fall", stability: 0.35, clone_strength: 0.7 };
    expect((await tool("voice_favorite", { ...bookmark, favorite: true })).value).toMatchObject({ favorites: [bookmark] });
    expect((await tool("voice_favorite", { ...bookmark, favorite: true, stability: 1.2 })).error).toBe(true);
    expect((await tool("voice_list", { favorites: true })).value).toMatchObject({ favorites: [bookmark] });
    expect((await read(call("jordan", "GET", "/api/editor/voice?favorites=1"))).body).toMatchObject({ favorites: [] });
    expect((await tool("voice_favorite", { id: "v_stock", favorite: false })).value).toMatchObject({ favorites: [] });
    expect(toolNames).toContain("voice_list");
    expect(toolNames).toContain("voice_make");
    const listed = await tool("voice_list");
    expect(listed.error).toBe(false);
    expect(listed.value).toMatchObject({
      library_url: "https://elevenlabs.io/app/voice-library",
      voices: [
        { id: "v_mine", name: "Jordan", own: true, category: "cloned", link: "https://elevenlabs.io/app/voice-library?voiceId=v_mine" },
        { id: "v_stock", name: "Sam", own: false, category: "premade", preview: "https://example.com/sam.mp3", accent: "british", link: "https://elevenlabs.io/app/voice-library?voiceId=v_stock" },
      ],
    });
    const shared = await tool("voice_list", { accent: "polish", gender: "male" });
    expect(shared.error).toBe(false);
    expect(shared.value).toMatchObject({
      next_page: 1,
      voices: [{ id: "vTXE4HycltDRUu5VX8bb", name: "Mateo", category: "professional", v4Training: "queued", accent: "polish", preview: "https://example.com/mateo.mp3", link: "https://elevenlabs.io/app/voice-lab/share/owner_mateo/vTXE4HycltDRUu5VX8bb" }],
    });
    expect(calls.some((c) => c.url.includes("/v1/shared-voices?") && c.url.includes("accent=polish") && c.url.includes("gender=male"))).toBe(true);
    expect(calls.at(-1)!.url).not.toContain("language=");
    const second = await tool("voice_list", { language: "es", page: 1 });
    expect(second.error).toBe(false);
    expect(second.value).not.toHaveProperty("next_page");
    expect(Object.fromEntries(new URL(calls.at(-1)!.url).searchParams)).toMatchObject({ language: "es", page: "1" });
    expect((await tool("voice_list", { page: 0 })).value).toHaveProperty("next_page", 1);
    expect((await tool("voice_list", { page: -1 })).error).toBe(true);
    expect(await tool("voice_make")).toMatchObject({ error: true, text: "Give text: what the voice says." });
    expect(await tool("voice_make", { text: "Roll the mat out." })).toMatchObject({ error: true, text: "Which voice? Give voice: Jordan (your own), Sam." });
    expect(calls.some((c) => c.url.includes("text-to-speech"))).toBe(false);

    expect((await tool("voice_plan", { text: "Ready.", clone_strength: 0.7, part: 1 })).value).toMatchObject({ take: { clone_strength: 0.7 } });
    const planned = await tool("voice_plan", { text: "Chapter 1: Warm up\nRoll the mat out.", part: 1 });
    expect(planned.value).toMatchObject({ take: { text: "Chapter 1: Warm up\nRoll the mat out." }, warnings: [expect.stringContaining("headings")] });
    expect(calls.some((c) => c.url.includes("text-to-speech"))).toBe(false);
    const context = { previous_text: "Ready?", next_text: "Then step forward." };
    const made = await tool("voice_make", { text: "Roll the mat out.", voice: professionalVoice, name: "Tiny Acrobatics mat", stability: 0, clone_strength: 0.5, ...context });
    expect(calls.find(c => c.url.includes("text-to-speech"))?.body).toEqual({
      model_id: "eleven_v4", text: "Roll the mat out.", voice_settings: { stability: 0, clone_strength: 0.5 }, ...context,
    });
    expect(made.value?.voice_id).toBe(professionalVoice);
    expect(made.error).toBe(false);
    expect(made.value).toMatchObject({ name: "Tiny Acrobatics mat", voice: "Mateo", next: expect.stringContaining("editor_create") });
    expect(made.value!.link).toMatch(/\/library\?library=[^&]+&asset=[^&]+$/);
    expect(calls.find((c) => c.url.includes("text-to-speech"))).toMatchObject({ url: `https://api.elevenlabs.io/v1/text-to-speech/${professionalVoice}`, key: "robins-own" });
    // Each setting must also work on its own, including an explicit zero.
    for (const setting of Object.keys(VOICE_LIMITS)) {
      for (const value of [0, 1]) {
        calls.length = 0;
        const take = await tool("voice_make", { text: "Step right up.", voice: professionalVoice, [setting]: value });
        expect(take.value).toMatchObject({ voice: "Mateo", voice_id: professionalVoice });
        expect(calls.find(c => c.url.includes("text-to-speech"))?.body).toMatchObject({ voice_settings: { [setting]: value } });
      }
    }
    const repeat = await tool("voice_make", { text: "One more line." });
    expect(repeat.value).toMatchObject({ voice: "Mateo", voice_id: "vTXE4HycltDRUu5VX8bb" });
    const picker = await read<VoicesView>(call("robin", "GET", "/api/editor/voice"));
    expect(picker.body.last).toBe("vTXE4HycltDRUu5VX8bb");
    expect(picker.body.voices).toContainEqual(expect.objectContaining({ id: picker.body.last, name: "Mateo", category: "professional", v4Training: "fine_tuned" }));
    lookupStatus = 429;
    const unavailable = await read<VoicesView>(call("robin", "GET", "/api/editor/voice"));
    expect(unavailable.body.notice).toContain("ElevenLabs is busy");
    expect(unavailable.body.voices.map((v) => v.id)).toEqual(["v_mine", "v_stock", picker.body.last]);
    lookupStatus = 404;
    expect((await read<VoicesView>(call("robin", "GET", "/api/editor/voice"))).body.last).toBeNull();
    // the take it answered is what editor_create takes as the only source
    const edit = await tool("editor_create", { sources: [made.value!.version_id], script: "Roll the mat out.", start: false });
    expect(edit.error).toBe(false);
    const e = (await (await call("robin", "GET", `/api/editor/${edit.value!.id}`)).json()) as { sources: string[]; script: string };
    expect(e).toMatchObject({ sources: [made.value!.version_id], script: "Roll the mat out." });
  });

  it("voice_make before the Media Library is set up: the setup card answers, with or without a voice, and nothing is spoken", async () => {
    const rpc = async (args: Record<string, unknown>) =>
      ((await (await app.request("/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: keys.wren! }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "voice_make", arguments: args } }) })).json()) as {
        result: { content: { text: string }[] };
      }).result.content[0]!.text;
    for (const args of [{ text: "Roll the mat out.", voice: "Sam" }, { text: "Roll the mat out." }]) {
      expect(JSON.parse(await rpc(args))).toMatchObject({ [ACTION_NEEDED]: { kind: "setup", owner: true } });
    }
    // no text is a mistake in the words: the handler answers it, before the setup is asked about
    expect(await rpc({ voice: "Sam" })).toBe("Give text: what the voice says.");
    expect(calls).toEqual([]);
  });

  it("where a plug-in's source is the Media Library, says a voice has no place there, and spends nothing", async () => {
    registerLibrarySlot("tiny", { source: { id: "catalog", label: "Footage catalog", main: true } });
    try {
      expect(await read(call("jordan", "POST", "/api/editor/voice", { text: "Hello", voice: "Sam" }))).toEqual({
        status: 400,
        body: { error: "In this workspace the Media Library is the Footage catalog: a voice cannot be added to it" },
      });
      expect(calls).toEqual([]);
    } finally {
      resetLibrarySlots();
    }
  });

  it("a workspace's viewer adds no voice to its Media Library: the answer says so and nothing is spoken", async () => {
    const ws = ((await read<{ id: string }>(call("jordan", "POST", "/api/workshop/projects", { name: "Tiny Acrobatics Voice Viewer" }))).body).id;
    const team = workspaceOf("jordan") ?? createWorkspace("jordan", "Tiny Acrobatics Voice Team");
    addMember(team, "robin", { workspaces: [ws] });
    setMemberWorkspaceRole(team, "robin", "owner", ws, { role: "viewer" });
    // the route checks the session's own workspace first, so this asks makeVoice directly for a workspace the session is not in
    const { makeVoice, VoiceError } = await import("./voice");
    const robin = findUser("robin")!;
    await expect(makeVoice(robin, { text: "Hello", voice: "Sam", projectId: ws })).rejects.toThrow(VoiceError);
    await expect(makeVoice(robin, { text: "Hello", voice: "Sam", projectId: ws })).rejects.toThrow("Only the workspace's editors add a voice to its Media Library");
    expect(calls).toEqual([]);
  });

  it("remaps canonical display spelling onto phonetic tts_text spoken timestamps and keeps display text for titles", async () => {
    const { remapDisplayWords } = await import("./voice-alignment");
    const spoken = [
      { w: "In", s: 0.0, e: 0.2 },
      { w: "nineteen", s: 0.2, e: 0.6 },
      { w: "ninety", s: 0.6, e: 0.9 },
      { w: "four", s: 0.9, e: 1.2 },
      { w: "en", s: 1.2, e: 1.4 },
      { w: "vid", s: 1.4, e: 1.6 },
      { w: "ee", s: 1.6, e: 1.8 },
      { w: "uh", s: 1.8, e: 2.0 },
      { w: "launched", s: 2.0, e: 2.5 },
    ];
    const remapped = remapDisplayWords(spoken, "In 1994 NVIDIA launched");
    expect(remapped.map((w) => w.w)).toEqual(["In", "1994", "NVIDIA", "launched"]);
    expect(remapped[0]).toMatchObject({ w: "In", s: 0.0, e: 0.2 });
    expect(remapped[3]).toMatchObject({ w: "launched", s: 2.0, e: 2.5 });
    expect(remapped[1]!.s).toBeCloseTo(0.2, 2);
    expect(remapped[2]!.e).toBeCloseTo(2.0, 2);
    expect(remapped[1]!.e).toBeLessThanOrEqual(remapped[2]!.s + 1e-6);

    const res = await read<{ versionId: string; name: string }>(
      call("jordan", "POST", "/api/editor/voice", {
        text: "In 1994 NVIDIA launched.",
        tts_text: "In nineteen ninety four en vid ee uh launched.",
        voice: "Sam",
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body.name).toBe("Voice: In 1994 NVIDIA launched.");
    const ttsCall = calls.find((c) => c.url.includes("text-to-speech"));
    expect(ttsCall?.body).toMatchObject({ text: "In nineteen ninety four en vid ee uh launched." });
  });
});
