import type { AssistantImage, AssistantPaste } from "@contracts/assistant";
import {
  MAX_FILES, MAX_FOLDERS, MAX_PASTED, MAX_PASTES, MAX_PICTURES, addVideo, isMediaFile, isPdf,
  isPicture, readContextFile, toPicture, type Draft, type DraftAttachment, type DraftFile,
} from "./draft";
import { attachmentKey, type AttachmentKind } from "./draft-inline";

type Incoming = { files: File[]; folder?: boolean; folders?: string[]; paths?: Map<File, string> };
type Item = { image: AssistantImage } | { paste: AssistantPaste } | { media: File; path?: string };

/** Retain the drop's order across file types, even when one document expands into several pictures. */
export async function readAttachments(input: Incoming, draft: Draft) {
  const { files, folder, folders = [], paths } = input;
  const problems = new Set<string>();
  const items: Item[] = [];
  let imageRoom = MAX_PICTURES - draft.images.length;
  let pasteRoom = MAX_PASTES - draft.pasted.length;
  let chars = draft.pasted.reduce((n, p) => n + p.text.length, 0);
  let mediaRoom = MAX_FILES - draft.files.length;
  for (const file of files) {
    try {
      if (isPicture(file)) {
        if (imageRoom <= 0) problems.add(`Send up to ${MAX_PICTURES} pictures at a time`);
        else {
          items.push({ image: await toPicture(file) });
          imageRoom--;
        }
      } else if (isMediaFile(file)) {
        if (mediaRoom-- > 0) items.push({ media: file, path: paths?.get(file) });
        else problems.add(`Send up to ${MAX_FILES} videos at a time`);
      } else if (pasteRoom <= 0 && (!isPdf(file) || imageRoom <= 0)) {
        if (!folder) problems.add(`Send up to ${MAX_PASTES} text files at a time`);
      } else {
        const got = await readContextFile(file, imageRoom);
        if (got.kind === "images") {
          items.push(...got.images.map((image) => ({ image })));
          imageRoom -= got.images.length;
        } else if (got.kind === "unsupported") {
          if (!folder) problems.add(`"${file.name}" was not added: attach pictures, videos, recordings, PDFs, documents or text files`);
        } else if (pasteRoom <= 0) {
          if (!folder) problems.add(`Send up to ${MAX_PASTES} text files at a time`);
        } else if (chars + got.text.length > MAX_PASTED) {
          if (!folder) problems.add(tooLong(got.name));
        } else {
          items.push({ paste: { name: got.name, text: got.text } });
          chars += got.text.length;
          pasteRoom--;
        }
      }
    } catch (e) {
      if (!folder) problems.add(e instanceof Error ? e.message : String(e));
    }
  }
  if (folder && !items.length) problems.add("That folder has no files the assistant can read");
  return { items, folders, problems, folder };
}

const tooLong = (name: string) => `"${name}" is too long: up to ${MAX_PASTED.toLocaleString("en-US")} characters in all`;

/** Replace just this drop's placeholder in its original draft. Recheck capacity
 * here because another drop or paste can finish while these files are being read. */
export function finishAttachments(d: Draft, key: string, batch: Awaited<ReturnType<typeof readAttachments>>): Draft {
  const { items, folders, problems, folder } = batch;
  const inline = [...(d.inline ?? [])];
  const pos = inline.findIndex((m) => m.key === key && m.kind === "pending");
  if (pos < 0) return d;
  const at = inline[pos]!.at;
  const added: DraftAttachment[] = [];
  const next = { ...d, inline, images: [...d.images], pasted: [...d.pasted], files: [...d.files], folders: [...d.folders] };
  const mark = (kind: AttachmentKind, length: number) =>
    added.push({ kind, at, key: attachmentKey(), index: length - 1 });
  for (const path of folders) {
    if (next.folders.includes(path)) continue;
    if (next.folders.length >= MAX_FOLDERS) problems.add(`Send up to ${MAX_FOLDERS} folders at a time`);
    else mark("folders", next.folders.push(path));
  }
  let chars = d.pasted.reduce((n, p) => n + p.text.length, 0);
  for (const item of items) {
    if ("image" in item) {
      if (next.images.length < MAX_PICTURES) mark("images", next.images.push(item.image));
      else problems.add(`Send up to ${MAX_PICTURES} pictures at a time`);
    } else if ("media" in item) {
      if (next.files.length >= MAX_FILES) {
        problems.add(`Send up to ${MAX_FILES} videos at a time`);
        continue;
      }
      const f = item.media;
      const video: DraftFile = { key: attachmentKey(), name: f.name || "Recording", size: f.size, pct: 0 };
      addVideo(f, item.path, (patch) => Object.assign(video, patch));
      mark("files", next.files.push(video));
    } else if (next.pasted.length >= MAX_PASTES) {
      if (!folder) problems.add(`Send up to ${MAX_PASTES} text files at a time`);
    } else if (chars + item.paste.text.length > MAX_PASTED) {
      if (!folder) problems.add(tooLong(item.paste.name));
    } else {
      chars += item.paste.text.length;
      mark("pasted", next.pasted.push(item.paste));
    }
  }
  // The caret just after the placeholder belongs after the whole batch.
  if (added.length) added[added.length - 1]!.key = key;
  inline.splice(pos, 1, ...added);
  return next;
}
