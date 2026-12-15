import type { InlineAttachment } from "@contracts/assistant";
import { MAX_PICTURES, type Draft, type DraftAttachment, type DraftItem } from "./draft";

export const attachmentKey = () => crypto.randomUUID?.() ?? Math.random().toString(36).slice(2);
export type AttachmentKind = Exclude<DraftAttachment["kind"], "pending">;
export type InsertionPoint = { at: number; preceding: number };

/** The cursor has both a text offset and a position among adjacent files. */
export function insertAt(d: Draft, item: DraftItem, point?: InsertionPoint): Draft {
  const inline = [...(d.inline ?? [])];
  const { at, preceding } = point ?? { at: d.text.length, preceding: inline.length };
  inline.splice(preceding, 0, { ...item, at });
  return { ...d, inline };
}

/** Removing a thumbnail and deleting its inline chip are the same edit. */
export function removeAttachment(d: Draft, kind: AttachmentKind, index: number): Draft {
  return {
    ...d,
    [kind]: d[kind].filter((_, i) => i !== index),
    inline: d.inline?.flatMap((m) => {
      if (m.kind !== kind) return [m];
      if (m.index === index) return [];
      return [m.index > index ? { ...m, index: m.index - 1 } : m];
    }),
  };
}

/** Keep positions aligned when a local draft can't persist some of its files. */
export function storedInline(d: Draft, keepImages: boolean) {
  return d.inline?.flatMap((m): DraftAttachment[] => {
    if (m.kind === "pending" || (m.kind === "images" && !keepImages)) return [];
    if (m.kind !== "files") return [m];
    const f = d.files[m.index];
    if (!f?.path && !f?.id) return [];
    return [{ ...m, index: d.files.slice(0, m.index).filter((v) => v.path || v.id).length }];
  });
}

/** Split the editor's single list of videos into the two transport lists. */
export function sentInline(d: Pick<Draft, "inline" | "files">): InlineAttachment[] | undefined {
  return d.inline?.flatMap((m): InlineAttachment[] => {
    if (m.kind === "pending") return [];
    const { kind, at, index } = m;
    if (kind !== "files") return [{ kind, at, index }];
    const local = !!d.files[index]?.path;
    return [{ kind: local ? "localFiles" : "files", at, index: d.files.slice(0, index).filter((f) => !!f.path === local).length }];
  });
}

/** Edit or retry a queued message, possibly after more has been typed in this chat. */
export function restoredInline(d: Draft, it: { inline?: InlineAttachment[]; folders?: string[]; files?: unknown[] }, prefix: string) {
  const inline = [...(d.inline ?? [])];
  const folders = [...new Set([...d.folders, ...(it.folders ?? [])])];
  for (const mark of it.inline ?? []) {
    const kind = mark.kind === "localFiles" ? "files" : mark.kind;
    const index = kind === "folders" ? folders.indexOf(it.folders![mark.index]!)
      : d[kind].length + mark.index + (mark.kind === "localFiles" ? (it.files?.length ?? 0) : 0);
    if (kind === "images" && index >= MAX_PICTURES) continue;
    if (kind === "folders" && inline.some((m) => m.kind === kind && m.index === index)) continue;
    inline.push({ key: attachmentKey(), kind, index, at: prefix.length + mark.at });
  }
  return { inline, folders };
}
