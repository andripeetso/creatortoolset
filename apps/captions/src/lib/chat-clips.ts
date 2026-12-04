import { ASSISTANT_REF_KINDS, MAX_REFS, type AssistantRef, type AssistantRefInput, type AssistantRefKind } from "@contracts/assistant";

/**
 * Library clips carried by a drag, as the chat shows them: the Media Library's cards (LibraryPage) set this beside their
 * move type (pages/library/moves.ts DRAG), so a drop on the chat makes a chip each without asking the server. Only the
 * type list is readable while dragging; the cards themselves on the drop.
 */
export const CLIP_CARDS = "application/x-ct-clip-cards";

/** Workspace items (e.g. Media Library folders or tabs) carried by a drag into the chat. */
export const LIBRARY_REFS = "application/x-ct-library-refs";

/** A library clip in a chat's box: the asset, the version the tools take (editor_create sources), its title and picture. */
export type DraggedClip = { id: string; versionId: string; title: string; thumbUrl?: string };

/** How many clips one message carries (editor_create takes up to 50 sources). */
export const MAX_CLIPS = 50;

const REF_KINDS = new Set<string>(ASSISTANT_REF_KINDS);

/** Stable key for deduplicating tagged workspace references. */
export const refKey = (r: Pick<AssistantRefInput, "kind" | "id" | "subId">): string =>
  `${r.kind}:${r.id}:${r.subId ?? ""}`;

/** The clips a drop carries, or none when it isn't the library's (a broken or foreign payload is none too). */
export function readClips(dt: Pick<DataTransfer, "getData">): DraggedClip[] {
  try {
    const all = JSON.parse(dt.getData(CLIP_CARDS) || "[]") as unknown;
    if (!Array.isArray(all)) return [];
    return all.flatMap((c) => {
      const x = (c ?? {}) as Record<string, unknown>;
      if (typeof x.id !== "string" || typeof x.versionId !== "string" || !x.versionId) return [];
      return [{ id: x.id, versionId: x.versionId, title: typeof x.title === "string" && x.title ? x.title : "Clip", ...(typeof x.thumbUrl === "string" ? { thumbUrl: x.thumbUrl } : {}) }];
    });
  } catch {
    return [];
  }
}

/** The workspace references a drop carries (e.g. a Media Library folder or tab), or none. */
export function readRefs(dt: Pick<DataTransfer, "getData">): AssistantRef[] {
  try {
    const all = JSON.parse(dt.getData(LIBRARY_REFS) || "[]") as unknown;
    if (!Array.isArray(all)) return [];
    return all.flatMap((r) => {
      const x = (r ?? {}) as Record<string, unknown>;
      if (typeof x.kind !== "string" || !REF_KINDS.has(x.kind) || typeof x.id !== "string" || !x.id) return [];
      return [
        {
          kind: x.kind as AssistantRefKind,
          id: x.id,
          ...(typeof x.subId === "string" && x.subId ? { subId: x.subId } : {}),
          title: typeof x.title === "string" && x.title ? x.title : "Item",
          ...(typeof x.detail === "string" && x.detail ? { detail: x.detail } : {}),
        },
      ];
    });
  } catch {
    return [];
  }
}

/** `more` added after `have`: one already there (same version) is left out, and no more than MAX_CLIPS in all. */
export const withClips = (have: DraggedClip[], more: DraggedClip[]): DraggedClip[] =>
  [...have, ...more.filter((c, i) => !have.some((h) => h.versionId === c.versionId) && more.findIndex((m) => m.versionId === c.versionId) === i)].slice(0, MAX_CLIPS);

/** `more` added after `have`: duplicates by kind+id+subId are skipped, capped at MAX_REFS. */
export const withRefs = (have: AssistantRef[], more: AssistantRef[]): AssistantRef[] => {
  const seen = new Set(have.map(refKey));
  const out = [...have];
  for (const r of more) {
    const k = refKey(r);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
    if (out.length >= MAX_REFS) break;
  }
  return out;
};
