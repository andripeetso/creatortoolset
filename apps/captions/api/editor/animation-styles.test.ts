import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Edit } from "../../contracts/editor";
import {
  ANIMATION_BRIEF_MAX,
  CAROUSEL_BRIEF_MAX,
  MAX_ANIMATION_STYLES,
  MAX_INSPIRATIONS,
  MAX_MADE,
  PICTURE_MAX_BYTES,
  PICTURE_MAX_SIDE,
  STYLE_NAME_MAX,
  type AnimationStyle,
  type AnimationStylesView,
  type EditingStyle,
} from "../../contracts/editor-styles";
import { ffmpegCommand } from "../ffmpeg-runtime";

// Animation styles through their real routes: the record and its caps, pictures made small on arrival, and the one
// rule that keeps "Made & liked" true: a picture someone sends is always an inspiration.

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "animation-styles-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "animation-styles-test-secret";

const { createUser, setOff } = await import("../users");
const app = (await import("../boot")).default;
// A loaded plug-in that replaces /api/editor answers the root itself, so these tests (which drive the built-in root) run only without one.
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { libraryDb } = await import("../library/db");
const { addMember, createWorkspace } = await import("../lib/workspaces");
const { addPicture, clearPreviewCache, pictureFile, saveStylePreview } = await import("./animation-styles");

const cookies: Record<string, string> = {};
async function login(username: string) {
  setOff(createUser(username, "password1", { role: "user" }), []);
  const res = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}
const call = (user: string, method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { cookie: cookies[user]!, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const json = async <T = any>(r: Response | Promise<Response>): Promise<T> => (await r).json() as Promise<T>;
const base = "/api/editor/animation-styles";
const list = async (user: string) => (await json<AnimationStylesView>(call(user, "GET", base))).styles;
const make = (user: string, body: object) => json<AnimationStyle>(call(user, "POST", base, body));
/** Sends files as the page does: a form with `file` once or more, and whatever else a caller adds. */
const upload = (user: string, id: string, files: string[], extra: Record<string, string> = {}) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  for (const f of files) form.append("file", new File([readFileSync(f)], path.basename(f)));
  return app.request(`${base}/${id}/pictures`, { method: "POST", headers: { cookie: cookies[user]! }, body: form });
};
const sizeOf = (file: string) =>
  execFileSync(ffmpegCommand().replace(/ffmpeg$/, "ffprobe"), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { encoding: "utf8" })
    .trim()
    .split(",")
    .map(Number);

const small = path.join(dir, "tiny-acrobatics-card.png");
const big = path.join(dir, "tiny-acrobatics-noise.png");

beforeAll(async () => {
  for (const u of ["maker", "other"]) await login(u);
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x568:rate=1", "-frames:v", "1", small]);
  // noise does not compress: the worst a camera or a screenshot could send
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "nullsrc=size=2600x1500,geq=random(1)*255:128:128", "-frames:v", "1", big]);
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'maker', 'A', 'local', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES ('ast_a1', 'lib_a', 'video', 'Take 1', 'maker', 0, NULL);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES
      ('ver_a1', 'ast_a1', 1, 'k1', 1, 'x1', 'ready', 'maker', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_v', 'lib_a', 'video', 'Tiny Acrobatics reference', 'maker', 0);
    INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at, probe) VALUES
      ('ver_v', 'ast_v', 1, 'libraries/lib_a/v/ver_v/source', 1, 'xv', 'ready', 'maker', 0, '{"duration":2}');
  `);
  const video = path.join(dir, "reference.mp4");
  execFileSync(ffmpegCommand(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=2:size=360x640:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
  await (await import("../library/db")).blobs.put("libraries/lib_a/v/ver_v/source", video);
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(rootReplaced)("animation styles", () => {
  it("a style is a name and a brief; only its maker sees or changes it", async () => {
    expect(await list("maker")).toEqual([]);
    const s = await make("maker", { name: " Bold blue ", brief: "Big white words on deep blue." });
    expect(s).toMatchObject({ name: "Bold blue", brief: "Big white words on deep blue.", pictures: [] });
    expect(s).not.toHaveProperty("from");
    expect((await call("maker", "POST", base, { brief: "no name" })).status).toBe(400);
    expect(await json(call("maker", "PUT", `${base}/${s.id}`, { brief: "Slow moves." }))).toMatchObject({ name: "Bold blue", brief: "Slow moves." });
    expect(await list("other")).toEqual([]);
    expect((await call("other", "PUT", `${base}/${s.id}`, { name: "Mine now" })).status).toBe(404);
    expect((await call("other", "DELETE", `${base}/${s.id}`)).status).toBe(404);
    expect((await upload("other", s.id, [small])).status).toBe(404);
    expect((await list("maker")).map((x) => x.name)).toEqual(["Bold blue"]);
  });

  it("keeps each brief it replaces, newest first, and puts one back on request (the one it replaces kept in turn)", async () => {
    const s = await make("maker", { name: "Kept briefs", brief: "First words." });
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000); // every change in the same millisecond
    await call("maker", "PUT", `${base}/${s.id}`, { brief: "Second words." });
    const third = await json<AnimationStyle>(call("maker", "PUT", `${base}/${s.id}`, { brief: "Third words." }));
    expect(third.earlier!.map((e) => e.brief)).toEqual(["Second words.", "First words."]);
    // the same brief again, or only a new name: nothing more kept
    expect((await json<AnimationStyle>(call("maker", "PUT", `${base}/${s.id}`, { brief: "Third words.", name: "Kept" }))).earlier).toHaveLength(2);
    const back = await json<AnimationStyle>(call("maker", "POST", `${base}/${s.id}/restore`, { at: third.earlier![1]!.at }));
    expect(back.brief).toBe("First words.");
    expect(back.earlier!.map((e) => e.brief)).toEqual(["Third words.", "Second words."]);
    expect((await call("maker", "POST", `${base}/${s.id}/restore`, { at: 1 })).status).toBe(404);
    expect((await call("other", "POST", `${base}/${s.id}/restore`, { at: back.earlier![0]!.at })).status).toBe(404);
    clock.mockRestore();
    await call("maker", "DELETE", `${base}/${s.id}`);
  });

  it("a reference video gives a style stills spread over it, each moment once, only from a video its maker may read", async () => {
    const s = await make("maker", { name: "Like the reference" });
    const r = await json<{ style: AnimationStyle; added: number }>(call("maker", "POST", `${base}/${s.id}/pictures/video`, { clip: "ver_v", count: 3 }));
    expect(r.added).toBe(3);
    expect(r.style.pictures.map((p) => [p.kind, p.video])).toEqual([["inspiration", "ver_v@333"], ["inspiration", "ver_v@1000"], ["inspiration", "ver_v@1667"]]);
    expect(sizeOf(pictureFile("maker", s.id, r.style.pictures[0]!.id)!)).toEqual([360, 640]);
    // asked again: nothing twice
    expect((await json<{ added: number }>(call("maker", "POST", `${base}/${s.id}/pictures/video`, { clip: "ver_v", count: 3 }))).added).toBe(0);
    expect((await call("other", "POST", `${base}/${s.id}/pictures/video`, { clip: "ver_v" })).status).toBe(404);
    const theirs = await make("other", { name: "Not theirs" });
    expect((await call("other", "POST", `${base}/${theirs.id}/pictures/video`, { clip: "ver_v" })).status).toBe(404);
    expect((await call("maker", "POST", `${base}/${s.id}/pictures/video`, {})).status).toBe(400);
    expect((await call("maker", "POST", `${base}/${s.id}/pictures/video`, { clip: "ver_a1" })).status).toBe(409); // no probe yet
    await call("maker", "DELETE", `${base}/${s.id}`);
    await call("other", "DELETE", `${base}/${theirs.id}`);
  }, 60_000);

  it("the caps: a name of 60, a brief of 600, 20 styles", async () => {
    const [s] = await list("maker");
    expect((await call("maker", "PUT", `${base}/${s!.id}`, { brief: "b".repeat(ANIMATION_BRIEF_MAX) })).status).toBe(200);
    expect((await call("maker", "PUT", `${base}/${s!.id}`, { brief: "b".repeat(ANIMATION_BRIEF_MAX + 1) })).status).toBe(400);
    expect((await call("maker", "PUT", `${base}/${s!.id}`, { name: "n".repeat(STYLE_NAME_MAX + 1) })).status).toBe(400);
    expect((await list("maker"))[0]!.brief).toHaveLength(ANIMATION_BRIEF_MAX);
    for (let i = (await list("other")).length; i < MAX_ANIMATION_STYLES; i++) expect((await call("other", "POST", base, { name: `Style ${i}` })).status).toBe(200);
    const over = await call("other", "POST", base, { name: "One too many" });
    expect(over.status).toBe(400);
    expect((await json<{ error: string }>(over)).error).toContain(String(MAX_ANIMATION_STYLES));
    expect(await list("other")).toHaveLength(MAX_ANIMATION_STYLES);
  });

  it("a picture is kept as a JPEG of at most 1024 px and 300 KB, whatever was sent", async () => {
    const s = await make("maker", { name: "Pictures" });
    const after = await json<AnimationStyle>(upload("maker", s.id, [big, small]));
    expect(after.pictures.map((p) => p.kind)).toEqual(["inspiration", "inspiration"]);
    const [noise, card] = after.pictures.map((p) => pictureFile("maker", s.id, p.id)!);
    expect(statSync(noise!).size).toBeLessThanOrEqual(PICTURE_MAX_BYTES);
    expect(Math.max(...sizeOf(noise!))).toBeLessThanOrEqual(PICTURE_MAX_SIDE);
    expect(sizeOf(noise!)[0]! / sizeOf(noise!)[1]!).toBeCloseTo(2600 / 1500, 1);
    expect(sizeOf(card!)).toEqual([320, 568]); // a small picture is not made bigger
    const got = await call("maker", "GET", `${base}/${s.id}/pictures/${after.pictures[0]!.id}`);
    expect(got.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await got.arrayBuffer()).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect((await call("other", "GET", `${base}/${s.id}/pictures/${after.pictures[0]!.id}`)).status).toBe(404);

    const text = path.join(dir, "notes.txt");
    writeFileSync(text, "not a picture");
    expect((await upload("maker", s.id, [text])).status).toBe(400);
    expect((await call("maker", "POST", `${base}/${s.id}/pictures`, {})).status).toBe(400);
    // nothing is left beside the two pictures
    expect(readdirSync(path.dirname(noise!)).sort()).toEqual(after.pictures.map((p) => `${p.id}.jpg`).sort());

    const less = await json<AnimationStyle>(call("maker", "DELETE", `${base}/${s.id}/pictures/${after.pictures[0]!.id}`));
    expect(less.pictures).toHaveLength(1);
    expect(existsSync(noise!)).toBe(false);
  });

  it("nobody can send a picture as made, or set a style's pictures or where it came from", async () => {
    const s = await make("maker", { name: "Only inspirations" });
    const sent = await json<AnimationStyle>(upload("maker", s.id, [small], { kind: "made" }));
    expect(sent.pictures.map((p) => p.kind)).toEqual(["inspiration"]);
    const forged = { pictures: [{ id: sent.pictures[0]!.id, kind: "made", at: 1 }], from: "someone", name: "Still mine" };
    expect(await json(call("maker", "PUT", `${base}/${s.id}`, forged))).toMatchObject({ name: "Still mine", pictures: sent.pictures });
    const made = await make("maker", { name: "New", pictures: forged.pictures, from: "someone" });
    expect(made.pictures).toEqual([]);
    expect(made).not.toHaveProperty("from");
    expect((await list("maker")).find((x) => x.id === s.id)).not.toHaveProperty("from");
  });

  it("12 inspirations and 12 made: a thirteenth inspiration is refused, a thirteenth made one takes the oldest's place", async () => {
    const s = await make("maker", { name: "Full" });
    for (let i = 0; i < MAX_INSPIRATIONS; i++) expect((await upload("maker", s.id, [small])).status).toBe(200);
    const over = await upload("maker", s.id, [small]);
    expect(over.status).toBe(400);
    expect((await json<{ error: string }>(over)).error).toContain(String(MAX_INSPIRATIONS));

    // made: what the 👍 on an edit's card calls
    const made: string[] = [];
    for (let i = 0; i < MAX_MADE + 1; i++) {
      const after = (await addPicture("maker", s.id, small, "made")) as AnimationStyle;
      made.push(after.pictures.at(-1)!.id);
    }
    const now = (await list("maker")).find((x) => x.id === s.id)!;
    expect(now.pictures.filter((p) => p.kind === "inspiration")).toHaveLength(MAX_INSPIRATIONS);
    expect(now.pictures.filter((p) => p.kind === "made").map((p) => p.id)).toEqual(made.slice(1));
    expect(readdirSync(path.join(dir, "editor-styles", "maker", s.id))).toHaveLength(MAX_INSPIRATIONS + MAX_MADE);
  });

  it("an editing style names an animation style of the same account, and an edit made with it keeps the id", async () => {
    const anim = await make("maker", { name: "For the edit" });
    const theirs = (await list("other"))[0]!;
    const style = (body: object) => call("maker", "POST", "/api/editor/styles", body);
    expect((await style({ name: "Wrong", animation: theirs.id })).status).toBe(400);
    expect((await style({ name: "Wrong", animation: "nothing" })).status).toBe(400);
    const withCards = await json<EditingStyle>(style({ name: "With cards", animation: anim.id }));
    const plain = await json<EditingStyle>(style({ name: "Plain" }));
    expect(withCards.animation).toBe(anim.id);
    expect(plain).not.toHaveProperty("animation");

    const edit = async (styleId: string) =>
      json<Edit>(call("maker", "GET", `/api/editor/${(await json<{ id: string }>(call("maker", "POST", "/api/editor", { sources: ["ver_a1"], style: styleId }))).id}`));
    expect((await edit(withCards.id)).style).toEqual({ id: withCards.id, name: "With cards", notes: "", pace: "tight", animation: anim.id });
    // a style with no animation style gives an edit the copy it always gave
    expect((await edit(plain.id)).style).toEqual({ id: plain.id, name: "Plain", notes: "", pace: "tight" });

    // the animation style goes: its folder too, and the editing style names none
    await upload("maker", anim.id, [small]);
    const folder = path.join(dir, "editor-styles", "maker", anim.id);
    expect(existsSync(folder)).toBe(true);
    expect((await call("maker", "DELETE", `${base}/${anim.id}`)).status).toBe(200);
    expect(existsSync(folder)).toBe(false);
    const left = (await json<{ styles: EditingStyle[] }>(call("maker", "GET", "/api/editor/styles"))).styles.find((x) => x.id === withCards.id)!;
    expect(left.animation).toBeNull();
  });

  it("discovers looping visual previews from drawn cards, filed Review videos, and saved style clips with auth isolation", async () => {
    const cardStyle = await make("maker", { name: "Card preview style" });
    const revStyle = await make("maker", { name: "Review preview style" });
    expect((await list("maker")).find((x) => x.id === cardStyle.id)?.preview).toBeUndefined();
    expect((await call("maker", "GET", `${base}/${cardStyle.id}/preview`)).status).toBe(404);

    // 1. Drawn card clip on an edit owned by maker
    const editId = "11111111-1111-4111-8111-111111111111";
    const cardDir = path.join(dir, "editor", editId, "cards", "v1");
    mkdirSync(cardDir, { recursive: true });
    writeFileSync(path.join(dir, "editor", editId, "edit.json"), JSON.stringify({ id: editId, createdBy: "maker", animation: cardStyle.id }));
    writeFileSync(path.join(dir, "editor", editId, "cards", "v1.json"), JSON.stringify({ style: cardStyle.id, drawn: ["c1"] }));
    writeFileSync(path.join(cardDir, "c1.mp4"), Buffer.from("0123456789abcdef"));

    // 2. Filed Review video on an edit whose cards were cleared: ignored until its filed draft actually placed cards
    const revEditId = "22222222-2222-4222-8222-222222222222";
    const revAssetId = "33333333-3333-4333-8333-333333333333";
    mkdirSync(path.join(dir, "editor", revEditId, "filed"), { recursive: true });
    mkdirSync(path.join(dir, "review", revAssetId, "v1"), { recursive: true });
    writeFileSync(path.join(dir, "editor", revEditId, "edit.json"), JSON.stringify({ id: revEditId, createdBy: "maker", animation: revStyle.id }));
    writeFileSync(path.join(dir, "editor", revEditId, "review.json"), JSON.stringify({ v1: { assetId: revAssetId, n: 1 } }));
    writeFileSync(path.join(dir, "editor", revEditId, "filed", `${revAssetId}.1.json`), JSON.stringify({ variant: "v1", timeline: { sources: { raw1: {} } } }));
    writeFileSync(path.join(dir, "review", revAssetId, "v1", "source"), Buffer.from("review-mp4-bytes"));

    expect((await list("maker")).find((x) => x.id === revStyle.id)?.preview).toBeUndefined();

    writeFileSync(path.join(dir, "editor", revEditId, "filed", `${revAssetId}.1.json`), JSON.stringify({ variant: "v1", timeline: { sources: { "card-c1": {} } } }));
    clearPreviewCache("maker");

    const found = await list("maker");
    expect(found.find((x) => x.id === cardStyle.id)?.preview).toMatchObject({ kind: "clip" });
    expect(found.find((x) => x.id === revStyle.id)?.preview).toMatchObject({ kind: "clip" });

    // Range-capable serving via both /api/editor/animation-styles and /api/animator/styles
    const ranged = await app.request(`${base}/${cardStyle.id}/preview`, { headers: { cookie: cookies.maker!, range: "bytes=0-3" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-type")).toBe("video/mp4");
    expect(await ranged.text()).toBe("0123");

    const viaAnimator = await call("maker", "GET", `/api/animator/styles/${revStyle.id}/preview`);
    expect(viaAnimator.status).toBe(200);
    expect(await viaAnimator.text()).toBe("review-mp4-bytes");

    // Another user cannot read maker's preview
    expect((await call("other", "GET", `${base}/${cardStyle.id}/preview`)).status).toBe(404);

    // 3. Saved transparent WebM preview takes priority, survives edit removal, and is preserved unless overwrite is true
    const sampleWebm = path.join(dir, "sample.webm");
    const sampleMp4 = path.join(dir, "sample.mp4");
    writeFileSync(sampleWebm, Buffer.from("webm-alpha-bytes"));
    writeFileSync(sampleMp4, Buffer.from("mp4-replacement-bytes"));
    await saveStylePreview("maker", cardStyle.id, sampleWebm, true);
    rmSync(path.join(dir, "editor", editId), { recursive: true, force: true });

    const afterSave = (await list("maker")).find((x) => x.id === cardStyle.id);
    expect(afterSave?.preview).toMatchObject({ kind: "clip", alpha: true });
    const webmRes = await call("maker", "GET", `${base}/${cardStyle.id}/preview`);
    expect(webmRes.status).toBe(200);
    expect(webmRes.headers.get("content-type")).toBe("video/webm");
    expect(await webmRes.text()).toBe("webm-alpha-bytes");

    // Default saveStylePreview preserves existing saved preview; overwrite=true replaces it and cleans stale ext
    await saveStylePreview("maker", cardStyle.id, sampleMp4, false);
    expect(await (await call("maker", "GET", `${base}/${cardStyle.id}/preview`)).text()).toBe("webm-alpha-bytes");
    await saveStylePreview("maker", cardStyle.id, sampleMp4, false, undefined, true);
    const mp4Res = await call("maker", "GET", `${base}/${cardStyle.id}/preview`);
    expect(mp4Res.headers.get("content-type")).toBe("video/mp4");
    expect(await mp4Res.text()).toBe("mp4-replacement-bytes");

    await call("maker", "DELETE", `${base}/${cardStyle.id}`);
    await call("maker", "DELETE", `${base}/${revStyle.id}`);
  });

  it("isolates shared-workspace previews from the owner's unscoped edits and prevents non-owner overwrites of legacy styles", async () => {
    const wsId = "cccccccc-0000-4000-8000-000000000099";
    const projectFile = path.join(dir, "workshop", "projects", `${wsId}.json`);
    await login("wsowner");
    await login("guest");

    // Create a legacy account-level style before any workspace exists
    const legacy = await make("wsowner", { name: "Legacy global style" });

    mkdirSync(path.join(dir, "workshop", "projects"), { recursive: true });
    writeFileSync(projectFile, JSON.stringify({ id: wsId, owner: "wsowner", name: "Client Brand", notes: "", createdAt: 1, updatedAt: 1 }));
    const team = createWorkspace("wsowner", "Team", { id: "team-preview-test" });
    addMember(team, "guest", { workspaces: [wsId] });

    try {
      // Owner has a private unscoped edit (no projectId) using the legacy style
      const privateEditId = "44444444-4444-4444-8444-444444444444";
      const privateCardDir = path.join(dir, "editor", privateEditId, "cards", "v1");
      mkdirSync(privateCardDir, { recursive: true });
      writeFileSync(path.join(dir, "editor", privateEditId, "edit.json"), JSON.stringify({ id: privateEditId, createdBy: "wsowner", animation: legacy.id }));
      writeFileSync(path.join(dir, "editor", privateEditId, "cards", "v1.json"), JSON.stringify({ style: legacy.id, drawn: ["c1"] }));
      writeFileSync(path.join(privateCardDir, "c1.mp4"), Buffer.from("private-unscoped-clip"));
      clearPreviewCache();

      // Invited member in wsId sees the legacy style itself, but must NOT see the owner's unscoped edit clip
      const wsReq = (user: string, url: string) =>
        app.request(url, { method: "GET", headers: { cookie: cookies[user]!, "x-ct-workspace": wsId } });
      const guestList = await json<AnimationStylesView>(wsReq("guest", "/api/animator/styles"));
      const guestLegacy = guestList.styles.find((s) => s.id === legacy.id);
      expect(guestLegacy).toBeDefined();
      expect(guestLegacy?.preview).toBeUndefined();
      expect((await wsReq("guest", `/api/animator/styles/${legacy.id}/preview`)).status).toBe(404);

      // A non-owner render must NOT overwrite the owner's legacy global style preview
      const guestClip = path.join(dir, "guest-clip.mp4");
      writeFileSync(guestClip, Buffer.from("guest-override-attempt"));
      await saveStylePreview("guest", legacy.id, guestClip, false, wsId, true);
      expect(existsSync(path.join(dir, "editor-styles", "wsowner", legacy.id, "preview.mp4"))).toBe(false);

      // Once an edit explicitly belongs to wsId, guest CAN see its preview
      const sharedEditId = "55555555-5555-4555-8555-555555555555";
      const sharedCardDir = path.join(dir, "editor", sharedEditId, "cards", "v1");
      mkdirSync(sharedCardDir, { recursive: true });
      writeFileSync(path.join(dir, "editor", sharedEditId, "edit.json"), JSON.stringify({ id: sharedEditId, createdBy: "wsowner", projectId: wsId, animation: legacy.id }));
      writeFileSync(path.join(dir, "editor", sharedEditId, "cards", "v1.json"), JSON.stringify({ style: legacy.id, drawn: ["c1"] }));
      writeFileSync(path.join(sharedCardDir, "c1.mp4"), Buffer.from("shared-ws-clip"));
      clearPreviewCache();

      const sharedRes = await wsReq("guest", `/api/animator/styles/${legacy.id}/preview`);
      expect(sharedRes.status).toBe(200);
      expect(await sharedRes.text()).toBe("shared-ws-clip");
    } finally {
      rmSync(projectFile, { force: true });
      await call("wsowner", "DELETE", `${base}/${legacy.id}`);
    }
  });
});

// Carousel styles: the same collection for the Designer, at its own routes and in a list of its own (beside the
// built-in animation styles, so where a plug-in replaces the AI Editor this is not run)
describe.skipIf(rootReplaced)("carousel styles", () => {
  const at = "/api/designs/styles";
  const carousels = async (user: string) => (await json<AnimationStylesView>(call(user, "GET", at))).styles;

  it("are kept apart from animation styles: each list's routes find only their own, and the brief may be a pasted guide", async () => {
    const mine = await json<AnimationStyle>(call("maker", "POST", at, { name: "Paper slides", brief: "Cream paper, one loud word." }));
    expect(mine).toMatchObject({ name: "Paper slides", pictures: [] });
    const listedCarousels = await carousels("maker");
    expect(listedCarousels.map((s) => s.name)).toEqual(["Paper slides"]);
    expect(listedCarousels[0]?.preview).toBeUndefined();
    expect((await call("maker", "GET", `${at}/${mine.id}/preview`)).status).toBe(404);
    expect((await carousels("other")).map((s) => s.name)).toEqual([]);
    expect((await json<AnimationStylesView>(call("maker", "GET", "/api/editor/animation-styles"))).styles.map((s) => s.id)).not.toContain(mine.id);
    expect((await call("maker", "PUT", `${at}/${mine.id}`, { brief: "g".repeat(CAROUSEL_BRIEF_MAX) })).status).toBe(200);
    expect((await call("maker", "PUT", `${at}/${mine.id}`, { brief: "g".repeat(CAROUSEL_BRIEF_MAX + 1) })).status).toBe(400);
    // an animation style is not reached through the carousel routes, nor the other way round
    const anim = await json<AnimationStyle>(call("maker", "POST", "/api/editor/animation-styles", { name: "Not a carousel" }));
    expect((await call("maker", "PUT", `${at}/${anim.id}`, { name: "Moved" })).status).toBe(404);
    expect((await call("maker", "DELETE", `/api/editor/animation-styles/${mine.id}`)).status).toBe(404);
    // a picture: added and read at the carousel style's own place only
    const form = new FormData();
    form.append("file", new File([readFileSync(small)], "card.png"));
    const pictured = await json<AnimationStyle>(app.request(`${at}/${mine.id}/pictures`, { method: "POST", headers: { cookie: cookies.maker! }, body: form }));
    const pic = pictured.pictures[0]!;
    expect(pic.kind).toBe("inspiration");
    expect((await call("maker", "GET", `${at}/${mine.id}/pictures/${pic.id}`)).headers.get("content-type")).toBe("image/jpeg");
    expect((await call("maker", "GET", `/api/editor/animation-styles/${mine.id}/pictures/${pic.id}`)).status).toBe(404);
    expect((await call("other", "GET", `${at}/${mine.id}/pictures/${pic.id}`)).status).toBe(404);
    // gone: its folder too, and the animation style stays
    const folder = path.join(dir, "editor-styles", "maker", mine.id);
    expect(existsSync(folder)).toBe(true);
    expect((await call("maker", "DELETE", `${at}/${mine.id}`)).status).toBe(200);
    expect(existsSync(folder)).toBe(false);
    expect(await carousels("maker")).toEqual([]);
    expect((await json<AnimationStylesView>(call("maker", "GET", "/api/editor/animation-styles"))).styles.map((s) => s.id)).toContain(anim.id);
  });

  it("take a Designer frame the person liked into Made & liked; an animation style's come only from 👍 on a card", async () => {
    const mine = await json<AnimationStyle>(call("maker", "POST", at, { name: "Liked frames" }));
    const send = (url: string) => {
      const form = new FormData();
      form.append("made", "1");
      form.append("file", new File([readFileSync(small)], "frame.jpg"));
      return json<AnimationStyle>(app.request(`${url}/pictures`, { method: "POST", headers: { cookie: cookies.maker! }, body: form }));
    };
    expect((await send(`${at}/${mine.id}`)).pictures.map((p) => p.kind)).toEqual(["made"]);
    const anim = await json<AnimationStyle>(call("maker", "POST", "/api/editor/animation-styles", { name: "Cards only" }));
    expect((await send(`/api/editor/animation-styles/${anim.id}`)).pictures.map((p) => p.kind)).toEqual(["inspiration"]);
  });
});
