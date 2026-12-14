import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantView } from "../../contracts/assistant";
import type { CaptionRenderSpec, Cue, Word } from "../../src/lib/types";

const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "captions-export-"));
process.env.DATA_DIR = dataDir;
process.env.APP_SECRET = "captions-export-secret";
delete process.env.DEEPGRAM_API_KEY;
delete process.env.CT_LOCAL;
delete process.env.CT_MODE;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const SAID = [
  { text: "Tiny", start: 0.1, end: 0.4 },
  { text: "Acrobatics", start: 0.45, end: 0.9 },
  { text: "starts", start: 1, end: 1.2 },
  { text: "with", start: 1.25, end: 1.4 },
  { text: "a", start: 1.42, end: 1.5 },
  { text: "roll.", start: 1.55, end: 1.9 },
];

// The transcription engine is stood in for, as in captions.test.ts. So is the browser that draws the caption frames
// (a real one is 196 MB): it hands back clear frames of the size it was asked for and keeps what it was asked to draw.
// ffmpeg is the real one, so the file that comes out is a real video.
const engine = { hold: Promise.resolve() };
const frames = { asked: [] as Array<{ spec: CaptionRenderSpec; drawn: number }>, hold: Promise.resolve(), broken: false };
let clearFrame = (_width: number, _height: number): Buffer => Buffer.alloc(0);
vi.mock("../caption-frames", () => ({
  createCaptionFrameRenderer: async (spec: CaptionRenderSpec) => {
    await frames.hold;
    const job = { spec, drawn: 0 };
    frames.asked.push(job);
    const frame = frames.broken ? Buffer.from("not a picture") : clearFrame(spec.width, spec.height);
    return { capacity: 4, render: async (times: number[]) => times.map(() => (job.drawn++, frame)), close: async () => {} };
  },
}));
vi.stubGlobal("fetch", async (url: string | URL) => {
  if (!String(url).startsWith("https://api.deepgram.com/")) throw new Error(`No network in this test: ${String(url)}`);
  await engine.hold;
  const words = SAID.map((w) => ({ word: w.text.toLowerCase(), punctuated_word: w.text, start: w.start, end: w.end, confidence: 0.99 }));
  return Response.json({ results: { channels: [{ alternatives: [{ words }] }], utterances: [{ start: 0, end: 2 }] } });
});

const { ffmpegCommand } = await import("../ffmpeg-runtime");
const { createUser, newApiKey } = await import("../users");
const { saveMyKey } = await import("../my-keys");
const app = (await import("../boot")).default;
const { pairDevice } = await import("../lib/devices");
const { saveSettings } = await import("../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../contracts/providers");
const { DEFAULT_STYLE } = await import("../../src/lib/types");

const ffmpeg = (args: string[]) => execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", ...args]);
clearFrame = (width, height) => ffmpeg(["-f", "lavfi", "-i", `color=c=black@0.0:s=${width}x${height},format=rgba`, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]);

const ana = createUser("ana", "password1");
createUser("nico", "password1");
const fullKey = `Bearer ${newApiKey(ana, "full")}`;
const mac = pairDevice("ana", "Ana's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ana");

// tiny made-up clip: stored lying down (640×360) with a quarter turn beside it, as a phone keeps a clip filmed upright
const clipFile = (name: string) => {
  const raw = path.join(dataDir, `raw-${name}`);
  const out = path.join(dataDir, name);
  ffmpeg(["-f", "lavfi", "-i", "color=c=teal:s=640x360:r=30:d=2.4", "-f", "lavfi", "-i", "sine=frequency=220:duration=2.4", "-c:a", "aac", "-t", "2.4", "-c:v", "libx264", "-pix_fmt", "yuv420p", raw]);
  ffmpeg(["-display_rotation", "90", "-i", raw, "-c", "copy", out]);
  return readFileSync(out);
};
const clip = clipFile("tumbles.mp4");
/** A video file as ffprobe reads it: its streams, the picture's size, and the turn a player would still add. */
const probe = (bytes: Buffer) => {
  const file = path.join(dataDir, "probed.mp4");
  writeFileSync(file, bytes);
  const v = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height:stream_side_data=rotation:format=duration", "-of", "json", file]).toString();
  const { streams, format } = JSON.parse(v) as { streams: Array<{ codec_type: string; codec_name: string; width?: number; height?: number; side_data_list?: Array<{ rotation?: number }> }>; format: { duration: string } };
  const picture = streams.find((s) => s.codec_type === "video")!;
  return { codecs: streams.map((s) => s.codec_name), size: [picture.width, picture.height], turn: picture.side_data_list?.[0]?.rotation ?? 0, seconds: Number(format.duration) };
};

const cookieOf = async (username: string) => {
  const r = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  return r.headers.get("set-cookie")!.split(";")[0]!;
};
const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const tool = async (authorization: string, name: string, args: Record<string, unknown> = {}) => {
  const r = (await (await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization }) })).json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return { error: !!r.result.isError, text: r.result.content[0]!.text };
};
const viewOf = async (cookie: string) => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as AssistantView;
/** A turn of ana's, with the Mac holding its job: the token to call tools as that reply, and how to end it. */
const turn = async (cookie: string, text: string) => {
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
  const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; mcp: { token: string } };
  return { token: `Bearer ${job.mcp.token}`, end: async () => void (await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Done." }, { authorization: `Bearer ${mac.token}` }) })) };
};
/** A video dropped in the chat, as the dock uploads it: its id. */
const drop = async (cookie: string, name: string, bytes: Buffer) => {
  const { id, partSize } = (await (await app.request("/api/assistant/files", { method: "POST", ...json({ name, mime: "video/mp4", size: bytes.length }, { cookie }) })).json()) as { id: string; partSize: number };
  const headers = { cookie, "upload-length": String(bytes.length), "upload-part-size": String(partSize), "content-length": String(bytes.length), "content-type": "application/octet-stream" };
  expect((await app.request(`/api/assistant/files/${id}/parts/1`, { method: "POST", headers, body: bytes })).status).toBe(200);
  expect((await app.request(`/api/assistant/files/${id}/complete`, { method: "POST", headers: { cookie } })).status).toBe(200);
  return id;
};
type SavedClip = { id: string; name: string; duration: number; srcWidth: number; srcHeight: number; cues?: Cue[]; words?: Word[]; hasOriginal: boolean };
type Saved = { revision: number; captioning?: string; clips: SavedClip[] };
const projectOf = async (cookie: string, id: string) => (await (await app.request(`/api/projects/${id}`, { headers: { cookie } })).json()) as Saved;
const until = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 25_000, interval: 50 });
/** Holds the engine or the frames until the returned function is called. */
const held = (what: { hold: Promise<void> }) => {
  let go!: () => void;
  what.hold = new Promise<void>((r) => (go = r));
  return go;
};
const cardsOf = async (cookie: string) => (await viewOf(cookie)).messages.flatMap((m) => m.work ?? []);
/** A dropped video made a Caption Studio project, as "caption this" does; `wait`: until its captions are saved. */
const captioned = async (cookie: string, name: string, bytes = clip, wait = true) => {
  const t = await turn(cookie, "Caption this");
  const sent = JSON.parse((await tool(t.token, "use_file", { file: await drop(cookie, "tumbles.mp4", bytes), to: "captions", name })).text) as { id: string };
  await t.end();
  if (wait) await until(async () => expect((await cardsOf(cookie)).find((w) => w.id === `captions:${sent.id}`)!.status).toBe("done"));
  return sent.id;
};
/** One captioned project the tests that change nothing in it share (each "caption this" encodes a video). */
let shared: Promise<string> | undefined;
const tinyTumbles = (cookie: string) => (shared ??= captioned(cookie, "Tiny tumbles"));
/** Tests here encode video, several times each: more room than the suite's 30 s when the computer is busy. */
const LONG = 90_000;
type Started = { id: string; name: string; export: string; file: string; state: string; link: string };
const exportsOf = async (cookie: string) => (await (await app.request("/api/exports", { headers: { cookie } })).json()) as Array<{ id: string; status: string; projectId?: string }>;
const lookOnOpen = { ...DEFAULT_STYLE, fitBox: true, lowercase: false };

beforeEach(() => {
  saveMyKey("ana", "DEEPGRAM_API_KEY", "ana-own-key");
  Object.assign(engine, { hold: Promise.resolve() });
  Object.assign(frames, { hold: Promise.resolve(), broken: false });
  frames.asked.length = 0;
});

describe("a Caption Studio project exported from the chat, with the captions burned in", () => {
  it("sends the request the page's Export dialog sends, leaves a running card, and when the file is there ends the card and says so once, with its link", async () => {
    const cookie = await cookieOf("ana");
    const project = await tinyTumbles(cookie);
    const p = await projectOf(cookie, project);
    expect([p.clips[0]!.srcWidth, p.clips[0]!.srcHeight]).toEqual([360, 640]);
    const letGo = held(frames);

    const t = await turn(cookie, "Export it with the captions burned in");
    const answer = await tool(t.token, "captions_export", { project });
    expect(answer.error).toBe(false);
    const started = JSON.parse(answer.text) as Started;
    expect(started).toEqual({
      id: project,
      name: "Tiny tumbles",
      export: expect.stringMatching(/^[0-9a-f-]{36}$/),
      // the page's file name: {project}_{clip}, and the server's "-captioned"
      file: "Tiny_tumbles_tumbles-captioned.mp4",
      format: "h264",
      state: "Exporting by itself: captions_get shows when the file is ready.",
      link: `http://localhost/captions?project=${project}`,
    });
    const card = async () => (await cardsOf(cookie)).filter((w) => w.id === `export:${started.export}`);
    expect(await card()).toEqual([{ id: `export:${started.export}`, kind: "captions", title: "Tiny tumbles", href: `/captions?project=${project}`, status: "running", detail: "Exporting" }]);
    expect((await viewOf(cookie)).messages.at(-1)!.steps).toEqual(["Starting the export"]);
    // read back while it renders: how far it is, and no file yet
    const early = JSON.parse((await tool(t.token, "captions_get", { project })).text) as { exports: Array<Record<string, string>> };
    expect(early.exports).toEqual([{ export: started.export, file: started.file, state: expect.stringMatching(/^(Waiting for its turn|Exporting, \d+% done)$/) }]);
    await t.end();
    letGo();
    await until(async () => expect((await card())[0]!.status).toBe("done"));

    // what was drawn: the project's own lines, look, overlays and frame, as the page reads them from the server
    expect(frames.asked).toHaveLength(1);
    expect(frames.asked[0]!.spec).toEqual({ width: 360, height: 640, cues: p.clips[0]!.cues, style: lookOnOpen, posSegments: [], texts: [] });
    expect(frames.asked[0]!.spec.cues.length).toBeGreaterThan(0);
    // one frame for each of the video's (2.4 s at the project's 30 a second)
    expect(frames.asked[0]!.drawn).toBe(72);

    // the file: the video with its sound, the size it is shown at
    const file = await app.request(`/api/exports/${started.export}/file`, { headers: { cookie } });
    expect([file.status, file.headers.get("content-disposition")]).toEqual([200, 'attachment; filename="Tiny_tumbles_tumbles-captioned.mp4"']);
    const made = probe(Buffer.from(await file.arrayBuffer()));
    expect(made).toMatchObject({ codecs: ["h264", "aac"], size: [360, 640], turn: 0 });
    expect(made.seconds).toBeCloseTo(2.4, 1);

    // the card ended, and one line stands under the reply with the file's link (a press saves it) and the card it is about
    const ended = { id: `export:${started.export}`, kind: "captions", title: "Tiny tumbles", href: `/captions?project=${project}`, status: "done", detail: "Ready to download" };
    expect(await card()).toEqual([ended, ended]);
    const line = `“Tiny_tumbles_tumbles-captioned.mp4” is ready: [Download it](/api/exports/${started.export}/file).`;
    const messages = (await viewOf(cookie)).messages;
    expect([messages.at(-1)!.role, messages.at(-1)!.text, messages.at(-1)!.choices, messages.at(-1)!.work]).toEqual(["assistant", line, undefined, [ended]]);
    expect(messages.filter((m) => m.text === line)).toHaveLength(1);

    // asked later: the finished file and where to get it
    const next = await turn(cookie, "Where is it?");
    const got = JSON.parse((await tool(next.token, "captions_get", { project })).text) as { exports: unknown[] };
    expect(got.exports).toEqual([{ export: started.export, file: started.file, state: "Ready", download: `http://localhost/api/exports/${started.export}/file` }]);
    await next.end();
  }, LONG);

  it("what cannot be exported is refused in a plain sentence, and nothing is started", async () => {
    const cookie = await cookieOf("ana");
    const project = await tinyTumbles(cookie);
    const jobs = (await exportsOf(cookie)).length;
    const said = async (args: Record<string, unknown>, as = fullKey) => {
      const r = await tool(as, "captions_export", args);
      expect(r.error).toBe(true);
      return r.text;
    };
    expect(await said({})).toBe("Give the project's id: captions_list lists them.");
    expect(await said({ project, format: "gif" })).toBe("format must be one of: mp4, h264, h265, clean, srt, vtt, prores_alpha.");
    expect(await said({ project, clip: "other.mp4" })).toBe("“Tiny tumbles” has no clip “other.mp4”. Its clips: tumbles.mp4.");
    // Finals takes 1080p or more: the route's own words
    expect(await said({ project, finals: true })).toMatch(/360×640, below 1080p/);
    // another account's project
    expect(await said({ project }, `Bearer ${newApiKey(createUser("nina", "password1"), "full")}`)).toBe("Not found, or not this account's.");

    expect(await exportsOf(cookie)).toHaveLength(jobs);
    expect(frames.asked).toEqual([]);
  }, LONG);

  it("a render that fails ends its card with one plain sentence and the chat says why; one stopped on the page ends its card and says nothing", async () => {
    const cookie = await cookieOf("ana");
    const project = await tinyTumbles(cookie);
    const cardOf = async (id: string) => (await cardsOf(cookie)).find((w) => w.id === `export:${id}`)!;

    frames.broken = true;
    const t = await turn(cookie, "Export it");
    const failed = JSON.parse((await tool(t.token, "captions_export", { project })).text) as Started;
    await t.end();
    await until(async () => expect(await cardOf(failed.export)).toMatchObject({ status: "failed", detail: "The video could not be rendered" }));
    const last = (await viewOf(cookie)).messages.at(-1)!;
    expect(last.text).toBe("“Tiny_tumbles_tumbles-captioned.mp4” was not exported: The video could not be rendered.");
    // what ffmpeg printed is not in the chat, and not in what the AI reads back
    expect(JSON.stringify(await viewOf(cookie))).not.toContain("ffmpeg");
    expect((JSON.parse((await tool(fullKey, "captions_get", { project })).text) as { exports: Array<{ state: string }> }).exports[0]!.state).toBe("Failed: The video could not be rendered");

    frames.broken = false;
    const letGo = held(frames);
    const again = await turn(cookie, "Once more");
    const stopped = JSON.parse((await tool(again.token, "captions_export", { project })).text) as Started;
    await again.end();
    const before = (await viewOf(cookie)).messages.length;
    expect((await app.request(`/api/exports/${stopped.export}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
    await until(async () => expect(await cardOf(stopped.export)).toMatchObject({ status: "stopped", detail: "Stopped" }));
    letGo();
    expect((await viewOf(cookie)).messages).toHaveLength(before);
  }, LONG);

  it("supports captions_get pagination, captions_edit, captions_attach_script, and srt/vtt subtitle exports", async () => {
    const cookie = await cookieOf("ana");
    const project = await tinyTumbles(cookie);

    // captions_get pagination
    const page1 = JSON.parse((await tool(fullKey, "captions_get", { project, offset: 0, limit: 1 })).text) as {
      clips: Array<{ lines: string[]; total?: number; next_offset?: number }>;
    };
    expect(page1.clips[0]!.lines).toHaveLength(1);
    expect(page1.clips[0]!.total).toBeGreaterThanOrEqual(2);
    expect(page1.clips[0]!.next_offset).toBe(1);

    // captions_export srt & vtt directly without spawning ffmpeg
    const srt = JSON.parse((await tool(fullKey, "captions_export", { project, format: "srt" })).text) as { format: string; file: string; content: string };
    expect(srt.format).toBe("srt");
    expect(srt.file).toMatch(/\.srt$/);
    expect(srt.content).toContain("-->");
    expect(srt.content).toContain("Tiny");

    const vtt = JSON.parse((await tool(fullKey, "captions_export", { project, format: "vtt" })).text) as { format: string; file: string; content: string };
    expect(vtt.format).toBe("vtt");
    expect(vtt.file).toMatch(/\.vtt$/);
    expect(vtt.content.startsWith("WEBVTT")).toBe(true);

    // captions_edit updates cue text & style
    const edited = JSON.parse((await tool(fullKey, "captions_edit", {
      project,
      edits: [{ cue: 0, text: "Edited opening line" }],
      style: { lowercase: false },
    })).text) as { edits_applied: number; style_updated: string[]; cues: number };
    expect(edited).toMatchObject({ edits_applied: 1, style_updated: ["lowercase"] });
    const afterEdit = JSON.parse((await tool(fullKey, "captions_get", { project })).text) as { clips: Array<{ lines: string[] }> };
    expect(afterEdit.clips[0]!.lines[0]).toBe("0:00.10 Edited opening line");

    // captions_attach_script saves script without requiring AI when check: false
    const attached = JSON.parse((await tool(fullKey, "captions_attach_script", {
      project,
      script: "Edited opening line for the show.",
      check: false,
    })).text) as { script_saved: boolean; checked: boolean; fixes_applied: number };
    expect(attached).toMatchObject({ script_saved: true, checked: false, fixes_applied: 0 });
    expect(((await projectOf(cookie, project)) as { script?: string }).script).toBe("Edited opening line for the show.");
  }, LONG);

  it("enforces captions_get contiguous pagination & clip filtering, captions_edit timing/lines invariants, and captions_attach_script cue mapping", async () => {
    const { captionsTools } = await import("./captions");
    const { ToolError } = await import("./types");
    type MockClip = { id: string; name: string; cues?: Cue[]; style?: Record<string, unknown> };
    type MockProject = { id: string; name: string; clips: MockClip[]; script?: string };

    let storedProject: MockProject = {
      id: "proj-1",
      name: "Tiny Acrobatics Multi",
      clips: [
        {
          id: "c1",
          name: "intro.mp4",
          cues: [
            { id: 10, start: 0, end: 1, words: [{ id: 1, text: "short", start: 0, end: 1 }] },
            { id: 11, start: 1, end: 2, words: [{ id: 2, text: "x".repeat(7000), start: 1, end: 2 }] },
            { id: 12, start: 2, end: 3, words: [{ id: 3, text: "after", start: 2, end: 3 }] },
          ],
        },
        {
          id: "c2",
          name: "giant.mp4",
          cues: [
            { id: 20, start: 0, end: 1, words: [{ id: 4, text: "y".repeat(13000), start: 0, end: 1 }] },
            { id: 21, start: 1, end: 2, words: [{ id: 5, text: "tail", start: 1, end: 2 }] },
          ],
        },
      ],
    };
    let scriptEdits = [{ from: 1, to: 2, text: "Tiny Acrobatics" }];

    const ctx = {
      user: { username: "ana", role: "admin" as const, cloud: true, off: [] },
      origin: "https://captions.example",
      api: async () => new Response("{}"),
      sure: async () => {},
      notTheirs: async () => false,
      json: async <T>(url: string, method = "GET", body?: unknown): Promise<T> => {
        if (url === "/api/exports") return [] as unknown as T;
        if (url === "/api/ai/script-check") return { edits: scriptEdits } as unknown as T;
        if (url.startsWith("/api/projects/") && method === "PUT") {
          const payload = body as { clip?: MockClip; script?: string };
          if (payload.script !== undefined) storedProject = { ...storedProject, script: payload.script };
          if (payload.clip) {
            storedProject = {
              ...storedProject,
              clips: storedProject.clips.map((c) => (c.id === payload.clip!.id ? payload.clip! : c)),
            };
          }
          return storedProject as unknown as T;
        }
        return storedProject as unknown as T;
      },
    };

    // 1. captions_get: multi-clip fair budget breaks contiguously (never skipping middle cue 11) and single oversized line advances next_offset > offset
    const multi = (await captionsTools.handlers.captions_get!({ project: "proj-1" }, ctx)) as {
      clips: Array<{ name: string; lines: string[]; next_offset?: number }>;
    };
    expect(multi.clips).toHaveLength(2);
    // perClipBudget with 2 non-empty clips is 6000: intro.mp4 takes line 0 ("short") and breaks BEFORE 7000-char line 1 without skipping to line 2 ("after")
    expect(multi.clips[0]!.lines).toHaveLength(1);
    expect(multi.clips[0]!.lines[0]).toContain("short");
    expect(multi.clips[0]!.next_offset).toBe(1);
    // giant.mp4's first line is >12_000 chars, yet at least 1 line is returned so next_offset advances to 1
    expect(multi.clips[1]!.lines).toHaveLength(1);
    expect(multi.clips[1]!.next_offset).toBe(1);

    // clip filter returns only the requested clip
    const singleClip = (await captionsTools.handlers.captions_get!({ project: "proj-1", clip: "giant.mp4", offset: 1 }, ctx)) as {
      clips: Array<{ name: string; lines: string[]; next_offset?: number }>;
    };
    expect(singleClip.clips).toHaveLength(1);
    expect(singleClip.clips[0]!.name).toBe("giant.mp4");
    expect(singleClip.clips[0]!.lines).toEqual(["0:01.00 tail"]);
    expect(singleClip.clips[0]!.next_offset).toBeUndefined();

    // 2. captions_edit: rejects invalid timings, invalidates cue.lines on word edit, and rescales word timestamps on cue timing edit
    storedProject = {
      id: "proj-1",
      name: "Tiny Acrobatics Edit",
      clips: [
        {
          id: "c1",
          name: "edit.mp4",
          cues: [
            {
              id: 100,
              start: 1,
              end: 3,
              lines: [1, 1],
              words: [
                { id: 1, text: "roll", start: 1, end: 2 },
                { id: 2, text: "forward", start: 2, end: 3 },
              ],
            },
          ],
        },
      ],
    };
    await expect(captionsTools.handlers.captions_edit!({ project: "proj-1", edits: [{ cue: 0, start: -1 }] }, ctx)).rejects.toThrow(ToolError);
    await expect(captionsTools.handlers.captions_edit!({ project: "proj-1", edits: [{ cue: 0, start: 5, end: 4 }] }, ctx)).rejects.toThrow(ToolError);
    await expect(captionsTools.handlers.captions_edit!({ project: "proj-1", edits: [{ cue: 0, word: 0, start: 2.5, end: 2.0 }] }, ctx)).rejects.toThrow(ToolError);

    // Word text edit clears stale cue.lines; cue timing shift rescales word timestamps into [newStart, newEnd]
    await captionsTools.handlers.captions_edit!(
      {
        project: "proj-1",
        edits: [
          { cue: 0, word: 0, text: "tumble" },
          { cue: 0, start: 10, end: 14 },
        ],
      },
      ctx,
    );
    const editedCue = storedProject.clips[0]!.cues![0]!;
    expect(editedCue.lines).toBeUndefined();
    expect(editedCue.words[0]).toMatchObject({ text: "tumble", start: 10, end: 12 });
    expect(editedCue.words[1]).toMatchObject({ text: "forward", start: 12, end: 14 });

    // 3. captions_attach_script: dropping emptied middle cue preserves surviving cue 2's id & lines while clearing modified cue 0's lines
    storedProject = {
      id: "proj-1",
      name: "Tiny Acrobatics Script",
      clips: [
        {
          id: "c1",
          name: "script.mp4",
          cues: [
            {
              id: 50,
              start: 0,
              end: 1,
              lines: [2],
              words: [
                { id: 1, text: "at", start: 0, end: 0.4 },
                { id: 2, text: "tiny", start: 0.4, end: 1 },
              ],
            },
            {
              id: 60,
              start: 1,
              end: 1.5,
              lines: [1],
              words: [{ id: 3, text: "acro", start: 1, end: 1.5 }],
            },
            {
              id: 70,
              start: 2,
              end: 3,
              lines: [1, 1],
              words: [
                { id: 4, text: "we", start: 2, end: 2.4 },
                { id: 5, text: "roll", start: 2.4, end: 3 },
              ],
            },
          ],
        },
      ],
    };
    scriptEdits = [{ from: 1, to: 2, text: "Tiny Acrobatics" }];
    const checkRes = (await captionsTools.handlers.captions_attach_script!(
      { project: "proj-1", script: "at Tiny Acrobatics we roll", check: true },
      ctx,
    )) as { fixes_applied: number };
    expect(checkRes.fixes_applied).toBe(1);
    const afterScriptCues = storedProject.clips[0]!.cues!;
    expect(afterScriptCues).toHaveLength(2);
    expect(afterScriptCues[0]!.id).toBe(50);
    expect(afterScriptCues[0]!.lines).toBeUndefined();
    expect(afterScriptCues[1]!.id).toBe(70);
    expect(afterScriptCues[1]!.lines).toEqual([1, 1]);
  });

  it("supports multi-deliverable captions_export (formats, include_srt, include_vtt, include_clean) and single clean export", async () => {
    const { captionsTools } = await import("./captions");
    const exportPosts: Record<string, unknown>[] = [];
    const proj = {
      id: "proj-multi",
      name: "Episode One",
      fps: 30,
      clips: [
        {
          id: "clip-1",
          name: "episode_one.mp4",
          hasOriginal: true,
          duration: 12,
          srcWidth: 1920,
          srcHeight: 1080,
          cues: [
            {
              id: 1,
              start: 0.5,
              end: 2.0,
              words: [
                { id: 1, text: "Hello", start: 0.5, end: 1.0 },
                { id: 2, text: "world", start: 1.1, end: 2.0 },
              ],
            },
          ],
        },
      ],
    };
    const ctx = {
      user: { username: "ana", role: "admin" as const, cloud: true, off: [] },
      origin: "https://captions.example",
      api: async () => new Response("{}"),
      sure: async () => {},
      notTheirs: async () => false,
      json: async <T>(url: string, method = "GET", body?: unknown): Promise<T> => {
        if (url === "/api/exports" && method === "POST") {
          exportPosts.push(body as Record<string, unknown>);
          return { id: `exp-${exportPosts.length}`, kind: "burn", filename: "Episode One.mp4", status: "queued", progress: 0 } as unknown as T;
        }
        return proj as unknown as T;
      },
    };

    const cleanOnly = (await captionsTools.handlers.captions_export!({ project: "proj-multi", format: "clean" }, ctx)) as Record<string, unknown>;
    expect(cleanOnly).toMatchObject({
      id: "proj-multi",
      format: "clean",
      file: "episode_one.mp4",
      download: "https://captions.example/api/projects/proj-multi/clips/clip-1/original",
    });
    expect(exportPosts).toHaveLength(0);

    const bundle = (await captionsTools.handlers.captions_export!(
      { project: "proj-multi", format: "h264", include_clean: true, include_srt: true, include_vtt: true },
      ctx,
    )) as {
      formats: string[];
      export: string;
      deliverables: Record<string, Record<string, unknown>>;
    };
    expect(bundle.formats).toEqual(["h264", "clean", "srt", "vtt"]);
    expect(bundle.export).toBe("exp-1");
    expect(bundle.deliverables.h264).toMatchObject({ format: "h264", export: "exp-1" });
    expect(bundle.deliverables.clean).toMatchObject({
      format: "clean",
      download: "https://captions.example/api/projects/proj-multi/clips/clip-1/original",
    });
    expect(String(bundle.deliverables.srt?.content)).toContain("Hello world");
    expect(String(bundle.deliverables.vtt?.content)).toContain("WEBVTT");
    expect(exportPosts).toHaveLength(1);

    // Pre-validation: text-only clip (0 cues) requesting ["h264", "srt"] must fail BEFORE starting any /api/exports job
    const textOnlyProj = {
      id: "proj-text-only",
      name: "Title Card",
      fps: 30,
      clips: [
        {
          id: "clip-text",
          name: "title.mp4",
          hasOriginal: true,
          duration: 5,
          srcWidth: 1920,
          srcHeight: 1080,
          cues: [],
          texts: [{ id: "t1", text: "Chapter 1", start: 0, end: 3, x: 0.5, y: 0.5 }],
        },
      ],
    };
    const postsBeforeFail = exportPosts.length;
    await expect(
      captionsTools.handlers.captions_export!(
        { project: "proj-text-only", formats: ["h264", "srt"] },
        {
          ...ctx,
          json: async <T>(url: string, method = "GET", body?: unknown): Promise<T> => {
            if (url === "/api/exports" && method === "POST") {
              exportPosts.push(body as Record<string, unknown>);
              return { id: "should-not-start", kind: "burn", filename: "x.mp4", status: "queued", progress: 0 } as unknown as T;
            }
            return textOnlyProj as unknown as T;
          },
        },
      ),
    ).rejects.toThrow(/no caption cues to export as SRT/i);
    expect(exportPosts).toHaveLength(postsBeforeFail);
  });
});

