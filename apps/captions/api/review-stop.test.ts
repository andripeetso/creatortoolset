import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, expect, it, vi } from "vitest";
import type { AuthVars } from "./auth";

// Review's Stop: a version being made playable ends as Stopped, its ffmpeg killed, and its uploaded file stays.
const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "review-stop-"));
process.env.DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

// while held, every ffmpeg Review starts is a process that waits until it is killed
const SLEEP = path.join(dataDir, "sleep.sh");
writeFileSync(SLEEP, "#!/bin/sh\nexec sleep 60\n");
let hold = false;
vi.mock("./ffmpeg-runtime", async (real) => {
  const actual = await real<typeof import("./ffmpeg-runtime")>();
  return { ...actual, ffmpegCommand: () => (hold ? SLEEP : actual.ffmpegCommand()) };
});
// a save can be held open while a test does something else: a Stop below lands inside one
let heldSave: null | ((data: unknown) => Promise<void>) = null;
vi.mock("./lib/write-json", async (real) => {
  const actual = await real<typeof import("./lib/write-json")>();
  return {
    ...actual,
    writeJsonAtomic: async (file: string, data: unknown, indent?: number) => {
      await actual.writeJsonAtomic(file, data, indent);
      await heldSave?.(data);
    },
  };
});
const taskHooks = {
  offload: false,
  onStartTask: null as null | ((kind: string, ref: string) => Promise<{ state: "queued"; id: number }>),
  onKeep: null as null | ((src: string, dest: string) => Promise<void>),
  dropped: [] as Array<{ kind: string; ref: string }>,
  activeTasks: new Map<string, { id: number; state: "queued" }>(),
};
vi.mock("./work/tasks", async (real) => {
  const actual = await real<typeof import("./work/tasks")>();
  return {
    ...actual,
    taskKinds: () => (taskHooks.offload ? [...new Set([...actual.taskKinds(), "review-transcode"])] : actual.taskKinds()),
    placeTask: (req: Parameters<typeof actual.placeTask>[0]) =>
      taskHooks.offload && req.kind === "review-transcode" ? "computer" : actual.placeTask(req),
    startTask: async (kind: string, ref: string, actor: string, workspace: string | null, input: unknown) => {
      if (taskHooks.offload && kind === "review-transcode" && taskHooks.onStartTask) {
        const res = await taskHooks.onStartTask(kind, ref);
        taskHooks.activeTasks.set(`${kind}:${ref}`, { id: res.id, state: "queued" });
        return res;
      }
      return actual.startTask(kind, ref, actor, workspace, input);
    },
    taskFor: (kind: string, ref: string) => taskHooks.activeTasks.get(`${kind}:${ref}`) ?? actual.taskFor(kind, ref),
    dropTask: (kind: string, ref: string) => {
      taskHooks.dropped.push({ kind, ref });
      taskHooks.activeTasks.delete(`${kind}:${ref}`);
      actual.dropTask(kind, ref);
    },
    keep: async (src: string, dest: string) => {
      if (taskHooks.onKeep) return taskHooks.onKeep(src, dest);
      return actual.keep(src, dest);
    },
  };
});
const { ffmpegCommand } = await import("./ffmpeg-runtime");
const { reviewApp, addVersion, failReviewTranscode, finishReviewTranscode, reviewJobsDone, reviewVersionDir, sourcePath } = await import("./review");
const { inRequestWorkspace } = await import("./lib/workspace-scope");

const WS = "eeeeeeee-0000-4000-8000-0000000000c1";
mkdirSync(path.join(dataDir, "workshop", "projects"), { recursive: true });
writeFileSync(path.join(dataDir, "workshop", "projects", `${WS}.json`), JSON.stringify({ id: WS, owner: "ana", name: "Tiny Acrobatics", createdAt: 1, updatedAt: 1 }));

const app = new Hono<{ Variables: AuthVars }>();
app.use("*", async (c, next) => {
  c.set("user", { username: c.req.header("x-as") ?? "ana", role: "user", cloud: false, off: [] });
  await next();
});
app.use("*", inRequestWorkspace);
app.route("/", reviewApp);

// a second of video a browser can't play as it is (MPEG-4 Part 2 in AVI), so Review makes a proxy of it
const clip = path.join(dataDir, "cut.avi");
execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120", "-c:v", "mpeg4", clip]);
chmodSync(SLEEP, 0o755);

it("stops a version being processed: Stopped, its file kept, and the killed run writes nothing after", async () => {
  hold = true;
  const added = await addVersion(undefined, { owner: "ana", name: "Cut.avi", mime: "video/x-msvideo", bytes: 1, workspace: WS }, async (dest) => void execFileSync("cp", [clip, dest]));
  const id = added!.meta.id;
  const version = async () => ((await (await app.request(`/assets/${id}`)).json()) as { asset: { versions: { n: number; status: string; error?: string }[] } }).asset.versions[0];
  expect((await version()).status).toBe("processing");
  expect((await app.request(`/${id}/stop`, { method: "POST", headers: { "x-as": "bo" } })).status).toBe(404);
  expect(await (await app.request(`/${id}/stop`, { method: "POST" })).json()).toEqual({ ok: true });
  await reviewJobsDone();
  hold = false;
  expect(await version()).toMatchObject({ status: "error", error: "Stopped" });
  expect(existsSync(sourcePath(id, (await version()).n))).toBe(true);
  expect((await app.request(`/${id}/stop`, { method: "POST" })).status).toBe(200);
}, 30_000);

it("Retry prepares a stopped version again, to ready", async () => {
  hold = true;
  const added = await addVersion(undefined, { owner: "ana", name: "Again.avi", mime: "video/x-msvideo", bytes: 1, workspace: WS }, async (dest) => void execFileSync("cp", [clip, dest]));
  const id = added!.meta.id;
  const version = async () => ((await (await app.request(`/assets/${id}`)).json()) as { asset: { versions: { n: number; status: string; error?: string }[] } }).asset.versions[0];
  await app.request(`/${id}/stop`, { method: "POST" });
  await reviewJobsDone();
  hold = false;
  expect((await app.request(`/${id}/retry`, { method: "POST", headers: { "x-as": "bo" } })).status).toBe(404);
  expect(await (await app.request(`/${id}/retry`, { method: "POST" })).json()).toEqual({ ok: true });
  expect((await version()).status).toBe("processing");
  await reviewJobsDone();
  const ready = await version();
  expect(ready.status).toBe("ready");
  expect(ready.error).toBeUndefined();
}, 30_000);

it("a Stop while the upload is still being copied in holds: the run that follows the copy writes nothing", async () => {
  let land!: () => void;
  const copied = new Promise<void>((done) => (land = done));
  const adding = addVersion(undefined, { owner: "ana", name: "Slow.avi", mime: "video/x-msvideo", bytes: 1, workspace: WS }, async (dest) => {
    await copied;
    execFileSync("cp", [clip, dest]);
  });
  let id = "";
  for (let i = 0; i < 50 && !id; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const list = (await (await app.request("/")).json()) as { id: string; name: string }[];
    id = list.find((a) => a.name.startsWith("Slow"))?.id ?? "";
  }
  expect(id).not.toBe("");
  await app.request(`/${id}/stop`, { method: "POST" });
  land();
  await adding;
  await reviewJobsDone();
  expect(((await (await app.request(`/assets/${id}`)).json()) as { asset: { versions: { n: number; status: string; error?: string }[] } }).asset.versions[0]).toMatchObject({ status: "error", error: "Stopped" });
}, 30_000);

it("a Stop that lands while the run saves what it read of the file starts no ffmpeg after it", async () => {
  // the run's save between reading the file and making its thumbnail is held open, so the Stop lands exactly there,
  // where it finds no process to kill
  let reached!: () => void;
  const saving = new Promise<void>((r) => (reached = r));
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  heldSave = async (data) => {
    const m = data as { name?: string; versions?: { progress?: number }[] };
    if (!m?.name?.startsWith("Gap") || m.versions?.[0]?.progress !== 0.1) return;
    heldSave = null;
    reached();
    await released;
  };
  taskHooks.dropped.length = 0;
  try {
    const added = await addVersion(undefined, { owner: "ana", name: "Gap.avi", mime: "video/x-msvideo", bytes: 1, workspace: WS }, async (dest) => void execFileSync("cp", [clip, dest]));
    const id = added!.meta.id;
    await saving;
    const stop = app.request(`/${id}/stop`, { method: "POST" });
    // the Stop marks the version stopped, then drops its task: once the drop shows, the mark is in
    await vi.waitFor(() => expect(taskHooks.dropped).toContainEqual({ kind: "review-transcode", ref: `${id}/1` }), 10_000);
    release();
    expect((await stop).status).toBe(200);
    await reviewJobsDone();
    expect(existsSync(path.join(reviewVersionDir(id, 1), "thumb.jpg"))).toBe(false);
    const after = (await (await app.request(`/assets/${id}`)).json()) as { asset: { versions: { status: string; error?: string }[] } };
    expect(after.asset.versions[0]).toMatchObject({ status: "error", error: "Stopped" });
  } finally {
    heldSave = null;
    release();
  }
}, 30_000);

it("a Stop during offload startTask drops the newly created task and leaves Retry unblocked", async () => {
  let enteredStart!: () => void;
  const startEntered = new Promise<void>((r) => (enteredStart = r));
  let releaseStart!: () => void;
  const startGate = new Promise<void>((r) => (releaseStart = r));

  taskHooks.offload = true;
  taskHooks.dropped.length = 0;
  taskHooks.activeTasks.clear();
  taskHooks.onStartTask = async () => {
    enteredStart();
    await startGate;
    return { state: "queued", id: 701 };
  };

  try {
    const added = await addVersion(undefined, { owner: "ana", name: "OffloadRace.avi", mime: "video/x-msvideo", bytes: 1, workspace: WS }, async (dest) => void execFileSync("cp", [clip, dest]));
    const id = added!.meta.id;
    const key = `${id}/1`;

    await startEntered;
    const stopRes = await app.request(`/${id}/stop`, { method: "POST" });
    expect(stopRes.status).toBe(200);
    const dropsBeforeRelease = taskHooks.dropped.filter((d) => d.kind === "review-transcode" && d.ref === key).length;

    releaseStart();
    await reviewJobsDone();

    // processVersion must drop the task created right before Stop completed, and never leave it offloaded/stopped
    const dropsAfterRelease = taskHooks.dropped.filter((d) => d.kind === "review-transcode" && d.ref === key).length;
    expect(dropsAfterRelease).toBeGreaterThan(dropsBeforeRelease);
    expect(taskHooks.activeTasks.has(`review-transcode:${key}`)).toBe(false);

    const version = async () => ((await (await app.request(`/assets/${id}`)).json()) as { asset: { versions: { n: number; status: string; error?: string }[] } }).asset.versions[0];
    expect(await version()).toMatchObject({ status: "error", error: "Stopped" });

    // Retry must succeed immediately (not stuck in offloaded/stopped)
    taskHooks.offload = false;
    taskHooks.onStartTask = null;
    const retryRes = await app.request(`/${id}/retry`, { method: "POST" });
    expect(retryRes.status).toBe(200);
    await reviewJobsDone();
    expect((await version()).status).toBe("ready");
  } finally {
    taskHooks.offload = false;
    taskHooks.onStartTask = null;
    taskHooks.activeTasks.clear();
  }
}, 30_000);

it("a Stop during finishReviewTranscode keep() does not get overwritten to ready and removes the proxy", async () => {
  taskHooks.offload = true;
  taskHooks.dropped.length = 0;
  taskHooks.activeTasks.clear();
  taskHooks.onStartTask = async () => ({ state: "queued", id: 702 });

  try {
    const added = await addVersion(undefined, { owner: "ana", name: "FinishRace.avi", mime: "video/x-msvideo", bytes: 1, workspace: WS }, async (dest) => void execFileSync("cp", [clip, dest]));
    const id = added!.meta.id;
    await reviewJobsDone(); // processVersion offloaded the task and exited the local queue

    let enteredKeep!: () => void;
    const keepEntered = new Promise<void>((r) => (enteredKeep = r));
    let releaseKeep!: () => void;
    const keepGate = new Promise<void>((r) => (releaseKeep = r));
    const fakeProxy = path.join(dataDir, "fake-proxy.mp4");
    writeFileSync(fakeProxy, "proxy-bytes");
    taskHooks.onKeep = async (_src, dest) => {
      enteredKeep();
      await keepGate;
      writeFileSync(dest, "proxy-bytes");
    };

    const finishing = finishReviewTranscode(id, 1, fakeProxy);
    await keepEntered;

    // Stop runs to completion while finishReviewTranscode is awaiting keep() (writing error:Stopped before deleting stopped key)
    const stopRes = await app.request(`/${id}/stop`, { method: "POST" });
    expect(stopRes.status).toBe(200);

    releaseKeep();
    await finishing;

    const version = async () => ((await (await app.request(`/assets/${id}`)).json()) as { asset: { versions: { n: number; status: string; error?: string }[] } }).asset.versions[0];
    expect(await version()).toMatchObject({ status: "error", error: "Stopped" });
    expect(existsSync(path.join(reviewVersionDir(id, 1), "proxy.mp4"))).toBe(false);

    // Retry must succeed cleanly afterward
    taskHooks.offload = false;
    taskHooks.onStartTask = null;
    taskHooks.onKeep = null;
    const retryRes = await app.request(`/${id}/retry`, { method: "POST" });
    expect(retryRes.status).toBe(200);
    await reviewJobsDone();
    expect((await version()).status).toBe("ready");
  } finally {
    taskHooks.offload = false;
    taskHooks.onStartTask = null;
    taskHooks.onKeep = null;
    taskHooks.activeTasks.clear();
  }
}, 30_000);

it("Stop + immediate Retry while finishReviewTranscode is awaiting keep() returns 409 until finalization finishes", async () => {
  taskHooks.offload = true;
  taskHooks.dropped.length = 0;
  taskHooks.activeTasks.clear();
  taskHooks.onStartTask = async () => ({ state: "queued", id: 703 });

  try {
    const added = await addVersion(undefined, { owner: "ana", name: "ImmediateRetryRace.avi", mime: "video/x-msvideo", bytes: 1, workspace: WS }, async (dest) => void execFileSync("cp", [clip, dest]));
    const id = added!.meta.id;
    await reviewJobsDone();

    let enteredKeep!: () => void;
    const keepEntered = new Promise<void>((r) => (enteredKeep = r));
    let releaseKeep!: () => void;
    const keepGate = new Promise<void>((r) => (releaseKeep = r));
    const fakeProxy = path.join(dataDir, "fake-proxy-703.mp4");
    writeFileSync(fakeProxy, "proxy-bytes");
    taskHooks.onKeep = async (_src, dest) => {
      enteredKeep();
      await keepGate;
      writeFileSync(dest, "proxy-bytes");
    };

    const finishing = finishReviewTranscode(id, 1, fakeProxy);
    await keepEntered;

    expect((await app.request(`/${id}/stop`, { method: "POST" })).status).toBe(200);
    // Immediate Retry while finishReviewTranscode is still in-flight must be refused with 409
    expect((await app.request(`/${id}/retry`, { method: "POST" })).status).toBe(409);

    releaseKeep();
    await finishing;

    const version = async () => ((await (await app.request(`/assets/${id}`)).json()) as { asset: { versions: { n: number; status: string; error?: string }[] } }).asset.versions[0];
    expect(await version()).toMatchObject({ status: "error", error: "Stopped" });
    expect(existsSync(path.join(reviewVersionDir(id, 1), "proxy.mp4"))).toBe(false);

    // Once finishReviewTranscode has exited, Retry succeeds cleanly
    taskHooks.offload = false;
    taskHooks.onStartTask = null;
    taskHooks.onKeep = null;
    expect((await app.request(`/${id}/retry`, { method: "POST" })).status).toBe(200);
    await reviewJobsDone();
    expect((await version()).status).toBe("ready");
  } finally {
    taskHooks.offload = false;
    taskHooks.onStartTask = null;
    taskHooks.onKeep = null;
    taskHooks.activeTasks.clear();
  }
}, 30_000);

it("a late failReviewTranscode after Stop + Retry does not clobber a live processing or ready version", async () => {
  taskHooks.offload = true;
  taskHooks.dropped.length = 0;
  taskHooks.activeTasks.clear();
  taskHooks.onStartTask = async () => ({ state: "queued", id: 704 });

  try {
    const added = await addVersion(undefined, { owner: "ana", name: "LateFailRace.avi", mime: "video/x-msvideo", bytes: 1, workspace: WS }, async (dest) => void execFileSync("cp", [clip, dest]));
    const id = added!.meta.id;
    await reviewJobsDone(); // offloaded to computer

    expect((await app.request(`/${id}/stop`, { method: "POST" })).status).toBe(200);

    // Retry locally while held so the new run is actively processing in the local queue
    taskHooks.offload = false;
    taskHooks.onStartTask = null;
    hold = true;
    expect((await app.request(`/${id}/retry`, { method: "POST" })).status).toBe(200);

    const version = async () => ((await (await app.request(`/assets/${id}`)).json()) as { asset: { versions: { n: number; status: string; error?: string }[] } }).asset.versions[0];
    expect((await version()).status).toBe("processing");

    // Stale failure from the dropped offloaded task must not overwrite the live processing retry
    await failReviewTranscode(id, 1, "stale computer transcode failure");
    expect((await version()).status).toBe("processing");

    // Let the retry finish to ready (stop the held sleep, retry cleanly without hold)
    expect((await app.request(`/${id}/stop`, { method: "POST" })).status).toBe(200);
    await reviewJobsDone();
    hold = false;
    expect((await app.request(`/${id}/retry`, { method: "POST" })).status).toBe(200);
    await reviewJobsDone();
    expect((await version()).status).toBe("ready");
    const proxy = path.join(reviewVersionDir(id, 1), "proxy.mp4");
    expect(existsSync(proxy)).toBe(true);

    // Another late failure after the retry is ready must neither flip status to error nor delete proxy.mp4
    await failReviewTranscode(id, 1, "very late transcode failure");
    expect((await version()).status).toBe("ready");
    expect(existsSync(proxy)).toBe(true);
  } finally {
    hold = false;
    taskHooks.offload = false;
    taskHooks.onStartTask = null;
    taskHooks.activeTasks.clear();
  }
}, 30_000);

it("a late failReviewTranscode with an old taskId does not clobber a newly retried active offloaded task", async () => {
  taskHooks.offload = true;
  taskHooks.dropped.length = 0;
  taskHooks.activeTasks.clear();
  let nextTaskId = 705;
  taskHooks.onStartTask = async () => ({ state: "queued", id: nextTaskId++ });

  try {
    const added = await addVersion(undefined, { owner: "ana", name: "TinyAcrobaticsOffloadRetry.avi", mime: "video/x-msvideo", bytes: 1, workspace: WS }, async (dest) => void execFileSync("cp", [clip, dest]));
    const id = added!.meta.id;
    await reviewJobsDone(); // offloaded as task 705

    // Stop old task 705 and Retry into a new offloaded task 706
    expect((await app.request(`/${id}/stop`, { method: "POST" })).status).toBe(200);
    expect((await app.request(`/${id}/retry`, { method: "POST" })).status).toBe(200);
    await reviewJobsDone(); // offloaded as task 706

    const version = async () => ((await (await app.request(`/assets/${id}`)).json()) as { asset: { versions: { n: number; status: string; error?: string }[] } }).asset.versions[0];
    expect((await version()).status).toBe("processing");

    // Late failure callback from superseded task 705 must be ignored completely (keeping status=processing and offloaded tracking)
    await failReviewTranscode(id, 1, "stale old task failure", 705);
    expect((await version()).status).toBe("processing");
    const { reviewWork } = await import("./review");
    expect((await reviewWork("ana")).some((w) => w.id === `${id}/1`)).toBe(true);

    // Completing the active task 706 transitions cleanly to ready
    const fakeProxy = path.join(dataDir, "tiny-proxy-706.mp4");
    writeFileSync(fakeProxy, "proxy-bytes");
    taskHooks.onKeep = async (_src, dest) => writeFileSync(dest, "proxy-bytes");
    await finishReviewTranscode(id, 1, fakeProxy, 706);
    expect((await version()).status).toBe("ready");
    expect((await reviewWork("ana")).some((w) => w.id === `${id}/1`)).toBe(false);
  } finally {
    taskHooks.offload = false;
    taskHooks.onStartTask = null;
    taskHooks.onKeep = null;
    taskHooks.activeTasks.clear();
  }
}, 30_000);

