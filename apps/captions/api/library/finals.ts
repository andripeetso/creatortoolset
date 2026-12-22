import { randomUUID } from "node:crypto";
import { parseProbeMeta } from "./query";
import type { PieceKind } from "../../contracts/library";
import { addRole, homeOf, libraryChanged, libraryRole, mayWrite, READ_ONLY } from "./access";
import { assetRef, canSee } from "./sources";
import { libraryDb, newLibrarySettings } from "./db";
import { addExternalItem, externalCanSee, externalRefFor } from "./refs";
import { pushFinalCopy, saveToLibrary } from "./routes";
import { pluginFinalsAdded, pluginFinalsRefusal } from "../lib/plugin";
import { emitEvent } from "../lib/events";
import { announce } from "../lib/sync";
import { wantCopies } from "../lib/play-copies";

/**
 * Finals is a view over the Media Library, not a store of its own: a Finals piece is a `pieces` row in the library's
 * manual collection named Finals, and each finished version is a piece item of an existing library version. Sending
 * marks or links what the library already holds (a Review version, an export it has, a source's own item); bytes are
 * stored once, and only for a file the library does not hold yet. The plug-in's guard (ServerPlugin.finals) can refuse
 * a piece with a reason; a guard that throws refuses too.
 */

/** Whether a library version is a Final now: an item of a piece in the trash-free Finals collection, its asset not trashed. */
export function isFinal(versionId: string): boolean {
  return !!libraryDb()
    .prepare(
      `SELECT 1 FROM piece_items i JOIN pieces p ON p.id = i.piece_id JOIN collections c ON c.id = p.collection_id
       JOIN delivery_versions v ON v.id = i.version_id JOIN delivery_items a ON a.id = v.asset_id
       WHERE i.version_id = ? AND p.trashed_at IS NULL AND c.parent_id IS NULL AND c.kind = 'manual' AND c.name = 'Finals'
         AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL LIMIT 1`,
    )
    .get(versionId);
}
// A Final's playback copy (library/<version>) stays while it is a Final, past COPY_DAYS too: out of Finals, trashed or
// deleted, it goes.
wantCopies("library", ([versionId]) => !!versionId && isFinal(versionId));

/** Finals and Content are what gets posted: never below 1080p (2026-10-02: an AI Editor 540×960 preview got captioned and sent). The refusal, or null. */
export const belowHd = (w?: number, h?: number) =>
  Math.min(w ?? 0, h ?? 0) < 1080
    ? `This video is ${w}×${h}, below 1080p: not sent. Caption a full-size file.`
    : null;

/** A finished cut's name in Finals: the draft mark goes, the version letter stays ("Talk_B_D2.mp4" → "Talk_B.mp4",
 *  "Talk_D3" → "Talk"). Names from before that rule ("Talk_V2A_D1") are kept as they are. */
export const finalsItemName = (name: string) =>
  /_V\d+[A-Z]_D\d+(\.\w+)?$/.test(name) ? name : name.replace(/_D\d+(\.\w+)?$/, "$1");

/** What a plug-in's guard is asked: the account, the library, the piece, the version and its size. */
export interface FinalsAdd {
  owner: string;
  libraryId: string;
  /** The piece's name in Finals (a Review project, an export's clip). */
  label: string;
  /** An existing Finals piece to add into (avoids label collision when a Workshop project has multiple piece types). */
  pieceId?: string;
  /** The version's name inside the piece (e.g. "V1A"). */
  item: string | null;
  kind: "export" | "review";
  /** Images (carousel slides, static ads) skip the 1080p video guard. */
  isImage?: boolean;
  /** Explicit Finals piece type (e.g. "carousel" for mixed still/video slides). */
  pieceKind?: PieceKind | null;
  /** Skip per-item live refresh broadcasts when a batch caller notifies once at the end. */
  quiet?: boolean;
  width: number;
  height: number;
}

/** Where the version comes from: a library version already (linked), a file to store once, or a source's own item (a ref). */
export type FinalsSource =
  | { versionId: string }
  /** once a save that waited lands: `session`, the Workshop project it was sent from, is linked to its piece; `export`,
   *  the export whose Finals state then says it is sent */
  | { file: string; filename: string; session?: string; doc?: string; export?: string }
  | { external: { source: string; kind: string; externalId: string; title: string } };

export type FinalsOutcome =
  | { ok: true; pieceId: string; itemId: string | null; assetId: string | null; versionId: string | null }
  | { ok: false; code: "below_hd" | "refused" | "no_access" | "not_found" | "read_only" | "failed"; error: string }
  /** Finals upload none and the computer offline: the file goes to Final exports and into its piece when it is back */
  | { ok: false; code: "waiting"; error: string };

const PIECE_READ_ONLY = "This piece holds a version this account may not change, so the piece is read only here.";

async function isFinalsPieceWritable(owner: string, as: "owner" | "member", libraryId: string, pieceId: string): Promise<boolean> {
  const items = libraryDb()
    .prepare(
      `SELECT i.version_id AS version_id, v.asset_id AS asset_id FROM piece_items i
       LEFT JOIN delivery_versions v ON v.id = i.version_id WHERE i.piece_id = ?`,
    )
    .all(pieceId) as { version_id: string | null; asset_id: string | null }[];
  for (const i of items) {
    if (!i.version_id || !i.asset_id) return false;
    if (as === "owner" && !(await mayWrite(owner, libraryId, i.asset_id, i.version_id))) return false;
  }
  return true;
}

/** Checks that an explicit Finals piece exists in this library, belongs to Finals, is accessible, and is writable. */
export async function checkFinalsPiece(
  owner: string,
  libraryId: string,
  pieceId: string,
): Promise<{ ok: true } | { ok: false; code: "no_access" | "not_found" | "read_only"; error: string }> {
  const as = await addRole(owner, libraryId);
  if (as === "read") return { ok: false, code: "no_access", error: READ_ONLY };
  if (!as) return { ok: false, code: "not_found", error: "The Media Library isn't on for this account" };
  const collectionId = finalsCollectionId(libraryId);
  const piece = libraryDb()
    .prepare("SELECT id FROM pieces WHERE id = ? AND library_id = ? AND collection_id = ? AND trashed_at IS NULL AND (? OR created_by = ?)")
    .get(pieceId, libraryId, collectionId, Number(as === "owner"), owner) as { id: string } | undefined;
  if (!piece) return { ok: false, code: "not_found", error: "Finals piece not found." };
  if (!(await isFinalsPieceWritable(owner, as, libraryId, piece.id))) return { ok: false, code: "read_only", error: PIECE_READ_ONLY };
  return { ok: true };
}

/** Creates a fresh Finals piece without merging into any existing piece that happens to share the same label. */
export async function createFinalsPiece(
  owner: string,
  libraryId: string,
  label: string,
  pieceKind: PieceKind | null = null,
): Promise<{ ok: true; pieceId: string } | { ok: false; code: "no_access" | "not_found"; error: string }> {
  const as = await addRole(owner, libraryId);
  if (as === "read") return { ok: false, code: "no_access", error: READ_ONLY };
  if (!as) return { ok: false, code: "not_found", error: "The Media Library isn't on for this account" };
  const collectionId = finalsCollectionId(libraryId);
  const id = `pce_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  libraryDb()
    .prepare("INSERT INTO pieces (id, library_id, collection_id, label, kind, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, libraryId, collectionId, label, pieceKind, owner, Date.now());
  return { ok: true, pieceId: id };
}

/** Broadcasts one live refresh after a batch of quiet addToFinals calls. */
export async function notifyFinalsChanged(owner: string, libraryId: string): Promise<void> {
  emitEvent("library.changed", {});
  announce(owner, "library");
  if ((await addRole(owner, libraryId)) === "member") libraryChanged(libraryId);
}

/**
 * The account's first library, made when there is none: for a check by id (a plug-in's clip), where any of the account's
 * libraries answers alike. A new Finals piece goes to its workspace's library instead (ensureLibrary, access.ts).
 */
export function libraryOf(owner: string): string {
  const home = homeOf(owner);
  const d = libraryDb();
  const found = d.prepare("SELECT id FROM libraries WHERE workspace_id = ? ORDER BY created_at, id LIMIT 1").get(home) as { id: string } | undefined;
  if (found) return found.id;
  const id = `lib_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, 'Library', 'local', ?, ?)").run(id, home, newLibrarySettings(), Date.now());
  return id;
}

/** The library's Finals collection (a plain manual top-level one named Finals), made on first use. Oldest wins if two were made. */
export function finalsCollectionId(libraryId: string): string {
  const d = libraryDb();
  const found = d
    .prepare("SELECT id FROM collections WHERE library_id = ? AND parent_id IS NULL AND kind = 'manual' AND name = 'Finals' ORDER BY created_at, id LIMIT 1")
    .get(libraryId) as { id: string } | undefined;
  if (found) return found.id;
  const id = `col_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  d.prepare("INSERT INTO collections (id, library_id, parent_id, name, kind, created_at) VALUES (?, ?, NULL, 'Finals', 'manual', ?)").run(id, libraryId, Date.now());
  return id;
}

/** Adds one finished file (or a version the library holds, or a source's item) to Finals: into the piece with this name, made when none is there. */
export async function addToFinals(input: FinalsAdd, source: FinalsSource): Promise<FinalsOutcome> {
  if (!input.isImage) {
    const small = belowHd(input.width, input.height);
    if (small) return { ok: false, code: "below_hd", error: small };
  }
  // the account's own library, or its team owner's in a workspace given it on Read & write (addRole)
  const as = await addRole(input.owner, input.libraryId);
  if (as === "read") return { ok: false, code: "no_access", error: READ_ONLY };
  if (!as) return { ok: false, code: "not_found", error: "The Media Library isn't on for this account" };
  const viewer = as === "owner" ? { username: input.owner, role: as } : { username: input.owner, role: as, given: true as const };
  try {
    const d = libraryDb();
    const collectionId = finalsCollectionId(input.libraryId);
    // Validate an explicit pieceId up front so invalid/trashed/read-only targets fail cleanly instead of creating a new card.
    let explicitPiece: { id: string } | undefined;
    if (input.pieceId) {
      explicitPiece = d
        .prepare("SELECT id FROM pieces WHERE id = ? AND library_id = ? AND collection_id = ? AND trashed_at IS NULL AND (? OR created_by = ?)")
        .get(input.pieceId, input.libraryId, collectionId, Number(as === "owner"), input.owner) as { id: string } | undefined;
      if (!explicitPiece) return { ok: false, code: "not_found", error: "Finals piece not found." };
      if (!("external" in source) && !(await isFinalsPieceWritable(input.owner, as, input.libraryId, explicitPiece.id))) {
        return { ok: false, code: "read_only", error: PIECE_READ_ONLY };
      }
    }

    const refusal = await pluginFinalsRefusal(input, source);
    if (refusal) return { ok: false, code: "refused", error: refusal };

    let assetId: string | null = null;
    let versionId: string | null = null;
    let ref: ReturnType<typeof externalRefFor> = null;
    if ("external" in source) {
      ref = externalRefFor(source.external.source, source.external.kind, source.external.externalId, source.external.title);
      if (!ref) return { ok: false, code: "failed", error: "That source isn't connected" };
      if (!(await externalCanSee(viewer, ref, input.libraryId))) return { ok: false, code: "no_access", error: "Not allowed" };
    } else if ("versionId" in source) {
      const row = d
        .prepare(
          "SELECT a.id AS asset_id FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id WHERE v.id = ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL",
        )
        .get(source.versionId, input.libraryId) as { asset_id: string } | undefined;
      if (!row) return { ok: false, code: "not_found", error: "That video is not in the Media Library" };
      // a member links what they may see; the owner what their policies let them change
      const may =
        as === "owner"
          ? await mayWrite(input.owner, input.libraryId, row.asset_id, source.versionId)
          : await canSee(viewer, assetRef(input.libraryId, row.asset_id, source.versionId));
      if (!may) return { ok: false, code: "no_access", error: "Not allowed" };
      assetId = row.asset_id;
      versionId = source.versionId;
    } else {
      const saved = await saveToLibrary(input.owner, source.file, source.filename, [], input.libraryId, false, undefined, {
        finals: true,
        after: {
          finals: input.quiet ? { ...input, quiet: false } : input,
          ...(source.session ? { session: source.session } : {}),
          ...(source.doc ? { doc: source.doc } : {}),
          ...(source.export ? { export: source.export } : {}),
        },
      });
      if (!saved) return { ok: false, code: "no_access", error: "Not allowed" };
      if ("error" in saved) return { ok: false, code: "failed", error: saved.error };
      // Finals upload none, their computer offline: the file lands in Final exports once it is back, and in its piece then
      if ("waiting" in saved) return { ok: false, code: "waiting", error: saved.waiting };
      if ("duplicateOf" in saved) {
        // the library already holds these bytes: link its current version, never a second copy
        const cur = d.prepare("SELECT current_version_id AS v FROM delivery_items WHERE id = ?").get(saved.duplicateOf) as { v: string | null } | undefined;
        assetId = saved.duplicateOf;
        versionId = cur?.v ?? null;
      } else {
        assetId = saved.assetId;
        versionId = saved.versionId;
      }
    }

    // a member adds to a piece of their own only: one of the owner's with the same name is never theirs to fill or link
    let piece =
      explicitPiece ??
      (d
        .prepare(
          "SELECT id FROM pieces WHERE library_id = ? AND collection_id = ? AND label = ? AND merged IS NULL AND trashed_at IS NULL AND (? OR created_by = ?) ORDER BY created_at, id LIMIT 1",
        )
        .get(input.libraryId, collectionId, input.label, Number(as === "owner"), input.owner) as { id: string } | undefined);
    if (!piece) {
      const id = `pce_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      d.prepare("INSERT INTO pieces (id, library_id, collection_id, label, kind, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        id,
        input.libraryId,
        collectionId,
        input.label,
        input.pieceKind ?? null,
        input.owner,
        Date.now(),
      );
      piece = { id };
    } else if (input.pieceKind) {
      d.prepare("UPDATE pieces SET kind = COALESCE(kind, ?) WHERE id = ?").run(input.pieceKind, piece.id);
    }
    let itemId: string | null = null;
    if (ref) {
      addExternalItem(piece.id, ref, input.item);
    } else if (versionId) {
      const existingItem = d.prepare("SELECT id FROM piece_items WHERE piece_id = ? AND version_id = ?").get(piece.id, versionId) as { id: string } | undefined;
      if (existingItem) {
        itemId = existingItem.id;
      } else {
        const last = (d.prepare("SELECT COALESCE(MAX(position), 0) AS p FROM piece_items WHERE piece_id = ?").get(piece.id) as { p: number }).p;
        itemId = `pci_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        d.prepare("INSERT INTO piece_items (id, piece_id, version_id, label, position) VALUES (?, ?, ?, ?, ?)").run(
          itemId,
          piece.id,
          versionId,
          input.item,
          last + 1,
        );
        void pushFinalCopy(versionId).catch(() => {}); // its playback copy (lib/play-copies.ts), once this has landed
      }
    }
    // A deliberate handoff of an original retains both roles. Legacy Finals without this evidence stay out of search.
    if (versionId)
      d.prepare(
        `INSERT OR IGNORE INTO delivered_originals SELECT v.id FROM asset_versions v
      JOIN assets a ON a.id=v.asset_id WHERE v.id=? AND a.has_review IS NOT 1 AND a.filed_roll IS NOT 'none'
      AND NOT EXISTS (SELECT 1 FROM derived_from df WHERE df.version_id=v.id AND df.note='export')
      AND NOT EXISTS (SELECT 1 FROM uncertain_outputs u WHERE u.id=a.id)`,
      ).run(versionId);
    if (assetId && !d.prepare("SELECT 1 FROM outputs WHERE id=?").get(assetId)) {
      d.prepare(
        `INSERT OR IGNORE INTO collection_items (collection_id, asset_id, position, added_by)
         SELECT ?, ?, COALESCE(MAX(position), 0) + 1, ? FROM collection_items WHERE collection_id = ?`,
      ).run(collectionId, assetId, input.owner, collectionId);
    }
    if (!input.quiet) {
      emitEvent("library.changed", {});
      announce(input.owner, "library"); // sent from the Workshop or the AI Editor: the open Finals pages refetch
      if (as === "member") libraryChanged(input.libraryId); // and the library's owner's
    }
    const outcome: FinalsOutcome = { ok: true, pieceId: piece.id, itemId, assetId, versionId };
    await pluginFinalsAdded(input, source, outcome); // a plug-in's own reaction (a change note, say); its failure does not undo this
    return outcome;
  } catch (e) {
    return { ok: false, code: "failed", error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * The piece `fromId` joins `intoId`: its items move over, last (the target keeps its label, winner and cover), and it waits
 * in the trash, out of its list, with where each item was, so unmerge can take it back. Nothing changes when either is in
 * the trash or merged already ("state"), or a version is in both ("both": no posting is lost in the move). No await: the
 * checks and the write are one step. The caller has checked that the account may write both.
 */
export function joinPieces(fromId: string, intoId: string): "ok" | "state" | "both" {
  const d = libraryDb();
  const state = d.prepare("SELECT trashed_at, merged FROM pieces WHERE id IN (?, ?)").all(fromId, intoId) as { trashed_at: number | null; merged: string | null }[];
  if (state.length < 2 || state.some((s) => s.trashed_at !== null || s.merged !== null)) return "state";
  if (d.prepare("SELECT 1 FROM piece_items a JOIN piece_items b ON b.version_id = a.version_id WHERE a.piece_id = ? AND b.piece_id = ? AND a.version_id IS NOT NULL").get(fromId, intoId)) return "both";
  d.exec("BEGIN");
  try {
    const items = d.prepare("SELECT id, position, winner FROM piece_items WHERE piece_id = ?").all(fromId);
    const top = (d.prepare("SELECT COALESCE(MAX(position), 0) AS p FROM piece_items WHERE piece_id = ?").get(intoId) as { p: number }).p;
    d.prepare("UPDATE piece_items SET piece_id = ?, position = position + ?, winner = 0 WHERE piece_id = ?").run(intoId, top, fromId);
    d.prepare("UPDATE pieces SET trashed_at = ?, merged = ? WHERE id = ?").run(Date.now(), JSON.stringify({ into: intoId, items }), fromId);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  return "ok";
}

/** Links a Finals piece to a session of the same account: its versions get post descriptions there (the piece `docId`,
 *  else the session's main one). False unless the piece is in the account's own library, or is one it made in its team
 *  owner's library while it may add there (addRole). */
export async function linkFinalsPiece(pieceId: string, sessionId: string, docId: string | undefined, owner: string, kind: PieceKind | null = null): Promise<boolean> {
  const d = libraryDb();
  const row = d.prepare("SELECT library_id, created_by FROM pieces WHERE id = ?").get(pieceId) as { library_id: string; created_by: string | null } | undefined;
  const as = row ? await addRole(owner, row.library_id) : null;
  // a member links only a piece they made: the owner's pieces stay linked where the owner put them
  if (as !== "owner" && !(as === "member" && row?.created_by === owner)) return false;
  d.prepare("UPDATE pieces SET workshop_session = ?, workshop_doc = ?, kind = COALESCE(?, kind) WHERE id = ?").run(sessionId, docId ?? null, kind, pieceId);
  emitEvent("library.changed", {});
  announce(owner, "library");
  return true;
}

/** A carousel piece is one post: its items are slides under one post description (Finals' own rule when no kind is set). */
export const isCarousel = (kind: string | null, items: Array<{ kind: string | null }>) =>
  kind ? kind === "carousel" : items.length > 1 && items.every((it) => it.kind === "image");

/** Read the winner only after removing items the viewer cannot see. A filter never changes the winner. */
export function pieceFormat(items: Array<{ winner: number; kind: string | null; probe: string | null }>): {
  automaticKind: PieceKind;
  landscape?: boolean;
} {
  const winner = items.find((i) => i.winner) ?? items[0];
  if (winner?.kind !== "video") return { automaticKind: isCarousel(null, items) ? "carousel" : "other" };
  const orientation = parseProbeMeta(winner.probe)?.orientation;
  if (!orientation) return { automaticKind: "reel" };
  const landscape = orientation === "landscape";
  return { automaticKind: landscape ? "youtube" : "reel", landscape };
}

/** Whether this Finals item is a slide of a carousel piece. */
export function inCarousel(itemId: string): boolean {
  const rows = libraryDb()
    .prepare(
      `SELECT p.kind, a.kind AS item FROM piece_items i0 JOIN pieces p ON p.id = i0.piece_id
         JOIN piece_items i ON i.piece_id = p.id
         LEFT JOIN delivery_versions v ON v.id = i.version_id
         LEFT JOIN delivery_items a ON a.id = v.asset_id
       WHERE i0.id = ? AND (a.trashed_at IS NULL AND a.left_hidden_at IS NULL OR a.id IS NULL)`,
    )
    .all(itemId) as { kind: string | null; item: string | null }[];
  return rows.length > 0 && isCarousel(rows[0]!.kind, rows.map((r) => ({ kind: r.item })));
}

/** The versions of the live Finals pieces linked to a session, for one of its pieces (docId, or the main one when a piece
 *  has none). The key is the piece item's id; the label names the piece and the version. */
export function finalsLinkedTo(sessionId: string, docId: string, mainDocId: string | undefined): Array<{ key: string; label: string; facts: string }> {
  const d = libraryDb();
  const pieces = d
    .prepare("SELECT id, label, kind, workshop_doc FROM pieces WHERE workshop_session = ? AND trashed_at IS NULL ORDER BY created_at, id")
    .all(sessionId) as { id: string; label: string; kind: string | null; workshop_doc: string | null }[];
  const out: Array<{ key: string; label: string; facts: string }> = [];
  for (const p of pieces) {
    if ((p.workshop_doc ?? mainDocId) !== docId) continue;
    const items = d
      .prepare(
        `SELECT i.id, i.label, a.title, a.kind, v.n FROM piece_items i
           LEFT JOIN delivery_versions v ON v.id = i.version_id
           LEFT JOIN delivery_items a ON a.id = v.asset_id
         WHERE i.piece_id = ? AND (a.trashed_at IS NULL AND a.left_hidden_at IS NULL OR a.id IS NULL) ORDER BY i.position, i.id`,
      )
      .all(p.id) as { id: string; label: string | null; title: string | null; kind: string | null; n: number | null }[];
    if (isCarousel(p.kind, items)) continue; // slides of one post, under the piece's main description
    // the mechanical facts the writer is given: file name, kind, which version (no content of the file)
    for (const it of items)
      out.push({
        key: it.id,
        label: [p.label, it.label].filter(Boolean).join(" · "),
        facts: [it.title ? `file ${it.title}` : "", it.kind ?? "", it.n ? `version ${it.n}` : ""].filter(Boolean).join(", "),
      });
  }
  return out;
}

const POST_LIMIT = 2200;

/** Mirror a Workshop version post description into the matching Finals piece_item (if the caller owns the library or created the piece). */
export async function syncFinalsItemDescription(itemId: string, owner: string, text: string | null): Promise<boolean> {
  const d = libraryDb();
  const row = d
    .prepare(
      `SELECT i.id, p.library_id, p.created_by, i.post_description FROM piece_items i JOIN pieces p ON p.id = i.piece_id
       WHERE i.id = ? AND p.trashed_at IS NULL`,
    )
    .get(itemId) as { id: string; library_id: string; created_by: string | null; post_description: string | null } | undefined;
  if (!row) return false;
  const as = await addRole(owner, row.library_id);
  if (as !== "owner" && !(as === "member" && row.created_by === owner)) return false;
  const next = text && text.trim() ? text.trim().slice(0, POST_LIMIT) : null;
  if (next === (row.post_description ?? null)) return true;
  d.prepare("UPDATE piece_items SET post_description = ? WHERE id = ?").run(next, itemId);
  emitEvent("library.changed", {});
  announce(owner, "library");
  return true;
}

export interface FinalsPieceDescribeTarget {
  id: string;
  libraryId: string;
  label: string;
  kind: PieceKind;
  workshopSession: string | null;
  workshopDoc: string | null;
  items: Array<{
    id: string;
    label: string | null;
    versionId: string | null;
    assetId: string | null;
    title: string | null;
    kind: string | null;
    n: number | null;
    postDescription: string | null;
  }>;
}

/** A core Finals piece the caller can write, with its live items and any linked Workshop session. */
export async function finalsPieceForDescribe(pieceId: string, owner: string): Promise<FinalsPieceDescribeTarget | null> {
  const d = libraryDb();
  const row = d
    .prepare("SELECT id, library_id, label, kind, created_by, workshop_session, workshop_doc FROM pieces WHERE id = ? AND trashed_at IS NULL")
    .get(pieceId) as
    | { id: string; library_id: string; label: string; kind: PieceKind | null; created_by: string | null; workshop_session: string | null; workshop_doc: string | null }
    | undefined;
  if (!row) return null;
  const as = await addRole(owner, row.library_id);
  if (as !== "owner" && !(as === "member" && row.created_by === owner)) return null;
  const items = d
    .prepare(
      `SELECT i.id, i.label, i.version_id, a.id AS asset_id, a.title, a.kind, v.n, i.post_description, i.winner, v.probe
         FROM piece_items i
         LEFT JOIN delivery_versions v ON v.id = i.version_id
         LEFT JOIN delivery_items a ON a.id = v.asset_id
       WHERE i.piece_id = ? AND (a.trashed_at IS NULL AND a.left_hidden_at IS NULL OR a.id IS NULL)
       ORDER BY i.position, i.id`,
    )
    .all(row.id) as Array<{
    id: string;
    label: string | null;
    version_id: string | null;
    asset_id: string | null;
    title: string | null;
    kind: string | null;
    n: number | null;
    winner: number;
    probe: string | null;
    post_description: string | null;
  }>;
  return {
    id: row.id,
    libraryId: row.library_id,
    label: row.label,
    kind: row.kind ?? pieceFormat(items).automaticKind,
    workshopSession: row.workshop_session,
    workshopDoc: row.workshop_doc,
    items: items.map((it) => ({
      id: it.id,
      label: it.label,
      versionId: it.version_id,
      assetId: it.asset_id,
      title: it.title,
      kind: it.kind,
      n: it.n,
      postDescription: it.post_description,
    })),
  };
}
