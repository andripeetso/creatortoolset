import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { EditMeta } from "./store";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-worker-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-worker-test-secret";

const { randomUUID } = await import("node:crypto");
const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { registerDeviceKinds } = await import("./engine");
const { saveEdit } = await import("./store");
const {
  EDITOR_WORKERS,
  STEPS,
  editorStepsAtRisk,
  editorWorkerCount,
  startEditorWorker,
  tick,
  waitsForDevice,
} = await import("./worker");

registerDeviceKinds(["fake-worker-device-kind"]);

async function makeEdit(actor: string, name: string): Promise<EditMeta> {
  const edit = {
    id: randomUUID(),
    name,
    workspaceId: actor,
    createdBy: actor,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sources: [],
  } as unknown as EditMeta;
  await saveEdit(edit);
  return edit;
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const origSteps = { ...STEPS };
const origWorkersEnv = process.env.CT_EDITOR_WORKERS;

afterEach(async () => {
  await waitUntil(() => editorStepsAtRisk() === 0, 5000);
  Object.assign(STEPS, origSteps);
  if (origWorkersEnv === undefined) delete process.env.CT_EDITOR_WORKERS;
  else process.env.CT_EDITOR_WORKERS = origWorkersEnv;
  libraryDb().exec("DELETE FROM edit_jobs");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("bounded parallel editor worker queue", () => {
  it("defaults editorWorkerCount to 4 and clamps CT_EDITOR_WORKERS with a minimum of 2", () => {
    delete process.env.CT_EDITOR_WORKERS;
    expect(editorWorkerCount()).toBe(4);
    expect(EDITOR_WORKERS).toBeGreaterThanOrEqual(2);

    process.env.CT_EDITOR_WORKERS = "1";
    expect(editorWorkerCount()).toBe(2);

    process.env.CT_EDITOR_WORKERS = "6";
    expect(editorWorkerCount()).toBe(6);

    process.env.CT_EDITOR_WORKERS = "not-a-number";
    expect(editorWorkerCount()).toBe(4);
  });

  it("runs two different edits in parallel through startEditorWorker", async () => {
    const e1 = await makeEdit("alice", "Edit A");
    const e2 = await makeEdit("bob", "Edit B");
    const db = libraryDb();
    enqueueJob(db, e1.workspaceId, `${e1.id}:v1`, "broll", "alice", false, "edit_jobs");
    enqueueJob(db, e2.workspaceId, `${e2.id}:v1`, "broll", "bob", false, "edit_jobs");

    const gate = deferred();
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    STEPS.broll = async ({ edit }) => {
      active++;
      peak = Math.max(peak, active);
      started.push(edit.id);
      await gate.promise;
      active--;
    };
    // Prevent follow-up post step from doing real work after broll finishes
    STEPS.post = async () => {};
    STEPS.preview = async () => {};
    STEPS.file = async () => {};

    const stop = startEditorWorker();
    try {
      await waitUntil(() => started.length === 2);
      expect(peak).toBe(2);
      expect(editorStepsAtRisk()).toBe(2);
      expect(new Set(started)).toEqual(new Set([e1.id, e2.id]));
      gate.resolve();
      await waitUntil(() => {
        const rows = db.prepare("SELECT state FROM edit_jobs WHERE kind = 'broll'").all() as { state: string }[];
        return rows.length === 2 && rows.every((r) => r.state === "done");
      });
    } finally {
      stop();
    }
  });

  it("runs independent variants (v1 and v2) of the same edit in parallel", async () => {
    const e = await makeEdit("alice", "Multi Variant");
    const db = libraryDb();
    enqueueJob(db, e.workspaceId, `${e.id}:v1`, "broll", "alice", false, "edit_jobs");
    enqueueJob(db, e.workspaceId, `${e.id}:v2`, "broll", "alice", false, "edit_jobs");

    const gate = deferred();
    let active = 0;
    let peak = 0;
    const variants: string[] = [];
    STEPS.broll = async ({ variant }) => {
      active++;
      peak = Math.max(peak, active);
      variants.push(variant);
      await gate.promise;
      active--;
    };

    const t1 = tick(1000);
    await waitUntil(() => variants.length === 1);
    const t2 = tick(1000);
    await waitUntil(() => variants.length === 2);

    expect(peak).toBe(2);
    expect(new Set(variants)).toEqual(new Set(["v1", "v2"]));

    gate.resolve();
    expect(await t1).toBe(true);
    expect(await t2).toBe(true);
    expect(editorStepsAtRisk()).toBe(0);
  });

  it("serializes whole-edit steps with variant steps of the same edit while allowing another edit in parallel", async () => {
    const e1 = await makeEdit("alice", "Whole Edit Lock");
    const e2 = await makeEdit("bob", "Independent Edit");
    const db = libraryDb();

    // Whole-edit step on e1 + variant step on e1 + variant step on e2
    enqueueJob(db, e1.workspaceId, `${e1.id}:`, "analyze", "alice", false, "edit_jobs");
    enqueueJob(db, e1.workspaceId, `${e1.id}:v1`, "broll", "alice", false, "edit_jobs");
    enqueueJob(db, e2.workspaceId, `${e2.id}:v1`, "broll", "bob", false, "edit_jobs");

    const analyzeGate = deferred();
    const brollGate = deferred();
    const started: string[] = [];
    STEPS.analyze = async ({ edit }) => {
      started.push(`analyze:${edit.id}`);
      await analyzeGate.promise;
    };
    STEPS.broll = async ({ edit, variant }) => {
      started.push(`broll:${edit.id}:${variant}`);
      await brollGate.promise;
    };

    // 1) First tick claims e1 whole-edit analyze
    const p1 = tick(2000);
    await waitUntil(() => started.includes(`analyze:${e1.id}`));

    // 2) Second tick skips e1:v1 (blocked by whole-edit e1:) and runs e2:v1 in parallel
    const p2 = tick(2000);
    await waitUntil(() => started.includes(`broll:${e2.id}:v1`));

    // 3) Third tick finds nothing non-conflicting because e1:v1 is still blocked by e1: analyze
    expect(await tick(2000)).toBe(false);
    expect(started).not.toContain(`broll:${e1.id}:v1`);

    // 4) Release e1 analyze and e2 broll; now e1:v1 can run
    analyzeGate.resolve();
    brollGate.resolve();
    expect(await p1).toBe(true);
    expect(await p2).toBe(true);

    // Clear auto-queued script step from analyze so we check e1:v1 directly
    db.prepare("DELETE FROM edit_jobs WHERE edit_id = ? AND kind = 'script'").run(e1.id);
    const p3 = tick(2000);
    await waitUntil(() => started.includes(`broll:${e1.id}:v1`));
    expect(await p3).toBe(true);
  });

  it("serializes two steps for the same (edit, variant) and blocks whole-edit steps while a variant runs", async () => {
    const e = await makeEdit("alice", "Same Variant Lock");
    const db = libraryDb();
    enqueueJob(db, e.workspaceId, `${e.id}:v1`, "broll", "alice", false, "edit_jobs");
    enqueueJob(db, e.workspaceId, `${e.id}:v1`, "post", "alice", false, "edit_jobs");
    enqueueJob(db, e.workspaceId, `${e.id}:`, "analyze", "alice", false, "edit_jobs");

    const gate = deferred();
    const started: string[] = [];
    STEPS.broll = async () => {
      started.push("broll:v1");
      await gate.promise;
    };
    STEPS.post = async () => {
      started.push("post:v1");
    };
    STEPS.analyze = async () => {
      started.push("analyze:");
    };

    const p1 = tick(3000);
    await waitUntil(() => started.includes("broll:v1"));

    // Neither post on v1 nor whole-edit analyze can run while broll:v1 is active
    expect(await tick(3000)).toBe(false);
    expect(started).toEqual(["broll:v1"]);

    gate.resolve();
    expect(await p1).toBe(true);
  });

  it("waitsForDevice paginates past 200 unreachable jobs without starving an eligible device job", () => {
    const db = libraryDb();
    for (let i = 0; i < 250; i++) {
      enqueueJob(db, "lib_1", `ed_dev_skip_${i}:v1`, "fake-worker-device-kind", "alice", false, "edit_jobs");
    }
    enqueueJob(db, "lib_1", "ed_dev_ready:v1", "fake-worker-device-kind", "alice", false, "edit_jobs");

    expect(
      waitsForDevice("alice", ["fake-worker-device-kind"], 5000, (j) => j.version_id === "ed_dev_ready:v1"),
    ).toBe(true);
    expect(
      waitsForDevice("alice", ["fake-worker-device-kind"], 5000, () => false),
    ).toBe(false);
  });

  it("claimForDevice skips queued jobs conflicting with a running core step on the same (edit, variant)", async () => {
    const { claimForDevice } = await import("./worker");
    const e = await makeEdit("alice", "Device Conflict Lock");
    const db = libraryDb();
    enqueueJob(db, e.workspaceId, `${e.id}:v1`, "broll", "alice", false, "edit_jobs");
    enqueueJob(db, e.workspaceId, `${e.id}:v1`, "fake-worker-device-kind", "alice", false, "edit_jobs");
    // Simulate a running core step on e:v1
    db.prepare("UPDATE edit_jobs SET state = 'running', lease_until = ? WHERE version_id = ? AND kind = 'broll'").run(Date.now() + 60_000, `${e.id}:v1`);

    const blocked = await claimForDevice({ id: "dev_1", owner: "alice" }, ["fake-worker-device-kind"], Date.now());
    expect(blocked).toBeNull();

    // Once the core step finishes, the device can claim it
    db.prepare("UPDATE edit_jobs SET state = 'done', lease_until = NULL WHERE version_id = ? AND kind = 'broll'").run(`${e.id}:v1`);
    const claimed = await claimForDevice({ id: "dev_1", owner: "alice" }, ["fake-worker-device-kind"], Date.now());
    expect(claimed).toMatchObject({ kind: "fake-worker-device-kind", editId: e.id, variant: "v1" });
  });

  it("rebuildEditsIndexIfEmpty still scans disk once after a single upsert before bootstrap, then skips re-scans", async () => {
    const { openEditsIndexDb, upsertEditIndex, rebuildEditsIndexIfEmpty, listEditsFromIndex } = await import("./store-index");
    const db = openEditsIndexDb(":memory:");
    try {
      upsertEditIndex({ id: "ed-new", name: "New", createdBy: "alice", updatedAt: 20, createdAt: 20 }, db);
      let scans = 0;
      const inserted = rebuildEditsIndexIfEmpty(() => {
        scans++;
        return [
          { id: "ed-old", name: "Old", createdBy: "alice", updatedAt: 10, createdAt: 10 },
          { id: "ed-new", name: "New", createdBy: "alice", updatedAt: 20, createdAt: 20 },
        ];
      }, db);
      expect(scans).toBe(1);
      expect(inserted).toBe(2);
      expect(listEditsFromIndex({}, db).map((e) => e.id)).toEqual(["ed-new", "ed-old"]);

      // Subsequent calls are no-ops because edits_index_meta['bootstrapped'] === '1'
      expect(rebuildEditsIndexIfEmpty(() => { scans++; return []; }, db)).toBe(0);
      expect(scans).toBe(1);
    } finally {
      db.close();
    }
  });
});
