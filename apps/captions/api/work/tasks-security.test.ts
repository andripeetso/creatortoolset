import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { WORK_V, type TaskPackage } from "../../contracts/work";

const root = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "work-tasks-sec-"));
const serverData = path.join(root, "server-data");
const workerData = path.join(root, "worker-data");
mkdirSync(serverData, { recursive: true });
mkdirSync(workerData, { recursive: true });
process.env.DATA_DIR = serverData;
process.env.APP_SECRET = "tasks-security-test-secret";
vi.mock("../plugins.gen", () => ({ serverPlugins: [] }));

const app = (await import("../boot")).default;
const { env } = await import("../lib/env");
const { pairDevice, saveReport, setDeviceWork, touchDevice } = await import("../lib/devices");
const { storageFilePath } = await import("../lib/storage");
const { libraryDb } = await import("../library/db");
const { saveToLibrary } = await import("../library/routes");
const { CLAIM_POLL } = await import("./routes");
const { client } = await import("./computer");
const { writeServerWork } = await import("./server-work");
const { authorizedLocalPath, claimTask, localInput, placeTask, runTaskJob, startTask, taskFor, taskKind } = await import("./tasks");
const { REVIEW_FRAME } = await import("./tasks/review");
CLAIM_POLL.holdMs = 0;

afterAll(() => {
  env.dataDir = serverData;
  rmSync(root, { recursive: true, force: true });
});

function writeStorage(actor: string, doc: unknown): void {
  const file = storageFilePath(serverData, actor);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(doc), "utf8");
}

function seedLibraryClip(actor: string, opts: { macPath?: string; sourcePath?: string; placePath?: string; placeState?: string }): { libId: string; assetId: string; verId: string } {
  const db = libraryDb();
  const libId = `lib_${randomUUID().slice(0, 8)}`;
  const assetId = `ast_${randomUUID().slice(0, 8)}`;
  const verId = `ver_${randomUUID().slice(0, 8)}`;
  db.prepare("INSERT INTO libraries (id, name, workspace_id, storage_kind, created_at) VALUES (?, 'Test Lib', ?, 'local', 1)").run(libId, actor);
  db.prepare("INSERT INTO assets (id, library_id, title, kind, created_by, created_at) VALUES (?, ?, 'Clip', 'video', ?, 1)").run(assetId, libId, actor);
  db.prepare(
    "INSERT INTO asset_versions (id, asset_id, n, source_key, source_path, mac_path, bytes, sha256, state, created_by, created_at) VALUES (?, ?, 1, ?, ?, ?, 1024, ?, 'ready', ?, 1)",
  ).run(verId, assetId, `mac:${verId}`, opts.sourcePath ?? null, opts.macPath ?? null, randomUUID().slice(0, 12), actor);
  if (opts.placePath) {
    db.prepare(
      "INSERT INTO version_places (version_id, device, kind, folder_id, path, bytes, state) VALUES (?, 'dev-1', 'original', '', ?, 1024, ?)",
    ).run(verId, opts.placePath, opts.placeState ?? "verified");
  }
  return { libId, assetId, verId };
}

describe("remote worker localInput & claimTask authorization", () => {
  const received: { ref: string; text: string; downloaded: boolean }[] = [];
  let serverFileHits = 0;

  taskKind<{ paths: { src: string }; sizes?: { src: number } }, { downloaded: boolean }>("test-local-media", {
    serve: () => {
      serverFileHits++;
      return undefined;
    },
    async run(_input, ctx) {
      const p = await ctx.file("src");
      await writeFile(path.join(ctx.dir, "out.txt"), readFileSync(p, "utf8"));
      return { result: { downloaded: p.startsWith(ctx.dir) }, files: ["out.txt"] };
    },
    apply: (t, r, files) => void received.push({ ref: t.ref, text: readFileSync(files["out.txt"]!, "utf8"), downloaded: r.downloaded }),
  });

  it("allows a remote worker with a separate DATA_DIR to read DB-registered and storage-folder media via localAllowed/localRoots", async () => {
    writeServerWork({ on: false });
    const actor = "worker-actor";
    const pc = pairDevice(actor, "Remote Mac");
    setDeviceWork(pc.device.id, { v: WORK_V, steps: [], tasks: ["test-local-media"] });
    touchDevice(pc.device.id);

    const mediaDir = path.join(root, "worker-media");
    const dbDir = path.join(root, "worker-db-only");
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(dbDir, { recursive: true });
    const storageClip = path.join(mediaDir, "shoot.mp4");
    const dbClip = path.join(dbDir, "mac-only.mov");
    writeFileSync(storageClip, "storage-media-bytes");
    writeFileSync(dbClip, "db-registered-bytes");

    writeStorage(actor, {
      folders: [{ id: "f1", name: "Media", origin: { deviceId: pc.device.id, path: mediaDir } }],
    });
    seedLibraryClip(actor, { macPath: dbClip });

    // Worker client switches env.dataDir back to serverData ONLY inside HTTP calls to the server app,
    // while runTaskJob + localInput run under workerData (no library.sqlite or storage/<actor>.json).
    const workerFetch = async (u: string, i?: RequestInit) => {
      const prev = env.dataDir;
      env.dataDir = serverData;
      try {
        return await app.request(u, i);
      } finally {
        env.dataDir = prev;
      }
    };
    const o = { server: "http://server.test", token: pc.token, beatMs: 20, fetch: workerFetch };
    const c = client(o);
    const claim = async (tasks: string[]) => (await c.post<{ task?: TaskPackage }>("work/claim", { v: WORK_V, steps: [], tasks })).task;

    // 1. DB-registered path (not inside any storage folder): authorized via localAllowed
    await startTask("test-local-media", "db-path", actor, null, { paths: { src: dbClip }, sizes: { src: 19 } });
    const pkgDb = await claim(["test-local-media"]);
    expect(pkgDb).toBeDefined();
    expect(pkgDb!.localAllowed).toEqual({ src: path.resolve(dbClip) });
    expect(pkgDb!.localRoots).toContain(mediaDir);

    serverFileHits = 0;
    env.dataDir = workerData;
    try {
      expect(await runTaskJob(pkgDb!, c, o)).toBe("done");
    } finally {
      env.dataDir = serverData;
    }
    expect(serverFileHits).toBe(0);
    expect(received.at(-1)).toEqual({ ref: "db-path", text: "db-registered-bytes", downloaded: false });

    // 2. Storage-folder path (not registered in DB): authorized via localRoots
    await startTask("test-local-media", "storage-path", actor, null, { paths: { src: storageClip } });
    const pkgStorage = await claim(["test-local-media"]);
    expect(pkgStorage).toBeDefined();
    expect(pkgStorage!.localAllowed).toBeUndefined();
    expect(pkgStorage!.localRoots).toContain(mediaDir);

    serverFileHits = 0;
    env.dataDir = workerData;
    try {
      expect(await runTaskJob(pkgStorage!, c, o)).toBe("done");
    } finally {
      env.dataDir = serverData;
    }
    expect(serverFileHits).toBe(0);
    expect(received.at(-1)).toEqual({ ref: "storage-path", text: "storage-media-bytes", downloaded: false });
  });

  it("blocks symlink escapes, symlink swaps, traversal, non-media extensions, and cross-actor paths", () => {
    const alice = "sec-alice";
    const bob = "sec-bob";
    const aliceDir = path.join(root, "alice-storage");
    const outsideDir = path.join(root, "outside");
    mkdirSync(aliceDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const goodClip = path.join(aliceDir, "ok.mp4");
    const goodText = path.join(aliceDir, "notes.txt");
    const secretMedia = path.join(outsideDir, "secret.mp4");
    const secretTxt = path.join(outsideDir, "secret.txt");
    writeFileSync(goodClip, "alice-video");
    writeFileSync(goodText, "alice-notes");
    writeFileSync(secretMedia, "bob-secret-video");
    writeFileSync(secretTxt, "bob-secret-text");

    const escapeLink = path.join(aliceDir, "escape.mp4");
    symlinkSync(secretMedia, escapeLink);
    const swapLink = path.join(outsideDir, "swapped.mp4");
    symlinkSync(secretMedia, swapLink);

    writeStorage(alice, { folders: [{ id: "a1", name: "Alice", origin: { deviceId: "d1", path: aliceDir } }] });
    seedLibraryClip(alice, { macPath: swapLink });
    seedLibraryClip(bob, { macPath: secretMedia });

    // authorizedLocalPath checks
    expect(authorizedLocalPath(goodClip, alice, { requireExists: true })).toBeDefined();
    expect(authorizedLocalPath(goodText, alice, { requireExists: true })).toBeUndefined(); // non-media extension
    expect(authorizedLocalPath(escapeLink, alice, { requireExists: true })).toBeUndefined(); // symlink escape out of storage root
    expect(authorizedLocalPath(swapLink, alice, { requireExists: true })).toBeUndefined(); // symlink swap on DB-registered path
    expect(authorizedLocalPath(path.join(aliceDir, "..", "outside", "secret.mp4"), alice, { requireExists: true })).toBeUndefined(); // .. traversal
    expect(authorizedLocalPath(secretMedia, alice, { requireExists: true })).toBeUndefined(); // cross-actor isolation
    expect(authorizedLocalPath(secretMedia, bob, { requireExists: true })).toBeDefined(); // bob owns it

    // localInput checks with server-provided localRoots / localAllowed
    expect(localInput({ paths: { src: goodClip } }, "src", alice, [aliceDir])).toBe(goodClip);
    expect(localInput({ paths: { src: escapeLink } }, "src", alice, [aliceDir])).toBeUndefined();
    expect(localInput({ paths: { src: swapLink } }, "src", alice, [], { src: swapLink })).toBeUndefined();
    expect(localInput({ paths: { src: goodText } }, "src", alice, [aliceDir])).toBeUndefined();
    expect(localInput({ paths: { src: secretMedia } }, "src", alice, [aliceDir])).toBeUndefined();
    expect(localInput({ paths: { src: goodClip }, sizes: { src: 999 } }, "src", alice, [aliceDir])).toBeUndefined();
  });

  it("recognizes version_places originals, SMB/NAS mounts from device disks, and remote ~/ storage folders", () => {
    const actor = "nas-actor";
    const originDev = pairDevice(actor, "Origin Mac");
    const peerDev = pairDevice(actor, "Peer Mac");
    const nasMount = path.join(root, "nas-share");
    const nasClip = path.join(nasMount, "Shoots", "clip.mov");
    mkdirSync(path.dirname(nasClip), { recursive: true });
    writeFileSync(nasClip, "nas-bytes");

    saveReport(originDev.device.id, {
      at: Date.now(),
      drivers: [],
      homes: [],
      machine: {
        cpus: 8,
        memGb: 16,
        host: "origin-mac.local",
        disks: [{ name: "NAS", path: "/Volumes/Media", network: true, fs: "smb", server: "nas.local", share: "media", freeGb: 100 }],
      },
    });
    saveReport(peerDev.device.id, {
      at: Date.now(),
      drivers: [],
      homes: [],
      machine: {
        cpus: 8,
        memGb: 16,
        host: "peer-mac.local",
        disks: [{ name: "NAS", path: nasMount, network: true, fs: "smb", server: "nas.local", share: "media", freeGb: 100 }],
      },
    });
    writeStorage(actor, {
      folders: [
        { id: "nas", name: "NAS", role: "footage", origin: { host: originDev.device.id, path: "/Volumes/Media/Shoots" } },
        { id: "home-movies", name: "Movies", role: "footage", origin: { host: originDev.device.id, path: "~/Movies" } },
      ],
    });

    // SMB mount on peerDev resolved dynamically via withMounts(folders, listDevices(...))
    expect(authorizedLocalPath(nasClip, actor, { requireExists: true })).toBeDefined();

    // Remote ~/Movies path (does not exist on server): allowed under /Users/<other>/Movies/...
    expect(authorizedLocalPath("/Users/someoneelse/Movies/take1.mp4", actor)).toBe("/Users/someoneelse/Movies/take1.mp4");
    // Outside ~/Movies or attempting traversal from ~/Movies: rejected
    expect(authorizedLocalPath("/Users/someoneelse/Desktop/take1.mp4", actor)).toBeUndefined();
    expect(authorizedLocalPath("/Users/someoneelse/Movies/../Desktop/take1.mp4", actor)).toBeUndefined();

    // Bare "~" root must not authorize arbitrary remote home paths
    writeStorage("bare-tilde", {
      folders: [{ id: "h", name: "Home", role: "footage", origin: { host: originDev.device.id, path: "~" } }],
    });
    expect(authorizedLocalPath("/Users/someoneelse/Secrets/clip.mp4", "bare-tilde")).toBeUndefined();

    // version_places original path authorized when not gone, rejected when gone
    const placedPath = "/Users/someoneelse/Archive/original.mov";
    const gonePath = "/Users/someoneelse/Archive/deleted.mov";
    seedLibraryClip(actor, { placePath: placedPath, placeState: "verified" });
    seedLibraryClip(actor, { placePath: gonePath, placeState: "gone" });
    expect(authorizedLocalPath(placedPath, actor)).toBe(placedPath);
    expect(authorizedLocalPath(gonePath, actor)).toBeUndefined();

    // Worker localInput expands ~/... against THIS machine's homedir
    const homeDir = homedir();
    const localHomeSub = mkdtempSync(path.join(homeDir, ".ct-sec-test-"));
    try {
      const relSub = path.relative(homeDir, localHomeSub);
      const localClip = path.join(localHomeSub, "cam.mp4");
      writeFileSync(localClip, "home-media");
      expect(localInput({ paths: { src: localClip } }, "src", actor, [`~/${relSub}`])).toBe(localClip);
    } finally {
      rmSync(localHomeSub, { recursive: true, force: true });
    }
  });
});

describe("REVIEW_FRAME multi-Mac server routing", () => {
  it("routes another paired Mac's local-only clip to that computer instead of running on This Mac", () => {
    const actor = "multi-mac";
    const thisMac = pairDevice(actor, "This Mac");
    const otherMac = pairDevice(actor, "Other Mac");
    saveReport(thisMac.device.id, { at: Date.now(), drivers: [], homes: [], machine: { cpus: 8, memGb: 16, host: hostname() } });
    saveReport(otherMac.device.id, { at: Date.now(), drivers: [], homes: [], machine: { cpus: 8, memGb: 16, host: "other-studio-mac.local" } });
    setDeviceWork(otherMac.device.id, { v: WORK_V, steps: [], tasks: [REVIEW_FRAME] });
    touchDevice(otherMac.device.id);

    process.env.CT_LOCAL = "1";
    try {
      // Clip on another paired Mac (src === "", device === otherMac): must NOT run on this Mac server
      expect(placeTask({ kind: REVIEW_FRAME, actor, workspace: null, input: { src: "", device: otherMac.device.id, at: 1 } })).toBe("computer");
      // Clip on This Mac (device === thisMac) or with no device: MAY run on this Mac server
      expect(placeTask({ kind: REVIEW_FRAME, actor, workspace: null, input: { src: "", device: thisMac.device.id, at: 1 } })).toBe("server");
      expect(placeTask({ kind: REVIEW_FRAME, actor, workspace: null, input: { src: "", at: 1 } })).toBe("server");
      // Clip hosted on server (src non-empty): MAY run on this Mac server regardless of device
      expect(placeTask({ kind: REVIEW_FRAME, actor, workspace: null, input: { src: "/tmp/hosted.mp4", device: otherMac.device.id, at: 1 } })).toBe("server");
      // Clip with remote paths.src that does NOT exist on This Mac and no device: routes to computer
      expect(placeTask({ kind: REVIEW_FRAME, actor, workspace: null, input: { src: "", paths: { src: "/Volumes/OtherMac/Shoots/clip.mov" }, at: 1 } })).toBe("computer");
      // Clip with authorized local paths.src that DOES exist on This Mac and no device: MAY run on This Mac server
      const localDir = path.join(root, "this-mac-footage");
      mkdirSync(localDir, { recursive: true });
      const localSrc = path.join(localDir, "this-mac-local.mp4");
      writeFileSync(localSrc, "local-bytes");
      writeStorage(actor, { folders: [{ id: "local", name: "Local", role: "footage", origin: { host: thisMac.device.id, path: localDir } }] });
      expect(placeTask({ kind: REVIEW_FRAME, actor, workspace: null, input: { src: "", paths: { src: localSrc }, at: 1 } })).toBe("server");
    } finally {
      delete process.env.CT_LOCAL;
    }
  });

  it("blocks ancestor-directory symlink escapes in both authorizedLocalPath and localInput", () => {
    const actor = "ancestor-symlink";
    const dev = pairDevice(actor, "Actor Mac");
    const allowedDir = path.join(root, "allowed-ancestor");
    const outsideDir = path.join(root, "outside-ancestor");
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideClip = path.join(outsideDir, "secret.mp4");
    writeFileSync(outsideClip, "secret-video");
    const dirLink = path.join(allowedDir, "sublink");
    symlinkSync(outsideDir, dirLink);
    const escapedPath = path.join(dirLink, "secret.mp4");
    writeStorage(actor, { folders: [{ id: "f1", name: "Allowed", role: "footage", origin: { host: dev.device.id, path: allowedDir } }] });

    expect(authorizedLocalPath(escapedPath, actor, { requireExists: true })).toBeUndefined();
    expect(localInput({ paths: { src: escapedPath } }, "src", actor, [allowedDir])).toBeUndefined();
    expect(localInput({ paths: { src: escapedPath } }, "src", actor, [], { src: escapedPath })).toBeUndefined();
  });
});

describe("saveToLibrary duplicate probe backfill", () => {
  it("backfills probe and promotes state to ready when saving duplicate bytes with opts.probe", async () => {
    const actor = "dup-actor";
    const db = libraryDb();
    const libId = `lib_${randomUUID().slice(0, 8)}`;
    db.prepare("INSERT INTO libraries (id, name, workspace_id, storage_kind, settings, created_at) VALUES (?, 'Dup Lib', ?, 'local', ?, 1)").run(
      libId,
      actor,
      JSON.stringify({ upload: "all" }),
    );

    const wav = path.join(root, "whoosh.wav");
    writeFileSync(wav, "RIFF-duplicate-test-bytes");

    // First save without probe leaves probe NULL and state='processing'
    const first = await saveToLibrary(actor, wav, "whoosh.wav", [], libId);
    expect(first && "assetId" in first).toBe(true);
    if (!first || !("assetId" in first)) throw new Error("expected assetId");

    const before = db.prepare("SELECT probe, state FROM asset_versions WHERE id = ?").get(first.versionId) as { probe: string | null; state: string };
    expect(before.probe).toBeNull();
    expect(before.state).toBe("processing");

    // Second save of identical bytes with opts.probe returns duplicateOf AND backfills probe + ready state
    const probe = { duration: 2.5, width: 0, height: 0, fps: 0, rotation: 0, format: "wav", vcodec: "", pixFmt: "", acodec: "pcm_s16le" };
    const second = await saveToLibrary(actor, wav, "whoosh.wav", [], libId, false, undefined, { probe });
    expect(second).toEqual({ duplicateOf: first.assetId });

    const after = db.prepare("SELECT probe, state FROM asset_versions WHERE id = ?").get(first.versionId) as { probe: string | null; state: string };
    expect(after.state).toBe("ready");
    expect(JSON.parse(after.probe!)).toMatchObject(probe);
    // Sanity check taskFor unused import avoidance
    expect(taskFor("nonexistent", "none")).toBeUndefined();
  });
});

describe("sweepTasks", () => {
  it("preserves both c<id> and <id>-<claim> folders of a running task and removes stale folders", async () => {
    const { existsSync } = await import("node:fs");
    const { listDevices } = await import("../lib/devices");
    const { sweepTasks } = await import("./tasks");
    const actor = "sweep-actor";
    const dev = pairDevice(actor, "Sweep Mac");
    setDeviceWork(dev.device.id, { v: WORK_V, steps: [], tasks: [REVIEW_FRAME] });
    touchDevice(dev.device.id);
    writeServerWork({ on: false });
    const started = await startTask(REVIEW_FRAME, `sweep-${randomUUID()}`, actor, null, { src: "/tmp/a.mp4" });
    expect(started.state).toBe("queued");
    const id = started.state === "queued" ? started.id : -1;
    const updated = listDevices((d) => d.id === dev.device.id)[0]!;
    const pkg = claimTask(updated);
    expect(pkg?.task.id).toBe(id);

    const tasksRoot = path.join(serverData, "tasks");
    const activeWorkerDir = path.join(tasksRoot, `c${id}`);
    const activeServerDir = path.join(tasksRoot, `${id}-${pkg!.task.claim}`);
    const staleWorkerDir = path.join(tasksRoot, "c999999");
    const staleServerDir = path.join(tasksRoot, "999999-oldclaim");
    const invalidDir = path.join(tasksRoot, "not-a-task");
    for (const d of [activeWorkerDir, activeServerDir, staleWorkerDir, staleServerDir, invalidDir]) {
      mkdirSync(d, { recursive: true });
    }

    await sweepTasks();

    expect(existsSync(activeWorkerDir)).toBe(true);
    expect(existsSync(activeServerDir)).toBe(true);
    expect(existsSync(staleWorkerDir)).toBe(false);
    expect(existsSync(staleServerDir)).toBe(false);
    expect(existsSync(invalidDir)).toBe(false);
  });
});
