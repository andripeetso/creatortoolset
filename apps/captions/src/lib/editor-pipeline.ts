import type { Edit, EditJob } from "@contracts/editor";
import { aboutTime, gbOf } from "@/components/LibraryProcessing";

export const busyJob = (j: EditJob) => j.state === "queued" || j.state === "running";
export const isFailedJob = (j: EditJob) => (j.state === "failed" || j.state === "needs_key") && j.error !== "Stopped";
export const isStoppedJob = (j: EditJob) => j.state === "failed" && j.error === "Stopped";

export const STEP_NAME: Record<string, string> = {
  revise: "Revise from comments",
  analyze: "Analyze",
  script: "Script",
  draft: "Draft",
  preview: "Preview",
  critique: "Check the cut",
  file: "File in Review",
  broll: "B-roll",
  lookaway: "Eye contact",
  cards: "Animate",
  "cards-draw": "Render animations",
  post: "Post-processing",
  sound: "Sound",
};

export const ACTIVE_VERB: Record<string, string> = {
  analyze: "Analyzing footage",
  script: "Writing script",
  draft: "Cutting timeline",
  revise: "Revising from comments",
  broll: "Picking B-roll",
  lookaway: "Checking eye contact",
  cards: "Animating",
  "cards-draw": "Rendering animations",
  post: "Post-processing",
  sound: "Mixing sound",
  preview: "Rendering preview",
  critique: "Checking the cut",
  file: "Filing in Review",
};

export type StageKey = "analyze" | "script" | "draft" | "revise" | "broll" | "cards" | "sound" | "preview";
export type StageState = "done" | "active" | "waiting" | "failed" | "stopped" | "upcoming";
export interface PipelineStage {
  key: string;
  label: string;
  state: StageState;
}

export const STAGE_LABEL: Record<StageKey, string> = {
  analyze: "Analyze",
  script: "Script",
  draft: "Cut",
  revise: "Revise",
  broll: "B-roll",
  cards: "Animate",
  sound: "Sound",
  preview: "Preview",
};

export function stageKeyOf(kind: string): string {
  if (kind === "lookaway") return "broll";
  if (kind === "cards-draw") return "cards";
  if (kind === "post") return "sound";
  if (kind === "critique" || kind === "file") return "preview";
  return kind;
}

const KIND_ORDER: Record<string, number> = {
  analyze: 0,
  script: 1,
  draft: 2,
  broll: 3,
  lookaway: 3,
  cards: 4,
  "cards-draw": 4,
  revise: 5,
  post: 6,
  sound: 7,
  preview: 8,
  critique: 9,
  file: 9,
};

const isIncompleteState = (s: StageState) => s === "active" || s === "waiting" || s === "failed" || s === "stopped";
const isIncompleteJob = (j: EditJob) => !!j.sheet || busyJob(j) || isFailedJob(j) || isStoppedJob(j);

/**
 * Drops stale downstream rows left over from an earlier run (edit_jobs updates rows in place on reruns via
 * UNIQUE(version_id, kind)). Any non-active downstream job covered by an earlier incomplete whole-edit or same-variant
 * step is stale until that upstream step finishes and reaches it again.
 */
export function liveJobs(jobs: EditJob[]): EditJob[] {
  const blockers = jobs.filter(isIncompleteJob);
  if (!blockers.length) return jobs;
  return jobs.filter((j) => {
    if (busyJob(j) || j.sheet) return true;
    const jOrder = KIND_ORDER[j.kind];
    if (jOrder === undefined) return true;
    return !blockers.some((b) => {
      const bOrder = KIND_ORDER[b.kind];
      if (bOrder === undefined) return false;
      if (bOrder < jOrder) return !b.variant || b.variant === j.variant;
      return bOrder === jOrder && !b.variant && !!j.variant;
    });
  });
}

/**
 * Projects the user-facing stages for the edit's current run, collapsing internal sub-steps (draft fan-out, lookaway,
 * cards-draw, post/sound, preview/critique/file). Because edit_jobs updates rows in place on reruns (UNIQUE(version_id,
 * kind)), stale downstream rows from an earlier run are filtered out and any remaining downstream done stage is shown
 * as upcoming once an earlier stage is incomplete.
 */
export function editPipeline(e: Pick<Edit, "jobs" | "animation" | "style" | "moments" | "handMade" | "passes">): PipelineStage[] {
  const jobs = liveJobs(e.jobs);
  if (!jobs.length) return [];
  const hasKind = (k: string) => jobs.some((j) => stageKeyOf(j.kind) === k);
  const revisingNow = jobs.some((j) => j.kind === "revise" && (busyJob(j) || isFailedJob(j) || isStoppedJob(j)));
  const wantsCards = hasKind("cards") || (e.animation !== null && !!(e.animation || e.style?.animation) && !e.moments && !e.style?.passes);
  const wantsBroll = hasKind("broll") || (!e.moments && !e.style?.passes);
  const wantsSound = hasKind("sound") || !e.handMade;

  const keys: string[] = [];
  if (revisingNow) {
    keys.push("revise");
    if (wantsSound) keys.push("sound");
    keys.push("preview");
  } else {
    const firstKind = stageKeyOf(jobs[0]!.kind);
    if (firstKind === "analyze" || firstKind === "script" || firstKind === "draft") {
      if (firstKind === "analyze") keys.push("analyze");
      if (firstKind === "analyze" || firstKind === "script") keys.push("script");
      keys.push("draft");
      if (wantsBroll) keys.push("broll");
      if (wantsCards) keys.push("cards");
      if (wantsSound) keys.push("sound");
      keys.push("preview");
    } else if (firstKind === "broll") {
      keys.push("broll");
      if (wantsCards) keys.push("cards");
      if (wantsSound) keys.push("sound");
      keys.push("preview");
    } else if (firstKind === "cards") {
      keys.push("cards");
      if (wantsSound) keys.push("sound");
      keys.push("preview");
    } else if (firstKind === "sound") {
      keys.push("sound", "preview");
    } else if (firstKind === "preview") {
      keys.push("preview");
    } else {
      keys.push(firstKind);
    }
    for (const j of jobs) {
      const k = stageKeyOf(j.kind);
      if (k !== "revise" && !keys.includes(k)) keys.push(k);
    }
  }

  const stages: PipelineStage[] = keys.map((key) => {
    const group = jobs.filter((j) => stageKeyOf(j.kind) === key);
    let state: StageState = "upcoming";
    if (group.some((j) => !!j.sheet)) state = "waiting";
    else if (group.some(busyJob)) state = "active";
    else if (group.some(isFailedJob)) state = "failed";
    else if (group.some(isStoppedJob)) state = "stopped";
    else if (group.length > 0) state = "done";
    return { key, label: STAGE_LABEL[key as StageKey] ?? STEP_NAME[key] ?? key, state };
  });

  const firstIncomplete = stages.findIndex((s) => isIncompleteState(s.state));
  if (firstIncomplete >= 0) {
    for (let i = firstIncomplete + 1; i < stages.length; i++) {
      if (stages[i]!.state === "done") stages[i] = { ...stages[i]!, state: "upcoming" };
    }
  }
  return stages;
}

/** Primary actionable failed/needs_key job when nothing is actively running. */
export function primaryFailedJob(e: Pick<Edit, "jobs">): EditJob | undefined {
  if (e.jobs.some(busyJob)) return undefined;
  return [...liveJobs(e.jobs)].reverse().find(isFailedJob);
}

/**
 * The line beside a step: why it waits, or what it does now, led by the computer working on it with the download's bytes
 * and time left ("Mac Studio: downloading proxies, 340 MB of 1.2 GB, about 3 min left").
 */
export function stepLine(j: EditJob): string | undefined {
  const p = j.state === "running" ? j.progress : undefined;
  if (!p) return j.line;
  const bytes = p.total ? `${p.done ? gbOf(p.done) : "0 MB"} of ${gbOf(p.total)}` : "";
  const left = p.leftS != null ? `${aboutTime(p.leftS)} left` : "";
  const what = [j.line, bytes, left].filter(Boolean).join(", ");
  return what ? `${p.device}: ${what}` : p.device;
}

export interface EditLiveStatus {
  mode: "running" | "sheet";
  headline: string;
  shortCounter: string;
  focusIdx: number;
  subtitle?: string;
  stages: PipelineStage[];
  activePct: number | null;
  now?: EditJob;
  activeVersions: EditJob[];
}

/** Live run summary for an active or look-sheet-waiting edit (shared by EditRunPanel and chat work cards). Null when idle. */
export function editLiveStatus(
  e: Pick<Edit, "jobs" | "animation" | "style" | "moments" | "handMade" | "passes"> | null | undefined,
): EditLiveStatus | null {
  if (!e || !Array.isArray(e.jobs)) return null;
  const sheetJob = e.jobs.find((j) => !!j.sheet);
  const busyJobs = e.jobs.filter((j) => busyJob(j) && !j.sheet);
  if (!sheetJob && !busyJobs.length) return null;

  const stages = editPipeline(e);
  const now = busyJobs.find((j) => j.state === "running") ?? busyJobs[0];

  const activeByVersion = new Map<string, EditJob>();
  for (const j of busyJobs) {
    if (!j.variant) continue;
    const prev = activeByVersion.get(j.variant);
    if (!prev || (prev.state !== "running" && j.state === "running")) activeByVersion.set(j.variant, j);
  }
  const activeVersions = [...activeByVersion.values()];
  const multiVersion = !sheetJob && activeVersions.length > 1;

  const focusStageKey = sheetJob ? stageKeyOf(sheetJob.kind) : now ? stageKeyOf(now.kind) : null;
  const focusIdx = focusStageKey ? stages.findIndex((s) => s.key === focusStageKey) : -1;
  const focusLabel = (focusIdx >= 0 ? stages[focusIdx]!.label : undefined) ?? (focusStageKey ? STEP_NAME[focusStageKey] ?? focusStageKey : "");
  const shortCounter = stages.length > 1 && focusIdx >= 0 ? `${focusIdx + 1}/${stages.length}` : "";

  if (sheetJob) {
    return { mode: "sheet", headline: "Review look sheet", shortCounter, focusIdx, stages, activePct: null, activeVersions: [] };
  }
  if (multiVersion) {
    const runningCount = activeVersions.filter((j) => j.state === "running").length;
    const queuedCount = activeVersions.length - runningCount;
    const subtitle = [runningCount ? `${runningCount} running` : "", queuedCount ? `${queuedCount} queued` : ""].filter(Boolean).join(" · ");
    return { mode: "running", headline: `Making ${activeVersions.length} versions`, shortCounter: "", focusIdx: -1, subtitle, stages, activePct: null, now, activeVersions };
  }
  if (!now) return null;

  if (now.state === "queued") {
    return {
      mode: "running",
      // a step folded into another stage (a check of the cut under Preview) is named for itself
      headline: `${now.line ? "Waiting" : "Queued"} · ${(stageKeyOf(now.kind) !== now.kind && STEP_NAME[now.kind]) || focusLabel || STEP_NAME[now.kind] || now.kind}`,
      shortCounter,
      focusIdx,
      subtitle: stepLine(now),
      stages,
      activePct: null,
      now,
      activeVersions,
    };
  }
  const activePct = now.progress?.total ? Math.min(100, Math.max(6, Math.round(((now.progress.done ?? 0) / now.progress.total) * 100))) : null;
  return {
    mode: "running",
    headline: ACTIVE_VERB[now.kind] ?? STEP_NAME[now.kind] ?? now.kind,
    shortCounter,
    focusIdx,
    subtitle: stepLine(now),
    stages,
    activePct,
    now,
    activeVersions,
  };
}
