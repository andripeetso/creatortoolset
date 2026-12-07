import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { isSymbolicUnmaterialized, type SymbolicMeta } from "../contracts/closed-manifest";
import { isSymbolicUnmaterialized as reExportedIsSymbolicUnmaterialized } from "../contracts/edit-timeline";
import { DEFAULT_TIMELINE_MODE, TIMELINE_MODES } from "../contracts/work-prefs";
import type { AuthVars } from "./auth";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "work-prefs-"));
const { readWorkPrefs, writeWorkPrefs, workPrefsApp } = await import("./work-prefs");

describe("what she wants to do first (job)", () => {
  it("is saved when it is one of the jobs, and null clears it", () => {
    expect(writeWorkPrefs("tiny", { job: "edit" })).toMatchObject({ job: "edit" });
    expect(readWorkPrefs("tiny").job).toBe("edit");
    expect(writeWorkPrefs("tiny", { makes: ["reel"] })).toMatchObject({ job: "edit", makes: ["reel"] }); // kept when not given
    expect(writeWorkPrefs("tiny", { job: null })).toMatchObject({ job: null });
  });

  it("refuses anything else and keeps what was there", () => {
    writeWorkPrefs("tiny", { job: "write" });
    expect(writeWorkPrefs("tiny", { job: "clean" })).toMatch(/^job is one of/);
    expect(writeWorkPrefs("tiny", { job: 3 })).toMatch(/^job is one of/);
    expect(readWorkPrefs("tiny").job).toBe("write");
  });

  it("reads as null on a record saved before the field existed", () => {
    mkdirSync(path.join(process.env.DATA_DIR!, "work-prefs"), { recursive: true });
    writeFileSync(path.join(process.env.DATA_DIR!, "work-prefs", "older.json"), JSON.stringify({ talk: "both", check: "app", editor: null, makes: [] }));
    expect(readWorkPrefs("older")).toMatchObject({ talk: "both", job: null });
  });
});

describe("the editor's keys (keyPreset, keys)", () => {
  it("are kept per account and read back, the other fields left as they were", () => {
    writeWorkPrefs("tiny", { talk: "both" });
    expect(writeWorkPrefs("tiny", { keyPreset: "resolve", keys: { X: "cut", W: "" } })).toMatchObject({ talk: "both", keyPreset: "resolve" });
    expect(readWorkPrefs("tiny")).toMatchObject({ keyPreset: "resolve", keys: { X: "cut", W: "" } });
    expect(readWorkPrefs("someone-else").keys).toBeUndefined();
  });

  it("refuses an unknown preset and keys that are not chord → command id", () => {
    expect(writeWorkPrefs("tiny", { keyPreset: "premiere" })).toMatch(/^keyPreset is one of/);
    expect(writeWorkPrefs("tiny", { keys: ["X"] })).toBe("keys is chord → command id");
    expect(writeWorkPrefs("tiny", { keys: { X: 3 } })).toBe("keys is chord → command id");
    expect(writeWorkPrefs("tiny", { keys: { X: "<script>" } })).toBe("keys is chord → command id");
    expect(readWorkPrefs("tiny").keys).toEqual({ X: "cut", W: "" });
  });
});

describe("command approvals (macPermissions)", () => {
  it("saves ask, auto, and allow, and refuses unknown values", () => {
    expect(readWorkPrefs("perm-user").macPermissions).toBeUndefined();
    expect(writeWorkPrefs("perm-user", { macPermissions: "auto" })).toMatchObject({ macPermissions: "auto" });
    expect(readWorkPrefs("perm-user").macPermissions).toBe("auto");
    expect(writeWorkPrefs("perm-user", { macPermissions: "allow" })).toMatchObject({ macPermissions: "allow" });
    expect(writeWorkPrefs("perm-user", { macPermissions: "yolo" })).toMatch(/^macPermissions is one of/);
    expect(readWorkPrefs("perm-user").macPermissions).toBe("allow");
    expect(writeWorkPrefs("perm-user", { macPermissions: "ask" })).toMatchObject({ macPermissions: "ask" });
  });
});

describe("closed-first timeline mode (timelineMode)", () => {
  const authedApp = () => {
    const app = new Hono<{ Variables: AuthVars }>();
    app.use("*", async (c, next) => {
      c.set("user", { username: "tl-http-user", role: "user", cloud: false, off: [] });
      await next();
    });
    app.route("/", workPrefsApp);
    return app;
  };

  it("defaults cleanly when absent, saves valid modes, and rejects invalid values", () => {
    expect(DEFAULT_TIMELINE_MODE).toBe("symbolic_first");
    expect(TIMELINE_MODES).toEqual(["symbolic_first", "always_materialize"]);
    expect(readWorkPrefs("tl-user").timelineMode).toBeUndefined();

    expect(writeWorkPrefs("tl-user", { timelineMode: "always_materialize" })).toMatchObject({ timelineMode: "always_materialize" });
    expect(readWorkPrefs("tl-user").timelineMode).toBe("always_materialize");

    expect(writeWorkPrefs("tl-user", { timelineMode: "invalid_mode" })).toMatch(/^timelineMode is one of/);
    expect(writeWorkPrefs("tl-user", { timelineMode: 42 })).toMatch(/^timelineMode is one of/);
    expect(readWorkPrefs("tl-user").timelineMode).toBe("always_materialize");

    expect(writeWorkPrefs("tl-user", { timelineMode: "symbolic_first" })).toMatchObject({ timelineMode: "symbolic_first" });
    expect(readWorkPrefs("tl-user").timelineMode).toBe("symbolic_first");
  });

  it("returns 400 from PUT / when timelineMode is invalid and 200 when valid", async () => {
    const app = authedApp();
    const bad = await app.request("/", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timelineMode: "not_a_mode" }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: `timelineMode is one of ${TIMELINE_MODES.join(", ")}` });

    const ok = await app.request("/", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timelineMode: "always_materialize" }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ timelineMode: "always_materialize" });
  });
});

describe("isSymbolicUnmaterialized", () => {
  it("treats missing or null metadata as legacy materialized, and checks materialized flag when present", () => {
    const pending: SymbolicMeta = {
      generator: "closed_pipeline",
      materialized: false,
      manifestRef: "manifests/m1.json",
    };
    const done: SymbolicMeta = {
      generator: "closed_pipeline",
      materialized: true,
      manifestRef: "manifests/m1.json",
    };
    expect(reExportedIsSymbolicUnmaterialized).toBe(isSymbolicUnmaterialized);
    expect(isSymbolicUnmaterialized()).toBe(false);
    expect(isSymbolicUnmaterialized(undefined)).toBe(false);
    expect(isSymbolicUnmaterialized(null)).toBe(false);
    expect(isSymbolicUnmaterialized({ materialized: true })).toBe(false);
    expect(isSymbolicUnmaterialized({ materialized: false })).toBe(true);
    expect(isSymbolicUnmaterialized(pending)).toBe(true);
    expect(isSymbolicUnmaterialized(done)).toBe(false);
  });
});
