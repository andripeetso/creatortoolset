import { describe, expect, it } from "vitest";
import { workspaceOf } from "./ScreenRecorderPage";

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
