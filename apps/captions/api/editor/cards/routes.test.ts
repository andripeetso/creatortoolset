import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const { cardFile, clearCards, readCards, saveCards } = await import("./state");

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

    // Exceeding MAX_CARDS (6) across 2 staged + 5 new is refused
    const tooMany = await call("maker", "POST", `/api/editor/${id}/drafts/v1/cards`, {
      cards: [
        { text: "A", from: 3.1, to: 4.5 },
        { text: "B", from: 7.1, to: 8.4 },
        { text: "C", from: 8.5, to: 9.8 },
        { text: "D", from: 9.9, to: 11.2 },
        { text: "E", from: 0, to: 0.9 },
      ],
      render: false,
    });
    expect(tooMany.status).toBe(400);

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
    const restoreBody = await json<Edit & { restored?: boolean; rev?: number; staged?: boolean; queued?: boolean }>(restoreRes);
    expect(restoreBody).toMatchObject({ restored: true, rev: 1, staged: true, queued: false });
    expect(restoreBody.cards?.v1?.cards).toEqual([{ id: "c1", text: "Card 1", liked: false }]);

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
});
