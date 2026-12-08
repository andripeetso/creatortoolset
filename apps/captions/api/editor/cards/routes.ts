import { randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { defaultTrackName, hasLocalSources, isVideoOverlayTrack, trackIdsOf, type Timeline, type VideoOverlayTrackId } from "../../../contracts/editor";
type VideoTrackId = "V1" | VideoOverlayTrackId;
import type { AuthVars } from "../../auth";
import { libraryDb } from "../../library/db";
import { enqueueJob } from "../../library/jobs";
import { probe } from "../../library/media/probe";
import { mayChange, mayUse, type SessionUser } from "../../users";
import { addPicture, findAnimation } from "../animation-styles";
import { generateClip, MAX_VISUAL_SECONDS, MIN_VISUAL_SECONDS, styleFor } from "../generate";
import { markPasses, passesDone } from "../passes";
import { previewSize } from "../preview";
import { AI_NOTE, animationOf, editDir, editRole, editWorkspacePerms, jobsOf, ownerOf, readDraft, readEdit, readStep, saveDraft, seesEdit, viewOf, type EditMeta } from "../store";
import { isSymbolicUnmaterialized, type SymbolicMeta } from "../../../contracts/closed-manifest";
import { buildPlanClosedManifest, draftManifestPath, writeClosedManifest } from "../symbolic";
import { sourceOf } from "../timeline";
import { anchorOf, cardWindow, cutEndOf, isCardSource, placeAt } from "./place";
import { parseScript } from "./prompts";
import {
  CARD_ID_RE,
  CARD_NOTE_MAX,
  CARD_TEXT_MAX,
  cardAudioFile,
  cardClipFile,
  cardExtOf,
  cardFile,
  cardScriptFile,
  cardTrackOf,
  clearCards,
  MAX_CARD_SECONDS,
  MAX_CARDS,
  MIN_CARD_SECONDS,
  notesKeyOf,
  readCards,
  saveCards,
  scriptFile,
  sheetFile,
  STILLS,
  type CardMode,
  type PlannedCard,
} from "./state";
import { MAX_FPS, resolveTimelineAudio, withdraw } from "./step";

/**
 * What the edit page does with a version's cards (contracts/editor.ts), inside /api/editor, for everyone who sees the
 * edit (store.ts editRole): a card's still and clip, the 👍 that puts it in the workspace's animation style's Made & liked,
 * surgical/new card requests, and Make cards again.
 */

export const cardsApp = new Hono<{ Variables: AuthVars }>();
type C = Context<{ Variables: AuthVars }>;

const notFound = { error: "Not found", code: "not_found" };
const safeUser = (u: SessionUser): SessionUser => (Array.isArray(u.off) ? u : { ...u, off: [] });

async function authorizeCardEdit(c: C, e: EditMeta | null, write: boolean): Promise<EditMeta | null> {
  const user = safeUser(c.get("user"));
  if (!e || !(await editRole(user.username, e)) || !(await seesEdit(user.username, e))) return null;
  const { perms } = await editWorkspacePerms(user.username, e);
  if (!mayUse(user, "editor", perms)) {
    throw new HTTPException(403, { res: c.json({ error: "This app isn't switched on for your account", code: "TOOL_ACCESS" }, 403) });
  }
  if (write && !mayChange(user, "editor", perms)) {
    throw new HTTPException(403, { res: c.json({ error: "AI Editor is read-only for your account", code: "READ_ONLY" }, 403) });
  }
  return e;
}

async function refreshPlanManifest(editId: string, variant: string, timeline: Timeline, symbolic?: SymbolicMeta): Promise<void> {
  if (symbolic?.generator !== "plan_render") return;
  const saved = readStep(editId, "shots")?.[variant];
  if (!saved?.plan) return;
  const manifest = buildPlanClosedManifest(timeline, saved.plan, { variant, recipeRef: "shots.json" });
  await writeClosedManifest(draftManifestPath(editId, variant), manifest);
}

/** Per-version lock chains (`<editId>:<variant>`) so concurrent mutations on a draft/cards state never interleave. */
const versionLocks = new Map<string, Promise<unknown>>();
export async function withVersionLock<T>(vid: string, fn: () => Promise<T>): Promise<T> {
  const prev = versionLocks.get(vid) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => undefined, () => undefined);
  versionLocks.set(vid, tail);
  try {
    return await next;
  } finally {
    if (versionLocks.get(vid) === tail) versionLocks.delete(vid);
  }
}

const busy = (id: string, variant: string) =>
  jobsOf(id).some((j) => (j.variant === variant || j.variant === "") && (j.state === "queued" || j.state === "running"));
/** The edit, when the caller sees it, and the version's card state, or null. */
async function load(c: C, id: string, variant: string, write = false) {
  const e = await authorizeCardEdit(c, readEdit(id), write);
  const st = e ? readCards(e.id, variant) : null;
  return e && st ? { e, st } : null;
}

cardsApp.get("/:id/cards/:variant/:card/still", async (c) => {
  const { id, variant, card } = c.req.param();
  const r = await load(c, id, variant);
  const file = r?.st.drawn.includes(card) ? cardFile(id, variant, card, "middle") : null;
  const bytes = file && (await readFile(file).catch(() => null));
  if (!bytes) return c.json(notFound, 404);
  // the same address shows other cards after Make cards again
  return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
});

/** Authenticated Range-aware card clip serving (MP4 for cutaway, WebM VP9+alpha for overlay). */
cardsApp.get("/:id/cards/:variant/:card/clip", async (c) => {
  const { id, variant, card } = c.req.param();
  const r = await load(c, id, variant);
  const cardMeta = r?.st.drawn.includes(card) ? r.st.cards?.find((x) => x.id === card) : undefined;
  const file = cardMeta ? cardClipFile(id, variant, cardMeta) : null;
  const info = file ? await stat(file).catch(() => null) : null;
  if (!file || !info?.isFile()) return c.json(notFound, 404);
  const size = info.size;
  const contentType = cardExtOf(cardMeta) === "webm" ? "video/webm" : "video/mp4";
  const baseHeaders: Record<string, string> = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };
  const range = c.req.header("range");
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (!m[1] && !m[2]) || size === 0) {
      return new Response(null, { status: 416, headers: { ...baseHeaders, "Content-Range": `bytes */${size}` } });
    }
    let start: number;
    let end: number;
    if (!m[1]) {
      const suffix = parseInt(m[2]!, 10);
      if (!(suffix > 0)) return new Response(null, { status: 416, headers: { ...baseHeaders, "Content-Range": `bytes */${size}` } });
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
    }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { ...baseHeaders, "Content-Range": `bytes */${size}` } });
    }
    const stream = Readable.toWeb(createReadStream(file, { start, end })) as unknown as ReadableStream;
    return new Response(stream, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
      },
    });
  }
  const body = size === 0 ? new Uint8Array(0) : (Readable.toWeb(createReadStream(file)) as unknown as ReadableStream);
  return new Response(body, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(size),
    },
  });
});

/** Authenticated readback of a card's JS script (per-card scripts/<id>.js when customScript is true, else shared script.txt). */
cardsApp.get("/:id/cards/:variant/:card/script", async (c) => {
  const { id, variant, card } = c.req.param();
  const r = await load(c, id, variant);
  const cardMeta = r && CARD_ID_RE.test(card) ? r.st.cards?.find((x) => x.id === card) : undefined;
  if (!cardMeta) return c.json(notFound, 404);
  if (cardMeta.customScript === true) {
    const perCardPath = cardScriptFile(id, variant, card);
    const text = perCardPath ? await readFile(perCardPath, "utf8").catch(() => null) : null;
    if (text && text.trim()) return c.json({ id: card, scope: "card" as const, script: text });
    return c.json(notFound, 404);
  }
  const shared = await readFile(scriptFile(id, variant), "utf8").catch(() => null);
  if (shared && shared.trim()) return c.json({ id: card, scope: "shared" as const, script: shared });
  return c.json(notFound, 404);
});

/** 👍: the card's middle still, as the Mac drew it, goes into the style's Made & liked. This is the only way an animation style's picture becomes `made`. */
cardsApp.post("/:id/cards/:variant/:card/like", async (c) => {
  const { id, variant, card } = c.req.param();
  const user = c.get("user").username;
  return withVersionLock(`${id}:${variant}`, async () => {
    const r = await load(c, id, variant, true);
    const still = r?.st.drawn.includes(card) ? cardFile(id, variant, card, "middle") : null;
    if (!r || !still) return c.json(notFound, 404);
    if (user !== ownerOf(r.e)) return c.json({ error: "This workspace's styles are its owner's to add", code: "forbidden" }, 403);
    if (!r.st.liked.includes(card)) {
      const added = await addPicture(ownerOf(r.e), r.st.style, still, "made", undefined, undefined, r.e.projectId);
      if (!added) return c.json({ error: "The animation style of these cards was deleted", code: "not_found" }, 404);
      if (typeof added === "string") return c.json({ error: added, code: "invalid" }, 400);
      // read again: the step may have written since
      const now = readCards(id, variant) ?? r.st;
      await saveCards(id, variant, { ...now, liked: [...now.liked, card] });
    }
    return c.json(viewOf(r.e));
  });
});

/**
 * Asks for cards at seconds on the version's cut, with their words and optional surgical id, overlay mode, track,
 * creative direction note, or direct sandbox script:
 * `{ cards: [{ id?, text?, from, to, mode?, track?, note?, script? }], replace?, render? }`.
 * No plan call: the cards step draws the new/updated cards (bypassing server AI when every card supplies `script`)
 * and code lays them on V2..V9 (place.ts). Untouched drawn/staged cards stay unless `replace`.
 */
cardsApp.post("/:id/drafts/:variant/cards", async (c) => {
  const { id, variant } = c.req.param();
  const user = c.get("user").username;
  const authEdit = await authorizeCardEdit(c, readEdit(id), true);
  if (!authEdit) return c.json(notFound, 404);
  const raw = ((await c.req.json().catch(() => null)) ?? {}) as { cards?: unknown; replace?: unknown; render?: unknown };
  const render = raw.render !== false;
  const bad = (error: string, code: "invalid" | "conflict" = "invalid") => c.json({ error, code }, code === "invalid" ? 400 : 409);
  const db = libraryDb();
  const vid = `${id}:${variant}`;

  return withVersionLock(vid, async () => {
    const e = readEdit(id);
    if (!e || e.trashedAt) return c.json(notFound, 404);
    const draft = readDraft(id, variant);
    if (!draft) return c.json(notFound, 404);
    if (isSymbolicUnmaterialized(draft.symbolic)) {
      return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before editing cards", code: "SYMBOLIC_DRAFT" }, 409);
    }
    const tl = draft.timeline;
    if (hasLocalSources(tl)) return bad("Process and ingest local clips to Media Library before making cards", "conflict");

    if (!Array.isArray(raw.cards) || !raw.cards.length || raw.cards.length > MAX_CARDS) return bad(`Send from 1 to ${MAX_CARDS} cards`);

    const prev = raw.replace === true ? null : readCards(id, variant);
    const prevById = new Map((prev?.cards ?? []).map((x) => [x.id, x]));
    const hasInheritedScript = (k: Record<string, unknown> | null) => {
      if (!k || k.script !== undefined || typeof k.id !== "string") return false;
      const p = prevById.get(k.id);
      if (!p?.customScript) return false;
      const prevMode = p.mode ?? "cutaway";
      const nextMode = k.mode === undefined ? prevMode : k.mode;
      if (nextMode !== prevMode) return false;
      const sf = cardScriptFile(id, variant, k.id);
      return !!(sf && existsSync(sf));
    };
    const allHaveScript = (raw.cards as unknown[]).every((x) => {
      const k = (x && typeof x === "object" ? x : null) as Record<string, unknown> | null;
      return (typeof k?.script === "string" && k.script.trim().length > 0) || hasInheritedScript(k);
    });
    const editAnim = animationOf(e);
    const anim = editAnim ? findAnimation(ownerOf(e), editAnim) : null;
    let style: string;
    if (allHaveScript) {
      style = editAnim && anim && !anim.from ? editAnim : "custom";
    } else {
      if (!editAnim) return bad("This edit has no animation style: set one first (editor_update, animation_style)");
      if (!anim) return bad("The animation style for this edit was deleted or not found");
      if (anim.from) return bad("A style from Community makes no cards: choose one of your own animation styles");
      style = editAnim;
    }

    const styleChanged = !!prev && prev.style !== style;
    const baseCards = !prev
      ? []
      : styleChanged
        ? (prev.cards ?? []).filter((x) => x.customScript === true)
        : (prev.cards ?? []);
    const existingById = new Map(baseCards.map((x) => [x.id, x]));

    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
    const cutEnd = cutEndOf(tl);
    const dur = cutEnd / tl.fps;
    const shortest = MIN_CARD_SECONDS;
    const seenIds = new Set<string>();
    const asked: {
      id?: string;
      text: string;
      from: number;
      to: number;
      mode: CardMode;
      track: VideoOverlayTrackId;
      note?: string;
      script?: string;
      keepCustomScript?: boolean;
    }[] = [];

    for (const x of raw.cards as unknown[]) {
      const k = (x ?? {}) as Record<string, unknown>;
      let cardId: string | undefined;
      if (k.id !== undefined) {
        if (raw.replace === true) return bad("Cannot pass card id with replace: true");
        if (typeof k.id !== "string" || !CARD_ID_RE.test(k.id)) return bad(`Invalid card id “${String(k.id)}”`);
        if (seenIds.has(k.id)) return bad(`Duplicate card id “${k.id}” in request`);
        if (!existingById.has(k.id)) return bad(`Card “${k.id}” was not found on ${variant}`);
        seenIds.add(k.id);
        cardId = k.id;
      }
      const prevCard = cardId ? existingById.get(cardId) : undefined;

      let mode: CardMode;
      if (k.mode === undefined) {
        mode = prevCard?.mode ?? "cutaway";
      } else if (k.mode === "cutaway" || k.mode === "overlay") {
        mode = k.mode;
      } else {
        return bad(`Invalid card mode “${String(k.mode)}”: use "cutaway" or "overlay"`);
      }

      let track: VideoOverlayTrackId;
      if (k.track === undefined) {
        track = prevCard && mode === (prevCard.mode ?? "cutaway") ? cardTrackOf(prevCard) : mode === "overlay" ? "V3" : "V2";
      } else if (typeof k.track === "string" && isVideoOverlayTrack(k.track)) {
        track = k.track;
      } else {
        return bad(`Invalid card track “${String(k.track)}”: use V2 through V9`);
      }

      let note: string | undefined;
      if (k.note === undefined) {
        note = prevCard?.note;
      } else if (typeof k.note !== "string") {
        return bad("Card note must be text");
      } else {
        const trimmed = k.note.trim();
        if (trimmed.length > CARD_NOTE_MAX) return bad(`A card's note is at most ${CARD_NOTE_MAX} characters`);
        note = trimmed || undefined;
      }

      let script: string | undefined;
      let keepCustomScript = false;
      if (k.script !== undefined) {
        if (typeof k.script !== "string") return bad("Card script must be text");
        try {
          script = parseScript(k.script);
        } catch (err) {
          return bad(err instanceof Error ? err.message : "Invalid card script");
        }
      } else if (cardId && prevCard?.customScript && mode === (prevCard.mode ?? "cutaway")) {
        const sf = cardScriptFile(id, variant, cardId);
        if (sf && existsSync(sf)) keepCustomScript = true;
      }

      let text: string;
      if (k.text === undefined) {
        text = prevCard ? prevCard.text : "";
      } else if (typeof k.text === "string") {
        text = k.text.trim();
      } else {
        return bad(`A card has 1 to ${CARD_TEXT_MAX} characters`);
      }
      const hasCustomScript = Boolean(script || keepCustomScript);
      if (text.length > CARD_TEXT_MAX || (!text && !hasCustomScript)) {
        return bad(`A card has 1 to ${CARD_TEXT_MAX} characters`);
      }
      const label = text || cardId || `card ${asked.length + 1}`;

      const from = num(k.from);
      const rawTo = num(k.to);
      if (!(from >= 0) || !(rawTo > from) || Math.round(rawTo * tl.fps) > cutEnd + 1) return bad(`The card “${label}” must lie inside the cut (0 to ${dur.toFixed(2)} s)`);
      const to = Math.min(rawTo, dur);
      if (!(to > from)) return bad(`The card “${label}” must lie inside the cut (0 to ${dur.toFixed(2)} s)`);
      const durS = Math.round((to - from) * 1000) / 1000;
      if (durS > MAX_CARD_SECONDS) return bad(`A card shows ${MAX_CARD_SECONDS} seconds at most`);
      if (durS < shortest) return bad(`A card shows ${shortest.toFixed(2)} seconds at least`);

      asked.push({
        ...(cardId ? { id: cardId } : {}),
        text,
        from,
        to,
        mode,
        track,
        ...(note ? { note } : {}),
        ...(script ? { script } : {}),
        ...(keepCustomScript ? { keepCustomScript: true } : {}),
      });
    }

    const rangeOf = (from: number, to: number): [number, number] => [Math.round(from * tl.fps), Math.round(to * tl.fps)];
    const overlaps = ([a0, a1]: [number, number], [b0, b1]: [number, number]) => a0 < b1 && b0 < a1;
    for (let i = 0; i < asked.length; i++) {
      const ai = asked[i]!;
      const ri = rangeOf(ai.from, ai.to);
      for (let j = i + 1; j < asked.length; j++) {
        const aj = asked[j]!;
        if (ai.track !== aj.track) continue;
        if (overlaps(ri, rangeOf(aj.from, aj.to))) {
          return bad(`The cards “${ai.text || ai.id || `card ${i + 1}`}” (${ai.from}–${ai.to} s) and “${aj.text || aj.id || `card ${j + 1}`}” (${aj.from}–${aj.to} s) overlap on ${ai.track}`);
        }
      }
    }

    if (busy(id, variant)) return bad("This version is still being made", "conflict");
    // Untouched drawn or staged `at` cards stay unless `replace`; surgically updated IDs are excluded from keep so only they redraw
    const updatingIds = new Set(asked.map((a) => a.id).filter((x): x is string => !!x));
    const keep = baseCards.filter((x) => !updatingIds.has(x.id) && (prev!.drawn.includes(x.id) || !!x.at));
    const keepDrawn = (prev?.drawn ?? []).filter((cid) => keep.some((x) => x.id === cid));
    if (keep.length + asked.length > MAX_CARDS) {
      const stagedCount = keep.length - keepDrawn.length;
      const why = stagedCount && keepDrawn.length ? `${keepDrawn.length} drawn and ${stagedCount} staged already` : stagedCount ? `${stagedCount} staged already` : `${keep.length} drawn already`;
      return bad(`A version has ${MAX_CARDS} cards at most: ${why}`);
    }

    if (keep.length) {
      const planLines = readStep(id, "plan")?.plans.find((p) => p.name === variant)?.lines ?? [];
      const overlayTracks = trackIdsOf(tl.tracks, "V", true) as VideoOverlayTrackId[];
      for (const kept of keep) {
        let kr: [number, number] | null = null;
        if (kept.at) {
          const eff = placeAt(tl, kept.at, kept.anchor);
          kr = rangeOf(eff.from, eff.to);
        } else {
          let foundItem: { rec: number; len: number } | undefined;
          for (const tid of overlayTracks) {
            foundItem = tl.tracks[tid]?.items.find((it) => it.src === `card-${kept.id}`);
            if (foundItem) break;
          }
          if (foundItem) kr = [foundItem.rec, foundItem.rec + foundItem.len];
          else {
            const line = planLines.find((l) => l.take.first === kept.first && l.take.last === kept.last)?.line;
            const w = line ? cardWindow(tl, line, kept.whole) : null;
            if (w) kr = [w.rec, w.rec + w.len];
          }
        }
        if (!kr) continue;
        const keptTrack = cardTrackOf(kept);
        for (const a of asked) {
          if (a.track !== keptTrack) continue;
          if (overlaps(rangeOf(a.from, a.to), kr)) {
            return bad(`The card “${a.text || a.id || "card"}” (${a.from}–${a.to} s) overlaps kept card “${kept.text || kept.id}” (${(kr[0] / tl.fps).toFixed(2)}–${(kr[1] / tl.fps).toFixed(2)} s) on ${a.track}`);
          }
        }
      }
    }

    for (const a of asked) {
      if (a.track === "V2" && a.mode !== "overlay") continue;
      const ar = rangeOf(a.from, a.to);
      const conflict = (tl.tracks[a.track]?.items ?? []).find(
        (it) => !isCardSource(it.src, tl.sources[it.src]) && overlaps(ar, [it.rec, it.rec + it.len]),
      );
      if (conflict) {
        const label = tl.sources[conflict.src]?.name || conflict.src;
        return bad(
          `The card “${a.text || a.id || "card"}” (${a.from}–${a.to} s) overlaps existing item “${label}” (${(conflict.rec / tl.fps).toFixed(2)}–${((conflict.rec + conflict.len) / tl.fps).toFixed(2)} s) on ${a.track}: pick a free track (V3–V9)`,
        );
      }
    }

    if (!prev || (styleChanged && !baseCards.length)) {
      await clearCards(id, variant);
    } else if (styleChanged) {
      for (const old of prev.cards ?? []) {
        if (existingById.has(old.id)) continue;
        await rm(cardFile(id, variant, old.id, undefined, false, "mp4")!, { force: true });
        await rm(cardFile(id, variant, old.id, undefined, false, "webm")!, { force: true });
        for (const s of STILLS) await rm(cardFile(id, variant, old.id, s)!, { force: true });
        const sf = cardScriptFile(id, variant, old.id);
        if (sf) await rm(sf, { force: true });
        const af = cardAudioFile(id, variant, old.id);
        if (af) await rm(af, { force: true });
      }
      await rm(scriptFile(id, variant), { force: true });
      await rm(sheetFile(id, variant), { force: true });
    }
    const reserved = new Set([...keep.map((y) => y.id), ...updatingIds]);
    const free = Array.from({ length: MAX_CARDS }, (_, k) => `c${k + 1}`).filter((x) => !reserved.has(x));
    let freeIdx = 0;
    const fresh: PlannedCard[] = asked.map((x) => {
      const prevCard = x.id ? existingById.get(x.id) : undefined;
      const cid = x.id ?? free[freeIdx++]!;
      return {
        id: cid,
        text: x.text,
        seconds: Math.round((x.to - x.from) * 1000) / 1000,
        at: { from: x.from, to: x.to },
        anchor: anchorOf(tl, x.from),
        ...(x.mode === "overlay" ? { mode: "overlay" as const } : {}),
        ...(x.track !== "V2" || x.mode === "overlay" ? { track: x.track } : {}),
        ...(x.note ? { note: x.note } : {}),
        ...(x.script || x.keepCustomScript ? { customScript: true as const } : {}),
        ...(prevCard?.rev ? { rev: prevCard.rev } : {}),
      };
    });

    // Persist per-card scripts as inert text (or remove stale script when updating without one)
    for (let k = 0; k < fresh.length; k++) {
      const sf = cardScriptFile(id, variant, fresh[k]!.id);
      if (!sf) continue;
      const script = asked[k]!.script;
      if (script) {
        await mkdir(path.dirname(sf), { recursive: true });
        await writeFile(sf, script);
      } else if (!asked[k]!.keepCustomScript) {
        await rm(sf, { force: true });
      }
    }

    const { w, h } = previewSize(tl);
    withdraw(db, vid);
    await saveCards(id, variant, {
      style,
      calls: 0,
      draws: 0,
      cards: [...keep, ...fresh],
      kept: keepDrawn,
      drawn: keepDrawn,
      ...(prev?.placed
        ? { placed: prev.placed.filter((cid) => keepDrawn.includes(cid)) }
        : prev?.done
          ? { placed: keepDrawn }
          : {}),
      liked: (prev?.liked ?? []).filter((cid) => keepDrawn.includes(cid)),
      notes: e.feedback?.length ?? 0,
      notesKey: notesKeyOf(e.feedback),
      width: w,
      height: h,
      fps: Math.min(tl.fps, MAX_FPS),
      go: true,
    });
    if (render) enqueueJob(db, e.workspaceId, vid, "cards", user, true, "edit_jobs");
    return c.json({ ...viewOf(e, user), ids: fresh.map((x) => x.id), ...(render ? { queued: true } : { staged: true }) });
  });
});

/**
 * Generates an audio-reactive procedural visualizer clip (alpha WebM VP9 by default, or opaque MP4) and places it
 * directly onto a video track (default V2, layering cleanly over V1 footage) of the draft timeline.
 * `{ style, from_s?, to_s?, from?, to?, track?, alpha?, palette?, seed?, audio_source?, render? }`.
 */
cardsApp.post("/:id/drafts/:variant/visual", async (c) => {
  const { id, variant } = c.req.param();
  const user = c.get("user").username;
  const authEdit = await authorizeCardEdit(c, readEdit(id), true);
  if (!authEdit) return c.json(notFound, 404);
  const raw = ((await c.req.json().catch(() => null)) ?? {}) as {
    style?: unknown;
    from_s?: unknown;
    to_s?: unknown;
    from?: unknown;
    to?: unknown;
    track?: unknown;
    alpha?: unknown;
    palette?: unknown;
    seed?: unknown;
    audio_source?: unknown;
    render?: unknown;
  };
  const render = raw.render !== false;
  const bad = (error: string, code: "invalid" | "conflict" = "invalid") => c.json({ error, code }, code === "invalid" ? 400 : 409);
  const db = libraryDb();
  const vid = `${id}:${variant}`;

  return withVersionLock(vid, async () => {
    const e = readEdit(id);
    if (!e || e.trashedAt) return c.json(notFound, 404);
    const draft = readDraft(id, variant);
    if (!draft) return c.json(notFound, 404);
    if (isSymbolicUnmaterialized(draft.symbolic)) {
      return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before adding visualizers", code: "SYMBOLIC_DRAFT" }, 409);
    }
    const tl = draft.timeline;
    if (hasLocalSources(tl)) return bad("Process and ingest local clips to Media Library before generating visualizers", "conflict");
    if (busy(id, variant)) return bad("This version is still being made", "conflict");

    const styleName = typeof raw.style === "string" ? raw.style.trim() : "";
    if (!styleName) return bad("Send style (e.g. spectrum, waveform, particles, nebula, tunnel, rings, plasma, ribbons, fractal, laser, grid)");

    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
    const from = num(raw.from_s ?? raw.from);
    const rawTo = num(raw.to_s ?? raw.to);
    const cutEnd = cutEndOf(tl);
    const dur = cutEnd / tl.fps;
    if (!(from >= 0) || !(rawTo > from)) return bad("Send from_s and to_s (seconds on the cut) with 0 <= from_s < to_s");
    if (cutEnd > 0 && Math.round(rawTo * tl.fps) > cutEnd + 1) {
      return bad(`The visualizer must lie inside the cut (0 to ${dur.toFixed(2)} s)`);
    }
    const to = cutEnd > 0 ? Math.min(rawTo, dur) : rawTo;
    const seconds = Math.round((to - from) * 1000) / 1000;
    if (!(to > from) || seconds < MIN_VISUAL_SECONDS) return bad(`A visualizer shows ${MIN_VISUAL_SECONDS.toFixed(2)} seconds at least`);
    if (seconds > MAX_VISUAL_SECONDS) return bad(`A visualizer shows ${MAX_VISUAL_SECONDS} seconds at most`);

    let track: VideoTrackId = "V2";
    if (raw.track !== undefined) {
      if (typeof raw.track === "string" && /^V[1-9]$/.test(raw.track.trim())) {
        track = raw.track.trim() as VideoTrackId;
      } else {
        return bad(`Invalid track “${String(raw.track)}”: use V1 through V9`);
      }
    }

    const alpha = raw.alpha !== false;
    let palette: string[] | undefined;
    if (raw.palette !== undefined) {
      if (!Array.isArray(raw.palette) || raw.palette.length > 8 || !raw.palette.every((x): x is string => typeof x === "string")) {
        return bad("palette must be an array of up to 8 hex colour strings");
      }
      palette = raw.palette.map((x) => x.trim()).filter(Boolean);
    }

    let seed: number | undefined;
    if (raw.seed !== undefined) {
      if (typeof raw.seed !== "number" || !Number.isFinite(raw.seed)) return bad("seed must be a finite number");
      seed = Math.floor(raw.seed);
    }

    const rec = Math.round(from * tl.fps);
    const len = Math.max(1, Math.round(to * tl.fps) - rec);
    const tlTracks = tl.tracks as Record<string, Timeline["tracks"]["V1"] | undefined>;
    const conflict = (tlTracks[track]?.items ?? []).find((it) => it.rec < rec + len && rec < it.rec + it.len);
    if (conflict) {
      const label = tl.sources[conflict.src]?.name || conflict.src;
      return bad(
        `Visualizer (${from.toFixed(2)}–${to.toFixed(2)} s) overlaps existing item “${label}” (${(conflict.rec / tl.fps).toFixed(2)}–${((conflict.rec + conflict.len) / tl.fps).toFixed(2)} s) on ${track}: pick a free track (V2–V9)`,
      );
    }

    const explicitAudio = typeof raw.audio_source === "string" && raw.audio_source.trim() ? raw.audio_source.trim() : undefined;
    const resolvedAudio = await resolveTimelineAudio(tl, id, from, to, explicitAudio, user);
    if (explicitAudio && !resolvedAudio) {
      return bad(`Audio source “${explicitAudio}” could not be found or read on this server`);
    }

    const { w, h } = previewSize(tl);
    const fps = Math.min(tl.fps, MAX_FPS);
    const outDir = path.join(editDir(id), "visuals", variant);
    const resolvedStyle = styleFor(styleName);
    const clip = await generateClip(
      {
        style: styleName,
        seconds,
        ...(palette?.length ? { palette } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(resolvedAudio ? { audio: resolvedAudio.file, audioStartS: resolvedAudio.startS } : {}),
        alpha,
        params: { w, h, fps },
      },
      outDir,
      c.req.raw.signal,
    );

    const probed = (await probe(clip.path).catch(() => null)) ?? {
      duration: clip.seconds,
      width: clip.w,
      height: clip.h,
      fps: clip.fps,
      rotation: 0,
      vcodec: alpha ? "vp9" : "h264",
      acodec: "",
      audioChannels: 0,
      format: alpha ? "matroska,webm" : "mov,mp4",
      pixFmt: alpha ? "yuva420p" : "yuv420p",
    };
    const key = `vis-${resolvedStyle.id}-${randomUUID().slice(0, 6)}`;
    const relFile = `visuals/${variant}/${path.basename(clip.path)}`;
    const nextTl: Timeline = structuredClone(tl);
    nextTl.sources[key] = {
      ...sourceOf(key, `${resolvedStyle.id} visualizer`, probed),
      file: relFile,
      sound: false,
      ...(alpha ? { alpha: true as const } : {}),
    };
    const nextTracks = nextTl.tracks as Record<string, Timeline["tracks"]["V1"] | undefined>;
    if (!nextTracks[track]) {
      nextTracks[track] = { name: defaultTrackName(track), items: [] };
    }
    nextTracks[track]!.items.push({ src: key, in: 0, rec, len });
    nextTracks[track]!.items.sort((a, b) => a.rec - b.rec);

    const due = draft.due ?? (readStep(id, "review")?.[variant] ? undefined : 1);
    const aiNote = `${AI_NOTE} (visualizer: ${resolvedStyle.id} on ${track})`;
    await saveDraft(id, variant, {
      timeline: nextTl,
      notes: [...draft.notes.filter((n) => n !== aiNote), aiNote],
      ...(due ? { due } : {}),
      ...(draft.symbolic ? { symbolic: draft.symbolic } : {}),
    });
    await refreshPlanManifest(id, variant, nextTl, draft.symbolic);

    if (render) {
      const cardSt = readCards(id, variant);
      const hasUndrawnCards = Boolean(cardSt?.cards?.some((x) => !cardSt.drawn.includes(x.id)));
      enqueueJob(db, e.workspaceId, vid, hasUndrawnCards ? "cards" : "post", user, true, "edit_jobs");
    }

    return c.json({
      ...viewOf(e, user),
      id,
      draft: variant,
      key,
      style: resolvedStyle.id,
      track,
      from_s: from,
      to_s: to,
      seconds,
      alpha,
      file: relFile,
      ...(resolvedAudio ? { audio_source: resolvedAudio.sourceLabel } : {}),
      ...(render ? { queued: true } : { staged: true }),
    });
  });
});

/** Make cards again: what the version had goes, the B-roll is laid again (a cutaway a card had covered comes back) and the cards are made from nothing. */
cardsApp.post("/:id/cards/:variant/again", async (c) => {
  const { id, variant } = c.req.param();
  const user = c.get("user").username;
  return withVersionLock(`${id}:${variant}`, async () => {
    const e = await authorizeCardEdit(c, readEdit(id), true);
    const draft = e ? readDraft(id, variant) : null;
    if (!e || !animationOf(e) || !draft) return c.json(notFound, 404);
    if (isSymbolicUnmaterialized(draft.symbolic)) {
      return c.json({ error: "This version is a symbolic cut — materialize it into tracks first before remaking cards", code: "SYMBOLIC_DRAFT" }, 409);
    }
    const db = libraryDb();
    const vid = `${id}:${variant}`;
    if (busy(id, variant)) {
      return c.json({ error: "This version is still being made", code: "conflict" }, 409);
    }
    if (e.style?.passes && !passesDone(id, variant).includes("cards")) {
      await markPasses(id, { [variant]: "cards" });
    }
    withdraw(db, vid);
    await clearCards(id, variant);
    enqueueJob(db, e.workspaceId, vid, "broll", user, true, "edit_jobs");
    return c.json(viewOf(e, user));
  });
});
