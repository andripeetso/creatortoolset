import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EditFeedback, Timeline } from "../../contracts/editor";
import { resolveEditPolicy } from "../../contracts/editor-policy";
import { previewSeconds } from "./preview";
import { reuseAgainst, shots } from "./film-credits";
import { timelineEdges } from "./cut-boundaries";
import { serverKind } from "../lib/env";
import { libraryDb } from "../library/db";
import { checkRender, detectVideoAnomalies, probe, type ProbeSummary, type RenderCheck, type VideoAnomalyReport } from "../library/media/probe";
import { comparePictures, formatStillSummary, listed, sampleArgs } from "../../public/helper/film-check.mjs";
import { runMediaBuffer } from "../library/media/run";
import { editingComputer, editingLocations } from "../library/places";
import { parseProbeMeta } from "../library/query";
import { segmentsOf, wordsOf } from "../library/transcribe";
import { reviewDecisions } from "../review-decisions";
import { readCommentsSync, readMetaSync } from "../review";
import { analyzeAudioQc, type AudioQcReport } from "./audio-qc";
import { decodeSoundMap, gatedLufs } from "./audio-view";
import { stretchesOf } from "../library/stretches";
import { energyFile } from "./analyze";
import { speechPhrases, timelineWords, type SpeechPhrase, type TimelineWord } from "./rhythm";
import type { SourceSound } from "./sound";
import { draftNames, editDir, newestDraft, ownerOf, readDraft, readEdit, readFiled, readStep, redactLocalPaths, type EditMeta } from "./store";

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
  speechEdges?: ReturnType<typeof timelineEdges>;
  runtime?: { duration_s: number; target_s?: number; difference_s?: number };
  otherDrafts?: { versions: string[]; reuse: ReturnType<typeof reuseAgainst> };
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
  const editMeta = readEdit(pack.editId);
  const isOwner = editMeta ? ownerOf(editMeta) === owner : false;
  const readTimelineJson = (file: string): Record<string, unknown> => {
    const raw = json<Record<string, unknown>>(file);
    if (raw.timeline && typeof raw.timeline === "object") {
      const named = editingComputer.getStore();
      const timeline = redactLocalPaths(raw.timeline as Timeline, isOwner && !named);
      if (named) {
        for (const [key, source] of Object.entries(timeline.sources)) {
          const { local } = editingLocations(source.versionId || key, owner);
          if (local) source.localPath = local.path;
        }
      }
      return { ...raw, timeline };
    }
    return raw;
  };
  const { clips } = json<{ clips: PackFootageEntry[] }>(pack.files.footage);
  if (transcript) {
    if (transcript === "timeline") return pack.files.timeline ? readTimelineJson(pack.files.timeline) : null;
    if (transcript === "timeline-words") return pack.files.timelineWords ? json<Record<string, unknown>>(pack.files.timelineWords) : null;
    const file = clips.find((clip) => clip.versionId === transcript)?.transcriptFile;
    return file ? json<Record<string, unknown>>(file) : null;
  }
  const { packDir: _dir, files, ...counts } = pack;
  const timelineData = files.timeline ? readTimelineJson(files.timeline) : undefined;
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
    footage: clips.map(({ transcriptFile, localPath: _path, ...clip }) => {
      const { local, locations } = editingLocations(clip.versionId, owner);
      return {
        ...clip,
        ...(local ? { localPath: local.path, onComputer: local.computer } : {}),
        ...(locations.length ? { originals: locations } : {}),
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
export function buildEditPack(editId: string, variant?: string, { compareDrafts = true } = {}): EditPackResult | null {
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
  const reviewNotes = [];
  const rejectedLines: string[] = [];
  let openCommentCount = 0;
  for (const assetId of new Set(Object.values(reviews).map(r => r.assetId))) {
    const meta = readMetaSync(assetId);
    const { byVersion } = reviewDecisions(meta ?? { versions: [] });
    const notes = readCommentsSync(assetId).filter(c => !c.ai);
    const current = Object.entries(reviews).filter(([, r]) => r.assetId === assetId);
    const versions = new Set([...current.map(([, r]) => r.n), ...notes.map(c => c.version), ...byVersion.keys()]);
    for (const n of [...versions].sort((a, b) => a - b)) {
      const latest = current.find(([, r]) => r.n === n)?.[0];
      // Avoid pulling in versions from another edit filed on the same card.
      const variant = latest ?? readFiled(editId, assetId, n)?.variant;
      if (!variant) continue;
      const comments = notes.filter(c => c.version === n || (c.version === undefined && latest)).map(c => ({
        id: c.id, parentId: c.parentId, at: c.createdAt, t: c.t ?? null, tEnd: c.tEnd,
        text: c.text, author: c.author, resolved: !!c.resolved,
      }));
      if (latest) openCommentCount += comments.filter(c => !c.parentId && !c.resolved).length;
      const status = byVersion.get(n);
      if (status === "rejected") {
        const why = comments.map(c => c.text).join("; ");
        rejectedLines.push(`${variant} (Review v${n}) was REJECTED${why ? `: ${why}` : ""}`);
      }
      reviewNotes.push({ variant, assetId, versionN: n, current: !!latest, approval: status, comments });
    }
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
    previews: Object.fromEntries(Object.entries(reviews).map(([key, r]) => [key, { assetId: r.assetId, n: r.n }])),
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
  let speechEdges: EditPackResult["speechEdges"];
  let runtime: EditPackResult["runtime"];
  let otherDrafts: EditPackResult["otherDrafts"];
  if (tl && activeVariant) {
    const speech = timelineSpeechInfo(tl, db);
    speechEdges = speech.edges;
    const durationS = Math.round(speech.durationS * 100) / 100;
    runtime = {
      duration_s: durationS,
      ...(edit.targetS > 0 ? { target_s: edit.targetS, difference_s: +(durationS - edit.targetS).toFixed(2) } : {}),
    };
    const siblings = !compareDrafts ? [] : draftNames(editId).flatMap(version => {
      if (version === activeVariant || edit.marks?.[version]?.trashedAt) return [];
      const draft = readDraft(editId, version);
      return draft?.timeline ? [{ version, usage: shots(db, draft.timeline, editId) }] : [];
    });
    if (siblings.length) {
      otherDrafts = {
        versions: siblings.map(s => s.version),
        reuse: reuseAgainst(shots(db, tl, editId), siblings.map(s => s.usage)),
      };
    }
    timelineFile = path.join(dir, "timeline.json");
    writeJsonSync(timelineFile, {
      editId: edit.id,
      version: activeVariant,
      durationS,
      timeline: tl,
      notes: activeDraft?.notes ?? [],
    });

    timelineWordCount = speech.words.length;
    timelineWordsFile = path.join(dir, "timeline-words.json");
    writeJsonSync(timelineWordsFile, {
      editId: edit.id,
      version: activeVariant,
      durationS,
      wordCount: speech.words.length,
      words: speech.words,
      phrases: speech.phrases,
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
    ...(speechEdges ? { speechEdges, runtime } : {}),
    ...(otherDrafts ? { otherDrafts } : {}),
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

export interface ScriptCoverageReport {
  expectedCount: number;
  actualCount: number;
  matchedCount: number;
  coveragePct: number;
  missingWords: string[];
  extraWords: string[];
}

function tokenizeScript(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, "'")
    .replace(/[^a-z0-9'-]+/g, " ")
    .split(/\s+/)
    .map((tok) => tok.replace(/^['-]+|['-]+$/g, ""))
    .filter(Boolean);
}

/**
 * Pure token-level ordered diff between an expected narration script and actual spoken/timeline words.
 * Uses exact LCS when small (`m * n <= 1_500_000`) and a bounded lookahead greedy matcher for very long scripts.
 */
export function compareScriptWords(
  expectedScript: string,
  actualWords: Array<{ w?: string; text?: string } | string>,
): ScriptCoverageReport {
  const expected = tokenizeScript(expectedScript);
  const actual = actualWords.flatMap((entry) =>
    tokenizeScript(typeof entry === "string" ? entry : entry.w ?? entry.text ?? ""),
  );
  if (!expected.length) {
    return { expectedCount: 0, actualCount: actual.length, matchedCount: 0, coveragePct: 100, missingWords: [], extraWords: actual.slice(0, 40) };
  }
  const m = expected.length;
  const n = actual.length;
  const matchedExp = new Uint8Array(m);
  const matchedAct = new Uint8Array(n);

  if (m * n <= 1_500_000) {
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      const row = i * stride;
      const next = (i + 1) * stride;
      const tok = expected[i]!;
      for (let j = n - 1; j >= 0; j--) {
        if (tok === actual[j]) dp[row + j] = dp[next + j + 1]! + 1;
        else dp[row + j] = dp[next + j]! >= dp[row + j + 1]! ? dp[next + j]! : dp[row + j + 1]!;
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (expected[i] === actual[j]) {
        matchedExp[i] = 1;
        matchedAct[j] = 1;
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        i++;
      } else {
        j++;
      }
    }
  } else {
    let j = 0;
    for (let i = 0; i < m && j < n; i++) {
      const limit = Math.min(n, j + 40);
      for (let k = j; k < limit; k++) {
        if (expected[i] === actual[k]) {
          matchedExp[i] = 1;
          matchedAct[k] = 1;
          j = k + 1;
          break;
        }
      }
    }
  }

  let matchedCount = 0;
  const missingWords: string[] = [];
  const extraWords: string[] = [];
  for (let i = 0; i < m; i++) {
    if (matchedExp[i]) matchedCount++;
    else if (missingWords.length < 40) missingWords.push(expected[i]!);
  }
  for (let j = 0; j < n; j++) {
    if (!matchedAct[j] && extraWords.length < 40) extraWords.push(actual[j]!);
  }
  const coveragePct = Math.round((matchedCount / m) * 1000) / 10;
  return {
    expectedCount: m,
    actualCount: n,
    matchedCount,
    coveragePct,
    missingWords,
    extraWords,
  };
}

/** Extracts projected timeline words, speech phrases, speech spans `[startS, endS]`, and duration for a timeline. */
export function timelineSpeechInfo(
  tl: Timeline,
  db = libraryDb(),
): { words: TimelineWord[]; phrases: SpeechPhrase[]; speechSpans: Array<[number, number]>; durationS: number; edges: ReturnType<typeof timelineEdges> } {
  const fps = tl.fps > 0 ? tl.fps : 30;
  const durationS = previewSeconds(tl);
  if (tl.tracks.A1?.mute || tl.tracks.A1?.hidden) return { words: [], phrases: [], speechSpans: [], durationS, edges: timelineEdges(tl, {}) };
  const a1Items = (tl.tracks.A1?.items ?? []).filter((item) => item.enabled !== false && item.len > 0);
  if (!a1Items.length) return { words: [], phrases: [], speechSpans: [], durationS, edges: timelineEdges(tl, {}) };
  const a1Keys = [...new Set(a1Items.map((item) => item.src))];
  const spoken = Object.fromEntries(
    a1Keys.map((key) => [key, wordsOf(db, tl.sources[key]?.versionId || key) ?? []]),
  );
  const edges = timelineEdges(tl, spoken);
  const words = timelineWords(tl, spoken);
  if (words.length > 0) {
    const phrases = speechPhrases(words, durationS);
    const speechSpans: Array<[number, number]> = phrases.length
      ? phrases.map((p) => [p.from, p.to])
      : words.map((w) => [w.at, w.end]);
    return { words, phrases, speechSpans, durationS, edges };
  }
  // Fallback when A1 clips have no transcript yet: use unmuted A1 clip intervals so speechVsBed still works.
  const speechSpans: Array<[number, number]> = a1Items.map((item) => [item.rec / fps, (item.rec + item.len) / fps]);
  return { words: [], phrases: [], speechSpans, durationS, edges };
}

export interface LocalRenderCheckResult {
  scope?: { sampled_s: number[]; script: string; limits: string };
  pictures?: ReturnType<typeof comparePictures>;
  ok: boolean;
  path: string;
  version?: string;
  probe: ProbeSummary;
  video: RenderCheck;
  anomalies?: VideoAnomalyReport;
  audio: AudioQcReport | null;
  scriptCoverage?: ScriptCoverageReport;
  issues: string[];
  notes?: string[];
  frames?: Array<{ label: string; timeS: number; requestedS?: number; mimeType: "image/jpeg"; data: string }>;
}

/** Independent frame extraction for a range comparison or a full technical report. */
export async function renderFrames(filePath: string, timestamps: number[] | undefined, frameWidth: number | undefined, lastTime: number) {
  let frames: LocalRenderCheckResult["frames"];
  const maxWidth = Math.max(320, Math.min(1080, Math.round(frameWidth ?? 720)));
  if (timestamps?.length) {
    frames = [];
    const stamps = timestamps.slice(0, 12);
    for (let i = 0; i < stamps.length; i++) {
      const t = Math.max(0, Math.min(lastTime, stamps[i]!));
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
          timeS: Number(t.toFixed(3)), requestedS: stamps[i],
          mimeType: "image/jpeg",
          data: buf.toString("base64"),
        });
      }
    }
  }
  return frames;
}

/** Deterministic L1 video + audio QC check on any rendered video file, with optional high-res frame extraction. */
export async function runRenderCheck(
  filePath: string,
  opts: {
    expectAudio?: boolean;
    timestamps?: number[];
    frameWidth?: number;
    blackMinS?: number;
    freezeMinS?: number;
    speechSpans?: Array<[number, number]>;
    expectedScript?: string;
    actualWords?: Array<{ w?: string; text?: string } | string>;
    version?: string;
  } = {},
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
  const [audio, anomalies, pictures] = await Promise.all([
    p.acodec
      ? analyzeAudioQc(filePath, {
          durationS: p.duration || 1,
          hasAudioClips: expectAudio,
          ...(opts.speechSpans?.length ? { speechSpans: opts.speechSpans } : {}),
        }).catch(() => null)
      : Promise.resolve(null),
    p.vcodec
      ? detectVideoAnomalies(filePath, {
          durationS: p.duration || undefined,
          blackMinS: opts.blackMinS,
          freezeMinS: opts.freezeMinS,
        }).catch(() => undefined)
      : Promise.resolve(undefined),
    checkPictures(filePath).catch(() => undefined),
  ]);

  const issues: string[] = [];
  const notes: string[] = [];
  if (!video.ok) issues.push(video.why);
  if (p.vcodec) {
    if (!anomalies || anomalies.unchecked) {
      issues.push("Black/freeze check could not finish. Inspect the render before delivery.");
    } else {
      if (anomalies.blackFrames.length) {
        const sample = anomalies.blackFrames
          .slice(0, 4)
          .map((s) => `${s.startS}s–${s.endS}s (${s.durationS}s)`)
          .join(", ");
        issues.push(`Black segment(s) detected: ${sample}. Inspect these timestamps before filing.`);
      }
      if (anomalies.frozenFrames.length) {
        const sample = anomalies.frozenFrames
          .slice(0, 4)
          .map((s) => `${s.startS}s–${s.endS}s (${s.durationS}s)`)
          .join(", ");
        issues.push(`Frozen frame segment(s) detected: ${sample}. Inspect if unintended.`);
      }
    }
  }
  if (audio && !audio.unchecked && audio.issues.length) {
    for (const iss of audio.issues) {
      issues.push(`${iss.code}: ${iss.detail}`);
    }
  }
  if (audio?.speechVsBed && audio.speechVsBed.separationDb < 8) {
    issues.push(
      `LOW_SPEECH_SEPARATION: Speech (${audio.speechVsBed.speechLufs.toFixed(1)} LUFS) is only ${audio.speechVsBed.separationDb.toFixed(1)} dB above bed (${audio.speechVsBed.bedLufs.toFixed(1)} LUFS) — duck music bed further under speech.`,
    );
  }

  if (!pictures) issues.push("Picture repetition could not be checked. Inspect the master before delivery.");
  else {
    if (pictures.matches.length) issues.push(`Possible replay(s), ${listed(pictures.matches, m => `${m.at_s}s repeats ${m.from_s}s`)}. Compare each pair before filing.`);
    const stillNote = formatStillSummary(pictures);
    if (stillNote) notes.push(stillNote);
  }

  let scriptCoverage: ScriptCoverageReport | undefined;
  if (opts.expectedScript?.trim() && opts.actualWords?.length) {
    scriptCoverage = compareScriptWords(opts.expectedScript, opts.actualWords);
    if (scriptCoverage.missingWords.length || scriptCoverage.extraWords.length)
      notes.push("Script differs from projected words. Check each difference against the exported sound, including the ending.");
    if (scriptCoverage.coveragePct < 90) {
      const preview = scriptCoverage.missingWords.slice(0, 12).join(", ");
      issues.push(
        `SCRIPT_COVERAGE: Only ${scriptCoverage.coveragePct}% of expected script matched (${scriptCoverage.matchedCount}/${scriptCoverage.expectedCount} words${preview ? `; missing: ${preview}` : ""}).`,
      );
    }
  }

  const frames = p.vcodec ? await renderFrames(filePath, opts.timestamps, opts.frameWidth, Math.max(0, (p.duration || 1) - 0.05)) : undefined;

  return {
    ok: issues.length === 0,
    scope: {
      sampled_s: frames?.map(f => f.timeS) ?? [],
      script: scriptCoverage ? "Projected timeline words" : "Unchecked",
      limits: "Technical checks only. Samples do not verify playback, final pronunciation, transitions, caption placement or review changes.",
    },
    pictures,
    path: filePath,
    ...(opts.version ? { version: opts.version } : {}),
    probe: p,
    video,
    ...(anomalies ? { anomalies } : {}),
    audio,
    ...(scriptCoverage ? { scriptCoverage } : {}),
    issues,
    ...(notes.length ? { notes } : {}),
    ...(frames?.length ? { frames } : {}),
  };
}
