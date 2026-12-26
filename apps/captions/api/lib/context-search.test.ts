import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { searchContext } from "./context-search";

it("reuses only identical authorized search snapshots, including text, row order and account", () => {
  const exec = vi.spyOn(DatabaseSync.prototype, "exec");
  const builds = () => exec.mock.calls.filter(([sql]) => sql.includes("CREATE VIRTUAL TABLE material")).length;
  try {
    const a = { id: "first", title: "Landing", kind: "reference" as const, revision: 1, origin: "saved", updated: 1, text: "horses" };
    const b = { ...a, id: "second", text: "dogs" };
    const find = (rows: typeof a[], q: string, username = "one", workspace = "home") =>
      searchContext(rows, q, 0, 10, workspace, "ranked", "relevance", username).hits.map(r => r.id);
    expect(find([a,b], "horses")).toEqual(["first"]);
    expect(find([{ ...a },b], "dogs")).toEqual(["second"]);
    expect(builds()).toBe(1);
    expect(find([b,a], "dogs")).toEqual(["second"]);
    expect(find([b,a], "dogs", "two")).toEqual(["second"]);
    expect(find([b,a], "dogs", "two", "elsewhere")).toEqual(["second"]);
    expect(builds()).toBe(4);
    b.text = "cats";
    expect(find([b,a], "dogs", "two", "elsewhere")).toEqual([]);
    expect(find([a], "cats", "two", "elsewhere")).toEqual([]);
    expect(builds()).toBe(6);
  } finally { exec.mockRestore(); }
});
