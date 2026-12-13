/**
 * Item 4C: the server side of a computer's AI calls and server reads, run as the held job's account. Whatever the
 * computer sends picks no account, provider or edit: those come from the job row, read again here at every call.
 */
import { EFFORTS, type Effort, type JobId } from "../../contracts/providers";
import type { PackSlot } from "../../contracts/packs";
import { aiErrorJson, aiFor, aiScope, completeWithFallback } from "../ai-complete";
import { completeVisionWithFallback, type VisionImage } from "../ai-vision";
import { packInstructions } from "../lib/packs";
import { EDIT_FORMATS } from "../../contracts/editor-policy";
import { skillText, videoCut } from "../lib/skills";
import { CONTEXT_MAX, footageProfile } from "../lib/workshop/context";
import { libraryDb } from "../library/db";
import { whoFor } from "../library/describe";
import { wordsOf } from "../library/transcribe";
import type { JobRow } from "../library/jobs";
import { workspaceSetup } from "../editor/plan";
import { editRole, gradeOf, ownerOf, readEdit, seesEdit, type EditMeta } from "../editor/store";
import { finishedProfile, styleBlock } from "../editor/styles";
import { analyzeGate } from "../editor/analyze";
import { indexGate } from "../editor/index";
import { finishedBlock } from "../editor/finished";
import { brollReplacementCandidates } from "../editor/talking-fix";
import { gates } from "./place";

// the gates a claim runs on the server for a computer's step; their output is its pkg.gate (on-computer.ts gateOf)
gates.analyze = (ctx) => analyzeGate(ctx);
gates.script = (ctx) => indexGate(ctx.edit, ctx.signal);
// critique reads the index the same way (shownStretches: what each shot of the cut shows)
gates.critique = (ctx) => indexGate(ctx.edit, ctx.signal);

/** A call the job may not make: not its account's edit, or a read that isn't on the list. */
export class Refused extends Error {}

/**
 * The job's edit, while its account still sees it (store.ts editRole) and every clip it uses (seesEdit: a teammate a
 * library policy refuses one clip mid-step is stopped here, AI calls and reads alike), and whose job it is.
 */
async function heldEdit(job: JobRow): Promise<{ edit: EditMeta; actor: string }> {
  const vid = job.version_id ?? "";
  const cut = vid.indexOf(":");
  const edit = cut > 0 ? readEdit(vid.slice(0, cut)) : null;
  if (!job.actor || !edit || !(await editRole(job.actor, edit)) || !(await seesEdit(job.actor, edit))) throw new Refused("Not this account's edit");
  return { edit, actor: job.actor };
}

/** The asker's own AI for the step, resolved here: the computer only names which use (the AI Editor's or the Analyzer's). */
const useOf = (job: unknown): JobId => (job === "analyzer" || job === "library" ? job : "editor");
const labelOf = (label: unknown) => (typeof label === "string" && label ? label.slice(0, 80) : "Editor");
const routeFor = (actor: string, label = "Editor", own?: EditMeta["ai"]) => aiFor(whoFor(actor), "editor", label, own);

const effortOf = (e: unknown): Effort | undefined => (typeof e === "string" && (EFFORTS as readonly string[]).includes(e) ? (e as Effort) : undefined);

/**
 * One AI call of a computer's step: `{ system, user, job?, label?, retries?, images?, background?, maxEffort? }`. The
 * text comes back unparsed (`{ text, provider, mac }`, the computer parses), or the error it threw (`{ error }`,
 * ai-complete.ts aiErrorJson), a refusal too (the job's account no longer sees the edit): the route sends it as is.
 */
export async function serveAi(job: JobRow, body: unknown, signal?: AbortSignal): Promise<unknown> {
  try {
    const { edit, actor } = await heldEdit(job);
    const b = (body ?? {}) as Record<string, unknown>;
    if (typeof b.system !== "string" || typeof b.user !== "string") throw new Refused("An AI call needs its text");
    const use = useOf(b.job);
    const label = labelOf(b.label);
    const maxEffort = effortOf(b.maxEffort);
    if (b.images !== undefined) {
      const images = Array.isArray(b.images) ? b.images.filter((i): i is VisionImage => typeof (i as VisionImage)?.jpegBase64 === "string") : [];
      const r = await completeVisionWithFallback(b.system, b.user, images, signal, (t) => t, whoFor(actor), {
        label,
        job: use,
        ...(edit.ai ? { ai: edit.ai } : {}),
        ...(b.background === true ? { background: true } : {}),
        ...(maxEffort ? { maxEffort } : {}),
      });
      return { text: r.value, provider: r.provider, mac: r.provider !== "anthropic" };
    }
    const route = aiFor(whoFor(actor), use, label, edit.ai, maxEffort ? { maxEffort } : undefined);
    const retries = typeof b.retries === "number" ? Math.max(0, Math.min(2, Math.floor(b.retries))) : 0;
    const text = await completeWithFallback(b.system, b.user, signal, (t) => t, { ...route, ...(retries ? { retries } : {}) });
    const provider = route.only?.[0] ?? "anthropic";
    return { text, provider, mac: provider === "mac" };
  } catch (e) {
    return { error: aiErrorJson(e) };
  }
}

const str = (x: unknown): string | null => (typeof x === "string" ? x : null);

/** The reads a computer's step may ask for, each bound to the held job's account and edit; the args are plain extras. */
const CALLS: Record<string, (h: { edit: EditMeta; actor: string }, args: unknown[]) => Promise<unknown>> = {
  workspaceSetup: ({ edit }, [max]) => workspaceSetup(edit, typeof max === "number" ? Math.max(0, Math.min(CONTEXT_MAX, max)) : CONTEXT_MAX),
  footageProfile: ({ edit }) => footageProfile(edit.projectId),
  styleBlock: ({ edit }) => styleBlock(edit.style, edit),
  finishedProfile: ({ edit }) => finishedProfile(ownerOf(edit), edit.projectId ?? ""),
  finishedBlock: ({ edit }) => finishedBlock(edit),
  // the edit's own workspace or none; a slot of the AI Editor's only
  packInstructions: ({ edit, actor }, [slot, projectId, tools]) => {
    if (typeof slot !== "string" || !slot.startsWith("editor.")) throw new Refused("Not an Editor slot");
    return packInstructions(actor, slot as PackSlot, str(projectId) === edit.projectId ? edit.projectId : null, { ai: routeFor(actor, "Editor", edit.ai), ...(tools === true ? { tools: true } : {}) });
  },
  videoCut: ({ actor }, [value]) => {
    const format = EDIT_FORMATS.find(f => f === value);
    if (!format) throw new Refused("Unknown video format");
    return videoCut(actor, format);
  },
  skillText: ({ edit, actor }, [ids, projectId, tools]) => {
    const names = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
    return skillText(ownerOf(edit), names, str(projectId) === edit.projectId ? edit.projectId : null, tools === null ? undefined : { ai: routeFor(actor, "Editor", edit.ai), ...(tools === true ? { tools: true } : {}) });
  },
  // the transcripts of the edit's own takes, for the look's word checks (critique.ts)
  editorWords: async ({ edit }) => Object.fromEntries(edit.sources.map((id) => [id, wordsOf(libraryDb(), id) ?? []])),
  // ranked B-roll replacement candidates for round-1 talking-head/cover self-fixes (talking-fix.ts)
  brollReplacements: ({ edit, actor }, [cover, excludeIds, queries, vertical]) =>
    brollReplacementCandidates(
      edit,
      actor,
      cover === true,
      Array.isArray(excludeIds) ? excludeIds.filter((x): x is string => typeof x === "string") : [],
      Array.isArray(queries) ? queries.filter((x): x is string => typeof x === "string").slice(0, 20) : [],
      vertical === true,
    ),
  // an object, never null: the route's body is the answer
  grade: async ({ edit }) => ({ cdl: await gradeOf(ownerOf(edit), edit.bundle) }),
};

/** A named server read (an allow-list: workspace context, styles, packs, skills, grade); unknown names are refused. */
export async function serveCall(job: JobRow, fn: string, args: unknown[]): Promise<unknown> {
  const read = Object.hasOwn(CALLS, fn) ? CALLS[fn] : undefined;
  if (!read) throw new Refused(`No such read: ${fn}`);
  const h = await heldEdit(job);
  const run = () => read(h, Array.isArray(args) ? args : []);
  return h.edit.ai ? aiScope.run(h.edit.ai, run) : run();
}
