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
 * Only completed reviews count toward the round budget and stall detection.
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
  pass: boolean | null;
  scores: Partial<Record<EvalArea, number>>;
  findings: EvaluatorFinding[];
  summary: string;
}

export type LoopExit = "pass" | "budget" | "stall" | "continue";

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
Judge the supplied brief and evidence. You have sampled frames and measurements. Do not claim to have heard a performance or seen motion between samples.

Grade the cut strictly from 1 to 10 on five dimensions:
- brief: Does it fulfill every concrete requirement of the user's brief and notes, without repeating anything in Rejected Approaches?
- originality: How distinctive is the treatment, given the intended style? A simple or familiar treatment may suit the brief.
- craft: Framing, legibility, safe margins, visual polish, zero unintended black/blank/glitch/rotated frames, crisp typography.
- pacing: Assess the supplied timing and transitions only where supported by evidence.
- audio: Check measured levels and peaks against the brief. Respect intentional silence.

Scores are advisory. Fail only for a concrete unmet requirement or technical defect. Mark these as blockers. Treat taste suggestions as minor and respect intentional choices.
Every finding MUST state concrete EXPECTED vs SAW with an exact timestamp (atS in seconds) whenever tied to a moment.

Respond with JSON ONLY in this exact shape:
{"pass":false,"scores":{"brief":8,"originality":6,"craft":7,"pacing":7,"audio":8},"findings":[{"atS":4.2,"area":"craft","severity":"blocker","expected":"Requested title fully visible","saw":"Final word cropped off at the right edge"}],"summary":"One concise sentence naming the biggest issue or why it passes."}`;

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
  let o: Record<string, unknown>;
  try {
    o = parseJsonObject(raw);
  } catch {
    return { pass: null, scores: {}, findings: [], summary: "Could not read the evaluator’s reply." };
  }
  const rawScores = o.scores as Record<string, unknown> | undefined;
  const scores: EvaluatorVerdict["scores"] = {};
  for (const area of EVAL_AREAS) {
    const n = rawScores?.[area];
    if (typeof n === "number" && n >= 1 && n <= 10) scores[area] = Math.round(n * 10) / 10;
  }

  const findings: EvaluatorFinding[] = [];
  const rawFindings = Array.isArray(o.findings) ? o.findings : [];
  for (const f of rawFindings) {
    const area = EVAL_AREAS.find(a => a === f?.area);
    if (!area || (f.severity !== "blocker" && f.severity !== "minor")) continue;
    if (typeof f.expected !== "string" || !f.expected.trim() || typeof f.saw !== "string" || !f.saw.trim()) continue;
    if (f.atS != null && (!Number.isFinite(f.atS) || f.atS < 0)) continue;
    findings.push({
      ...(f.atS != null ? { atS: Math.round(f.atS * 100) / 100 } : {}),
      area, severity: f.severity, expected: f.expected.trim().slice(0, 300), saw: f.saw.trim().slice(0, 300),
    });
  }

  // Missing evidence is neither approval nor a reason to change the cut.
  const hasBlocker = findings.some(f => f.severity === "blocker");
  const complete = Object.keys(scores).length === EVAL_AREAS.length && Array.isArray(o.findings) && findings.length === rawFindings.length;
  const pass = complete && typeof o.pass === "boolean" ? o.pass && !hasBlocker : null;
  if (pass === null) return { pass, scores, findings, summary: "The evaluator returned an incomplete verdict, scores or findings." };
  const summary = typeof o.summary === "string" && o.summary.trim()
    ? o.summary.trim().slice(0, 400)
    : pass
      ? "No blocking issues found in the supplied evidence."
      : findings[0]?.saw || "The evaluator did not approve the cut.";
  return { pass, scores, findings, summary };
}

function recordEvalHistory(editId: string, verdict: EvaluatorVerdict) {
  if (verdict.pass === null) return;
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
}): Promise<{ verdict: EvaluatorVerdict; qc: LocalRenderCheckResult; exit: LoopExit | "incomplete"; round?: number }> {
  const edit = readEdit(opts.editId);
  if (!edit) throw new Error(`Edit not found: ${opts.editId}`);
  buildEditPack(opts.editId, undefined, { compareDrafts: false });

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
    if (verdict.pass !== null) verdict.pass = false;
    verdict.summary = qc.issues[0] || "Technical checks failed.";
  }

  const history = recordEvalHistory(opts.editId, verdict);
  if (!history) return { verdict, qc, exit: "incomplete" };
  const exit = detectLoopExit(history, opts.maxRounds ?? 5);
  return { verdict, qc, exit, round: history.length };
}
