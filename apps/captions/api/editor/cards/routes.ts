import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import { hasLocalSources } from "../../../contracts/editor";
import type { AuthVars } from "../../auth";
import { libraryDb } from "../../library/db";
import { enqueueJob } from "../../library/jobs";
import { addPicture, findAnimation } from "../animation-styles";
import { rulesAt } from "../broll";
import { previewSize } from "../preview";
import { markPasses, passesDone } from "../passes";
import { animationOf, editRole, jobsOf, ownerOf, readDraft, readEdit, readStep, seesEdit, viewOf } from "../store";
import { anchorOf, cardWindow, cutEndOf, placeAt } from "./place";
import { CARD_TEXT_MAX, cardFile, clearCards, MAX_CARD_SECONDS, MAX_CARDS, notesKeyOf, readCards, saveCards, type PlannedCard } from "./state";
import { MAX_FPS, withdraw } from "./step";

/**
 * What the edit page does with a version's cards (contracts/editor.ts), inside /api/editor, for everyone who sees the
 * edit (store.ts editRole): a card's still, the 👍 that puts it in the workspace's animation style's Made & liked, and
 * Make cards again.
 */

export const cardsApp = new Hono<{ Variables: AuthVars }>();

const notFound = { error: "Not found", code: "not_found" };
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
  return withVersionLock(`${id}:${variant}`, async () => {
    const r = await load(user, id, variant);
    const still = r?.st.drawn.includes(card) ? cardFile(id, variant, card, "middle") : null;
    if (!r || !still) return c.json(notFound, 404);
    if (user !== ownerOf(r.e)) return c.json({ error: "This workspace's styles are its owner's to add", code: "forbidden" }, 403);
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
});

/**
 * Asks for cards at seconds on the version's cut, with their words: `{ cards: [{ text, from, to }], replace?, render? }`. No plan
 * call: the cards step makes the script, a Mac draws the new cards, the AI looks, and code lays them (place.ts). The
 * cards drawn before stay, clips and all, unless `replace`. 400 for a card that is not right, 409 while the version is
 * being made, and a note on the view for a card the cut has no room for.
 */
cardsApp.post("/:id/drafts/:variant/cards", async (c) => {
  const { id, variant } = c.req.param();
  const user = c.get("user").username;
  const authEdit = readEdit(id);
  if (!authEdit || !(await editRole(user, authEdit)) || !(await seesEdit(user, authEdit))) return c.json(notFound, 404);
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
    const style = animationOf(e);
    if (!style) return bad("This edit has no animation style: set one first (editor_update, animation_style)");
    const anim = findAnimation(ownerOf(e), style);
    if (!anim) return bad("The animation style for this edit was deleted or not found");
    if (anim.from) return bad("A style from Community makes no cards: choose one of your own animation styles");
    const tl = draft.timeline;
    if (hasLocalSources(tl)) return bad("Process and ingest local clips to Media Library before making cards", "conflict");
    if (tl.plan) return bad("This version's texts come from its plan: its cards are made from the plan", "conflict");

    if (!Array.isArray(raw.cards) || !raw.cards.length || raw.cards.length > MAX_CARDS) return bad(`Send from 1 to ${MAX_CARDS} cards`);
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
    const cutEnd = cutEndOf(tl);
    const dur = cutEnd / tl.fps;
    const shortest = rulesAt(tl.fps).min / tl.fps;
    const asked: { text: string; from: number; to: number }[] = [];
    for (const x of raw.cards as unknown[]) {
      const k = (x ?? {}) as Record<string, unknown>;
      const text = typeof k.text === "string" ? k.text.trim() : "";
      const from = num(k.from);
      const rawTo = num(k.to);
      if (!text || text.length > CARD_TEXT_MAX) return bad(`A card has 1 to ${CARD_TEXT_MAX} characters`);
      if (!(from >= 0) || !(rawTo > from) || Math.round(rawTo * tl.fps) > cutEnd + 1) return bad(`The card “${text}” must lie inside the cut (0 to ${dur.toFixed(2)} s)`);
      const to = Math.min(rawTo, dur);
      if (!(to > from)) return bad(`The card “${text}” must lie inside the cut (0 to ${dur.toFixed(2)} s)`);
      if (to - from > MAX_CARD_SECONDS) return bad(`A card shows ${MAX_CARD_SECONDS} seconds at most`);
      if (to - from < shortest) return bad(`A card shows ${shortest.toFixed(2)} seconds at least`);
      asked.push({ text, from, to });
    }

    const rangeOf = (from: number, to: number): [number, number] => [Math.round(from * tl.fps), Math.round(to * tl.fps)];
    const overlaps = ([a0, a1]: [number, number], [b0, b1]: [number, number]) => a0 < b1 && b0 < a1;
    for (let i = 0; i < asked.length; i++) {
      const ai = asked[i]!;
      const ri = rangeOf(ai.from, ai.to);
      for (let j = i + 1; j < asked.length; j++) {
        const aj = asked[j]!;
        if (overlaps(ri, rangeOf(aj.from, aj.to))) {
          return bad(`The cards “${ai.text}” (${ai.from}–${ai.to} s) and “${aj.text}” (${aj.from}–${aj.to} s) overlap`);
        }
      }
    }

    if (busy(id, variant)) return bad("This version is still being made", "conflict");
    // what is drawn or already staged as an explicit `at` card stays, in the same style, unless `replace`; new cards take free ids
    const prev = raw.replace === true ? null : readCards(id, variant);
    const same = prev?.style === style ? prev : null;
    const keep = (same?.cards ?? []).filter((x) => same!.drawn.includes(x.id) || !!x.at);
    const keepDrawn = (same?.drawn ?? []).filter((cid) => keep.some((x) => x.id === cid));
    if (keep.length + asked.length > MAX_CARDS) {
      const stagedCount = keep.length - keepDrawn.length;
      const why = stagedCount && keepDrawn.length ? `${keepDrawn.length} drawn and ${stagedCount} staged already` : stagedCount ? `${stagedCount} staged already` : `${keep.length} drawn already`;
      return bad(`A version has ${MAX_CARDS} cards at most: ${why}`);
    }

    if (keep.length) {
      const planLines = readStep(id, "plan")?.plans.find((p) => p.name === variant)?.lines ?? [];
      for (const kept of keep) {
        let kr: [number, number] | null = null;
        if (kept.at) {
          const eff = placeAt(tl, kept.at, kept.anchor);
          kr = rangeOf(eff.from, eff.to);
        } else {
          const v2 = tl.tracks.V2.items.find((it) => it.src === `card-${kept.id}`);
          if (v2) kr = [v2.rec, v2.rec + v2.len];
          else {
            const line = planLines.find((l) => l.take.first === kept.first && l.take.last === kept.last)?.line;
            const w = line ? cardWindow(tl, line, kept.whole) : null;
            if (w) kr = [w.rec, w.rec + w.len];
          }
        }
        if (!kr) continue;
        for (const a of asked) {
          if (overlaps(rangeOf(a.from, a.to), kr)) {
            return bad(`The card “${a.text}” (${a.from}–${a.to} s) overlaps kept card “${kept.text}” (${(kr[0] / tl.fps).toFixed(2)}–${(kr[1] / tl.fps).toFixed(2)} s)`);
          }
        }
      }
    }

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
      kept: keepDrawn,
      drawn: keepDrawn,
      ...(same?.placed
        ? { placed: same.placed.filter((cid) => keepDrawn.includes(cid)) }
        : same?.done
          ? { placed: keepDrawn }
          : {}),
      liked: (same?.liked ?? []).filter((cid) => keepDrawn.includes(cid)),
      notes: e.feedback?.length ?? 0,
      notesKey: notesKeyOf(e.feedback),
      width: w,
      height: h,
      fps: Math.min(tl.fps, MAX_FPS),
      go: true,
    });
    if (render) enqueueJob(db, e.workspaceId, vid, "cards", user, true, "edit_jobs");
    return c.json({ ...viewOf(e), ...(render ? {} : { staged: true }) });
  });
});

/** Make cards again: what the version had goes, the B-roll is laid again (a cutaway a card had covered comes back) and the cards are made from nothing. */
cardsApp.post("/:id/cards/:variant/again", async (c) => {
  const { id, variant } = c.req.param();
  const user = c.get("user").username;
  return withVersionLock(`${id}:${variant}`, async () => {
    const e = readEdit(id);
    if (!e || !(await editRole(user, e)) || !(await seesEdit(user, e)) || !animationOf(e) || !readDraft(id, variant)) return c.json(notFound, 404);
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
    return c.json(viewOf(e));
  });
});
