import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Tally } from "../lib/mac-claude";

vi.mock("../ai-complete", async (real) => {
  const m = await real<typeof import("../ai-complete")>();
  return { ...m, aiFor: vi.fn(() => ({ only: ["mac"] })) };
});

const fsHook = vi.hoisted(() => ({
  onWriteFile: null as ((file: string, realWrite: () => Promise<void>) => Promise<void>) | null,
}));
vi.mock("node:fs/promises", async (real) => {
  const m = await real<typeof import("node:fs/promises")>();
  return {
    ...m,
    writeFile: ((file: Parameters<typeof m.writeFile>[0], data: Parameters<typeof m.writeFile>[1], opts?: Parameters<typeof m.writeFile>[2]) => {
      const doWrite = () => m.writeFile(file, data, opts);
      if (fsHook.onWriteFile && typeof file === "string") return fsHook.onWriteFile(file, doWrite);
      return doWrite();
    }) as typeof m.writeFile,
  };
});

// the versions a plug-in's computer work is still making ready (Face Blur's blurred copies, or custom slots in tests)
type MockPreparingItem = { versionId: string; running?: true; waiting?: true; failed?: true };
type MockPluginSlot = { kind?: string; label?: string; displayName?: string; name?: string; preparing?: (libraryId: string) => MockPreparingItem[] };
const preparing = vi.hoisted(() => ({
  ids: [] as MockPreparingItem[],
  slots: null as MockPluginSlot[] | null,
}));
vi.mock("../lib/plugin", async (real) => ({
  ...(await real<typeof import("../lib/plugin")>()),
  pluginDeviceJobs: () => preparing.slots ?? [{ preparing: () => preparing.ids }],
}));

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-estimate-"));
process.env.DATA_DIR = dir;
delete process.env.APP_SECRET; // the solo install: "local" is the admin, the server's Deepgram key is theirs
delete process.env.ANTHROPIC_API_KEY;
process.env.DEEPGRAM_API_KEY = "dg-test";
const { libraryDb } = await import("./db");
const { claimJob, enqueueJob, folderWalks, watchedFolders } = await import("./jobs");
const {
  clearEstimateState,
  estimate,
  FILE_STEP_PROFILES,
  flushEstimateState,
  getTranscriptionRateOverride,
  libraryStatus,
  makeCost,
  paceMetricKey,
  pluginSlotLabel,
  progress,
  recordEstimateSample,
  reloadEstimateState,
  setTranscriptionRateOverride,
  TRANSCRIPTION_PRICING,
  transcriptionRatePerMinute,
} = await import("./estimate");
const { DESCRIBE_LABEL, describeSlot } = await import("./describe");
const { holdForLimit, recordJobEstimateSamples, releaseLimit, tick } = await import("./worker");
const { watchUsdPerHour } = await import("./timeline");
const { writeVoicePrefs } = await import("../lib/speech");
/** A key is used once its engine is picked for transcripts (Settings → Voice): until then this computer writes them. */
const onDeepgram = () => writeVoicePrefs("local", { stt: { per: { transcripts: { engine: "deepgram" } } } });
afterEach(() => void writeVoicePrefs("local", { stt: { per: { transcripts: null } } }));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const d = libraryDb();
d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_e', 'local', 'L', 'local', '{"describe":true}', 1)`).run();
for (const i of [1, 2, 3]) {
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_e', 'video', 'c', ?, 'local', 1)").run(`a${i}`, `v${i}`);
  // 60 s of footage in 30 MB: this library's own 0.5 MB a second
  d.prepare(
    `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
     VALUES (?, ?, 1, 'k', 30000000, ?, '{"duration":60,"vcodec":"h264"}', 'ready', 'local', 1)`,
  ).run(`v${i}`, `a${i}`, `s${i}`);
  // each described on the connected AI in 20 s
  d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, started_at, done_at) VALUES ('lib_e', ?, 'describe', 'done', 'local', 0, 20000)").run(`v${i}`);
  d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES (?, 'ai', 'x', 'mac-instance', 1)").run(`v${i}`);
}

describe("estimate", () => {
  it("prices a drop on this library's own footage and this server's own pace", async () => {
    onDeepgram();
    const e = await estimate("lib_e", "local", { clips: 100, bytes: 100 * 30_000_000 });
    expect(e.minutes).toBeCloseTo(100, 5);
    const step = (s: string) => e.steps.find((x) => x.step === s)!;
    expect(step("transcript")).toMatchObject({ route: "deepgram", measured: false });
    expect(step("transcript").usd).toBeCloseTo(100 * 0.0043, 5);
    // measured: 20 s each, three at a time on a connected AI (one slot kept for its person)
    expect(step("describe").route).toBe("provider");
    expect(step("describe").seconds).toBeCloseTo(2000 / 3, 5);
    // on by default, and a person's own server makes them with its own model, with no key
    expect(step("embed")).toMatchObject({ route: "device", seconds: 200 });
    // its own model's search entries share the one line of heavy runs with the files, so those two add up (total)
    expect(e.seconds).toBe(step("files").seconds + step("embed").seconds);
    expect(e.seconds).toBeGreaterThan(Math.max(...e.steps.map((s) => s.seconds)));
    // the server shared by many has no model of its own: with no OpenAI key there, nothing makes them
    process.env.CT_SERVER = "cloud";
    const shared = await estimate("lib_e", "local", { clips: 100, bytes: 100 * 30_000_000 });
    delete process.env.CT_SERVER;
    expect(shared.steps.find((x) => x.step === "embed")!.route).toBe("none");
  });

  it("leaves out a blurred copy's job that only took its original's result", async () => {
    // done when copied over (blur-mirror.ts), its start from a try days before: no work, and no hours of pace
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('ab', 'lib_e', 'video', 'c', 'vb', 'local', 1)").run();
    d.prepare(
      `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at, blurred_of)
       VALUES ('vb', 'ab', 1, 'k', 30000000, 'sb', '{"duration":60,"vcodec":"h264"}', 'ready', 'local', 1, 's1')`,
    ).run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, started_at, done_at) VALUES ('lib_e', 'vb', 'describe', 'done', 'local', 0, 900000000)").run();
    d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES ('vb', 'ai', 'x', 'mac-instance', 1)").run();
    try {
      const e = await estimate("lib_e", "local", { clips: 100, bytes: 100 * 30_000_000 });
      expect(e.steps.find((x) => x.step === "describe")!.seconds).toBeCloseTo(2000 / 3, 5);
    } finally {
      // whatever the check says: left behind, these rows fail the tests after it too
      for (const t of ["descriptions", "jobs", "asset_versions"]) d.prepare(`DELETE FROM ${t} WHERE ${t === "asset_versions" ? "id" : "version_id"} = 'vb'`).run();
      d.prepare("DELETE FROM assets WHERE id = 'ab'").run();
    }
  });

  it("a music folder costs nobody AI or keys; sound-only files are never described", async () => {
    const songs = await estimate("lib_e", "local", { clips: 50, bytes: 50 * 4_000_000, audio: 50, audioBytes: 50 * 4_000_000, music: true });
    expect(songs.minutes).toBeCloseTo((50 * 4_000_000) / 16_000 / 60, 5); // at a song's bitrate, not the footage's
    expect(songs.steps.filter((s) => s.route !== "off").map((s) => s.step)).toEqual(["files"]);
    expect(songs.steps.reduce((n, s) => n + s.usd, 0)).toBe(0);
    expect(songs.withApiKey).toBeUndefined();
    const memos = await estimate("lib_e", "local", { clips: 30, bytes: 30 * 1_000_000, audio: 30, audioBytes: 30 * 1_000_000 });
    expect(memos.steps.find((s) => s.step === "transcript")!.route).toBe("deepgram"); // a voice memo is still searchable by what is said
    expect(memos.steps.find((s) => s.step === "describe")!.route).toBe("off");
  });

  it("says what is left, and nothing once the queue is empty", async () => {
    expect((await progress("lib_e", "local")).left).toBe(0);
    enqueueJob(d, "lib_e", "v1", "thumb", "local");
    const p = await progress("lib_e", "local");
    expect(p).toMatchObject({ left: 1, clips: 1 });
    expect(p.seconds).toBeGreaterThan(0);
    // Stop leaves what is made as a file comes in (thumbnail, footage fingerprints): nothing to stop, so no Stop
    enqueueJob(d, "lib_e", "v1", "fingerprint", "local");
    expect((await progress("lib_e", "local")).canStop).toBe(false);
    enqueueJob(d, "lib_e", "v1", "sprite", "local");
    expect((await progress("lib_e", "local")).canStop).toBe(true);
    d.prepare("DELETE FROM jobs WHERE kind IN ('thumb', 'fingerprint', 'sprite')").run();
  });

  it("a clip in the trash is never work left, even one trashed partway through a run: its jobs wait for it to come back", async () => {
    const checks = async () => {
      const p = await progress("lib_e", "local");
      return { left: p.left, share: p.share, line: p.stages?.find((s) => s.kind === "fingerprint") };
    };
    enqueueJob(d, "lib_e", "v1", "fingerprint", "local");
    enqueueJob(d, "lib_e", "v2", "fingerprint", "local");
    try {
      expect(await checks()).toMatchObject({ left: 2, line: { done: 0, of: 2 } });
      // trashed while the run is on: its line leaves with it and it counts as through (v2 has done none of this run's
      // steps, its description from before not counted: 1 of 2)
      d.prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'a1'").run();
      expect(await checks()).toMatchObject({ left: 1, line: { done: 0, of: 1 }, share: 0.5 });
      d.prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'a2'").run();
      expect(await checks()).toEqual({ left: 0, share: 0, line: undefined });
      d.prepare("UPDATE assets SET trashed_at = NULL WHERE id IN ('a1', 'a2')").run();
      expect((await checks()).left).toBe(2);
    } finally {
      d.prepare("UPDATE assets SET trashed_at = NULL WHERE id IN ('a1', 'a2')").run();
      d.prepare("DELETE FROM jobs WHERE kind = 'fingerprint'").run();
    }
  });

  it("the whole library's status counts every clip in it, never the trash", () => {
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state) VALUES ('lib_e', 'v1', 'transcribe', 'failed'), ('lib_e', 'v2', 'transcribe', 'needs_key')").run();
    expect(libraryStatus("lib_e")).toEqual({
      clips: 3,
      unreadable: 0,
      stages: [
        { kind: "transcribe", done: 0, failed: 1, open: 1, of: 2 },
        { kind: "describe", done: 3, failed: 0, open: 0, of: 3 },
      ],
    });
    d.prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'a1'").run();
    expect(libraryStatus("lib_e").stages[0]).toMatchObject({ failed: 0, of: 1 });
    d.prepare("UPDATE assets SET trashed_at = NULL WHERE id = 'a1'").run();
    d.prepare("DELETE FROM jobs WHERE kind = 'transcribe'").run();
  });
});

describe("this computer's transcripts", () => {
  it("are paced by the time each took, not the time it waited for the one before (they run one at a time)", async () => {
    process.env.CT_LOCAL = "1";
    delete process.env.DEEPGRAM_API_KEY;
    try {
      // four claimed at once, each done 10 s after the one before: 10 s each, not 10, 20, 30 and 40
      for (const [i, v] of ["v1", "v2", "v3"].entries()) {
        d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, started_at, done_at) VALUES ('lib_e', ?, 'transcribe', 'done', 'local', 0, ?)").run(v, (i + 1) * 10_000);
        d.prepare("INSERT INTO transcripts (version_id, provider, language, text, segments, created_at) VALUES (?, 'device', 'en', '', '[]', 1)").run(v);
      }
      const e = await estimate("lib_e", "local", { clips: 6, bytes: 6 * 30_000_000 });
      expect(e.steps.find((s) => s.step === "transcript")).toMatchObject({ route: "device", seconds: 60, measured: true });
    } finally {
      process.env.DEEPGRAM_API_KEY = "dg-test";
      delete process.env.CT_LOCAL;
      d.prepare("DELETE FROM jobs WHERE kind = 'transcribe'").run();
      d.prepare("DELETE FROM transcripts").run();
    }
  });
});

describe("what the page counts", () => {
  it("each step since this run began, in the order they run: a clip that is through stays counted, so no number goes down; what it finished before is not counted", async () => {
    d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
    for (const v of ["v1", "v2", "v3"]) for (const k of ["proxy", "thumb", "transcribe"]) enqueueJob(d, "lib_e", v, k, "local");
    const counts = async () => (await progress("lib_e", "local")).stages!.map((s) => `${s.kind} ${s.done}/${s.of}`);
    // their descriptions were made before (the setup above): not this run's work, so no line (548 clips joining for a
    // duplicate check once showed as "509 of 509 descriptions")
    expect(await counts()).toEqual(["thumb 0/3", "proxy 0/3", "transcribe 0/3"]);
    // v1 is through every step, v2 and v3 have their pictures
    d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE state = 'queued' AND (version_id = 'v1' OR kind = 'thumb')").run(Date.now());
    expect(await counts()).toEqual(["thumb 3/3", "proxy 1/3", "transcribe 1/3"]);
    const running = d.prepare("UPDATE jobs SET state = 'running', started_at = ? WHERE version_id = 'v2' AND kind = 'proxy' RETURNING id").get(Date.now()) as { id: number };
    expect((await progress("lib_e", "local")).stages!.find((s) => s.kind === "proxy")).toMatchObject({ done: 1, of: 3, now: "c" });
    d.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(running.id);
    expect((await progress("lib_e", "local")).stages!.find((s) => s.kind === "proxy")).toMatchObject({ done: 1, of: 3, failed: 1 });
    // one that parks for a key is still to do on its line (and said in `waiting`): the line does not shrink
    d.prepare("UPDATE jobs SET state = 'needs_key', error = 'Add your Deepgram key' WHERE kind = 'transcribe' AND version_id = 'v2'").run();
    expect((await progress("lib_e", "local")).stages!.find((s) => s.kind === "transcribe")).toMatchObject({ done: 1, of: 3 });
    // the queue empties: the next run counts from nothing
    d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE state = 'queued'").run(Date.now() - 3_600_000);
    expect(await progress("lib_e", "local")).toMatchObject({ left: 0, stages: [] });
    enqueueJob(d, "lib_e", "v3", "embed", "local", true);
    // on the server shared by many, search by meaning has no key here: it is no line (it waits for a key in `waiting`,
    // once claimed); v3's earlier steps were the run before
    process.env.CT_SERVER = "cloud";
    const shared = await counts();
    delete process.env.CT_SERVER;
    expect(shared).toEqual([]);
    d.prepare("DELETE FROM jobs WHERE kind != 'describe'").run();
  });
});

describe("one set of numbers while clips come in", () => {
  it("counts the folder's clips from the moment they are found, never goes back, and leaves out a clip whose only step is held", async () => {
    d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
    const seen: number[] = [];
    const look = async () => {
      const p = await progress("lib_e", "local");
      seen.push(p.share);
      return p;
    };
    const done = (v: string, kind: string) => d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE version_id = ? AND kind = ?").run(Date.now(), v, kind);
    // the folder holds three clips, none handed over yet
    watchedFolders.set("lib_e", new Set(["/Volumes/Card/Trip"]));
    folderWalks.set("lib_e\0/Volumes/Card/Trip", { files: 3, adding: 3 });
    try {
    expect(await look()).toMatchObject({ clips: 3, left: 3, share: 0 });
    for (const [i, v] of ["v1", "v2", "v3"].entries()) {
      enqueueJob(d, "lib_e", v, "probe", "local");
      folderWalks.set("lib_e\0/Volumes/Card/Trip", { files: 3, adding: 2 - i });
      expect((await look()).clips).toBe(3);
      // read: its steps appear all at once, which must not pull the share back
      done(v, "probe");
      for (const k of ["thumb", "wave", "proxy", "transcribe"]) enqueueJob(d, "lib_e", v, k, "local");
      await look();
      done(v, "thumb");
      await look();
    }
    for (const v of ["v1", "v2", "v3"]) for (const k of ["wave", "proxy", "transcribe"]) done(v, k);
    // v3's description waits for the plan's limit: v3 is not being prepared, and the run is through
    d.prepare("DELETE FROM jobs WHERE version_id = 'v3' AND kind = 'describe'").run();
    enqueueJob(d, "lib_e", "v3", "describe", "local");
    holdForLimit(d, "local", "Your Claude plan's weekly limit is reached; it resets 5pm.", Date.now() + 60_000);
    enqueueJob(d, "lib_e", "v1", "embed", "local", true);
    expect(await look()).toMatchObject({ clips: 1 });
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]!);
    expect(seen.at(-1)).toBeGreaterThan(0.9);
    // a folder taken off the watch list while clips were still to come: they are no longer counted, and the run ends
    d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
    folderWalks.set("lib_e\0/Volumes/Card/Trip", { files: 3, adding: 2 });
    expect((await progress("lib_e", "local")).left).toBe(2);
    watchedFolders.set("lib_e", new Set());
    expect(await progress("lib_e", "local")).toMatchObject({ left: 0, clips: 0 });
    } finally {
      folderWalks.clear();
      watchedFolders.clear();
      d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
    }
  });
});

describe("a run of timelines", () => {
  it("counts every clip that wants one from the start, paces the time left by the timelines made, and Stop ends it: the waiting looks go back to done, nothing is queued again, and a look that ends later still brings its timeline", async () => {
    const { saveMyKey } = await import("../my-keys");
    const { stopQueued } = await import("./made");
    const { sweepWatch, wantsWatch } = await import("./timeline");
    const { MAC_WAITS } = await import("./shots");
    const { leaveToComputers } = await import("./worker");
    d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
    saveMyKey("local", "GEMINI_API_KEY", "gk-test");
    // a B-roll clip with its shot descriptions and no timeline yet, its look ended at `at`
    const clip = (id: string, at: number, started: number | null = null) => {
      d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, roll) VALUES (?, 'lib_e', 'video', ?, ?, 'local', 1, 'b')").run(`ast-${id}`, id, `ver-${id}`);
      d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, ?, '{\"duration\":30}', 'ready', 'local', 1)").run(`ver-${id}`, `ast-${id}`, `sha-${id}`);
      d.prepare("INSERT INTO stretches (version_id, seg, a, b, motion, text, created_at) VALUES (?, 0, 0, 4, 0.5, 'A jump.', 1)").run(`ver-${id}`);
      d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, started_at, done_at) VALUES ('lib_e', ?, 'look', 'done', 'local', ?, ?)").run(`ver-${id}`, started, at);
    };
    const look = (id: string) => d.prepare("SELECT id, state FROM jobs WHERE version_id = ? AND kind = 'look'").get(`ver-${id}`) as { id: number; state: string };
    const status = leaveToComputers.status;
    for (const id of ["t1", "t2", "t3"]) clip(id, 1);
    try {
      expect(await progress("lib_e", "local")).toMatchObject({ left: 3, clips: 3, canStop: true });
      // one being watched now is not to queue any more and not made yet: still a clip of the run (left out, the strip
      // said 47 clips beside "of 51")
      const { watching } = await import("./timeline");
      watching.set("ver-t2", Promise.resolve());
      expect(await progress("lib_e", "local")).toMatchObject({ left: 3, clips: 3 });
      watching.delete("ver-t2");
      // the sweep queues the first one's look again: still three, one of them on its way
      d.prepare("UPDATE jobs SET state = 'queued' WHERE version_id = 'ver-t1' AND kind = 'look'").run();
      const p = await progress("lib_e", "local");
      expect(p).toMatchObject({ left: 3, canStop: true });
      expect(p.stages?.find((x) => x.kind === "look")).toMatchObject({ of: 3 });
      // the time left is the pace timelines come in at (one every 30 s here), not the moment a look takes this server:
      // from the run before too (an hour ago), so a run says its time from its first clip, not "under a minute"
      const at = Date.now();
      for (const [i, id] of ["p1", "p2", "p3"].entries()) {
        d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, roll) VALUES (?, 'lib_e', 'video', ?, ?, 'local', 1, 'b')").run(`ast-${id}`, id, `ver-${id}`);
        d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, ?, 'ready', 'local', 1)").run(`ver-${id}`, `ast-${id}`, `sha-${id}`);
        d.prepare("INSERT INTO timelines (version_id, events, error, at) VALUES (?, '[]', NULL, ?)").run(`ver-${id}`, at - 3_600_000 + i * 30_000);
      }
      expect((await progress("lib_e", "local")).seconds).toBeCloseTo(90, 0);
      // the sweep has queued them all and each waits for its Mac, which lists them: none still to queue, and the run is
      // the same three at the same pace, with Stop
      d.prepare("UPDATE jobs SET state = 'needs_key', error = ? WHERE kind = 'look' AND version_id IN ('ver-t1', 'ver-t2', 'ver-t3')").run(MAC_WAITS);
      const ids = ["t1", "t2", "t3"].map((id) => look(id).id);
      leaveToComputers.status = (() => ({ at: Date.now(), byJob: new Map(), queuedIds: [], waitingIds: [], queuedLookIds: ids, queuedLookVersions: [] })) as never;
      const tail = await progress("lib_e", "local");
      expect(tail).toMatchObject({ left: 3, canStop: true });
      expect(tail.seconds).toBeCloseTo(90, 0);
      leaveToComputers.status = status;
      d.prepare("UPDATE jobs SET state = 'queued', error = NULL WHERE version_id = 'ver-t1' AND kind = 'look'").run();
      d.prepare("UPDATE jobs SET state = 'done', error = NULL WHERE kind = 'look' AND version_id IN ('ver-t2', 'ver-t3')").run();
      // Cancel on shot descriptions leaves a look that runs again for its timeline; Cancel on the timelines ends the run
      stopQueued("lib_e", "look", "local");
      expect(look("t1").state).toBe("queued");
      const stopped = Date.now() + 1000;
      stopQueued("lib_e", "timeline", "local", stopped);
      expect(look("t1").state).toBe("done");
      expect(await progress("lib_e", "local")).toMatchObject({ left: 0, clips: 0 });
      expect(sweepWatch(d, () => true)).toBe(false);
      // a clip whose look ends after the Stop (its first, or a new clip's) is the sweep's again: Timelines is still on
      clip("t4", stopped + 1);
      // a look already running at the Stop ends after it, and brings no timeline: not by itself, not by the sweep
      clip("t5", stopped + 2, stopped - 1);
      expect(wantsWatch(d, "ver-t5", "local")).toBe(false);
      expect(wantsWatch(d, "ver-t4", "local")).toBe(true);
      const taken: string[] = [];
      expect(sweepWatch(d, (id) => !!taken.push(id))).toBe(true);
      expect(taken).toEqual(["ver-t4"]);
    } finally {
      leaveToComputers.status = status;
      saveMyKey("local", "GEMINI_API_KEY", null);
      d.prepare("UPDATE assets SET trashed_at = 1 WHERE id IN ('ast-t1', 'ast-t2', 'ast-t3', 'ast-t4', 'ast-t5', 'ast-p1', 'ast-p2', 'ast-p3')").run();
      d.prepare("UPDATE libraries SET settings = json_remove(settings, '$.timelineStopped') WHERE id = 'lib_e'").run();
    }
  });
});

describe("clips being blurred", () => {
  it("counts each clip once, and a clip still being blurred from the start", async () => {
    d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
    // a1's blurred copy is in: its analysis runs on the original, its picture on the copy
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES ('v1b', 'a1', 2, 'k', 1, 's1b', '{}', 'ready', 'local', 1)").run();
    enqueueJob(d, "lib_e", "v1", "transcribe", "local", true);
    enqueueJob(d, "lib_e", "v1b", "thumb", "local");
    preparing.ids = [{ versionId: "v2", running: true }, { versionId: "v3" }];
    try {
      const first = await progress("lib_e", "local");
      expect(first).toMatchObject({ clips: 3 });
      // the Mac's blurring is a step of its own: the clip it is on, and how many of the run are through
      expect(first.stages![0]).toMatchObject({ kind: "blur", done: 0, of: 2, failed: 0 });
      expect(first.stages![0]!.now).toBeTruthy();
      // a1 through before the next copy is in, only the Mac blurring: still said, and the run goes on (its line stays)
      d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE version_id IN ('v1', 'v1b') AND state != 'done'").run(Date.now());
      const between = await progress("lib_e", "local");
      expect(between).toMatchObject({ clips: 2 });
      expect(between.stages!.find((s) => s.kind === "transcribe")).toMatchObject({ done: 1, of: 1 });
      expect(between.share).toBeGreaterThan(0);
      // v2's copy is in (off the queue); v3's Mac went offline: waiting, not done, and its clip no longer counted
      preparing.ids = [{ versionId: "v3", waiting: true }, { versionId: "v9", failed: true }];
      enqueueJob(d, "lib_e", "v2", "transcribe", "local", true);
      const later = await progress("lib_e", "local");
      expect(later).toMatchObject({ clips: 1 });
      expect(later.stages![0]).toMatchObject({ kind: "blur", done: 1, of: 2, failed: 0 });
      d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
      preparing.ids = [];
      expect(await progress("lib_e", "local")).toMatchObject({ left: 0, clips: 0 });
    } finally {
      preparing.ids = [];
      d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
      d.prepare("DELETE FROM asset_versions WHERE id = 'v1b'").run();
    }
  });
});

describe("the plan's usage limit", () => {
  it("holds every queued description, says why, and counts them as waiting, not as work left", async () => {
    d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
    d.prepare("DELETE FROM jobs WHERE kind = 'describe'").run();
    for (const v of ["v1", "v2", "v3"]) enqueueJob(d, "lib_e", v, "describe", "local", true); // described before (the pace fixture): asked again
    enqueueJob(d, "lib_e", "v1", "describe", "someone-else"); // already queued: stays local's
    holdForLimit(d, "local", "Your Claude plan's weekly limit is reached; it resets 5pm.", Date.now() + 60_000);
    const p = await progress("lib_e", "local");
    expect(p.left).toBe(0);
    expect(p.waiting).toEqual([
      { step: "describe", count: 3, missing: "Your Claude plan's weekly limit is reached; it resets 5pm. They continue then.", limit: true },
    ]);
    expect(claimJob(d, 300, Date.now(), "jobs", ["describe"])).toBeNull(); // none asks the closed plan meanwhile
    // the hold is over and one asks again: still waiting, no time left shown, until one gets through
    d.prepare("UPDATE jobs SET run_after = 0 WHERE kind = 'describe'").run();
    claimJob(d, 300, Date.now(), "jobs", ["describe"]);
    expect(await progress("lib_e", "local")).toMatchObject({ left: 0, seconds: 0, waiting: [{ count: 3, limit: true }] });
    // one got through: the rest are work again
    d.prepare("UPDATE jobs SET state = 'done', error = NULL WHERE kind = 'describe' AND state = 'running'").run();
    releaseLimit(d, "local");
    expect(await progress("lib_e", "local")).toMatchObject({ left: 2, waiting: [] });
    d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
  });
});

describe("parallel lanes", () => {
  it("a lane claims only its own kinds", () => {
    enqueueJob(d, "lib_e", "v2", "thumb", "local");
    enqueueJob(d, "lib_e", "v2", "embed", "local");
    expect(claimJob(d, 300, Date.now(), "jobs", ["describe", "embed"])?.kind).toBe("embed");
    d.prepare("DELETE FROM jobs WHERE kind IN ('thumb', 'embed')").run();
  });

  it("a description waits while its clip's transcript is still to come", async () => {
    d.prepare("DELETE FROM jobs WHERE version_id = 'v3'").run();
    enqueueJob(d, "lib_e", "v3", "transcribe", "local");
    enqueueJob(d, "lib_e", "v3", "describe", "local", true); // described before (the pace fixture): asked again
    expect(await tick(Date.now(), ["describe"])).toBe(false);
    const j = d.prepare("SELECT state, attempts FROM jobs WHERE version_id = 'v3' AND kind = 'describe'").get() as { state: string; attempts: number };
    expect(j).toMatchObject({ state: "queued", attempts: 0 }); // never claimed, so no attempt spent
  });

  it("a connected AI takes four descriptions at a time", () => {
    const a = describeSlot("local");
    const b = describeSlot("local");
    const b2 = describeSlot("local");
    const b3 = describeSlot("local");
    expect(a && b && b2 && b3).toBeTruthy();
    expect(describeSlot("local")).toBeNull();
    a!();
    a!(); // giving a turn back twice frees one
    const c = describeSlot("local");
    expect(c).toBeTruthy();
    expect(describeSlot("local")).toBeNull();
    b!();
    b2!();
    b3!();
    c!();
  });

  it("the Effort row: ready footage with no describe done yet, and an hour's cost at this library's effort", async () => {
    // Low (describe only): the step left to analyze is the description
    d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_u', 'local', 'U', 'local', '{"describe":true,"look":false}', 1)`).run();
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('au1', 'lib_u', 'video', 'c', 'vu1', 'local', 1)").run();
    d.prepare(
      `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
       VALUES ('vu1', 'au1', 1, 'k', 1, 'su1', '{"duration":3600,"vcodec":"h264"}', 'ready', 'local', 1)`,
    ).run();
    const before = await estimate("lib_u", "local", { clips: 0, bytes: 0 });
    expect(before.unanalyzed?.seconds).toBe(3600);
    expect(Number.isFinite(before.unanalyzed?.hourUsd)).toBe(true);
    // once described, nothing is left to analyze
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, started_at, done_at) VALUES ('lib_u', 'vu1', 'describe', 'done', 'local', 0, 1)").run();
    expect((await estimate("lib_u", "local", { clips: 0, bytes: 0 })).unanalyzed?.seconds).toBe(0);
  });

  it("a flying timeline keeps share < 1, ETA > 0, and a timeline stage even when its look finished before the run; trashed relooks do not enable Stop", async () => {
    const { watching } = await import("./timeline");
    const { saveMyKey } = await import("../my-keys");
    d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
    saveMyKey("local", "GEMINI_API_KEY", "gk-test");
    // clear run state so runSince starts fresh now
    await progress("lib_e", "local");
    // seed 3 past timelines for a 30 s watchPace, plus one clip whose look finished long ago (done_at = 1)
    const now = Date.now();
    for (const [i, id] of ["f1", "f2", "f3"].entries()) {
      d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, roll) VALUES (?, 'lib_e', 'video', ?, ?, 'local', 1, 'b')").run(`ast-${id}`, id, `ver-${id}`);
      d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, ?, '{\"duration\":30}', 'ready', 'local', 1)").run(`ver-${id}`, `ast-${id}`, `sha-${id}`);
      d.prepare("INSERT INTO timelines (version_id, events, error, at) VALUES (?, '[]', NULL, ?)").run(`ver-${id}`, now - 90_000 + i * 30_000);
    }
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, roll) VALUES ('ast-fly', 'lib_e', 'video', 'Flying clip', 'ver-fly', 'local', 1, 'b')").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES ('ver-fly', 'ast-fly', 1, 'k', 1, 'sha-fly', '{\"duration\":30}', 'ready', 'local', 1)").run();
    d.prepare("INSERT INTO stretches (version_id, seg, a, b, motion, text, created_at) VALUES ('ver-fly', 0, 0, 4, 0.5, 'A jump.', 1)").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, done_at) VALUES ('lib_e', 'ver-fly', 'look', 'done', 'local', 1)").run();
    // also a trashed asset with a queued relook job: must not set canStop
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, roll, trashed_at) VALUES ('ast-trelook', 'lib_e', 'video', 'Trashed', 'ver-trelook', 'local', 1, 'b', 10)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES ('ver-trelook', 'ast-trelook', 1, 'k', 1, 'sha-tr', '{\"duration\":30}', 'ready', 'local', 1)").run();
    d.prepare("INSERT INTO stretches (version_id, seg, a, b, motion, text, created_at) VALUES ('ver-trelook', 0, 0, 4, 0.5, 'Old.', 1)").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES ('lib_e', 'ver-trelook', 'look', 'queued', 'local')").run();
    watching.set("ver-fly", Promise.resolve());
    try {
      const p = await progress("lib_e", "local");
      expect(p).toMatchObject({ left: 1, clips: 1, canStop: false });
      expect(p.share).toBeLessThan(1);
      expect(p.seconds).toBeCloseTo(30, 0);
      expect(p.stages).toContainEqual({ kind: "timeline", done: 0, of: 1, failed: 0, now: "Flying clip" });
    } finally {
      watching.delete("ver-fly");
      saveMyKey("local", "GEMINI_API_KEY", null);
      d.prepare("DELETE FROM jobs WHERE version_id IN ('ver-fly', 'ver-trelook')").run();
      d.prepare("UPDATE assets SET trashed_at = 1 WHERE id IN ('ast-f1', 'ast-f2', 'ast-f3', 'ast-fly')").run();
    }
  });

  it("finished Review videos do not appear in progress() or libraryStatus()", async () => {
    d.prepare("DELETE FROM jobs WHERE state != 'done'").run();
    await progress("lib_e", "local");
    const statusBefore = libraryStatus("lib_e");
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, filed_roll, roll) VALUES ('ast-rev', 'lib_e', 'video', 'Review cut v1', 'ver-rev', 'local', 1, 'none', NULL)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES ('ver-rev', 'ast-rev', 1, 'k', 1, 'sha-rev', '{\"duration\":15}', 'ready', 'local', 1)").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES ('lib_e', 'ver-rev', 'fingerprint', 'queued', 'local')").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES ('lib_e', 'ver-rev', 'describe', 'running', 'local')").run();
    try {
      const p = await progress("lib_e", "local");
      expect(p).toMatchObject({ left: 0, clips: 0, stages: [] });
      expect(libraryStatus("lib_e")).toEqual(statusBefore);
    } finally {
      d.prepare("DELETE FROM jobs WHERE version_id = 'ver-rev'").run();
      d.prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'ast-rev'").run();
    }
  });
});

describe("Wave 4 estimate accuracy fixes", () => {
  // Dedicated clean library with 4 ready 60 s / 30 MB clips so footageOf() and FRESH job queries are unaffected by earlier tests
  d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_w4', 'local', 'W4', 'local', '{"describe":true,"look":true}', 1)`).run();
  for (const i of [1, 2, 3, 4]) {
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_w4', 'video', ?, ?, 'local', 1)").run(`wa${i}`, `clip-${i}`, `wv${i}`);
    d.prepare(
      `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
       VALUES (?, ?, 1, 'k', 30000000, ?, '{"duration":60,"vcodec":"h264"}', 'ready', 'local', 1)`,
    ).run(`wv${i}`, `wa${i}`, `ws${i}`);
  }

  it("persists learned rolling job durations and costs across restarts instead of falling back to cold guesses", async () => {
    clearEstimateState();
    process.env.CT_LOCAL = "1";
    onDeepgram();
    try {
      // Under MIN_RUNS (2 samples): embed remains unmeasured (falls back to cold 2 s guess)
      recordEstimateSample({ type: "pace", key: "embed", seconds: 6 });
      recordEstimateSample({ type: "pace", key: "embed", seconds: 8 });
      const cold = await estimate("lib_w4", "local", { clips: 10, bytes: 10 * 30_000_000 });
      expect(cold.steps.find((s) => s.step === "embed")).toMatchObject({ route: "device", seconds: 20, measured: false });

      // 3rd sample reaches MIN_RUNS -> rolling average is (6 + 8 + 10) / 3 = 8 s/clip
      recordEstimateSample({ type: "pace", key: "embed", seconds: 10 });
      // Also persist 3 pace + 3 cost samples for describe (provider) = 15 s and $0.12 each
      const descPaceKey = paceMetricKey("describe", { table: "descriptions", provider: "anthropic", not: true });
      for (const s of [12, 15, 18]) recordEstimateSample({ type: "pace", key: descPaceKey, seconds: s });
      for (const usd of [0.1, 0.12, 0.14]) recordEstimateSample({ type: "cost", label: DESCRIBE_LABEL, usd });

      // Simulate a full server restart (clear in-memory cache and re-read from DATA_DIR/library/estimate-state.json)
      flushEstimateState();
      reloadEstimateState();

      const warm = await estimate("lib_w4", "local", { clips: 10, bytes: 10 * 30_000_000 });
      expect(warm.steps.find((s) => s.step === "embed")).toMatchObject({ route: "device", seconds: 80, measured: true });
      expect(warm.steps.find((s) => s.step === "describe")!.usd).toBeCloseTo(10 * 0.12, 5);
      expect(warm.steps.find((s) => s.step === "describe")!.seconds).toBeCloseTo((10 * 15) / 3, 5);
      expect(warm.steps.find((s) => s.step === "describe")!.measured).toBe(true);

      // Rolling window stays bounded to 200 samples
      const dgKey = paceMetricKey("transcribe", { table: "transcripts", provider: "deepgram" });
      for (let i = 0; i < 250; i++) recordEstimateSample({ type: "pace", key: dgKey, seconds: i < 50 ? 100 : 12 });
      flushEstimateState();
      reloadEstimateState();
      const bounded = await estimate("lib_w4", "local", { clips: 8, bytes: 8 * 30_000_000 });
      // Last 200 samples are all 12 s; transcripts lane size is 8, so 8 clips = 12 s
      expect(bounded.steps.find((s) => s.step === "transcript")).toMatchObject({ route: "deepgram", measured: true });
      expect(bounded.steps.find((s) => s.step === "transcript")!.seconds).toBeCloseTo(12, 4);
    } finally {
      delete process.env.CT_LOCAL;
      clearEstimateState();
    }
  });

  it("reads DB-measured pace without writing to disk and falls back to recorded samples after restart", async () => {
    const { existsSync } = await import("node:fs");
    const statePath = path.join(dir, "library", "estimate-state.json");
    clearEstimateState();
    d.prepare("DELETE FROM jobs WHERE kind = 'transcribe'").run();
    d.prepare("DELETE FROM transcripts").run();
    try {
      // Insert 3 done deepgram transcribe jobs at 9 s each; estimate() is read-only and must not write estimate-state.json
      for (const v of ["wv1", "wv2", "wv3"]) {
        d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, started_at, done_at) VALUES ('lib_w4', ?, 'transcribe', 'done', 'local', 0, 9000)").run(v);
        d.prepare("INSERT INTO transcripts (version_id, provider, language, text, segments, created_at) VALUES (?, 'deepgram', 'en', '', '[]', 1)").run(v);
      }
      const before = await estimate("lib_w4", "local", { clips: 8, bytes: 8 * 30_000_000 });
      expect(before.steps.find((s) => s.step === "transcript")).toMatchObject({ route: "deepgram", measured: true });
      expect(before.steps.find((s) => s.step === "transcript")!.seconds).toBeCloseTo(9, 4);
      flushEstimateState();
      expect(existsSync(statePath)).toBe(false);

      // Explicitly recorded samples persist across DB pruning and server restart
      const dgKey = paceMetricKey("transcribe", { table: "transcripts", provider: "deepgram" });
      for (let i = 0; i < 3; i++) recordEstimateSample({ type: "pace", key: dgKey, seconds: 9 });
      d.prepare("DELETE FROM jobs WHERE kind = 'transcribe'").run();
      d.prepare("DELETE FROM transcripts").run();
      flushEstimateState();
      reloadEstimateState();

      const afterRestart = await estimate("lib_w4", "local", { clips: 8, bytes: 8 * 30_000_000 });
      expect(afterRestart.steps.find((s) => s.step === "transcript")).toMatchObject({ route: "deepgram", measured: true });
      expect(afterRestart.steps.find((s) => s.step === "transcript")!.seconds).toBeCloseTo(9, 4);
    } finally {
      d.prepare("DELETE FROM jobs WHERE kind = 'transcribe'").run();
      d.prepare("DELETE FROM transcripts").run();
      clearEstimateState();
    }
  });

  it("does not write to disk on repeated idle progress reads and preserves the 60s runEnded grace window", async () => {
    const { existsSync, readFileSync, statSync } = await import("node:fs");
    const statePath = path.join(dir, "library", "estimate-state.json");
    d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
    clearEstimateState();
    try {
      // Idle progress before any run must not create estimate-state.json
      expect(await progress("lib_w4", "local")).toMatchObject({ left: 0, clips: 0 });
      expect(await progress("lib_w4", "local")).toMatchObject({ left: 0, clips: 0 });
      flushEstimateState();
      expect(existsSync(statePath)).toBe(false);

      // Active run -> completes -> records runEnded once
      enqueueJob(d, "lib_w4", "wv1", "thumb", "local");
      expect(await progress("lib_w4", "local")).toMatchObject({ left: 1, clips: 1 });
      d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE library_id = 'lib_w4' AND version_id = 'wv1' AND kind = 'thumb'").run(Date.now());
      expect(await progress("lib_w4", "local")).toMatchObject({ left: 0, clips: 0 });
      flushEstimateState();
      expect(existsSync(statePath)).toBe(true);

      const savedBefore = readFileSync(statePath, "utf8");
      const mtimeBefore = statSync(statePath).mtimeMs;
      const endedBefore = (JSON.parse(savedBefore) as { runs: Record<string, { ended?: number }> }).runs.lib_w4?.ended;
      expect(typeof endedBefore).toBe("number");

      // Wait briefly and poll idle progress repeatedly: file and runEnded timestamp must not change
      await new Promise((r) => setTimeout(r, 25));
      expect(await progress("lib_w4", "local")).toMatchObject({ left: 0, clips: 0 });
      expect(await progress("lib_w4", "local")).toMatchObject({ left: 0, clips: 0 });
      flushEstimateState();
      expect(readFileSync(statePath, "utf8")).toBe(savedBefore);
      expect(statSync(statePath).mtimeMs).toBe(mtimeBefore);

      // A new clip starting after idle polls still includes jobs completed within the 60s window since endedBefore
      const afterEnd = endedBefore! + 5;
      enqueueJob(d, "lib_w4", "wv2", "probe", "local");
      d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE library_id = 'lib_w4' AND version_id = 'wv2' AND kind = 'probe'").run(afterEnd);
      enqueueJob(d, "lib_w4", "wv2", "thumb", "local");
      const next = await progress("lib_w4", "local");
      expect(next.share).toBeCloseTo(0.5, 5);
    } finally {
      d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
      clearEstimateState();
    }
  });

  it("uses exported versioned transcription pricing table with per-account, library setting, and explicit rate overrides", async () => {
    clearEstimateState();
    d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_rate', 'local', 'R', 'local', '{"describe":false}', 1)`).run();
    try {
      expect(TRANSCRIPTION_PRICING.version).toBeTruthy();
      expect(TRANSCRIPTION_PRICING.perMinuteUsd).toEqual({ deepgram: 0.0043, openai: 0.006 });
      expect(transcriptionRatePerMinute("deepgram")).toBe(0.0043);
      expect(transcriptionRatePerMinute("openai")).toBe(0.006);

      // Per-account override persists across restart and applies to estimate() & makeCost()
      setTranscriptionRateOverride("local", "deepgram", 0.0025);
      flushEstimateState();
      reloadEstimateState();
      expect(getTranscriptionRateOverride("local", "deepgram")).toBe(0.0025);
      const acctEst = await estimate("lib_w4", "local", { clips: 10, bytes: 10 * 30_000_000 });
      expect(acctEst.steps.find((s) => s.step === "transcript")!.usd).toBeCloseTo(10 * 0.0025, 6);
      const acctMake = await makeCost("lib_w4", "local", "transcribe", 10, 60);
      expect(acctMake.usd).toBeCloseTo(10 * 0.0025, 6);

      // Library setting overrides per-account rate
      d.prepare(`UPDATE libraries SET settings = '{"describe":false,"transcriptionRates":{"deepgram":0.0015}}' WHERE id = 'lib_rate'`).run();
      expect(transcriptionRatePerMinute("deepgram", { db: d, libraryId: "lib_rate", username: "local" })).toBe(0.0015);
      const libMake = await makeCost("lib_rate", "local", "transcribe", 10, 60);
      expect(libMake.usd).toBeCloseTo(10 * 0.0015, 6);

      // Direct drop override wins over library setting
      const directEst = await estimate("lib_rate", "local", {
        clips: 10,
        bytes: 10 * 1.5e6 * 60,
        transcriptionRates: { deepgram: 0.001 },
      });
      expect(directEst.steps.find((s) => s.step === "transcript")!.usd).toBeCloseTo(10 * 0.001, 6);

      // Clearing per-account override falls back to list price
      setTranscriptionRateOverride("local", "deepgram", null);
      expect(getTranscriptionRateOverride("local", "deepgram")).toBeUndefined();
      expect(transcriptionRatePerMinute("deepgram", { username: "local" })).toBe(0.0043);
    } finally {
      setTranscriptionRateOverride("local", "deepgram", null);
      d.prepare("DELETE FROM libraries WHERE id = 'lib_rate'").run();
      clearEstimateState();
    }
  });

  it("excludes confirmed talking takes from shot descriptions when known while preserving the conservative bound when unknown", async () => {
    const unknown = await estimate("lib_w4", "local", { clips: 10, bytes: 10 * 30_000_000 });
    const unknownLook = unknown.steps.find((s) => s.step === "look")!;
    expect(unknownLook.route).toBe("provider");
    expect(unknownLook.usd).toBeGreaterThan(0);

    // 6 of 10 videos are confirmed talking takes -> only 4 videos get shot descriptions
    const partial = await estimate("lib_w4", "local", { clips: 10, bytes: 10 * 30_000_000, talking: 6 });
    const partialLook = partial.steps.find((s) => s.step === "look")!;
    expect(partialLook.usd).toBeCloseTo(unknownLook.usd * 0.4, 5);
    expect(partialLook.seconds).toBeCloseTo(unknownLook.seconds * 0.4, 5);

    // All 10 videos are confirmed talking takes -> look step is off / $0
    const allTalking = await estimate("lib_w4", "local", { clips: 10, bytes: 10 * 30_000_000, talking: 10 });
    expect(allTalking.steps.find((s) => s.step === "look")).toMatchObject({ route: "off", usd: 0, seconds: 0 });

    // Per-item metadata: 1 talking take (roll "a"), 1 short clip (<= LOOK_MIN_S), 1 long B-roll (roll "b", 60 s), plus 1 unclassified video (60 s conservative bound) -> 2 eligible
    const withItems = await estimate("lib_w4", "local", {
      clips: 4,
      bytes: 4 * 30_000_000,
      items: [
        { roll: "a", durationS: 60 },
        { roll: "b", durationS: 5 },
        { roll: "b", durationS: 60 },
      ],
    });
    const fourUnknown = await estimate("lib_w4", "local", { clips: 4, bytes: 4 * 30_000_000 });
    expect(withItems.steps.find((s) => s.step === "look")!.usd).toBeCloseTo(fourUnknown.steps.find((s) => s.step === "look")!.usd * 0.5, 5);

    // At Max effort (lookTalking: true), confirmed talking takes ARE still included in shot descriptions
    d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_max', 'local', 'Max', 'local', '{"describe":true,"look":true,"lookTalking":true}', 1)`).run();
    try {
      const maxAll = await estimate("lib_max", "local", { clips: 4, bytes: 4 * 60 * 1.5e6 });
      const maxTalking = await estimate("lib_max", "local", { clips: 4, bytes: 4 * 60 * 1.5e6, talking: 4 });
      expect(maxTalking.steps.find((s) => s.step === "look")!.usd).toBeCloseTo(maxAll.steps.find((s) => s.step === "look")!.usd, 5);
    } finally {
      d.prepare("DELETE FROM libraries WHERE id = 'lib_max'").run();
    }
  });

  it("prices sound-only files with an explicit audio-only file profile excluding proxy, thumb, and fingerprint", async () => {
    clearEstimateState();
    expect(FILE_STEP_PROFILES.audio).toEqual(["probe", "wave"]);
    expect(FILE_STEP_PROFILES.video).toEqual(["probe", "thumb", "wave", "fingerprint", "proxy"]);

    // Cold guesses: probe=1s, wave=3s -> 4s per audio clip; thumb=2s, fingerprint=1s -> +3s for video (7s without proxy)
    // files lane size = 1
    const pureAudio = await estimate("lib_w4", "local", { clips: 10, bytes: 10 * 1_000_000, audio: 10, audioBytes: 10 * 1_000_000, music: true });
    const audioFilesStep = pureAudio.steps.find((s) => s.step === "files")!;
    expect(audioFilesStep.seconds).toBeCloseTo(10 * (1 + 3), 5);
    expect(audioFilesStep.measured).toBe(false);

    // Mixed drop (5 videos without proxy + 5 audio): 5*(1+2+3+1) + 5*(1+3) = 55s
    const mixed = await estimate("lib_w4", "local", { clips: 10, bytes: 5 * 30_000_000 + 5 * 1_000_000, audio: 5, audioBytes: 5 * 1_000_000 });
    expect(mixed.steps.find((s) => s.step === "files")!.seconds).toBeCloseTo(5 * 7 + 5 * 4, 5);

    // Measuring ONLY probe & wave makes pure audio drop measured=true (even without thumb/fingerprint runs)
    try {
      for (let i = 0; i < 3; i++) {
        recordEstimateSample({ type: "pace", key: "probe", seconds: 0.5 });
        recordEstimateSample({ type: "pace", key: "wave", seconds: 1.5 });
      }
      const measuredAudio = await estimate("lib_w4", "local", { clips: 10, bytes: 10 * 1_000_000, audio: 10, audioBytes: 10 * 1_000_000, music: true });
      expect(measuredAudio.steps.find((s) => s.step === "files")).toMatchObject({ seconds: 10 * 2, measured: true });
    } finally {
      clearEstimateState();
    }
  });

  it("includes timeline hourly cost alongside shot descriptions in Medium-and-up unanalyzed hourUsd without double-counting", async () => {
    const { saveMyKey } = await import("../my-keys");
    d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_med', 'local', 'Med', 'local', '{"describe":true,"look":true,"lookLevel":"standard","timeline":false}', 1)`).run();
    d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_high', 'local', 'High', 'local', '{"describe":true,"look":true,"lookLevel":"standard","timeline":true,"timelineModel":"gemini-3.8-flash"}', 1)`).run();
    d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_agy', 'local', 'Agy', 'local', '{"describe":true,"look":true,"lookLevel":"standard","timeline":true,"timelineModel":"antigravity"}', 1)`).run();
    try {
      const timelineUsd = watchUsdPerHour("standard", "gemini-3.8-flash");
      expect(timelineUsd).toBeGreaterThan(0);

      // Medium (timeline off): shot descriptions alone
      const med = await estimate("lib_med", "local", { clips: 0, bytes: 0 });
      // High (timeline on) WITHOUT Gemini key yet: still includes timeline hourly cost
      const highNoKey = await estimate("lib_high", "local", { clips: 0, bytes: 0 });
      expect(highNoKey.unanalyzed!.hourUsd - med.unanalyzed!.hourUsd).toBeCloseTo(timelineUsd, 6);

      // High (timeline on) WITH Gemini key: includes timeline cost ONCE (matches lookLevels, no double-counting)
      saveMyKey("local", "GEMINI_API_KEY", "gk-test");
      const highWithKey = await estimate("lib_high", "local", { clips: 0, bytes: 0 });
      expect(highWithKey.unanalyzed!.hourUsd - med.unanalyzed!.hourUsd).toBeCloseTo(timelineUsd, 6);
      expect(highWithKey.unanalyzed!.hourUsd).toBeCloseTo(highWithKey.lookLevels!.find((l) => l.level === "standard")!.usd, 6);

      // Antigravity model costs $0 for timelines
      const agy = await estimate("lib_agy", "local", { clips: 0, bytes: 0 });
      expect(agy.unanalyzed!.hourUsd).toBeCloseTo(med.unanalyzed!.hourUsd, 6);
    } finally {
      saveMyKey("local", "GEMINI_API_KEY", null);
      d.prepare("DELETE FROM libraries WHERE id IN ('lib_med', 'lib_high', 'lib_agy')").run();
    }
  });

  it("persists active progress run baselines across restarts so share and stage counts resume cleanly", async () => {
    d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
    clearEstimateState();
    try {
      for (const v of ["wv1", "wv2", "wv3", "wv4"]) {
        enqueueJob(d, "lib_w4", v, "thumb", "local");
        enqueueJob(d, "lib_w4", v, "proxy", "local");
      }
      const start = await progress("lib_w4", "local");
      expect(start.share).toBe(0);
      expect(start.stages?.find((s) => s.kind === "thumb")).toMatchObject({ done: 0, of: 4 });

      // Finish 2 of the 4 clips completely
      d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE library_id = 'lib_w4' AND version_id IN ('wv1', 'wv2') AND kind IN ('thumb', 'proxy')").run(Date.now());
      const midBeforeRestart = await progress("lib_w4", "local");
      expect(midBeforeRestart.share).toBeCloseTo(0.5, 5);
      expect(midBeforeRestart.stages?.find((s) => s.kind === "thumb")).toMatchObject({ done: 2, of: 4 });

      // Simulate server restart: clear in-memory maps and hydrate from estimate-state.json
      flushEstimateState();
      reloadEstimateState();

      const midAfterRestart = await progress("lib_w4", "local");
      expect(midAfterRestart.share).toBeCloseTo(0.5, 5);
      expect(midAfterRestart.stages?.find((s) => s.kind === "thumb")).toMatchObject({ done: 2, of: 4 });
      expect(midAfterRestart.stages?.find((s) => s.kind === "proxy")).toMatchObject({ done: 2, of: 4 });

      // Complete remaining clips -> baseline clears cleanly
      d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE library_id = 'lib_w4' AND version_id IN ('wv3', 'wv4') AND kind IN ('thumb', 'proxy')").run(Date.now());
      expect(await progress("lib_w4", "local")).toMatchObject({ left: 0, share: 0, stages: [] });
    } finally {
      d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
      clearEstimateState();
    }
  });

  it("accounts for the planned embed step upfront while transcription is queued so progress never steps backward", async () => {
    d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
    clearEstimateState();
    process.env.CT_LOCAL = "1"; // enables on-device embed route
    try {
      const now = Date.now();
      // Clip wv1: probe done, thumb/wave/proxy/transcribe queued (embed not queued yet, but planned after transcribe)
      enqueueJob(d, "lib_w4", "wv1", "probe", "local");
      d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE library_id = 'lib_w4' AND version_id = 'wv1' AND kind = 'probe'").run(now);
      for (const k of ["thumb", "wave", "proxy", "transcribe"]) enqueueJob(d, "lib_w4", "wv1", k, "local");

      const shares: number[] = [];
      const snap = async () => {
        const p = await progress("lib_w4", "local");
        shares.push(p.share);
        return p.share;
      };

      // 1 of 6 (probe done + 4 queued + 1 planned embed)
      expect(await snap()).toBeCloseTo(1 / 6, 5);
      d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE library_id = 'lib_w4' AND version_id = 'wv1' AND kind IN ('thumb', 'wave', 'proxy')").run(now + 1);
      // 4 of 6
      expect(await snap()).toBeCloseTo(4 / 6, 5);

      // Transcribe starts running and enqueues embed BEFORE transcribe is marked done (exact worker.ts sequence)
      d.prepare("UPDATE jobs SET state = 'running', started_at = ? WHERE library_id = 'lib_w4' AND version_id = 'wv1' AND kind = 'transcribe'").run(now + 2);
      enqueueJob(d, "lib_w4", "wv1", "embed", "local", true);
      // Still 4 of 6 — NO backward step!
      expect(await snap()).toBeCloseTo(4 / 6, 5);

      // Transcribe finishes -> 5 of 6
      d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE library_id = 'lib_w4' AND version_id = 'wv1' AND kind = 'transcribe'").run(now + 3);
      expect(await snap()).toBeCloseTo(5 / 6, 5);

      for (let i = 1; i < shares.length; i++) expect(shares[i]).toBeGreaterThanOrEqual(shares[i - 1]!);
    } finally {
      delete process.env.CT_LOCAL;
      d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
      clearEstimateState();
    }
  });

  it("derives plug-in computer-file stage labels dynamically and groups multiple plug-in slots separately", async () => {
    expect(pluginSlotLabel({ kind: "faceblur-intake" })).toBe("Face Blur");
    expect(pluginSlotLabel({})).toBe("Face Blur");
    expect(pluginSlotLabel({ kind: "audio-clean", label: "Studio Audio Clean" })).toBe("Studio Audio Clean");
    expect(pluginSlotLabel({ kind: "color-grade-intake" })).toBe("Color Grade");

    d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
    clearEstimateState();
    const blurItems: MockPreparingItem[] = [{ versionId: "wv1", running: true }, { versionId: "wv2" }];
    const gradeItems: MockPreparingItem[] = [{ versionId: "wv3", running: true }];
    preparing.slots = [
      { kind: "faceblur-intake", preparing: () => blurItems },
      { kind: "color-grade", label: "Color Grade", preparing: () => gradeItems },
    ];
    try {
      const first = await progress("lib_w4", "local");
      const pluginStages = first.stages!.filter((s) => s.kind === "blur");
      expect(pluginStages).toHaveLength(2);
      expect(pluginStages[0]).toMatchObject({ kind: "blur", slot: "faceblur-intake", label: "Face Blur", done: 0, of: 2, failed: 0, now: "clip-1" });
      expect(pluginStages[1]).toMatchObject({ kind: "blur", slot: "color-grade", label: "Color Grade", done: 0, of: 1, failed: 0, now: "clip-3" });

      // Face Blur finishes wv1 while Color Grade is still running wv3 -> each slot tracks independently
      blurItems.splice(0, 1);
      const second = await progress("lib_w4", "local");
      expect(second.stages!.find((s) => s.slot === "faceblur-intake")).toMatchObject({ label: "Face Blur", done: 1, of: 2, failed: 0 });
      expect(second.stages!.find((s) => s.slot === "color-grade")).toMatchObject({ label: "Color Grade", done: 0, of: 1, failed: 0 });
    } finally {
      preparing.slots = null;
      preparing.ids = [];
      clearEstimateState();
    }
  });

  it("includes pending unhanded-over folder clips in remaining time upfront so ETA does not jump upward mid-import", async () => {
    d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
    clearEstimateState();
    watchedFolders.set("lib_w4", new Set(["/Volumes/Card/Import"]));
    folderWalks.set("lib_w4\0/Volumes/Card/Import", { files: 3, adding: 3 });
    try {
      // Before any clip is handed over, remaining seconds already reflects all 3 incoming clips
      const beforeHandover = await progress("lib_w4", "local");
      expect(beforeHandover).toMatchObject({ clips: 3, left: 3, share: 0 });
      expect(beforeHandover.seconds).toBeGreaterThan(0);

      // Hand all 3 clips over into the queue (adding drops to 0, their step jobs appear)
      folderWalks.set("lib_w4\0/Volumes/Card/Import", { files: 3, adding: 0 });
      for (const v of ["wv1", "wv2", "wv3"]) {
        for (const k of ["thumb", "wave", "fingerprint", "transcribe", "describe", "look"]) {
          enqueueJob(d, "lib_w4", v, k, "local", true);
        }
      }
      const afterHandover = await progress("lib_w4", "local");
      // Remaining time does not jump upward above the upfront estimate
      expect(afterHandover.seconds).toBeLessThanOrEqual(beforeHandover.seconds + 1);
    } finally {
      folderWalks.clear();
      watchedFolders.clear();
      d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
      clearEstimateState();
    }
  });

  it("preserves the 60s runEnded grace window and clears stale disk state when a toCome-only run finishes after restart", async () => {
    const { readFileSync, statSync } = await import("node:fs");
    const statePath = path.join(dir, "library", "estimate-state.json");
    d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
    clearEstimateState();
    watchedFolders.set("lib_w4", new Set(["/Volumes/Card/TinyAcrobatics"]));
    folderWalks.set("lib_w4\0/Volumes/Card/TinyAcrobatics", { files: 2, adding: 2 });
    try {
      // Active toCome-only run writes { versions: [], since } to disk
      expect(await progress("lib_w4", "local")).toMatchObject({ clips: 2, left: 2, share: 0 });
      flushEstimateState();
      const beforeRestart = JSON.parse(readFileSync(statePath, "utf8")) as {
        runs: Record<string, { versions: string[]; since?: number; ended?: number }>;
      };
      expect(beforeRestart.runs.lib_w4?.versions).toEqual([]);
      expect(typeof beforeRestart.runs.lib_w4?.since).toBe("number");
      expect(beforeRestart.runs.lib_w4?.ended).toBeUndefined();

      // Restart clears in-memory runs/madeRuns; only runSince hydrates for a toCome-only run
      reloadEstimateState();

      // Incoming clips finish before any jobs appear -> left drops to 0
      folderWalks.set("lib_w4\0/Volumes/Card/TinyAcrobatics", { files: 2, adding: 0 });
      expect(await progress("lib_w4", "local")).toMatchObject({ left: 0, clips: 0, share: 0 });
      flushEstimateState();

      const afterEnd = JSON.parse(readFileSync(statePath, "utf8")) as {
        runs: Record<string, { versions: string[]; since?: number; ended?: number }>;
      };
      expect(afterEnd.runs.lib_w4?.since).toBeUndefined();
      expect(typeof afterEnd.runs.lib_w4?.ended).toBe("number");

      // Repeated idle polls must not write to disk again
      const savedAfterEnd = readFileSync(statePath, "utf8");
      const mtimeAfterEnd = statSync(statePath).mtimeMs;
      await new Promise((r) => setTimeout(r, 25));
      expect(await progress("lib_w4", "local")).toMatchObject({ left: 0, clips: 0 });
      flushEstimateState();
      expect(readFileSync(statePath, "utf8")).toBe(savedAfterEnd);
      expect(statSync(statePath).mtimeMs).toBe(mtimeAfterEnd);

      // A clip starting right after retains the 60s grace window anchored at runEnded
      const endedAt = afterEnd.runs.lib_w4!.ended!;
      enqueueJob(d, "lib_w4", "wv1", "probe", "local");
      d.prepare("UPDATE jobs SET state = 'done', done_at = ? WHERE library_id = 'lib_w4' AND version_id = 'wv1' AND kind = 'probe'").run(endedAt + 5);
      enqueueJob(d, "lib_w4", "wv1", "thumb", "local");
      expect((await progress("lib_w4", "local")).share).toBeCloseTo(0.5, 5);
    } finally {
      folderWalks.clear();
      watchedFolders.clear();
      d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
      clearEstimateState();
    }
  });

  it("does not rewrite estimate-state.json on repeated toCome-only progress polls and coalesces debounced writes", async () => {
    const { existsSync, readFileSync, statSync } = await import("node:fs");
    const { ESTIMATE_PERSIST_DEBOUNCE_MS } = await import("./estimate-state");
    const statePath = path.join(dir, "library", "estimate-state.json");
    d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
    clearEstimateState();
    watchedFolders.set("lib_w4", new Set(["/Volumes/Card/TinyAcrobaticsPoll"]));
    folderWalks.set("lib_w4\0/Volumes/Card/TinyAcrobaticsPoll", { files: 4, adding: 4 });
    try {
      // First toCome-only poll schedules a debounced write (no sync disk write on the hot path)
      expect(await progress("lib_w4", "local")).toMatchObject({ clips: 4, left: 4, share: 0 });
      expect(existsSync(statePath)).toBe(false);
      // Wait for the debounced async write to land on disk
      await new Promise((r) => setTimeout(r, ESTIMATE_PERSIST_DEBOUNCE_MS + 100));
      expect(existsSync(statePath)).toBe(true);

      const savedOnce = readFileSync(statePath, "utf8");
      const mtimeOnce = statSync(statePath).mtimeMs;
      const sinceOnce = (JSON.parse(savedOnce) as { runs: Record<string, { since?: number }> }).runs.lib_w4?.since;
      expect(typeof sinceOnce).toBe("number");

      // Repeated toCome-only polls must keep the exact same runSince and avoid rewriting estimate-state.json
      await new Promise((r) => setTimeout(r, 25));
      expect(await progress("lib_w4", "local")).toMatchObject({ clips: 4, left: 4, share: 0 });
      await new Promise((r) => setTimeout(r, 25));
      expect(await progress("lib_w4", "local")).toMatchObject({ clips: 4, left: 4, share: 0 });
      flushEstimateState();
      expect(readFileSync(statePath, "utf8")).toBe(savedOnce);
      expect(statSync(statePath).mtimeMs).toBe(mtimeOnce);
    } finally {
      folderWalks.clear();
      watchedFolders.clear();
      d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
      clearEstimateState();
    }
  });

  it("persists learned pace, lookPace, and AI cost samples from completed worker jobs across restarts", async () => {
    const { recordUsage, tallyInto } = await import("../lib/mac-claude");
    clearEstimateState();
    d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
    d.prepare("DELETE FROM transcripts WHERE version_id IN ('wv1', 'wv2', 'wv3')").run();
    d.prepare("DELETE FROM descriptions WHERE version_id IN ('wv1', 'wv2', 'wv3')").run();
    try {
      const doneRow = (versionId: string, kind: string, startedAt: number, doneAt: number, claim: string) => {
        const res = d
          .prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, started_at, done_at, claim_id) VALUES ('lib_w4', ?, ?, 'done', 'local', ?, ?, ?)")
          .run(versionId, kind, startedAt, doneAt, claim);
        return { id: Number(res.lastInsertRowid), kind, version_id: versionId, claim_id: claim };
      };

      // 3 deepgram transcribe completions (7s each) + 3 look completions (30s for 60s video => 0.5 s/s) + 3 describe provider completions (14s + $0.08 each)
      for (const [idx, v] of (["wv1", "wv2", "wv3"] as const).entries()) {
        d.prepare("INSERT INTO transcripts (version_id, provider, language, text, segments, created_at) VALUES (?, 'deepgram', 'en', '', '[]', 1)").run(v);
        recordJobEstimateSamples(d, doneRow(v, "transcribe", 10_000 + idx * 1000, 17_000 + idx * 1000, `c-tr-${idx}`));

        const lookSink: Tally = { calls: 0, tokens: 0, costUsd: 0, byLabel: {} };
        recordJobEstimateSamples(d, doneRow(v, "look", 20_000, 50_000, `c-lk-${idx}`), lookSink.byLabel);

        d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES (?, 'ai', 'clip', 'mac-instance', 1)").run(v);
        const descSink: Tally = { calls: 0, tokens: 0, costUsd: 0, byLabel: {} };
        await tallyInto(descSink, () => recordUsage(DESCRIBE_LABEL, { tokens: 100, costUsd: 0.08 }));
        recordJobEstimateSamples(d, doneRow(v, "describe", 30_000, 44_000, `c-ds-${idx}`), descSink.byLabel);
      }

      // Verify estimate-state.json recorded all three learned sample types on disk
      flushEstimateState();
      const { readFileSync } = await import("node:fs");
      const saved = JSON.parse(readFileSync(path.join(dir, "library", "estimate-state.json"), "utf8")) as {
        learned: {
          pace: Record<string, { samples: number[] }>;
          lookPace?: { samples: number[] };
          cost: Record<string, { samples: number[] }>;
        };
      };
      expect(saved.learned.pace[paceMetricKey("transcribe", { table: "transcripts", provider: "deepgram" })]?.samples).toEqual([7, 7, 7]);
      expect(saved.learned.pace[paceMetricKey("describe", { table: "descriptions", provider: "anthropic", not: true })]?.samples).toEqual([14, 14, 14]);
      expect(saved.learned.lookPace?.samples).toEqual([0.5, 0.5, 0.5]);
      expect(saved.learned.cost[DESCRIBE_LABEL]?.samples.length).toBe(3);
      for (const s of saved.learned.cost[DESCRIBE_LABEL]!.samples) expect(s).toBeCloseTo(0.08, 6);

      // Remove DB rows and simulate server restart so estimate() must rely on persisted learned samples
      d.prepare("DELETE FROM jobs WHERE kind IN ('transcribe', 'look', 'describe')").run();
      d.prepare("DELETE FROM transcripts").run();
      d.prepare("DELETE FROM descriptions").run();
      reloadEstimateState();

      const est = await estimate("lib_w4", "local", { clips: 8, bytes: 8 * 30_000_000 });
      expect(est.steps.find((s) => s.step === "transcript")).toMatchObject({ route: "deepgram", measured: true });
      expect(est.steps.find((s) => s.step === "transcript")!.seconds).toBeCloseTo(7, 4);
      expect(est.steps.find((s) => s.step === "describe")!.seconds).toBeCloseTo((8 * 14) / 3, 4);
      expect(est.steps.find((s) => s.step === "describe")!.usd).toBeCloseTo(8 * 0.08, 4);
      // lookPace = 0.5 s/video-s -> 8 clips * 60s * 0.5 / min(3, 8) = 80s
      expect(est.steps.find((s) => s.step === "look")!.seconds).toBeCloseTo((8 * 60 * 0.5) / 3, 4);
    } finally {
      d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
      d.prepare("DELETE FROM transcripts WHERE version_id IN ('wv1', 'wv2', 'wv3')").run();
      d.prepare("DELETE FROM descriptions WHERE version_id IN ('wv1', 'wv2', 'wv3')").run();
      clearEstimateState();
    }
  });

  it("isolates per-job AI cost samples under overlapping Mac-provider and API-key describe/look jobs without cross-contamination", async () => {
    const { recordUsage, tallyInto } = await import("../lib/mac-claude");
    const { LOOK_LABEL } = await import("./shots");
    clearEstimateState();
    d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
    d.prepare("DELETE FROM descriptions WHERE version_id IN ('wv1', 'wv2')").run();
    try {
      const doneRow = (versionId: string, kind: string, claim: string) => {
        const res = d
          .prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor, started_at, done_at, claim_id) VALUES ('lib_w4', ?, ?, 'done', 'local', 1000, 5000, ?)")
          .run(versionId, kind, claim);
        return { id: Number(res.lastInsertRowid), kind, version_id: versionId, claim_id: claim };
      };
      d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES ('wv1', 'ai', 'a', 'mac-instance', 1), ('wv2', 'ai', 'b', 'anthropic', 1)").run();

      const macDescSink: Tally = { calls: 0, tokens: 0, costUsd: 0, byLabel: {} };
      const apiDescSink: Tally = { calls: 0, tokens: 0, costUsd: 0, byLabel: {} };
      const macLookSink: Tally = { calls: 0, tokens: 0, costUsd: 0, byLabel: {} };
      const apiLookSink: Tally = { calls: 0, tokens: 0, costUsd: 0, byLabel: {} };

      // Run all four jobs concurrently with interleaved async awaits and recordUsage calls
      await Promise.all([
        tallyInto(macDescSink, async () => {
          await new Promise((r) => setTimeout(r, 10));
          await recordUsage(DESCRIBE_LABEL, { tokens: 100, costUsd: 0.11 });
          recordJobEstimateSamples(d, doneRow("wv1", "describe", "c-mac-d"), macDescSink.byLabel);
        }),
        tallyInto(apiDescSink, async () => {
          await recordUsage(`${DESCRIBE_LABEL} (API)`, { tokens: 80, costUsd: 0.03 });
          await new Promise((r) => setTimeout(r, 15));
          recordJobEstimateSamples(d, doneRow("wv2", "describe", "c-api-d"), apiDescSink.byLabel);
        }),
        tallyInto(macLookSink, async () => {
          await recordUsage(LOOK_LABEL, { tokens: 500, costUsd: 0.40 });
          await new Promise((r) => setTimeout(r, 5));
          await recordUsage(LOOK_LABEL, { tokens: 500, costUsd: 0.60 });
          recordJobEstimateSamples(d, doneRow("wv3", "look", "c-mac-l"), macLookSink.byLabel);
        }),
        tallyInto(apiLookSink, async () => {
          await new Promise((r) => setTimeout(r, 5));
          await recordUsage(`${LOOK_LABEL} (API)`, { tokens: 400, costUsd: 0.25 });
          recordJobEstimateSamples(d, doneRow("wv4", "look", "c-api-l"), apiLookSink.byLabel);
        }),
      ]);

      // Each sink captured ONLY its own exact label/calls/costUsd
      expect(macDescSink.byLabel).toEqual({ [DESCRIBE_LABEL]: { calls: 1, costUsd: 0.11 } });
      expect(apiDescSink.byLabel).toEqual({ [`${DESCRIBE_LABEL} (API)`]: { calls: 1, costUsd: 0.03 } });
      expect(macLookSink.byLabel).toEqual({ [LOOK_LABEL]: { calls: 2, costUsd: 1.0 } });
      expect(apiLookSink.byLabel).toEqual({ [`${LOOK_LABEL} (API)`]: { calls: 1, costUsd: 0.25 } });

      flushEstimateState();
      const { readFileSync } = await import("node:fs");
      const saved = JSON.parse(readFileSync(path.join(dir, "library", "estimate-state.json"), "utf8")) as {
        learned: { cost: Record<string, { samples: number[] }> };
      };
      // Exactly 1 sample per job/label (no double-counting or cross-label pollution)
      expect(saved.learned.cost[DESCRIBE_LABEL]?.samples).toHaveLength(1);
      expect(saved.learned.cost[DESCRIBE_LABEL]!.samples[0]).toBeCloseTo(0.11, 6);
      expect(saved.learned.cost[`${DESCRIBE_LABEL} (API)`]?.samples).toHaveLength(1);
      expect(saved.learned.cost[`${DESCRIBE_LABEL} (API)`]!.samples[0]).toBeCloseTo(0.03, 6);
      expect(saved.learned.cost[LOOK_LABEL]?.samples).toHaveLength(1);
      expect(saved.learned.cost[LOOK_LABEL]!.samples[0]).toBeCloseTo(0.5, 6);
      expect(saved.learned.cost[`${LOOK_LABEL} (API)`]?.samples).toHaveLength(1);
      expect(saved.learned.cost[`${LOOK_LABEL} (API)`]!.samples[0]).toBeCloseTo(0.25, 6);
    } finally {
      d.prepare("DELETE FROM jobs WHERE library_id = 'lib_w4'").run();
      d.prepare("DELETE FROM descriptions WHERE version_id IN ('wv1', 'wv2')").run();
      clearEstimateState();
    }
  });

  it("cancels an in-flight async write on A -> B -> A revert so stale B never overwrites A on disk", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const statePath = path.join(dir, "library", "estimate-state.json");
    clearEstimateState();
    try {
      // Save initial state A to disk
      setTranscriptionRateOverride("tiny", "deepgram", 0.01);
      flushEstimateState();
      expect(
        (JSON.parse(readFileSync(statePath, "utf8")) as { rateOverrides: Record<string, { deepgram?: number }> }).rateOverrides.tiny?.deepgram,
      ).toBe(0.01);

      // Pause async write B inside writeFile()
      let notifyStarted!: () => void;
      const started = new Promise<void>((r) => (notifyStarted = r));
      let releaseWrite!: () => void;
      const gate = new Promise<void>((r) => (releaseWrite = r));
      fsHook.onWriteFile = async (file, realWrite) => {
        if (!file.includes("estimate-state.json.tmp.")) return realWrite();
        await realWrite();
        notifyStarted();
        await gate;
      };

      // Mutate A -> B and wait until B is in flight
      setTranscriptionRateOverride("tiny", "deepgram", 0.02);
      await started;

      // Revert B -> A while B is still in flight
      setTranscriptionRateOverride("tiny", "deepgram", 0.01);

      // Unblock B and wait for the async write chain to settle
      fsHook.onWriteFile = null;
      releaseWrite();
      await new Promise((r) => setTimeout(r, 50));

      const onDisk = JSON.parse(readFileSync(statePath, "utf8")) as { rateOverrides: Record<string, { deepgram?: number }> };
      expect(onDisk.rateOverrides.tiny?.deepgram).toBe(0.01);
      expect(readdirSync(path.join(dir, "library")).filter((f) => f.includes(".tmp."))).toEqual([]);
    } finally {
      fsHook.onWriteFile = null;
      clearEstimateState();
    }
  });

  it("prevents an in-flight async write from overwriting flushEstimateState() or resurrecting clearEstimateState()", async () => {
    const { existsSync, readdirSync, readFileSync } = await import("node:fs");
    const statePath = path.join(dir, "library", "estimate-state.json");
    clearEstimateState();
    try {
      const pauseNextWrite = () => {
        let notifyStarted!: () => void;
        const started = new Promise<void>((r) => (notifyStarted = r));
        let releaseWrite!: () => void;
        const gate = new Promise<void>((r) => (releaseWrite = r));
        fsHook.onWriteFile = async (file, realWrite) => {
          if (!file.includes("estimate-state.json.tmp.")) return realWrite();
          await realWrite();
          notifyStarted();
          await gate;
        };
        return { started, releaseWrite };
      };

      // 1) In-flight async write of 0.02 vs synchronous flushEstimateState() of 0.03
      const p1 = pauseNextWrite();
      setTranscriptionRateOverride("tiny", "deepgram", 0.02);
      await p1.started;
      setTranscriptionRateOverride("tiny", "deepgram", 0.03);
      flushEstimateState();
      fsHook.onWriteFile = null;
      p1.releaseWrite();
      await new Promise((r) => setTimeout(r, 50));

      const afterFlush = JSON.parse(readFileSync(statePath, "utf8")) as { rateOverrides: Record<string, { deepgram?: number }> };
      expect(afterFlush.rateOverrides.tiny?.deepgram).toBe(0.03);
      expect(readdirSync(path.join(dir, "library")).filter((f) => f.includes(".tmp."))).toEqual([]);

      // 2) In-flight async write of 0.04 vs synchronous clearEstimateState()
      const p2 = pauseNextWrite();
      setTranscriptionRateOverride("tiny", "deepgram", 0.04);
      await p2.started;
      clearEstimateState();
      fsHook.onWriteFile = null;
      p2.releaseWrite();
      await new Promise((r) => setTimeout(r, 50));

      expect(existsSync(statePath)).toBe(false);
      expect(readdirSync(path.join(dir, "library")).filter((f) => f.includes(".tmp."))).toEqual([]);
    } finally {
      fsHook.onWriteFile = null;
      clearEstimateState();
    }
  });

  it("logs a warning instead of throwing when flushEstimateState() hits an unwritable path", async () => {
    const { writeFileSync } = await import("node:fs");
    const blockedRoot = mkdtempSync(path.join(scratch, "estimate-unwritable-"));
    // Putting a regular file at <DATA_DIR>/library makes mkdirSync(..., { recursive: true }) fail deterministically on every OS
    writeFileSync(path.join(blockedRoot, "library"), "not-a-directory");
    const prevDataDir = process.env.DATA_DIR;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.env.DATA_DIR = blockedRoot;
      setTranscriptionRateOverride("tiny", "deepgram", 0.05);
      expect(() => flushEstimateState()).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/estimate state not flushed/));
    } finally {
      warnSpy.mockRestore();
      process.env.DATA_DIR = prevDataDir;
      clearEstimateState();
      rmSync(blockedRoot, { recursive: true, force: true });
    }
  });
});



