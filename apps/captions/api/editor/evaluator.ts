import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { completeVisionWithFallback, type VisionImage } from "../ai-vision";
import { parseJsonObject } from "../lib/instagram/vision";
import { whoFor } from "../library/describe";
import { probe } from "../library/media/probe";
import { buildEditPack, packDirOf, runRenderCheck, type LocalRenderCheckResult } from "./pack";
import { readEdit } from "./store";

/**
 * Independent L2 Skeptical Evaluator for rendered videos:
 * runs in a fresh, isolated context (never sharing the builder's chat history) against the edit's brief,
 * past rejected approaches (`pack/rejected.md`), deterministic QC (`runRenderCheck`), and high-res frames.
 * Produces structured EXPECTED vs SAW findings and enforces 3 honest loop exits: pass, budget, or stall.
 */

export const EVAL_AREAS = ["brief", "originality", "craft", "pacing", "audio"] as const;
export type EvalArea = (typeof EVAL_AREAS)[number];

export interface EvaluatorFinding {
  atS?: number;
  area: EvalArea;
  expected: string;
  saw: string;
  severity: "blocker" | "minor";
}

export interface EvaluatorVerdict {
  pass: boolean;
  scores: Record<EvalArea, number>;
  findings: EvaluatorFinding[];
  summary: string;
}

export type LoopExit = "pass" | "budget" | "stall" | "continue";

/** Minimum passing score per rubric dimension (1..10). Any dimension below this fails the cut. */
export const EVAL_MIN_SCORE = 7;

/**
 * Computes the honest loop exit from round history:
 * - "pass": latest round passed
 * - "budget": reached `maxRounds`
 * - "stall": two consecutive non-passing rounds with no reduction in blocker count
 * - "continue": another fix round is warranted
 */
export function detectLoopExit(
  history: ReadonlyArray<{ pass: boolean; blockerCount: number }>,
  maxRounds = 5,
): LoopExit {
  if (!history.length) return "continue";
  const last = history[history.length - 1]!;
  if (last.pass) return "pass";
  if (history.length >= Math.max(1, maxRounds)) return "budget";
  if (history.length >= 2) {
    const prev = history[history.length - 2]!;
    if (!prev.pass && last.blockerCount >= prev.blockerCount) return "stall";
  }
  return "continue";
}

export const EVALUATOR_SYSTEM = `You are an independent, skeptical video editor and creative director evaluating a rendered cut.
You did NOT build this cut. Do NOT rationalize away flaws, talk yourself into approving mediocre work, or praise generic AI defaults.

Grade the cut strictly from 1 to 10 on five dimensions:
- brief: Does it fulfill every concrete requirement of the user's brief and notes, without repeating anything in Rejected Approaches?
- originality: Are there deliberate, tasteful creative choices (not bland template layouts, awkward generic graphics, or AI slop)?
- craft: Framing, legibility, safe margins, visual polish, zero unintended black/blank/glitch/rotated frames, crisp typography.
- pacing: Cut rhythm, shot holds, visual contrast, no jarring mid-word cuts or dead stretches.
- audio: Audible, balanced mix per the deterministic Audio QC report (and no clipping/silence).

Any score below ${EVAL_MIN_SCORE} or any "blocker" finding means pass: false.
Every finding MUST state concrete EXPECTED vs SAW with an exact timestamp (atS in seconds) whenever tied to a moment.

Respond with JSON ONLY in this exact shape:
{"pass":false,"scores":{"brief":8,"originality":6,"craft":7,"pacing":7,"audio":8},"findings":[{"atS":4.2,"area":"originality","severity":"blocker","expected":"Bold kinetic title anchored cleanly over the product reveal","saw":"Tiny unstyled white text overlapping the subject's face"}],"summary":"One concise sentence naming the biggest issue or why it passes."}`;

export function buildEvaluatorPrompt(input: {
  name: string;
  brief: string;
  script?: string;
  rejectedMd?: string;
  qc: LocalRenderCheckResult;
  frameLabels: string[];
}): { system: string; user: string } {
  const parts: string[] = [`Edit: "${input.name}"`, `Brief:\n${input.brief.trim() || "(none)"}`];
  if (input.script?.trim()) parts.push(`Script:\n${input.script.trim().slice(0, 6000)}`);
  if (input.rejectedMd?.trim()) parts.push(`Previously rejected approaches (MUST NOT repeat):\n${input.rejectedMd.trim().slice(0, 4000)}`);
  const audioOk = input.qc.audio ? !input.qc.audio.unchecked && input.qc.audio.issues.length === 0 : true;
  const audioLine = input.qc.audio
    ? `Audio QC: ok=${audioOk}, integrated=${input.qc.audio.integratedLufs?.toFixed(1) ?? "n/a"} LUFS, truePeak=${input.qc.audio.truePeakDbtp?.toFixed(1) ?? "n/a"} dBTP${input.qc.audio.issues.length ? `, issues=[${input.qc.audio.issues.map((i) => `${i.code}: ${i.detail}`).join("; ")}]` : ""}`
    : "Audio QC: no audio stream";
  const videoWhy = input.qc.video.ok ? "" : `, problem=${input.qc.video.why}`;
  const notesLine = input.qc.notes?.length ? `\n- Advisory notes: ${input.qc.notes.join(" ")}` : "";
  parts.push(
    `Deterministic QC:\n- Video: ok=${input.qc.video.ok}, ${input.qc.probe.width ?? "?"}x${input.qc.probe.height ?? "?"}, ${(input.qc.probe.duration ?? 0).toFixed(2)}s, ${input.qc.probe.fps?.toFixed(2) ?? "?"} fps${videoWhy}\n- ${audioLine}${notesLine}`,
  );
  parts.push(`Attached inspection frames (in order):\n${input.frameLabels.map((l, i) => `${i + 1}. ${l}`).join("\n")}`);
  return { system: EVALUATOR_SYSTEM, user: parts.join("\n\n") };
}

export function parseEvaluatorVerdict(raw: string): EvaluatorVerdict {
  const o = parseJsonObject(raw);
  const rawScores = (o.scores && typeof o.scores === "object" ? o.scores : {}) as Record<string, unknown>;
  const scores = {} as Record<EvalArea, number>;
  for (const area of EVAL_AREAS) {
    const n = Number(rawScores[area]);
    scores[area] = Number.isFinite(n) ? Math.max(1, Math.min(10, Math.round(n * 10) / 10)) : 5;
  }
  const rawFindings = Array.isArray(o.findings) ? o.findings : [];
  const findings: EvaluatorFinding[] = rawFindings
    .filter((f): f is Record<string, unknown> => !!f && typeof f === "object" && !Array.isArray(f))
    .map((f) => {
      const areaRaw = String(f.area ?? "craft").toLowerCase();
      const area: EvalArea = (EVAL_AREAS as readonly string[]).includes(areaRaw) ? (areaRaw as EvalArea) : "craft";
      const severity: "blocker" | "minor" = String(f.severity ?? "blocker").toLowerCase() === "minor" ? "minor" : "blocker";
      const atS = typeof f.atS === "number" && Number.isFinite(f.atS) && f.atS >= 0 ? Math.round(f.atS * 100) / 100 : undefined;
      return {
        ...(atS !== undefined ? { atS } : {}),
        area,
        severity,
        expected: String(f.expected ?? "").trim().slice(0, 300),
        saw: String(f.saw ?? "").trim().slice(0, 300),
      };
    })
    .filter((f) => f.expected || f.saw);

  const hasBlocker = findings.some((f) => f.severity === "blocker");
  const belowBar = EVAL_AREAS.some((a) => scores[a] < EVAL_MIN_SCORE);
  const pass = o.pass === true && !hasBlocker && !belowBar;
  const summary = typeof o.summary === "string" && o.summary.trim()
    ? o.summary.trim().slice(0, 400)
    : pass
      ? "Passed all evaluation criteria."
      : findings[0]?.saw || "Failed evaluation threshold.";
  return { pass, scores, findings, summary };
}

function recordEvalHistory(editId: string, verdict: EvaluatorVerdict): Array<{ pass: boolean; blockerCount: number }> {
  const dir = packDirOf(editId);
  mkdirSync(dir, { recursive: true });
  const histFile = path.join(dir, "eval-history.json");
  let history: Array<{ at: number; pass: boolean; blockerCount: number; summary: string }> = [];
  if (existsSync(histFile)) {
    try {
      const parsed = JSON.parse(readFileSync(histFile, "utf-8")) as unknown;
      if (Array.isArray(parsed)) history = parsed as typeof history;
    } catch {
      /* start fresh */
    }
  }
  const blockerCount = verdict.findings.filter((f) => f.severity === "blocker").length;
  history.push({ at: Date.now(), pass: verdict.pass, blockerCount, summary: verdict.summary });
  writeFileSync(histFile, JSON.stringify(history.slice(-20), null, 2), "utf-8");

  const progressFile = path.join(dir, "progress.md");
  const existing = existsSync(progressFile) ? readFileSync(progressFile, "utf-8") : `# Progress (${editId})\n\n`;
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const line = `- [${stamp}] Evaluator (${verdict.pass ? "PASS" : `FAIL, ${blockerCount} blockers`}): ${verdict.summary}\n`;
  writeFileSync(progressFile, `${existing.trimEnd()}\n${line}`, "utf-8");
  return history;
}

/** Runs deterministic QC + an isolated fresh-context Vision Evaluator over a rendered video file. */
export async function evaluateRender(opts: {
  actor: string;
  editId: string;
  videoPath: string;
  timestamps?: number[];
  maxFrames?: number;
  maxRounds?: number;
  signal?: AbortSignal;
}): Promise<{ verdict: EvaluatorVerdict; qc: LocalRenderCheckResult; exit: LoopExit; round: number }> {
  const edit = readEdit(opts.editId);
  if (!edit) throw new Error(`Edit not found: ${opts.editId}`);
  buildEditPack(opts.editId);

  const probed = await probe(opts.videoPath);
  const dur = probed.duration || 1;
  const count = Math.max(2, Math.min(12, Math.round(opts.maxFrames ?? 8)));
  const timestamps = opts.timestamps?.length
    ? opts.timestamps.slice(0, 12)
    : Array.from({ length: count }, (_, i) => Math.max(0, Math.min(Math.max(0, dur - 0.05), dur * ((i + 0.5) / count))));

  const qc = await runRenderCheck(opts.videoPath, { timestamps, frameWidth: 720 });
  const images: VisionImage[] = (qc.frames ?? []).map((f) => ({ jpegBase64: f.data, mediaType: "image/jpeg" }));
  if (!images.length) throw new Error("Could not extract any inspection frames from the rendered video.");

  const rejFile = path.join(packDirOf(opts.editId), "rejected.md");
  const rejectedMd = existsSync(rejFile) ? readFileSync(rejFile, "utf-8") : "";
  const prompt = buildEvaluatorPrompt({
    name: edit.name,
    brief: edit.brief,
    script: edit.script,
    rejectedMd,
    qc,
    frameLabels: (qc.frames ?? []).map((f) => f.label),
  });

  const { value: verdict } = await completeVisionWithFallback(
    prompt.system,
    prompt.user,
    images,
    opts.signal,
    parseEvaluatorVerdict,
    whoFor(opts.actor),
    { label: "Editor evaluate", job: "editor" },
  );

  // Deterministic QC failures always force a blocker so the evaluator can never wave past black/rotated/clipped renders.
  if (!qc.ok) {
    for (const iss of qc.issues) {
      verdict.findings.unshift({ area: "craft", severity: "blocker", expected: "Clean deterministic Video/Audio QC", saw: iss });
    }
    verdict.pass = false;
  }

  const history = recordEvalHistory(opts.editId, verdict);
  const exit = detectLoopExit(history, opts.maxRounds ?? 5);
  return { verdict, qc, exit, round: history.length };
}
