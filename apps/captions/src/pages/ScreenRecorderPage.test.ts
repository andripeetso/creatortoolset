import { describe, expect, it } from "vitest";
import { inWorkspace } from "./ScreenRecorderPage";

describe("inWorkspace", () => {
  const known = new Set(["ba", "game"]);

  it("lists a recording only in its own workspace", () => {
    expect(inWorkspace({ workspace: "game" }, "game", known)).toBe(true);
    expect(inWorkspace({ workspace: "game" }, "ba", known)).toBe(false);
  });

  it("lists one with no workspace, or a deleted one, everywhere", () => {
    expect(inWorkspace({ workspace: null }, "ba", known)).toBe(true);
    expect(inWorkspace({}, "ba", known)).toBe(true);
    expect(inWorkspace({ workspace: "deleted" }, "ba", known)).toBe(true);
  });

  it("lists them all with no workspace picked", () => {
    expect(inWorkspace({ workspace: "game" }, null, known)).toBe(true);
  });
});
