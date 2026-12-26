import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";

const dir = mkdtempSync(path.join(tmpdir(), "film-"));
process.env.DATA_DIR = dir;
const { libraryDb } = await import("./db");
const { recordVersion, fileInCollection } = await import("./routes");
const { bindProjects, projectFolder, recordOrigin, saveMoment, fileSource, eligibleSource } = await import("./documentary");
const { fileRoll, ancestorRoll } = await import("./roll");
const { fileReport, compareUses, shots, currentShots } = await import("../editor/film-credits");
const { emptyTracks } = await import("../editor/timeline");
const { rehearseOutputs } = await import("./output-rehearsal");
const { sourceKey, linkOf } = await import("./source-jobs");
const { scriptRevision, scriptTool } = await import("../mcp-tools/documentary-script");
const { revisionNotes, recurringActions } = await import("../editor/film-revisions");
const d = libraryDb();
const clip = (id: string, collectionId?: string) => {
  const key = recordVersion(d, {
    libraryId: "l",
    versionId: id,
    filename: id,
    sourceKey: id,
    by: "ana",
    size: 20,
    sha256: randomUUID(),
    collectionId,
  });
  d.prepare("UPDATE asset_versions SET probe=?,state='ready' WHERE id=?").run(
    JSON.stringify({ duration: 30, vcodec: "h264", acodec: "", width: 720, height: 480 }),
    id,
  );
  d.prepare("DELETE FROM jobs WHERE version_id=?").run(id);
  return key;
};
beforeAll(() => {
  d.exec(`INSERT INTO libraries (id,workspace_id,name,storage_kind,settings,created_at) VALUES('l','ana','Library','local','{}',0),('l2','ana','Second','local','{}',1);
 INSERT INTO collections(id,library_id,parent_id,name,kind,query,created_at) VALUES('group','l',NULL,'Projects','smart','{"roll":"a"}',0),
 ('other','l2',NULL,'Projects','smart','{"roll":"a"}',0),('dev','l','group','Dev Review','manual',NULL,0),
 ('play','l','group','Play In Browser','manual',NULL,0),('games','l',NULL,'Gameplay','manual',NULL,0),('music','l',NULL,'Music','manual',NULL,0)`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("converts only the chosen group, keeps explicit choices and both children through undo", () => {
  const game = clip("game.mp4", "dev"),
    talk = clip("talk.mp4", "play");
  fileRoll(d, talk, "a");
  expect(ancestorRoll(d, "l", "dev")).toBe("a");
  const roll = (id: string) => d.prepare("SELECT roll FROM assets WHERE id=?").get(id)?.roll;
  for (let n = 0; n < 2; n++) {
    bindProjects(d, "l", "ana", "group");
    expect(projectFolder(d, "l", "ana", "Dev Review")).toBe("dev");
    expect(projectFolder(d, "l", "ana", "Play In Browser")).toBe("play");
    expect(ancestorRoll(d, "l", "dev")).toBe(null);
    expect(ancestorRoll(d, "l2", "other")).toBe("a");
    expect(roll(game)).toBe("b");
    expect(roll(talk)).toBe("a");
    if (!n) bindProjects(d, "l", "ana", "group", true);
  }
  const audio = clip("score.wav");
  fileSource(d, "l", "dev", "music", "score.wav", "ana");
  fileSource(d, "l", "play", "games", "game.mp4", "ana");
  fileSource(d, "l", "play", "games", "game.mp4", "ana");
  expect(roll(audio)).toBe(null);
  expect(d.prepare("SELECT count(*) n FROM collection_items WHERE asset_id=?").get(game)?.n).toBe(3);
  expect(d.prepare("SELECT count(*) n FROM collections WHERE name='A-roll'").get()?.n).toBe(1);
  fileInCollection(d, "l", talk, "dev", "ana");
  expect(roll(talk)).toBe("a");
});
it("keeps withdrawn footage and a wrong era out of selected material, records missing and staged scenes separately", () => {
  const bad = clip("bad.mp4");
  d.prepare("UPDATE assets SET filed_roll='none',roll='b' WHERE id=?").run(bad);
  expect(d.prepare(`SELECT 1 FROM assets a JOIN asset_versions v ON v.asset_id=a.id WHERE a.id=? AND ${eligibleSource()}`).get(bad)).toBeUndefined();
  const original = { id: "archive:one", kind: "archive" as const, provider: "archive", published: "2009", creator: "Tiny Acrobatics" };
  recordOrigin(d, "l", original, "game.mp4", 100, {});
  clip("crop.mp4");
  recordOrigin(d, "l", original, "crop.mp4", 101, {});
  const m = {
    line: "A crowd gathered",
    action: "crowded wall",
    decision: "selected" as const,
    duration: 4,
    version: "game.mp4",
    start: 1,
    end: 5,
    inspected: [1, 4],
    evidence: "people on the wall",
    must_show: ["crowd", "gate opens"], observations: [{ at: 1, label: "Crowd" }, { at: 4, label: "gate opens" }], recipe: "scene 4",
    edit: "edit",
  };
  expect(() => saveMoment(d, "l", "dev", "wall", "clip", { ...m, duration: 5 })).toThrow(/short/);
  expect(() => saveMoment(d, "l", "dev", "wall", "clip", { ...m, own: true })).toThrow(/missing/);
  expect(() => saveMoment(d, "l", "dev", "wall", "clip", { ...m, observations: [], inspected: [5] })).toThrow(/movement/);
  expect(() => saveMoment(d, "l", "dev", "wall", "clip", { ...m, observations: [{ at: 5, label: "gate opens" }] })).toThrow(/inside/);
  saveMoment(d, "l", "dev", "wall", "clip", m);
  saveMoment(d, "l", "play", "wall", "clip", { ...m, decision: "rejected", reason: "wrong era" });
  saveMoment(d, "l", "dev", "trade", "request", { ...m, decision: "missing", version: undefined, reason: "Request only" });
  expect(() => saveMoment(d, "l", "dev", "wall", "clip", m)).toThrow(/latest/);
});
it("counts crops in original seconds, detects ordered repeats despite an insert and freezes each filed revision", () => {
  const tl: Timeline = { name: "Story", width: 1920, height: 1080, fps: 30, tracks: emptyTracks(), sources: {}, markers: [] };
  for (const id of ["game.mp4", "crop.mp4", "score.wav", "talk.mp4", "unused"])
    tl.sources[id] = { versionId: id, name: id, dur: 900, w: 1920, h: 1080, tc: 0, fps: 30 };
  tl.tracks.V1.items = [
    { src: "game.mp4", rec: 0, in: 30, len: 90 },
    { src: "talk.mp4", rec: 90, in: 0, len: 90 },
    { src: "crop.mp4", rec: 180, in: 0, len: 90, zoom: 2 },
  ];
  tl.tracks.A2.items = [{ src: "score.wav", rec: 0, in: 0, len: 270 }];
  const first = fileReport(d, "ana", "ws", "edit", "v1", "cut", 1, tl, "cut-1");
  expect(first.within.replay_s).toBe(3);
  expect(first.usage[0]!.origin?.event).toBeUndefined();
  expect(first.usage.map((x) => x.version)).not.toContain("unused");
  expect(first.history).toBe("unverified");
  const sibling = fileReport(d, "ana", "ws", "edit", "v2", "second", 1, tl, "second-1");
  expect(sibling.reuse.other_versions.pictures).toMatchObject({ screen_s: 9 });
  expect(sibling.reuse.other_edits.pictures.status).toBe("no_reference");
  const later = fileReport(d, "ana", "ws", "later", "v1", "third", 1, tl, "third-1");
  expect(later.reuse.other_edits.pictures).toMatchObject({ screen_s: 9 });
  expect(fileReport(d, "ana", "other", "later", "v1", "other", 1, tl, "other-1").history).toBe("unverified");

  expect(first.issues).toHaveLength(1);
  const wall = first.usage.find(u => u.track === "V1" && u.rec === 0)!;
  expect(wall).toMatchObject({
    sourceKey: "game.mp4", rec: 0, recipe: "scene 4", line: "A crowd gathered",
    frames: [{ local_s: 1, original_s: wall.from, timeline_s: 0 }], unconfirmed: ["gate opens"],
  });
  const shifted = { ...wall, at: 8, duration: 6, version: "other", action: " Crowded  wall " };
  expect(wall).not.toHaveProperty("inspected");
  expect(wall.frames?.[0]?.seen).toEqual(["Crowd"]);
  expect(wall.inspectionOutsideCut).toBe(true);
  const replacement = { ...shifted, src: "replacement" };
  const note = [{ id: "fix", t: 1.5 }];
  expect(revisionNotes(note, [wall], [shifted])[0]?.layers[0]).toMatchObject({ match: "source", candidates: [{ check_at: 11 }] });
  expect(revisionNotes(note, [wall], [replacement])[0]?.layers[0]).toMatchObject({ match: "beat", candidates: [{ at: 8 }] });
  expect(revisionNotes(note, [wall], [replacement, { ...wall, at: 55, beat: "end" }])[0]?.layers[0]).toMatchObject({
    match: "mixed", candidates: [{ at: 8, reasons: ["beat"] }, { at: 55, reasons: ["source"], check_at: 56.5 }],
  });
  expect(revisionNotes(note, [wall], [shifted])[0]?.layers[0]?.candidates).toMatchObject([{ reasons: ["beat", "source"] }]);
  expect(revisionNotes([{ id: "end", t: 3 }], [wall], [])).toMatchObject([{ layers: [] }]);
  expect(recurringActions([wall], [{ review: "cut", n: 2, usage: [replacement] }])).toMatchObject([
    { action: "crowded wall", uses: [{ at: 0 }, { at: 8, review: "cut" }] },
  ]);
  tl.tracks.A2.mute = true;
  tl.tracks.V1.items[0]!.src = "crop.mp4";
  tl.tracks.V1.items[0]!.len = 75;
  tl.tracks.V1.items.push({ src: "unused", rec: 75, in: 0, len: 15 });
  const next = shots(d, tl, "edit");
  expect(compareUses(next, [first.usage]).repeats[0]?.opening).toBe(true);
  expect(next.map((x) => x.version)).not.toContain("score.wav");
  expect(JSON.parse(String(d.prepare("SELECT data FROM filed_shots WHERE review='cut' AND n=1").get()?.data)).usage).toEqual(first.usage);
});
it("keeps each action on its own frames, including overlapping actions, trims and gaps", () => {
  const tl: Timeline = { name: "Story", width: 1920, height: 1080, fps: 30, tracks: emptyTracks(), sources: {}, markers: [] };
  tl.sources.game = { versionId: "game.mp4", name: "Game", dur: 900, w: 1920, h: 1080, tc: 0, fps: 30 };
  const item = { src: "game", rec: 0, in: 0, len: 300, speed: 2 };
  tl.tracks.V1.items = [item];
  const select = (beat: string, start: number, end: number) => saveMoment(d, "l", "dev", beat, "take", {
    edit: "continuous", version: "game.mp4", decision: "selected", duration: 1, action: beat, line: beat,
    evidence: beat, start, end, inspected: [start, end - 1], must_show: [beat], seen: [beat],
  });
  select("collect", 0, 6);
  select("equip", 6, 12);
  select("flash", 8, 10);
  const cut = currentShots(d, tl, "continuous", [{ w: "Equip", at: 3.2, end: 3.8 }]);
  expect(cut).toHaveLength(1);
  expect(cut[0]?.moments).toMatchObject([
    { beat: "collect", at: 0, duration: 3 }, { beat: "equip", at: 3, duration: 3, spoken: "Equip" },
    { beat: "flash", at: 4, duration: 1 }, { at: 6, duration: 4 },
  ]);
  const layers = (t: number) => revisionNotes([{ id: "fix", t }], cut, cut)[0]!.layers.map(l => l.before.beat);
  expect(layers(3)).toEqual(["equip"]);
  expect(layers(4)).toEqual(["equip", "flash"]);
  expect(layers(6)).toEqual([undefined]);
  expect(compareUses(cut, []).within.replay_s).toBe(0);
  expect(recurringActions(cut, [{ review: "prior", n: 1, usage: cut }]).map(x => x.action)).toEqual(["collect", "equip", "flash"]);
  item.len = 60;
  expect(shots(d, tl, "continuous")[0]).toMatchObject({ unconfirmed: ["collect"], seen: [] });
});

it("previews the cost risk of pronunciation changes and reuses the exact directed read", async () => {
  const orders: unknown[] = [];
  const ctx = {
    sure: async () => {},
    json: async (_: string, method: string, body: { voice: string }) => {
      if (method === undefined) throw new Error("Save failed");
      expect(method).toBe("POST");
      orders.push(body);
      if (body.voice === "missing") throw new Error("No voice called missing");
      if (body.voice === "offline") return { waiting: "Saving", save: "pending" };
      return { versionId: "voice" + orders.length, voice: { id: "narrator" } };
    },
  } as unknown as Parameters<typeof scriptTool>[4];
  const text = "Meet us at the quay.";
  const ref = scriptRevision(text, "Understated");
  const args = { revision: ref.revision, digest: ref.digest, voice: "narrator", stability: 0.5, clone_strength: 0.7, part: 1, tts_text: "Meet us at the key." };
  const tool = (action: string, patch = {}) => scriptTool(d, "l", "dev", { ...args, action, ...patch }, ctx);
  await tool("script", { text, performance: ref.performance });
  expect(await tool("take_plan")).toMatchObject({ text, status: "may_charge", tts_text: args.tts_text });
  expect(orders).toHaveLength(0);
  await tool("approve_script");
  await tool("record");
  await tool("record");
  expect(await tool("take_plan")).toMatchObject({ status: "saved", existing: { version: "voice1", stability: 0.5, clone_strength: 0.7 } });
  expect(await tool("take_plan", { clone_strength: 0.3 })).toMatchObject({ status: "may_charge" });
  expect(await tool("take_plan", { tts_text: text })).toMatchObject({ status: "may_charge" });
  expect(await tool("read_script")).toMatchObject({ text });
  expect(orders).toMatchObject([{ text, tts_text: args.tts_text, voice: "narrator" }]);
  await expect(tool("record", { voice: "missing" })).rejects.toThrow(/No voice/);
  expect(await tool("take_plan")).toMatchObject({ status: "saved", existing: { version: "voice1" } });
  expect(await tool("record")).toMatchObject({ version: "voice1" });
  expect(await tool("record", { retake: true })).toMatchObject({ versionId: "voice3" });
  expect(orders).toHaveLength(3);
  await tool("record", { voice: "offline" });
  expect(await tool("record")).toMatchObject({ version: "voice3" });
  await expect(tool("record", { voice: "offline" })).rejects.toThrow("Save failed");
  expect(await tool("record", { retake: true })).toMatchObject({ versionId: "voice5" });
});
it("rehearses twice and reverses the catalog with a linked piece, a shared source and an unknown intact", () => {
  const id = clip("mirror.mp4"),
    unknown = clip("unknown.mp4");
  d.prepare("UPDATE assets SET filed_roll='none',has_review=1 WHERE id=?").run(id);
  d.prepare("UPDATE assets SET filed_roll='none' WHERE id=?").run(unknown);
  d.exec(`INSERT INTO pieces(id,library_id,label,created_by,created_at) VALUES('f','l','Finished','ana',0);
 INSERT INTO piece_items(id,piece_id,version_id,position) VALUES('i','f','mirror.mp4',1),('s','f','game.mp4',2)`);
  const original = d.prepare("SELECT * FROM asset_versions ORDER BY id").all();
  const result = rehearseOutputs(d);
  expect(result.first).toEqual(result.second);
  expect(result.first.deliveries).toContain("mirror.mp4");
  expect(result.first.sources).toContain("game.mp4");
  expect(result.first.pieces).toEqual(result.before.pieces);
  expect(result.first.uncertain).toContain(unknown);
  expect(() =>
    rehearseOutputs(d, () => {
      throw Error("interrupted");
    }),
  ).toThrow("interrupted");
  expect(d.prepare("SELECT * FROM asset_versions ORDER BY id").all()).toEqual(original);
  expect(d.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});
it("retains spoken punctuation, invalidates changed words, and reuses a source across projects", () => {
  const text = "First.\nSecond?\nThird!";
  const a = { ...scriptRevision(text, "Slowly"), approved: "approved", production: "allowed" };
  expect(scriptRevision(text, "Emphasize the question", a).approved).toBe("approved");
  const b = scriptRevision(text.replace("Second?", "Again?"), "Slowly", a);
  expect(b.changed).toEqual([2]);
  expect(b.adjacent).toEqual([1, 3]);
  expect(b.approved).toBeUndefined();
  expect(b.production).toBeUndefined();
  const r = {
    lib: "l",
    computer: "one",
    mode: "acquire" as const,
    provider: "archive" as const,
    origin: { id: "a", provider: "archive", kind: "archive" as const },
    format: "video" as const,
    start: 1,
    end: 5,
    handles: 1,
  };
  expect(sourceKey({ ...r, project: "dev" })).toBe(sourceKey({ ...r, project: "play" }));
  expect(sourceKey({ ...r, start: 2 })).not.toBe(sourceKey(r));
  expect(linkOf("https://example.invalid/file?signature=temporary#part")).toBe("https://example.invalid/file");
});
