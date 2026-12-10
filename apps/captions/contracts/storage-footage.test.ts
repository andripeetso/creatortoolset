import { describe, expect, it } from "vitest";
import { editorDirsOf, importTarget, IMPORTS_DIR, notFootage, PHONE_UPLOADS_DIR, underFolder } from "./storage";

describe("what a Media folder scan leaves out", () => {

  it("skips an AI Editor folder only when the same scan holds its drafts/ (a user's own _edit folder is footage)", () => {
    const rels = ["Hard Edit_edit/drafts/Hard Edit_V1A_D1.camera.mp4", "Hard Edit_edit/MG/flash.mov", "Summer_edit/clip.mp4", "raw/clip.mp4"];
    const dirs = editorDirsOf(rels);
    expect([...dirs]).toEqual(["Hard Edit_edit"]);
    expect(notFootage("Hard Edit_edit/MG/flash.mov", dirs)).toBe(true);
    expect(notFootage("Summer_edit/clip.mp4", dirs)).toBe(false);
    expect(notFootage("raw/clip.mp4", dirs)).toBe(false);
  });
});

describe("the one import rule (importTarget)", () => {
  it("copies into the first Media folder's Imports/<edit or chat name>, the name made safe; none: the day", () => {
    const media = ["/Volumes/Tiny Footage/", "/Users/tiny/More"];
    expect(importTarget(media, "Summer reel: part 1/2")).toBe("/Volumes/Tiny Footage/Imports/Summer reel part 1 2");
    expect(importTarget(media, "  ", new Date("2026-11-19T10:00:00Z"))).toBe("/Volumes/Tiny Footage/Imports/2026-11-19");
    expect(importTarget([], "Summer reel")).toBeNull();
  });

  it("reads Imports/ as footage and keeps skipping Phone uploads/ (the editor's re-downloads)", () => {
    expect(notFootage(`${IMPORTS_DIR}/Summer reel/clip.mov`)).toBe(false);
    expect(notFootage(`${PHONE_UPLOADS_DIR}/Summer reel 1a2b3c4d/01 clip.mov`)).toBe(true);
  });

  it("knows a file inside a Media folder on a / boundary", () => {
    expect(underFolder("/Volumes/TEAM/a/b.mov", "/Volumes/TEAM/")).toBe(true);
    expect(underFolder("/Volumes/TEAM2/b.mov", "/Volumes/TEAM")).toBe(false);
    expect(underFolder("/Users/tiny/Downloads/b.mov", "/Volumes/TEAM")).toBe(false);
  });
});
