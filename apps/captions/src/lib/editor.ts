import type { CameraLut } from "@contracts/camera";
import type { StepsView } from "@contracts/editor-steps";
import type { AnimationStyle, AnimationStylesView, EditingStyle, EditingStyleInput, EditingStylesView, FinishedEdit, StyleProposal } from "@contracts/editor-styles";
import type { ItemEdit } from "@contracts/edit-timeline";
import type { NleRun } from "./nle/commands";
import type { NleTimeline } from "./nle/model";
import type { CleanupReason, CleanupView, DiscardCutResult, Draft, EditorTrashList, LineTakes, TimelineSource, Edit, EditPatch, EditSlot, EditStep, EditSummary, EditVoice, EditorDefaults, FootageTarget, MadeVoice, NewEdit, NewVoice, PlansPatch, Take, VersionMark, VersionPlan, VoicesView } from "@contracts/editor";
import type { SymbolicMeta } from "@contracts/closed-manifest";
import { bodyOf } from "@/lib/body";

/** The Editor's calls to api/editor/routes.ts. */

/** `workspace`: the request works in that workspace, whatever the window is in (Settings' selector; X-CT-Workspace). */
async function send<T>(url: string, method = "GET", body?: unknown, workspace?: string | null): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(workspace ? { "X-CT-Workspace": workspace } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = (await bodyOf(r)) as T & { error?: string; code?: string };
  if (!r.ok) throw Object.assign(new Error(out.error ?? `Request failed (${r.status})`), { status: r.status, code: out.code });
  return out;
}

const base = (id: string) => `/api/editor/${id}`;

/** The person's edits, newest first; with a project, only that project's. */
export const listEdits = (projectId?: string | null) => send<EditSummary[]>(`/api/editor${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`);
/** Its timeline: the version written last, if it has one. */
export const timelineOf = (e: EditSummary) => e.newest && `/editor/${e.id}/${e.newest}`;
/** Where an edit opens from a list: a timeline cut by hand, with one version, as that timeline; any other edit, and
 *  every edit for someone who only looks (`editable` false), on its page: the versions to watch. */
export const openOf = (e: EditSummary, editable = true) => (editable && e.handMade && e.versionCount === 1 && timelineOf(e)) || `/editor/${e.id}`;
export const footageTarget = (workspace?: string) => send<FootageTarget>("/api/editor/footage-target", "GET", undefined, workspace);
export const createEdit = (e: NewEdit) => send<{ id: string }>("/api/editor", "POST", e);
/** The voices of the person's ElevenLabs account, and a voice made from text: saved in the Media Library as a take. */
export const listVoices = (search?: string, page = 0) => send<VoicesView>("/api/editor/voice" +
  (search ? "?" + new URLSearchParams({ search, page: String(page) }) : ""));
export const favoriteVoice = (choice: { id: string; name: string; favorite: boolean; notes?: string; stability?: number | null; clone_strength?: number | null }) =>
  send<Required<Pick<VoicesView, "favorites">>>("/api/editor/voice/favorite", "POST", choice);
export type VoiceReceipt = Pick<MadeVoice, "versionId" | "libraryId"> | { waiting: string; save: string };
export const makeVoice = (v: NewVoice) => send<MadeVoice | { waiting: string; save: string }>("/api/editor/voice", "POST", v);
export const savedVoice = (ref: string) => send<VoiceReceipt>(`/api/editor/voice/saved/${encodeURIComponent(ref)}`);
export const getEdit = (id: string) => send<Edit>(base(id));
/** One line's takes for the take picker, each cut as a draft cuts it. */
export const getLineTakes = (id: string, line: string) => send<LineTakes>(`${base(id)}/takes/${encodeURIComponent(line)}`);
/** The chat's editor requests for this window (api/editor/nle-bridge.ts), each handed over once, and the page's answer. */
export type NleAsk = {
  id: string;
  edit: string;
  draft: string;
  kind: "state" | "look" | "run";
  commands?: NleRun[];
  options?: Record<string, unknown>;
  resolvedSources?: Record<string, TimelineSource>;
  audioContext?: {
    speechSpans?: [number, number][];
    speechSpansS?: [number, number][];
    sourceLufs?: Record<string, number>;
  };
};
export const nlePending = (client: string) => send<{ requests: NleAsk[] }>(`/api/editor/nle/pending?client=${encodeURIComponent(client)}`);
export const nleReply = (r: { id: string; result?: unknown; error?: string }) => send<unknown>("/api/editor/nle/reply", "POST", r);
export const runEdit = (id: string, from?: EditStep) => send<Edit>(`${base(id)}/run`, "POST", from ? { from } : {});
export const retryJob = (id: string, jobId: number) => send<Edit>(`${base(id)}/jobs/${jobId}/retry`, "POST");
/** The go on what waits for it (a held pass, a cards look sheet); `note` on a look sheet makes the cards again with it. */
export const goJob = (id: string, jobId: number, note?: string) => send<Edit>(`${base(id)}/jobs/${jobId}/go`, "POST", note ? { note } : {});
/** A waiting look sheet's picture: `at` (EditJob.sheet) changes with each new sheet. */
export const sheetUrl = (id: string, jobId: number, at: number) => `${base(id)}/jobs/${jobId}/sheet.jpg?c=${at}`;
/** Edit in passes: Carry on queues each version's next pass. */
export const carryOn = (id: string) => send<Edit>(`${base(id)}/pass`, "POST");
export const stopEdit = (id: string) => send<Edit>(`${base(id)}/stop`, "POST");
export const deleteEdit = (id: string) => send<{ ok: true }>(base(id), "DELETE");
export const patchEdit = (id: string, body: EditPatch) => send<Edit>(base(id), "PATCH", body);
/** The defaults of a workspace: `workspace`, else the one the window is in. */
export const getEditorDefaults = (workspace?: string | null) => send<EditorDefaults>("/api/editor/defaults", "GET", undefined, workspace);
/** Sets one slot's default there to an item, or back to the pack's or built-in one with null. */
export const setEditorDefault = (slot: EditSlot, id: string | null, workspace?: string | null) => send<EditorDefaults>(`/api/editor/defaults/${slot}`, "PUT", { id }, workspace);
/** Settings → AI Editor: the post-processing steps (contracts/editor-steps.ts). */
export const getEditSteps = () => send<StepsView>("/api/edit-steps");
export const setEditStep = (id: string, change: { use?: boolean; values?: Record<string, string> }) => send<StepsView>(`/api/edit-steps/${id}`, "PUT", change);
/** Puts a step that comes with the app into the plug-ins folder; the Mac app's own alert then switches it on. */
export const addEditStep = (folder: string) => send<{ folder: string }>(`/api/edit-steps/add/${encodeURIComponent(folder)}`, "POST");
/** The LUTs added under Colour, the window's workspace's (api/editor/luts.ts). */
export const listLuts = () => send<CameraLut[]>("/api/edit-steps/luts");
export const renameLut = (id: string, name: string) => send<CameraLut[]>(`/api/edit-steps/luts/${id}`, "PUT", { name });
export const deleteLut = (id: string) => send<CameraLut[]>(`/api/edit-steps/luts/${id}`, "DELETE");
export const addCameraProfileLut = (profile: string) => send<CameraLut[]>(`/api/edit-steps/luts/profiles/${encodeURIComponent(profile)}`, "POST");
export async function addLut(file: File): Promise<CameraLut[]> {
  const form = new FormData();
  form.append("file", file);
  const r = await fetch("/api/edit-steps/luts", { method: "POST", body: form });
  const out = (await bodyOf(r)) as CameraLut[] & { error?: string };
  if (!r.ok) throw new Error(out.error ?? `Request failed (${r.status})`);
  return out;
}
/** The person's editing styles (contracts/editor-styles.ts). `fromEdit` copies an edit's choices into a new one. */
export const listStyles = () => send<EditingStylesView>("/api/editor/styles");
/** `first`: New edit's "How do you like to work?" made it (it becomes the one New edit opens on, and that screen is answered). */
export const createStyle = (body: (EditingStyleInput & { first?: true }) | { fromEdit: string; name: string }) => send<EditingStyle>("/api/editor/styles", "POST", body);
export const updateStyle = (id: string, body: EditingStyleInput) => send<EditingStyle>(`/api/editor/styles/${id}`, "PUT", body);
export const markStylesAsked = () => send<{ ok: true }>("/api/editor/styles/asked", "POST");
export const deleteStyle = (id: string) => send<{ ok: true }>(`/api/editor/styles/${id}`, "DELETE");
/** The style New edit opens on in this workspace, or null for none set. */
export const setDefaultStyle = (id: string | null) => send<{ ok: true }>("/api/editor/styles/default", "PUT", { id });
/** The AI reads stills the person picked, or their finished edits, and proposes a style; nothing is a style until keepProposal. */
export async function proposeStyle(from: File[] | "finished"): Promise<StyleProposal> {
  if (from === "finished") return send<StyleProposal>("/api/editor/styles/propose", "POST", { finished: true });
  const form = new FormData();
  for (const f of from) form.append("file", f);
  const r = await fetch("/api/editor/styles/propose", { method: "POST", body: form });
  const out = (await bodyOf(r)) as StyleProposal & { error?: string };
  if (!r.ok) throw new Error(out.error ?? `Request failed (${r.status})`);
  return out;
}
export const proposalStillUrl = (id: string, n: number) => `/api/editor/styles/proposals/${id}/stills/${n}`;
export const keepProposal = (id: string, body: EditingStyleInput & { animationBrief?: string | null }) => send<EditingStyle>(`/api/editor/styles/proposals/${id}/keep`, "POST", body);
export const dismissProposal = (id: string) => send<{ ok: true }>(`/api/editor/styles/proposals/${id}`, "DELETE");
/**
 * The person's animation styles, and their carousel styles for the Designer (contracts/editor-styles.ts): each a name,
 * a brief and pictures, kept alike at two places.
 */
export type StyleKind = "animation" | "carousel";
const stylesAt = (kind: StyleKind, base?: string) => base ?? (kind === "carousel" ? "/api/designs/styles" : "/api/editor/animation-styles");
export const listAnimationStyles = (kind: StyleKind = "animation", base?: string) => send<AnimationStylesView>(stylesAt(kind, base));
export const createAnimationStyle = (body: { name: string; brief: string }, kind: StyleKind = "animation", base?: string) => send<AnimationStyle>(stylesAt(kind, base), "POST", body);
export const updateAnimationStyle = (id: string, body: { name?: string; brief?: string }, kind: StyleKind = "animation", base?: string) => send<AnimationStyle>(`${stylesAt(kind, base)}/${id}`, "PUT", body);
/** An earlier brief of the style (AnimationStyle.earlier, by when it was replaced) as its brief again. */
export const restoreStyleBrief = (id: string, at: number, kind: StyleKind = "animation", base?: string) => send<AnimationStyle>(`${stylesAt(kind, base)}/${id}/restore`, "POST", { at });
export const deleteAnimationStyle = (id: string, kind: StyleKind = "animation", base?: string) => send<{ ok: true }>(`${stylesAt(kind, base)}/${id}`, "DELETE");
export const stylePictureUrl = (id: string, pictureId: string, kind: StyleKind = "animation", base?: string) => `${stylesAt(kind, base)}/${id}/pictures/${pictureId}`;
export const stylePreviewUrl = (id: string, rev: number, kind: StyleKind = "animation", base?: string) => `${stylesAt(kind, base)}/${id}/preview?rev=${rev}`;
export const removeStylePicture = (id: string, pictureId: string, kind: StyleKind = "animation", base?: string) => send<AnimationStyle>(stylePictureUrl(id, pictureId, kind, base), "DELETE");
/** Adds pictures to a style, each as an inspiration. */
export async function addStylePictures(id: string, files: File[], kind: StyleKind = "animation", made = false, base?: string): Promise<AnimationStyle> {
  const form = new FormData();
  for (const f of files) form.append("file", f);
  if (made) form.append("made", "1");
  const r = await fetch(`${stylesAt(kind, base)}/${id}/pictures`, { method: "POST", body: form });
  const out = (await bodyOf(r)) as AnimationStyle & { error?: string };
  if (!r.ok) throw new Error(out.error ?? `Request failed (${r.status})`);
  return out;
}
/** The edits finished in a style, newest first, and × on one (it never counts for a style again). */
export const listFinished = (styleId: string) => send<FinishedEdit[]>(`/api/editor/styles/${styleId}/finished`);
export const removeFinished = (styleId: string, editId: string) => send<{ ok: true }>(`/api/editor/styles/${styleId}/finished/${editId}`, "DELETE");
export const removeLearned = (styleId: string, editId: string) => send<{ ok: true }>(`/api/editor/styles/${styleId}/learned/${editId}`, "DELETE");
export const setEyeline = (id: string, versionId: string, y: number) => send<Edit>(`${base(id)}/eyeline/${versionId}`, "PUT", { y });
export const putLines = (id: string, body: PlansPatch) => send<Edit>(`${base(id)}/lines`, "PUT", body);
export const reviewDraft = (id: string, name: string) => send<Edit>(`${base(id)}/drafts/${name}/review`, "POST");
/** Review's timeline edits on version `n` of the draft's Review video, cut into the draft: its next version is made from them. */
export const makeCut = (id: string, name: string, body: { asset: string; n: number; edits: ItemEdit[] }) => send<Edit>(`${base(id)}/drafts/${name}/cut`, "POST", body);
/** Save on the timeline page: the editor's whole timeline kept as the same version, then rendered and filed in Review. */
export const saveTimeline = (id: string, name: string, timeline: NleTimeline) => send<Edit>(`${base(id)}/drafts/${encodeURIComponent(name)}/timeline`, "PUT", { timeline });
/** A Media Library clip as the editor lays it on the edit's timeline: its source and whether it has sound. */
export const clipSource = (id: string, clip: string) => send<{ source: TimelineSource; sound: boolean }>(`${base(id)}/clips/${encodeURIComponent(clip)}`);
/** An edit's clips whose proxy is on its way (`pending`; `light`: those of them whose original plays meanwhile) or could not be made (`failed`, from a check). */
/** `proxied`: the server plays the clip's proxy, not its original (none from a server older than this). */
export type EditProxies = { pending: string[]; light?: string[]; failed?: string[]; proxied?: string[]; playable?: string[] };
/** Queues a proxy for each clip of this edit that plays slowly as it is (heavy, one the page can't play, or with keyframes far apart); `check` queues nothing, `retry` tries failed ones again. */
export const ensureEditProxies = (editId: string, versions?: string[], opts?: { check?: boolean; retry?: boolean }) =>
  send<EditProxies>(`${base(editId)}/proxies`, "POST", { ...(versions ? { versions } : {}), ...(opts?.check ? { check: true } : {}), ...(opts?.retry ? { retry: true } : {}) });
/** The same check for someone who may only read the edit: nothing is queued. */
export const editProxies = (editId: string, draft: string) => send<EditProxies>(`${base(editId)}/proxies?draft=${encodeURIComponent(draft)}`);
export type EditorDraft = Draft & { symbolic?: SymbolicMeta; rev?: number };
export const editInsight = (id: string, name: string) =>
  send<import("@contracts/edit-insight").EditInsight>(base(id) + "/drafts/" + encodeURIComponent(name) + "/insight");
export const saveEditingNotes = (id: string, before: string, text: string) =>
  send(base(id) + "/editing-preferences", "PUT", { before, text });
export const checkDraft = (edit: string, version: string) =>
  send<{ evidence: import("@contracts/edit-insight").RenderEvidence; saved: boolean }>(
    "/api/editor/render-check", "POST", { edit, version, summaryOnly: true });
export const getDraft = (id: string, name: string) => send<EditorDraft>(`${base(id)}/drafts/${encodeURIComponent(name)}`);
/** The version's timeline as a new version (no AI); its preview is made. */
export const duplicateVersion = (id: string, name: string) => send<{ name: string }>(`${base(id)}/drafts/${name}/duplicate`, "POST");
/** The person's cut by hand back as the draft, after a run or a revise took its place (Draft.handCut). */
export const restoreCut = (id: string, name: string) => send<Edit>(`${base(id)}/drafts/${name}/restore`, "POST");
/** Rename ({ label }, "" clears) or delete ({ trashed: true }; false is its Undo) a version. */
export const markVersion = (id: string, name: string, change: { label: string } | { trashed: boolean }) => send<Record<string, VersionMark>>(`${base(id)}/versions/${name}`, "PATCH", change);
/** An edit with one timeline (empty, or with `sources` laid end to end on it). */
/** `skipped`: how many of `sources` are not on the timeline (not read yet, or no video or sound). */
export const createEmpty = (body: { name?: string; sources?: string[]; sourceNames?: string[]; shape?: "wide" | "tall" | "square"; complete?: boolean; firstAttempt?: string }) => send<{ id: string; draft: string; skipped?: number }>("/api/editor/empty", "POST", body);
export const restoreEdit = (id: string) => send<{ ok: true }>(`${base(id)}/restore`, "POST");
/** A version's cards (contracts/editor.ts): a card's still, the 👍 that keeps it in the animation style, and making them again. */
export const cardStillUrl = (id: string, variant: string, card: string) => `${base(id)}/cards/${variant}/${card}/still`;
export const likeCard = (id: string, variant: string, card: string) => send<Edit>(`${base(id)}/cards/${variant}/${card}/like`, "POST");
export const makeCardsAgain = (id: string, variant: string) => send<Edit>(`${base(id)}/cards/${variant}/again`, "POST");
export const exportUrl = (id: string, name: string, format: "otio" | "fcpxml" | "xml" | "edl" | "zip") => `${base(id)}/drafts/${name}/export?format=${format}`;
/** A timeline file changed in another editing app, as the draft's next version (api/editor/sent-back.ts). */
export const sendBack = (id: string, name: string, file: string, text: string) => send<Edit>(`${base(id)}/drafts/${name}/sent-back`, "POST", { file, text });
/** The open comments on the draft's newest Review version, each answered and the ones it changed resolved (api/editor/revise.ts). */
export const reviseDraft = (id: string, name: string) => send<Edit & { chatId?: string; revisedBy?: "chat" | "step" }>(`${base(id)}/drafts/${name}/revise`, "POST");

/** The PUT lines body that gives line `index` of `version` the take `take`, the rest of its lines as they are. */
export function swapTake(plan: VersionPlan, index: number, take: Pick<Take, "first" | "last">): PlansPatch {
  return {
    plans: [
      {
        name: plan.name,
        lines: plan.lines.map((l, i) => ({ line: l.line, take: i === index ? { first: take.first, last: take.last } : { first: l.take.first, last: l.take.last } })),
      },
    ],
  };
}

/** Keeps a preview's voice mix for its edit: the next draft is cut again with it (a voice job). */
export const saveVoiceMix = (id: string, name: string, mix: Record<string, number>, voice: string) =>
  send<{ voice: EditVoice }>(
    `${base(id)}/drafts/${encodeURIComponent(name)}/voice`, "POST", { mix, voice });

/** Workspace edits categorized for cleanup with disk sizes, plus Editor trash totals. */
export const getEditorCleanup = (projectId?: string | null) =>
  send<CleanupView>(`/api/editor/cleanup${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`);
export const runEditorCleanup = (body: { ids: string[]; withReview?: boolean; permanent?: boolean }) =>
  send<{ ok: true; removed: number; reviewRemoved: number; permanent: boolean; trashedEditIds: string[]; trashedReviewIds: string[] }>("/api/editor/cleanup", "POST", body);
export const listEditorTrash = (projectId?: string | null) =>
  send<EditorTrashList>(`/api/editor/trash${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`);
export const deleteEditForever = (id: string) => send<{ ok: true }>(`/api/editor/trash/${encodeURIComponent(id)}`, "DELETE");
export const emptyEditorTrash = (projectId?: string | null) =>
  send<{ ok: true; purged: number }>(`/api/editor/trash${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`, "DELETE");
export const discardEditCut = (id: string, variant?: string) =>
  send<DiscardCutResult>(`${base(id)}/discard`, "POST", variant ? { variant } : {});

export const CLEANUP_REASON_LABEL: Record<CleanupReason, string> = {
  rejected: "Rejected",
  failed: "Failed",
  stopped: "Stopped",
  no_draft: "No draft",
  draft: "Draft",
  review: "In review",
  approved: "Approved",
};

export const CLEANUP_REASON_TONE: Record<CleanupReason, string> = {
  rejected: "bg-rose-500/10 text-rose-600 dark:text-rose-400",
  failed: "bg-red-500/10 text-red-600 dark:text-red-400",
  stopped: "bg-zinc-500/15 text-zinc-500",
  no_draft: "bg-zinc-500/15 text-zinc-500",
  draft: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  review: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  approved: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
};

