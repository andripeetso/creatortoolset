import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = mkdtempSync(path.join(tmpdir(), "ct-agent-flow-"));
process.env.DATA_DIR = root;
process.env.APP_SECRET = "agent-flow-secret";
process.env.PUBLIC_ORIGIN = "http://localhost";
process.env.CT_SERVER = "mac";

const { createUser, newApiKey } = await import("../users");
const app = (await import("../boot")).default;
const { ffmpegCommand } = await import("../ffmpeg-runtime");
const { ensureLibrary } = await import("../library/access");
const { libraryDb } = await import("../library/db");
const { pairDevice } = await import("../lib/devices");
const { packDirOf } = await import("./pack");
const { readEdit } = await import("./store");

const alex = createUser("alex", "password1", { role: "admin" });
const json = (body: unknown, extra: Record<string, string> = {}) => ({
  headers: { "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});
const cookie = (await app.request("/api/auth/login", { method: "POST", ...json({ username: "alex", password: "password1" }) }))
  .headers.get("set-cookie")!
  .split(";")[0]!;

const auth = { authorization: `Bearer ${newApiKey(alex, "full")}` };

async function mcpCall(name: string, args: Record<string, unknown> = {}) {
  const res = await app.request("/api/mcp", {
    method: "POST",
    ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, auth),
  });
  const body = (await res.json()) as { result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean } };
  const text = body.result?.content?.find((c) => c.type === "text")?.text ?? "";
  return { isError: body.result?.isError === true, text, parsed: text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : null };
}

function makeClip(file: string, color: string) {
  execFileSync(ffmpegCommand(), [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=320x240:d=1.2:r=25`,
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    file,
  ]);
}

afterAll(() => {
  process.env.CT_SERVER = "mac";
});

describe("Agentic video workflow integration (mode=agent, pack, render_check, local master filing, team-server fence)", () => {
  it("runs editor_create(mode=agent) -> editor_pack -> render_check -> timeline_map_emit(masterPath, file_to_review) -> review_set_approval(rejected) and fences server mode", async () => {
    const libId = await ensureLibrary("alex");
    expect(libId).toBeTruthy();
    libraryDb().prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.setupAt', ?) WHERE id = ?").run(new Date().toISOString(), libId!);

    const srcFile = path.join(root, "source.mp4");
    const goodMaster = path.join(root, "good-master.mp4");
    const blackMaster = path.join(root, "black-master.mp4");
    const fakeMaster = path.join(root, "not-a-video.txt");
    makeClip(srcFile, "0x3377cc");
    makeClip(goodMaster, "0x22aa55");
    makeClip(blackMaster, "black");
    writeFileSync(fakeMaster, "not a video");

    const db = libraryDb();
    const now = Date.now();
    db.prepare("INSERT INTO assets (id, library_id, title, kind, roll, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "a_flow",
      libId!,
      "Source Clip",
      "video",
      "a",
      now,
      "alex",
    );
    db.prepare(
      "INSERT INTO asset_versions (id, asset_id, n, sha256, source_key, source_path, state, probe, bytes, created_at, created_by) VALUES (?, ?, 1, ?, ?, ?, 'ready', ?, 2048, ?, ?)",
    ).run(
      "v_flow",
      "a_flow",
      "sha_flow",
      "key_flow",
      srcFile,
      JSON.stringify({ duration: 1.2, width: 320, height: 240, fps: 25, vcodec: "h264", acodec: "aac" }),
      now,
      "alex",
    );
    db.prepare("UPDATE assets SET current_version_id = ? WHERE id = ?").run("v_flow", "a_flow");

    // 1. editor_create preserves mode: "agent" and omits directorPending
    const created = await mcpCall("editor_create", {
      sources: ["v_flow"],
      name: "Agent Flow Test",
      brief: "Test agentic local render",
      mode: "agent",
      start: false,
    });
    expect(created.isError, created.text).toBe(false);
    const editId = String(created.parsed?.id ?? "");
    expect(editId, created.text).toBeTruthy();
    expect(readEdit(editId)?.mode).toBe("agent");
    expect(readEdit(editId)?.directorPending).toBeUndefined();

    // 2. editor_pack materializes brief, footage with localPath, progress.md, rejected.md
    const packRes = await mcpCall("editor_pack", { edit: editId });
    expect(packRes.isError).toBe(false);
    const packFiles = packRes.parsed?.files as { footage: string; rejected: string };
    const footageJson = JSON.parse(readFileSync(packFiles.footage, "utf-8")) as { clips: Array<{ localPath?: string }> };
    expect(footageJson.clips[0]?.localPath).toBe(srcFile);

    // A local build can check its proposed picture sequence without creating or rendering a draft.
    const shot = { kind: "video", source: "v_flow", in_s: 0, duration_s: 1 };
    const coverage = await mcpCall("editor_coverage", { target_s: 3, shots: [shot, shot] });
    expect(coverage.parsed).toMatchObject({ replay_s: 1, gaps: [{ at: 2, duration_s: 1 }] });

    // 3. render_check passes on good master and fails on solid-black master
    const goodQc = await mcpCall("render_check", { path: goodMaster, timestamps: [0.5] });
    expect(goodQc.isError).toBe(false);
    expect(goodQc.parsed?.ok).toBe(true);

    const blackQc = await mcpCall("render_check", { path: blackMaster });
    expect(blackQc.isError).toBe(false);
    expect(blackQc.parsed?.ok).toBe(false);

    // 4. timeline_map_emit rejects non-video and solid-black masters on a mode=agent edit (no pre-existing v1 draft!)
    const badFake = await mcpCall("timeline_map_emit", { edit: editId, version: "v1", masterPath: fakeMaster, file_to_review: true });
    expect(badFake.isError).toBe(true);

    const badBlack = await mcpCall("timeline_map_emit", { edit: editId, version: "v1", masterPath: blackMaster, file_to_review: true });
    expect(badBlack.isError).toBe(true);

    // A renamed, flattened master cannot hide a loop from the decoded picture check.
    const loop = path.join(root, "export.mp4");
    execFileSync(ffmpegCommand(), [
      "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=12:duration=2",
      "-vf", "loop=loop=4:size=24:start=0,setpts=N/(12*TB)", "-c:v", "libx264", loop,
    ]);
    const checked = await mcpCall("render_check", { path: loop });
    expect(checked.parsed).toMatchObject({ ok: false, pictures: { matches: expect.arrayContaining([expect.objectContaining({ at_s: 2 })]) } });
    const held = await mcpCall("timeline_map_emit", { edit: editId, version: "v1", masterPath: loop, file_to_review: true });
    expect(held.parsed).toMatchObject({ ok: false, filed: false });
    expect(held.parsed?.review).toBeUndefined();
    const staged = await mcpCall("timeline_map_emit", { edit: editId, version: "v1", masterPath: loop, file_to_review: false });
    expect(staged.parsed).toMatchObject({ ok: true });
    for (const masterPath of [undefined, "previews/v1.mp4"]) {
      const retry = await mcpCall("timeline_map_emit", { edit: editId, version: "v1", masterPath, file_to_review: true });
      expect(retry.parsed).toMatchObject({ ok: false, filed: false, pictures: { matches: expect.any(Array) } });
      expect(retry.parsed?.review).toBeUndefined();
    }

    // 5. timeline_map_emit bootstraps draft v1 and files a valid local master straight to Review
    const filed = await mcpCall("timeline_map_emit", { edit: editId, version: "v1", masterPath: goodMaster, file_to_review: true });
    expect(filed.isError).toBe(false);
    const review = filed.parsed?.review as { assetId: string; n: number } | undefined;
    expect(review?.assetId).toBeTruthy();
    const listed = await mcpCall("get_review", { link: review!.assetId, frames: 0 });
    expect(listed.parsed?.versions).toMatchObject([{ production: { kind: "Map", edit: editId, variant: "v1" } }]);
    const lookup = { edit: editId, library_id: libId, review: review!.assetId, n: review!.n };
    const changes = await mcpCall("documentary_sources", { ...lookup, action: "changes" });
    expect(changes.isError, changes.text).toBe(false);
    expect(changes.parsed).toMatchObject({ notes: [], variant: "v1" });
    const credits = await mcpCall("documentary_sources", { ...lookup, action: "credits" });
    expect(credits.parsed?.usage, credits.text).toBeInstanceOf(Array);

    // 6. review_set_approval("rejected") automatically logs the rejection to pack/rejected.md
    const rej = await mcpCall("review_set_approval", { link: `/review/${review!.assetId}`, status: "rejected", words: "Too bright" });
    expect(rej.isError).toBe(false);
    const rejectedFile = path.join(packDirOf(editId), "rejected.md");
    expect(existsSync(rejectedFile)).toBe(true);
    expect(readFileSync(rejectedFile, "utf-8")).toContain("marked rejected");

    // 7. On a shared self-hosted team server (CT_SERVER=server), raw host paths are blocked and local_path is hidden
    process.env.CT_SERVER = "server";
    const srvQc = await app.request("/api/editor/render-check", { method: "POST", ...json({ path: goodMaster }, { cookie }) });
    expect(srvQc.status).toBe(403);
    const remote = await mcpCall("render_check", { path: "/Volumes/Footage/export.mp4", timestamps: [1, 3] });
    expect(remote.parsed).toMatchObject({ checked: false, timestamps: [1, 3], source: expect.stringContaining("comparePictures") });
    const helper = path.join(root, "film-check.mjs");
    writeFileSync(helper, String(remote.parsed!.source));
    const pictures = path.join(root, "pictures");
    const report = JSON.parse(execFileSync(process.execPath, [helper, loop, pictures, "0.2", "1.5"], { encoding: "utf8" }));
    expect(report.pictures.matches).toEqual((checked.parsed!.pictures as { matches: unknown[] }).matches);
    expect(report.frames.map((f: { image: string }) => existsSync(f.image))).toEqual([true, true]);
    expect(report.audio).toBe("No audio stream");

    const srvMap = await app.request(`/api/editor/${editId}/drafts/v1/symbolic-map`, {
      method: "POST",
      ...json({ masterPath: goodMaster, file_to_review: true }, { cookie }),
    });
    expect(srvMap.status).toBe(400);

    const srvEval = await app.request(`/api/editor/${editId}/evaluate`, {
      method: "POST",
      ...json({ path: goodMaster }, { cookie }),
    });
    expect(srvEval.status).toBe(400);

    const srvMedia = await mcpCall("media_get", { version_id: "v_flow" });
    expect(srvMedia.isError).toBe(false);
    expect(srvMedia.parsed?.local_path).toBeUndefined();

    // 8. there the pack's folder is on the server's disk, not the caller's: the answer holds its content, and a clip's
    // path is the one on the caller's own computer, never the server's
    const mac = pairDevice("alex", "Alex's Mac");
    libraryDb().prepare("INSERT INTO version_places (version_id, device, path, confirmed_at, state) VALUES ('v_flow', ?, '/Users/alex/Footage/flow.mp4', 1, 'verified')").run(mac.device.id);
    const srvPack = await mcpCall("editor_pack", { edit: editId });
    expect(srvPack.isError, srvPack.text).toBe(false);
    expect(srvPack.text).not.toContain(packDirOf(editId));
    expect(srvPack.parsed).toMatchObject({ onServer: true, clipCount: 1, brief: { editId, brief: "Test agentic local render" }, rejected: expect.stringContaining("marked rejected") });
    expect((srvPack.parsed?.footage as Array<Record<string, unknown>>)[0]).toMatchObject({ versionId: "v_flow", localPath: "/Users/alex/Footage/flow.mp4", onComputer: "Alex's Mac" });
    expect((await mcpCall("editor_pack", { edit: editId, transcript: "v_flow" })).isError).toBe(true); // nothing is said in it

    // 9. one wrong id among an edit's clips is named, in a new edit and in one more clip for this one
    const NAMED = "Not found, or not this account's: v_typo. media_search gives each clip's versionId.";
    expect(await mcpCall("editor_create", { sources: ["v_flow", "v_typo"], name: "Typo", start: false })).toMatchObject({ isError: true, text: NAMED });
    expect(await mcpCall("editor_timeline", { sources: ["v_flow", "v_typo"] })).toMatchObject({ isError: true, text: NAMED });
    expect(await mcpCall("editor_update", { edit: editId, add_sources: ["v_typo"] })).toMatchObject({ isError: true, text: NAMED });

    // 10. a quick timeline takes the frame it is asked for, whatever its first clip's shape
    const wide = await mcpCall("editor_timeline", { sources: ["v_flow"], shape: "wide" });
    expect(wide.isError, wide.text).toBe(false);
    const view = await mcpCall("editor_view", { edit: String(wide.parsed?.id) });
    expect(view.text).toContain("1920×1080");
    const edit = wide.parsed?.id;
    const insertDraft = await mcpCall("timeline_compose", { edit, render: false, tracks: {
      V1: [{ src: "v_flow", in: 0, rec: 0, len: 10, zoom: 1.2, keys: { pan: [[0, 0, "linear"], [6, 30, "linear"]] } }],
      A2: [{ src: "v_flow", in: 2, rec: 1, len: 8 }],
    } });
    expect(insertDraft.isError, insertDraft.text).toBe(false);
    const { readDraft } = await import("./store");
    const before = readDraft(String(edit), "v1")!.timeline;
    db.prepare("INSERT INTO assets (id, library_id, title, kind, roll, created_at, created_by) VALUES ('a_insert', ?, 'Custom insert', 'video', 'b', ?, 'alex')").run(libId!, now);
    db.prepare(`INSERT INTO asset_versions (id, asset_id, n, sha256, source_key, source_path, state, probe, bytes, created_at, created_by)
      SELECT 'v_insert', 'a_insert', 1, 'sha_insert', 'key_insert', ?, state, probe, bytes, created_at, created_by FROM asset_versions WHERE id='v_flow'`).run(goodMaster);
    db.prepare("UPDATE assets SET current_version_id='v_insert' WHERE id='a_insert'").run();
    const swap = (expected_src: string, start: number) => mcpCall("timeline_compose", {
      edit, render: false, replacements: [{ track: "V1", rec: 0, expected_src, src: "v_insert", in: start }],
    });
    expect((await swap("stale", 3)).isError).toBe(true);
    expect((await swap("v_flow", 31)).isError).toBe(true);
    const changed = await swap("v_flow", 4);
    expect(changed.isError, changed.text).toBe(false);
    const timeline = readDraft(String(edit), "v1")!.timeline;
    expect(timeline.tracks.V1.items[0]).toEqual({ ...before.tracks.V1.items[0], src: "v_insert", in: 4,
      keys: { pan: [[4, 0, "linear"], [10, 30, "linear"]] } });
    expect(timeline.tracks.A2).toEqual(before.tracks.A2);
    expect(timeline.sources.v_insert?.name).toBe("Custom insert");
    expect((await swap("v_flow", 2)).isError).toBe(true);
    // The trim removed the first half of the zoom. A clip starting at frame zero still opens halfway through it.
    const trimmed = await mcpCall("timeline_compose", { edit, render: false, tracks: {
      V1: [{ src: "v_flow", in: 10, rec: 0, len: 10, keys: {
        zoom: [[0, 1, "linear"], [20, 2, "linear"]], pan: [[10.25, 0, "linear"], [10.5, 1, "linear"]],
      } }],
    } });
    expect(trimmed.isError, trimmed.text).toBe(false);
    expect((await swap("v_flow", 0)).isError).toBe(false);
    const { valueAt } = await import("../../src/lib/nle/keyframes");
    const zoom = readDraft(String(edit), "v1")!.timeline.tracks.V1.items[0]!;
    expect([0, 5, 9].map(f => valueAt(zoom, "zoom", f, 25, 25))).toEqual([1.5, 1.75, 1.95]);
    expect(zoom.keys?.pan).toEqual([[0.25, 0, "linear"], [0.5, 1, "linear"]]);
    expect(await mcpCall("editor_timeline", { shape: "round" })).toMatchObject({ isError: true, text: "shape is wide, tall or square" });
  }, 30_000);
});
