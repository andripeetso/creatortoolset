import { inlineParts } from "@contracts/assistant";
import { folderName, type Draft, type DraftAttachment } from "./draft";
import { attachmentKey, type AttachmentKind } from "./draft-inline";

/** Only an opaque token goes on the system clipboard. Uploads, paths and
 * picture bytes stay in the editor, out of clipboard history and other apps. */
export const FILE_CLIPBOARD = "application/x-ct-assistant-files";
export type EditorFile = { [K in AttachmentKind]: { kind: K; value: Draft[K][number] } }[AttachmentKind];
export type FileSelection = { token: string; text: string; files: { at: number; item: EditorFile }[] };

export function fileOf(d: Draft, m: DraftAttachment): EditorFile | undefined {
  if (m.kind !== "pending") return { kind: m.kind, value: d[m.kind][m.index] } as EditorFile;
}

/** Append to fresh arrays, even when the file moves to an earlier point in the sentence. */
export function appendFile(d: Draft, item: EditorFile, key: string, at: number): DraftAttachment {
  const kind = item.kind;
  const index = d[kind].length;
  switch (item.kind) {
    case "images": d.images = [...d.images, item.value]; break;
    case "pasted": d.pasted = [...d.pasted, item.value]; break;
    case "folders": d.folders = [...d.folders, item.value]; break;
    case "files": d.files = [...d.files, item.value]; break;
    case "clips": d.clips = [...d.clips, item.value]; break;
    case "refs": d.refs = [...d.refs, item.value]; break;
  }
  return { kind, index, key, at };
}

export function clipboardText(selection: FileSelection) {
  return inlineParts(selection.text, selection.files).map((part) => {
    if (typeof part === "string") return part;
    const { kind, value } = part.item;
    const label = kind === "folders" ? folderName(value)
      : kind === "refs" ? (value.kind === "skill" ? `/${value.title}` : `@${value.title}`)
      : kind === "clips" ? value.title
      : value.name;
    return `[${label}]`;
  }).join("");
}

/** Insert a single native undo step. Only text nodes and inert, generated
 * placeholders are serialized. WebKit strips non-editable children on insert,
 * so the input handler paints the atomic chips after insertion. */
export function pasteFiles(root: HTMLElement, selection: FileSelection, items: Map<string, EditorFile>) {
  const holder = document.createElement("div");
  for (const part of inlineParts(selection.text, selection.files)) {
    if (typeof part === "string") holder.append(part);
    else {
      const mark = document.createElement("span");
      const key = attachmentKey();
      mark.dataset.attachment = key;
      mark.textContent = "\uFFFC";
      const item = part.item;
      items.set(key, item.kind === "files" && !item.value.id ? { kind: "files", value: { ...item.value, key } } : item);
      holder.append(mark);
    }
  }
  try {
    root.contentEditable = "true";
    return document.execCommand("insertHTML", false, holder.innerHTML);
  } finally {
    root.contentEditable = "plaintext-only";
    items.clear();
  }
}
