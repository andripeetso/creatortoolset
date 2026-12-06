import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLibraryDb } from "../library/db";
import { enqueueJob } from "../library/jobs";
import { STEPS, NEXT } from "./worker";
import { claimableBy, claimStep, nextFor, registerDeviceKinds } from "./engine";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-engine-"));
let db: DatabaseSync;

beforeAll(() => {
  db = openLibraryDb(path.join(dir, "library.db"));
  registerDeviceKinds(["fake-kind"]);
});
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("editor step registry", () => {
  it("the server's STEPS and NEXT come from the registry: core kinds have handlers, device kinds do not", () => {
    expect(Object.keys(STEPS).sort()).toEqual(["analyze", "broll", "cards", "critique", "draft", "file", "post", "preview", "revise", "script", "sound"]);
    expect(NEXT.analyze).toEqual(["script"]);
    expect(NEXT.draft).toEqual(["broll"]);
    expect(NEXT.broll).toEqual(["post"]);
    expect(NEXT.cards).toEqual(["post"]);
    // the cards come after the B-roll only for an edit whose style names an animation style: every other edit's chain is the table's
    for (const kind of Object.keys(NEXT)) expect(nextFor(kind, {}, NEXT)).toEqual(NEXT[kind]);
    for (const kind of Object.keys(NEXT)) expect(nextFor(kind, { style: { id: "s", name: "Plain", notes: "", pace: "tight" } }, NEXT)).toEqual(NEXT[kind]);
    expect(nextFor("broll", { style: { id: "s", name: "With cards", notes: "", pace: "tight", animation: "a" } }, NEXT)).toEqual(["cards"]);
    expect(nextFor("draft", { style: { id: "s", name: "With cards", notes: "", pace: "tight", animation: "a" } }, NEXT)).toEqual(["broll"]);
    // edit in passes: a draft and a B-roll go straight to post, so each pass ends in a preview and waits; cards go on to post as always
    const passes = { style: { id: "s", name: "Passes", notes: "", pace: "tight" as const, passes: true as const, animation: "a" } };
    expect(nextFor("draft", passes, NEXT)).toEqual(["post"]);
    expect(nextFor("broll", passes, NEXT)).toEqual(["post"]);
    expect(nextFor("broll", passes, NEXT, ["broll", "cards"])).toEqual(["cards"]); // Make cards again lays the B-roll first
    for (const kind of ["analyze", "script", "cards", "post", "preview", "file"]) expect(nextFor(kind, passes, NEXT)).toEqual(NEXT[kind]);
    expect(NEXT.post).toEqual(["preview"]);
    // post goes to the sound step only for an edit with something for it: a voice picked, a bed asked for, the library's sound effects
    expect(NEXT.sound).toEqual(["preview"]);
    expect(nextFor("post", { voice: { fx: "nvidia" } }, NEXT)).toEqual(["sound"]);
    expect(nextFor("post", { voice: { fx: "off" } }, NEXT)).toEqual(["preview"]);
    expect(nextFor("post", { brief: "a calm song under it" }, NEXT)).toEqual(["sound"]);
    expect(nextFor("post", { bundle: { designSystem: "plain", grade: "none", voiceMix: "level", sfxSet: "library" } }, NEXT)).toEqual(["sound"]);
    expect(nextFor("post", { plan: true, song: "s1" }, NEXT)).toEqual(["preview"]); // a planned edit lays its own song
    expect(NEXT.preview).toEqual(["file"]);
    expect(STEPS["fake-kind"]).toBeUndefined();
  });

  it("a device claims only the device kinds it declares; a core kind named by a device is ignored", () => {
    expect(claimableBy(["fake-kind", "analyze", "unregistered"])).toEqual(["fake-kind"]);
    expect(claimableBy(["analyze"])).toEqual([]);
  });

  it("the server never claims a device kind, but still claims unknown kinds so they fail visibly", () => {
    const vid = "ed_reg:v1";
    enqueueJob(db, "lib_1", vid, "fake-kind", "u1", false, "edit_jobs");
    enqueueJob(db, "lib_1", "ed_reg:v2", "broll", "u1", false, "edit_jobs");
    const server = claimStep(db, "server", 300, 1000, "edit_jobs");
    expect(server).toMatchObject({ kind: "broll" });
    expect(claimStep(db, "server", 300, 1000, "edit_jobs")).toBeNull();
    expect(db.prepare("SELECT state FROM edit_jobs WHERE kind = 'fake-kind'").get()).toEqual({ state: "queued" });
  });

  it("a device claims a queued kind only when it declares it, and a device that declares nothing claims nothing", () => {
    expect(claimStep(db, [], 300, 1000, "edit_jobs")).toBeNull();
    expect(claimStep(db, claimableBy(["analyze"]), 300, 1000, "edit_jobs")).toBeNull();
    const job = claimStep(db, claimableBy(["fake-kind"]), 300, 1000, "edit_jobs");
    expect(job).toMatchObject({ kind: "fake-kind", state: "running", attempts: 1 });
  });

  it("never starves eligible server jobs behind 200+ blocked device-bound jobs from an offline Mac or other tenants", () => {
    // 1) 250 blocked jobs from one offline user across multiple edits + 1 eligible job for another user behind them
    for (let i = 0; i < 250; i++) {
      enqueueJob(db, "lib_1", `ed_offline_${i}:v1`, "preview", "offline_user", false, "edit_jobs");
    }
    enqueueJob(db, "lib_1", "ed_ready_bob:v1", "broll", "bob", false, "edit_jobs");

    const claimedBob = claimStep(db, "server", 300, 2000, "edit_jobs", undefined, (j) => j.actor === "bob");
    expect(claimedBob).toMatchObject({ version_id: "ed_ready_bob:v1", kind: "broll", actor: "bob", state: "running" });

    // 2) Adversarial case: 250 distinct offline actors (1 job each) before actor #251's eligible job (forces pagination past 200)
    for (let i = 0; i < 250; i++) {
      enqueueJob(db, "lib_1", `ed_tenant_${i}:v1`, "preview", `tenant_${i}`, false, "edit_jobs");
    }
    enqueueJob(db, "lib_1", "ed_tenant_ready:v1", "broll", "tenant_ready", false, "edit_jobs");

    const claimedPaginated = claimStep(db, "server", 300, 2000, "edit_jobs", undefined, (j) => j.actor === "tenant_ready");
    expect(claimedPaginated).toMatchObject({ version_id: "ed_tenant_ready:v1", kind: "broll", actor: "tenant_ready", state: "running" });
  });
});
