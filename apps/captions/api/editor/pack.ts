import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EditFeedback, Timeline } from "../../contracts/editor";
import { resolveEditPolicy } from "../../contracts/editor-policy";
import { deviceOf } from "../lib/devices";
import { serverKind } from "../lib/env";
import { libraryDb } from "../library/db";
import { checkRender, probe, type ProbeSummary, type RenderCheck } from "../library/media/probe";
import { comparePictures, sampleArgs } from "../../public/helper/film-check.mjs";
import { runMediaBuffer } from "../library/media/run";
import { heldOn } from "../library/places";
import { parseProbeMeta } from "../library/query";
import { segmentsOf, wordsOf } from "../library/transcribe";
import { readCommentsSync, readMetaSync } from "../review";
import { analyzeAudioQc, type AudioQcReport } from "./audio-qc";
import { decodeSoundMap, gatedLufs } from "./audio-view";
import { stretchesOf } from "../library/stretches";
import { energyFile } from "./analyze";
import { speechPhrases, timelineWords, type SpeechPhrase, type TimelineWord } from "./rhythm";
import type { SourceSound } from "./sound";
import { draftNames, editDir, newestDraft, readDraft, readEdit, readStep, type EditMeta } from "./store";

/**
 * Edit Workspace Pack ("load by path") + local deterministic render QC (`render_check`).
 * Materializes pre-computed media intelligence (real local paths, probes, LUFS, full word-level
 * transcripts, shot breakdowns, Review comments, progress.md, rejected.md) into `<editDir>/pack/`
 * so any agentic harness can read, script, and render directly without context bloat.
 */

export interface PackFootageEntry {
  versionId: string;
  assetId: string;
  title: string;
  kind: string;
  roll?: string;
  localPath?: string;
  probe?: ReturnType<typeof parseProbeMeta>;
  lufs?: { integrated?: number };
  tags: string[];
  description?: string;
  shots?: Array<{ startS: number; endS: number; description?: string; flaws?: string[]; camera?: string }>;
  transcriptFile?: string;
  wordCount?: number;
}

export interface PackTimelineWords {
  editId: string;
  version: string;
  durationS: number;
  wordCount: number;
  words: TimelineWord[];
  phrases: SpeechPhrase[];
}

export interface EditPackResult {
  editId: string;
  name: string;
  version?: string;
  packDir: string;
  files: {
    brief: string;
    footage: string;
    reviewNotes: string;
    progress: string;
    rejected: string;
    transcriptsDir: string;
    timeline?: string;
    timelineWords?: string;
  };
  clipCount: number;
  transcriptCount: number;
  timelineWordCount?: number;
  openCommentCount: number;
  rejectedCount: number;
}

export function packDirOf(editId: string): string {
  return path.join(editDir(editId), "pack");
}

const INLINE_TIMELINE_WORDS_LIMIT = 2500;

/**
 * The pack as an answer, for a server whose disk is not the caller's (a chat's AI runs on the person's own computer and
 * cannot open the pack's folder): what its files hold, each clip with its path on one of `owner`'s own computers, or
 * with `transcript` (a clip's versionId, `"timeline"`, or `"timeline-words"`) that specific artifact. Null: not found.
 */
export function packContent(pack: EditPackResult, owner: string, transcript?: string): Record<string, unknown> | null {
  const json = <T>(file: string) => JSON.parse(readFileSync(file, "utf-8")) as T;
  const { clips } = json<{ clips: PackFootageEntry[] }>(pack.files.footage);
  if (transcript) {
    if (transcript === "timeline") return pack.files.timeline ? json<Record<string, unknown>>(pack.files.timeline) : null;
    if (transcript === "timeline-words") return pack.files.timelineWords ? json<Record<string, unknown>>(pack.files.timelineWords) : null;
    const file = clips.find((clip) => clip.versionId === transcript)?.transcriptFile;
    return file ? json<Record<string, unknown>>(file) : null;
  }
  const { packDir: _dir, files, ...counts } = pack;
  const timelineData = files.timeline ? json<Record<string, unknown>>(files.timeline) : undefined;
  const twData = files.timelineWords ? json<PackTimelineWords>(files.timelineWords) : undefined;
  const timelineWordsPayload = twData
    ? twData.wordCount <= INLINE_TIMELINE_WORDS_LIMIT
      ? twData
      : {
          editId: twData.editId,
          version: twData.version,
          durationS: twData.durationS,
          wordCount: twData.wordCount,
          phrases: twData.phrases,
          note: "Full word array omitted for size; call editor_pack with transcript='timeline-words' for every word.",
        }
    : undefined;
  return {
    ...counts,
    onServer: true,
    note: "This pack's folder is on the server, not on your computer: its content is in this answer. A clip's localPath is its file on the user's computer (onComputer names it); a clip with transcript: true gives its full word-level transcript when you call editor_pack again with transcript = its versionId (or transcript = 'timeline' / 'timeline-words').",
    brief: json(files.brief),
    footage: clips.map(({ transcriptFile, ...clip }) => {
      const held = heldOn(clip.versionId, owner);
      return {
        ...clip,
        ...(held ? { localPath: held.path, onComputer: deviceOf(held.device)?.name ?? "the user's computer" } : {}),
        ...(transcriptFile ? { transcript: true } : {}),
      };
    }),
    ...(timelineData ? { timeline: timelineData } : {}),
    ...(timelineWordsPayload ? { timelineWords: timelineWordsPayload } : {}),
    reviewNotes: json(files.reviewNotes),
    progress: readFileSync(files.progress, "utf-8"),
    rejected: readFileSync(files.rejected, "utf-8"),
  };
}

function writeJsonSync(file: string, data: unknown): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
  renameSync(tmp, file);
}

function readSourceSoundSafe(versionId: string): SourceSound | null {
  try {
    const file = energyFile(versionId);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf-8")) as SourceSound;
  } catch {
    return null;
  }
}

/** Appends a unique rejection / dead-end entry to `<editDir>/pack/rejected.md` so future turns never repeat rejected approaches. */
export function appendRejectedNote(editId: string, entry: string): string {
  const dir = packDirOf(editId);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "rejected.md");
  const clean = entry.replace(/\s+/g, " ").trim();
  const existing = existsSync(file) ? readFileSync(file, "utf-8") : "# Rejected Approaches & Dead Ends\n\n";
  if (!clean || existing.includes(clean)) {
    if (!existsSync(file)) writeFileSync(file, existing, "utf-8");
    return file;
  }
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const next = `${existing.trimEnd()}\n- [${stamp}] ${clean}\n`;
  writeFileSync(file, next, "utf-8");
  return file;
}

/** Materializes `<editDir>/pack/` with brief, footage (including real local paths), full transcripts, Review notes, progress.md, and rejected.md. */
export function buildEditPack(editId: string, variant?: string): EditPackResult | null {
  const edit = readEdit(editId);
  if (!edit) return null;

  const dir = packDirOf(editId);
  const transcriptsDir = path.join(dir, "transcripts");
  mkdirSync(transcriptsDir, { recursive: true });

  const db = libraryDb();
  const activeVariant = variant || newestDraft(editId, draftNames(editId));
  const activeDraft = activeVariant ? readDraft(editId, activeVariant) : null;
  const tl: Timeline | undefined = activeDraft?.timeline;

  const sourceIds = [
    ...new Set([
      ...edit.sources,
      ...(edit.song ? [edit.song] : []),
      ...Object.entries(tl?.sources ?? {})
        .map(([id, s]) => s.versionId || id)
        .filter((id) => !id.startsWith("local_") && !id.startsWith("sandbox_")),
    ]),
  ];

  const rows = sourceIds.length
    ? (db
        .prepare(
          `SELECT v.id AS version_id, a.id AS asset_id, a.title, a.kind, a.roll, v.probe, v.bytes, v.source_path,
                  (SELECT d.text FROM descriptions d WHERE d.version_id = v.id ORDER BY CASE d.source WHEN 'user' THEN 0 ELSE 1 END LIMIT 1) AS description,
                  (SELECT group_concat(tag, char(31)) FROM asset_tags t WHERE t.asset_id = a.id) AS tags
           FROM asset_versions v
           JOIN assets a ON a.id = v.asset_id
           WHERE v.id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(sourceIds)) as Array<{
        version_id: string;
        asset_id: string;
        title: string;
        kind: string;
        roll: string | null;
        probe: string | null;
        bytes: number | null;
        source_path: string | null;
        description: string | null;
        tags: string | null;
      }>)
    : [];

  const allowLocalPath = serverKind() === "mac";
  const soundMap: Record<string, SourceSound> = {};
  for (const r of rows) {
    const s = readSourceSoundSafe(r.version_id);
    if (s) soundMap[r.version_id] = s;
  }
  const decoded = decodeSoundMap(soundMap);

  const footage: PackFootageEntry[] = [];
  let transcriptCount = 0;
  for (const r of rows) {
    const p = parseProbeMeta(r.probe, { kind: r.kind, fileSizeBytes: r.bytes });
    const words = wordsOf(db, r.version_id) ?? [];
    const segs = segmentsOf(db, r.version_id);
    let transcriptFile: string | undefined;
    if (words.length || segs.length) {
      const tf = path.join(transcriptsDir, `${r.version_id}.json`);
      writeJsonSync(tf, { versionId: r.version_id, title: r.title, segments: segs, words });
      transcriptFile = tf;
      transcriptCount++;
    }
    const shots = stretchesOf(db, r.version_id);
    const blocks = decoded.get(r.version_id);
    const lufsVal = blocks?.length ? gatedLufs(blocks) : undefined;
    const lufs = lufsVal !== undefined && Number.isFinite(lufsVal) ? { integrated: Math.round(lufsVal * 10) / 10 } : undefined;
    const tags = r.tags ? r.tags.split("\x1f").filter(Boolean) : [];
    footage.push({
      versionId: r.version_id,
      assetId: r.asset_id,
      title: r.title,
      kind: r.kind,
      ...(r.roll ? { roll: r.roll } : {}),
      ...(allowLocalPath && r.source_path ? { localPath: r.source_path } : {}),
      ...(p ? { probe: p } : {}),
      ...(lufs ? { lufs } : {}),
      tags,
      ...(r.description ? { description: r.description } : {}),
      ...(shots.length
        ? {
            shots: shots.map((s) => ({
              startS: s.a,
              endS: s.b,
              ...(s.text ? { description: s.text } : {}),
              ...(s.flaws.length ? { flaws: s.flaws } : {}),
              ...(s.camera ? { camera: s.camera } : {}),
            })),
          }
        : {}),
      ...(transcriptFile ? { transcriptFile } : {}),
      ...(words.length ? { wordCount: words.length } : {}),
    });
  }

  // Gather Review comments & rejected versions across all filed previews of this edit
  const reviews = readStep(editId, "review") ?? {};
  const reviewNotes: Array<{
    variant: string;
    assetId: string;
    versionN: number;
    approval?: string;
    comments: Array<{ id: string; t: number | null; text: string; author?: string; resolved: boolean }>;
  }> = [];
  const rejectedLines: string[] = [];
  let openCommentCount = 0;
  for (const [vName, rev] of Object.entries(reviews)) {
    const meta = readMetaSync(rev.assetId);
    const ver = meta?.versions.find((x) => x.n === rev.n);
    const comments = readCommentsSync(rev.assetId)
      .filter((c) => !c.ai && (c.version === undefined || c.version === rev.n))
      .map((c) => ({
        id: c.id,
        t: typeof c.t === "number" ? c.t : null,
        text: c.text,
        ...(c.author ? { author: c.author } : {}),
        resolved: !!c.resolved,
      }));
    openCommentCount += comments.filter((c) => !c.resolved).length;
    const approvalStatus = meta?.approval?.status;
    if (approvalStatus === "rejected") {
      const why = comments.map((c) => c.text).join("; ");
      rejectedLines.push(`${vName} (Review v${rev.n}) was REJECTED${why ? `: ${why}` : ""}`);
    }
    reviewNotes.push({
      variant: vName,
      assetId: rev.assetId,
      versionN: rev.n,
      ...(approvalStatus ? { approval: approvalStatus } : {}),
      comments,
    });
  }

  const policy = resolveEditPolicy(edit);
  const briefFile = path.join(dir, "brief.json");
  writeJsonSync(briefFile, {
    editId: edit.id,
    name: edit.name,
    mode: edit.mode ?? "auto",
    brief: edit.brief,
    script: edit.script ?? "",
    targetS: edit.targetS ?? null,
    song: edit.song ?? null,
    policy,
    feedback: (edit.feedback ?? []) as EditFeedback[],
    previews: reviews,
  });

  const footageFile = path.join(dir, "footage.json");
  writeJsonSync(footageFile, { editId: edit.id, clips: footage });

  const reviewNotesFile = path.join(dir, "review-notes.json");
  writeJsonSync(reviewNotesFile, { editId: edit.id, feedback: edit.feedback ?? [], reviews: reviewNotes });

  const progressFile = path.join(dir, "progress.md");
  if (!existsSync(progressFile)) {
    writeFileSync(
      progressFile,
      `# Progress — ${edit.name} (${edit.id})\n\n- Goal: ${edit.brief || "(see brief.json)"}\n- Pack materialized: ${footage.length} clips, ${transcriptCount} full transcripts.\n`,
      "utf-8",
    );
  }

  const rejectedFile = path.join(dir, "rejected.md");
  if (!existsSync(rejectedFile)) {
    writeFileSync(rejectedFile, "# Rejected Approaches & Dead Ends\n\n", "utf-8");
  }
  for (const line of rejectedLines) appendRejectedNote(editId, line);

  let timelineFile: string | undefined;
  let timelineWordsFile: string | undefined;
  let timelineWordCount: number | undefined;
  if (tl && activeVariant) {
    const fps = tl.fps > 0 ? tl.fps : 30;
    let maxFrame = 0;
    for (const tr of Object.values(tl.tracks)) {
      for (const item of tr?.items ?? []) {
        const end = item.rec + item.len;
        if (end > maxFrame) maxFrame = end;
      }
    }
    const durationS = Math.round((maxFrame / fps) * 100) / 100;
    timelineFile = path.join(dir, "timeline.json");
    writeJsonSync(timelineFile, {
      editId: edit.id,
      version: activeVariant,
      durationS,
      timeline: tl,
      notes: activeDraft?.notes ?? [],
    });

    const a1Keys = [...new Set((tl.tracks.A1?.items ?? []).map((item) => item.src))];
    const spoken = Object.fromEntries(
      a1Keys.map((key) => [key, wordsOf(db, tl.sources[key]?.versionId || key) ?? []]),
    );
    const projected = timelineWords(tl, spoken);
    const phrases = speechPhrases(projected, durationS);
    timelineWordCount = projected.length;
    timelineWordsFile = path.join(dir, "timeline-words.json");
    writeJsonSync(timelineWordsFile, {
      editId: edit.id,
      version: activeVariant,
      durationS,
      wordCount: projected.length,
      words: projected,
      phrases,
    } satisfies PackTimelineWords);
  }

  return {
    editId: edit.id,
    name: edit.name,
    ...(tl && activeVariant ? { version: activeVariant } : {}),
    packDir: dir,
    files: {
      brief: briefFile,
      footage: footageFile,
      reviewNotes: reviewNotesFile,
      progress: progressFile,
      rejected: rejectedFile,
      transcriptsDir,
      ...(timelineFile ? { timeline: timelineFile } : {}),
      ...(timelineWordsFile ? { timelineWords: timelineWordsFile } : {}),
    },
    clipCount: footage.length,
    transcriptCount,
    ...(timelineWordCount !== undefined ? { timelineWordCount } : {}),
    openCommentCount,
    rejectedCount: rejectedLines.length,
  };
}

/** Decoded frame matches are review cues even when a flattened render has no edit list. */
export async function checkPictures(file: string) {
  const frames = await runMediaBuffer(["-i", file, ...sampleArgs], { soon: false });
  if (!frames.length) throw new Error("No picture samples were decoded.");
  return comparePictures(frames);
}

export interface LocalRenderCheckResult {
  pictures?: ReturnType<typeof comparePictures>;
  ok: boolean;
  path: string;
  probe: ProbeSummary;
  video: RenderCheck;
  audio: AudioQcReport | null;
  issues: string[];
  frames?: Array<{ label: string; timeS: number; mimeType: "image/jpeg"; data: string }>;
}

/** Deterministic L1 video + audio QC check on any rendered video file, with optional high-res frame extraction. */
export async function runRenderCheck(
  filePath: string,
  opts: { expectAudio?: boolean; timestamps?: number[]; frameWidth?: number } = {},
): Promise<LocalRenderCheckResult> {
  if (!existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  const p = await probe(filePath);
  const expectAudio = opts.expectAudio ?? Boolean(p.acodec);
  const video = await checkRender(filePath, {
    duration: Math.max(0.2, p.duration || 0.2),
    ...(p.width && p.height ? { width: p.width, height: p.height } : {}),
    sound: expectAudio,
    rejectBlack: true,
  });
  const audio = p.acodec
    ? await analyzeAudioQc(filePath, { durationS: p.duration || 1, hasAudioClips: expectAudio }).catch(() => null)
    : null;

  const issues: string[] = [];
  if (!video.ok) issues.push(video.why);
  if (audio && !audio.unchecked && audio.issues.length) {
    for (const iss of audio.issues) {
      issues.push(`${iss.code}: ${iss.detail}`);
    }
  }

  const pictures = await checkPictures(filePath).catch(() => undefined);
  if (!pictures) issues.push("Picture repetition could not be checked. Inspect the master before delivery.");
  else if (pictures.matches.length) issues.push(`Possible replay at ${pictures.matches[0]!.at_s}s. Compare with ${pictures.matches[0]!.from_s}s and check all matches before filing.`);
  let frames: LocalRenderCheckResult["frames"];
  const maxWidth = Math.max(320, Math.min(1080, Math.round(opts.frameWidth ?? 720)));
  if (opts.timestamps?.length && p.vcodec) {
    frames = [];
    const stamps = opts.timestamps.slice(0, 12);
    for (let i = 0; i < stamps.length; i++) {
      const t = Math.max(0, Math.min(Math.max(0, (p.duration || 1) - 0.05), stamps[i]!));
      const buf = await runMediaBuffer(
        [
          "-ss", t.toFixed(3),
          "-i", filePath,
          "-map", "0:v:0",
          "-frames:v", "1",
          "-vf", `scale='min(${maxWidth},iw)':-2`,
          "-f", "image2",
          "-vcodec", "mjpeg",
          "-q:v", "3",
          "pipe:1",
        ],
        { soon: true },
      ).catch(() => null);
      if (buf?.length) {
        frames.push({
          label: `Frame ${i + 1} @ ${t.toFixed(2)}s`,
          timeS: Math.round(t * 100) / 100,
          mimeType: "image/jpeg",
          data: buf.toString("base64"),
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    pictures,
    path: filePath,
    probe: p,
    video,
    audio,
    issues,
    ...(frames?.length ? { frames } : {}),
  };
}
