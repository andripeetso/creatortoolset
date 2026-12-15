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
