import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

const dir = mkdtempSync(path.join(tmpdir(), "boot-crash-"));
process.env.DATA_DIR = dir;
vi.mock("./plugins.gen", () => ({ serverPlugins: [] }));
const folders = await import("./lib/folder-plugins");
const { keepFatal } = await import("./lib/telemetry");

it("can save a fatal startup error before plug-ins load, only with reporting enabled", async () => {
  const error = new Error("startup failed");
  vi.spyOn(folders, "loadFolderPlugins").mockRejectedValueOnce(error);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("CT_CHANNEL", "release");
  vi.stubEnv("CT_VERSION", "0.1.0");
  vi.stubEnv("CT_PING_URL", "https://ping.test/api/ping");
  try {
    await expect(import("./boot")).rejects.toBe(error);
    expect(process.listeners("uncaughtExceptionMonitor")).toContain(keepFatal);
    const file = path.join(dir, "crash-pending.json");
    keepFatal(error);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject([
      { message: "Error: startup failed", stack: expect.stringContaining("startup failed"), version: "0.1.0" },
    ]);
    writeFileSync(path.join(dir, "no-ping"), "");
    keepFatal(new Error("private"));
    expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(1);
  } finally {
    process.off("uncaughtExceptionMonitor", keepFatal);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}, 30_000); // the first boot import loads every route
