import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Edit, Timeline } from "../../../contracts/editor";
import type { AnimationStyle } from "../../../contracts/editor-styles";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-cards-routes-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-cards-routes-test-secret";

const { createUser, setOff } = await import("../../users");
const app = (await import("../../boot")).default;
const rootReplaced = (await import("../../lib/plugin")).pluginReplaces("/api/editor");
const { libraryDb } = await import("../../library/db");
const { readDraft, saveDraft } = await import("../store");
const { emptyTracks } = await import("../timeline");
const { CARD_NOTE_MAX, cardClipFile, cardFile, cardScriptFile, clearCards, MAX_CARDS, readCards, saveCards } = await import("./state");

const cookies: Record<string, string> = {};
async function login(username: string) {
  setOff(createUser(username, "password1", { role: "user" }), []);
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "password1" }),
  });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}

const call = (user: string, method: string, url: string, body?: unknown) =>
  app.request(url, {
    method,
    headers: { cookie: cookies[user]!, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const json = async <T = any>(r: Response | Promise<Response>): Promise<T> => (await r).json() as Promise<T>;
const settle = (id: string) =>
  void libraryDb().prepare("UPDATE edit_jobs SET state = 'failed', error = 'Stopped' WHERE edit_id = ? AND state IN ('queued', 'running')").run(id);
const activeJobs = (id: string) =>
  libraryDb().prepare("SELECT kind, state FROM edit_jobs WHERE edit_id = ? AND state IN ('queued', 'running') ORDER BY id").all(id) as { kind: string; state: string }[];

const baseTimeline = (): Timeline => ({
  name: "Cards Route v1",
  fps: 30,
  width: 1080,
  height: 1920,
  sources: {
    ver_a1: { versionId: "ver_a1", name: "Take 1", fps: 30, tc: 0, dur: 600, w: 1080, h: 1920 },
  },
  tracks: {
    ...emptyTracks(),
    V1: { name: "Speaker", items: [{ src: "ver_a1", in: 0, len: 360, rec: 0, link: "c1" }] },
    A1: { name: "Voice", items: [{ src: "ver_a1", in: 0, len: 360, rec: 0, link: "c1" }] },
  },
  markers: [],
});

let anim: AnimationStyle;

async function makeEditWithDraft(tl: Timeline = baseTimeline()): Promise<string> {
  const { id } = await json<{ id: string }>(call("maker", "POST", "/api/editor", { name: "Cards Test", sources: ["ver_a1"], animation: anim.id }));
  await saveDraft(id, "v1", { timeline: tl, notes: [] });
  return id;
}

beforeAll(async () => {
  await login("maker");
  await login("other");
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_m', 'maker', 'M', 'local', '{"upload":"all"}', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES ('ast_a1', 'lib_m', 'video', 'Take 1', 'maker', 0, NULL);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_a1', 'ast_a1', 1, 'k1', 1, 'x1', 'ready', 'maker', 0);
  `);
  anim = await json<AnimationStyle>(call("maker", "POST", "/api/editor/animation-styles", { name: "Kinetic", brief: "Clean white text." }));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(rootReplaced)("cards routes staging, render kind, and restore re-attachment", () => {
  it("double POST /cards with render: false preserves both staged cards, rejects overlaps and MAX_CARDS overflow, and /render queues cards with step: 'cards'", async () => {
    const id = await makeEditWithDraft();

    const r1 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Card One", from: 1, to: 3 }],
      render: false,
    });
    expect(r1.status).toBe(200);
    expect(await json(r1)).toMatchObject({ staged: true });
    expect(activeJobs(id)).toEqual([]);

    const r2 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Card Two", from: 5, to: 7 }],
      render: false,
    });
    expect(r2.status).toBe(200);
    expect(await json(r2)).toMatchObject({ staged: true });
    expect(activeJobs(id)).toEqual([]);

    const st = readCards(id, "v1")!;
    expect(st.cards?.map((c) => [c.id, c.text])).toEqual([
      ["c1", "Card One"],
      ["c2", "Card Two"],
    ]);
    expect(st.drawn).toEqual([]);
    expect(st.kept).toEqual([]);

    // Overlap against either previously staged undrawn card is refused
    const overlap1 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Overlap One", from: 2, to: 4 }],
      render: false,
    });
    expect(overlap1.status).toBe(400);
    const overlap2 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Overlap Two", from: 6, to: 8 }],
      render: false,
    });
    expect(overlap2.status).toBe(400);

    // Exceeding MAX_CARDS across 2 staged + (MAX_CARDS - 1) new valid cards is refused with MAX_CARDS error
    const overflowTracks = ["V3", "V4", "V5", "V6", "V7", "V8", "V9"] as const;
    const perTrack = Math.ceil((MAX_CARDS - 1) / overflowTracks.length);
    const extraCards = Array.from({ length: MAX_CARDS - 1 }, (_, i) => ({
      text: `Extra ${i + 1}`,
      from: (i % perTrack) * 0.5,
      to: (i % perTrack) * 0.5 + 0.3,
      mode: "overlay",
      track: overflowTracks[Math.floor(i / perTrack)]!,
    }));
    const tooMany = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: extraCards,
      render: false,
    });
    expect(tooMany.status).toBe(400);
    expect((await json(tooMany)).error).toContain(String(MAX_CARDS));

    // POST /render queues "cards" (not "post") and returns step: "cards"
    const rendered = await call("maker", "POST", `/api/editor/${id}/drafts/v1/render`, {});
    expect(rendered.status).toBe(200);
    expect(await json(rendered)).toMatchObject({ step: "cards" });
    expect(activeJobs(id)).toEqual([{ kind: "cards", state: "queued" }]);
    settle(id);
  });

  it("POST /cut with render: true queues 'cards' when undrawn staged cards exist, and /render returns step: 'post' once drawn", async () => {
    const id = await makeEditWithDraft();

    // Stage a cut, then stage a card
    const cut1 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cut`, {
      edits: [{ key: "V1:0", tail: -30 }],
      render: false,
    });
    expect(cut1.status).toBe(200);
    expect(await json(cut1)).toMatchObject({ staged: true });

    const stagedCard = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Big Point", from: 1, to: 3 }],
      render: false,
    });
    expect(stagedCard.status).toBe(200);
    expect(activeJobs(id)).toEqual([]);

    // Now cut with render: true -> must queue "cards", NOT "post"
    const cut2 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cut`, {
      edits: [{ key: "V1:0", tail: -30 }],
      render: true,
    });
    expect(cut2.status).toBe(200);
    expect(activeJobs(id)).toEqual([{ kind: "cards", state: "queued" }]);
    settle(id);

    // Once all cards are drawn, POST /render queues "post" and returns step: "post"
    const st = readCards(id, "v1")!;
    await saveCards(id, "v1", { ...st, drawn: ["c1"], done: true });
    const renderPost = await call("maker", "POST", `/api/editor/${id}/drafts/v1/render`, {});
    expect(renderPost.status).toBe(200);
    expect(await json(renderPost)).toMatchObject({ step: "post" });
    expect(activeJobs(id)).toEqual([{ kind: "post", state: "queued" }]);
    settle(id);
  });

  it("POST /restore re-attaches restored V2 cards into CardsState (even when cleared), preventing c1 ID reuse on next POST /cards", async () => {
    const tlWithCard = baseTimeline();
    tlWithCard.sources["card-c1"] = {
      versionId: "card-c1",
      name: "Card 1",
      fps: 30,
      tc: 0,
      dur: 60,
      w: 1080,
      h: 1920,
      file: "cards/v1/c1.mp4",
      sound: false,
    };
    tlWithCard.tracks.V2.items = [{ src: "card-c1", in: 0, len: 60, rec: 30 }];

    const id = await makeEditWithDraft(tlWithCard);
    const c1File = cardFile(id, "v1", "c1")!;
    mkdirSync(path.dirname(c1File), { recursive: true });
    writeFileSync(c1File, "card-mp4");
    await saveCards(id, "v1", {
      style: anim.id,
      calls: 2,
      draws: 1,
      done: true,
      width: 1080,
      height: 1920,
      fps: 30,
      drawn: ["c1"],
      placed: ["c1"],
      liked: [],
      cards: [{ id: "c1", text: "Card 1", seconds: 2, at: { from: 1, to: 3 }, anchor: { src: "ver_a1", in: 30 } }],
    });

    // Delete card-c1 via /cut (saves rev 1 with card-c1, removes c1 from CardsState)
    const delRes = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cut`, {
      edits: [{ key: "V2:30", remove: true }],
      render: false,
    });
    expect(delRes.status).toBe(200);
    expect(readDraft(id, "v1")!.timeline.tracks.V2.items).toEqual([]);
    expect(readCards(id, "v1")!.cards).toEqual([]);
    expect(readCards(id, "v1")!.drawn).toEqual([]);

    // Restore rev 1 -> re-attaches c1 into CardsState
    const restoreRes = await call("maker", "POST", `/api/editor/${id}/drafts/v1/restore`, { rev: 1, render: false });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.headers.get("etag")).toBe('"rev-3"');
    const restoreBody = await json<Edit & { restored?: boolean; rev?: number; restoredFromRev?: number; staged?: boolean; queued?: boolean }>(restoreRes);
    expect(restoreBody).toMatchObject({ restored: true, rev: 3, restoredFromRev: 1, staged: true, queued: false });
    expect(restoreBody.cards?.v1?.cards).toEqual([{ id: "c1", text: "Card 1", liked: false, from: 1, to: 3 }]);

    const afterRestore = readCards(id, "v1")!;
    expect(afterRestore.drawn).toEqual(["c1"]);
    expect(afterRestore.placed).toEqual(["c1"]);
    expect(afterRestore.cards).toMatchObject([{ id: "c1", text: "Card 1", at: { from: 1, to: 3 } }]);

    // Next POST /cards (replace: false) MUST pick c2, preserving c1
    const addRes = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Second Card", from: 6, to: 8 }],
      render: false,
    });
    expect(addRes.status).toBe(200);
    const afterAdd = readCards(id, "v1")!;
    expect(afterAdd.cards?.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(afterAdd.drawn).toEqual(["c1"]);
    expect(afterAdd.kept).toEqual(["c1"]);

    // Also verify re-attachment works when CardsState was completely cleared (null) while card file still exists on disk
    await clearCards(id, "v1");
    mkdirSync(path.dirname(c1File), { recursive: true });
    writeFileSync(c1File, "card-mp4");
    expect(readCards(id, "v1")).toBeNull();
    const restoreFromNull = await call("maker", "POST", `/api/editor/${id}/drafts/v1/restore`, { rev: 1, render: false });
    expect(restoreFromNull.status).toBe(200);
    const recreated = readCards(id, "v1")!;
    expect(recreated).not.toBeNull();
    expect(recreated.style).toBe(anim.id);
    expect(recreated.drawn).toEqual(["c1"]);
    expect(recreated.placed).toEqual(["c1"]);
    expect(recreated.kept).toEqual(["c1"]);
    expect(recreated.done).toBe(true);
    expect(recreated.width).toBeGreaterThan(0);
    expect(recreated.height).toBeGreaterThan(0);
    expect(recreated.fps).toBe(30);

    // When the card's MP4 was deleted from disk (e.g. after clearCards), POST /restore scrubs the missing source and V2 item so preview never crashes
    await clearCards(id, "v1");
    const restoreMissing = await call("maker", "POST", `/api/editor/${id}/drafts/v1/restore`, { rev: 1, render: false });
    expect(restoreMissing.status).toBe(200);
    const scrubbed = readDraft(id, "v1")!;
    expect(scrubbed.timeline.sources["card-c1"]).toBeUndefined();
    expect(scrubbed.timeline.tracks.V2.items).toEqual([]);
  });

  it("accepts card to within 1-frame rounding tolerance of cutEnd on 29.97 fps timelines", async () => {
    const tl = baseTimeline();
    tl.fps = 29.97;
    tl.sources.ver_a1!.fps = 29.97;
    tl.tracks.V1.items = [{ src: "ver_a1", in: 0, len: 300, rec: 0, link: "c1" }]; // dur = 300 / 29.97 = 10.01001...
    tl.tracks.A1.items = [{ src: "ver_a1", in: 0, len: 300, rec: 0, link: "c1" }];
    const id = await makeEditWithDraft(tl);
    // 10.02 is 2-decimal rounded UI display slightly past 10.01001, within 1 frame (0.033s)
    const res = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Outro Card", from: 8, to: 10.02 }],
      render: false,
    });
    expect(res.status).toBe(200);
    const st = readCards(id, "v1")!;
    expect(st.cards?.[0]?.at?.to).toBeCloseTo(300 / 29.97, 5);
  });

  it("supports multi-track overlays, per-track overlap validation, and rejects invalid mode/track/note/script fields", async () => {
    const id = await makeEditWithDraft();

    // Simultaneous overlays on V3 (default for overlay) and V4 at identical timestamps are allowed
    const ok = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [
        { text: "Lower third", from: 1, to: 4, mode: "overlay", note: "bottom-left pill" },
        { text: "Top badge", from: 1, to: 4, mode: "overlay", track: "V4" },
        { text: "Full cutaway", from: 1, to: 4, mode: "cutaway" },
      ],
      render: false,
    });
    expect(ok.status).toBe(200);
    const st = readCards(id, "v1")!;
    expect(st.cards).toMatchObject([
      { id: "c1", text: "Lower third", mode: "overlay", track: "V3", note: "bottom-left pill" },
      { id: "c2", text: "Top badge", mode: "overlay", track: "V4" },
      { id: "c3", text: "Full cutaway" }, // default V2 cutaway omits mode/track
    ]);
    expect(st.cards?.[2]?.mode).toBeUndefined();
    expect(st.cards?.[2]?.track).toBeUndefined();

    // Same-track overlap against kept V3 overlay is refused, while V5 at same timestamps succeeds
    const clashV3 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "V3 clash", from: 2, to: 5, mode: "overlay" }],
      render: false,
    });
    expect(clashV3.status).toBe(400);
    expect((await json(clashV3)).error).toMatch(/V3/);

    const okV5 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "V5 badge", from: 2, to: 5, mode: "overlay", track: "V5" }],
      render: false,
    });
    expect(okV5.status).toBe(200);

    // Validation failures
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, { cards: [{ text: "Bad mode", from: 6, to: 8, mode: "sticker" }], render: false })).status).toBe(400);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, { cards: [{ text: "Bad track", from: 6, to: 8, track: "V1" }], render: false })).status).toBe(400);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, { cards: [{ text: "Bad track", from: 6, to: 8, track: "V10" }], render: false })).status).toBe(400);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, { cards: [{ text: "Long note", from: 6, to: 8, note: "n".repeat(CARD_NOTE_MAX + 1) }], render: false })).status).toBe(400);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, { cards: [{ text: "Bad script", from: 6, to: 8, script: "const x = 1;" }], render: false })).status).toBe(400);
  });

  it("performs surgical updates by id while preserving other cards, rev, omitted fields, and per-card scripts", async () => {
    const id = await makeEditWithDraft();
    const customJs = `function kitFrame(t, card) { document.getElementById("stage").textContent = card.text; }`;

    // Stage two drawn cards (c1 overlay on V4 with rev: 2, c2 cutaway on V2 with rev: 1) and one undrawn c3
    await saveCards(id, "v1", {
      style: anim.id,
      calls: 2,
      draws: 1,
      done: true,
      width: 1080,
      height: 1920,
      fps: 30,
      drawn: ["c1", "c2"],
      placed: ["c1", "c2"],
      liked: [],
      cards: [
        { id: "c1", text: "Old overlay", seconds: 2, at: { from: 1, to: 3 }, mode: "overlay", track: "V4", note: "old dir", rev: 2 },
        { id: "c2", text: "Keep cutaway", seconds: 2, at: { from: 5, to: 7 }, rev: 1 },
        { id: "c3", text: "Staged card", seconds: 2, at: { from: 8, to: 10 }, mode: "overlay", track: "V3" },
      ],
    });

    // Reject id with replace: true, invalid id, unknown id, duplicate id
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, { cards: [{ id: "c1", from: 1, to: 3 }], replace: true, render: false })).status).toBe(400);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, { cards: [{ id: "c99", from: 1, to: 3 }], render: false })).status).toBe(400);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, { cards: [{ id: "c9", from: 1, to: 3 }], render: false })).status).toBe(400);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, { cards: [{ id: "c1", from: 1, to: 3 }, { id: "c1", from: 3, to: 5 }], render: false })).status).toBe(400);

    // Surgical update of c1: omit text/mode/track/note -> reuses them, preserves rev: 2, writes per-card script, keeps c2 drawn & c3 intact
    const upd1 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ id: "c1", from: 1.5, to: 4, script: customJs }],
      render: false,
    });
    expect(upd1.status).toBe(200);
    const st1 = readCards(id, "v1")!;
    expect(st1.drawn).toEqual(["c2"]);
    expect(st1.kept).toEqual(["c2"]);
    expect(st1.cards?.map((c) => c.id)).toEqual(["c2", "c3", "c1"]);
    const updatedC1 = st1.cards!.find((c) => c.id === "c1")!;
    expect(updatedC1).toMatchObject({
      id: "c1",
      text: "Old overlay",
      mode: "overlay",
      track: "V4",
      note: "old dir",
      customScript: true,
      rev: 2,
      at: { from: 1.5, to: 4 },
    });
    const scriptPath = cardScriptFile(id, "v1", "c1")!;
    expect(existsSync(scriptPath)).toBe(true);
    expect(readFileSync(scriptPath, "utf8")).toBe(customJs);

    // Switching c1 mode from overlay -> cutaway without track moves it to V2 and clears stale customScript file
    const upd2 = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ id: "c1", text: "Now cutaway", from: 1, to: 3, mode: "cutaway" }],
      render: false,
    });
    expect(upd2.status).toBe(200);
    const st2 = readCards(id, "v1")!;
    const c1After = st2.cards!.find((c) => c.id === "c1")!;
    expect(c1After.text).toBe("Now cutaway");
    expect(c1After.mode).toBeUndefined();
    expect(c1After.track).toBeUndefined();
    expect(c1After.customScript).toBeUndefined();
    expect(c1After.rev).toBe(2);
    expect(existsSync(scriptPath)).toBe(false);
  });

  it("allows custom-scripted cards on an edit with no animation style (style: 'custom'), while still requiring animation style otherwise", async () => {
    const { id } = await json<{ id: string }>(call("maker", "POST", "/api/editor", { name: "No Style Edit", sources: ["ver_a1"] }));
    await saveDraft(id, "v1", { timeline: baseTimeline(), notes: [] });
    const script = `function kitFrame(t, card) { document.getElementById("stage").textContent = card.text; }`;

    // Without scripts -> refused because no animation style
    const noScript = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Needs style", from: 1, to: 3 }],
      render: false,
    });
    expect(noScript.status).toBe(400);

    // With script on every card -> accepted with style: "custom"
    const withScript = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Custom overlay", from: 1, to: 3, mode: "overlay", script }],
      render: false,
    });
    expect(withScript.status).toBe(200);
    const st = readCards(id, "v1")!;
    expect(st.style).toBe("custom");
    expect(st.cards?.[0]).toMatchObject({ id: "c1", mode: "overlay", track: "V3", customScript: true });
    expect(readFileSync(cardScriptFile(id, "v1", "c1")!, "utf8")).toBe(script);
  });

  it("GET /:id/cards/:variant/:card/clip serves MP4 & WebM clips with Range support, no-store cache header, and auth/drawn checks", async () => {
    const id = await makeEditWithDraft();
    const mp4Bytes = Buffer.from("0123456789abcdef"); // 16 bytes
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]); // 10 bytes

    await saveCards(id, "v1", {
      style: anim.id,
      calls: 1,
      draws: 1,
      done: true,
      drawn: ["c1", "c2"],
      liked: [],
      cards: [
        { id: "c1", text: "Cutaway", seconds: 2, at: { from: 1, to: 3 } },
        { id: "c2", text: "Overlay", seconds: 2, at: { from: 4, to: 6 }, mode: "overlay", track: "V3" },
        { id: "c3", text: "Undrawn", seconds: 2, at: { from: 7, to: 9 } },
      ],
    });
    const c1Path = cardClipFile(id, "v1", { id: "c1" })!;
    const c2Path = cardClipFile(id, "v1", { id: "c2", mode: "overlay" })!;
    mkdirSync(path.dirname(c1Path), { recursive: true });
    writeFileSync(c1Path, mp4Bytes);
    writeFileSync(c2Path, webmBytes);

    // Full MP4 (200)
    const fullMp4 = await call("maker", "GET", `/api/editor/${id}/cards/v1/c1/clip`);
    expect(fullMp4.status).toBe(200);
    expect(fullMp4.headers.get("content-type")).toBe("video/mp4");
    expect(fullMp4.headers.get("cache-control")).toBe("no-store");
    expect(fullMp4.headers.get("accept-ranges")).toBe("bytes");
    expect(fullMp4.headers.get("content-length")).toBe(String(mp4Bytes.length));
    expect(Buffer.from(await fullMp4.arrayBuffer())).toEqual(mp4Bytes);

    // Full WebM (200)
    const fullWebm = await call("maker", "GET", `/api/editor/${id}/cards/v1/c2/clip`);
    expect(fullWebm.status).toBe(200);
    expect(fullWebm.headers.get("content-type")).toBe("video/webm");
    expect(Buffer.from(await fullWebm.arrayBuffer())).toEqual(webmBytes);

    // Partial Range (206): explicit start-end
    const rangeReq = (range: string) =>
      app.request(`/api/editor/${id}/cards/v1/c1/clip`, {
        method: "GET",
        headers: { cookie: cookies.maker!, range },
      });
    const rPartial = await rangeReq("bytes=2-5");
    expect(rPartial.status).toBe(206);
    expect(rPartial.headers.get("content-range")).toBe("bytes 2-5/16");
    expect(rPartial.headers.get("content-length")).toBe("4");
    expect(Buffer.from(await rPartial.arrayBuffer()).toString()).toBe("2345");

    // Open-ended Range (206)
    const rOpen = await rangeReq("bytes=12-");
    expect(rOpen.status).toBe(206);
    expect(rOpen.headers.get("content-range")).toBe("bytes 12-15/16");
    expect(Buffer.from(await rOpen.arrayBuffer()).toString()).toBe("cdef");

    // Suffix Range (206)
    const rSuffix = await rangeReq("bytes=-4");
    expect(rSuffix.status).toBe(206);
    expect(rSuffix.headers.get("content-range")).toBe("bytes 12-15/16");
    expect(Buffer.from(await rSuffix.arrayBuffer()).toString()).toBe("cdef");

    // Unsatisfiable Range (416)
    const rBad = await rangeReq("bytes=99-120");
    expect(rBad.status).toBe(416);
    expect(rBad.headers.get("content-range")).toBe("bytes */16");

    // Auth, undrawn, bad id, missing file -> 404
    expect((await call("other", "GET", `/api/editor/${id}/cards/v1/c1/clip`)).status).toBe(404);
    expect((await call("maker", "GET", `/api/editor/${id}/cards/v1/c3/clip`)).status).toBe(404);
    expect((await call("maker", "GET", `/api/editor/${id}/cards/v1/c99/clip`)).status).toBe(404);
    rmSync(c1Path);
    expect((await call("maker", "GET", `/api/editor/${id}/cards/v1/c1/clip`)).status).toBe(404);
  });

  it("POST /cards returns assigned ids + queued/staged, allows 1000-char notes & 24 cards, and GET /cards/:v/:c/script reads per-card or shared script", async () => {
    const id = await makeEditWithDraft();
    const perCardScript = "function kitFrame(t, card) { return { opacity: 1 }; }";
    const sharedScript = "function kitFrame(t, card) { stage.textContent = card.text; }";

    // Accepts CARD_NOTE_MAX note and returns assigned ids + staged: true
    expect(CARD_NOTE_MAX).toBe(2000);
    expect(MAX_CARDS).toBe(64);
    const longNote = "n".repeat(CARD_NOTE_MAX);
    const staged = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [
        { text: "Custom Script Card", from: 0, to: 1.5, mode: "overlay", track: "V3", note: longNote, script: perCardScript },
        { text: "Shared Script Card", from: 2, to: 3.5, mode: "cutaway", track: "V2" },
      ],
      render: false,
    });
    expect(staged.status).toBe(200);
    expect(await json(staged)).toMatchObject({ ids: ["c1", "c2"], staged: true });

    // Rejects note over CARD_NOTE_MAX
    const tooLongNote = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Too long", from: 4, to: 5.5, note: "n".repeat(CARD_NOTE_MAX + 1) }],
      render: false,
    });
    expect(tooLongNote.status).toBe(400);

    // Per-card script readback returns scope: "card"
    const s1 = await call("maker", "GET", `/api/editor/${id}/cards/v1/c1/script`);
    expect(s1.status).toBe(200);
    expect(await json(s1)).toEqual({ id: "c1", scope: "card", script: perCardScript });

    // Card without per-card script returns 404 until shared script.txt exists, then falls back with scope: "shared"
    expect((await call("maker", "GET", `/api/editor/${id}/cards/v1/c2/script`)).status).toBe(404);
    const sharedPath = path.join(path.dirname(path.dirname(cardScriptFile(id, "v1", "c1")!)), "script.txt");
    writeFileSync(sharedPath, sharedScript);
    const s2 = await call("maker", "GET", `/api/editor/${id}/cards/v1/c2/script`);
    expect(s2.status).toBe(200);
    expect(await json(s2)).toEqual({ id: "c2", scope: "shared", script: sharedScript });

    // Auth and unknown card id return 404
    expect((await call("other", "GET", `/api/editor/${id}/cards/v1/c1/script`)).status).toBe(404);
    expect((await call("maker", "GET", `/api/editor/${id}/cards/v1/c99/script`)).status).toBe(404);

    // Fill up to exact MAX_CARDS (2 + (MAX_CARDS - 2) = MAX_CARDS) with render: true -> returns assigned ids + queued: true
    const tracks = ["V4", "V5", "V6", "V7", "V8", "V9"] as const;
    const perTrack = Math.ceil((MAX_CARDS - 2) / tracks.length);
    const fill = Array.from({ length: MAX_CARDS - 2 }, (_, i) => ({
      text: `Fill ${i + 1}`,
      from: (i % perTrack) * 0.5,
      to: (i % perTrack) * 0.5 + 0.3,
      mode: "overlay",
      track: tracks[Math.floor(i / perTrack)]!,
    }));
    const queued = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: fill,
      render: true,
    });
    expect(queued.status).toBe(200);
    const queuedBody = await json(queued);
    expect(queuedBody.queued).toBe(true);
    expect(queuedBody.ids).toHaveLength(MAX_CARDS - 2);
    expect(queuedBody.ids[0]).toBe("c3");
    expect(queuedBody.ids.at(-1)).toBe(`c${MAX_CARDS}`);
    settle(id);
  });

  it("rejects non-V2-cutaway cards overlapping existing non-card timeline items with HTTP 400 naming the track (#2)", async () => {
    const tl = baseTimeline();
    tl.sources.ver_b = { versionId: "ver_b", name: "B-roll Clip", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920 };
    tl.sources.ver_g = { versionId: "ver_g", name: "Logo Graphic", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920 };
    tl.tracks.V2.items = [{ src: "ver_b", in: 0, len: 120, rec: 30 }]; // 1..5 s
    tl.tracks.V3 = { name: "Video 3", items: [{ src: "ver_g", in: 0, len: 60, rec: 180 }] }; // 6..8 s
    const id = await makeEditWithDraft(tl);

    // V2 overlay overlapping V2 B-roll -> 400 naming V2 and suggesting V3-V9
    const v2Overlay = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Overlap B-roll", from: 2, to: 4, mode: "overlay", track: "V2" }],
      render: false,
    });
    expect(v2Overlay.status).toBe(400);
    const v2Err = (await json(v2Overlay)).error as string;
    expect(v2Err).toMatch(/V2/);
    expect(v2Err).toMatch(/V3/);

    // V3 overlay overlapping non-card graphic on V3 -> 400 naming V3
    const v3Overlay = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Overlap Graphic", from: 6.5, to: 8.5, mode: "overlay", track: "V3" }],
      render: false,
    });
    expect(v3Overlay.status).toBe(400);
    expect((await json(v3Overlay)).error).toMatch(/V3/);

    // V2 opaque cutaway over V2 B-roll is still allowed, and V3 overlay over V2 B-roll is allowed
    const allowed = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [
        { text: "V2 Cutaway", from: 2, to: 4, mode: "cutaway", track: "V2" },
        { text: "V3 Overlay", from: 2, to: 4, mode: "overlay", track: "V3" },
        { text: "V4 Overlay", from: 6.5, to: 8.5, mode: "overlay", track: "V4" },
      ],
      render: false,
    });
    expect(allowed.status).toBe(200);
  });

  it("GET /script strictly separates customScript cards from shared script.txt (#3)", async () => {
    const id = await makeEditWithDraft();
    const stalePerCard = "function kitFrame(t, card) { return 'stale'; }";
    const sharedScript = "function kitFrame(t, card) { return 'shared'; }";

    await saveCards(id, "v1", {
      style: anim.id,
      calls: 1,
      draws: 0,
      drawn: [],
      liked: [],
      cards: [
        { id: "c1", text: "Missing custom", seconds: 2, at: { from: 1, to: 3 }, customScript: true },
        { id: "c2", text: "AI card", seconds: 2, at: { from: 4, to: 6 } },
      ],
    });
    const c2Script = cardScriptFile(id, "v1", "c2")!;
    mkdirSync(path.dirname(c2Script), { recursive: true });
    writeFileSync(c2Script, stalePerCard); // stale per-card file left on disk for non-custom card
    const sharedPath = path.join(path.dirname(path.dirname(c2Script)), "script.txt");
    writeFileSync(sharedPath, sharedScript);

    // customScript: true card with missing per-card script returns 404 (never falls back to shared script.txt)
    expect((await call("maker", "GET", `/api/editor/${id}/cards/v1/c1/script`)).status).toBe(404);

    // Non-custom card reads shared script.txt (never stale scripts/c2.js)
    const s2 = await call("maker", "GET", `/api/editor/${id}/cards/v1/c2/script`);
    expect(s2.status).toBe(200);
    expect(await json(s2)).toEqual({ id: "c2", scope: "shared", script: sharedScript });
  });

  it("preserves custom-script cards across no-style <-> animation-style transitions on POST /cards (#4)", async () => {
    const { id } = await json<{ id: string }>(call("maker", "POST", "/api/editor", { name: "Transition Edit", sources: ["ver_a1"] }));
    await saveDraft(id, "v1", { timeline: baseTimeline(), notes: [] });
    const script1 = `function kitFrame(t, card) { document.getElementById("stage").textContent = card.text; }`;
    const script2 = `function kitFrame(t, card) { document.getElementById("stage").textContent = card.text + "!"; }`;

    // Start with no animation style -> custom card c1 under style: "custom"
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Custom One", from: 1, to: 3, mode: "overlay", script: script1 }],
      render: false,
    })).status).toBe(200);
    const c1Webm = cardClipFile(id, "v1", { id: "c1", mode: "overlay" })!;
    mkdirSync(path.dirname(c1Webm), { recursive: true });
    writeFileSync(c1Webm, "c1-webm");
    await saveCards(id, "v1", { ...readCards(id, "v1")!, drawn: ["c1"], placed: ["c1"], liked: ["c1"], done: true });

    // Now add an animation style to the edit
    const patchOn = await call("maker", "PATCH", `/api/editor/${id}`, { animation: anim.id, render: false });
    expect(patchOn.status).toBe(200);

    // Adding a new AI card c2 transitions style to anim.id while preserving c1 (and its clip, liked, scripts/c1.js)
    const addAi = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "AI Card", from: 5, to: 7 }],
      render: false,
    });
    expect(addAi.status).toBe(200);
    const stAfterAdd = readCards(id, "v1")!;
    expect(stAfterAdd.style).toBe(anim.id);
    expect(stAfterAdd.cards?.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(stAfterAdd.drawn).toEqual(["c1"]);
    expect(stAfterAdd.placed).toEqual(["c1"]);
    expect(stAfterAdd.liked).toEqual(["c1"]);
    expect(existsSync(c1Webm)).toBe(true);
    expect(readFileSync(cardScriptFile(id, "v1", "c1")!, "utf8")).toBe(script1);

    // Simulate c2 drawn as well, then clear the animation style on the edit
    const c2Mp4 = cardClipFile(id, "v1", { id: "c2" })!;
    writeFileSync(c2Mp4, "c2-mp4");
    await saveCards(id, "v1", { ...stAfterAdd, drawn: ["c1", "c2"], placed: ["c1", "c2"], done: true });
    const patchOff = await call("maker", "PATCH", `/api/editor/${id}`, { animation: null, render: false });
    expect(patchOff.status).toBe(200);

    // Surgical update on c1 after clearing style succeeds (200), strips AI card c2 + its clip, transitions to "custom"
    const surgical = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ id: "c1", from: 1.5, to: 3.5, mode: "overlay", script: script2 }],
      render: false,
    });
    expect(surgical.status).toBe(200);
    const stAfterClear = readCards(id, "v1")!;
    expect(stAfterClear.style).toBe("custom");
    expect(stAfterClear.cards?.map((c) => c.id)).toEqual(["c1"]);
    expect(existsSync(c2Mp4)).toBe(false);
    expect(readFileSync(cardScriptFile(id, "v1", "c1")!, "utf8")).toBe(script2);
  });

  it("surfaces staged undrawn cards under EditCards.staged without putting undrawn cards into EditCards.cards (#17)", async () => {
    const id = await makeEditWithDraft();
    const res = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Pending badge", from: 1, to: 3, mode: "overlay", track: "V4" }],
      render: false,
    });
    expect(res.status).toBe(200);

    const view = await json<Edit>(call("maker", "GET", `/api/editor/${id}`));
    expect(view.cards?.v1).toEqual({
      cards: [],
      staged: [{ id: "c1", text: "Pending badge", mode: "overlay", track: "V4", from: 1, to: 3 }],
    });
    // Still and clip endpoints remain strictly gated on st.drawn
    expect((await call("maker", "GET", `/api/editor/${id}/cards/v1/c1/still`)).status).toBe(404);
    expect((await call("maker", "GET", `/api/editor/${id}/cards/v1/c1/clip`)).status).toBe(404);
  });

  it("allows 0.2 s text-free custom-script meme overlays on tl.plan edits and allows up to 300 s cards (WS-11)", async () => {
    const tl = baseTimeline();
    tl.plan = { version: 1, shots: [{ id: "s1", duration: 12, clip: { src: "ver_a1", in: 0 } }] } as unknown as Timeline["plan"];
    const id = await makeEditWithDraft(tl);
    const squiggleJs = `function kitFrame(t, card) {
      const s = document.getElementById("stage");
      s.innerHTML = '<svg width="' + card.width + '" height="' + card.height + '"><path d="M40 80 Q120 20 200 80" stroke="#ff2e63" stroke-width="10" fill="none"/></svg>';
    }`;

    // Previously 409 on tl.plan, now allowed; 0.2 s and text: "" with custom script are valid
    const ok = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "", from: 1.0, to: 1.2, mode: "overlay", track: "V3", note: "hand-drawn meme squiggle", script: squiggleJs }],
      render: false,
    });
    expect(ok.status).toBe(200);
    const st = readCards(id, "v1")!;
    expect(st.cards?.[0]).toMatchObject({ id: "c1", text: "", seconds: 0.2, mode: "overlay", track: "V3", customScript: true });

    // Omitting text entirely with custom script is also allowed
    const omittedText = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ from: 2.0, to: 2.3, mode: "overlay", track: "V3", script: squiggleJs }],
      render: false,
    });
    expect(omittedText.status).toBe(200);

    // Without custom script, empty text is still rejected
    const emptyNoScript = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "", from: 3.0, to: 3.5, mode: "overlay", track: "V3" }],
      render: false,
    });
    expect(emptyNoScript.status).toBe(400);

    // Under 0.2 s is rejected
    const tooShort = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "", from: 4.0, to: 4.1, mode: "overlay", track: "V3", script: squiggleJs }],
      render: false,
    });
    expect(tooShort.status).toBe(400);

    // Up to 300 s is accepted on a long cut, > 300 s rejected
    const longTl = baseTimeline();
    longTl.sources.ver_a1!.dur = 12000; // 400 s
    longTl.tracks.V1.items = [{ src: "ver_a1", in: 0, len: 12000, rec: 0, link: "c1" }];
    longTl.tracks.A1.items = [{ src: "ver_a1", in: 0, len: 12000, rec: 0, link: "c1" }];
    const longId = await makeEditWithDraft(longTl);
    expect((await call("maker", "POST", `/api/editor/${longId}/drafts/v1/cards`, {
      cards: [{ text: "Long graphic", from: 0, to: 300, mode: "overlay" }],
      render: false,
    })).status).toBe(200);
    expect((await call("maker", "POST", `/api/editor/${longId}/drafts/v1/cards`, {
      cards: [{ text: "Too long", from: 0, to: 301, mode: "overlay", track: "V4" }],
      render: false,
    })).status).toBe(400);
  });

  it("POST /drafts/:variant/visual generates an alpha WebM visualizer layered on V2 over V1 and rejects track overlaps (WS-11)", async () => {
    const tl = baseTimeline();
    tl.width = 160;
    tl.height = 90;
    const id = await makeEditWithDraft(tl);

    const res = await call("maker", "POST", `/api/editor/${id}/drafts/v1/visual`, {
      style: "spectrum",
      from: 1,
      to: 1.5,
      alpha: true,
      palette: ["#000000", "#ff2080", "#00f0ff"],
      render: false,
    });
    expect(res.status).toBe(200);
    const body = await json<{ key: string; file: string; track: string; alpha: boolean; style: string; from_s: number; to_s: number; staged?: boolean }>(res);
    expect(body).toMatchObject({
      track: "V2",
      alpha: true,
      style: "spectrum",
      from_s: 1,
      to_s: 1.5,
      staged: true,
    });
    expect(body.file).toMatch(/^visuals\/v1\/.*\.webm$/);

    const draft = readDraft(id, "v1")!;
    // V1 preserved untouched
    expect(draft.timeline.tracks.V1.items).toEqual([{ src: "ver_a1", in: 0, len: 360, rec: 0, link: "c1" }]);
    // Visualizer layered on V2 with alpha: true
    expect(draft.timeline.tracks.V2.items).toEqual([{ src: body.key, in: 0, len: 15, rec: 30 }]);
    expect(draft.timeline.sources[body.key]).toMatchObject({
      file: body.file,
      alpha: true,
      fps: 30,
      w: 160,
      h: 90,
    });

    // Overlapping visual on same track V2 is refused with 400
    const clash = await call("maker", "POST", `/api/editor/${id}/drafts/v1/visual`, {
      style: "waves",
      from: 1.2,
      to: 2.0,
      track: "V2",
      render: false,
    });
    expect(clash.status).toBe(400);
    expect((await json(clash)).error).toMatch(/V2/);

    // Invalid track or short duration refused with 400
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/visual`, { style: "waves", from: 2, to: 3, track: "V10", render: false })).status).toBe(400);
    expect((await call("maker", "POST", `/api/editor/${id}/drafts/v1/visual`, { style: "waves", from: 2, to: 2.1, render: false })).status).toBe(400);
  }, 60_000);

  it("POST /render resets stale failed done/note on undrawn cards so cardsStep retries drawing", async () => {
    const id = await makeEditWithDraft();
    const staged = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [{ text: "Retry Card", from: 1, to: 3 }],
      render: false,
    });
    expect(staged.status).toBe(200);
    const prev = readCards(id, "v1")!;
    await saveCards(id, "v1", {
      ...prev,
      done: true,
      note: "This edit's cards can't be drawn on this Mac: a card's length must be up to 30 seconds.",
      calls: 2,
      draws: 1,
      askedAt: 12345,
      threw: "stale",
    });

    const res = await call("maker", "POST", `/api/editor/${id}/drafts/v1/render`, {});
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ step: "cards" });
    expect(activeJobs(id)).toEqual([{ kind: "cards", state: "queued" }]);
    const next = readCards(id, "v1")!;
    expect(next.done).toBe(false);
    expect(next.note).toBeUndefined();
    expect(next.askedAt).toBeUndefined();
    expect(next.threw).toBeUndefined();
    expect(next.calls).toBe(0);
    expect(next.draws).toBe(0);
    settle(id);
  });

  it("POST /drafts/:variant/visual preserves draft.symbolic, refreshes manifest overlays, and enforces per-edit workspace RBAC", async () => {
    const { draftManifestPath } = await import("../symbolic");
    const { saveStep } = await import("../store");
    const { addMember, createWorkspace, setMemberWorkspaceRole } = await import("../../lib/workspaces");

    const wsBrand = "44444444-0000-4000-8000-000000000001";
    mkdirSync(path.join(dir, "workshop", "projects"), { recursive: true });
    writeFileSync(path.join(dir, "workshop", "projects", `${wsBrand}.json`), JSON.stringify({ id: wsBrand, owner: "maker", name: "Tiny Acrobatics Brand", createdAt: 1, updatedAt: 1 }));
    libraryDb()
      .prepare("UPDATE libraries SET settings = ? WHERE id = 'lib_m'")
      .run(JSON.stringify({ upload: "all", projectId: wsBrand }));

    await login("cardviewer");
    const team = createWorkspace("maker", "Tiny Acrobatics Cards Team");
    addMember(team, "cardviewer", { workspaces: [wsBrand] });
    setMemberWorkspaceRole(team, "cardviewer", "owner", wsBrand, { role: "viewer" });

    const tl = baseTimeline();
    tl.width = 160;
    tl.height = 90;
    const { id } = await json<{ id: string }>(
      call("maker", "POST", "/api/editor", { name: "Tiny Acrobatics Symbolic Visual", sources: ["ver_a1"], animation: anim.id, projectId: wsBrand }),
    );
    settle(id);
    await saveStep(id, "shots", {
      v1: {
        notes: [],
        plan: {
          kind: "montage",
          w: 160,
          h: 90,
          fps: 30,
          lead: { type: "sources" },
          shots: [{ at: 0, dur: 12, src: { source: "ver_a1", inS: 0 } }],
        },
      },
    });
    const manifestPath = draftManifestPath(id, "v1");
    mkdirSync(path.dirname(manifestPath), { recursive: true });
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        generator: "plan_render",
        width: 160,
        height: 90,
        fps: 30,
        durationFrames: 360,
        recipeRef: "shots.json",
        symbols: [{ id: "scene-1", kind: "scene", track: "V1", label: "Scene 1", startFrame: 0, durationFrames: 360 }],
        createdAt: 1000,
      }),
    );
    await saveDraft(id, "v1", {
      timeline: tl,
      notes: [],
      symbolic: {
        generator: "plan_render",
        editId: id,
        variant: "v1",
        manifestRef: "drafts/v1.manifest.json",
        materialized: true,
      },
    });

    // Workspace viewer gets 403 READ_ONLY on POST /visual
    const denied = await call("cardviewer", "POST", `/api/editor/${id}/drafts/v1/visual`, {
      style: "spectrum",
      from: 0.5,
      to: 1.0,
      render: false,
    });
    expect(denied.status).toBe(403);
    expect(await json(denied)).toMatchObject({ code: "READ_ONLY" });

    // Owner POST /visual preserves draft.symbolic and updates v1.manifest.json symbols with the V2 visualizer
    const ok = await call("maker", "POST", `/api/editor/${id}/drafts/v1/visual`, {
      style: "spectrum",
      from: 0.5,
      to: 1.0,
      render: false,
    });
    expect(ok.status).toBe(200);
    const saved = readDraft(id, "v1")!;
    expect(saved.symbolic).toMatchObject({
      generator: "plan_render",
      editId: id,
      variant: "v1",
      manifestRef: "drafts/v1.manifest.json",
      materialized: true,
    });
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { createdAt: number; symbols: Array<{ track: string }> };
    expect(manifest.createdAt).toBeGreaterThan(1000);
    expect(manifest.symbols.some((s) => s.track === "V2")).toBe(true);
    settle(id);
  }, 60_000);
});
