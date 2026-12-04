import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import { hasLocalSources } from "../../../contracts/editor";
import type { AuthVars } from "../../auth";
import { libraryDb } from "../../library/db";
import { enqueueJob } from "../../library/jobs";
import { addPicture } from "../animation-styles";
import { rulesAt } from "../broll";
import { previewSize } from "../preview";
import { animationOf, editRole, jobsOf, ownerOf, readDraft, readEdit, seesEdit, viewOf } from "../store";
import { anchorOf } from "./place";
import { CARD_TEXT_MAX, cardFile, clearCards, MAX_CARD_SECONDS, MAX_CARDS, readCards, saveCards, type PlannedCard } from "./state";
import { MAX_FPS, withdraw } from "./step";

/**
 * What the edit page does with a version's cards (contracts/editor.ts), inside /api/editor, for everyone who sees the
 * edit (store.ts editRole): a card's still, the 👍 that puts it in the workspace's animation style's Made & liked, and
 * Make cards again.
 */

export const cardsApp = new Hono<{ Variables: AuthVars }>();

const notFound = { error: "Not found", code: "not_found" };
/** A version whose cards are being asked for right now (POST cards): one request at a time, so none reads what another is saving. */
const writing = new Set<string>();
const busy = (id: string, variant: string) => jobsOf(id).some((j) => j.variant === variant && (j.state === "queued" || j.state === "running"));
/** The edit, when the caller sees it, and the version's card state, or null. */
async function load(user: string, id: string, variant: string) {
  const e = readEdit(id);
  const st = e && (await editRole(user, e)) && (await seesEdit(user, e)) ? readCards(e.id, variant) : null;
  return e && st ? { e, st } : null;
}

cardsApp.get("/:id/cards/:variant/:card/still", async (c) => {
  const { id, variant, card } = c.req.param();
  const r = await load(c.get("user").username, id, variant);
  const file = r?.st.drawn.includes(card) ? cardFile(id, variant, card, "middle") : null;
  const bytes = file && (await readFile(file).catch(() => null));
  if (!bytes) return c.json(notFound, 404);
  // the same address shows other cards after Make cards again
  return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
});

/** 👍: the card's middle still, as the Mac drew it, goes into the style's Made & liked. This is the only way an animation style's picture becomes `made`. */
cardsApp.post("/:id/cards/:variant/:card/like", async (c) => {
  const { id, variant, card } = c.req.param();
  const user = c.get("user").username;
  const r = await load(user, id, variant);
  const still = r?.st.drawn.includes(card) ? cardFile(id, variant, card, "middle") : null;
  if (!r || !still) return c.json(notFound, 404);
  if (!r.st.liked.includes(card)) {
    const added = await addPicture(ownerOf(r.e), r.st.style, still, "made");
    if (!added) return c.json({ error: "The animation style of these cards was deleted", code: "not_found" }, 404);
    if (typeof added === "string") return c.json({ error: added, code: "invalid" }, 400);
    // read again: the step may have written since
    const now = readCards(id, variant) ?? r.st;
    await saveCards(id, variant, { ...now, liked: [...now.liked, card] });
  }
  return c.json(viewOf(r.e));
});

/**
 * Asks for cards at seconds on the version's cut, with their words: `{ cards: [{ text, from, to }], replace? }`. No plan
 * call: the cards step makes the script, a Mac draws the new cards, the AI looks, and code lays them (place.ts). The
 * cards drawn before stay, clips and all, unless `replace`. 400 for a card that is not right, 409 while the version is
 * being made, and a note on the view for a card the cut has no room for.
 */
cardsApp.post("/:id/drafts/:variant/cards", async (c) => {
  const { id, variant } = c.req.param();
  const user = c.get("user").username;
  const e = readEdit(id);
  if (!e || !(await editRole(user, e)) || !(await seesEdit(user, e))) return c.json(notFound, 404);
  const draft = readDraft(id, variant);
  if (!draft) return c.json(notFound, 404);
  const bad = (error: string, code: "invalid" | "conflict" = "invalid") => c.json({ error, code }, code === "invalid" ? 400 : 409);
  const style = animationOf(e);
  if (!style) return bad("This edit has no animation style: set one first (editor_update, animation_style)");
  const tl = draft.timeline;
  if (hasLocalSources(tl)) return bad("Process and ingest local clips to Media Library before making cards", "conflict");
  if (tl.plan) return bad("This version's texts come from its plan: its cards are made from the plan", "conflict");
  const db = libraryDb();
  const vid = `${id}:${variant}`;

  const raw = ((await c.req.json().catch(() => null)) ?? {}) as { cards?: unknown; replace?: unknown };
  if (!Array.isArray(raw.cards) || !raw.cards.length || raw.cards.length > MAX_CARDS) return bad(`Send from 1 to ${MAX_CARDS} cards`);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
  const dur = Math.max(0, ...tl.tracks.V1.items.map((i) => i.rec + i.len)) / tl.fps;
  const shortest = rulesAt(tl.fps).min / tl.fps;
  const asked: { text: string; from: number; to: number }[] = [];
  for (const x of raw.cards as unknown[]) {
    const k = (x ?? {}) as Record<string, unknown>;
    const text = typeof k.text === "string" ? k.text.trim() : "";
    const from = num(k.from);
    const to = num(k.to);
    if (!text || text.length > CARD_TEXT_MAX) return bad(`A card has 1 to ${CARD_TEXT_MAX} characters`);
    if (!(from >= 0) || !(to > from) || to > dur) return bad(`The card “${text}” must lie inside the cut (0 to ${dur.toFixed(2)} s)`);
    if (to - from > MAX_CARD_SECONDS) return bad(`A card shows ${MAX_CARD_SECONDS} seconds at most`);
    if (to - from < shortest) return bad(`A card shows ${shortest.toFixed(2)} seconds at least`);
    asked.push({ text, from, to });
  }

  if (writing.has(vid)) return bad("This version is still being made", "conflict");
  writing.add(vid);
  try {
    if (busy(id, variant)) return bad("This version is still being made", "conflict");
    // what is drawn stays, in the same style, unless `replace`; the ids the new cards take are the ones it leaves free
    const prev = raw.replace === true ? null : readCards(id, variant);
    const same = prev?.style === style ? prev : null;
    const keep = (same?.cards ?? []).filter((x) => same?.drawn.includes(x.id));
    if (keep.length + asked.length > MAX_CARDS) return bad(`A version has ${MAX_CARDS} cards at most: ${keep.length} drawn already`);
    if (!same) await clearCards(id, variant);
    const free = Array.from({ length: MAX_CARDS }, (_, k) => `c${k + 1}`).filter((x) => !keep.some((y) => y.id === x));
    const fresh: PlannedCard[] = asked.map((x, k) => ({ id: free[k]!, text: x.text, seconds: Math.round((x.to - x.from) * 1000) / 1000, at: { from: x.from, to: x.to }, anchor: anchorOf(tl, x.from) }));
    const { w, h } = previewSize(tl);
    withdraw(db, vid);
    await saveCards(id, variant, {
      style,
      calls: 0,
      draws: 0,
      cards: [...keep, ...fresh],
      kept: keep.map((x) => x.id),
      drawn: keep.map((x) => x.id),
      liked: same?.liked ?? [],
      notes: e.feedback?.length ?? 0,
      width: w,
      height: h,
      fps: Math.min(tl.fps, MAX_FPS),
    });
    enqueueJob(db, e.workspaceId, vid, "cards", user, true, "edit_jobs");
    return c.json(viewOf(e));
  } finally {
    writing.delete(vid);
  }
});

/** Make cards again: what the version had goes, the B-roll is laid again (a cutaway a card had covered comes back) and the cards are made from nothing. */
cardsApp.post("/:id/cards/:variant/again", async (c) => {
  const { id, variant } = c.req.param();
  const e = readEdit(id);
  if (!e || !(await editRole(c.get("user").username, e)) || !(await seesEdit(c.get("user").username, e)) || !animationOf(e) || !readDraft(id, variant)) return c.json(notFound, 404);
  const db = libraryDb();
  const vid = `${id}:${variant}`;
  if (busy(id, variant)) {
    return c.json({ error: "This version is still being made", code: "conflict" }, 409);
  }
  withdraw(db, vid);
  await clearCards(id, variant);
  enqueueJob(db, e.workspaceId, vid, "broll", c.get("user").username, true, "edit_jobs");
  return c.json(viewOf(e));
});
