import { expect, it } from "vitest";
import { inlineParts, trimMessage } from "@contracts/assistant";
import { EMPTY_DRAFT, type Draft } from "./draft";
import { removeAttachment, restoredInline, sentInline, storedInline } from "./draft-inline";

it("keeps whitespace inside the message and adjacent files in sentence order", () => {
  const { text, inline } = trimMessage("  🏔 here  ", [
    { at: 1, name: "A" }, { at: 4, name: "B" }, { at: 4, name: "C" }, { at: 10, name: "D" },
  ]);
  expect(inlineParts(text, inline).map((part) => typeof part === "string" ? part : part.name).join("")).toBe("A 🏔BC here D");
});

it("maps local and uploaded video indices through queue, edit, and storage", () => {
  const common = { name: "take.mp4", size: 12, pct: 100 };
  const draft: Draft = {
    ...EMPTY_DRAFT, text: "Use  here",
    files: [{ ...common, key: "a", path: "/shoot/take.mp4" }, { ...common, key: "b", id: "uploaded" }],
    inline: [{ key: "b", at: 4, kind: "files", index: 1 }, { key: "a", at: 4, kind: "files", index: 0 }],
  };
  const inline = sentInline(draft);
  expect(inline).toEqual([{ at: 4, kind: "files", index: 0 }, { at: 4, kind: "localFiles", index: 0 }]);
  const cur = { ...EMPTY_DRAFT, files: [{ ...common, key: "c" }] };
  const restored = restoredInline(cur, { inline, files: [{}] }, "Hi\n\n");
  expect(restored.inline).toMatchObject([{ at: 8, index: 1 }, { at: 8, index: 2 }]);
  expect(storedInline({ ...cur, ...restored, files: [...cur.files, ...draft.files.slice().reverse()] }, true))
    .toMatchObject([{ at: 8, index: 0 }, { at: 8, index: 1 }]);
});

it("doesn't redirect an inline reference after a preview is removed or a picture can't be stored", () => {
  const image = { type: "image/png" as const, name: "shot.png", data: "" };
  const draft: Draft = {
    ...EMPTY_DRAFT, text: "Test", images: [image, image],
    inline: [
      { key: "b", kind: "images", at: 0, index: 1 },
      { key: "a", kind: "images", at: 2, index: 0 },
      { key: "c", kind: "pending", at: 4, name: "loading" },
    ],
  };
  const next = removeAttachment(draft, "images", 0);
  expect(sentInline(next)).toEqual([{ at: 0, kind: "images", index: 0 }]);
  expect(storedInline(next, false)).toEqual([]);
});

it("keeps inline refs and clips aligned through send, storage, removal, and deduplicated restore", () => {
  const folder = { kind: "libraryFolder" as const, id: "col_1", subId: "lib_1", title: "TeethAndSugar", detail: "Media Library" };
  const skill = { kind: "skill" as const, id: "sk_1", title: "hook-doctor", detail: "Skill" };
  const clip = { id: "ast_1", versionId: "v_1", title: "Intro Take" };
  const draft: Draft = {
    ...EMPTY_DRAFT,
    text: "Edit  with  and ",
    refs: [folder, skill],
    clips: [clip],
    inline: [
      { key: "r0", kind: "refs", index: 0, at: 5 },
      { key: "r1", kind: "refs", index: 1, at: 11 },
      { key: "c0", kind: "clips", index: 0, at: 16 },
    ],
  };
  const inline = sentInline(draft);
  expect(inline).toEqual([
    { at: 5, kind: "refs", index: 0 },
    { at: 11, kind: "refs", index: 1 },
    { at: 16, kind: "clips", index: 0 },
  ]);
  expect(storedInline(draft, false)).toEqual(draft.inline);

  // Restoring onto a draft that already has `folder` deduplicates refs and reindexes `skill`
  const cur: Draft = {
    ...EMPTY_DRAFT,
    text: "First ",
    refs: [folder],
    inline: [{ key: "cur0", kind: "refs", index: 0, at: 6 }],
  };
  const restored = restoredInline(cur, { inline, refs: [folder, skill], clips: [clip] }, "First \n\n");
  expect(restored.refs).toEqual([folder, skill]);
  expect(restored.clips).toEqual([clip]);
  expect(restored.inline).toMatchObject([
    { kind: "refs", index: 0, at: 6 },
    { kind: "refs", index: 1, at: 19 },
    { kind: "clips", index: 0, at: 24 },
  ]);

  const trimmed = removeAttachment(draft, "refs", 0);
  expect(trimmed.refs).toEqual([skill]);
  expect(sentInline(trimmed)).toEqual([
    { at: 11, kind: "refs", index: 0 },
    { at: 16, kind: "clips", index: 0 },
  ]);
});
