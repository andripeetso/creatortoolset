import { describe, expect, it } from "vitest";
import type { Collection } from "@contracts/library";
import { browsableFolders, clipHref, folderMoveOptions, foldersAt, moveOptions, moveSteps, trailOf } from "./folders";

const f = (id: string, name: string, parentId: string | null = null, kind: Collection["kind"] = "manual"): Collection => ({ id, name, parentId, kind, createdBy: "admin" });
const all = [
  f("trip", "Trip"),
  f("beach", "Beach", "trip"),
  f("rain", "Rain", "beach"),
  f("sky", "B-roll sky"),
  f("smart", "Apples", null, "smart"),
  f("lost", "Lost parent", "gone"),
];
const names = (cs: { name: string }[]) => cs.map((c) => c.name);

describe("Media Library folders", () => {
  it("hides empty automatic shoots but keeps date-like names, pinned shoots, and parents", () => {
    const empty = { ...f("empty", "9 Dec"), count: 0, shoot: true as const };
    const list = [empty, f("manual", "9 Dec 2"), { ...empty, id: "tab", tab: true as const },
      { ...empty, id: "parent" }, f("child", "Keep", "parent"), { ...empty, id: "used", count: 1 }];
    expect(browsableFolders(list).map((c) => c.id)).toEqual(["manual", "tab", "parent", "child", "used"]);
  });

  it("shows a level's own folders, folders before saved searches, A to Z; a folder whose parent is gone is at the top", () => {
    expect(names(foldersAt(all, null, ""))).toEqual(["B-roll sky", "Lost parent", "Trip", "Apples"]);
    expect(names(foldersAt(all, "trip", ""))).toEqual(["Beach"]);
    expect(names(foldersAt(all, "beach", ""))).toEqual(["Rain"]);
  });

  it("a search finds folders by name below the open one, at any depth", () => {
    expect(names(foldersAt(all, null, "ra"))).toEqual(["Rain"]);
    expect(names(foldersAt(all, "trip", "a"))).toEqual(["Beach", "Rain"]);
    expect(names(foldersAt(all, "beach", "beach"))).toEqual([]); // not the open one itself
  });

  it("searches through nonmatching parents and keeps ties in input order, with saved searches last", () => {
    const list = [
      f("saved", "Take 1", "trip", "smart"),
      f("ten", "Take 10", "trip"),
      f("first", "Take 2", "beach"),
      f("second", "Take 2", "trip"),
      f("outside", "Take 3", "lost"),
      ...all,
    ];
    expect(foldersAt(list, "trip", "  TAKE ").map((c) => c.id)).toEqual(["first", "second", "ten", "saved"]);
  });

  it("only searches below an existing folder, even when its own parent is gone", () => {
    const list = [...all, f("child", "Lost clip", "lost")];
    expect(foldersAt(list, "gone", "lost")).toEqual([]);
    expect(names(foldersAt(list, "lost", "lost"))).toEqual(["Lost clip"]);
    expect(names(foldersAt(list, null, "lost"))).toEqual(["Lost clip", "Lost parent"]);
  });

  it("stops at cycles and still finds descendants when the open folder is in the cycle", () => {
    const list = [f("a", "Shot A", "b"), f("b", "Shot B", "a"), f("c", "Shot C", "b"), f("d", "Shot D", "d")];
    expect(names(foldersAt(list, "a", "shot"))).toEqual(["Shot B", "Shot C"]);
    expect(foldersAt(list, "d", "shot")).toEqual([]);
  });

  it("a drop puts the clips in the folder and takes them out of the one open; the top level takes them out only", () => {
    expect(moveSteps(null, "trip")).toEqual({ add: "trip" });
    expect(moveSteps("trip", "beach")).toEqual({ add: "beach", remove: "trip" });
    expect(moveSteps("beach", null)).toEqual({ remove: "beach" });
    expect(moveSteps("trip", "trip")).toEqual({});
  });

  it("Move to lists the top from inside a folder and every plain folder under its parent, never a saved search or the one open", () => {
    expect(moveOptions(all, "beach")).toEqual([
      { id: null, name: "Top level", depth: 0 },
      { id: "trip", name: "Trip", depth: 0 },
      { id: "rain", name: "Rain", depth: 2 },
      { id: "sky", name: "B-roll sky", depth: 0 },
      { id: "lost", name: "Lost parent", depth: 0 },
    ]);
    expect(moveOptions(all, null).map((o) => o.id)).toEqual(["trip", "beach", "rain", "sky", "lost"]);
  });

  it("the trail runs from the top down to the open folder; the Trash is its own", () => {
    expect(names(trailOf(all, "rain", false))).toEqual(["Trip", "Beach", "Rain"]);
    expect(trailOf(all, null, false)).toEqual([]);
    expect(trailOf(all, null, true)).toEqual([{ id: "trash", name: "Trash" }]);
  });

  it("a clip's link names its library only when it is not the first", () => {
    expect(clipHref(null, "a 1")).toBe("/library?clip=a%201");
    expect(clipHref("lib_2", "a1")).toBe("/library?clip=a1&library=lib_2");
  });

  it("a folder moves into a plain folder or the A-roll folder; never itself, one inside it, where it is or a saved search", () => {
    const aroll: Collection = { ...f("ar", "A-roll", null, "smart"), query: { roll: "a" } };
    const list = [...all, aroll];
    expect(names(folderMoveOptions(list, list[1]))).toEqual(["Top level", "B-roll sky", "Lost parent", "A-roll"]); // Beach, in Trip
    expect(names(folderMoveOptions(list, list[0]))).toEqual(["B-roll sky", "Lost parent", "A-roll"]); // Trip, at the top
    expect(names(moveOptions([...list, f("talk", "Talk", "ar")], null))).toContain("A-roll / Talk"); // clips' Move to
  });
});
