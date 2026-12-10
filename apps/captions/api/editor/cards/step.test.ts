import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CARDS_ALPHA_KIND, CARDS_DRAW_KIND, EDITOR_HINT, type CardsDraw } from "../../../contracts/devices";
import { EDIT_FEEDBACK_MAX, type Edit, type Sentence, type Timeline } from "../../../contracts/editor";
import type { AnimationStyle, EditingStyle } from "../../../contracts/editor-styles";
import { ffmpegCommand } from "../../ffmpeg-runtime";

// The card step from end to end, on the real routes: the person's AI is their own Anthropic key (the requests are
// caught where they leave the server, so each one is counted and read), and the Mac is a stand-in that speaks the
// device contract: it asks for nothing on a clock; its long poll lists the kind it draws, and it claims only when the
// poll is answered with the hint (then: read the cards, send a clip and three stills a card, done or fail).

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-cards-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-cards-test-secret";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_BASE_URL;

const { createUser, setOff } = await import("../../users");
const app = (await import("../../boot")).default;
// A loaded plug-in that replaces /api/editor answers the root itself, so these tests (which drive the built-in root) run only without one.
const rootReplaced = (await import("../../lib/plugin")).pluginReplaces("/api/editor");
const { pairDevice, devicesSaved, deviceOf, noteMachine, revokeDevice, touchDevice } = await import("../../lib/devices");
const { streamMacClaude } = await import("../../lib/mac-claude");
const { blobs, libraryDb } = await import("../../library/db");
const { enqueueJob } = await import("../../library/jobs");
const { saveMyKey } = await import("../../my-keys");
const { addPicture, animationStyles } = await import("../animation-styles");
const { change } = await import("../styles");
const { mediaPaths } = await import("../media");
const { runSteps } = await import("../post");
const voice = (await import("../../../editor-steps/voice/plugin")).default.editor!.steps![0]!;
const { faceRanges } = await import("../../../editor-steps/face-refine/plugin");
const { localFiles, renderPreview } = await import("../preview");
const { addFeedback, editDir, readDraft, readEdit, saveDraft, saveEdit, saveStep } = await import("../store");
const { emptyTracks } = await import("../timeline");
const { tick } = await import("../worker");
const { CARD_TEXT_MAX, cardClipFile, cardFile, cardScriptFile, clearCards, ERROR_MAX, MAX_CALLS, MAX_CARDS, MAX_DRAWS, SCRIPT_MAX, notesKeyOf, readCardCues, readCards, saveCards, sheetFile } = await import("./state");
const { anchorOf, cardWindow, placeCards } = await import("./place");
const { fixPrompt, parsePlan, parseScript } = await import("./prompts");
const { cardsDraw, scriptThrew, scriptTimedOut } = await import("./device");
const { cardsKeepNotes, clock, LOOK_PICTURES, macStatus, MAKE_PICTURES, resetCardsForReplan, serverDraw, SHEET_MAX_BYTES, SHEET_MAX_SIDE, syncCardsAfterCut } = await import("./step");

const cookies: Record<string, string> = {};
async function login(username: string) {
  setOff(createUser(username, "password1", { role: "user" }), []);
  const res = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}
const call = (user: string, method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { cookie: cookies[user]!, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const json = async <T = any>(r: Response | Promise<Response>): Promise<T> => (await r).json() as Promise<T>;
const ffprobe = (file: string, ...args: string[]) => execFileSync(ffmpegCommand().replace(/ffmpeg$/, "ffprobe"), ["-v", "error", ...args, file], { encoding: "utf8" }).trim();
/** One grey frame of `file` as raw bytes. */
const frame = (file: string, n: number) => execFileSync(ffmpegCommand(), ["-v", "error", "-i", file, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
/** One colour all over (a card clip here is), which a picture of the take never is. */
const uniform = (b: Buffer) => new Set(b).size <= 3;

/* ---- the person's AI: the requests that leave for the Anthropic API, each answered from a list ---- */

interface Asked {
  system: string;
  text: string;
  images: string[];
  keys: string[];
}
let asked: Asked[] = [];
/** What the AI answers, in order; a function is called when its request arrives (a test stops the edit there). */
let answers: (string | (() => Promise<string>))[] = [];
beforeEach(() => {
  asked = [];
  answers = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    if (!String(url).endsWith("/v1/messages")) throw new Error(`An unexpected request left the server: ${String(url)}`);
    const body = JSON.parse(init!.body as string) as { system: string; messages: { content: string | { type: string; text?: string; source?: { data: string } }[] }[] };
    const content = body.messages[0]!.content;
    asked.push({
      system: body.system,
      text: typeof content === "string" ? content : content.filter((c) => c.type === "text").map((c) => c.text).join("\n"),
      images: typeof content === "string" ? [] : content.filter((c) => c.type === "image").map((c) => c.source!.data),
      keys: Object.keys(body).sort(),
    });
    const next = answers.shift();
    if (next === undefined) throw new Error("The step asked the AI one time more than this test allows");
    const text = typeof next === "function" ? await next() : next;
    return new Response(JSON.stringify({ content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  clock.now = () => Date.now();
});

const SCRIPT = `function kitFrame(t, card) { const s = document.getElementById("stage"); s.style.background = "#c00"; s.textContent = card.text; }`;
const PLAN = JSON.stringify({ cards: [{ line: 2, text: "Tuck your chin" }, { line: 3, text: "Push both hands" }] });

/* ---- the Mac: a stand-in that speaks the device contract ---- */

let mac: { device: { id: string }; token: string };
let other: { device: { id: string }; token: string };
const relay = (token: string, method: string, url: string, body?: string | FormData, type = "application/json") =>
  app.request(`/api/devices/relay/editor${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(type ? { "content-type": type } : {}) }, ...(body === undefined ? {} : { body }) });
/** The Mac's long poll, as it sends it while it could draw: the kinds it would claim right now ride along. */
const LISTS = { blobs: true, editor: [CARDS_DRAW_KIND] };
const poll = (token = mac.token, body: object = LISTS) =>
  (due(), app.request("/api/devices/relay/wait", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
/** A poll nothing answers is held 25 seconds and ends empty (204), as it always has. The test's clock runs those seconds. */
async function held(token = mac.token, body: object = LISTS): Promise<number> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let status: number | undefined;
    void Promise.resolve(poll(token, body)).then((r) => (status = r.status));
    // a busy test machine needs more turns before the wait answers (300 was not always enough)
    for (let i = 0; i < 3000 && status === undefined; i++) {
      await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(1000);
    }
    return status ?? 0;
  } finally {
    vi.useRealTimers();
  }
}
/** The claim. A Mac posts it only after a hint; the tests also use it to see that nothing is left to take. */
const claim = (token = mac.token, kinds: string[] = [CARDS_DRAW_KIND]) =>
  (due(), json<{ job: { id: number; kind: string; editId: string; variant: string } | null }>(relay(token, "POST", "/claim", JSON.stringify({ kinds }))));
const red = path.join(dir, "red.png");
/** A card's upload, as the Mac sends it: `clip`, then `still` three times. */
function cardForm(seconds: number, colour = "red", transparent = false, cues?: unknown): FormData {
  const ext = transparent ? "webm" : "mp4";
  const clip = path.join(dir, `card-${colour}-${seconds}.${ext}`);
  if (!existsSync(clip)) {
    if (transparent) {
      execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${colour}@0.5:s=360x640:r=30:d=${seconds},format=rgba`, "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", "-deadline", "realtime", "-cpu-used", "8", clip]);
    } else {
      execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${colour}:s=360x640:r=30:d=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", clip]);
    }
  }
  const form = new FormData();
  form.append("clip", new File([readFileSync(clip)], `card.${ext}`, { type: transparent ? "video/webm" : "video/mp4" }));
  for (const name of ["first", "middle", "last"]) form.append("still", new File([readFileSync(red)], `${name}.png`, { type: "image/png" }));
  if (cues !== undefined) {
    form.append("cues", new File([JSON.stringify(cues)], "cues.json", { type: "application/json" }));
  }
  return form;
}
/** Plays the Mac for one draw: its poll is told a step waits, it takes the step, reads the cards, sends each one (but `skip`), then done, or fail with `fail`. */
async function drawOnMac(o: { fail?: string; skip?: string[]; colour?: string; pollBody?: { blobs?: boolean; editor?: string[] }; cuesByCard?: Record<string, unknown> } = {}): Promise<CardsDraw> {
  const told = await poll(mac.token, o.pollBody ?? LISTS);
  expect([told.status, await told.json()]).toEqual([200, EDITOR_HINT]);
  const { job } = await claim(mac.token, o.pollBody?.editor ?? [CARDS_DRAW_KIND]);
  expect(job).toMatchObject({ kind: CARDS_DRAW_KIND });
  if (!job) throw new Error("The hint led to no step");
  const sheet = await json<CardsDraw>(relay(mac.token, "GET", `/job/${job.id}/cards`, undefined, ""));
  for (const c of sheet.cards) {
    if (o.skip?.includes(c.id)) continue;
    const sent = await relay(mac.token, "POST", `/job/${job.id}/cards/${c.id}`, cardForm(c.seconds, o.colour, Boolean(c.transparent), o.cuesByCard?.[c.id]), "");
    expect(sent.status).toBe(200);
  }
  expect(await json(relay(mac.token, "POST", `/job/${job.id}/${o.fail ? "fail" : "done"}`, JSON.stringify(o.fail ? { error: o.fail } : {})))).toMatchObject({ ok: true });
  return sheet;
}

/* ---- the edit: four lines, 30 frames a second ---- */

const sentences: Sentence[] = ["Here is the thing about rolling.", "First, tuck your chin all the way.", "Then push with both hands.", "Follow for the next one."].map((text, k) => ({
  n: k + 1, src: "ver_a", text, s: k * 3, e: k * 3 + 2.8, w0: 0, w1: 4,
}));
const lines = sentences.map((s) => ({ id: `L${s.n}`, text: s.text, takes: [{ first: s.n, last: s.n, score: 0.9 }] }));
const plan = (ids = lines.map((l) => l.id)) => ({ lines, plans: [{ name: "v1", title: "Version 1", lines: ids.map((id) => ({ line: id, take: lines.find((l) => l.id === id)!.takes[0]! })) }], notes: [] });
/** Shots of 3, 4, 2 and 3 seconds, one a line, with two B-roll cutaways: one over the first line, one where the second line's card will go. */
function timeline(order = ["L1", "L2", "L3", "L4"]): Timeline {
  const len: Record<string, number> = { L1: 90, L2: 120, L3: 60, L4: 90 };
  const t: Timeline = {
    name: "Rolling v1", fps: 30, width: 360, height: 640,
    sources: { ver_a: { versionId: "ver_a", name: "Take", fps: 30, tc: 0, dur: 360, w: 360, h: 640 }, ver_b: { versionId: "ver_b", name: "Cover", fps: 30, tc: 0, dur: 360, w: 360, h: 640 } },
    tracks: emptyTracks(),
    markers: [],
  };
  let rec = 0;
  for (const [k, id] of order.entries()) {
    t.tracks.V1.items.push({ src: "ver_a", in: k * 90, len: len[id]!, rec, link: `c${k + 1}` });
    t.tracks.A1.items.push({ src: "ver_a", in: k * 90, len: len[id]!, rec, link: `c${k + 1}` });
    t.markers.push({ rec, name: id, color: "BLUE", note: "" });
    rec += len[id]!;
  }
  if (order[0] === "L1") t.tracks.V2.items = [{ src: "ver_b", in: 0, len: 40, rec: 46 }, { src: "ver_b", in: 60, len: 40, rec: 150 }];
  return t;
}

let anim: AnimationStyle;
let style: EditingStyle;
const jobs = (editId: string) => libraryDb().prepare("SELECT kind, state, error FROM edit_jobs WHERE edit_id = ? ORDER BY id").all(editId) as { kind: string; state: string; error: string | null }[];
const jobOf = (editId: string, kind: string) => jobs(editId).find((j) => j.kind === kind);
/**
 * The server's worker, one step: a step that waits (a card step with its draw out looks again in 10 seconds) is due
 * now, and so are a later step's waits. The time itself stays the real one, as a Mac's lease runs on it.
 */
const due = () => void libraryDb().prepare("UPDATE edit_jobs SET run_after = 0 WHERE state = 'queued'").run();
const step = () => (due(), tick());
/** Runs the worker until nothing of the edit is queued or running. */
async function drain(id: string) {
  for (let i = 0; i < 400 && jobs(id).some((j) => j.state === "queued" || j.state === "running"); i++) {
    await step();
    await new Promise((r) => setTimeout(r, 50));
  }
}
/** The worker has one queue for every edit: what other edits of these tests left waiting is stopped, so the next step is this edit's. */
const only = (id: string) => void libraryDb().prepare("UPDATE edit_jobs SET state = 'failed', lease_until = NULL, error = 'Stopped' WHERE edit_id != ? AND state IN ('queued', 'running')").run(id);
/** A new edit with a draft, its B-roll step queued: what the chain has when the cards' turn comes. */
async function newEdit(user = "maker", withStyle: string | null = style.id): Promise<string> {
  const { id } = await json<{ id: string }>(call(user, "POST", "/api/editor", { name: "Rolling", sources: ["ver_a"], ...(withStyle ? { style: withStyle } : {}) }));
  await saveStep(id, "analysis", { sentences, notes: [] });
  await saveStep(id, "plan", plan());
  await saveDraft(id, "v1", { timeline: timeline(), notes: [] });
  enqueueJob(libraryDb(), user, `${id}:v1`, "broll", user, true, "edit_jobs");
  return id;
}
/** Runs the B-roll step and the cards step's first wake. */
async function toCards(id: string) {
  only(id);
  await step();
  expect(jobOf(id, "broll")).toMatchObject({ state: "done" });
  await step();
}
const cardsOnCut = (id: string) => readDraft(id, "v1")!.timeline.tracks.V2.items.filter((i) => i.src.startsWith("card-"));
const view = (id: string, user = "maker") => json<Edit>(call(user, "GET", `/api/editor/${id}`));

beforeAll(async () => {
  for (const u of ["maker", "nomac", "other"]) await login(u);
  for (const u of ["maker", "nomac"]) saveMyKey(u, "ANTHROPIC_API_KEY", "test-key-of-the-account");
  const take = path.join(dir, "take.mp4");
  const cover = path.join(dir, "cover.mp4");
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=12:size=360x640:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", take]);
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=duration=12:size=360x640:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", cover]);
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=540x960", "-frames:v", "1", red]);
  const d = libraryDb();
  for (const u of ["maker", "nomac"]) {
    const ids = u === "maker" ? ["a", "b"] : ["n"];
    d.exec(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_${u}', '${u}', 'A', 'local', '{"upload":"all"}', 0);`);
    for (const k of ids) {
      d.exec(`
        INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_${k}', 'lib_${u}', 'video', 'Take ${k}', '${u}', 0);
        INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, state, created_by, created_at)
          VALUES ('ver_${k}', 'ast_${k}', 1, 'libraries/lib_${u}/v/ver_${k}/source', 1, 'sha-${k}', 'video/mp4', 'ready', '${u}', 0);
      `);
      const copy = path.join(dir, `copy-${k}.mp4`);
      execFileSync("cp", [k === "b" ? cover : take, copy]);
      await blobs.put(`libraries/lib_${u}/v/ver_${k}/source`, copy);
    }
  }
  mac = pairDevice("maker", "Studio Mac");
  other = pairDevice("other", "Other Mac");
  anim = await json<AnimationStyle>(call("maker", "POST", "/api/editor/animation-styles", { name: "Bold red", brief: "Big white words on deep red. Nothing bounces." }));
  style = await json<EditingStyle>(call("maker", "POST", "/api/editor/styles", { name: "With cards", animation: anim.id }));
  // the Mac is on: its first long poll lists the kind it draws. Nothing waits, so the poll is held and ends empty.
  expect(deviceOf(mac.device.id)?.kinds ?? []).toEqual([]);
  expect(await held()).toBe(204);
  expect(deviceOf(mac.device.id)?.kinds).toEqual([CARDS_DRAW_KIND]);
}, 120_000);
afterAll(async () => {
  await devicesSaved();
  await new Promise((r) => setTimeout(r, 300)); // an answer's usage is written after it: let the last one land before its folder goes
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(rootReplaced)("an edit with no animation style", () => {
  it("gets the job rows and the cut it always got: no cards step, no card file, the draft untouched, no AI call", async () => {
    const plain = await json<EditingStyle>(call("maker", "POST", "/api/editor/styles", { name: "Plain" }));
    const id = await newEdit("maker", plain.id);
    const before = readFileSync(path.join(editDir(id), "drafts", "v1.json"), "utf8");
    only(id);
    await drain(id);
    expect(jobs(id)).toEqual(["broll", "post", "preview", "file"].map((kind) => ({ kind, state: "done", error: null })));
    expect(readFileSync(path.join(editDir(id), "drafts", "v1.json"), "utf8")).toBe(before);
    expect(readdirSync(path.join(editDir(id), "drafts"))).toEqual(["v1.json"]); // never saved again
    expect(existsSync(path.join(editDir(id), "cards"))).toBe(false);
    expect(await view(id)).not.toHaveProperty("cards");
    expect(asked).toEqual([]);
    expect(await claim()).toEqual({ job: null });
  }, 120_000);
});

describe.skipIf(rootReplaced)("the card step", () => {
  let id: string;

  it("plans, makes, has the Mac draw, looks once, and lays the cards where the plan put them", async () => {
    id = await newEdit();
    answers = [PLAN, "```js\n" + SCRIPT + "\n```", "OK"];
    await toCards(id);

    // 1. the plan: the lines as spoken, the ones a card fits over marked, the brief in the person's words
    // 2. the make call: no picture in the style yet, so it is asked in words alone
    expect(asked).toHaveLength(2);
    expect(asked[0]!.text).toBe(
      "The look, in the author's own words:\nBig white words on deep red. Nothing bounces.\n\nThe lines (a line marked * can carry a card, in the words it allows):\n1* (4 words at most) Here is the thing about rolling.\n2* (7 words at most) First, tuck your chin all the way.\n3* (3 words at most) Then push with both hands.\n4 Follow for the next one.",
    );
    expect(asked[1]!.images).toEqual([]);
    expect(asked[1]!.text).toContain('c1 (2.4 s): "Tuck your chin" over the line "First, tuck your chin all the way."');
    expect(asked[1]!.text).toContain('c2 (1.2 s): "Push both hands" over the line "Then push with both hands."');
    expect(asked[1]!.text).toContain("The frame: 360 by 640 pixels, 30 frames a second.");
    expect(asked[1]!.system).toContain("kitFrame(t, card)");

    // 3. the draw: a step only a Mac of the account takes; the cards step waits for it
    expect(jobs(id).slice(1)).toEqual([{ kind: "cards", state: "queued", error: null }, { kind: CARDS_DRAW_KIND, state: "queued", error: null }]);
    expect((await claim(other.token)).job).toBeNull();
    const sheet = await drawOnMac();
    expect(sheet).toEqual({
      width: 360, height: 640, fps: 30, script: SCRIPT,
      cards: [
        { id: "c1", seconds: 2.4, content: { id: "c1", text: "Tuck your chin", line: "First, tuck your chin all the way.", seconds: 2.4, width: 360, height: 640, fps: 30, words: [], audio: expect.objectContaining({ fps: 30, rms: expect.any(Array), bass: expect.any(Array), beats: expect.any(Array) }) } },
        { id: "c2", seconds: 1.2, content: { id: "c2", text: "Push both hands", line: "Then push with both hands.", seconds: 1.2, width: 360, height: 640, fps: 30, words: [], audio: expect.objectContaining({ fps: 30, rms: expect.any(Array), bass: expect.any(Array), beats: expect.any(Array) }) } },
      ],
    });

    // 4. the look: one sheet of the stills, the script, and the answer OK; then the cards go on the cut
    await step();
    expect(asked).toHaveLength(3);
    expect(asked[2]!.images).toHaveLength(1);
    expect(asked[2]!.text).toContain("The first picture is the sheet: one card in each column");
    expect(asked[2]!.text.endsWith(`The script:\n${SCRIPT}`)).toBe(true);
    // each of the three is a question and nothing more (answer-only.test.ts has every route)
    for (const a of asked) expect(a.keys).toEqual(["max_tokens", "messages", "model", "output_config", "system"]);
    // the installed packs' card text (the app's own basics pack is one) is in the plan, as the script step has its own, and in no other call
    const packs = "Instructions from packs the author installed for the animated cards.";
    expect(asked[0]!.system).toContain(packs);
    expect(asked[0]!.system).toContain("One idea per card");
    for (const a of asked.slice(1)) expect(`${a.system}\n${a.text}`).not.toContain("Instructions from packs");
    expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
    expect(jobOf(id, CARDS_DRAW_KIND)).toBeUndefined();
    expect(jobOf(id, "post")).toMatchObject({ state: "queued" }); // and the chain goes on as it does after the B-roll

    // 5. where: over its line's first shot, ending on his cut; the cutaway that lay there is gone, the other stays
    const tl = readDraft(id, "v1")!.timeline;
    expect(tl.tracks.V2.items).toEqual([
      { src: "ver_b", in: 0, len: 40, rec: 46 },
      { src: "card-c1", in: 0, len: 72, rec: 138 },
      { src: "card-c2", in: 0, len: 36, rec: 234 },
    ]);
    expect(tl.sources["card-c1"]).toEqual({ versionId: "card-c1", name: "Card 1", fps: 30, tc: 0, dur: 72, w: 360, h: 640, file: "cards/v1/c1.mp4", sound: false, rev: 1 });
    expect(tl.tracks.V1.items).toEqual(timeline().tracks.V1.items); // his own track is not touched
    expect(readCards(id, "v1")).toMatchObject({ calls: 3, draws: 1, drawn: ["c1", "c2"], done: true });
    expect((await view(id)).cards).toEqual({ v1: { cards: [{ id: "c1", text: "Tuck your chin", liked: false }, { id: "c2", text: "Push both hands", liked: false }] } });

    // the preview shows the card there and his take everywhere else, and his voice runs on under it
    const out = path.join(dir, "with-cards.mp4");
    await renderPreview(tl, await localFiles(tl, id), out);
    expect(Number(ffprobe(out, "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"))).toBe(360);
    expect([137, 138, 209, 210, 233, 234, 269, 270].map((n) => uniform(frame(out, n)))).toEqual([false, true, true, false, false, true, true, false]);
    expect(Number(ffprobe(out, "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0"))).toBeCloseTo(12, 0);
  }, 120_000);

  it("a post-processing step gets a cut with cards and leaves the cards alone", async () => {
    const tl = readDraft(id, "v1")!.timeline;
    // what the post step hands every step: the footage's files (a card is the edit's own clip, and not footage)
    const base = await localFiles(tl);
    expect(Object.keys(base).sort()).toEqual(["ver_a", "ver_b"]);
    const out = await runSteps([{ id: "voice", values: { noise: "light" } }], [voice], { edit: { id, name: "Rolling", createdBy: "maker" }, variant: "v1", timeline: tl, base, workRoot: path.join(dir, "post"), signal: new AbortController().signal });
    expect(Object.keys(out.files)).toEqual(["ver_a"]); // his voice, cleaned; nothing made of a card
    expect(out.notes).toEqual([]);
    // face refinement works on his picture where the cut shows it: not under a card, and never on a card's clip
    expect(Object.keys(faceRanges(tl))).toEqual(["ver_a"]);
  }, 60_000);

  it("the rest of the chain takes a cut with cards: post-processing, the preview and its filing all finish", async () => {
    await drain(id);
    expect(jobs(id)).toEqual(["broll", "cards", "post", "preview", "critique", "file"].map((kind) => ({ kind, state: "done", error: null })));
    expect((await view(id)).previews.v1).toBeDefined();
  }, 120_000);

  it("the script is the edit's own file and goes to the Mac alone: no answer to a signed-in page carries it", async () => {
    expect(readFileSync(path.join(editDir(id), "cards", "v1", "script.txt"), "utf8")).toBe(SCRIPT);
    for (const url of [`/api/editor/${id}`, `/api/editor/${id}/drafts/v1`, `/api/editor/${id}/sentences`, `/api/editor/${id}/drafts/v1/export?format=otio`, `/api/editor/${id}/drafts/v1/export?format=fcpxml`, `/api/editor/${id}/drafts/v1/export`, `/api/editor/${id}/cards/v1/c1/still`, "/api/editor", "/api/editor/animation-styles"]) {
      const got = await call("maker", "GET", url);
      expect(got.status, url).toBe(200);
      expect(Buffer.from(await got.arrayBuffer()).toString("latin1"), url).not.toContain("kitFrame");
    }
    for (const url of [`/api/editor/${id}/cards/v1/script`, `/api/editor/${id}/cards/v1/script.txt`, `/api/editor/${id}/cards/v1`]) expect((await call("maker", "GET", url)).status).toBe(404);
  });

  it("the export names the card's clip: a path in the edit's folder, and inside the zip", async () => {
    const otio = await call("maker", "GET", `/api/editor/${id}/drafts/v1/export?format=otio`);
    expect(otio.status).toBe(200);
    const text = JSON.stringify(await otio.json());
    expect(text).toContain(JSON.stringify(path.join(editDir(id), "cards", "v1", "c1.mp4")).slice(1, -1));
    // the B-roll clip has a path too: it is not one of the edit's own sources, and an export with B-roll failed before
    expect(text).toContain("Take b.mp4");
    // the zip carries the clips themselves, and its timelines name them beside the timeline
    const zip = Buffer.from(await (await call("maker", "GET", `/api/editor/${id}/drafts/v1/export`)).arrayBuffer()).toString("latin1");
    for (const f of ["Rolling v1/Rolling v1.otio", "Rolling v1/media/card-c1.mp4", "Rolling v1/media/card-c2.mp4"]) expect(zip).toContain(f);
    const tl = readDraft(id, "v1")!.timeline;
    const m = await mediaPaths(readEdit(id)!, Object.keys(tl.sources), tl.sources, true);
    expect(m.files["card-c1"]).toBe("media/card-c1.mp4");
    expect(m.own.map((o) => o.name)).toEqual(["card-c1.mp4", "card-c2.mp4"]);
  });

  it("a version cut again places its cards where the lines are now, with no AI call and no draw", async () => {
    // the script table moved line 3 before line 2 and dropped the cutaways: a new draft, then the chain's B-roll and cards
    await saveStep(id, "plan", plan(["L1", "L3", "L2", "L4"]));
    await saveDraft(id, "v1", { timeline: timeline(["L1", "L3", "L2", "L4"]), notes: [] });
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "broll", "maker", true, "edit_jobs");
    await toCards(id);
    expect(asked).toEqual([]);
    expect(await claim()).toEqual({ job: null });
    expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
    // line 3 is now at 90..150, line 2 at 150..270
    expect(cardsOnCut(id)).toEqual([{ src: "card-c2", in: 0, len: 36, rec: 114 }, { src: "card-c1", in: 0, len: 72, rec: 198 }]);
    expect(readCards(id, "v1")).toMatchObject({ calls: 3, draws: 1 });

    // a cut that no longer has line 2 leaves its card off, and says so
    await saveStep(id, "plan", plan(["L1", "L3", "L4"]));
    await saveDraft(id, "v1", { timeline: timeline(["L1", "L3", "L4"]), notes: [] });
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "broll", "maker", true, "edit_jobs");
    await toCards(id);
    expect(cardsOnCut(id).map((i) => i.src)).toEqual(["card-c2"]);
    expect((await view(id)).cards!.v1!.note).toBe("Cards: no room for “Tuck your chin” in this cut");
    expect(asked).toEqual([]);
    await call("maker", "POST", `/api/editor/${id}/stop`);
  });

  it("👍 puts the card's still in the style's Made & liked, once, and only its maker can", async () => {
    const still = await call("maker", "GET", `/api/editor/${id}/cards/v1/c2/still`);
    expect(still.headers.get("content-type")).toBe("image/png");
    expect((await call("other", "GET", `/api/editor/${id}/cards/v1/c2/still`)).status).toBe(404);
    expect((await call("other", "POST", `/api/editor/${id}/cards/v1/c2/like`)).status).toBe(404);
    expect((await call("maker", "POST", `/api/editor/${id}/cards/v1/c9/like`)).status).toBe(404);
    expect(animationStyles("maker")[0]!.pictures).toEqual([]);

    const liked = await json<Edit>(call("maker", "POST", `/api/editor/${id}/cards/v1/c2/like`));
    expect(liked.cards!.v1!.cards.map((c) => [c.id, c.liked])).toEqual([["c1", false], ["c2", true]]);
    await call("maker", "POST", `/api/editor/${id}/cards/v1/c2/like`);
    const pictures = animationStyles("maker")[0]!.pictures;
    expect(pictures.map((p) => p.kind)).toEqual(["made"]);
    // and the next edit's make call is shown it
    const next = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(next);
    expect(asked[1]!.images).toHaveLength(1);
    expect(asked[1]!.text).toContain("Picture 1: stills of cards the author liked in earlier videos. They show the look, not the words.");
    await call("maker", "POST", `/api/editor/${next}/stop`);
  });

  it("Make cards again clears them and makes them from nothing: three calls and a draw more", async () => {
    await saveStep(id, "plan", plan());
    await saveDraft(id, "v1", { timeline: timeline(), notes: [] });
    expect((await call("other", "POST", `/api/editor/${id}/cards/v1/again`)).status).toBe(404);
    expect((await call("maker", "POST", `/api/editor/${id}/cards/v1/again`)).status).toBe(200);
    expect(readCards(id, "v1")).toBeNull();
    expect(existsSync(path.join(editDir(id), "cards", "v1"))).toBe(false);
    expect((await call("maker", "POST", `/api/editor/${id}/cards/v1/again`)).status).toBe(409); // it is being made
    answers = [PLAN, SCRIPT, "OK"];
    await toCards(id);
    await drawOnMac();
    await step();
    expect(asked).toHaveLength(3);
    expect(cardsOnCut(id).map((i) => i.rec)).toEqual([138, 234]);
    expect(readCards(id, "v1")).toMatchObject({ calls: 3, draws: 1, liked: [] });
    await call("maker", "POST", `/api/editor/${id}/stop`);
  });

  it("a look that corrects the script has it drawn once more, and never a third time", async () => {
    const e = await newEdit();
    const fixed = `${SCRIPT}\n// bigger words`;
    answers = [PLAN, SCRIPT, fixed];
    await toCards(e);
    expect((await drawOnMac()).script).toBe(SCRIPT);
    await step(); // the look: a corrected script, so a second draw is asked for
    expect(jobOf(e, "cards")).toMatchObject({ state: "queued" });
    expect((await drawOnMac({ colour: "blue" })).script).toBe(fixed);
    await step(); // the second draw is in: no second look
    expect(asked).toHaveLength(3);
    expect(readCards(e, "v1")).toMatchObject({ calls: 3, draws: 2, done: true });
    expect(await claim()).toEqual({ job: null });
    // the clips on the cut are the second draw's
    expect(readFileSync(path.join(editDir(e), "cards", "v1", "c1.mp4")).equals(readFileSync(path.join(dir, "card-blue-2.4.mp4")))).toBe(true);
    expect(cardsOnCut(e)).toHaveLength(2);
  });

  it("a corrected script that is not drawn leaves the first draw's cards on the cut", async () => {
    const e = await newEdit();
    answers = [PLAN, SCRIPT, `${SCRIPT}\n// other`];
    await toCards(e);
    await drawOnMac();
    await step();
    for (let attempt = 1; attempt <= 3; attempt++) await drawOnMac({ fail: "Card 1 of 2 drew nothing.", skip: ["c1"], colour: "blue" });
    await step();
    expect(cardsOnCut(e)).toHaveLength(2);
    expect(readFileSync(path.join(editDir(e), "cards", "v1", "c2.mp4")).equals(readFileSync(path.join(dir, "card-red-1.2.mp4")))).toBe(true);
    expect((await view(e)).cards!.v1!.note).toBe("Cards: the corrected cards were not drawn (Card 1 of 2 drew nothing.)");
  });
});

describe.skipIf(rootReplaced)("a script that throws on the Mac", () => {
  // the Mac's own words for it (CardJobs.swift cardFailure), as a real run had them
  const THREW = "Card 1 of 2 has a script that failed (TypeError: null is not an object (evaluating 'canvas.getContext')). Card 2 of 2 has a script that failed (TypeError: null is not an object (evaluating 'canvas.getContext')).";
  const BROKEN = `const canvas = document.querySelector("canvas");\nfunction kitFrame(t, card) { canvas.getContext("2d"); }`;
  const FIXED = `function kitFrame(t, card) { const s = document.getElementById("stage"); s.style.background = "#00c"; s.textContent = card.text; }`;
  /** The Mac draws the script and every card throws: it sends no card and fails the step in its words. */
  const throws = () => drawOnMac({ fail: THREW, skip: ["c1", "c2"] });

  it("is not drawn again: one fix call carries the Mac's words, the fix is drawn once, the cards go on, and the look comes after", async () => {
    const e = await newEdit();
    answers = [PLAN, BROKEN, FIXED, "OK"];
    await toCards(e);
    expect((await throws()).script).toBe(BROKEN);
    // at once: no try again for a Mac to take, even with the queue's wait over
    expect(jobOf(e, CARDS_DRAW_KIND)).toEqual({ kind: CARDS_DRAW_KIND, state: "failed", error: THREW });
    expect(await claim()).toEqual({ job: null });

    await step(); // the fix: words alone, the make call's stage and frame, the script and the Mac's sentence
    expect(asked).toHaveLength(3);
    const fix = asked[2]!;
    expect(fix.images).toEqual([]);
    expect(fix.keys).toEqual(["max_tokens", "messages", "model", "output_config", "system"]);
    expect(fix.system).toContain("The script threw an error while drawing");
    expect(fix.system).toContain('the id "stage", a <div> (not a canvas');
    expect(fix.system).toContain("Answer with the script only");
    expect(fix.text).toContain("The look, in the author's own words:\nBig white words on deep red. Nothing bounces.");
    expect(fix.text).toContain('c1 (2.4 s): "Tuck your chin" over the line "First, tuck your chin all the way."');
    expect(fix.text.endsWith(`The script:\n${BROKEN}\n\nWhat the Mac said:\n${THREW}`)).toBe(true);
    expect(`${fix.system}\n${fix.text}`).not.toContain("Instructions from packs");

    expect((await drawOnMac({ colour: "blue" })).script).toBe(FIXED);
    await step(); // the look, once, on the fixed cards
    expect(asked).toHaveLength(4);
    expect(asked[3]!.text).toContain("The first picture is the sheet");
    expect(asked[3]!.text.endsWith(`The script:\n${FIXED}`)).toBe(true);
    expect(jobOf(e, "cards")).toMatchObject({ state: "done" });
    expect(jobOf(e, CARDS_DRAW_KIND)).toBeUndefined();
    expect(jobOf(e, "post")).toMatchObject({ state: "queued" });
    expect(cardsOnCut(e).map((i) => i.src)).toEqual(["card-c1", "card-c2"]);
    expect(readFileSync(path.join(editDir(e), "cards", "v1", "c1.mp4")).equals(readFileSync(path.join(dir, "card-blue-2.4.mp4")))).toBe(true);
    expect(readCards(e, "v1")).toMatchObject({ calls: 4, draws: 2, fixed: true, done: true });
    expect(readCards(e, "v1")).not.toHaveProperty("note");
    expect((await view(e)).cards!.v1!.cards).toHaveLength(2);
    await call("maker", "POST", `/api/editor/${e}/stop`);
  });

  it("a fix that throws too: no cards, the Mac's words as the note, and no third draw", async () => {
    const e = await newEdit();
    answers = [PLAN, BROKEN, FIXED];
    await toCards(e);
    await throws();
    await step();
    expect((await throws()).script).toBe(FIXED);
    expect(await claim()).toEqual({ job: null });
    await step();
    expect(asked).toHaveLength(3); // no look at a draw that failed, and no second fix
    expect(await claim()).toEqual({ job: null });
    expect(jobOf(e, CARDS_DRAW_KIND)).toBeUndefined();
    expect(jobOf(e, "cards")).toMatchObject({ state: "done" });
    expect(jobOf(e, "post")).toMatchObject({ state: "queued" });
    expect((await view(e)).cards).toEqual({ v1: { cards: [], note: `Cards: ${THREW}` } });
    expect(readCards(e, "v1")).toMatchObject({ calls: 3, draws: 2, done: true });
    expect(cardsOnCut(e)).toEqual([]);
    await call("maker", "POST", `/api/editor/${e}/stop`);
  });

  it("a fix whose draw fails for another reason is tried again as any draw is, and keeps the cards it sent", async () => {
    const e = await newEdit();
    answers = [PLAN, BROKEN, FIXED];
    await toCards(e);
    await throws();
    await step();
    for (let attempt = 1; attempt <= 3; attempt++) await drawOnMac({ fail: "Card 2 of 2 could not be made into a clip (writer).", skip: ["c2"], colour: "blue" });
    expect(jobOf(e, CARDS_DRAW_KIND)).toMatchObject({ state: "failed" });
    await step();
    expect(asked).toHaveLength(3); // a draw that failed is not looked at
    expect(cardsOnCut(e).map((i) => i.src)).toEqual(["card-c1"]);
    expect(readFileSync(path.join(editDir(e), "cards", "v1", "c1.mp4")).equals(readFileSync(path.join(dir, "card-blue-2.4.mp4")))).toBe(true);
    expect((await view(e)).cards).toEqual({ v1: { cards: [{ id: "c1", text: "Tuck your chin", liked: false }], note: "Cards: Card 2 of 2 could not be made into a clip (writer)." } });
    expect(readCards(e, "v1")).toMatchObject({ calls: 3, draws: 2, done: true });
    await call("maker", "POST", `/api/editor/${e}/stop`);
  });

  it("a fix that gives the same script back, or no script: nothing is drawn, and the version goes on with the Mac's words", async () => {
    for (const reply of [BROKEN, "```js\n" + BROKEN + "\n```", "I can't see what is wrong."]) {
      const e = await newEdit();
      asked = [];
      answers = [PLAN, BROKEN, reply];
      await toCards(e);
      await throws();
      await step();
      expect(asked, reply).toHaveLength(3);
      expect(await claim()).toEqual({ job: null });
      expect(jobOf(e, CARDS_DRAW_KIND)).toBeUndefined();
      expect(jobOf(e, "post")).toMatchObject({ state: "queued" });
      expect((await view(e)).cards).toEqual({ v1: { cards: [], note: `Cards: ${THREW}` } });
      expect(readCards(e, "v1")).toMatchObject({ calls: 3, draws: 1, done: true });
      await call("maker", "POST", `/api/editor/${e}/stop`);
    }
  });

  it("stopped while the fix is asked, then run again: no second fix call, the Mac's words as the note", async () => {
    const e = await newEdit();
    answers = [PLAN, BROKEN, async () => {
      await call("maker", "POST", `/api/editor/${e}/stop`);
      throw new Error("The request was stopped");
    }];
    await toCards(e);
    await throws();
    await step();
    expect(asked).toHaveLength(3);
    expect(jobOf(e, "cards")).toMatchObject({ state: "failed", error: "Stopped" });
    expect(readCards(e, "v1")).toMatchObject({ calls: 3, draws: 1, fixed: true, threw: THREW });
    const cards = libraryDb().prepare("SELECT id FROM edit_jobs WHERE edit_id = ? AND kind = 'cards'").get(e) as { id: number };
    expect((await call("maker", "POST", `/api/editor/${e}/jobs/${cards.id}/retry`)).status).toBe(200); // the edit page's Retry
    only(e);
    await step();
    expect(asked).toHaveLength(3);
    expect(await claim()).toEqual({ job: null });
    expect((await view(e)).cards).toEqual({ v1: { cards: [], note: `Cards: ${THREW}` } });
    await call("maker", "POST", `/api/editor/${e}/stop`);
  });

  it("the fourth call is a fixed version's alone: one stopped during its make call and run again keeps today's three", async () => {
    const e = await newEdit();
    answers = [PLAN, async () => {
      await call("maker", "POST", `/api/editor/${e}/stop`);
      throw new Error("The request was stopped");
    }];
    await toCards(e);
    const cards = libraryDb().prepare("SELECT id FROM edit_jobs WHERE edit_id = ? AND kind = 'cards'").get(e) as { id: number };
    await call("maker", "POST", `/api/editor/${e}/jobs/${cards.id}/retry`);
    answers = [SCRIPT, '{"ok":true}'];
    only(e);
    await step(); // the make, again
    await drawOnMac();
    await step(); // after retry, look still runs inside the raised MAX_CALLS headroom
    expect(asked).toHaveLength(4);
    expect(readCards(e, "v1")).toMatchObject({ calls: 4, draws: 1, done: true });
    expect(readCards(e, "v1")).not.toHaveProperty("note");
    expect(cardsOnCut(e)).toHaveLength(2);
    await call("maker", "POST", `/api/editor/${e}/stop`);
  });

  it("at the cap: the plan, the make, one fix and one look call, and three draws, never more", async () => {
    const e = await newEdit();
    const better = `${FIXED}\n// bigger words`;
    answers = [PLAN, BROKEN, FIXED, better];
    await toCards(e);
    await throws();
    await step(); // the fix
    await drawOnMac();
    await step(); // the look corrects it
    expect((await drawOnMac({ colour: "blue" })).script).toBe(better);
    await step();
    expect(asked).toHaveLength(4);
    expect(MAX_CALLS).toBe(8);
    expect(readCards(e, "v1")).toMatchObject({ calls: 4, draws: 3, done: true });
    expect(MAX_DRAWS).toBe(6);
    expect(await claim()).toEqual({ job: null });
    expect(cardsOnCut(e)).toHaveLength(2);
    await call("maker", "POST", `/api/editor/${e}/stop`);
  });
});

describe.skipIf(rootReplaced)("cards never hold an edit up", () => {
  const ended = async (id: string) => {
    expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
    expect(jobOf(id, CARDS_DRAW_KIND)).toBeUndefined();
    expect(jobOf(id, "post")).toMatchObject({ state: "queued" });
    await call("maker", "POST", `/api/editor/${id}/stop`);
    return (await view(id, readEdit(id)!.createdBy)).cards?.v1;
  };

  it("no Mac of the account is on: a note, no AI call, the preview's turn; the next cut tries again", async () => {
    const prevServerDraw = serverDraw.enabled;
    serverDraw.enabled = false;
    try {
      const theirs = await json<AnimationStyle>(call("nomac", "POST", "/api/editor/animation-styles", { name: "Mine" }));
      const s = await json<EditingStyle>(call("nomac", "POST", "/api/editor/styles", { name: "With cards", animation: theirs.id }));
      const { id } = await json<{ id: string }>(call("nomac", "POST", "/api/editor", { name: "Rolling", sources: ["ver_n"], style: s.id }));
      const tl = timeline();
      tl.sources = { ver_n: { ...tl.sources.ver_a!, versionId: "ver_n" } };
      for (const t of ["V1", "A1"] as const) tl.tracks[t].items = tl.tracks[t].items.map((i) => ({ ...i, src: "ver_n" }));
      tl.tracks.V2.items = [];
      await saveStep(id, "analysis", { sentences: sentences.map((x) => ({ ...x, src: "ver_n" })), notes: [] });
      await saveStep(id, "plan", plan());
      await saveDraft(id, "v1", { timeline: tl, notes: [] });
      enqueueJob(libraryDb(), "nomac", `${id}:v1`, "broll", "nomac", true, "edit_jobs");
      await toCards(id);
      expect(asked).toEqual([]);
      expect(jobs(id).map((j) => [j.kind, j.state])).toEqual([["broll", "done"], ["cards", "done"], ["post", "queued"]]);
      expect((await view(id, "nomac")).cards).toEqual({ v1: { cards: [], note: "Cards: no Mac with the Mac app is online" } });
      expect(readCards(id, "v1")).toMatchObject({ calls: 0, done: false });
      expect(readDraft(id, "v1")!.timeline).toEqual(tl);
      await call("nomac", "POST", `/api/editor/${id}/stop`);
    } finally {
      serverDraw.enabled = prevServerDraw;
    }
  });

  it("a draw nobody takes in 10 minutes is taken back: a note, and the preview's turn", async () => {
    const id = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(id);
    expect(jobOf(id, CARDS_DRAW_KIND)).toMatchObject({ state: "queued" });
    // nine minutes on it still waits
    const asked0 = Date.now();
    clock.now = () => asked0 + 9 * 60_000;
    await step();
    expect(jobOf(id, CARDS_DRAW_KIND)).toMatchObject({ state: "queued" });
    expect(jobOf(id, "cards")).toMatchObject({ state: "queued" });
    clock.now = () => asked0 + 10 * 60_000 + 1000;
    await step();
    expect(await ended(id)).toEqual({ cards: [], note: "Cards: no Mac took the draw in 10 minutes" });
    expect(await claim()).toEqual({ job: null }); // nothing is left to take
    expect(asked).toHaveLength(2);
    expect(cardsOnCut(id)).toEqual([]);
  });

  it("a draw that fails is tried again as any device step is, with no AI call: the Mac draws every card again and the newer ones are kept", async () => {
    const id = await newEdit();
    answers = [PLAN, SCRIPT, "OK"];
    await toCards(id);
    await drawOnMac({ fail: "Card 2 of 2 could not be made into a clip (writer).", skip: ["c2"] });
    expect(jobOf(id, CARDS_DRAW_KIND)).toEqual({ kind: CARDS_DRAW_KIND, state: "queued", error: "Card 2 of 2 could not be made into a clip (writer)." });
    await step(); // the cards step still waits
    expect(jobOf(id, "cards")).toMatchObject({ state: "queued" });
    expect(asked).toHaveLength(2);
    await drawOnMac({ colour: "blue" });
    await step();
    expect(asked).toHaveLength(3); // the look, once
    expect(await ended(id)).toEqual({ cards: [{ id: "c1", text: "Tuck your chin", liked: false }, { id: "c2", text: "Push both hands", liked: false }] });
    expect(readFileSync(path.join(editDir(id), "cards", "v1", "c1.mp4")).equals(readFileSync(path.join(dir, "card-blue-2.4.mp4")))).toBe(true);
    expect(readCards(id, "v1")).toMatchObject({ calls: 3, draws: 1, done: true }); // one script was sent to be drawn
  });

  it("a draw that failed for good (three attempts): the cards that did arrive go on, with the Mac's own words", async () => {
    const id = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(id);
    for (let attempt = 1; attempt <= 3; attempt++) await drawOnMac({ fail: "Card 2 of 2 could not be made into a clip (writer).", skip: ["c2"] });
    expect(jobOf(id, CARDS_DRAW_KIND)).toMatchObject({ state: "failed" });
    expect(await claim()).toEqual({ job: null });
    await step();
    expect(await ended(id)).toEqual({ cards: [{ id: "c1", text: "Tuck your chin", liked: false }], note: "Cards: Card 2 of 2 could not be made into a clip (writer)." });
    expect(cardsOnCut(id).map((i) => i.src)).toEqual(["card-c1"]);
    expect(asked).toHaveLength(2); // a draw that failed is not looked at
    expect(readCards(id, "v1")).toMatchObject({ draws: 1, done: true });

    const none = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(none);
    for (let attempt = 1; attempt <= 3; attempt++) await drawOnMac({ fail: "Cards can't be drawn on this Mac: this macOS has no switch for link preconnect.", skip: ["c1", "c2"] });
    await step();
    expect(await ended(none)).toEqual({ cards: [], note: "Cards can't be drawn on this Mac: this macOS has no switch for link preconnect." });
    expect(cardsOnCut(none)).toEqual([]);
  });

  it("a draw over 20 minutes is taken back, and so is one whose Mac goes off while it draws", async () => {
    const id = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(id);
    expect((await claim()).job).not.toBeNull();
    const asked0 = Date.now();
    clock.now = () => asked0 + 19 * 60_000;
    await step();
    expect(jobOf(id, CARDS_DRAW_KIND)).toMatchObject({ state: "running" });
    clock.now = () => asked0 + 20 * 60_000 + 1000;
    await step();
    expect(await ended(id)).toEqual({ cards: [], note: "Cards: the draw took over 20 minutes" });

    const quiet = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(quiet);
    expect((await claim()).job).not.toBeNull();
    // 41 seconds with no word from the Mac: it counts as off, and its step goes back in the queue (engine.ts)
    const real = Date.now;
    const later = vi.spyOn(Date, "now").mockImplementation(() => real() + 41_000);
    try {
      await step();
    } finally {
      later.mockRestore();
    }
    expect(await ended(quiet)).toEqual({ cards: [], note: "Cards: no Mac with the Mac app is online" });
    expect(await claim()).toEqual({ job: null }); // the Mac is back, and there is nothing left for it to take
  });

  it("an AI answer that cannot be used ends in a note after that one call: no second ask, no draw", async () => {
    const id = await newEdit();
    answers = ["I would rather not."];
    await toCards(id);
    expect(asked).toHaveLength(1);
    expect(await ended(id)).toEqual({ cards: [], note: "Cards: the AI's answer was not a list of cards" });

    const long = await newEdit();
    asked = [];
    answers = [PLAN, `function kitFrame(t, card) {}\n${"/".repeat(SCRIPT_MAX)}`];
    await toCards(long);
    expect(asked).toHaveLength(2);
    expect(await ended(long)).toEqual({ cards: [], note: `Cards: the AI's card script is over ${SCRIPT_MAX.toLocaleString("en-US")} characters` });
    expect(existsSync(path.join(editDir(long), "cards", "v1", "script.txt"))).toBe(false);

    const none = await newEdit();
    asked = [];
    answers = ['{"cards":[]}'];
    await toCards(none);
    expect(asked).toHaveLength(1);
    expect(await ended(none)).toEqual({ cards: [], note: "Cards: the AI found no line that needs one" });
  });

  it("a style that is not the person's own reaches no AI call", async () => {
    change("maker", (f) => void (f.animation!.find((a) => a.id === anim.id)!.from = "tiny-looks"));
    try {
      const id = await newEdit();
      await toCards(id);
      expect(asked).toEqual([]);
      expect(await ended(id)).toEqual({ cards: [], note: "Cards: a style from Community makes no cards" });
    } finally {
      change("maker", (f) => void delete f.animation!.find((a) => a.id === anim.id)!.from);
    }
  });
});

describe.skipIf(rootReplaced)("how the Mac learns that a step waits", () => {
  it("a poll that lists the kind is answered with the hint when a draw waits; one that lists none is held as ever, and so is another account's", async () => {
    const id = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(id);
    expect(jobOf(id, CARDS_DRAW_KIND)).toMatchObject({ state: "queued" });
    // a Mac app from before this (its poll has no `editor`) is never sent the hint: it could not read it
    expect(await held(mac.token, { blobs: true })).toBe(204);
    expect(await held(mac.token, {})).toBe(204);
    expect(await held(mac.token, { blobs: true, editor: "cards-draw" })).toBe(204); // no list of kinds: read as none sent
    expect(deviceOf(mac.device.id)?.kinds).toEqual([CARDS_DRAW_KIND]); // and what the Mac listed before stays
    // the step is another account's: nothing for this Mac
    expect(await held(other.token)).toBe(204);
    // the hint, word for word, and the step is still there to claim: the hint took nothing
    const told = await poll();
    expect([told.status, await told.text()]).toEqual([200, '{"editor":true}']);
    expect(jobOf(id, CARDS_DRAW_KIND)).toMatchObject({ state: "queued" });
    await call("maker", "POST", `/api/editor/${id}/stop`);
    expect(await held()).toBe(204); // stopped: nothing waits
  }, 60_000);

  it("an AI request that waits for the Mac goes first, and the hint comes on the poll after it", async () => {
    const id = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(id);
    const ai = streamMacClaude("system", "user", undefined, () => {}, undefined, { provider: { instance: "claude", driver: "claude", model: "m", effort: "low", device: mac.device.id } });
    const first = await json<{ id?: string; editor?: boolean }>(poll());
    expect(first.id).toBeTruthy();
    expect(first).not.toHaveProperty("editor");
    await app.request(`/api/devices/relay/${first.id}/done`, { method: "POST", headers: { authorization: `Bearer ${mac.token}`, "content-type": "application/json" }, body: JSON.stringify({ text: "answered" }) });
    expect(await ai).toBe("answered");
    expect(await json(poll())).toEqual(EDITOR_HINT);
    await call("maker", "POST", `/api/editor/${id}/stop`);
  });

  it("done says when another step waits, so the Mac claims it with no poll between; the last one says nothing more", async () => {
    const one = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(one);
    const two = await newEdit();
    answers = [PLAN, SCRIPT];
    libraryDb().prepare("UPDATE edit_jobs SET state = 'failed', error = 'Stopped' WHERE edit_id = ? AND kind = 'cards'").run(one); // so the worker's next steps are the second edit's
    libraryDb().prepare("UPDATE edit_jobs SET state = 'queued', error = NULL WHERE edit_id = ? AND kind = 'cards-draw'").run(one);
    await step();
    await step();
    expect([jobOf(one, CARDS_DRAW_KIND)?.state, jobOf(two, CARDS_DRAW_KIND)?.state]).toEqual(["queued", "queued"]);
    expect(await json(poll())).toEqual(EDITOR_HINT);
    const a = (await claim()).job!;
    expect(await json(relay(mac.token, "POST", `/job/${a.id}/done`, "{}"))).toEqual({ ok: true, editor: true });
    const b = (await claim()).job!; // at once: no poll went between
    expect(b.editId).not.toBe(a.editId);
    // a fail puts the step back for later (a minute on): nothing to claim now, so no word
    expect(await json(relay(mac.token, "POST", `/job/${b.id}/fail`, JSON.stringify({ error: "Card 1 of 2 drew nothing." })))).toEqual({ ok: true });
    for (const e of [one, two]) await call("maker", "POST", `/api/editor/${e}/stop`);
  });

  it("a Mac that says it can draw nothing (an empty list) is no longer a Mac that draws cards: the version gets its note", async () => {
    const prevServerDraw = serverDraw.enabled;
    serverDraw.enabled = false;
    try {
      expect(await held(mac.token, { blobs: true, editor: [] })).toBe(204);
      expect(deviceOf(mac.device.id)?.kinds).toEqual([]);
      const id = await newEdit();
      await toCards(id);
      expect(asked).toEqual([]);
      expect((await view(id)).cards).toEqual({ v1: { cards: [], note: "Cards: no Mac with the Mac app is online" } });
      await call("maker", "POST", `/api/editor/${id}/stop`);
    } finally {
      serverDraw.enabled = prevServerDraw;
      await held(); // it lists the kind again
    }
    expect(deviceOf(mac.device.id)?.kinds).toEqual([CARDS_DRAW_KIND]);
  }, 60_000);
});

describe.skipIf(rootReplaced)("the device contract", () => {
  it("only the Mac that holds the step reads the cards or sends one, a card is one of the plan's, and the files are what they say", async () => {
    const id = await newEdit();
    answers = [PLAN, SCRIPT];
    await toCards(id);
    const { job } = await claim();
    const base = `/job/${job!.id}/cards`;
    expect((await relay(other.token, "GET", base, undefined, "")).status).toBe(404);
    expect((await relay(other.token, "POST", `${base}/c1`, cardForm(2.4), "")).status).toBe(404);
    expect((await relay("ctd_not-a-token", "GET", base, undefined, "")).status).toBe(401);
    expect((await relay(mac.token, "GET", `/job/${job!.id + 999}/cards`, undefined, "")).status).toBe(404);
    for (const bad of ["c3", "..%2F..%2Fedit", "c1%2F..%2Fc2"]) expect((await relay(mac.token, "POST", `${base}/${bad}`, cardForm(2.4), "")).status).toBe(404);

    const two = cardForm(2.4);
    two.delete("still");
    expect((await relay(mac.token, "POST", `${base}/c1`, two, "")).status).toBe(400);
    const text = new FormData();
    text.append("clip", new File(["not a film"], "card.mp4"));
    for (let i = 0; i < 3; i++) text.append("still", new File([readFileSync(red)], "s.png"));
    expect((await relay(mac.token, "POST", `${base}/c1`, text, "")).status).toBe(400);
    expect(existsSync(path.join(editDir(id), "cards", "v1", "draw"))).toBe(false); // nothing was kept

    // the same card sent twice: the newer one is the one kept
    expect((await relay(mac.token, "POST", `${base}/c1`, cardForm(2.4), "")).status).toBe(200);
    expect(await json(relay(mac.token, "POST", `${base}/c1`, cardForm(2.4, "blue"), ""))).toEqual({ ok: true });
    expect(readFileSync(path.join(editDir(id), "cards", "v1", "draw", "c1.mp4")).equals(readFileSync(path.join(dir, "card-blue-2.4.mp4")))).toBe(true);

    // a step taken back takes nothing more
    await call("maker", "POST", `/api/editor/${id}/stop`);
    expect((await relay(mac.token, "POST", `${base}/c2`, cardForm(1.2), "")).status).toBe(404);
    expect(await json(relay(mac.token, "POST", `/job/${job!.id}/beat`, "{}"))).toEqual({ ok: false });
  });
});

describe("what the Mac said", () => {
  it("a script that threw or timed out is told by the Mac's own words (CardJobs.swift), and no other failure is", () => {
    const swift = readFileSync(path.join(import.meta.dirname, "../../../../mac/Sources/CreatorToolsetMac/CardJobs.swift"), "utf8");
    expect(swift).toContain('case KitRunnerError.badCard(let why): return "has a script that failed (\\(why.prefix(200)))."');
    expect(swift).toContain('failed.append("\\(name) \\(cardFailure(error, limit: limit))")');
    expect(scriptThrew("Card 2 of 4 has a script that failed (Error: no such font). Card 3 of 4 drew nothing.")).toBe(true);
    expect(scriptTimedOut("Card 2 of 2 took longer than 20 seconds to draw.")).toBe(true);
    expect(scriptTimedOut("Card 1 of 2 took longer than 69 seconds to draw.")).toBe(true);
    expect(scriptThrew("Card 2 of 2 took longer than 20 seconds to draw.")).toBe(true);
    expect(scriptThrew("Card 1 of 2 took longer than 123 seconds to draw.")).toBe(true);
    for (const other of ["Card 1 of 2 drew nothing.", "Card 1 of 2 made its page stop (it crashed, or took too much memory).", "Card 1 of 2 could not be made into a clip (writer).", "Cards can't be drawn on this Mac: this macOS has no switch for link preconnect.", "device went quiet", "lease expired", "Stopped", "has a script that failed (no card named)", null]) {
      expect(scriptThrew(other), String(other)).toBe(false);
      expect(scriptTimedOut(other), String(other)).toBe(false);
    }
  });

  it("the fix call carries 500 characters of the Mac's words at most", () => {
    const f = { brief: "", width: 360, height: 640, fps: 30, cards: [] };
    const words = `Card 1 of 1 has a script that failed (${"x".repeat(ERROR_MAX)}).`;
    expect(ERROR_MAX).toBe(500);
    expect(fixPrompt({ ...f, script: SCRIPT, error: words }).user.endsWith(`What the Mac said:\n${words.slice(0, ERROR_MAX)}`)).toBe(true);
    expect(fixPrompt({ ...f, script: SCRIPT, error: words.slice(0, ERROR_MAX) }).user).toBe(fixPrompt({ ...f, script: SCRIPT, error: words }).user);
  });
});

describe("where a card goes", () => {
  it("at 29.97 and 23.976 frames a second a card drawn for its room fills it to the frame", () => {
    for (const fps of [23.976, 29.97, 59.94]) {
      const t = timeline();
      t.fps = fps;
      t.tracks.V2.items = [];
      const room = cardWindow(t, "L2")!;
      // the clip the Mac draws for that room: its seconds to three places, and as many frames as that comes to
      const seconds = Math.round((room.len / fps) * 1000) / 1000;
      const dur = Math.round(seconds * fps);
      const laid = placeCards(t, [{ key: "card-c1", text: "Tuck your chin", line: "L2", source: { versionId: "card-c1", name: "Card 1", fps, tc: 0, dur, w: 360, h: 640, file: "cards/v1/c1.mp4" } }]);
      expect(laid.notes, String(fps)).toEqual([]);
      expect(laid.timeline.tracks.V2.items, String(fps)).toEqual([{ src: "card-c1", in: 0, len: room.len, rec: room.rec }]);
    }
  });

  it("never in the hook, never over the last line, and never over a shot too short to keep his face first", () => {
    const t = timeline();
    expect(cardWindow(t, "L1")).toEqual({ rec: 44, len: 46 }); // after the hook's 1.5 s
    expect(cardWindow(t, "L2")).toEqual({ rec: 138, len: 72 }); // 2.4 s at most, ending on his cut
    expect(cardWindow(t, "L3")).toEqual({ rec: 234, len: 36 }); // 1.2 s at least
    expect(cardWindow(t, "L4")).toBeNull(); // the last line
    const last = t.tracks.V1.items.at(-1)!;
    expect(cardWindow(t, "L4", true)).toEqual({ rec: last.rec, len: last.len }); // unless a note asks for the whole line
    t.tracks.V1.items[2]!.len = 59; // one frame short of his face (0.8 s) and the shortest card (1.2 s)
    expect(cardWindow(t, "L3")).toBeNull();
  });
});

describe.skipIf(rootReplaced)("the caps", () => {
  it("caps planned cards at MAX_CARDS and characters at CARD_TEXT_MAX, whatever the AI answers", () => {
    const lines = Array.from({ length: MAX_CARDS + 4 }, (_, k) => ({ n: k + 1, text: `Line ${k + 1}`, ok: k !== 3, seconds: k === 3 ? 0 : 2.4, whole: 3 }));
    const picked = parsePlan(JSON.stringify({ cards: [{ line: 4, text: "no room there" }, { line: 1, text: "w".repeat(CARD_TEXT_MAX + 20) }, { line: 1, text: "twice" }, { line: 99, text: "no such line" }, ...lines.slice(1).map((l) => ({ line: l.n, text: `Card ${l.n}` }))] }), lines);
    expect(picked).toHaveLength(MAX_CARDS);
    expect(picked.map((c) => c.line)).toEqual(lines.filter((l) => l.ok).slice(0, MAX_CARDS).map((l) => l.n));
    expect(picked[0]!.text).toHaveLength(CARD_TEXT_MAX);
    expect(() => parsePlan("no JSON here", lines)).toThrow();
  });

  it("a script of SCRIPT_MAX characters is taken, one character more is refused, and a code fence is dropped", () => {
    const at = (n: number) => `function kitFrame(t, card) {}${" ".repeat(n - 30)};`;
    expect(parseScript(at(SCRIPT_MAX))).toHaveLength(SCRIPT_MAX);
    expect(() => parseScript(at(SCRIPT_MAX + 1))).toThrow(`over ${SCRIPT_MAX.toLocaleString("en-US")} characters`);
    expect(parseScript("```javascript\nfunction kitFrame() {}\n```")).toBe("function kitFrame() {}");
    expect(() => parseScript("Here is some advice.")).toThrow("not a card script");
    expect(() => parseScript("// kitFrame without a function")).toThrow("not a card script");
    expect(() => parseScript("function kitFrame(t, card) { const x = ; }")).toThrow(/Invalid card script syntax \(line 1\)/);
  });

  it("8 pictures in the make call, the liked ones first; the look gets its sheet and 4; the sheet is at most 2048 px and 600 KB", async () => {
    const liked = path.join(dir, "liked.png");
    execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=green:s=540x960", "-frames:v", "1", liked]);
    for (let i = 0; i < 3; i++) await addPicture("maker", anim.id, liked, "made");
    for (let i = 0; i < 12; i++) await addPicture("maker", anim.id, red, "inspiration");
    const made = animationStyles("maker")[0]!.pictures.filter((p) => p.kind === "made");
    expect(animationStyles("maker")[0]!.pictures.length).toBeGreaterThan(MAKE_PICTURES + 4);

    const id = await newEdit();
    answers = [PLAN, SCRIPT, "OK"];
    await toCards(id);
    expect(asked[1]!.images).toHaveLength(MAKE_PICTURES);
    // the newest liked stills lead (the one liked on a card earlier, then these three)
    const first = readFileSync(path.join(dir, "editor-styles", "maker", anim.id, `${made.at(-1)!.id}.jpg`)).toString("base64");
    expect(asked[1]!.images[0]).toBe(first);
    expect(asked[1]!.text).toContain(`Pictures 1 to ${made.length}: stills of cards the author liked in earlier videos. Pictures ${made.length + 1} to 8: inspirations the author collected.`);
    await drawOnMac();
    await step();
    expect(asked[2]!.images).toHaveLength(1 + LOOK_PICTURES);
    const sheet = path.join(dir, "sheet.jpg");
    writeFileSync(sheet, Buffer.from(asked[2]!.images[0]!, "base64"));
    expect(statSync(sheet).size).toBeLessThanOrEqual(SHEET_MAX_BYTES);
    const [w, h] = ffprobe(sheet, "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0").split(",").map(Number);
    expect(Math.max(w!, h!)).toBeLessThanOrEqual(SHEET_MAX_SIDE);
    expect(w! / h!).toBeCloseTo((2 * 540) / (3 * 960), 2); // two cards side by side, three stills down
    expect(asked[2]!.text).toContain("The other 4 are the author's: the look.");
    await call("maker", "POST", `/api/editor/${id}/stop`);
  });
});

describe("a card asked for over a range", () => {
  const clip = (key: string, from: number, to: number, dur = (to - from) * 30) => ({
    key, text: key, line: null, at: { from, to },
    source: { versionId: key, name: key, fps: 30, tc: 0, dur, w: 360, h: 640, file: `cards/v1/${key}.mp4` },
  });

  it("is placed over its seconds on the cut, the B-roll under it taken off", () => {
    const laid = placeCards(timeline(), [clip("card-c1", 0.5, 4.5)]);
    expect(laid.notes).toEqual([]);
    expect(laid.timeline.tracks.V2.items).toEqual([
      { src: "card-c1", in: 0, len: 120, rec: 15 },
      { src: "ver_b", in: 60, len: 40, rec: 150 },
    ]);
  });

  it("one that runs past the end of the cut stops at its end; left out with a note when the cut does not reach it at all, and when it covers a card laid before", () => {
    const laid = placeCards(timeline(), [clip("card-c1", 10, 13, 90), clip("card-c2", 0.5, 4.5), clip("card-c3", 3, 5), clip("card-c4", 500, 503)]);
    expect(laid.notes).toEqual(["no room for “card-c3” in this cut", "no room for “card-c4” in this cut"]);
    const cards = laid.timeline.tracks.V2.items.filter((i) => i.src.startsWith("card-"));
    expect(cards.map((i) => i.src)).toEqual(["card-c2", "card-c1"]);
    const end = Math.max(...laid.timeline.tracks.V1.items.map((i) => i.rec + i.len));
    expect(end).toBeLessThan(390);
    expect([cards[1]!.rec, cards[1]!.rec + cards[1]!.len]).toEqual([300, end]);
  });

  it("a card that lies where it goes keeps its clip as a hand left it; one that moved is laid again", () => {
    const first = placeCards(timeline(), [clip("card-c1", 0.5, 4.5)]).timeline;
    Object.assign(first.tracks.V2.items.find((i) => i.src === "card-c1")!, { zoom: 1.2, fade_in: 6 });
    const again = placeCards(first, [clip("card-c1", 0.5, 4.5)]).timeline;
    expect(again.tracks.V2.items.find((i) => i.src === "card-c1")).toEqual({ src: "card-c1", in: 0, len: 120, rec: 15, zoom: 1.2, fade_in: 6 });
    const moved = placeCards(first, [clip("card-c1", 1, 5)]).timeline;
    expect(moved.tracks.V2.items.find((i) => i.src === "card-c1")).toEqual({ src: "card-c1", in: 0, len: 120, rec: 30 });
  });
});

describe.skipIf(rootReplaced)("cards asked for by range", () => {
  let rangeId = "";
  /** An edit with its draft and plan and no step queued: the cards are the only step asked for. */
  async function askedEdit(): Promise<string> {
    const { id } = await json<{ id: string }>(call("maker", "POST", "/api/editor", { name: "Asked", sources: ["ver_a"], style: style.id }));
    await saveStep(id, "analysis", { sentences, notes: [] });
    await saveStep(id, "plan", plan());
    await saveDraft(id, "v1", { timeline: timeline(), notes: [] });
    return id;
  }
  /** Stops what the chain queued for the edit's version (its post step), as a finished run leaves it. */
  const settle = (id: string) => void libraryDb().prepare("UPDATE edit_jobs SET state = 'failed', error = 'Stopped' WHERE edit_id = ? AND state IN ('queued', 'running')").run(id);
  const askCards = (id: string, body: object, user = "maker") => call(user, "POST", `/api/editor/${id}/drafts/v1/cards`, body);

  it("an edit with no animation style answers with the setting to make", async () => {
    const id = await newEdit("maker", null);
    const r = await askCards(id, { cards: [{ text: "Tuck your chin", from: 0.5, to: 4.5 }] });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toContain("editor_update, animation_style");
  });

  it("a card is checked before anything is queued: its text, its range inside the cut, its length, and the count", async () => {
    const id = await askedEdit();
    const card = (o: object) => ({ text: "Tuck your chin", from: 0, to: 2, ...o });
    const bodies = [
      { cards: [] },
      { cards: [card({ text: "  " })] },
      { cards: [card({ text: "x".repeat(CARD_TEXT_MAX + 1) })] },
      { cards: [card({ from: 5, to: 4 })] },
      { cards: [card({ from: 10, to: 13 })] }, // the cut is 12 s
      { cards: [card({ to: 0.1 })] }, // under the 0.2 s a card needs
      { cards: Array.from({ length: MAX_CARDS + 1 }, () => card({})) },
    ];
    for (const b of bodies) expect((await askCards(id, b)).status, JSON.stringify(b)).toBe(400);
    expect((await askCards(id, { cards: [card({})] }, "other")).status).toBe(404);
    expect(jobOf(id, "cards")).toBeUndefined();
    expect((await askCards(id, { cards: [card({})] })).status).toBe(200);
    expect(jobOf(id, "cards")).toMatchObject({ state: "queued" });
  });

  it("409 while the version is being made", async () => {
    const id = await askedEdit();
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "cards", "maker", true, "edit_jobs");
    expect((await askCards(id, { cards: [{ text: "Tuck your chin", from: 0, to: 2 }] })).status).toBe(409);
  });

  it("the cards are asked for with no plan call: the make and the look only, laid over the range", async () => {
    rangeId = await askedEdit();
    expect((await askCards(rangeId, { cards: [{ text: "Tuck your chin", from: 0.5, to: 4.5 }] })).status).toBe(200);
    answers = [SCRIPT, "OK"];
    only(rangeId);
    await step(); // the make: the plan is skipped
    expect(asked).toHaveLength(1);
    expect(asked[0]!.text).not.toContain("The lines");
    expect(asked[0]!.text).toContain('c1 (4.0 s): "Tuck your chin"');
    const sheet = await drawOnMac();
    expect(sheet.cards).toEqual([{ id: "c1", seconds: 4, content: { id: "c1", text: "Tuck your chin", line: "", seconds: 4, width: 360, height: 640, fps: 30, words: [], audio: expect.objectContaining({ fps: 30, rms: expect.any(Array), bass: expect.any(Array), beats: expect.any(Array) }) } }]);
    await step(); // the look
    expect(asked).toHaveLength(2);
    expect(jobOf(rangeId, "cards")).toMatchObject({ state: "done" });
    expect(cardsOnCut(rangeId)).toEqual([{ src: "card-c1", in: 0, len: 120, rec: 15 }]);
    expect(readCards(rangeId, "v1")).toMatchObject({ calls: 2, draws: 1, drawn: ["c1"], done: true, cards: [{ id: "c1", seconds: 4, at: { from: 0.5, to: 4.5 } }] });
  }, 120_000);

  it("two requests for cards at once: one is kept, the other answers 409", async () => {
    const id = await askedEdit();
    const body = { cards: [{ text: "Tuck your chin", from: 0.5, to: 4.5 }] };
    const [a, b] = await Promise.all([askCards(id, body), askCards(id, body)]);
    expect([a!.status, b!.status].sort()).toEqual([200, 409]);
    settle(id);
  });

  it("a version cut again places the range with no AI call, and stops it at the end of a cut made shorter", async () => {
    await saveDraft(rangeId, "v1", { timeline: timeline(["L3"]), notes: [] }); // 2 s
    settle(rangeId);
    enqueueJob(libraryDb(), "maker", `${rangeId}:v1`, "cards", "maker", true, "edit_jobs");
    only(rangeId);
    await step();
    expect(asked).toEqual([]);
    expect(cardsOnCut(rangeId)).toEqual([{ src: "card-c1", in: 0, len: 45, rec: 15 }]);
    expect((await view(rangeId)).cards!.v1!.note).toBeUndefined();
  });

  it("cards drawn before stay when more are asked for, and replace starts them afresh", async () => {
    const id = await askedEdit();
    await askCards(id, { cards: [{ text: "Tuck your chin", from: 0.5, to: 4.5 }] });
    answers = [SCRIPT, "OK"];
    only(id);
    await step();
    await drawOnMac();
    await step();
    expect(readCards(id, "v1")).toMatchObject({ drawn: ["c1"] });
    settle(id); // the chain's post step is queued after the cards: the version is free again

    // the second: only its card is scripted and drawn, and the first keeps its clip
    expect((await askCards(id, { cards: [{ text: "Push both hands", from: 6, to: 7.5 }] })).status).toBe(200);
    answers = [SCRIPT, "OK"];
    only(id);
    await step();
    expect(asked).toHaveLength(3);
    expect(asked[2]!.text).toContain('c2 (1.5 s): "Push both hands"');
    expect(asked[2]!.text).not.toContain("Tuck your chin");
    expect((await drawOnMac()).cards.map((c) => c.id)).toEqual(["c2"]);
    await step();
    expect(cardsOnCut(id).map((i) => i.src)).toEqual(["card-c1", "card-c2"]);
    expect(readCards(id, "v1")).toMatchObject({ drawn: ["c1", "c2"], kept: ["c1"] });

    // replace: nothing drawn is kept, and the card asked for is the only one
    settle(id);
    expect((await askCards(id, { replace: true, cards: [{ text: "Push both hands", from: 6, to: 7.5 }] })).status).toBe(200);
    expect(readCards(id, "v1")).toMatchObject({ drawn: [], kept: [], cards: [{ id: "c1", text: "Push both hands" }] });
  }, 120_000);
});

describe.skipIf(rootReplaced)("hardening fixes (timeout repair, notesKey, silent false-success, passes go, syncCardsAfterCut)", () => {
  const settle = (id: string) => void libraryDb().prepare("UPDATE edit_jobs SET state = 'failed', error = 'Stopped' WHERE edit_id = ? AND state IN ('queued', 'running')").run(id);
  const askCards = (id: string, body: object, user = "maker") => call(user, "POST", `/api/editor/${id}/drafts/v1/cards`, body);

  it("a draw timeout on draw 1 triggers fixPrompt immediately instead of retrying the slow script 3x", async () => {
    const id = await newEdit();
    const FAST = `${SCRIPT}\n// simplified`;
    answers = [PLAN, SCRIPT, FAST, "OK"];
    await toCards(id);
    await drawOnMac({ fail: "Card 2 of 2 took longer than 60 seconds to draw.", skip: ["c2"] });
    // immediately marked failed (not queued for retry)
    expect(jobOf(id, CARDS_DRAW_KIND)).toEqual({ kind: CARDS_DRAW_KIND, state: "failed", error: "Card 2 of 2 took longer than 60 seconds to draw." });
    expect(await claim()).toEqual({ job: null });
    await step(); // fixPrompt runs
    expect(asked).toHaveLength(3);
    expect(asked[2]!.text).toContain("Card 2 of 2 took longer than 60 seconds to draw.");
    expect((await drawOnMac({ colour: "blue" })).script).toBe(FAST);
    await step(); // look
    expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
    expect(readCards(id, "v1")).toMatchObject({ calls: 4, draws: 2, fixed: true, done: true, drawn: ["c1", "c2"] });
    settle(id);
  }, 120_000);

  it("notesKey detects new notes past EDIT_FEEDBACK_MAX and re-plans line cards", async () => {
    const id = await newEdit();
    await addFeedback(id, Array.from({ length: EDIT_FEEDBACK_MAX }, (_, k) => ({ at: 1000 + k, from: "chat" as const, by: "maker", text: `note ${k}` })));
    answers = [PLAN, SCRIPT, "OK"];
    await toCards(id);
    await drawOnMac();
    await step();
    expect(readCards(id, "v1")).toMatchObject({ done: true, notes: EDIT_FEEDBACK_MAX, notesKey: notesKeyOf(readEdit(id)!.feedback) });
    settle(id);

    // one more note arrives: feedback.length stays capped at EDIT_FEEDBACK_MAX, but notesKey changes!
    await addFeedback(id, [{ at: 2000, from: "chat", by: "maker", text: "note 60 make it punchier" }]);
    expect(readEdit(id)!.feedback).toHaveLength(EDIT_FEEDBACK_MAX);
    answers = [JSON.stringify({ cards: [{ line: 2, text: "Tuck chin fast" }] }), SCRIPT, "OK"];
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "cards", "maker", true, "edit_jobs");
    only(id);
    await step(); // re-plans and makes!
    expect(asked).toHaveLength(5); // 3 earlier + 2 new (plan + make)
    await drawOnMac();
    await step(); // look
    expect(readCards(id, "v1")?.cards).toMatchObject([{ id: "c1", text: "Tuck chin fast" }]);
    settle(id);
  }, 120_000);

  it("a version an AI tool is making keeps its cards: a note sent since they were planned does not plan the line cards again beside it", async () => {
    const id = await newEdit();
    answers = [PLAN, SCRIPT, "OK"];
    await toCards(id);
    await drawOnMac();
    await step();
    const planned = readCards(id, "v1")!.cards;
    settle(id);
    await addFeedback(id, [{ at: 2000, from: "review", by: "maker", text: "the music is too loud" }]);
    await cardsKeepNotes(id, "v1");
    expect(readCards(id, "v1")).toMatchObject({ done: true, notesKey: notesKeyOf(readEdit(id)!.feedback) });
    const before = asked.length;
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "cards", "maker", true, "edit_jobs");
    only(id);
    await step();
    expect(asked).toHaveLength(before);
    expect(readCards(id, "v1")?.cards).toEqual(planned);
    settle(id);
  }, 120_000);

  it("when notes change on mixed line + at cards, drawn at cards stay intact while line cards re-plan; pure at-only cards stay untouched", async () => {
    const id = await newEdit();
    answers = [PLAN, SCRIPT, "OK"];
    await toCards(id);
    await drawOnMac();
    await step();
    settle(id);

    // Add an explicit `at` card alongside the line cards
    expect((await askCards(id, { cards: [{ text: "Hold tight", from: 9.2, to: 11.2 }] })).status).toBe(200);
    answers = [SCRIPT, "OK"];
    only(id);
    await step();
    await drawOnMac();
    await step();
    expect(readCards(id, "v1")?.drawn).toEqual(["c1", "c2", "c3"]);
    settle(id);

    // Send a new note: line cards (c1, c2) re-plan while `at` card (c3) stays kept!
    await addFeedback(id, [{ at: 5000, from: "chat", by: "maker", text: "change the line cards" }]);
    answers = [JSON.stringify({ cards: [{ line: 2, text: "New line card" }] }), SCRIPT, "OK"];
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "cards", "maker", true, "edit_jobs");
    only(id);
    await step(); // re-plans line cards, keeps c3
    const sheet = await drawOnMac();
    expect(sheet.cards.map((c) => c.id)).toEqual(["c1"]); // only the new line card is drawn, not c3
    await step(); // look + place
    const st = readCards(id, "v1")!;
    expect(st.cards?.map((c) => [c.id, c.text, !!c.at])).toEqual([["c3", "Hold tight", true], ["c1", "New line card", false]]);
    expect(st.drawn).toEqual(["c3", "c1"]);
    settle(id);

    // Pure `at`-only cards: adding a note NEVER clears them (664793c30)
    const pureId = await newEdit();
    settle(pureId);
    expect((await askCards(pureId, { cards: [{ text: "Manual card", from: 0.5, to: 2.5 }] })).status).toBe(200);
    answers = [SCRIPT, "OK"];
    only(pureId);
    await step();
    await drawOnMac();
    await step();
    settle(pureId);
    await addFeedback(pureId, [{ at: 6000, from: "chat", by: "maker", text: "unrelated note" }]);
    asked = [];
    enqueueJob(libraryDb(), "maker", `${pureId}:v1`, "cards", "maker", true, "edit_jobs");
    only(pureId);
    await step();
    expect(asked).toEqual([]); // no AI calls: `at`-only cards were NOT cleared
    expect(readCards(pureId, "v1")?.cards?.map((c) => c.text)).toEqual(["Manual card"]);
    settle(pureId);
  }, 120_000);

  it("does not silently succeed when kept cards exist and the Mac fails to send a newly requested card", async () => {
    const id = await newEdit();
    settle(id);
    expect((await askCards(id, { cards: [{ text: "First card", from: 0.5, to: 2.5 }] })).status).toBe(200);
    answers = [SCRIPT, "OK"];
    only(id);
    await step();
    await drawOnMac();
    await step();
    settle(id);

    // Ask for a second card; Mac calls done without uploading c2
    expect((await askCards(id, { cards: [{ text: "Missing card", from: 6, to: 7.5 }] })).status).toBe(200);
    answers = [SCRIPT];
    only(id);
    await step();
    await drawOnMac({ skip: ["c2"] });
    await step();
    expect(readCards(id, "v1")?.note).toBe("the Mac sent no card");
    expect(readCards(id, "v1")?.drawn).toEqual(["c1"]);
    settle(id);
  }, 120_000);

  it("proceeds directly to place() in passes mode when st.go === true without stalling 6 hours", async () => {
    const id = await newEdit();
    const e = readEdit(id)!;
    await saveEdit({ ...e, style: { id: "s1", name: "Test", notes: "", pace: "tight", ...e.style, passes: true } });
    settle(id);
    expect((await askCards(id, { cards: [{ text: "Go card", from: 0.5, to: 2.5 }] })).status).toBe(200);
    // Simulate Wave 2's card_make route setting go: true
    await saveCards(id, "v1", { ...readCards(id, "v1")!, go: true });
    answers = [SCRIPT, "OK"];
    only(id);
    await step();
    await drawOnMac();
    await step(); // finishes and places directly without Waiting(6h, SHEET_LINE)
    expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
    expect(cardsOnCut(id).map((i) => i.src)).toEqual(["card-c1"]);
    settle(id);
  }, 120_000);

  it("syncCardsAfterCut updates at/anchor after V1 deletion, removes explicitly deleted V2 cards, and keeps undrawn cards", async () => {
    const id = await newEdit();
    settle(id);
    const before = timeline(); // L1: 0..3s (in 0), L2: 3..7s (in 90), L3: 7..9s (in 180), L4: 9..12s (in 270)
    const c1Anchor = anchorOf(before, 4.0); // L2 at 1s in -> src in 120
    const c2Anchor = anchorOf(before, 7.5); // L3 at 0.5s in -> src in 195
    const c3Anchor = anchorOf(before, 9.5); // L4 at 0.5s in -> src in 285
    await saveCards(id, "v1", {
      style: anim.id,
      calls: 2,
      draws: 1,
      done: true,
      drawn: ["c1", "c2"],
      placed: ["c1", "c2"],
      liked: ["c1", "c2"],
      cards: [
        { id: "c1", text: "Kept on cut", seconds: 2, at: { from: 4.0, to: 6.0 }, anchor: c1Anchor },
        { id: "c2", text: "Deleted from V2", seconds: 1.5, at: { from: 7.5, to: 9.0 }, anchor: c2Anchor },
        { id: "c3", text: "Undrawn card", seconds: 2, at: { from: 9.5, to: 11.5 }, anchor: c3Anchor },
      ],
    });
    // Cut removes L1 (3 s deleted from front), keeps card-c1 on V2, explicitly removes card-c2 from V2
    const after: Timeline = {
      name: "After", fps: 30, width: 360, height: 640,
      sources: before.sources,
      tracks: emptyTracks(),
      markers: [],
    };
    after.tracks.V1.items = [
      { src: "ver_a", in: 90, len: 120, rec: 0 },   // L2 shifted from 90 to 0
      { src: "ver_a", in: 180, len: 60, rec: 120 }, // L3 shifted from 210 to 120
      { src: "ver_a", in: 270, len: 90, rec: 180 }, // L4 shifted from 270 to 180
    ];
    after.tracks.V2.items = [{ src: "card-c1", in: 0, len: 60, rec: 30 }];

    await syncCardsAfterCut(id, "v1", after);
    const synced = readCards(id, "v1")!;
    expect(synced.cards?.map((c) => c.id)).toEqual(["c1", "c3"]);
    expect(synced.drawn).toEqual(["c1"]);
    expect(synced.liked).toEqual(["c1"]);
    expect(synced.placed).toEqual(["c1"]);
    expect(synced.cards![0]!.at).toEqual({ from: 1.0, to: 3.0 });
    expect(synced.cards![0]!.anchor).toEqual({ src: "ver_a", in: 120 });
    // Undrawn card c3 was NOT deleted and had its `at` shifted too
    expect(synced.cards![1]!.at).toEqual({ from: 6.5, to: 8.5 });
    expect(synced.cards![1]!.anchor).toEqual({ src: "ver_a", in: 285 });

    // a card a cut split into pieces is still one card, first piece to last: never the few frames of its first piece
    after.tracks.V2.items = [
      { src: "card-c1", in: 0, len: 6, rec: 30 },
      { src: "card-c1", in: 6, len: 54, rec: 36 },
    ];
    await syncCardsAfterCut(id, "v1", after, { reattachFromTimeline: true });
    expect(readCards(id, "v1")!.cards![0]).toMatchObject({ at: { from: 1.0, to: 3.0 }, seconds: 2 });
  });

  it("resetCardsForReplan preserves width, height, fps, keeps drawn at cards, and removes unkept line card files and sheet.jpg", async () => {
    const id = await newEdit();
    settle(id);
    await saveCards(id, "v1", {
      style: anim.id,
      calls: 3,
      draws: 1,
      done: true,
      width: 360,
      height: 640,
      fps: 30,
      drawn: ["c1", "c2"],
      placed: ["c1", "c2"],
      liked: ["c1", "c2"],
      cards: [
        { id: "c1", text: "Line card", first: 2, last: 2, line: "First, tuck your chin all the way.", seconds: 2.4 },
        { id: "c2", text: "Kept at card", seconds: 2, at: { from: 9.2, to: 11.2 } },
      ],
    });
    writeFileSync(cardFile(id, "v1", "c1")!, "line-mp4");
    writeFileSync(cardFile(id, "v1", "c1", "middle")!, "line-png");
    writeFileSync(cardFile(id, "v1", "c2")!, "at-mp4");
    writeFileSync(sheetFile(id, "v1"), "sheet-jpg");

    const next = await resetCardsForReplan(id, "v1", readCards(id, "v1")!, { sheetNote: "bigger text", sheetNotes: 1 });
    expect(next).toMatchObject({
      style: anim.id,
      calls: 0,
      draws: 0,
      width: 360,
      height: 640,
      fps: 30,
      kept: ["c2"],
      drawn: ["c2"],
      placed: ["c2"],
      liked: ["c2"],
      replan: true,
      sheetNote: "bigger text",
      sheetNotes: 1,
    });
    expect(next.cards?.map((c) => c.id)).toEqual(["c2"]);
    expect(existsSync(cardFile(id, "v1", "c1")!)).toBe(false);
    expect(existsSync(cardFile(id, "v1", "c1", "middle")!)).toBe(false);
    expect(existsSync(sheetFile(id, "v1"))).toBe(false);
    expect(existsSync(cardFile(id, "v1", "c2")!)).toBe(true);
    // Persisted state also preserves width/height/fps so lookSheet never computes NaN height
    expect(readCards(id, "v1")).toMatchObject({ width: 360, height: 640, fps: 30 });
  });

  it("syncCardsAfterCut with reattachFromTimeline restores V2 card entries even when CardsState is null", async () => {
    const id = await newEdit();
    settle(id);
    await clearCards(id, "v1");
    expect(readCards(id, "v1")).toBeNull();

    const tl = timeline();
    tl.sources["card-c1"] = {
      versionId: "card-c1",
      name: "Card 1",
      fps: 30,
      tc: 0,
      dur: 60,
      w: 360,
      h: 640,
      file: "cards/v1/c1.mp4",
      sound: false,
    };
    tl.tracks.V2.items = [{ src: "card-c1", in: 0, len: 60, rec: 120 }];
    mkdirSync(path.dirname(cardFile(id, "v1", "c1")!), { recursive: true });
    writeFileSync(cardFile(id, "v1", "c1")!, "card-mp4");

    await syncCardsAfterCut(id, "v1", tl, { dropUndrawn: true, reattachFromTimeline: true });
    const restored = readCards(id, "v1")!;
    expect(restored).not.toBeNull();
    expect(restored.style).toBe(anim.id);
    expect(restored.drawn).toEqual(["c1"]);
    expect(restored.placed).toEqual(["c1"]);
    expect(restored.width).toBe(360);
    expect(restored.height).toBe(640);
    expect(restored.fps).toBe(30);
    expect(restored.cards).toEqual([
      {
        id: "c1",
        text: "Card 1",
        seconds: 2,
        at: { from: 4, to: 6 },
        anchor: anchorOf(tl, 4),
      },
    ]);
  });

  it("resetCardsForReplan keeps staged undrawn at cards, cardsStep on a filed variant does not stamp due: 1, and stop clears critiqueOnly", async () => {
    const id = await newEdit();
    settle(id);
    const tl = timeline();
    await saveDraft(id, "v1", { timeline: tl, notes: [], critiqueOnly: true });

    // POST /stop clears stranded critiqueOnly so subsequent file jobs actually file in Review
    const stopRes = await call("maker", "POST", `/api/editor/${id}/stop`);
    expect(stopRes.status).toBe(200);
    expect(readDraft(id, "v1")?.critiqueOnly).toBeUndefined();

    // resetCardsForReplan keeps both drawn AND staged undrawn at cards
    await saveCards(id, "v1", {
      style: anim.id,
      calls: 1,
      draws: 1,
      drawn: ["c2"],
      liked: [],
      done: false,
      width: 360,
      height: 640,
      fps: 30,
      cards: [
        { id: "c1", first: 0, last: 0, text: "Line card", seconds: 2 },
        { id: "c2", text: "Drawn range", seconds: 2, at: { from: 1, to: 3 } },
        { id: "c3", text: "Staged range", seconds: 2, at: { from: 4, to: 6 } },
      ],
    });
    const replanned = await resetCardsForReplan(id, "v1", readCards(id, "v1")!);
    expect(replanned.cards?.map((c) => c.id)).toEqual(["c2", "c3"]);
    expect(replanned.drawn).toEqual(["c2"]);

    // Placing cards on an already-filed variant does not stamp unsolicited due: 1
    const { saveStep } = await import("../store");
    await saveStep(id, "review", { v1: { assetId: "rev-filed", n: 1 } });
    await saveDraft(id, "v1", { timeline: tl, notes: [] });
    await saveCards(id, "v1", {
      style: anim.id,
      calls: 1,
      draws: 1,
      drawn: ["c2"],
      liked: [],
      done: true,
      go: true,
      width: 360,
      height: 640,
      fps: 30,
      cards: [{ id: "c2", text: "Drawn range", seconds: 2, at: { from: 1, to: 3 } }],
    });
    const c2Path = cardFile(id, "v1", "c2")!;
    mkdirSync(path.dirname(c2Path), { recursive: true });
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=black:s=360x640:d=2:r=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", c2Path], { stdio: "ignore" });
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "cards", "maker", true, "edit_jobs");
    only(id);
    await step();
    expect(readDraft(id, "v1")?.due).toBeUndefined();
  });
});

describe.skipIf(rootReplaced)("transparent overlays, custom scripts, alpha capability gating, and multi-track lifecycle", () => {
  const ALPHA_LISTS = { blobs: true, editor: [CARDS_DRAW_KIND, CARDS_ALPHA_KIND] };
  const CUSTOM_SCRIPT = `function kitFrame(t, card) { const s = document.getElementById("stage"); s.textContent = card.text; }`;
  const settle = (id: string) =>
    void libraryDb().prepare("UPDATE edit_jobs SET state = 'failed', error = 'Stopped' WHERE edit_id = ? AND state IN ('queued', 'running')").run(id);

  it("gates overlay/custom-script draws on CARDS_ALPHA_KIND with an upgrade message until the Mac advertises it", async () => {
    // At this point in the suite, mac has only advertised CARDS_DRAW_KIND
    expect(macStatus("maker", false)).toBe("ok");
    expect(macStatus("maker", true)).toBe("needs_update");
    expect(macStatus("nomac", true)).toBe("offline");

    const id = await newEdit();
    settle(id);
    const req = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Alpha overlay", from: 1, to: 3, mode: "overlay" }],
      render: true,
    });
    expect(req.status).toBe(200);
    only(id);
    await step();
    expect(asked).toEqual([]);
    expect(jobOf(id, CARDS_DRAW_KIND)).toBeUndefined();
    expect(readCards(id, "v1")?.note).toBe("Update Creator Toolset on your Mac to draw transparent overlays or custom card scripts");

    // Once the Mac advertises CARDS_ALPHA_KIND, capability check passes
    expect(await held(mac.token, ALPHA_LISTS)).toBe(204);
    expect(macStatus("maker", true)).toBe("ok");
  });

  it("draws a transparent WebM overlay on V3 without wiping V2 B-roll, enforces WebM/MP4 magic bytes, and returns null from cardsDraw without script", async () => {
    const id = await newEdit();
    settle(id);
    // Overlaps the V2 B-roll at rec: 150, len: 40 (5.0..6.33 s)
    const req = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Alpha pill", from: 4.5, to: 6.5, mode: "overlay", note: "bottom-left amber pill" }],
      render: true,
    });
    expect(req.status).toBe(200);

    answers = [SCRIPT, "OK"];
    only(id);
    await step();

    const told = await poll(mac.token, ALPHA_LISTS);
    expect([told.status, await told.json()]).toEqual([200, EDITOR_HINT]);
    const { job } = await claim(mac.token, ALPHA_LISTS.editor);
    expect(job).toMatchObject({ kind: CARDS_DRAW_KIND });

    const sheet = await json<CardsDraw>(relay(mac.token, "GET", `/job/${job!.id}/cards`, undefined, ""));
    expect(sheet.cards).toEqual([
      {
        id: "c1",
        seconds: 2,
        transparent: true,
        content: { id: "c1", text: "Alpha pill", line: "", mode: "overlay", note: "bottom-left amber pill", seconds: 2, width: 360, height: 640, fps: 30, words: [], audio: expect.objectContaining({ fps: 30, rms: expect.any(Array), bass: expect.any(Array), beats: expect.any(Array) }) },
      },
    ]);

    // Wrong container magic bytes: MP4 rejected for overlay card
    const badMp4 = await relay(mac.token, "POST", `/job/${job!.id}/cards/c1`, cardForm(2, "red", false), "");
    expect(badMp4.status).toBe(400);
    expect((await json(badMp4)).error).toMatch(/not a webm/i);

    // Valid WebM VP9+alpha accepted
    const goodWebm = await relay(mac.token, "POST", `/job/${job!.id}/cards/c1`, cardForm(2, "red", true), "");
    expect(goodWebm.status).toBe(200);
    expect((await relay(mac.token, "POST", `/job/${job!.id}/done`, JSON.stringify({}))).status).toBe(200);

    await step();
    expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
    const tl = readDraft(id, "v1")!.timeline;
    // V2 B-roll at rec 150 stayed completely intact!
    expect(tl.tracks.V2.items).toEqual([
      { src: "ver_b", in: 0, len: 40, rec: 46 },
      { src: "ver_b", in: 60, len: 40, rec: 150 },
    ]);
    expect(tl.tracks.V3?.items).toEqual([{ src: "card-c1", in: 0, len: 60, rec: 135 }]);
    expect(tl.sources["card-c1"]).toMatchObject({
      file: "cards/v1/c1.webm",
      alpha: true,
      sound: false,
      rev: 1,
    });
    expect(readCards(id, "v1")).toMatchObject({ drawn: ["c1"], placed: ["c1"], done: true });

    // Also verify cutaway rejects WebM magic bytes and cardsDraw returns null if script is missing
    const cutId = await newEdit();
    settle(cutId);
    await call("maker", "POST", `/api/editor/${cutId}/drafts/v1/cards`, {
      cards: [{ text: "Opaque card", from: 1, to: 3 }],
      render: true,
    });
    answers = [SCRIPT, "OK"];
    only(cutId);
    await step();
    const toldCut = await poll(mac.token, ALPHA_LISTS);
    expect(toldCut.status).toBe(200);
    const { job: cutJob } = await claim(mac.token, ALPHA_LISTS.editor);
    const badWebm = await relay(mac.token, "POST", `/job/${cutJob!.id}/cards/c1`, cardForm(2, "red", true), "");
    expect(badWebm.status).toBe(400);
    expect((await json(badWebm)).error).toMatch(/not an mp4/i);
    await relay(mac.token, "POST", `/job/${cutJob!.id}/fail`, JSON.stringify({ error: "Stopped" }));
    settle(cutId);

    // cardsDraw returns null when a card has neither per-card script nor shared script.txt
    const noScriptId = await newEdit();
    settle(noScriptId);
    await saveCards(noScriptId, "v1", {
      style: "custom",
      calls: 0,
      draws: 0,
      width: 360,
      height: 640,
      fps: 30,
      drawn: [],
      liked: [],
      cards: [{ id: "c1", text: "Missing script", seconds: 2, at: { from: 1, to: 3 }, customScript: true }],
    });
    const noScriptEdit = readEdit(noScriptId)!;
    enqueueJob(libraryDb(), noScriptEdit.workspaceId, `${noScriptId}:v1`, CARDS_DRAW_KIND, "maker", true, "edit_jobs");
    // A second legacy Mac (without CARDS_ALPHA_KIND) must NOT be able to claim this custom-script/alpha job even while `mac` is online
    const legacy = pairDevice("maker", "Legacy Mac");
    const legacyClaim = await claim(legacy.token, LISTS.editor);
    expect(legacyClaim.job).toBeNull();
    // Alpha-capable Mac claims it, and cardsDraw returns null because neither script.txt nor scripts/c1.js exists
    const { job: missingJob } = await claim(mac.token, ALPHA_LISTS.editor);
    expect(missingJob?.editId).toBe(noScriptId);
    expect(cardsDraw(mac.device.id, missingJob!.id)).toBeNull();
    await relay(mac.token, "POST", `/job/${missingJob!.id}/fail`, JSON.stringify({ error: "Stopped" }));
    settle(noScriptId);
  }, 60_000);

  it("fast-paths direct customScript script generation, runs Vision QA after draw, preserves custom cards on re-run, and surfaces Mac throw without AI fixPrompt", async () => {
    // Edit with NO animation style
    const id = await newEdit("maker", null);
    settle(id);
    const req = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Direct overlay", from: 1, to: 3, mode: "overlay", script: CUSTOM_SCRIPT }],
      render: true,
    });
    expect(req.status).toBe(200);

    // 0 AI calls before draw (skips planPrompt & makePrompt)
    only(id);
    await step();
    expect(asked).toEqual([]);

    const sheet = await drawOnMac({ pollBody: ALPHA_LISTS });
    expect(sheet.script).toBe("");
    expect(sheet.cards).toEqual([
      {
        id: "c1",
        seconds: 2,
        transparent: true,
        script: CUSTOM_SCRIPT,
        content: { id: "c1", text: "Direct overlay", line: "", mode: "overlay", seconds: 2, width: 360, height: 640, fps: 30, words: [], audio: expect.objectContaining({ fps: 30, rms: expect.any(Array), bass: expect.any(Array), beats: expect.any(Array) }) },
      },
    ]);

    // After draw, Vision QA (lookPrompt) inspects the rendered stills + custom script
    answers = ["OK"];
    await step();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.images).toHaveLength(1);
    expect(asked[0]!.text).toContain(`The script:\n${CUSTOM_SCRIPT}`);
    expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
    expect(readCards(id, "v1")).toMatchObject({ style: "custom", calls: 1, draws: 1, looked: true, drawn: ["c1"], placed: ["c1"], done: true });
    expect(readDraft(id, "v1")!.timeline.tracks.V3?.items).toEqual([{ src: "card-c1", in: 0, len: 60, rec: 30 }]);

    // Re-running cardsStep on this style: "custom" edit (with no animation style) preserves cards with 0 additional AI calls
    asked.length = 0;
    settle(id);
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "cards", "maker", true, "edit_jobs");
    only(id);
    await step();
    expect(asked).toEqual([]);
    expect(readCards(id, "v1")?.drawn).toEqual(["c1"]);
    expect(readDraft(id, "v1")!.timeline.tracks.V3?.items).toEqual([{ src: "card-c1", in: 0, len: 60, rec: 30 }]);

    // When a customScript card throws on the Mac, server does NOT call AI fixPrompt and surfaces exact Mac error
    settle(id);
    const badReq = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ id: "c1", from: 1, to: 3, mode: "overlay", script: `function kitFrame(t, card) { nope(); }` }],
      render: true,
    });
    expect(badReq.status).toBe(200);
    only(id);
    await step();
    await drawOnMac({ pollBody: ALPHA_LISTS, skip: ["c1"], fail: "Card 1 of 1 has a script that failed (ReferenceError: nope is not defined)." });
    await step();
    expect(asked).toEqual([]);
    expect(readCards(id, "v1")).toMatchObject({
      done: true,
      note: "Card 1 of 1 has a script that failed (ReferenceError: nope is not defined).",
    });
  }, 60_000);

  it("mode switch cutaway -> overlay deletes stale .mp4, writes .webm, bumps rev to 2, and moves item from V2 to V3", async () => {
    const id = await newEdit();
    settle(id);
    answers = ["OK", "OK"];
    await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Switch me", from: 1, to: 3, script: CUSTOM_SCRIPT }],
      render: true,
    });
    only(id);
    await step();
    await drawOnMac({ pollBody: ALPHA_LISTS });
    await step();

    const mp4Path = cardFile(id, "v1", "c1", undefined, false, "mp4")!;
    const webmPath = cardFile(id, "v1", "c1", undefined, false, "webm")!;
    expect(existsSync(mp4Path)).toBe(true);
    expect(existsSync(webmPath)).toBe(false);
    expect(readCards(id, "v1")?.cards?.[0]?.rev).toBe(1);
    expect(readDraft(id, "v1")!.timeline.sources["card-c1"]).toMatchObject({ file: "cards/v1/c1.mp4", rev: 1 });
    expect(readDraft(id, "v1")!.timeline.tracks.V2.items.some((i) => i.src === "card-c1")).toBe(true);

    // Surgically switch c1 to overlay -> redraws as .webm, deletes stale .mp4, bumps rev to 2, moves to V3
    settle(id);
    const switchRes = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ id: "c1", from: 1, to: 3, mode: "overlay", script: CUSTOM_SCRIPT }],
      render: true,
    });
    expect(switchRes.status).toBe(200);
    only(id);
    await step();
    await drawOnMac({ pollBody: ALPHA_LISTS });
    await step();

    expect(existsSync(webmPath)).toBe(true);
    expect(existsSync(mp4Path)).toBe(false);
    expect(readCards(id, "v1")?.cards?.[0]?.rev).toBe(2);
    const tl = readDraft(id, "v1")!.timeline;
    expect(tl.sources["card-c1"]).toMatchObject({ file: "cards/v1/c1.webm", alpha: true, rev: 2 });
    expect(tl.tracks.V2.items.some((i) => i.src === "card-c1")).toBe(false);
    expect(tl.tracks.V3?.items).toEqual([{ src: "card-c1", in: 0, len: 60, rec: 30 }]);
  }, 60_000);

  it("syncCardsAfterCut and resetCardsForReplan handle V3 WebM overlays, rev preservation, and per-card script cleanup", async () => {
    const id = await newEdit();
    settle(id);
    await clearCards(id, "v1");

    const tl = timeline();
    tl.sources["card-c1"] = {
      versionId: "card-c1",
      name: "Overlay 1",
      fps: 30,
      tc: 0,
      dur: 60,
      w: 360,
      h: 640,
      file: "cards/v1/c1.webm",
      sound: false,
      alpha: true,
      rev: 3,
    };
    tl.tracks.V3 = { name: "Overlay 1", items: [{ src: "card-c1", in: 0, len: 60, rec: 60 }] };
    const webmPath = cardClipFile(id, "v1", { id: "c1", mode: "overlay" })!;
    mkdirSync(path.dirname(webmPath), { recursive: true });
    writeFileSync(webmPath, "overlay-webm");

    // Reattach V3 WebM overlay from null CardsState
    await syncCardsAfterCut(id, "v1", tl, { dropUndrawn: true, reattachFromTimeline: true });
    const reattached = readCards(id, "v1")!;
    expect(reattached.drawn).toEqual(["c1"]);
    expect(reattached.placed).toEqual(["c1"]);
    expect(reattached.cards).toMatchObject([
      { id: "c1", text: "Overlay 1", mode: "overlay", track: "V3", rev: 3, at: { from: 2, to: 4 } },
    ]);

    // Deleting card-c1 from V3 removes it from CardsState
    const tlDeleted = structuredClone(tl);
    tlDeleted.tracks.V3!.items = [];
    await syncCardsAfterCut(id, "v1", tlDeleted);
    expect(readCards(id, "v1")?.cards).toEqual([]);
    expect(readCards(id, "v1")?.drawn).toEqual([]);

    // resetCardsForReplan cleans .mp4, .webm, stills, and per-card script for dropped line cards while keeping at cards
    await saveCards(id, "v1", {
      style: anim.id,
      calls: 1,
      draws: 1,
      width: 360,
      height: 640,
      fps: 30,
      drawn: ["c1", "c2"],
      placed: ["c1", "c2"],
      liked: [],
      cards: [
        { id: "c1", first: 2, last: 2, text: "Line overlay", seconds: 2, mode: "overlay", customScript: true },
        { id: "c2", text: "Kept overlay", seconds: 2, at: { from: 4, to: 6 }, mode: "overlay", track: "V3" },
      ],
    });
    const c1Webm = cardFile(id, "v1", "c1", undefined, false, "webm")!;
    const c1Mp4 = cardFile(id, "v1", "c1", undefined, false, "mp4")!;
    const c1Script = cardScriptFile(id, "v1", "c1")!;
    const c2Webm = cardFile(id, "v1", "c2", undefined, false, "webm")!;
    mkdirSync(path.dirname(c1Script), { recursive: true });
    writeFileSync(c1Webm, "w");
    writeFileSync(c1Mp4, "m");
    writeFileSync(c1Script, CUSTOM_SCRIPT);
    writeFileSync(c2Webm, "keep");

    const next = await resetCardsForReplan(id, "v1", readCards(id, "v1")!);
    expect(next.cards?.map((c) => c.id)).toEqual(["c2"]);
    expect(existsSync(c1Webm)).toBe(false);
    expect(existsSync(c1Mp4)).toBe(false);
    expect(existsSync(c1Script)).toBe(false);
    expect(existsSync(c2Webm)).toBe(true);
  });

  it("cardsDraw attaches relative card.words from the A1 transcript plus stage metadata (seconds, width, height, fps)", async () => {
    const { saveTranscript } = await import("../../library/transcribe");
    const id = await newEdit();
    settle(id);
    // Timeline V1/A1 starts at rec 0 with ver_a in: 0, len: 90 (0..3s) and in: 90, len: 120 (3..7s).
    // Place an overlay card over [1.5, 4.5] (3.0 s) and seed words spanning before, inside, and after that window.
    saveTranscript(
      libraryDb(),
      "ver_a",
      "whisper",
      "en",
      [{ start: 0, end: 6, text: "Before first beat second beat after" }],
      [
        { w: "Before", s: 0.2, e: 0.8 },
        { w: "first", s: 1.6, e: 2.0 },
        { w: "beat", s: 2.1, e: 2.5 },
        { w: "second", s: 3.5, e: 4.1 },
        { w: "after", s: 5.0, e: 5.5 },
      ],
    );
    try {
      const req = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
        cards: [{ text: "Word-synced overlay", from: 1.5, to: 4.5, mode: "overlay", script: CUSTOM_SCRIPT }],
        render: true,
      });
      expect(req.status).toBe(200);
      only(id);
      await step();

      const { job } = await claim(mac.token, ALPHA_LISTS.editor);
      expect(job).toMatchObject({ kind: CARDS_DRAW_KIND });
      const sheet = cardsDraw(mac.device.id, job!.id)!;
      expect(sheet.cards).toHaveLength(1);
      expect(sheet.cards[0]!.content).toEqual({
        id: "c1",
        text: "Word-synced overlay",
        line: "",
        mode: "overlay",
        seconds: 3,
        width: 360,
        height: 640,
        fps: 30,
        words: [
          { w: "first", at: 0.1, end: 0.5 },
          { w: "beat", at: 0.6, end: 1 },
          { w: "second", at: 2, end: 2.6 },
        ],
        audio: expect.objectContaining({ fps: 30, rms: expect.any(Array), bass: expect.any(Array), beats: expect.any(Array) }),
      });
      await relay(mac.token, "POST", `/job/${job!.id}/fail`, JSON.stringify({ error: "Stopped" }));
      settle(id);
    } finally {
      libraryDb().prepare("DELETE FROM transcripts WHERE version_id = ?").run("ver_a");
    }
  });

  it("2-Mac load balancing routes alpha/custom jobs to a weaker alpha-capable Mac without deadlock, while standard jobs prefer the stronger Mac (#1)", async () => {
    const strongLegacy = pairDevice("maker", "Strong Legacy Mac");
    try {
      // Stronger legacy Mac (only CARDS_DRAW_KIND) vs weaker alpha-capable Mac (CARDS_DRAW_KIND + CARDS_ALPHA_KIND)
      noteMachine(strongLegacy.device.id, { os: "mac", cpus: 24, memGb: 128, freeGb: 100, load: 0.05 });
      noteMachine(mac.device.id, { os: "mac", cpus: 8, memGb: 16, freeGb: 8, load: 0.2 });
      touchDevice(strongLegacy.device.id);
      touchDevice(mac.device.id);
      // Advertise kinds for both Macs
      expect((await claim(strongLegacy.token, [CARDS_DRAW_KIND])).job).toBeNull();
      expect((await claim(mac.token, ALPHA_LISTS.editor)).job).toBeNull();

      // 1) Alpha/custom job: MUST NOT deadlock; weaker alpha-capable Mac gets hint & claims it
      const alphaId = await newEdit("maker", null);
      settle(alphaId);
      const reqAlpha = await call("maker", "POST", `/api/editor/${alphaId}/drafts/v1/cards`, {
        cards: [{ text: "Alpha on weaker Mac", from: 1, to: 3, mode: "overlay", script: CUSTOM_SCRIPT }],
        render: true,
      });
      expect(reqAlpha.status).toBe(200);
      only(alphaId);
      await step();

      expect((await claim(strongLegacy.token, [CARDS_DRAW_KIND])).job).toBeNull();
      const hinted = await poll(mac.token, ALPHA_LISTS);
      expect([hinted.status, await hinted.json()]).toEqual([200, EDITOR_HINT]);
      const claimedAlpha = await claim(mac.token, ALPHA_LISTS.editor);
      expect(claimedAlpha.job).toMatchObject({ kind: CARDS_DRAW_KIND, editId: alphaId });
      await relay(mac.token, "POST", `/job/${claimedAlpha.job!.id}/fail`, JSON.stringify({ error: "Stopped" }));
      settle(alphaId);

      // 2) Standard cutaway job: balanced to the stronger legacy Mac
      const cutId = await newEdit();
      settle(cutId);
      await call("maker", "POST", `/api/editor/${cutId}/drafts/v1/cards`, {
        cards: [{ text: "Plain cutaway", from: 1, to: 3 }],
        render: true,
      });
      answers = [SCRIPT];
      only(cutId);
      await step();

      expect((await claim(mac.token, ALPHA_LISTS.editor)).job).toBeNull();
      const claimedPlain = await claim(strongLegacy.token, [CARDS_DRAW_KIND]);
      expect(claimedPlain.job).toMatchObject({ kind: CARDS_DRAW_KIND, editId: cutId });
      await relay(strongLegacy.token, "POST", `/job/${claimedPlain.job!.id}/fail`, JSON.stringify({ error: "Stopped" }));
      settle(cutId);
    } finally {
      await revokeDevice(strongLegacy.device.id);
    }
  }, 60_000);

  it("replan preserves staged undrawn at cards and deletes stale per-card scripts before reusing IDs for fresh AI line cards (#3)", async () => {
    const id = await newEdit();
    settle(id);
    // Seed a drawn line card c1, a drawn at card c2, and a staged undrawn at card c3, plus a stale scripts/c1.js
    const c2Path = cardFile(id, "v1", "c2")!;
    mkdirSync(path.dirname(c2Path), { recursive: true });
    writeFileSync(c2Path, readFileSync(path.join(dir, "card-red-2.4.mp4")));
    const staleC1Script = cardScriptFile(id, "v1", "c1")!;
    mkdirSync(path.dirname(staleC1Script), { recursive: true });
    writeFileSync(staleC1Script, `function kitFrame() { throw new Error("stale"); }`);
    await saveCards(id, "v1", {
      style: anim.id,
      calls: 1,
      draws: 1,
      width: 360,
      height: 640,
      fps: 30,
      drawn: ["c1", "c2"],
      placed: ["c1", "c2"],
      liked: [],
      done: false,
      cards: [
        { id: "c1", first: 2, last: 2, text: "Old line card", seconds: 2.4 },
        { id: "c2", text: "Drawn range", seconds: 2, at: { from: 9.2, to: 11.2 } },
        { id: "c3", text: "Staged range", seconds: 2, at: { from: 0.2, to: 1.8 } },
      ],
    });
    // Trigger replan via resetCardsForReplan, and leave a stale scripts/c1.js on disk again to verify make() removes it
    await resetCardsForReplan(id, "v1", readCards(id, "v1")!);
    mkdirSync(path.dirname(staleC1Script), { recursive: true });
    writeFileSync(staleC1Script, `function kitFrame() { throw new Error("stale"); }`);

    // AI picks 1 fresh line card (assigned free ID c1); staged undrawn c3 must stay pending (NOT in kept/drawn!)
    answers = [JSON.stringify({ cards: [{ line: 2, text: "Fresh line card" }] }), SCRIPT, "OK"];
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "cards", "maker", true, "edit_jobs");
    only(id);
    await step();

    const mid = readCards(id, "v1")!;
    expect(mid.cards?.map((c) => c.id)).toEqual(["c2", "c3", "c1"]);
    expect(mid.kept).toEqual(["c2"]);
    expect(mid.drawn).toEqual(["c2"]);
    expect(existsSync(staleC1Script)).toBe(false);

    // Even if a stale per-card script reappeared on disk for non-custom c1, cardsDraw ignores it
    mkdirSync(path.dirname(staleC1Script), { recursive: true });
    writeFileSync(staleC1Script, `function kitFrame() { throw new Error("stale2"); }`);
    const sheet = await drawOnMac({ pollBody: ALPHA_LISTS });
    expect(sheet.cards.map((c) => c.id)).toEqual(["c3", "c1"]);
    expect(sheet.cards.find((c) => c.id === "c1")?.script).toBeUndefined();

    await step();
    expect(readCards(id, "v1")).toMatchObject({ done: true, drawn: ["c2", "c3", "c1"] });
    settle(id);
  }, 60_000);

  it("cardsStep preserves custom-script cards when animation style is added or cleared (#4)", async () => {
    // 1) Start with NO animation style, draw a custom overlay card c1
    const id = await newEdit("maker", null);
    settle(id);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Keep Custom", from: 1, to: 3, mode: "overlay", script: CUSTOM_SCRIPT }],
      render: true,
    })).status).toBe(200);
    only(id);
    answers = ["OK"];
    await step();
    await drawOnMac({ pollBody: ALPHA_LISTS });
    await step();
    expect(readCards(id, "v1")).toMatchObject({ style: "custom", drawn: ["c1"], placed: ["c1"], done: true });
    settle(id);

    // Add an animation style to the edit and re-run cardsStep -> preserves c1 under anim.id (does NOT clearCards)
    asked.length = 0;
    await saveEdit({ ...readEdit(id)!, animation: anim.id });
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "cards", "maker", true, "edit_jobs");
    only(id);
    await step();
    expect(asked).toEqual([]);
    const afterStyleAdd = readCards(id, "v1")!;
    expect(afterStyleAdd).toMatchObject({ style: anim.id, drawn: ["c1"], placed: ["c1"], done: true });
    expect(existsSync(cardScriptFile(id, "v1", "c1")!)).toBe(true);
    expect(readDraft(id, "v1")!.timeline.tracks.V3?.items).toEqual([{ src: "card-c1", in: 0, len: 60, rec: 30 }]);
    settle(id);

    // 2) Add an AI card c2 alongside c1, draw c2, then CLEAR the animation style and re-run cardsStep
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Drop AI", from: 6, to: 8 }],
      render: true,
    })).status).toBe(200);
    answers = [SCRIPT, "OK"];
    only(id);
    await step();
    await drawOnMac({ pollBody: ALPHA_LISTS });
    await step();
    expect(readCards(id, "v1")?.drawn).toEqual(["c1", "c2"]);
    expect(readDraft(id, "v1")!.timeline.tracks.V2.items.some((i) => i.src === "card-c2")).toBe(true);
    settle(id);

    const e = readEdit(id)!;
    await saveEdit({ ...e, animation: null });
    enqueueJob(libraryDb(), "maker", `${id}:v1`, "cards", "maker", true, "edit_jobs");
    only(id);
    await step();
    const afterStyleClear = readCards(id, "v1")!;
    expect(afterStyleClear.style).toBe("custom");
    expect(afterStyleClear.cards?.map((c) => c.id)).toEqual(["c1"]);
    expect(afterStyleClear.drawn).toEqual(["c1"]);
    expect(existsSync(cardClipFile(id, "v1", { id: "c1", mode: "overlay" })!)).toBe(true);
    expect(existsSync(cardClipFile(id, "v1", { id: "c2" })!)).toBe(false);
    // Timeline keeps c1 on V3 and removes dropped AI card c2 from V2
    const tl = readDraft(id, "v1")!.timeline;
    expect(tl.tracks.V3?.items).toEqual([{ src: "card-c1", in: 0, len: 60, rec: 30 }]);
    expect(tl.tracks.V2.items.some((i) => i.src === "card-c2")).toBe(false);
    settle(id);
  }, 60_000);

  it("failed surgical update on an existing drawn card does not resurrect the old clip on disk into drawn (#7)", async () => {
    const id = await newEdit("maker", null);
    settle(id);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Original", from: 1, to: 3, mode: "overlay", script: CUSTOM_SCRIPT }],
      render: true,
    })).status).toBe(200);
    only(id);
    answers = ["OK"];
    await step();
    await drawOnMac({ pollBody: ALPHA_LISTS });
    await step();
    expect(readCards(id, "v1")?.drawn).toEqual(["c1"]);
    expect(existsSync(cardClipFile(id, "v1", { id: "c1", mode: "overlay" })!)).toBe(true);
    settle(id);

    // Surgical update on c1 whose draw fails (old c1.webm is still on disk!)
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ id: "c1", text: "Broken update", from: 1, to: 3, mode: "overlay", script: `function kitFrame() { broken(); }` }],
      render: true,
    })).status).toBe(200);
    only(id);
    await step();
    await drawOnMac({ pollBody: ALPHA_LISTS, skip: ["c1"], fail: "Card 1 of 1 has a script that failed (ReferenceError: broken is not defined)." });
    await step();

    const afterFail = readCards(id, "v1")!;
    expect(afterFail.drawn).toEqual([]);
    expect(afterFail.done).toBe(true);
    expect(afterFail.note).toContain("broken is not defined");
    settle(id);
  }, 60_000);

  it("syncCardsAfterCut updates at/seconds/anchor on manual move/trim and syncs at/mode/track/rev on reattachFromTimeline (#12)", async () => {
    const id = await newEdit();
    settle(id);
    const tl = timeline();
    const initialAnchor = anchorOf(tl, 2.0);
    await saveCards(id, "v1", {
      style: anim.id,
      calls: 1,
      draws: 1,
      done: true,
      width: 360,
      height: 640,
      fps: 30,
      drawn: ["c1"],
      placed: ["c1"],
      liked: [],
      cards: [
        { id: "c1", text: "Overlay card", seconds: 2, at: { from: 2, to: 4 }, anchor: initialAnchor, mode: "overlay", track: "V3", rev: 2 },
      ],
    });

    // User manually moves and trims card-c1 on V3 from 2..4 s (rec 60, len 60) to 5..6.5 s (rec 150, len 45)
    const movedTl = structuredClone(tl);
    movedTl.sources["card-c1"] = {
      versionId: "card-c1",
      name: "Overlay card",
      fps: 30,
      tc: 0,
      dur: 60,
      w: 360,
      h: 640,
      file: "cards/v1/c1.webm",
      alpha: true,
      rev: 2,
    };
    movedTl.tracks.V3 = { name: "Video 3", items: [{ src: "card-c1", in: 0, len: 45, rec: 150 }] };

    await syncCardsAfterCut(id, "v1", movedTl);
    const afterMove = readCards(id, "v1")!;
    expect(afterMove.cards?.[0]).toMatchObject({
      id: "c1",
      at: { from: 5, to: 6.5 },
      seconds: 1.5,
      anchor: anchorOf(movedTl, 5),
      mode: "overlay",
      track: "V3",
      rev: 2,
    });

    // Now restore an older revision where card-c1 was a V2 cutaway at 1..3 s with rev: 1 (while c1 is already in CardsState!)
    const restoredTl = structuredClone(tl);
    restoredTl.sources["card-c1"] = {
      versionId: "card-c1",
      name: "Overlay card",
      fps: 30,
      tc: 0,
      dur: 60,
      w: 360,
      h: 640,
      file: "cards/v1/c1.mp4",
      rev: 1,
    };
    restoredTl.tracks.V2.items = [{ src: "card-c1", in: 0, len: 60, rec: 30 }];
    const mp4Path = cardFile(id, "v1", "c1", undefined, false, "mp4")!;
    mkdirSync(path.dirname(mp4Path), { recursive: true });
    writeFileSync(mp4Path, "restored-mp4");

    await syncCardsAfterCut(id, "v1", restoredTl, { dropUndrawn: true, reattachFromTimeline: true });
    const afterRestore = readCards(id, "v1")!;
    expect(afterRestore.cards?.[0]).toMatchObject({
      id: "c1",
      at: { from: 1, to: 3 },
      seconds: 2,
      anchor: anchorOf(restoredTl, 1),
      rev: 1,
    });
    expect(afterRestore.cards?.[0]?.mode).toBeUndefined();
    expect(afterRestore.cards?.[0]?.track).toBeUndefined();
  });

  it("preserves specific timeout reason in cards note and surfaces 0-drawn animation note in Director's pass prompt (F1)", async () => {
    const { MacClaudeError } = await import("../../lib/mac-claude");
    const { cardsMissNote, directorPrompt } = await import("../chat");
    const e = await newEdit();
    answers = [
      PLAN,
      async () => {
        throw new MacClaudeError("Claude took over 5 minutes", "timeout");
      },
    ];
    await toCards(e);
    expect(jobOf(e, "cards")).toMatchObject({ state: "done" });
    const st = readCards(e, "v1")!;
    expect(st).toMatchObject({ calls: 2, draws: 0, drawn: [], done: true, note: "timed out making animation cards" });
    const edit = readEdit(e)!;
    const miss = cardsMissNote(edit, "v1");
    expect(miss).toBe("Animation note: Draft 1 drew 0 animation cards (timed out making animation cards) — fix or draw them directly with card_make.");
    expect(directorPrompt(edit.name, "v1", undefined, miss)).toContain(miss!);
    // Partial draws (1 of 2 drawn) also surface the failure note
    const cards = st.cards!;
    expect(cards.length).toBeGreaterThanOrEqual(2);
    await saveCards(e, "v1", {
      ...st,
      drawn: [cards[0]!.id],
      note: "Card 2 threw ReferenceError",
    });
    expect(cardsMissNote(edit, "v1")).toBe(`Animation note: Draft 1 only drew 1 of ${cards.length} animation cards (Card 2 threw ReferenceError) — fix or draw them directly with card_make.`);
    // Custom-script cards (style: "custom") surface failures even when no animation style is attached to the edit
    await saveCards(e, "v1", { ...st, style: "custom", drawn: [], note: "SyntaxError on line 4" });
    expect(cardsMissNote({ ...edit, animation: null, style: undefined }, "v1")).toBe(
      "Animation note: Draft 1 drew 0 animation cards (SyntaxError on line 4) — fix or draw them directly with card_make.",
    );
    // No note once all cards are drawn or when no animation style / custom script is attached
    await saveCards(e, "v1", { ...st, drawn: cards.map((c) => c.id) });
    expect(cardsMissNote(edit, "v1")).toBeUndefined();
    await saveCards(e, "v1", st);
    expect(cardsMissNote({ ...edit, animation: null, style: undefined }, "v1")).toBeUndefined();
    await call("maker", "POST", `/api/editor/${e}/stop`);
  });

  it("populates real non-zero card.audio (rms/bass/beats/fps) from active timeline audio and renders 0.2 s text-free overlays on tl.plan edits offline via headless server fallback (WS-11)", async () => {
    const prevEnabled = serverDraw.enabled;
    serverDraw.enabled = true;
    try {
      const { id } = await json<{ id: string }>(call("nomac", "POST", "/api/editor", { name: "Offline Graphic", sources: ["ver_n"] }));
      const tl = timeline();
      tl.width = 160;
      tl.height = 90;
      tl.fps = 15;
      tl.sources = { ver_n: { ...tl.sources.ver_a!, versionId: "ver_n", fps: 15 } };
      for (const t of ["V1", "A1"] as const) tl.tracks[t].items = tl.tracks[t].items.map((i) => ({ ...i, src: "ver_n" }));
      tl.tracks.V2.items = [];
      // Attach a director plan (previously skipped by cardsStep)
      tl.plan = { version: 1, shots: [{ id: "s1", duration: 12, clip: { src: "ver_n", in: 0 } }] } as unknown as Timeline["plan"];
      await saveDraft(id, "v1", { timeline: tl, notes: [] });

      const squiggleScript = `function kitFrame(t, card) {
        const s = document.getElementById("stage");
        const rms = (card.audio && card.audio.rms && card.audio.rms[0]) || 0.3;
        s.innerHTML = '<svg width="' + card.width + '" height="' + card.height + '">'
          + '<path d="M10 45 Q80 ' + Math.round(10 + rms * 50) + ' 150 45" stroke="#ff2e63" stroke-width="8" fill="none"/></svg>';
      }`;

      const req = await call("nomac", "POST", `/api/editor/${id}/drafts/v1/cards`, {
        cards: [{ text: "", from: 1.0, to: 1.2, mode: "overlay", track: "V3", note: "meme squiggle", script: squiggleScript }],
        render: true,
      });
      expect(req.status).toBe(200);

      // Run worker step for nomac (zero online Macs; Vision QA inspects server-rendered stills offline)
      let observedDraw: CardsDraw | null = null;
      const origRender = serverDraw.render;
      serverDraw.render = async (draw, outDir, signal) => {
        observedDraw = draw;
        return origRender(draw, outDir, signal);
      };
      answers = ["OK"];
      try {
        only(id);
        await step();
      } finally {
        serverDraw.render = origRender;
      }

      expect(asked).toHaveLength(1);
      expect(asked[0]!.images).toHaveLength(1);
      expect(asked[0]!.text).toContain(squiggleScript);
      expect(observedDraw).not.toBeNull();
      const audio = observedDraw!.cards[0]?.content.audio;
      expect(audio).toBeDefined();
      expect(audio!.fps).toBe(15);
      expect(audio!.rms.length).toBeGreaterThanOrEqual(3);
      expect(Math.max(...audio!.rms)).toBeGreaterThan(0.05);

      expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
      expect(jobOf(id, CARDS_DRAW_KIND)).toBeUndefined();
      expect(jobOf(id, "post")).toMatchObject({ state: "queued" });
      expect(readCards(id, "v1")).toMatchObject({ style: "custom", drawn: ["c1"], placed: ["c1"], done: true });

      const clipPath = cardClipFile(id, "v1", { id: "c1", mode: "overlay" })!;
      expect(existsSync(clipPath)).toBe(true);
      expect(readFileSync(clipPath).subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);
      const placedTl = readDraft(id, "v1")!.timeline;
      expect(placedTl.sources["card-c1"]).toMatchObject({ file: "cards/v1/c1.webm", alpha: true });
      expect(placedTl.tracks.V3?.items).toEqual([{ src: "card-c1", in: 0, len: 3, rec: 15 }]);
      await call("nomac", "POST", `/api/editor/${id}/stop`);
    } finally {
      serverDraw.enabled = prevEnabled;
    }
  }, 60_000);

  it("falls back to serverDraw on attempt 1 when an older Mac rejects a >30 s card sheet", async () => {
    const prevEnabled = serverDraw.enabled;
    const origRender = serverDraw.render;
    serverDraw.enabled = true;
    try {
      const id = await newEdit();
      await call("maker", "POST", `/api/editor/${id}/stop`);
      const tl = readDraft(id, "v1")!.timeline;
      // 60 s timeline so a 50 s card fits cleanly
      tl.sources.ver_a!.dur = 1800;
      tl.tracks.V1.items = [{ src: "ver_a", in: 0, len: 1800, rec: 0 }];
      tl.tracks.A1.items = [{ src: "ver_a", in: 0, len: 1800, rec: 0 }];
      tl.tracks.V2.items = [];
      await saveDraft(id, "v1", { timeline: tl, notes: [] });

      const req = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
        cards: [{ text: "Paper story", from: 0, to: 50, script: SCRIPT }],
        render: true,
      });
      expect(req.status).toBe(200);
      only(id);
      await step();
      expect(jobOf(id, CARDS_DRAW_KIND)).toMatchObject({ state: "queued" });

      // Simulate an older Mac app rejecting the 50 s sheet: fails terminally on attempt 1 (no 3x retry loop)
      await drawOnMac({
        fail: "This edit's cards can't be drawn on this Mac: a card's length must be up to 30 seconds.",
        skip: ["c1"],
        pollBody: { blobs: true, editor: [CARDS_DRAW_KIND, CARDS_ALPHA_KIND] },
      });
      expect(jobOf(id, CARDS_DRAW_KIND)).toMatchObject({ state: "failed" });

      // cardsStep wakes and transparently falls back to serverDraw
      let serverCalls = 0;
      serverDraw.render = async (draw, outDir) => {
        serverCalls++;
        expect(draw.cards[0]?.seconds).toBe(50);
        const { copyFile, mkdir: mk } = await import("node:fs/promises");
        await mk(outDir, { recursive: true });
        await copyFile(path.join(dir, "card-red-2.4.mp4"), path.join(outDir, "c1.mp4"));
        for (const s of ["first", "middle", "last"]) await copyFile(red, path.join(outDir, `c1.${s}.png`));
        return { arrived: ["c1"], engine: "playwright" };
      };
      answers = ["OK"];
      await step();
      expect(serverCalls).toBe(1);
      expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
      expect(jobOf(id, "post")).toMatchObject({ state: "queued" });
      expect(readCards(id, "v1")).toMatchObject({ drawn: ["c1"], placed: ["c1"], done: true });
      await call("maker", "POST", `/api/editor/${id}/stop`);
    } finally {
      serverDraw.render = origRender;
      serverDraw.enabled = prevEnabled;
    }
  });

  it("fails cards terminally instead of filing an all-black video when 0 cards draw on an audio-only timeline", async () => {
    const prevEnabled = serverDraw.enabled;
    serverDraw.enabled = false;
    try {
      const id = await newEdit();
      await call("maker", "POST", `/api/editor/${id}/stop`);
      const tl = readDraft(id, "v1")!.timeline;
      // Audio-only voiceover: w=0, h=0 on V1, no B-roll or images
      tl.sources.ver_a = { ...tl.sources.ver_a!, w: 0, h: 0 };
      tl.tracks.V2.items = [];
      await saveDraft(id, "v1", { timeline: tl, notes: [] });

      const req = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
        cards: [{ text: "Paper story", from: 0, to: 10, script: SCRIPT }],
        render: true,
      });
      expect(req.status).toBe(200);
      only(id);
      await step();

      // Mac fails to draw the custom script
      await drawOnMac({
        fail: "Card 1 of 1 has a script that failed (ReferenceError: x is not defined).",
        skip: ["c1"],
        pollBody: { blobs: true, editor: [CARDS_DRAW_KIND, CARDS_ALPHA_KIND] },
      });
      await step();
      expect(jobOf(id, "cards")).toMatchObject({ state: "failed", error: "Card 1 of 1 has a script that failed (ReferenceError: x is not defined)." });
      // Must NOT queue post/preview/file to prevent overwriting Review with a 100% black video
      expect(jobOf(id, "post")).toBeUndefined();
      expect(jobOf(id, "preview")).toBeUndefined();
    } finally {
      serverDraw.enabled = prevEnabled;
    }
  });

  it("runs Vision QA over custom-script rendered stills and auto-fixes blank/clipped cards without looping", async () => {
    const brokenScript = `function kitFrame(t, card) { /* draws blank/clipped frame */ }`;
    const fixedScript = `function kitFrame(t, card) { ctx.fillStyle = "#fff"; ctx.font = "bold 48px sans-serif"; ctx.fillText(card.text, 40, 200); }`;

    // Edit with NO animation style (style === "custom", style object is null)
    const id = await newEdit("maker", null);
    settle(id);
    const req = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Big headline", from: 1, to: 3, mode: "overlay", script: brokenScript }],
      render: true,
    });
    expect(req.status).toBe(200);

    // Attempt 1: draws custom script directly (0 AI calls before draw)
    only(id);
    await step();
    expect(asked).toEqual([]);

    const firstSheet = await drawOnMac({ pollBody: ALPHA_LISTS });
    expect(firstSheet.cards[0]?.script).toBe(brokenScript);

    // Vision QA sees the rendered stills sheet + brokenScript and returns fixedScript
    answers = [fixedScript];
    await step();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.images).toHaveLength(1);
    expect(asked[0]!.text).toContain(`The script:\n${brokenScript}`);
    // Fixed script is persisted to scripts/c1.js and a redraw is queued
    expect(readFileSync(cardScriptFile(id, "v1", "c1")!, "utf8")).toBe(fixedScript);
    expect(readCards(id, "v1")).toMatchObject({ looked: true, calls: 1, draws: 2 });
    expect(readCards(id, "v1")?.done).toBeFalsy();
    expect(jobOf(id, CARDS_DRAW_KIND)).toMatchObject({ state: "queued" });

    // Attempt 2: Mac receives the Vision-fixed script and renders the corrected stills + clip
    const secondSheet = await drawOnMac({ pollBody: ALPHA_LISTS });
    expect(secondSheet.script).toBe("");
    expect(secondSheet.cards[0]?.script).toBe(fixedScript);

    // Completes after the single QA fix pass without looping Vision QA again
    await step();
    expect(asked).toHaveLength(1);
    expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
    expect(readCards(id, "v1")).toMatchObject({
      style: "custom",
      calls: 1,
      draws: 2,
      looked: true,
      drawn: ["c1"],
      placed: ["c1"],
      done: true,
    });
    expect(readDraft(id, "v1")!.timeline.tracks.V3?.items).toEqual([{ src: "card-c1", in: 0, len: 60, rec: 30 }]);
    settle(id);
  }, 60_000);

  it("stages cues in draw/, promotes atomically via takeDraw, does not leak failed draws, and cleans up on replan (REM-02)", async () => {
    const script = `function kitFrame(t, card) { ctx.fillStyle = "#fff"; ctx.fillText(card.text, 20, 40); }`;
    const id = await newEdit("maker", null);
    settle(id);
    const req = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Cue Test", from: 1, to: 3, mode: "overlay", script }],
      render: true,
    });
    expect(req.status).toBe(200);

    only(id);
    await step();
    await drawOnMac({
      pollBody: ALPHA_LISTS,
      cuesByCard: {
        c1: [
          { at: 0.45, kind: "impact", label: "title lands" },
          { at: 1.2, kind: "whoosh", label: "wipe out" },
        ],
      },
    });
    // Staged in draw/ before takeDraw runs; live cues not prematurely mutated
    expect(readCardCues(id, "v1", "c1")).toEqual([]);
    expect(readCardCues(id, "v1", "c1", undefined, true)).toEqual([
      { at: 0.45, kind: "impact", label: "title lands" },
      { at: 1.2, kind: "whoosh", label: "wipe out" },
    ]);

    // Vision QA approves as-is ("OK"), step runs takeDraw and promotes cues atomically
    answers = ["OK"];
    await step();
    expect(readCardCues(id, "v1", "c1")).toEqual([
      { at: 0.45, kind: "impact", label: "title lands" },
      { at: 1.2, kind: "whoosh", label: "wipe out" },
    ]);

    // End-to-end laySfx frame alignment from HTTP-uploaded cues (card starts at from=1.0 s -> cues at 1.45 s and 2.20 s) (REM-21 Gate 3)
    const { laySfx } = await import("../bed");
    const { SFX_TRACKS } = await import("../sfx");
    const draftAfterDraw = readDraft(id, "v1")!;
    const fps = draftAfterDraw.timeline.fps;
    const withSfx = laySfx(
      draftAfterDraw.timeline,
      [
        { type: "hit", src: { versionId: "sfx-hit-e2e", name: "Impact Hit", fps, tc: 0, dur: 20, w: 0, h: 0 } },
        { type: "whoosh", src: { versionId: "sfx-whoosh-e2e", name: "Whoosh Wipe", fps, tc: 0, dur: 20, w: 0, h: 0 } },
      ],
      { editId: id, variant: "v1" },
    );
    const placedSfx = SFX_TRACKS.flatMap((tid) => withSfx.tracks[tid]?.items ?? []);
    expect(placedSfx).toHaveLength(2);
    const hitSfx = placedSfx.find((it) => it.src === "sfx-hit-e2e")!;
    const whooshSfx = placedSfx.find((it) => it.src === "sfx-whoosh-e2e")!;
    expect(Math.abs(hitSfx.rec - Math.round((1 + 0.45) * fps))).toBeLessThanOrEqual(1);
    expect(Math.abs(whooshSfx.rec - Math.round((1 + 1.2) * fps))).toBeLessThanOrEqual(1);

    // resetCardsForReplan clears .cues.json for non-`at` cards
    const st = readCards(id, "v1")!;
    const stripped = { ...st, cards: st.cards!.map((c) => ({ ...c, at: undefined })) };
    await resetCardsForReplan(id, "v1", stripped);
    expect(readCardCues(id, "v1", "c1")).toEqual([]);
    settle(id);
  }, 30_000);

  it("reviews distinct custom card scripts independently in Vision QA without overwriting other cards (REM-01)", async () => {
    const scriptA = `function kitFrame(t, card) { const s = document.getElementById("stage"); s.style.background = "#111"; s.textContent = "A:" + card.text; }`;
    const fixedA = `function kitFrame(t, card) { const s = document.getElementById("stage"); s.style.background = "#222"; s.textContent = "A-FIXED:" + card.text; }`;
    const scriptB = `function kitFrame(t, card) { const s = document.getElementById("stage"); s.style.background = "#333"; s.textContent = "B:" + card.text; }`;

    const id = await newEdit("maker", null);
    settle(id);
    const req = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [
        { text: "Card One", from: 1, to: 3, mode: "overlay", script: scriptA },
        { text: "Card Two", from: 4, to: 6, mode: "overlay", script: scriptB },
      ],
      render: true,
    });
    expect(req.status).toBe(200);

    only(id);
    await step();
    const firstSheet = await drawOnMac({ pollBody: ALPHA_LISTS });
    expect(firstSheet.cards.map((c) => c.id)).toEqual(["c1", "c2"]);

    // Vision QA runs once per distinct script: fixes c1, leaves c2 ("OK") untouched
    answers = [fixedA, "OK"];
    await step();
    expect(asked).toHaveLength(2);
    expect(asked[0]!.text).toContain(scriptA);
    expect(asked[0]!.text).not.toContain(scriptB);
    expect(asked[1]!.text).toContain(scriptB);
    expect(asked[1]!.text).not.toContain(scriptA);

    // c1 gets fixedA; c2 keeps scriptB intact and is marked kept so only c1 redraws
    expect(readFileSync(cardScriptFile(id, "v1", "c1")!, "utf8")).toBe(fixedA);
    expect(readFileSync(cardScriptFile(id, "v1", "c2")!, "utf8")).toBe(scriptB);

    const secondSheet = await drawOnMac({ pollBody: ALPHA_LISTS });
    expect(secondSheet.cards.map((c) => c.id)).toEqual(["c1"]);
    expect(secondSheet.cards[0]?.script).toBe(fixedA);

    await step();
    expect(jobOf(id, "cards")).toMatchObject({ state: "done" });
    expect(readFileSync(cardScriptFile(id, "v1", "c2")!, "utf8")).toBe(scriptB);
    settle(id);
  }, 60_000);

  it("builds a Vision QA contact sheet locally when localFallback is enabled and no Mac is online", async () => {
    const { lookSheet } = await import("./step");
    const { cardFile } = await import("./state");
    const { createCanvas } = await import("@napi-rs/canvas");
    const editId = `offline_sheet_${Date.now()}`;
    const c = createCanvas(640, 360);
    const g = c.getContext("2d");
    g.fillStyle = "#224488";
    g.fillRect(0, 0, 640, 360);
    const png = c.toBuffer("image/png");
    for (const s of ["first", "middle", "last"] as const) {
      const f = cardFile(editId, "v1", "c1", s)!;
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, png);
    }
    const sheet = await lookSheet("no_mac_user", editId, "v1", ["c1"], 1920, 1080, true);
    expect(sheet.columns).toBe(false);
    const jpg = Buffer.from(sheet.image.jpegBase64, "base64");
    // Valid JPEG SOI marker (0xFF 0xD8)
    expect(jpg[0]).toBe(0xff);
    expect(jpg[1]).toBe(0xd8);
    expect(jpg.length).toBeGreaterThan(200);
  }, 30_000);

  it("refuses local lookSheet and tileAndFitLookSheet fallback on Cloud", async () => {
    const { lookSheet } = await import("./step");
    const { Waiting } = await import("../analyze");
    const { tileAndFitLookSheet } = await import("../generate");
    const { cardFile } = await import("./state");
    const { createCanvas } = await import("@napi-rs/canvas");
    const editId = `cloud_sheet_${Date.now()}`;
    const c = createCanvas(320, 180);
    const png = c.toBuffer("image/png");
    for (const s of ["first", "middle", "last"] as const) {
      const f = cardFile(editId, "v1", "c1", s)!;
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, png);
    }
    vi.stubEnv("CT_SERVER", "cloud");
    try {
      await expect(lookSheet("no_mac_user", editId, "v1", ["c1"], 1920, 1080, true)).rejects.toBeInstanceOf(Waiting);
      await expect(
        tileAndFitLookSheet(path.dirname(cardFile(editId, "v1", "c1", "first")!), "/tmp/x.png", "/tmp/x.jpg", 304, 3, 1, 2048, 600_000),
      ).rejects.toThrow(/disabled on Cloud/i);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
