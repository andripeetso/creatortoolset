import { MAX_REFS, type AssistantRef, type InlineAttachment } from "@contracts/assistant";
import { MAX_CLIPS, refKey, withClips, withRefs, type DraggedClip } from "@/lib/chat-clips";
import { MAX_FILES, MAX_FOLDERS, MAX_PASTED, MAX_PASTES, MAX_PICTURES, type Draft, type DraftAttachment, type DraftItem } from "./draft";

export const attachmentKey = () => crypto.randomUUID?.() ?? Math.random().toString(36).slice(2);
export type AttachmentKind = Exclude<DraftAttachment["kind"], "pending">;
export type InsertionPoint = { at: number; preceding: number };

/** A clipboard paste and a queued message must both fit in full. */
export function attachmentLimit(d: { images: unknown[]; files: unknown[]; folders: string[]; pasted: Draft["pasted"]; clips?: unknown[]; refs?: unknown[] }): string | undefined {
  if (d.images.length > MAX_PICTURES) return `Send up to ${MAX_PICTURES} pictures at a time`;
  if (d.files.length > MAX_FILES) return `Send up to ${MAX_FILES} videos at a time`;
  if (d.folders.length > MAX_FOLDERS) return `Send up to ${MAX_FOLDERS} folders at a time`;
  if (d.pasted.length > MAX_PASTES) return `Send up to ${MAX_PASTES} text files at a time`;
  if (d.pasted.reduce((n, p) => n + p.text.length, 0) > MAX_PASTED) return "The pasted text is too long";
  if ((d.clips?.length ?? 0) > MAX_CLIPS) return `Add up to ${MAX_CLIPS} library clips at a time`;
  if ((d.refs?.length ?? 0) > MAX_REFS) return `Tag up to ${MAX_REFS} items at a time`;
}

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
export function restoredInline(
  d: Draft,
  it: { inline?: InlineAttachment[]; folders?: string[]; files?: unknown[]; images?: unknown[]; clips?: DraggedClip[]; refs?: AssistantRef[] },
  prefix: string,
) {
  const inline = [...(d.inline ?? [])];
  const folders = [...new Set([...d.folders, ...(it.folders ?? [])])];
  const clips = withClips(d.clips, it.clips ?? []);
  const refs = withRefs(d.refs, it.refs ?? []);
  for (const mark of it.inline ?? []) {
    const kind = mark.kind === "localFiles" ? "files" : mark.kind;
    const index = kind === "folders" ? folders.indexOf(it.folders![mark.index]!)
      : kind === "clips" ? clips.findIndex((c) => c.versionId === it.clips?.[mark.index]?.versionId)
      : kind === "refs" ? refs.findIndex((r) => !!it.refs?.[mark.index] && refKey(r) === refKey(it.refs[mark.index]!))
      : d[kind].length + mark.index + (mark.kind === "localFiles" ? (it.files?.length ?? 0) : 0);
    if (index < 0) continue;
    if (kind === "images" && mark.index >= (it.images?.length ?? 0)) continue;
    if ((kind === "folders" || kind === "clips" || kind === "refs") && inline.some((m) => m.kind === kind && m.index === index)) continue;
    inline.push({ key: attachmentKey(), kind, index, at: prefix.length + mark.at });
  }
  return { inline, folders, clips, refs };
}
