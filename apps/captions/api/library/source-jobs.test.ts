import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { SourceRequest } from "./source-jobs";
import type { TaskCtx } from "../work/tasks";
import type { ToolContext } from "../mcp-tools/types";

const dir = mkdtempSync(path.join(tmpdir(), "source-job-"));
process.env.DATA_DIR = dir;
const { libraryDb } = await import("./db");
const { pairDevice } = await import("../lib/devices");
const { bindProjects, hash, projectFolder } = await import("./documentary");
const { voicePlan } = await import("../../contracts/voice-direction");
const { sourceKey, target, fileAcquisition } = await import("./source-jobs");
const { sourceWork } = await import("../work/tasks/documentary");
const { ffmpegCommand } = await import("../ffmpeg-runtime");
const { indexOnMac } = await import("./on-mac");
const { scriptTool, guidance, noteGuidance } = await import("../mcp-tools/documentary-script");
const d = libraryDb();
const actor = "creator";
const computer = pairDevice(actor, "Studio").device.id;
const root = path.join(dir, "Media");
mkdirSync(path.join(dir, "storage"), { recursive: true });
writeFileSync(
  path.join(dir, "storage", actor + ".json"),
  JSON.stringify({
    schemaVersion: 3,
    folders: [{ id: "media", role: "footage", name: "Media", origin: { host: computer, path: root }, make: true, createdAt: 0, reach: {} }],
  }),
);
d.exec(`INSERT INTO libraries(id,workspace_id,name,storage_kind,settings,created_at) VALUES('bank','creator','Library','local','{"upload":"no"}',0);
INSERT INTO collections(id,library_id,name,kind,created_at) VALUES('group','bank','Projects','manual',0),('category','bank','Gameplay','manual',0)`);
bindProjects(d, "bank", actor, "group");
const project = projectFolder(d, "bank", actor, "Tiny Acrobatics");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("waits for the selected drive, recovers a published silent file, and rejoins a watcher without resetting a correction", async () => {
  const r: SourceRequest = {
    mode: "acquire",
    format: "video",
    provider: "archive",
    lib: "bank",
    start: 1,
    end: 5,
    handles: 1,
    ref: "",
    origin: { id: "archive:tinyacrobatics", kind: "archive", provider: "archive" },
    computer,
    folder: "media",
    project,
    category: "category",
  };
  r.ref = sourceKey(r);
  const dest = await target(actor, r);
  r.dest = dest.dir;
  d.prepare("INSERT INTO source_jobs(ref,library_id,actor,request) VALUES(?,?,?,?)").run(r.ref, r.lib, actor, JSON.stringify(r));
  const ctx: TaskCtx = {
    dir,
    where: "computer",
    signal: new AbortController().signal,
    call: async () => target(actor, r),
    file: async () => {
      throw Error("No downloads");
    },
    beat: () => {},
  };
  await expect(sourceWork(r, ctx)).rejects.toThrow(/Connect/);
  d.prepare("UPDATE collections SET name='Renamed' WHERE id=?").run(project);
  expect((await target(actor, r)).dir).toBe(dest.dir);
  mkdirSync(dest.dir, { recursive: true });
  const file = path.join(dest.dir, r.ref + ".mp4");
  execFileSync(ffmpegCommand(), ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=30:duration=6", "-an", file]);
  writeFileSync(file + ".origin", JSON.stringify({ actual: 0 }));
  const { result } = await sourceWork(r, ctx);
  if (!("media" in result) || !result.media) throw Error("No verified media");
  expect(result.media.hasAudio).toBe(false);
  expect(result.inspected?.length).toBe(9);
  expect(result.inspected?.[1]).toBeCloseTo(1.5, 5);
  expect(result.requested?.[1]).toBeCloseTo(1.49, 5);
  const first = await indexOnMac("bank", actor, { ...result.media, device: computer, folder: "media" });
  if (!("versionId" in first)) throw Error("Watch import failed");
  const version = await fileAcquisition(actor, r, result);
  expect(version).toBe(first.versionId);
  d.prepare("DELETE FROM collection_items WHERE asset_id=? AND collection_id='category'").run(first.assetId);
  d.prepare("INSERT INTO folder_out(collection_id,asset_id) VALUES('category',?)").run(first.assetId);
  expect(await fileAcquisition(actor, r, result)).toBe(version);
  expect(d.prepare("SELECT collection_id FROM collection_items WHERE asset_id=?").all(first.assetId)).toEqual([{ collection_id: project }]);
  expect(d.prepare("SELECT count(*) AS n FROM asset_versions").get()).toEqual({ n: 1 });
  d.prepare("DELETE FROM source_jobs WHERE ref=?").run(r.ref);
  await expect(fileAcquisition(actor, r, result)).rejects.toThrow(/before filing/);
});

it("records only opened guidance, asks separately for the script and the take, and resumes a pending save without a new order", async () => {
  const approvals: string[] = [],
    requests: string[] = [];
  const ctx = {
    turn: "test",
    user: { username: actor },
    sure: async (q: string) => {
      approvals.push(q);
    },
    json: async (url: string) => {
      requests.push(url);
      return url.endsWith("/voice") ? { waiting: true, save: "bank:recording" } : { versionId: "read" };
    },
  } as unknown as ToolContext;
  expect(guidance(ctx)).toEqual([]);
  noteGuidance(actor, "test", "skill_read", { name: "Director" }, { body: "Private changes" });
  expect(guidance(ctx)).toEqual([{ name: "Director", kind: "skill_read", digest: expect.any(String) }]);
  expect(guidance({ ...ctx, turn: "another" })).toEqual([]);
  const run = (action: string, opts = {}) => scriptTool(d, "bank", project, { action, ...opts }, ctx);
  const script = (await run("script", { text: "How did it work?", performance: "Pause for the answer." })) as { revision: number; digest: string };
  const args = { revision: script.revision, digest: script.digest, part: 1, voice: "Guide" };
  await expect(run("record", args)).rejects.toThrow(/awaiting review/);
  await run("approve_script", args);
  await run("record", args);
  expect(await run("record", args)).toMatchObject({ versionId: "read", reused: true });
  expect(await run("record", args)).toMatchObject({ version: "read" });
  expect(approvals).toHaveLength(2);
  expect(requests).toEqual(["/api/editor/voice", "/api/editor/voice/saved/bank%3Arecording"]);
  await run("script", { text: "When did it work?", performance: "Pause." });
  await expect(run("production", args)).rejects.toThrow(/current script/);
  // Pre-v4 completed and pending takes (keyed without model) must neither masquerade as v4 nor stay stuck.
  const nextScript = (await run("read_script")) as { revision: number; digest: string };
  const nextArgs = { revision: nextScript.revision, digest: nextScript.digest, part: 1, voice: "Guide" };
  await run("approve_script", nextArgs);
  const legacyKey = hash({ ...voicePlan("When did it work?", true)[0], projectId: "creator", voice: "Guide", timestamps: true, reuse: true });
  const setTake = (take: Record<string, unknown>) => {
    const row = d.prepare("SELECT data FROM film_scripts WHERE library_id=? AND project=? AND revision=?").get("bank", project, nextScript.revision) as { data: string };
    const saved = JSON.parse(row.data);
    saved.takes[1] = take;
    d.prepare("UPDATE film_scripts SET data=? WHERE library_id=? AND project=? AND revision=?").run(JSON.stringify(saved), "bank", project, nextScript.revision);
  };
  setTake({ key: legacyKey, version: "old-v2" });
  requests.length = 0;
  await run("record", nextArgs);
  expect(requests).toEqual(["/api/editor/voice"]);
  setTake({ key: legacyKey, pending: true, save: "bank:legacy" });
  requests.length = 0;
  await run("record", nextArgs);
  expect(requests).toEqual(["/api/editor/voice/saved/bank%3Alegacy", "/api/editor/voice"]);
});

it("uses the watcher on This Mac without registering a second computer", async () => {
  const { THIS_COMPUTER } = await import("../../contracts/storage");
  const config = await import("../lib/env");
  const local = vi.spyOn(config, "serverKind").mockReturnValue("mac");
  try {
    const pathHere = path.join(dir, "Local");
    writeFileSync(
      path.join(dir, "storage", actor + ".json"),
      JSON.stringify({
        schemaVersion: 3,
        folders: [
          { id: "local", role: "footage", name: "Media", origin: { host: THIS_COMPUTER, path: pathHere }, make: true, createdAt: 0, reach: {} },
        ],
      }),
    );
    const r: SourceRequest = {
      mode: "acquire",
      format: "audio",
      provider: "archive",
      lib: "bank",
      start: 0,
      end: 1,
      handles: 0,
      ref: "",
      origin: { id: "archive:music", kind: "archive", provider: "archive" },
      computer: THIS_COMPUTER,
      folder: "local",
      project,
      category: "category",
    };
    r.ref = sourceKey(r);
    const dest = await target(actor, r);
    r.dest = dest.dir;
    d.prepare("INSERT INTO source_jobs(ref,library_id,actor,request) VALUES(?,?,?,?)").run(r.ref, r.lib, actor, JSON.stringify(r));
    mkdirSync(dest.dir, { recursive: true });
    const file = path.join(dest.dir, r.ref + ".m4a");
    execFileSync(ffmpegCommand(), ["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.1", "-c:a", "aac", file]);
    writeFileSync(file + ".origin", JSON.stringify({ actual: 0 }));
    const ctx: TaskCtx = {
      dir,
      where: "server",
      signal: new AbortController().signal,
      call: async () => dest,
      file: async () => file,
      beat: () => {},
    };
    const { result } = await sourceWork(r, ctx);
    const id = await fileAcquisition(actor, r, result);
    expect(d.prepare("SELECT source_path,mac_path FROM asset_versions WHERE id=?").get(id)).toEqual({ source_path: file, mac_path: null });
    expect(d.prepare("SELECT version_id FROM watch_seen WHERE path=?").get(file)?.version_id).toBe(id);
  } finally {
    local.mockRestore();
  }
});
