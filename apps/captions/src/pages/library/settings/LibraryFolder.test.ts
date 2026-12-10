import { describe, expect, it } from "vitest";
import { layoutIn, libraryRootOf, missingIn } from "./LibraryFolder";

describe("layoutIn and missingIn", () => {
  it("uses found folders as they are and names the missing ones; nothing known means all three are made", () => {
    expect(layoutIn("/Volumes/Tiny/MOO CLASSIC/", ["FOOTAGE", "EXPORTS", "Notes"])).toEqual([
      { use: "footage", path: "/Volumes/Tiny/MOO CLASSIC/FOOTAGE", found: true },
      { use: "projects", path: "/Volumes/Tiny/MOO CLASSIC/Project files", found: false },
      { use: "library", path: "/Volumes/Tiny/MOO CLASSIC/EXPORTS", found: true },
    ]);
    expect(missingIn(["FOOTAGE", "EXPORTS"])).toEqual(["Project files"]);
    expect(missingIn(undefined)).toEqual(["Source media", "Project files", "Final exports"]);
    expect(missingIn(["media", "projects", "finals"])).toEqual([]);
  });
});

describe("libraryRootOf", () => {
  it("snaps up to the parent when a subfolder like Source media is picked beside sibling library folders", () => {
    expect(
      libraryRootOf({
        path: "/Volumes/NAS/MOO/CREATOR TOOLSET/Source media",
        children: ["Imports"],
        siblings: ["Source media", "Project files", "Final exports"],
      }),
    ).toEqual({
      path: "/Volumes/NAS/MOO/CREATOR TOOLSET",
      children: ["Source media", "Project files", "Final exports"],
    });
  });

  it("leaves a folder alone when its siblings are not library folders", () => {
    const picked = { path: "/Volumes/NAS/Media", children: [], siblings: ["Photos", "Docs"] };
    expect(libraryRootOf(picked)).toEqual(picked);
  });
});
