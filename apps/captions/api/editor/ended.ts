import type { AssistantMedia } from "../../contracts/assistant";
import type { Timeline } from "../../contracts/editor";
import { CARDS_DRAW_KIND } from "../../contracts/devices";
import { draftName } from "../../contracts/editor";
import { canStartEditTurn, isAdminHere, workEnded } from "../assistant";
import { libraryDb } from "../library/db";
import { emitEvent } from "../lib/events";
import { checkWork } from "../lib/work-checks";
import type { JobRow } from "../library/jobs";
import { cardsMissNote } from "./chat";
import { nextPass, PASS_WORD } from "./passes";
import { deadAirSaid, saidOf, saidWords } from "./preview";
import { plainWhy, readDraft, readEdit, readFiled, readStep, type EditMeta } from "./store";

/**
 * An edit's run has ended, for the chat it was started from. The worker calls runEnded each time a step moves
 * (worker.ts `moved`): when that step is over and nothing of the edit is queued or running, the edit's running cards
 * get their end and the chat says so once (workEnded says nothing when no card was running, so an edit started on its
 * own page tells nobody). A step that will be tried again is still queued, so only a failure for good ends a run.
 */

/** Several versions ready at once: "Draft 2 of “X”" when they are all that draft; each version is its own Review video with its own numbering, so mixed drafts name none. */
const headline = (drafts: number[], name: string) => (new Set(drafts).size === 1 ? `${draftName(drafts[0]!)} of ${name}` : name);

/**
 * A draft's cut in Review, as the ready line plays it in the chat with Open in Review, Open in Editor and Approve under it (AssistantMedia
 * `cut`): no AI turn to watch it. `next`: the pass approving it starts (passes.ts), as filing named it on the version.
 */
export function cutMedia(edit: EditMeta, variant: string): AssistantMedia | null {
  const p = readStep(edit.id, "review")?.[variant];
  if (!p) return null;
  const pass = nextPass(edit, variant);
  const draft = readDraft(edit.id, variant);
  const api = `/api/review/assets/${p.assetId}/v/${p.n}`;
  return {
    id: `review:${p.assetId}:${p.n}`,
    kind: "video",
    // "Handstand basics · Draft 2", as the line says it
    title: `${edit.name} · ${cutName(edit, variant)}`,
    src: `${api}/play`,
    poster: `${api}/thumb`,
    href: `/review/${p.assetId}?v=${p.n}`,
    cut: {
      asset: p.assetId,
      n: p.n,
      editor: `/editor/${edit.id}/${variant}`,
      ...(pass ? { next: PASS_WORD[pass] } : {}),
      ...(draft?.symbolic ? { symbolic: draft.symbolic } : {}),
    },
  };
}
/**
 * A version's newest cut by its name (draftName): its Review version is the draft, and with several planned its letter
 * is the Version (a moment of a long recording goes by its title instead).
 */
/**
 * What the draft before had laid over or under the speaker (cards, cutaways, music, sound effects: every track but V1
 * and A1) that this one has no more, by name. Said with the new draft: a cut rebuilt from scratch dropped a whole
 * receipt animation and nobody was told until the user watched it.
 */
export function goneSince(before: Timeline, now: Timeline): string[] {
  const names = (tl: Timeline) =>
    new Set(
      Object.entries(tl.tracks ?? {})
        .filter(([track]) => track !== "V1" && track !== "A1")
        .flatMap(([, tr]) => (tr?.items ?? []).flatMap((i) => (i.enabled !== false && tl.sources[i.src]?.name ? [tl.sources[i.src]!.name] : []))),
    );
  const have = names(now);
  return [...names(before)].filter((n) => !have.has(n));
}

export function cutName(edit: EditMeta, variant: string): string {
  const review = readStep(edit.id, "review") ?? {};
  const n = review[variant]?.n ?? 1;
  const plans = readStep(edit.id, "plan")?.plans ?? [];
  const i = plans.findIndex((x) => x.name === variant);
  if (edit.moments) return `${plans[i]?.title ? `${plans[i]!.title} · ` : ""}${draftName(n)}`;
  if (plans.length > 1 && i >= 0) return draftName(n, String.fromCharCode(65 + i));
  return Object.keys(review).length > 1 && variant ? `${draftName(n)} · ${variant}` : draftName(n);
}

/** The cuts a line plays (workEnded keeps this many). */
const MAX_CUTS = 4;
const cutsOf = (edit: EditMeta, variants: string[]) => variants.slice(0, MAX_CUTS).flatMap((v) => cutMedia(edit, v) ?? []);

/** Background Pass-2 kinds that must never block or fail Pass-1 delivery or Review/chat cards. */
export const BACKGROUND_KINDS = new Set(["materialize"]);

type Row = Pick<JobRow, "id" | "kind" | "state" | "error"> & { version_id: string };
const bad = (r: Row) => r.state === "failed" || r.state === "needs_key";

/** Edits whose first-cut Director's pass has been claimed in-process while directorPass updates edit.json. */
const directorClaimed = new Set<string>();

export function runEnded(job: JobRow): void {
  try {
    const vid = job.version_id ?? "";
    const edit = readEdit(vid.slice(0, vid.indexOf(":")));
    if (!edit) return;
    const rows = libraryDb().prepare("SELECT id, version_id, kind, state, error FROM edit_jobs WHERE edit_id = ?").all(edit.id) as unknown as Row[];
    const variantOf = (r: Row) => r.version_id.slice(edit.id.length + 1);
    const row = rows.find((r) => r.id === job.id);
    // still going (claimed, waiting, or queued for another try), background-only (Pass 2 materialize), or stopped by the person
    if (!row || BACKGROUND_KINDS.has(row.kind) || row.state === "queued" || row.state === "running" || row.error === "Stopped") return;
    const who = job.actor || edit.createdBy;
    const recipients = who !== edit.createdBy ? [who, edit.createdBy] : [who];
    const variant = variantOf(row);
    const variantBusy = !!variant && rows.some((r) => !BACKGROUND_KINDS.has(r.kind) && (variantOf(r) === variant || variantOf(r) === "") && (r.state === "queued" || r.state === "running"));
    const directorDueNow =
      row.kind === "file" &&
      row.state === "done" &&
      !!variant &&
      !variantBusy &&
      !nextPass(edit, variant) &&
      !!edit.directorPending &&
      edit.flags?.director !== false &&
      !edit.directed &&
      !directorClaimed.has(edit.id);
    if (directorDueNow) directorClaimed.add(edit.id);
    const willDirect = directorDueNow && canStartEditTurn(edit.createdBy, edit.id, isAdminHere(edit.createdBy), { queueIfBusy: true });
    // a draft someone sent to Review: its version's card (cut:<editId>:<variant>) ends when its preview is there, whatever
    // else still runs. The line is said once per user: an older edit:<id>:review card of this version says it only when
    // that same user had no cut card do so.
    const variantCardsNote = variant ? cardsMissNote(edit, variant, cutName(edit, variant)) : undefined;
    // a stretch with no sound at all in the draft is said with it (a draft went to Review twice with 8 s of silence)
    const deadAir = variant ? deadAirSaid(readDraft(edit.id, variant)) : "";
    // and what the draft before it had that this one has no more (a rebuilt cut dropped a whole animation, unsaid)
    const at = variant ? readStep(edit.id, "review")?.[variant] : undefined;
    const [was, now] = at && at.n > 1 ? [readFiled(edit.id, at.assetId, at.n - 1), readFiled(edit.id, at.assetId, at.n)] : [null, null];
    const gone = was && now ? goneSince(was.timeline, now.timeline) : [];
    const goneNote = gone.length
      ? `Not in this draft any more: ${gone.slice(0, 6).join(", ")}${gone.length > 6 ? ` and ${gone.length - 6} more` : ""} (in Draft ${at!.n - 1}).`
      : "";
    const withIt = [deadAir, goneNote, variantCardsNote].filter(Boolean).join(" ");
    const filedEnd = {
      status: "done" as const,
      detail: willDirect ? "Director's pass" : "In Review",
      say:
        (willDirect
          ? `${cutName(edit, variant)} of “${edit.name}” is in Review — running Director's pass now to polish it against your brief.`
          : `${cutName(edit, variant)} of “${edit.name}” is in Review.`) + (withIt ? ` ${withIt}` : ""),
      ...(withIt || at?.measured ? { resumeNote: [
        withIt && `IMPORTANT — ${withIt}`,
        at?.measured && `Measured Review version ${at.n}: ${JSON.stringify(at.measured)}`,
      ].filter(Boolean).join("\n") } : {}),
      media: cutsOf(edit, [variant]),
    };
    const filedBy = new Set<string>();
    if (row.kind === "file" && row.state === "done") {
      for (const user of recipients) {
        const cutFiled = workEnded(user, `cut:${edit.id}:${variant}`, filedEnd);
        const reviewFiled = workEnded(user, `edit:${edit.id}:review:${variant}`, cutFiled ? { status: "done", detail: filedEnd.detail } : filedEnd);
        if (cutFiled || reviewFiled) filedBy.add(user);
      }
    }
    // an on-demand critique settled for this variant: complete ONLY this variant's critique card, never a blanket
    // edit:<id> prefix, and report a skipped/unchecked look as failed rather than triggering a fake "done" resume loop
    const critiqueEndedBy = new Set<string>();
    if (row.kind === "critique" && row.state === "done" && !!variant && !variantBusy) {
      const draft = readDraft(edit.id, variant);
      const skipped = draft?.unchecked || (!draft?.critique ? "Critique did not produce a verdict" : undefined);
      const skippedWhy = skipped?.replace(/^Not checked before Review(?::\s*)?/i, "").trim().slice(0, 200);
      const cut = cutsOf(edit, [variant]);
      const cutHref = cut[0]?.href;
      const critEnd = skipped
        ? {
            status: "failed" as const,
            detail: skipped.slice(0, 200),
            say: skippedWhy
              ? `Could not check ${cutName(edit, variant)} of “${edit.name}”: ${skippedWhy}.`
              : `Could not check ${cutName(edit, variant)} of “${edit.name}” — the draft is still ready in Review.`,
            error: skipped,
            ...(cutHref ? { href: cutHref } : {}),
          }
        : {
            status: "done" as const,
            detail: draft!.critique!.ok
              ? "Look passed"
              : `Found ${draft!.critique!.fails.length || 1} issue${draft!.critique!.fails.length === 1 ? "" : "s"}`,
            say: `The look at ${cutName(edit, variant)} of “${edit.name}” is done.`,
            ...(cutHref ? { href: cutHref } : {}),
            ...(draft!.critique!.ok && cut.length ? { media: cut } : {}),
          };
      for (const user of recipients) {
        if (workEnded(user, `edit:${edit.id}:${variant}:critique`, critEnd)) critiqueEndedBy.add(user);
      }
    }
    // the director's pass (chat.ts): starts (or queues behind an active turn) only after the file step finishes and no
    // queued/running jobs remain for this variant (avoiding the 409 race with editor_patch while preview/file still runs)
    if (directorDueNow) {
      void import("./chat")
        .then((m) => m.directorPass(edit, variant, willDirect))
        .catch((e) => console.warn(`[editor] director ${edit.id}: ${e}`))
        .finally(() => directorClaimed.delete(edit.id));
    }
    let end: Parameters<typeof workEnded>[2] = { status: "done", detail: willDirect ? "Director's pass" : "Done" };
    let waits: string | null = null; // the line the person's phones get, when the run left them something
    const ownFailedBy = new Set<string>(); // the version's own card ended with the failure (and said it) for that user, so that user's edit card says none
    if (bad(row)) {
      // cards-draw is a child of an active cards step (which may fix the script, fall back to server draw, or fail cards itself)
      if (row.kind === CARDS_DRAW_KIND && rows.some((r) => variantOf(r) === variant && r.kind === "cards" && (r.state === "queued" || r.state === "running"))) return;
      // the step's own line; what a program printed (an encoder's lines, a path) is never said, and goes in the person's next report only
      const why = plainWhy(row.error)?.slice(0, 200);
      const what = `“${variant ? `${edit.name} ${variant}` : edit.name}”`;
      const said = row.state === "needs_key" ? "needs setup" : "did not finish";
      end = { status: "failed", detail: why ?? "Failed", say: `${what} ${said}${why ? `: ${why}` : "."}`, ...(row.error ? { error: row.error } : {}) };
      waits = `${said[0]!.toUpperCase()}${said.slice(1)}${why ? `: ${why}` : ""}`;
      // a version's own job failed for good (or a whole-edit job failed while cut cards were running): end those cut/critique cards now
      const cutId = variant ? `cut:${edit.id}:${variant}` : `cut:${edit.id}`;
      for (const user of recipients) {
        const cutFailed = workEnded(user, cutId, end);
        const critFailed = variant
          ? workEnded(user, `edit:${edit.id}:${variant}:critique`, cutFailed ? { status: end.status, detail: end.detail, error: end.error } : end)
          : false;
        if (cutFailed || critFailed) ownFailedBy.add(user);
      }
    }
    if (rows.some((r) => !BACKGROUND_KINDS.has(r.kind) && (r.state === "queued" || r.state === "running"))) return;
    if (!bad(row) && row.kind === "file") {
      // ready = a planned version whose preview is filed and none of whose own steps failed (a file step done before a
      // step above it failed is from an earlier run)
      const planned = (readStep(edit.id, "plan")?.plans ?? []).map((p) => p.name);
      const ready = planned.filter((v) => rows.some((r) => variantOf(r) === v && r.kind === "file" && r.state === "done") && !rows.some((r) => !BACKGROUND_KINDS.has(r.kind) && variantOf(r) === v && bad(r)));
      const n = ready.length;
      // what the look before Review left on each, in words (only the chat says it)
      const left = ready.map((v) => {
        const d = readDraft(edit.id, v);
        const w = [d ? saidWords(saidOf(d)) : "", cardsMissNote(edit, v, cutName(edit, v)) ?? ""].filter(Boolean).join(" ");
        return w && n > 1 ? `${cutName(edit, v)}: ${w}` : w;
      }).filter(Boolean).join(" ");
      const all = planned.length;
      const name = `“${edit.name}”`;
      // Don't send a premature "Ready for review" phone ping while Director's pass is actively polishing a single-version Draft 1
      if (n && !(willDirect && n === 1)) waits = n === all ? "Ready for review" : `${n} of ${all} versions ready for review`;
      if (n) {
        const baseSay =
          n < all
            ? `${n} of ${all} versions of ${name} ${n === 1 ? "is" : "are"} ready.`
            : n === 1
              ? willDirect
                ? `${cutName(edit, ready[0]!)} of ${name} is in Review — running Director's pass now to polish it against your brief.`
                : `${cutName(edit, ready[0]!)} of ${name} is ready.`
              : willDirect
                ? `${headline(ready.map((v) => readStep(edit.id, "review")?.[v]?.n ?? 1), name)} is ready in ${n} versions — running Director's pass on ${cutName(edit, variant)} now.`
                : `${headline(ready.map((v) => readStep(edit.id, "review")?.[v]?.n ?? 1), name)} is ready in ${n} versions.`;
        end = {
          status: "done",
          detail: willDirect ? "Director's pass" : n === all ? "Done" : `${n} of ${all} versions done`,
          say: baseSay + (left ? ` ${left}` : "") + (n > MAX_CUTS ? ` The chat shows ${MAX_CUTS}; the other ${n - MAX_CUTS} are in Review.` : ""),
          media: cutsOf(edit, ready),
          redone: n === all,
        };
      }
    }
    // the person's phones hear of a run that failed or left cuts in Review, wherever it was started
    if (waits) emitEvent("waiting", { owner: who, kind: end.status === "failed" ? "failed" : "review", title: edit.name ?? "Edit", headline: waits, path: `/editor/${edit.id}`, ...(edit.projectId ? { workspace: edit.projectId } : {}) });
    // said already for the draft that went to Review or finished critique: the remaining whole-edit cards end without a second line (tracked per user)
    for (const user of recipients) {
      workEnded(
        user,
        `edit:${edit.id}`,
        filedBy.has(user) || ownFailedBy.has(user) || critiqueEndedBy.has(user) ? { status: end.status, detail: end.detail, redone: end.redone } : end,
      );
    }
    emitEvent("editor.changed", { edit: edit.id });
  } catch (e) {
    console.error("[editor] ending:", e);
  }
}

/** Stop (the person's own press, or the edit going to the trash): the edit's cards end, and nothing is said. */
export function editStopped(editId: string): void {
  const edit = readEdit(editId);
  if (edit) {
    const actors = new Set<string>([edit.createdBy]);
    const rows = libraryDb().prepare("SELECT DISTINCT actor FROM edit_jobs WHERE edit_id = ? AND actor IS NOT NULL").all(editId) as { actor: string }[];
    for (const r of rows) if (r.actor) actors.add(r.actor);
    for (const who of actors) {
      workEnded(who, `edit:${editId}`, { status: "stopped", detail: "Stopped" });
      // every version's card (cut:<editId>:<variant>) too
      workEnded(who, `cut:${editId}`, { status: "stopped", detail: "Stopped" });
    }
  }
  emitEvent("editor.changed", { edit: editId });
}

type CheckRow = Row & { started_at: number | null; done_at: number | null };
const rowTime = (r: CheckRow) => r.done_at ?? r.started_at ?? 0;
const newerThan = (a: CheckRow, b: CheckRow) => {
  const ta = rowTime(a);
  const tb = rowTime(b);
  if (ta && tb && ta !== tb) return ta > tb;
  return a.id > b.id;
};
const activeRows = (editId: string, rows: CheckRow[]) => {
  const variantOf = (r: CheckRow) => r.version_id.slice(editId.length + 1);
  const superseded = (r: CheckRow) => {
    const v = variantOf(r);
    return rows.some((f) => f.kind === "file" && f.state === "done" && (!v || variantOf(f) === v) && newerThan(f, r));
  };
  return rows.filter((r) => !(bad(r) && superseded(r)));
};

// an edit's cards run while a step of it is queued or running (assistant.ts sweepWork). An edit this store doesn't
// have is another editor's (a plug-in's own AI Editor answers for its edits).
checkWork("edit", (id) => {
  const parts = id.split(":");
  const edit = readEdit(parts[1] ?? "");
  if (!edit) return undefined;
  const rows = (
    libraryDb().prepare("SELECT id, version_id, kind, state, error, started_at, done_at FROM edit_jobs WHERE edit_id = ?").all(edit.id) as unknown as CheckRow[]
  ).filter((r) => !BACKGROUND_KINDS.has(r.kind));
  if (parts[3] === "critique" && parts[2]) {
    const variant = parts[2];
    const relevant = rows.filter((r) => {
      const v = r.version_id.slice(edit.id.length + 1);
      return v === variant || v === "";
    });
    if (relevant.some((r) => r.state === "queued" || r.state === "running")) return null;
    if (edit.trashedAt) return { status: "stopped", detail: "Stopped" };
    const active = activeRows(edit.id, relevant);
    if (active.some((r) => r.error === "Stopped")) return { status: "stopped", detail: "Stopped" };
    const failed = active.find(bad);
    if (failed) return { status: "failed", detail: plainWhy(failed.error)?.slice(0, 200) ?? "Failed" };
    const draft = readDraft(edit.id, variant);
    if (draft?.unchecked) return { status: "failed", detail: draft.unchecked.slice(0, 200) };
    return { status: "done", detail: "Done" };
  }
  if (rows.some((r) => r.state === "queued" || r.state === "running")) return null;
  if (edit.trashedAt) return { status: "stopped", detail: "Stopped" };
  const active = activeRows(edit.id, rows);
  if (active.some((r) => r.error === "Stopped")) return { status: "stopped", detail: "Stopped" };
  const failed = active.find(bad);
  return failed ? { status: "failed", detail: plainWhy(failed.error)?.slice(0, 200) ?? "Failed" } : { status: "done", detail: "Done" };
});
checkWork("cut", (id) => {
  const parts = id.split(":");
  const edit = readEdit(parts[1] ?? "");
  if (!edit) return undefined;
  const variant = parts[2] ?? "";
  const rows = (
    libraryDb().prepare("SELECT id, version_id, kind, state, error, started_at, done_at FROM edit_jobs WHERE edit_id = ?").all(edit.id) as unknown as CheckRow[]
  ).filter((r) => !BACKGROUND_KINDS.has(r.kind));
  const relevant = variant
    ? rows.filter((r) => {
        const v = r.version_id.slice(edit.id.length + 1);
        return v === variant || v === "";
      })
    : rows;
  if (relevant.some((r) => r.state === "queued" || r.state === "running")) return null;
  if (edit.trashedAt) return { status: "stopped", detail: "Stopped" };
  const active = activeRows(edit.id, relevant);
  if (active.some((r) => r.error === "Stopped")) return { status: "stopped", detail: "Stopped" };
  const failed = active.find(bad);
  if (failed) return { status: "failed", detail: plainWhy(failed.error)?.slice(0, 200) ?? "Failed" };
  return { status: "done", detail: variant && readStep(edit.id, "review")?.[variant] ? "In Review" : "Done" };
});
