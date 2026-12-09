import { describe, expect, it } from "vitest";
import { everyWorkspace } from "./every-workspace";

type Row = { id: string };
const lists: Record<string, Row[]> = {
  ba: [{ id: "review:1" }, { id: "credit" }],
  game: [{ id: "edit:2" }, { id: "credit" }],
};
const read = async (ws: string | null) => lists[ws ?? "ba"];

describe("everyWorkspace", () => {
  it("names the workspace of a row found in one, and none for a row in several", async () => {
    expect(await everyWorkspace(["ba", "game"], read, (r) => r.id)).toEqual([
      { id: "review:1", workspace: "ba" },
      { id: "credit" },
      { id: "edit:2", workspace: "game" },
    ]);
  });

  it("reads the window's own list with one workspace", async () => {
    expect(await everyWorkspace(["ba"], read, (r) => r.id)).toEqual(lists.ba);
  });

  it("leaves out a workspace that fails, and rejects when all do", async () => {
    const flaky = async (ws: string | null) => (ws === "game" ? Promise.reject(new Error("down")) : lists.ba);
    expect(await everyWorkspace(["ba", "game"], flaky, (r) => r.id)).toEqual([{ id: "review:1", workspace: "ba" }, { id: "credit", workspace: "ba" }]);
    await expect(everyWorkspace(["ba", "game"], () => Promise.reject(new Error("down")), (r: Row) => r.id)).rejects.toThrow("down");
  });
});
