import { PIECE_KINDS, type Collection, type Piece, type PieceItem, type PieceKind } from "../../contracts/library";
import { TRIALS, type PublishView } from "../../contracts/publish";
import { ToolError, str, when, type Args, type ToolContext, type ToolModule } from "./types";

// Finals for the assistant: the finished pieces a person keeps (reels, carousels with image/video slides, ads, and
// other pieces; a piece holds versions or slides, and one can be the winner), read and changed through the routes the
// Finals pages use. Linking a piece to a Workshop session is api/mcp.ts's own tool (finals_link_session), and
// finals_add sends a Designer design/carousel (whole page, named section, or frame IDs) or Media Library versions into
// Finals directly.

const enc = encodeURIComponent;
/** Finals is the plain top-level folder named Finals in the account's Media Library (the Finals page finds it the same way). */
const isFinals = (c: Collection) => c.kind === "manual" && c.parentId === null && c.name === "Finals";
const READ_ONLY = "This piece holds a version this account may not change, so the piece is read only here.";
/** How long a piece stays in the Finals trash: the library's own number (PIECE_TRASH_DAYS in api/library/trash.ts), as the page's question says it. */
const TRASH_DAYS = 5;

/** What GET /api/library/workshop says of a piece linked to a Workshop session. */
type Linked = { sessionId: string; status?: string; description?: string; versions?: Record<string, { text: string }> };

/** All Media Libraries accessible to this account, as the start of their routes. */
const allLibraries = async (ctx: ToolContext): Promise<string[]> => {
  const libs = (await ctx.json<{ libraries: Array<{ id: string }> }>("/api/library")).libraries;
  if (!libs.length) throw new ToolError("This account has no Media Library yet.");
  return libs.map((lib) => `/api/library/${enc(lib.id)}`);
};

/** The pieces of the Finals folder in one library, oldest first as the route gives them; none while nothing was ever sent to Finals. */
const listed = async (ctx: ToolContext, lib: string, trash = false): Promise<Piece[]> => {
  const finals = (await ctx.json<{ collections: Collection[] }>(`${lib}/collections`)).collections.find(isFinals);
  return finals ? (await ctx.json<{ pieces: Piece[] }>(`${lib}/pieces?collectionId=${enc(finals.id)}${trash ? "&trash=1" : ""}`)).pieces : [];
};

/** Gather Finals pieces across all accessible libraries (deduplicated by piece id). */
const listedAll = async (ctx: ToolContext, libs: readonly string[], trash = false): Promise<Piece[]> => {
  const groups = await Promise.all(libs.map((lib) => listed(ctx, lib, trash)));
  const seen = new Set<string>();
  const out: Piece[] = [];
  for (const pieces of groups) {
    for (const p of pieces) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      out.push(p);
    }
  }
  return out;
};

/** One piece by its id, searched across all accessible libraries, with its own route and trash state. */
const one = async (ctx: ToolContext, libs: readonly string[], id: unknown) => {
  const pid = typeof id === "string" ? id.trim() : "";
  if (!pid) throw new ToolError("Give piece: the piece's id (finals_pieces lists them).");
  let firstError: unknown;
  for (const lib of libs) {
    const at = `${lib}/pieces/${enc(pid)}`;
    try {
      const [piece, trash] = await Promise.all([ctx.json<Piece>(at), ctx.json<{ pieces: Piece[] }>(`${lib}/pieces?trash=1`)]);
      return { lib, at, piece, trashed: trash.pieces.some((p) => p.id === pid) };
    } catch (e) {
      firstError ??= e;
    }
  }
  throw firstError ?? new ToolError("Piece not found.");
};

/**
 * A piece as the AI reads it: its versions/slides in the page's order. A version's id here is the one the piece's
 * routes and the Workshop take (the piece item's), never the Media Library's own id of the file.
 */
const row = (ctx: ToolContext, p: Piece, linked?: Linked, more?: (i: PieceItem) => Args) => ({
  id: p.id,
  name: p.label,
  ...(p.kind ? { kind: p.kind } : {}),
  versions: p.items.map((i) => ({ id: i.id, ...(i.label ? { name: i.label } : {}), ...(i.winner ? { winner: true } : {}), ...more?.(i) })),
  ...(linked ? { session: linked.sessionId, ...(linked.status ? { session_status: linked.status } : {}) } : {}),
  link: `${ctx.origin}/finals/${p.id}`,
});

const given = (a: Args, k: string) => a[k] !== undefined && a[k] !== null;

const parseKind = (raw: unknown): PieceKind | null => {
  const s = String(raw).trim().toLowerCase();
  if (!s || s === "auto") return null;
  if ((PIECE_KINDS as readonly string[]).includes(s)) return s as PieceKind;
  throw new ToolError(`kind must be one of ${PIECE_KINDS.join(", ")} (or "auto").`);
};

export const finalsTools: ToolModule = {
  defs: [
    {
      name: "finals_pieces",
      description:
        "The user's Finals pieces (finished reels, carousels with image/video slides, ads, and other work across all workspace libraries), newest first: id, name, kind (reel, youtube, carousel, ad, other), each version/slide's id and name, which is the winner, the Workshop project it is linked to, and its link in the app. limit defaults to 20; piece (an id) gives that one in full, with each version's post description and where it was posted.",
      inputSchema: { type: "object", properties: { limit: { type: "integer" }, piece: str } },
    },
    {
      name: "finals_add",
      description:
        "Send finished work into Finals as a card (supports reels, multi-slide carousels with mixed PNG still and MP4 video slides, ads, and other pieces). Pass design (a Designer design id from design_get) to send its slides directly — optionally narrowed to one named or numbered section (section) or specific frame IDs (frames); pass posters: true to send still PNGs instead of MP4s. If the design is linked to a Workshop project/piece, Finals links it automatically. Or pass versions (a list of Media Library version_ids, images or videos) with name (or existing piece id) to build or add to a Finals piece. Optional kind (reel, youtube, carousel, ad, other), session (Workshop project id), and workshop_piece (Workshop piece id).",
      inputSchema: {
        type: "object",
        properties: {
          design: str,
          section: str,
          frames: { type: "array", items: { type: "integer", minimum: 0 } },
          posters: { type: "boolean" },
          versions: { type: "array", items: str },
          version: str,
          name: str,
          piece: str,
          kind: { type: "string", enum: [...PIECE_KINDS, "auto"] },
          session: str,
          workshop_piece: str,
        },
      },
    },
    {
      name: "finals_piece_update",
      description:
        'Change one Finals piece (piece: its id): name renames it, kind sets its type (reel, youtube, carousel, ad, other, or "auto"), winner is a version\'s id ("none" clears it), order is version/slide ids first to last (ones left out follow as they are). With version (its id), version_name and post_description set that version\'s own ("" removes it).',
      inputSchema: {
        type: "object",
        properties: {
          piece: str,
          name: str,
          kind: { type: "string", enum: [...PIECE_KINDS, "auto"] },
          winner: str,
          order: { type: "array", items: str },
          version: str,
          version_name: str,
          post_description: str,
        },
        required: ["piece"],
      },
    },
    {
      name: "finals_publish",
      description:
        "Publish a Finals video as a Reel on the user's connected Instagram accounts or Facebook Pages (piece: its id). Call it with no accounts first: it lists the ones it can go to and what was published before. accounts takes their handles or keys. version is the version's id (default: the winner). caption is the post text (default: the version's post description). trial makes an Instagram trial reel, shown to non-followers first: \"manual\" (the user shares it with followers in the Instagram app) or \"auto\" (Instagram does if it performs well). It is public at once and can't be undone here, so publish only when the user asked for it. Call again with no accounts to check the result. An unconfirmed post may be live. Check the account before retrying.",
      inputSchema: { type: "object", properties: { piece: str, version: str, accounts: { type: "array", items: str }, trial: { type: "string", enum: [...TRIALS] }, caption: str }, required: ["piece"] },
    },
    {
      name: "finals_piece_trash",
      description: `Move a Finals piece (its id) to the trash, where it stays ${TRASH_DAYS} days, or bring it back with restore: true. Its versions stay in the Media Library. With no piece, lists what is in the trash.`,
      inputSchema: { type: "object", properties: { piece: str, restore: { type: "boolean" } } },
    },
  ],
  handlers: {
    finals_pieces: async (a, ctx) => {
      const libs = await allLibraries(ctx);
      const links = (await ctx.json<{ pieces: Record<string, Linked> }>("/api/library/workshop")).pieces;
      if (a.piece) {
        const { piece, trashed } = await one(ctx, libs, a.piece);
        const linked = links[piece.id];
        return {
          ...row(ctx, piece, linked, (i) => {
            // the version's own post description, else the one its Workshop session holds for it
            const text = i.postDescription ?? linked?.versions?.[i.id]?.text;
            return {
              ...(text ? { post_description: text } : {}),
              ...(i.postings.length ? { posted: i.postings.map((p) => ({ platform: p.platform, ...(p.url ? { url: p.url } : {}), at: when(p.postedAt) })) } : {}),
            };
          }),
          ...(linked?.description ? { session_post_description: linked.description } : {}),
          ...(trashed ? { trashed: true } : {}),
          ...(piece.writable === false ? { read_only: true } : {}),
        };
      }
      const limit = Math.min(100, Math.max(1, Math.floor(Number(a.limit)) || 20));
      const all = (await listedAll(ctx, libs)).reverse();
      return {
        pieces: all.slice(0, limit).map((p) => row(ctx, p, links[p.id])),
        ...(all.length > limit ? { note: `The newest ${limit} of ${all.length}: give limit for more.` } : {}),
      };
    },
    finals_add: async (a, ctx) => {
      const designId = typeof a.design === "string" ? a.design.trim() : "";
      const versions = [
        ...(Array.isArray(a.versions) ? a.versions.map((v) => String(v).trim()).filter(Boolean) : []),
        ...(typeof a.version === "string" && a.version.trim() ? [a.version.trim()] : []),
      ];
      if (designId && versions.length) throw new ToolError("Give either design or versions, not both.");
      if (!designId && !versions.length) {
        throw new ToolError("Give design (a Designer design id) or versions (Media Library version_ids) to send to Finals.");
      }

      if (designId) {
        const body: Args = {};
        if (given(a, "section")) body.section = a.section;
        if (given(a, "frames")) body.frames = a.frames;
        if (a.posters === true) body.posters = true;
        if (given(a, "name")) body.name = String(a.name).trim();
        if (given(a, "piece")) body.pieceId = String(a.piece).trim();
        if (given(a, "kind")) body.kind = parseKind(a.kind);
        if (given(a, "session")) body.session = String(a.session).trim();
        if (given(a, "workshop_piece")) body.doc = String(a.workshop_piece).trim();
        const r = await ctx.json<{
          ok: true;
          pieceId?: string;
          label: string;
          kind: PieceKind | null;
          slides: number;
          waiting: number;
          linked: boolean;
          href: string;
          message?: string;
          items: Array<{ id?: string; index: number; frameId?: number; name: string; kind: "image" | "video"; waiting?: true }>;
        }>(`/api/designs/${enc(designId)}/finals`, "POST", body);
        return {
          ...(r.pieceId ? { id: r.pieceId } : {}),
          name: r.label,
          ...(r.kind ? { kind: r.kind } : {}),
          slides: r.slides,
          ...(r.waiting ? { waiting: r.waiting } : {}),
          linked: r.linked,
          link: `${ctx.origin}${r.href}`,
          ...(r.message ? { note: r.message } : {}),
          items: r.items.map((i) => ({
            ...(i.id ? { id: i.id } : {}),
            index: i.index,
            ...(i.frameId !== undefined ? { frameId: i.frameId } : {}),
            name: i.name,
            kind: i.kind,
            ...(i.waiting ? { waiting: true } : {}),
          })),
        };
      }

      const libs = await allLibraries(ctx);
      const kind = given(a, "kind") ? parseKind(a.kind) : undefined;
      const checkVersionsIn = async (lib: string, want: readonly string[]): Promise<Set<string>> => {
        const found = new Set<string>();
        for (let i = 0; i < want.length; i += 200) {
          const batch = want.slice(i, i + 200);
          const page = await ctx
            .json<{ items: Array<{ versionId?: string }> }>(`${lib}/assets?limit=${batch.length}&versions=${enc(batch.join(","))}`)
            .catch(() => null);
          for (const item of page?.items ?? []) if (item.versionId) found.add(item.versionId);
        }
        return found;
      };
      let targetLib: string;
      let piece: Piece;
      if (given(a, "piece")) {
        const found = await one(ctx, libs, a.piece);
        if (found.piece.writable === false) throw new ToolError(READ_ONLY);
        targetLib = found.lib;
        const present = await checkVersionsIn(targetLib, versions);
        const missing = versions.filter((v) => !present.has(v));
        if (missing.length) throw new ToolError(`Version not found in this library: ${missing.join(", ")}.`);
        piece = found.piece;
        if (kind !== undefined && piece.kind !== kind) {
          piece = await ctx.json<Piece>(`${targetLib}/pieces/${enc(piece.id)}`, "PATCH", { kind });
        }
      } else {
        const name = given(a, "name") ? String(a.name).trim() : "";
        if (!name) throw new ToolError("Give name for the new Finals piece (or piece to add into an existing one).");
        // Find which library owns the first version using the supported `versions` filter, and verify all versions belong there before creating a piece.
        let ownedLib: string | undefined;
        for (const lib of libs) {
          const present = await checkVersionsIn(lib, [versions[0]!]);
          if (present.has(versions[0]!)) {
            ownedLib = lib;
            break;
          }
        }
        if (!ownedLib) throw new ToolError(`Version not found in any accessible library: ${versions[0]}.`);
        targetLib = ownedLib;
        const present = versions.length > 1 ? await checkVersionsIn(targetLib, versions) : new Set([versions[0]!]);
        const missing = versions.filter((v) => !present.has(v));
        if (missing.length) throw new ToolError(`All versions in one Finals piece must belong to the same library. Missing: ${missing.join(", ")}.`);
        piece = await ctx.json<Piece>(`${targetLib}/pieces`, "POST", {
          label: name,
          finals: true,
          ...(kind !== undefined ? { kind } : versions.length > 1 ? { kind: "carousel" } : {}),
        });
      }

      let added = 0;
      for (const versionId of versions) {
        if (piece.items.some((i) => i.versionId === versionId)) continue;
        piece = await ctx.json<Piece>(`${targetLib}/pieces/${enc(piece.id)}/items`, "POST", { versionId });
        added++;
      }

      let linked = false;
      if (given(a, "session")) {
        const sessionId = String(a.session).trim();
        await ctx.json(`/api/workshop/sessions/${enc(sessionId)}/finals`, "POST", {
          pieceId: piece.id,
          ...(given(a, "workshop_piece") ? { docId: String(a.workshop_piece).trim() } : {}),
        });
        linked = true;
      }

      return {
        ...row(ctx, piece),
        added,
        linked,
      };
    },
    finals_piece_update: async (a, ctx) => {
      if (!["name", "kind", "winner", "order", "version_name", "post_description"].some((k) => given(a, k)))
        throw new ToolError("Nothing to change: give a name, a kind, a winner, an order, or a version with its version_name or post_description.");
      const own = given(a, "version_name") || given(a, "post_description");
      if (own && !a.version) throw new ToolError("Give version: the id of the version whose name or post description this is.");
      const name = given(a, "name") ? String(a.name).trim() : undefined;
      if (name === "") throw new ToolError("A piece needs a name.");
      const kind = given(a, "kind") ? parseKind(a.kind) : undefined;
      if (given(a, "order") && !Array.isArray(a.order)) throw new ToolError("order is a list of version ids.");
      const { at, piece } = await one(ctx, await allLibraries(ctx), a.piece);
      if (piece.writable === false) throw new ToolError(READ_ONLY);

      // everything is checked against this one read before the first write, so a refusal changes nothing
      const versionOf = (id: unknown): PieceItem => {
        const found = piece.items.find((i) => i.id === String(id).trim());
        if (!found) throw new ToolError(`This piece has no version ${String(id)}: finals_pieces with piece lists its versions.`);
        return found;
      };
      // "none" clears the winner, and so does an empty answer
      const noWinner = given(a, "winner") && /^(none)?$/i.test(String(a.winner).trim());
      const winner = given(a, "winner") && !noWinner ? versionOf(a.winner) : undefined;
      const version = own ? versionOf(a.version) : undefined;
      const first = given(a, "order") ? (a.order as unknown[]).map(versionOf) : [];
      if (new Set(first).size !== first.length) throw new ToolError("order names a version twice.");

      const changed: string[] = [];
      let now = piece;
      const save = async (item: PieceItem, body: Args) => void (now = await ctx.json<Piece>(`${at}/items/${enc(item.id)}`, "PATCH", body));
      const patch: Args = {};
      if (name !== undefined && name !== piece.label) {
        patch.label = name;
        changed.push("renamed");
      }
      if (kind !== undefined && kind !== (piece.kind ?? null)) {
        patch.kind = kind;
        changed.push(kind ? `type set to ${kind}` : "type set to automatic");
      }
      if (Object.keys(patch).length) {
        now = await ctx.json<Piece>(at, "PATCH", patch);
      }
      if (first.length) {
        // positions 1..n in the new order; only a version whose place changed is written, as a drag on the page does
        const moved = [...first, ...piece.items.filter((i) => !first.includes(i))].flatMap((i, n) => (i.position === n + 1 ? [] : [{ i, position: n + 1 }]));
        for (const m of moved) await save(m.i, { position: m.position });
        if (moved.length) changed.push("order changed");
      }
      if (version) {
        // "" is an answer here: it removes the version's own name or post description
        await save(version, { ...(given(a, "version_name") ? { label: String(a.version_name) } : {}), ...(given(a, "post_description") ? { postDescription: String(a.post_description) } : {}) });
        // said from what the piece now holds, so "saved" and "removed" are what happened
        const saved = now.items.find((i) => i.id === version.id);
        if (saved && saved.label !== version.label) changed.push(saved.label ? "version named" : "version's name removed");
        if (saved && saved.postDescription !== version.postDescription) changed.push(saved.postDescription ? "post description saved" : "post description removed");
      }
      const had = piece.items.find((i) => i.winner);
      if (winner && !winner.winner) {
        await save(winner, { winner: true });
        changed.push("winner set");
      } else if (noWinner && had) {
        await save(had, { winner: false });
        changed.push("winner cleared");
      }
      // the route keeps a post description up to its own limit and cuts the rest without a word
      const kept = version && given(a, "post_description") ? (now.items.find((i) => i.id === version.id)?.postDescription ?? "") : "";
      const cut = kept && kept.length < String(a.post_description).length;
      return {
        ...row(ctx, now),
        changed,
        ...(cut ? { note: `The post description was cut to its first ${kept.length.toLocaleString("en-US")} characters: that is the longest one kept.` } : {}),
        ...(changed.length ? {} : { note: "Nothing changed: the piece was like this already." }),
      };
    },
    finals_publish: async (a, ctx) => {
      const { at, piece, trashed } = await one(ctx, await allLibraries(ctx), a.piece);
      if (trashed) throw new ToolError(`"${piece.label}" is in the trash.`);
      if (piece.writable === false) throw new ToolError(READ_ONLY);
      const said = (v: PublishView) => ({
        id: piece.id,
        name: piece.label,
        accounts: v.accounts.map((x) => ({ key: x.key, platform: x.platform, handle: x.handle, publishing_permission: x.publishingPermission ?? "unknown", ...(x.here ? {} : { other_workspace: true }) })),
        published: v.publications.map((p) => ({ version: p.itemId, platform: p.platform, handle: p.handle, state: p.state, ...(p.trial ? { trial: p.trial } : {}), ...(p.url ? { url: p.url } : {}), ...(p.warning ? { warning: p.warning } : {}), ...(p.error ? { error: p.error } : {}), at: when(p.at) })),
        link: `${ctx.origin}/finals/${piece.id}`,
      });
      const view = await ctx.json<PublishView>(`${at}/publish`);
      const asked = Array.isArray(a.accounts) ? a.accounts.map((x) => String(x).trim().replace(/^@/, "").toLowerCase()).filter(Boolean) : [];
      if (!asked.length) return { ...said(view), ...(view.accounts.length ? {} : { note: "No Instagram or Facebook account is connected: the user adds one in Settings → Social accounts." }) };
      if (a.trial !== undefined && !TRIALS.some((mode) => mode === a.trial)) throw new ToolError("Choose manual or auto for an Instagram trial reel.");
      const picked = asked.map((x) => {
        const hits = view.accounts.filter((y) => y.key.toLowerCase() === x || (y.handle.toLowerCase() === x && (!a.trial || y.platform === "instagram")));
        if (hits.length !== 1) throw new ToolError(hits.length ? `"${x}" is more than one account: give its key (${hits.map((h) => h.key).join(", ")}).` : `No connected account "${x}": call finals_publish with no accounts to list them.`);
        const hit = hits[0]!;
        if (a.trial && hit.platform !== "instagram") throw new ToolError("Trial reels are only for Instagram.");
        return hit;
      });
      const item = given(a, "version") ? piece.items.find((i) => i.id === String(a.version).trim()) : (piece.items.find((i) => i.winner) ?? piece.items[0]);
      if (!item) throw new ToolError("This piece has no such version: finals_pieces with piece lists its versions.");
      if (!item.versionId || (a.sourceVersion !== undefined && a.sourceVersion !== item.versionId))
        throw new ToolError("The video changed. Check the version before publishing again.");
      let caption = given(a, "caption") ? String(a.caption).trim() : (item.postDescription?.trim() ?? "");
      if (!caption && !given(a, "caption")) {
        const linked = (await ctx.json<{ pieces: Record<string, Linked> }>("/api/library/workshop")).pieces[piece.id];
        caption = (linked?.versions?.[item.id]?.text || linked?.description || "").trim();
      }
      const accounts = [...new Set(picked.map((p) => p.key))];
      // The confirmation card replays these arguments. Resolve defaults and handles once, before asking.
      Object.assign(a, { piece: piece.id, version: item.id, sourceVersion: item.versionId, caption, accounts });
      const audience = a.trial === "auto" ? " as a trial reel with automatic sharing to followers if it does well"
        : a.trial === "manual" ? " as a trial reel with manual sharing to followers" : "";
      await ctx.sure(
        `Publish "${piece.label}" (${item.label || `version ${item.position}`})${audience} on ${picked.map((p) => `@${p.handle} (${p.platform === "instagram" ? "Instagram" : "Facebook"})`).join(", ")}?\n\n${caption || "It has no post description."}`,
        { yes: "Publish", no: "Not now" },
      );
      const now = await ctx.json<PublishView>(`${at}/items/${enc(item.id)}/publish`, "POST", { accounts, versionId: item.versionId, caption, trial: a.trial });
      return { note: "Publishing requested. Check the status in Finals or call finals_publish with only piece. If unconfirmed, check the account before retrying.", ...said(now) };
    },
    finals_piece_trash: async (a, ctx) => {
      const libs = await allLibraries(ctx);
      if (!a.piece) return { trash: (await listedAll(ctx, libs, true)).map((p) => ({ id: p.id, name: p.label, versions: p.items.length })) };
      const { at, piece, trashed } = await one(ctx, libs, a.piece);
      const said = { id: piece.id, name: piece.label };
      if (a.restore === true) {
        if (!trashed) throw new ToolError(`"${piece.label}" isn't in the trash.`);
        await ctx.json(`${at}/restore`, "POST");
        return { ...said, restored: true, link: `${ctx.origin}/finals/${piece.id}` };
      }
      if (trashed) throw new ToolError(`"${piece.label}" is in the trash already: restore: true brings it back.`);
      if (piece.writable === false) throw new ToolError(READ_ONLY);
      await ctx.sure(`Move the piece "${piece.label}" to the trash? Its versions stay in the Media Library. The piece is gone for good after ${TRASH_DAYS} days.`);
      await ctx.json(`${at}/trash`, "POST");
      return { ...said, trashed: true, note: `Its versions stay in the Media Library. restore: true brings the piece back for ${TRASH_DAYS} days, then it is gone for good.` };
    },
  },
  // one line per tool, so each is true whatever the call does (finals_piece_trash also lists and restores)
  steps: {
    finals_pieces: "Looking through your Finals",
    finals_add: "Sending to Finals",
    finals_piece_update: "Updating a Finals piece",
    finals_publish: "Publishing from Finals",
    finals_piece_trash: "Working in the Finals trash",
  },
  // a change's or send's card opens the piece
  work: (name, _a, r) => {
    if (name === "finals_add" && r.id) {
      const count = typeof r.slides === "number" ? r.slides : typeof r.added === "number" ? r.added : 0;
      const unit = r.kind === "carousel" ? (count === 1 ? "slide" : "slides") : (count === 1 ? "item" : "items");
      return {
        card: {
          id: `finals:${String(r.id)}`,
          kind: "link",
          title: String(r.name),
          href: `/finals/${String(r.id)}`,
          status: "done",
          detail: count ? `Sent to Finals (${count} ${unit})` : "Sent to Finals",
        },
      };
    }
    const changed = name === "finals_piece_update" && Array.isArray(r.changed) ? r.changed.join(", ") : "";
    return changed
      ? { card: { id: `finals:${String(r.id)}`, kind: "link", title: String(r.name), href: `/finals/${String(r.id)}`, status: "done", detail: changed.replace(/^./, (c) => c.toUpperCase()) } }
      : null;
  },
};
