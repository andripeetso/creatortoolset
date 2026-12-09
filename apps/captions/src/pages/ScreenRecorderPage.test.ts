// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
const told = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/mac-record", async (real) => ({ ...(await real<typeof import("@/lib/mac-record")>()), tellRecorder: (m: string) => void told.push(m) }));
import { undoLatest } from "@/lib/undo";
import { moveRecordings, workspaceOf } from "./ScreenRecorderPage";

describe("workspaceOf", () => {
  const known = new Set(["ba", "game"]);

  it("is the recording's own workspace", () => {
    expect(workspaceOf({ id: "r1", workspace: "game" }, {}, known, "ba")).toBe("game");
  });

  it("is the first workspace for one with none, or with a deleted one", () => {
    expect(workspaceOf({ id: "r1", workspace: null }, {}, known, "ba")).toBe("ba");
    expect(workspaceOf({ id: "r1", workspace: "deleted" }, {}, known, "ba")).toBe("ba");
  });

  it("is where the page moved it, for an app that keeps no workspace", () => {
    expect(workspaceOf({ id: "r1" }, { r1: "game" }, known, "ba")).toBe("game");
    expect(workspaceOf({ id: "r1" }, {}, known, "ba")).toBe("ba");
    // an app that keeps one wins over the page's older note
    expect(workspaceOf({ id: "r1", workspace: "ba" }, { r1: "game" }, known, "ba")).toBe("ba");
  });
});

describe("moveRecordings", () => {
  it("moves several at once, and one Undo puts each back where it was", async () => {
    const rs = [{ id: "r1", workspace: "ba" }, { id: "r2", workspace: null }] as Parameters<typeof moveRecordings>[0];
    moveRecordings(rs, { id: "game", name: "Tiny Homes" });
    expect(told).toEqual(["workspace:r1:game", "workspace:r2:game"]);
    told.length = 0;
    expect(undoLatest()).toBe(true);
    await Promise.resolve();
    expect(told).toEqual(["workspace:r1:ba", "workspace:r2:"]);
  });
});
