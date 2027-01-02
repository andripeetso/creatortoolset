import { referenceProfile } from "../editor/reference-profile";
import { storedVoiceWave } from "../editor/voice";
import { joinTimings, timingEvidence, voiceTiming, type VoiceRange } from "../editor/voice-check";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { env } from "../lib/env";
import { libraryWorkspace } from "../work/server-work";
import { startTask, awaitTask, canTakeTask, dropTask } from "../work/tasks";
import type { AuditionInput, FrameInput } from "../work/tasks/review";
import { existsSync } from "node:fs";
import type { AssetDetail, AssetKind, Collection, ShareCreated } from "../../contracts/library";
import { SFX_TYPES } from "../../contracts/sfx";
import { serverKind } from "../lib/env";
import { blobs, libraryDb } from "../library/db";
import { FINISHED, KNOWN, parseProbeMeta, probeMetaForVersions, type ProbeMeta } from "../library/query";
import { readerOf } from "../library/reader";
import { mediaFile, serveGate } from "../library/routes";
import { editingLocations, triesOn } from "../library/places";
import { isOnline, listDevices } from "../lib/devices";
import { readBalanceSync, score } from "../lib/balance";
import { DEFAULT_WEIGHT } from "../../contracts/providers";
import { FILE_DATE } from "../library/shoots";
import { assetRef, canSee } from "../library/sources";
import { pauseMotion, stretchesOf } from "../library/stretches";
import { segmentsOf, wordsOf } from "../library/transcribe";
import { inReview } from "../library/trash";
import { asTurn } from "../library/turn";
import { annotateLookJpeg, type CropPreviewSpec, type NormalizedCropBox } from "../library/look-overlay";
import { pick, str, ToolError, when, type Args, type ToolContext, type ToolModule } from "./types";

// The Media Library's tools for reading, inspecting, looking at, updating, filing and sharing clips. Search, the folder
// list and bringing a folder in are in api/mcp.ts (media_search, media_folders, media_import_folder).

/** Default and max characters of a clip's spoken words media_get hands the AI per page. */
const SAID_MAX = 12_000;
const SAID_LIMIT_MAX = 40_000;
const INSPECT_MAX_IDS = 100;
const INSPECT_TRANSCRIPT_DEFAULT = 1_500;
const INSPECT_TRANSCRIPT_MAX = 12_000;
const LOOK_MAX_TIMESTAMPS = 12;
const LOOK_DEFAULT_FRAMES = 6;
const LOOK_FRAME_TIMEOUT_MS = 12_000;
export const LOOK_BUDGET_MS = 35_000;

const enc = encodeURIComponent;
/** A clip of a source a plug-in adds (an external ref, api/library/refs.ts): the library keeps no file, folder or link of it. */
const fromSource = (id: string) => id.startsWith("ext_");
/** Finals has its own tool: its folder (the plain top-level one named Finals) is not the Media Library's to fill or share. */
const isFinals = (c: Collection) => c.kind === "manual" && c.parentId === null && c.name === "Finals";
const NOT_FINALS = "Finals is not a Media Library folder: a finished video goes there from Review or the Editor.";
const LOCAL_ONLY = "This link opens only on this computer and its network. For other people the server needs an address on the internet (PUBLIC_ORIGIN: the name of a tunnel that points at it).";

/** The account's libraries in the current workspace, as GET /api/library returns them. */
const workspaceLibraries = async (ctx: Pick<ToolContext, "json">): Promise<string[]> => {
  const libs = (await ctx.json<{ libraries: Array<{ id: string }> }>("/api/library")).libraries.map((l) => l.id);
  if (!libs.length) throw new ToolError("This account has no Media Library yet.");
  return libs;
};
/**
 * Where a clip's file is for an AI working on the user's computer: on This Mac its source path; on a server, its path on one
 * of the user's own computers and that computer's name (the AI checks it is there), never a server path.
 */
export function fileOf(versionId: string, owner: string, sourcePath?: string | null) {
  if (serverKind() === "mac") return sourcePath ? { local_path: sourcePath } : {};
  const { local, locations } = editingLocations(versionId, owner);
  return {
    ...(local ? { local_path: local.path, on_computer: local.computer } : {}),
    ...(locations.length ? { originals: locations } : {}),
  };
}

/** Interactive inspection follows the editor when possible. A mapped NAS path
 * is a candidate for a worker to check, never proof that the file is local. */
async function frameSources(versionId: string, owner: string, kind: string) {
  const { foldersOf } = await import("../editor/reach");
  const folders = foldersOf(owner);
  const row = libraryDb().prepare("SELECT COALESCE(mac_path, source_path) AS mac_path, mac_device FROM asset_versions WHERE id = ?")
    .get(versionId) as { mac_path: string | null; mac_device: string | null } | undefined;
  if (!row) return [];
  const balance = readBalanceSync(owner);
  const { local, locations } = editingLocations(versionId, owner);
  return listDevices(d => d.owner === owner && isOnline(d.id) && canTakeTask(d, kind)).flatMap(d => {
    const weight = balance.on ? balance.weights[d.id] ?? DEFAULT_WEIGHT : DEFAULT_WEIGHT;
    if (!weight) return [];
    const power = score({ host: d.id, machine: d.report?.machine, at: d.lastSeen ?? 0, never: [] }, weight);
    return triesOn({ ...row, id: versionId }, d.id, folders).map(path => ({
      device: d.id, computer: d.name, path, power, here: d.id === local?.device && path === local.path,
      confirmed: locations.some(r => r.device === d.id && r.path === path && r.state !== "unchecked"),
    }));
  }).sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || Number(b.here) - Number(a.here) || b.power - a.power);
}

/** The account's own Media Library (the first one), the one media_search reads. */
const home = async (ctx: ToolContext): Promise<string> => (await workspaceLibraries(ctx))[0]!;
const foldersOf = async (ctx: ToolContext, lib: string) => (await ctx.json<{ collections: Collection[] }>(`/api/library/${enc(lib)}/collections`)).collections;
const idOf = (v: unknown, what: string): string => {
  const id = typeof v === "string" ? v.trim() : "";
  if (!id) throw new ToolError(`Give ${what} (media_search lists them).`);
  return id;
};
/**
 * One clip's own route, as the caller. A source's clip is answered by the plug-in that adds the source, when it
 * answers this path at all: when it does not, that is said plainly, not as a clip that is gone.
 */
const clip = (ctx: ToolContext, lib: string, id: string, method = "GET", body?: unknown) =>
  ctx.json<Partial<AssetDetail> & Args>(`/api/library/${enc(lib)}/assets/${enc(id)}`, method, body).catch((e: unknown) => {
    // only "not there": what the plug-in itself refuses with (its source cannot be reached, say) is passed on in its words
    if (!fromSource(id) || !(e instanceof ToolError) || !e.message.startsWith("Not found")) throw e;
    throw new ToolError(
      method === "GET"
        ? "This clip is from a source a plug-in adds, and that source has no more to read than media_search shows."
        : "This clip is from a source a plug-in adds: it is changed where that source keeps it, not here.",
    );
  });
const shown = (d: Partial<AssetDetail>) =>
  d.description?.text
    ? { description: d.description.text, description_by: d.description.source === "user" ? "the user" : "AI", ...(d.description.ai ? { ai_description: d.description.ai } : {}) }
    : {};
const appLink = (lib: string, id: string) => `/library?library=${enc(lib)}&asset=${enc(id)}`;

/** Seconds formatted as `mm:ss` (e.g. `00:04`, `65:12`). */
function fmtMmSs(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

interface TranscriptPage {
  text: string;
  hasMore: boolean;
  nextOffsetS?: number;
}

/** Formats transcript segments as timestamped `[mm:ss-mm:ss] text` lines, paginated by start offset and character budget. */
function formatTimestampedTranscript(
  segments: ReadonlyArray<{ start: number; end: number; text: string }>,
  offsetS = 0,
  limitChars = SAID_MAX,
): TranscriptPage | null {
  const cleaned = segments
    .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text ?? "").replace(/\s+/g, " ").trim() }))
    .filter((s) => s.text.length > 0);
  if (!cleaned.length) return null;
  const remaining = offsetS > 0 ? cleaned.filter((s) => s.start >= offsetS) : cleaned;
  if (!remaining.length) return { text: "", hasMore: false };
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < remaining.length; i++) {
    const seg = remaining[i]!;
    const line = `[${fmtMmSs(seg.start)}-${fmtMmSs(seg.end)}] ${seg.text}`;
    const extra = lines.length ? 1 + line.length : line.length;
    if (used + extra > limitChars) {
      if (lines.length === 0) {
        lines.push(line.slice(0, limitChars));
        const next = remaining[i + 1];
        if (next) {
          const nextOffsetS = next.start > seg.start ? next.start : Math.max(next.start, seg.end);
          return { text: lines.join("\n"), hasMore: true, nextOffsetS };
        }
        return { text: lines.join("\n"), hasMore: false };
      }
      return { text: lines.join("\n"), hasMore: true, nextOffsetS: seg.start };
    }
    lines.push(line);
    used += extra;
  }
  return { text: lines.join("\n"), hasMore: false };
}

/** Computes fraction of clip duration covered by spoken transcript segments (0..1, merging overlaps). */
function computeSpeechShare(segments: ReadonlyArray<{ start: number; end: number; text: string }>, durationS?: number): number {
  const intervals = segments
    .filter((s) => String(s.text ?? "").trim().length > 0 && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .map((s) => [Math.max(0, s.start), Math.max(0, s.end)] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  if (!intervals.length) return 0;
  let covered = 0;
  let [curStart, curEnd] = intervals[0]!;
  for (let i = 1; i < intervals.length; i++) {
    const [s, e] = intervals[i]!;
    if (s <= curEnd) curEnd = Math.max(curEnd, e);
    else {
      covered += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  covered += curEnd - curStart;
  if (!durationS || durationS <= 0) return covered > 0 ? 1 : 0;
  return Math.round(Math.min(1, Math.max(0, covered / durationS)) * 1000) / 1000;
}

/** Resolves a version_id to its asset_id within a specific library (excluding left-hidden clips). */
function resolveVersionToAsset(libraryId: string, versionId: string): string | null {
  const row = libraryDb()
    .prepare("SELECT a.id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.library_id = ? AND a.left_hidden_at IS NULL")
    .get(versionId, libraryId) as { id: string } | undefined;
  return row?.id ?? null;
}


export async function inspectableVersions(ctx: Pick<ToolContext, "json" | "user">, versionIds: string[]) {
  const allowedLibs = new Set(await workspaceLibraries(ctx));
  const db = libraryDb();
  const rows = db
    .prepare(
      `SELECT v.id AS version_id, a.id AS asset_id, a.library_id, a.title, a.kind,
              CASE WHEN ${FINISHED} THEN NULL ELSE a.roll END AS roll,
              v.state, v.probe, v.bytes, v.source_path, ${FILE_DATE} AS filmed_at,
              ${KNOWN("v.id")} AS description,
              (SELECT group_concat(tag, char(31)) FROM asset_tags t WHERE t.asset_id = a.id) AS tags
       FROM asset_versions v
       JOIN assets a ON a.id = v.asset_id
       WHERE v.id IN (SELECT value FROM json_each(?))
         AND a.trashed_at IS NULL
         AND a.left_hidden_at IS NULL`,
    )
    .all(JSON.stringify(versionIds)) as Array<{
    version_id: string;
    asset_id: string;
    library_id: string;
    title: string;
    kind: AssetKind;
    roll: "a" | "b" | null;
    state: string;
    probe: string | null;
    bytes: number | null;
    source_path: string | null;
    filmed_at: number | null;
    description: string | null;
    tags: string | null;
  }>;

  const byVersion = new Map(rows.map((r) => [r.version_id, r]));
  const viewers = new Map<string, Awaited<ReturnType<typeof readerOf>>>();
  const visible: typeof rows = [];
  const missing: string[] = [];
  for (const vid of versionIds) {
    const r = byVersion.get(vid);
    if (!r || !allowedLibs.has(r.library_id)) {
      missing.push(vid);
      continue;
    }
    if (!viewers.has(r.library_id)) viewers.set(r.library_id, await readerOf(ctx.user.username, r.library_id));
    const viewer = viewers.get(r.library_id);
    if (!viewer || !(await canSee(viewer, assetRef(r.library_id, r.asset_id, r.version_id)))) {
      missing.push(vid);
      continue;
    }
    visible.push(r);
  }
  return { visible, missing, db };
}

type AudibleVersion = Awaited<ReturnType<typeof inspectableVersions>>["visible"][number];

/** Existing audio only. Use the same visibility, serving, work placement and local path checks as a picture. */
export async function auditionClip(ctx: ToolContext, row: AudibleVersion, at: number, duration: number, until: number) {
  const { REVIEW_AUDIO } = await import("../work/tasks/review");
  const id = row.version_id;
  const play = mediaFile(id, "play");
  const gate = play && await serveGate(id, "play", play);
  const copy = play?.key && gate?.ok ? await blobs.localCopy(play.key).catch(() => null) : null;
  const sources: Array<{ src: string; device?: string; paths?: { src: string }; basis: string }> = [];
  if (copy && existsSync(copy)) sources.push({ src: copy, basis: play?.what ?? "playback" });
  if (serverKind() === "mac" && gate?.ok !== false && row.source_path)
    sources.push({ src: "", paths: { src: row.source_path }, basis: "local" });
  for (const local of await frameSources(id, ctx.user.username, REVIEW_AUDIO))
    sources.push({ src: "", device: local.device, paths: { src: local.path }, basis: "local" });
  for (const [i, { basis, ...source }] of sources.entries()) {
    const wait = (until - Date.now()) / (sources.length - i);
    if (wait <= 0) break;
    const data = await auditionAudio(ctx.user.username, libraryWorkspace(row.library_id), {
      ...source, at, duration, versionId: id, clipId: row.asset_id,
      ...(source.paths && row.bytes ? { sizes: { src: row.bytes } } : {}),
    }, wait);
    if (data) return { basis, data };
  }
}

/** Run the same placed audio task for an authorized library, Review or editor file. */
export async function auditionAudio(actor: string, workspace: string | null, input: Omit<AuditionInput, "out">, wait = LOOK_BUDGET_MS) {
  const { REVIEW_AUDIO } = await import("../work/tasks/review");
  const ref = randomUUID();
  const dir = path.join(env.dataDir, "editor", "looks", ref);
  const out = path.join(dir, "audition.mp3");
  try {
    const job = await startTask(REVIEW_AUDIO, ref, actor, workspace, { ...input, out });
    if (job.state === "queued" && (job.line || await awaitTask(job.id, wait, { returnOnRetry: true }) !== "done")) return;
    const audio = await readFile(out);
    if (audio.length) return audio.toString("base64");
  } catch {
    // Missing or disconnected media leaves the other ranges available.
    return;
  } finally {
    dropTask(REVIEW_AUDIO, ref);
    await rm(dir, { recursive: true, force: true });
  }
}

/** A page holds about 600 KB of sound before base64. The next page resumes inside a long take. */
async function auditionPage(ctx: ToolContext, ids: string[], ranges: VoiceRange[], visible: AudibleVersion[], offset: number) {
  const clips: Args[] = [];
  const blocks: Args[] = [];
  const until = Date.now() + LOOK_BUDGET_MS;
  let position = 0;
  for (const [i, range] of ranges.entries()) {
    const start = position;
    position += range.out_s - range.in_s;
    if (position <= offset) continue;
    const at = range.in_s + Math.max(0, offset - start);
    const remaining = offset + 30 - Math.max(start, offset);
    if (remaining <= 0 || Date.now() >= until) return { clips, blocks, next_audition_offset_s: Math.max(offset, start) };
    const end = Math.min(range.out_s, at + remaining);
    const id = ids[i]!;
    const row = visible.find(r => r.version_id === id);
    const clip = row && (row.kind === "audio" || row.kind === "video") ? await auditionClip(ctx, row, at, end - at, until) : undefined;
    clips.push({ take: i + 1, version_id: id, in_s: at, out_s: end, ...(clip ? { basis: clip.basis } : { unavailable: true }) });
    if (clip) blocks.push({ type: "text", text: `Take ${i + 1} · ${at}–${end}s · ${clip.basis}` },
      { type: "audio", mimeType: "audio/mpeg", data: clip.data });
    if (end < range.out_s) return { clips, blocks, next_audition_offset_s: offset + 30 };
  }
  return { clips, blocks };
}

export const libraryTools: ToolModule = {
  defs: [
    {
      name: "media_get",
      description:
        "One Media Library clip by its id, asset_id, or version_id (media_search and media_import_folder give them): title, kind, length, technical probe metadata, when it was shot, roll (a or b, as the app sorted it) or finished, tags, its description in full, timestamped transcript segments ([mm:ss-mm:ss] text, paginated via transcript_offset_s / transcript_limit_chars up to 40,000 chars), its folders and its link in the app. A clip from a plug-in's source comes with what that source has.",
      inputSchema: {
        type: "object",
        properties: {
          id: str,
          asset_id: str,
          version_id: str,
          timing: { type: "string", enum: ["words", "segments"], description: "Also return precise timestamps in seconds. Falls back to segments when words are unavailable." },
          timing_offset: { type: "integer", minimum: 0, description: "Resume the timing list at next_timing_offset." },
          transcript_offset_s: { type: "number", description: "Start reading transcript segments at or after this second (default 0)." },
          transcript_limit_chars: { type: "integer", description: "Max transcript characters to return (default 12000, max 40000)." },
        },
      },
    },
    {
      name: "voice_check",
      description: "Check dry narration, including trimmed takes, in playback order. For audible comparisons of dry takes or finished mixes use audition with ranges. Find long pauses, total gaps at joins and ranges that cut into a sound, using existing waveforms or transcript estimates. No generation, edits or charges.",
      inputSchema: {
        type: "object",
        properties: {
          version_ids: { type: "array", items: str, minItems: 1, maxItems: INSPECT_MAX_IDS },
          ranges: { type: "array", items: { type: "object", properties: { in_s: { type: "number", minimum: 0 }, out_s: { type: "number", exclusiveMinimum: 0 } }, required: ["in_s", "out_s"] }, description: "One source range per take in order. Omit for whole recordings. Assumes normal playback speed." },
          motion_samples: { type: "boolean", description: "Read raw sampled grey deltas for each arbitrary range, even without speech. Provide ranges. Sample i is at (first_frame+i)/fps seconds and compares with the preceding frame. Missing samples are unknown." },
          motion: { type: "boolean", description: "Include visual activity during each pause. peak_delta measures the greatest frame-to-frame mean grey change (0–255). motion gives the maximum relative average of overlapping shots (0–1). Null means missing coverage." },
          audition: { type: "boolean", description: "Return MP3s from the specified source ranges as separate audio blocks, in order. Include context in the ranges. No gain or padding applied. 30 seconds per page." },
          audition_offset_s: { type: "number", minimum: 0, description: "Resume the same ranges at next_audition_offset_s." },
          padding_s: { type: "array", items: { type: "number" }, description: "Extra seconds between takes. Negative for overlap. Default zero." },
          target_s: { type: "number", minimum: 0, description: "Optional intended pause. Return how much longer or shorter each gap is. No audio is changed." },
          minimum_s: { type: "number", exclusiveMinimum: 0, description: "Flag gaps at least this long. Default 0.85 seconds." },
        },
        required: ["version_ids"],
      },
    },
    {
      name: "media_inspect",
      description:
        "Batch-inspect 1 to 100 Media Library clips by version_ids in one call: per-clip technical probe metadata, speechShare (0..1), description, tags, optional shots (stretches with flaws and descriptions), timestamped transcript preview, and an aggregate shootSummary (clipCount, totalDurationS, orientations, mixedOrientation, hasSpeech, speechClipCount, silentClipCount, stillCount, audioOnlyCount, dominantResolution).",
      inputSchema: {
        type: "object",
        properties: {
          version_ids: { type: "array", items: str, minItems: 1, maxItems: INSPECT_MAX_IDS, description: "1 to 100 clip version_ids to inspect." },
          include_transcripts: { type: "boolean", description: "Include timestamped transcript preview per clip (default true)." },
          transcript_chars_per_clip: { type: "integer", description: "Max transcript preview characters per clip (default 1500, max 12000)." },
          reference_profile: { type: "boolean", description: "Summarize a reference clip’s opening, camera labels, timing by thirds, pauses and transcript pace from existing analysis. Pair with scene_inspect for sampled motion, colour and sound." },
          include_shots: { type: "boolean", description: "Include shot stretches, flaws, and descriptions from stretches table (default false)." },
        },
        required: ["version_ids"],
      },
    },
    {
      name: "media_look",
      description:
        "Visually inspect a raw Media Library video or image by version_id: returns JPEG frames directly (bounded to 768px long edge) so you can see framing, lighting, and subjects before editing. For videos, pass up to 12 timestamps in times_s (seconds) or omit to evenly sample up to 6 frames across the clip. For images, returns the still image directly. Pass grid: true to overlay a subtle 0.0..1.0 coordinate ruler grid, and/or crop_preview: { aspect?, x?, y?, zoom?, mode? } to preview an exact crop window (mode 'overlay' dims outside and outlines the window; mode 'crop' returns the exact cropped pixels) along with normalized crop coordinates.",
      inputSchema: {
        type: "object",
        properties: {
          version_id: str,
          times_s: { type: "array", items: { type: "number" }, maxItems: LOOK_MAX_TIMESTAMPS, description: "Optional up to 12 timestamps in seconds (videos only)." },
          grid: { type: "boolean", description: "Overlay a subtle normalized 0.0..1.0 coordinate grid with edge ruler ticks." },
          crop_preview: {
            type: "object",
            description: "Preview an exact crop window on the returned frames.",
            properties: {
              aspect: { description: "Target aspect ratio e.g. '9:16', '1:1', '4:5', '16:9', or numeric ratio (default '9:16')." },
              x: { type: "number", description: "Horizontal crop center in 0..1 (default 0.5)." },
              y: { type: "number", description: "Vertical crop center in 0..1 (default 0.5)." },
              zoom: { type: "number", description: "Zoom factor >= 1 inside the aspect window (default 1)." },
              mode: { type: "string", enum: ["overlay", "crop"], description: "'overlay' (default) dims exterior + draws crop box; 'crop' outputs cropped pixels." },
            },
          },
        },
        required: ["version_id"],
      },
    },
    {
      name: "media_update",
      description:
        'Change a clip\'s title, tags or description. tags is the whole list (a tag left out is removed); description "" removes the user\'s own, so the AI\'s shows again. A-roll and B-roll are sorted by the app, never set here. blur_faces "yes" marks the clip for Face Blur (its blurred copy is made on the user\'s Mac and plays in its place once ready), "no" keeps it as filmed.',
      inputSchema: { type: "object", properties: { id: str, title: str, tags: { type: "array", items: str }, description: str, blur_faces: { type: "string", enum: ["yes", "no"] } }, required: ["id"] },
    },
    {
      name: "media_add_to_folder",
      description:
        "Make a plain Media Library folder (name) or put clips (their ids) in one: folder = a plain folder's id (media_folders, kind manual), or name = a new plain folder to make (clips optional). Folders go inside folders: with name, parent = the id of the plain folder the new one is made in (media_folder_change moves one there is). A folder asked for \"here\" goes inside the folder the user has open (the f= of the page they are on). Sorting one thing two ways (horizontal or vertical, then long or short) is folders inside folders, never one folder per pair with both names in it; a new way to sort what you sorted before goes inside or in place of those folders (media_folder_change moves, renames or deletes them), not beside them. Never Finals.",
      inputSchema: { type: "object", properties: { clips: { type: "array", items: str }, folder: str, name: str, parent: str } },
    },
    {
      name: "media_folder_change",
      description:
        'Rename, move or delete a Media Library folder there is (folder = its id, media_folders): name = its new name; parent = the id of the plain folder it moves into, or "top" for the top level; delete: true = the folder goes, and only the folder: its clips stay in the library and in their other folders, and the folders in it move up one level; restore: true = a folder deleted in the last ten minutes comes back as it was, with its clips and its folders (folder = the id the delete answered). It never deletes a clip. Use it to tidy up: a folder the user no longer wants, or folders of yours that a new way of sorting replaces. Never Finals.',
      inputSchema: { type: "object", properties: { folder: str, name: str, parent: str, delete: { type: "boolean" }, restore: { type: "boolean" } }, required: ["folder"] },
    },
    {
      name: "media_smart_folder",
      description:
        'Make a Media Library folder sort itself: rule = what goes in it and how to tell, in the user\'s own words ("phone gameplay: touch buttons in the corners, the picture wider than 16:9"). The app then files every clip that fits, now and as new ones come in; clips the user puts in or takes out by hand stay as they left them. folder = a plain folder\'s id (media_folders, kind manual), or name = a new folder to make. rule "" stops it: the clips it filed leave the folder.',
      inputSchema: { type: "object", properties: { rule: str, folder: str, name: str }, required: ["rule"] },
    },
    {
      name: "media_share",
      description:
        "A share link to one clip or one folder (its id) for people without an account: they can watch, and with download: true also download the files. days = how long the link lasts (default 7, max 90). The user is asked first. Make one only when the user asks for a link to give other people, never to reach a file for your own work: tools take the clip's id or version_id, and media_get gives local_path when the file is on the user's computer (on_computer names it on a server).",
      inputSchema: { type: "object", properties: { clip: str, folder: str, download: { type: "boolean" }, days: { type: "integer" } } },
    },
    {
      name: "find_sound_effects",
      description:
        "Add free sound effects (CC0, with their source and licence) to the Media Library's Sound effects folder. type: whoosh, swipe, pop, click, hit, riser, ding, glitch, typing, camera, paper, notification or transition. words: what it should sound like. count: how many (5 by default, 10 at most). Answers the sounds added and how many matched.",
      inputSchema: {
        type: "object",
        properties: { type: { type: "string", enum: [...SFX_TYPES] }, words: str, count: { type: "integer" } },
      },
    },
  ],
  handlers: {
    find_sound_effects: async (a, ctx) => {
      return ctx.json<Args>("/api/sfx/find", "POST", pick(a, ["type", "words", "count"]));
    },
    media_get: async (a, ctx) => {
      const rawId = typeof a.id === "string" ? a.id.trim() : "";
      const explicitAsset = typeof a.asset_id === "string" ? a.asset_id.trim() : "";
      const explicitVersion = typeof a.version_id === "string" ? a.version_id.trim() : "";
      const given = rawId || explicitAsset || explicitVersion;
      if (!given) throw new ToolError("Give the clip's id (media_search lists them).");
      const offsetS = a.transcript_offset_s == null ? 0 : Number(a.transcript_offset_s);
      if (!Number.isFinite(offsetS) || offsetS < 0) throw new ToolError("transcript_offset_s must be a non-negative number.");
      const rawLimit = a.transcript_limit_chars == null ? SAID_MAX : Number(a.transcript_limit_chars);
      if (!Number.isFinite(rawLimit) || rawLimit < 1) throw new ToolError("transcript_limit_chars must be a positive integer.");
      const limitChars = Math.min(SAID_LIMIT_MAX, Math.floor(rawLimit));

      const lib = await home(ctx);
      let assetId = given;
      let d: Partial<AssetDetail> & Args;
      if (explicitVersion && !rawId && !explicitAsset) {
        const resolved = resolveVersionToAsset(lib, explicitVersion);
        if (!resolved) throw new ToolError("Not found, or not this account's.");
        assetId = resolved;
        d = await clip(ctx, lib, assetId);
      } else {
        try {
          d = await clip(ctx, lib, assetId);
        } catch (e: unknown) {
          if (!fromSource(assetId) && e instanceof ToolError && e.message.startsWith("Not found")) {
            const resolved = resolveVersionToAsset(lib, assetId);
            if (resolved) {
              assetId = resolved;
              d = await clip(ctx, lib, assetId);
            } else {
              throw e;
            }
          } else {
            throw e;
          }
        }
      }

      const resolvedAssetId = typeof d.id === "string" && d.id ? d.id : assetId;
      const probe = d.versionId && !fromSource(resolvedAssetId) ? probeMetaForVersions(libraryDb(), [d.versionId], lib).get(d.versionId) : undefined;
      const file =
        d.versionId && !fromSource(resolvedAssetId)
          ? fileOf(d.versionId, ctx.user.username, (libraryDb().prepare("SELECT source_path FROM asset_versions WHERE id = ?").get(d.versionId) as { source_path: string | null } | undefined)?.source_path)
          : {};
      const page = formatTimestampedTranscript(d.transcript?.segments ?? [], offsetS, limitChars);
      if (a.timing !== undefined && a.timing !== "words" && a.timing !== "segments") throw new ToolError("Choose words or segments for timing.");
      const offset = a.timing_offset ?? 0;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new ToolError("Give a non-negative integer for timing_offset.");
      const words = a.timing === "words" && d.versionId && !fromSource(resolvedAssetId) ? wordsOf(libraryDb(), d.versionId) : null;
      const times = words?.length ? words : d.transcript?.segments ?? [];
      const next = offset + 250;
      const hearing = (d.jobs ?? []).find((j) => j.kind === "transcribe" && j.state !== "done");
      // a source's clip opens where its plug-in says (link in its answer), not on the library's page
      const link = fromSource(resolvedAssetId) ? (typeof d.link === "string" ? d.link : undefined) : appLink(lib, resolvedAssetId);
      return {
        ...pick(d, ["id", "versionId", "title", "kind", "state", "durationS", "roll", "finished", "tags"]),
        ...file,
        ...(probe ? { probe } : {}),
        ...(a.timing ? {
          timing: words?.length ? "words" : "segments",
          timestamps: times.slice(offset, next).map(t => "w" in t ? [t.s, t.e, t.w] : [t.start, t.end, t.text]),
          ...(times.length > next ? { next_timing_offset: next } : {}),
        } : {}),
        ...(d.capturedAt ? { captured: when(d.capturedAt) } : {}),
        ...shown(d),
        ...(page
          ? {
              transcript: page.text,
              has_more: page.hasMore,
              ...(page.hasMore && page.nextOffsetS !== undefined ? { next_offset_s: page.nextOffsetS } : {}),
            }
          : {}),
        ...(!page && hearing ? { note: `No transcript yet: its transcript is ${hearing.state === "needs_key" ? "waiting" : hearing.state}${hearing.error ? ` (${hearing.error})` : ""}.` } : {}),
        ...(d.collections?.length ? { folders: d.collections.map((c) => ({ id: c.id, name: c.name })) } : {}),
        ...(link ? { link } : {}),
      };
    },
    voice_check: async (a, ctx) => {
      const ids = a.version_ids;
      if (!Array.isArray(ids) || !ids.length || ids.length > INSPECT_MAX_IDS || ids.some(id => typeof id !== "string" || !id.trim()))
        throw new ToolError("Give 1 to 100 narration version_ids in playback order.");
      const minimum = a.minimum_s ?? 0.85;
      if (typeof minimum !== "number" || !Number.isFinite(minimum) || minimum <= 0) throw new ToolError("Give a positive minimum_s in seconds.");
      const padding = a.padding_s ?? Array(ids.length - 1).fill(0);
      if (!Array.isArray(padding) || padding.length !== ids.length - 1 || padding.some(n => !Number.isFinite(n)))
        throw new ToolError("Give one finite padding_s value per join.");
      const ranges = a.ranges as VoiceRange[] | undefined;
      if (ranges !== undefined && (!Array.isArray(ranges) || ranges.length !== ids.length ||
        ranges.some(r => !r || !Number.isFinite(r.in_s) || !Number.isFinite(r.out_s) || r.in_s < 0 || r.out_s <= r.in_s)))
        throw new ToolError("Give one range per take, with 0 ≤ in_s < out_s.");
      if (a.motion_samples === true && !ranges) throw new ToolError("Give ranges for motion samples.");
      if (a.audition === true && !ranges) throw new ToolError("Give ranges for the audio to listen to.");
      const offset = a.audition_offset_s ?? 0;
      if (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0) throw new ToolError("Give a non-negative audition_offset_s.");
      const target = a.target_s;
      if (target !== undefined && (typeof target !== "number" || !Number.isFinite(target) || target < 0))
        throw new ToolError("Give a non-negative target_s.");
      const difference = (gap: number | null) => target === undefined || gap == null ? {} : { over_target_s: Math.round((gap - target) * 1000) / 1000 };
      const { visible, db } = await inspectableVersions(ctx, [...new Set<string>(ids)]);
      const motion = new Map<string, ReturnType<typeof pauseMotion>>();
      const takes: ReturnType<typeof voiceTiming>[] = ids.map(() => null);
      const evidence: ReturnType<typeof timingEvidence>[] = ids.map(() => "unknown");
      for (const r of visible) {
        const id = r.version_id;
        if ((a.motion === true || a.motion_samples === true) && r.kind === "video") motion.set(id, pauseMotion(db, id));
        const wave = await storedVoiceWave(id);
        const words = wordsOf(db, id), segments = segmentsOf(db, id);
        const duration = parseProbeMeta(r.probe, { kind: r.kind, fileSizeBytes: r.bytes })?.durationS;
        for (const [i, requested] of ids.entries()) {
          if (id !== requested) continue;
          takes[i] = voiceTiming(wave, words, segments, duration, minimum, ranges?.[i]);
          evidence[i] = timingEvidence(takes[i], wave, duration, ranges?.[i]);
        }
      }
      const report = {
        minimum_s: minimum,
        ...(target === undefined ? {} : { target_s: target }),
        takes: takes.map((timing, i) => ({
          version_id: ids[i], ...(ranges ? { range: ranges[i] } : {}),
          ...(a.motion_samples === true && ranges ? { range_motion: motion.get(ids[i])?.(ranges[i]!.in_s, ranges[i]!.out_s, true) ?? null } : {}),
          timing_evidence: evidence[i],
          ...(timing ? { ...timing, pauses: timing.pauses.map(g => ({ ...g, ...difference(g.duration_s), ...(a.motion === true ? motion.get(ids[i])?.(g.start_s, g.end_s) : {}) })) } : { unavailable: true }),
        })),
        joins: joinTimings(takes, padding, minimum).map(j => ({ ...j, ...difference(j.total_s) })),
        note: "Listen at these points before changing the cut. Waveform estimates use quiet peaks near -41 dBFS. Words and segments only estimate gaps in speech. Unavailable means missing access, timing or audible signal. For missing waveforms, run voice_prepare with those version_ids and check again after processing. Pause times are in the source file. Handles reflect the selected range. cuts_into_sound marks a range that starts or ends while the voice is sounding, within resolution_s. Move that edge into the nearest quiet unless the two takes run on. A negative join means speech may overlap. Check intentional holds against the actual edit.",
      };
      if (!ranges || a.audition !== true) return report;
      const { blocks, ...audition } = await auditionPage(ctx, ids, ranges, visible, offset);
      return [{ type: "text", text: JSON.stringify({ ...report, ...audition }, null, 1) }, ...blocks];
    },
    media_inspect: async (a, ctx) => {
      if (!Array.isArray(a.version_ids)) throw new ToolError("Give version_ids: 1 to 100 clip version ids (from media_search or media_import_folder).");
      const versionIds = [...new Set(a.version_ids.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean))];
      if (!versionIds.length) throw new ToolError("Give version_ids: 1 to 100 clip version ids (from media_search or media_import_folder).");
      if (versionIds.length > INSPECT_MAX_IDS) throw new ToolError(`Give at most ${INSPECT_MAX_IDS} version_ids per media_inspect call.`);
      const includeTranscripts = a.include_transcripts !== false;
      const rawChars = a.transcript_chars_per_clip == null ? INSPECT_TRANSCRIPT_DEFAULT : Number(a.transcript_chars_per_clip);
      if (!Number.isFinite(rawChars) || rawChars < 1) throw new ToolError("transcript_chars_per_clip must be a positive integer.");
      const transcriptChars = Math.min(INSPECT_TRANSCRIPT_MAX, Math.floor(rawChars));
      const includeShots = a.include_shots === true;

      const { visible, missing, db } = await inspectableVersions(ctx, versionIds);
      const clips: Array<Args & { kind: AssetKind; probe?: ProbeMeta; speechShare: number }> = [];
      for (const r of visible) {
        const probe = parseProbeMeta(r.probe, { kind: r.kind, fileSizeBytes: r.bytes });
        const segs = segmentsOf(db, r.version_id);
        const speechShare = computeSpeechShare(segs, probe?.durationS);
        const transcriptPage = includeTranscripts ? formatTimestampedTranscript(segs, 0, transcriptChars) : null;
        const shots = includeShots || a.reference_profile === true
          ? stretchesOf(db, r.version_id).map((s) => ({
              seg: s.seg,
              startS: s.a,
              endS: s.b,
              clean: s.flaws.length === 0,
              ...(s.flaws.length ? { flaws: s.flaws } : {}),
              ...(s.text ? { description: s.text } : {}),
              ...(s.quality !== null ? { quality: s.quality } : {}),
              ...(s.camera ? { camera: s.camera } : {}),
            }))
          : undefined;
        const roll = r.roll && !inReview(r.asset_id) ? r.roll : undefined;
        const captured = r.filmed_at ? when(r.filmed_at) : undefined;
        const tags = r.tags ? r.tags.split("\x1f").filter(Boolean) : [];
        clips.push({
          versionId: r.version_id,
          assetId: r.asset_id,
          title: r.title,
          kind: r.kind,
          ...(roll ? { roll } : {}),
          state: r.state,
          ...fileOf(r.version_id, ctx.user.username, r.source_path),
          ...(captured ? { captured } : {}),
          ...(probe ? { probe } : {}),
          speechShare,
          ...(r.description ? { description: r.description } : {}),
          tags,
          ...(a.reference_profile === true && { reference_profile: referenceProfile(shots ?? [], includeTranscripts ? segs : [], probe?.durationS) }),
          ...(includeShots ? { shots: shots ?? [] } : {}),
          ...(transcriptPage ? { transcript: transcriptPage.text, ...(transcriptPage.hasMore ? { transcript_has_more: true } : {}) } : {}),
        });
      }

      const orientations = { portrait: 0, landscape: 0, square: 0 };
      const resCounts = new Map<string, { count: number; durationS: number }>();
      let totalDurationS = 0;
      let speechClipCount = 0;
      let silentClipCount = 0;
      let stillCount = 0;
      let audioOnlyCount = 0;
      for (const c of clips) {
        const dur = c.probe?.durationS ?? 0;
        totalDurationS += dur;
        if (c.probe?.orientation) orientations[c.probe.orientation]++;
        if (c.probe?.width && c.probe?.height) {
          const res = `${c.probe.width}x${c.probe.height}`;
          const prev = resCounts.get(res) ?? { count: 0, durationS: 0 };
          resCounts.set(res, { count: prev.count + 1, durationS: prev.durationS + dur });
        }
        if (c.kind === "image") {
          stillCount++;
        } else {
          if (c.kind === "audio" || (c.probe?.hasAudio === true && c.probe?.hasVideo === false)) audioOnlyCount++;
          if (c.speechShare > 0) speechClipCount++;
          else if (c.kind === "video" || c.kind === "audio") silentClipCount++;
        }
      }
      const nonZeroOrientations = [orientations.portrait, orientations.landscape, orientations.square].filter((n) => n > 0).length;
      const dominantResolution = [...resCounts.entries()].sort((a, b) => b[1].count - a[1].count || b[1].durationS - a[1].durationS)[0]?.[0] ?? null;

      return {
        clips,
        ...(missing.length ? { missing } : {}),
        shootSummary: {
          clipCount: clips.length,
          totalDurationS: Math.round(totalDurationS * 100) / 100,
          orientations,
          mixedOrientation: nonZeroOrientations >= 2,
          hasSpeech: speechClipCount > 0,
          speechClipCount,
          silentClipCount,
          stillCount,
          audioOnlyCount,
          dominantResolution,
        },
      };
    },
    media_look: async (a, ctx) => {
      const requestedId = idOf(a.version_id, "version_id");
      const wantGrid = a.grid === true;
      let cropPreview: CropPreviewSpec | undefined;
      if (a.crop_preview !== undefined && a.crop_preview !== null) {
        if (typeof a.crop_preview !== "object" || Array.isArray(a.crop_preview)) {
          throw new ToolError("crop_preview must be an object { aspect?, x?, y?, zoom?, mode? }.");
        }
        const cp = a.crop_preview as Record<string, unknown>;
        if (cp.mode !== undefined && cp.mode !== "overlay" && cp.mode !== "crop") {
          throw new ToolError("crop_preview.mode must be 'overlay' or 'crop'.");
        }
        cropPreview = {
          ...(typeof cp.aspect === "string" || typeof cp.aspect === "number" ? { aspect: cp.aspect } : {}),
          ...(typeof cp.x === "number" && Number.isFinite(cp.x) ? { x: cp.x } : {}),
          ...(typeof cp.y === "number" && Number.isFinite(cp.y) ? { y: cp.y } : {}),
          ...(typeof cp.zoom === "number" && Number.isFinite(cp.zoom) ? { zoom: cp.zoom } : {}),
          ...(cp.mode === "overlay" || cp.mode === "crop" ? { mode: cp.mode } : {}),
        };
      }
      let requestedTimes: number[] | undefined;
      if (a.times_s !== undefined && a.times_s !== null) {
        if (!Array.isArray(a.times_s)) throw new ToolError("times_s must be a list of non-negative timestamps in seconds (at most 12).");
        if (a.times_s.length > LOOK_MAX_TIMESTAMPS) throw new ToolError(`Give at most ${LOOK_MAX_TIMESTAMPS} timestamps in times_s.`);
        requestedTimes = a.times_s.map((t) => Number(t));
        if (requestedTimes.some((t) => !Number.isFinite(t) || t < 0)) {
          throw new ToolError("times_s must be a list of non-negative timestamps in seconds (at most 12).");
        }
      }

      const allowedLibs = new Set(await workspaceLibraries(ctx));
      const db = libraryDb();
      type LookRow = {
        version_id: string;
        asset_id: string;
        library_id: string;
        title: string;
        kind: AssetKind;
        probe: string | null;
        bytes: number | null;
        source_path: string | null;
      };
      const row = (db
        .prepare(
          `SELECT v.id AS version_id, a.id AS asset_id, a.library_id, a.title, a.kind, v.probe, v.bytes, v.source_path
           FROM asset_versions v JOIN assets a ON a.id = v.asset_id
           WHERE v.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`,
        )
        .get(requestedId) ??
        db
          .prepare(
            `SELECT v.id AS version_id, a.id AS asset_id, a.library_id, a.title, a.kind, v.probe, v.bytes, v.source_path
             FROM assets a JOIN asset_versions v ON v.id = a.current_version_id
             WHERE a.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`,
          )
          .get(requestedId)) as LookRow | undefined;

      if (!row || !allowedLibs.has(row.library_id)) throw new ToolError("Not found, or not this account's.");
      const viewer = await readerOf(ctx.user.username, row.library_id);
      if (!viewer || !(await canSee(viewer, assetRef(row.library_id, row.asset_id, row.version_id)))) {
        throw new ToolError("Not found, or not this account's.");
      }
      if (row.kind !== "video" && row.kind !== "image") {
        throw new ToolError("media_look only works on video and image clips.");
      }

      const probe = parseProbeMeta(row.probe, { kind: row.kind, fileSizeBytes: row.bytes });
      let turn = 0;
      if (row.probe) {
        try {
          turn = asTurn((JSON.parse(row.probe) as { turn?: unknown }).turn);
        } catch {
          turn = 0;
        }
      }

      const original = fileOf(row.version_id, ctx.user.username, row.source_path);
      const play = mediaFile(row.version_id, "play");
      const gate = play ? await serveGate(row.version_id, "play", play) : null;
      let mediaPath: string | null = null;
      let thumbFallback = false;
      if (play?.key && gate?.ok) {
        const p = await blobs.localCopy(play.key).catch(() => null);
        if (p && existsSync(p)) mediaPath = p;
      }
      if (!mediaPath && serverKind() === "mac" && gate?.ok !== false && row.source_path && existsSync(row.source_path)) {
        mediaPath = row.source_path;
      }
      const { REVIEW_FRAME } = await import("../work/tasks/review");
      // serveGate controls the server copy. A computer can inspect its own original
      // with Upload off. The frame task carries no server file or download key.
      const candidates = !mediaPath ? await frameSources(row.version_id, ctx.user.username, REVIEW_FRAME) : [];
      if (candidates.length) {
        const ws = libraryWorkspace(row.library_id);
        const still = row.kind === "image";
        const duration = probe?.durationS ?? 0;
        const count = Math.min(LOOK_DEFAULT_FRAMES, Math.max(1, Math.ceil(duration)));
        const times = still ? [0] : requestedTimes?.length ? requestedTimes : Array.from({ length: count }, (_, i) => ((i + 0.5) * duration) / count);
        const until = Date.now() + LOOK_BUDGET_MS;
        const frames = [];
        const images = [];
        let cropBox: NormalizedCropBox | undefined;
        for (const at of times) {
          // Keep the successful computer first. A decode failure at one timestamp
          // doesn't rule out a different frame from the same file.
          for (let left = candidates.length; left > 0 && Date.now() < until; left--) {
            const held = candidates[0]!;
            const ref = randomUUID();
            const dir = path.join(env.dataDir, "editor", "looks", ref);
            const out = path.join(dir, "frame.jpg");
            try {
              const input: FrameInput = {
                at,
                src: "",
                out,
                still,
                inspect: { turn },
                device: held.device,
                paths: { src: held.path },
                versionId: row.version_id,
                clipId: row.asset_id,
                ...(row.bytes ? { sizes: { src: row.bytes } } : {}),
              };
              const job = await startTask(REVIEW_FRAME, ref, ctx.user.username, ws, input);
              if (job.state === "queued") {
                const wait = (until - Date.now()) / left;
                const status = job.line ? "waiting" : await awaitTask(job.id, wait, { returnOnRetry: true });
                if (status === "waiting") {
                  candidates.shift();
                  continue;
                }
                if (status === "failed") throw new Error("Frame unavailable");
              }
              const actual = Number(await readFile(out + ".time", "utf8"));
              const rawBytes = await readFile(out);
              if (!Number.isFinite(actual) || rawBytes[0] !== 255 || rawBytes[1] !== 216) throw new Error("No frame returned");
              const annotated = await annotateLookJpeg(rawBytes, { grid: wantGrid, cropPreview });
              if (annotated.cropBox) cropBox ??= annotated.cropBox;
              const label = still ? row.title : row.title + " at " + actual + "s";
              frames.push({ requested_s: at, atS: actual, label, on_computer: held.computer });
              images.push({ text: label, jpeg: annotated.jpeg.toString("base64"), mimeType: "image/jpeg" });
              break;
            } catch {
              candidates.push(candidates.shift()!);
            } finally {
              dropTask(REVIEW_FRAME, ref);
              await rm(dir, { recursive: true, force: true });
            }
          }
        }
        return {
          versionId: row.version_id,
          assetId: row.asset_id,
          ...fileOf(row.version_id, ctx.user.username, row.source_path),
          requested_s: times,
          frames,
          ...(wantGrid ? { grid: true } : {}),
          ...(cropBox ? { crop_box: cropBox } : {}),
          _images: images,
          complete: frames.length === times.length,
          ...(frames.length === times.length ? {} : { note: "Missing original frames. Check that the computer and drive are connected." }),
        };
      }
      if (!mediaPath) {
        const thumb = mediaFile(row.version_id, "thumb");
        if (thumb?.key) {
          const p = await blobs.localCopy(thumb.key).catch(() => null);
          if (p && existsSync(p)) {
            mediaPath = p;
            thumbFallback = true;
          }
        }
      }
      if (!mediaPath) {
        if (original.local_path) return {
          versionId: row.version_id, ...original, frames: [], requested_s: requestedTimes,
          complete:false, note:"No original frames came back. Check the computer and drive, then try these times again.",
        };
        if (gate && !gate.ok) {
          throw new ToolError(String((gate.body as { error?: string } | undefined)?.error ?? "This clip's media cannot be served here."));
        }
        if (play?.onMac) {
          throw new ToolError(`This clip's file is on ${play.onMac} and has no proxy or thumbnail on this server.`);
        }
        throw new ToolError("This clip's media file is not ready on this server.");
      }

      const isStill = row.kind === "image" || thumbFallback;
      const durationS = probe?.durationS ?? 0;
      const times: number[] = isStill
        ? [0]
        : requestedTimes && requestedTimes.length > 0
          ? requestedTimes
          : durationS > 0
            ? (() => {
                const count = Math.min(LOOK_DEFAULT_FRAMES, Math.max(1, Math.ceil(durationS)));
                return Array.from({ length: count }, (_, i) => Number((((i + 0.5) / count) * durationS).toFixed(2)));
              })()
            : [0];

      const deadline = Date.now() + LOOK_BUDGET_MS;
      const images: Array<{ text: string; jpeg: string; mimeType: string }> = [];
      const frames: Array<{ requested_s?: number; atS?: number; label: string }> = [];
      const notes: string[] = [];
      if (thumbFallback) notes.push("Showing thumbnail preview because the full media file is not available on this server. No requested moments were checked. Inspect the original at requested_s with FFmpeg or node film-check.mjs --frames FILE NEW_FRAME_FOLDER SECONDS ... on the computer holding it.");

      let failed = 0;
      let cropBox: NormalizedCropBox | undefined;
      for (const t of times) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 500) {
          notes.push("Stopped early after hitting the frame extraction time budget.");
          break;
        }
        try {
          // Thumbnails are already stored upright; raw/proxy media may need library turn applied.
          const { inspectFrame } = await import("../work/tasks/review");
          const {jpeg:rawBuf,at} = await inspectFrame(mediaPath, {
            atS: isStill ? undefined : t,
            still: isStill,
            turn: thumbFallback ? 0 : turn,
            timeoutMs: Math.min(LOOK_FRAME_TIMEOUT_MS, remainingMs),
          });
          const annotated = await annotateLookJpeg(rawBuf, { grid: wantGrid, cropPreview });
          if (annotated.cropBox) cropBox ??= annotated.cropBox;
          const label = isStill ? (thumbFallback ? `${row.title} (thumbnail)` : `${row.title} (still image)`) : `${row.title} at ${fmtMmSs(at)} (${at.toFixed(3)}s)`;
          frames.push({ ...(isStill ? {} : { requested_s:t, atS: at }), label });
          images.push({ text: label, jpeg: annotated.jpeg.toString("base64"), mimeType: "image/jpeg" });
        } catch {
          failed++;
        }
      }

      if (!images.length) {
        throw new ToolError("Could not extract any frames from this clip.");
      }
      if (failed > 0) notes.push(`${failed} of ${times.length} requested frame${times.length === 1 ? "" : "s"} could not be extracted.`);

      return {
        versionId: row.version_id,
        assetId: row.asset_id,
        title: row.title,
        kind: row.kind,
        ...(probe ? { probe } : {}),
        frames,
        ...(wantGrid ? { grid: true } : {}),
        ...(cropBox ? { crop_box: cropBox } : {}),
        complete: !thumbFallback && images.length === times.length,
        requested_s: requestedTimes ?? times,
        ...(thumbFallback ? { thumbnail_only: true, ...original, requested_s: requestedTimes ?? [] } : {}),
        ...(notes.length ? { note: notes.join(" ") } : {}),
        _images: images,
      };
    },
    media_update: async (a, ctx) => {
      const id = idOf(a.id, "the clip's id");
      // by hand, not pick(): "" and [] are answers here (remove my description, no tags)
      const body: Args = {};
      for (const k of ["title", "tags", "description"]) if (a[k] !== undefined && a[k] !== null) body[k] = a[k];
      const blur = a.blur_faces === "yes" || a.blur_faces === "no" ? a.blur_faces : undefined;
      if (!Object.keys(body).length && !blur) throw new ToolError("Nothing to change: give a title, tags, a description or blur_faces.");
      const lib = await home(ctx);
      if (blur) await ctx.json(`/api/library/${enc(lib)}/assets/${enc(id)}/blur`, "PUT", { blur });
      const d = await clip(ctx, lib, id, Object.keys(body).length ? "PATCH" : "GET", Object.keys(body).length ? body : undefined);
      return { ...pick(d, ["id", "title"]), tags: d.tags ?? [], ...shown(d), ...(blur ? { blur_faces: blur } : {}), link: appLink(lib, id) };
    },
    media_add_to_folder: async (a, ctx) => {
      // everything is checked before a folder is made, so a refusal leaves no empty folder behind
      const clips = [...new Set((Array.isArray(a.clips) ? a.clips : []).map((x) => String(x).trim()).filter(Boolean))];
      if (a.clips !== undefined && a.clips !== null && (!Array.isArray(a.clips) || (a.clips.length > 0 && !clips.length))) {
        throw new ToolError("Give clips as a list of clip ids (media_search lists them).");
      }
      if (clips.some(fromSource)) throw new ToolError("A clip from a source a plug-in adds is not the Library's to file: leave those out.");
      const name = typeof a.name === "string" ? a.name.trim() : "";
      if (!a.folder === !name) throw new ToolError("Give folder (the id of a folder there is: media_folders) or name (a new folder to make), one of the two.");
      if (/^finals$/i.test(name)) throw new ToolError(NOT_FINALS);
      const parent = typeof a.parent === "string" ? a.parent.trim() : "";
      if (parent && !name) throw new ToolError("parent goes with name (a new folder made inside it): media_folder_change moves a folder there is.");
      if (!clips.length && !name) throw new ToolError("Give clips: the ids of the clips to file (media_search lists them).");
      const lib = await home(ctx);
      const at = `/api/library/${enc(lib)}/collections`;
      const all = parent || !name ? await foldersOf(ctx, lib) : [];
      const into = all.find((c) => c.id === parent);
      if (parent && (!into || isFinals(into) || into.kind !== "manual")) throw new ToolError("parent is the id of a plain folder there is (media_folders, kind manual).");
      const inside = into ? { inside: into.name } : {};
      let folder: Pick<Collection, "id" | "name">;
      if (name) folder = await ctx.json<Collection>(at, "POST", { name, ...(parent ? { parentId: parent } : {}) });
      else {
        const found = all.find((c) => c.id === a.folder);
        if (!found) throw new ToolError("No folder has that id: media_folders lists them.");
        if (isFinals(found)) throw new ToolError(NOT_FINALS);
        // a smart folder lists what its search finds; the A-roll one would file a clip as A-roll, and the app sorts that
        if (found.kind !== "manual") throw new ToolError(`"${found.name}" fills itself from a search: pick a plain folder (kind manual), or give name to make one.`);
        folder = found;
      }
      if (!clips.length) return { folder: folder.id, name: folder.name, made: true, ...inside, added: 0 };
      const { added } = await ctx.json<{ added: number }>(`${at}/${enc(folder.id)}/items`, "POST", { assetIds: clips });
      return {
        folder: folder.id,
        name: folder.name,
        ...(name ? { made: true } : {}),
        ...inside,
        added,
        ...(added < clips.length ? { note: `${clips.length - added} of the ${clips.length} were in it already, or are not clips of this library.` } : {}),
      };
    },
    media_folder_change: async (a, ctx) => {
      const lib = await home(ctx);
      const at = `/api/library/${enc(lib)}/collections`;
      if (a.restore === true) {
        // the page's Undo: the server keeps a deleted folder ten minutes (api/library/collections.ts)
        const back = await ctx.json<Collection>(`${at}/${enc(String(a.folder))}/restore`, "POST").catch(() => null);
        if (!back) throw new ToolError("That folder can't be brought back: a deleted folder is kept for ten minutes, and comes back once.");
        return { folder: back.id, name: back.name, restored: true };
      }
      const all = await foldersOf(ctx, lib);
      const found = all.find((c) => c.id === a.folder);
      if (!found) throw new ToolError("No folder has that id: media_folders lists them.");
      if (isFinals(found)) throw new ToolError(NOT_FINALS);
      if (a.delete === true) {
        await ctx.json(`${at}/${enc(found.id)}`, "DELETE");
        return { folder: found.id, name: found.name, deleted: true, note: "Only the folder went: its clips are still in the library. For ten minutes restore: true with this folder id brings it back as it was." };
      }
      const name = typeof a.name === "string" ? a.name.trim() : "";
      const parent = typeof a.parent === "string" ? a.parent.trim() : "";
      if (!name && !parent) throw new ToolError('Give name (its new name), parent (the folder it moves into, or "top") or delete: true.');
      if (/^finals$/i.test(name)) throw new ToolError(NOT_FINALS);
      const into = parent === "top" ? undefined : all.find((c) => c.id === parent);
      if (parent && parent !== "top" && (!into || isFinals(into) || into.kind !== "manual")) throw new ToolError('parent is the id of a plain folder there is (media_folders, kind manual), or "top".');
      // the server refuses a folder moved inside itself or one of its own
      const d = await ctx.json<Collection>(`${at}/${enc(found.id)}`, "PATCH", { ...(name ? { name } : {}), ...(parent ? { parentId: into?.id ?? null } : {}) });
      return { folder: d.id, name: d.name, ...(parent ? { inside: into?.name ?? "the top level" } : {}) };
    },
    media_smart_folder: async (a, ctx) => {
      const rule = typeof a.rule === "string" ? a.rule.trim() : "";
      const name = typeof a.name === "string" ? a.name.trim() : "";
      if (!a.folder === !name) throw new ToolError("Give folder (the id of a folder there is: media_folders) or name (a new folder to make), one of the two.");
      if (/^finals$/i.test(name)) throw new ToolError(NOT_FINALS);
      if (name && !rule) throw new ToolError("Give rule: what goes in the new folder.");
      const lib = await home(ctx);
      const at = `/api/library/${enc(lib)}/collections`;
      let folder: Collection;
      if (name) folder = await ctx.json<Collection>(at, "POST", { name, rule });
      else {
        const found = (await foldersOf(ctx, lib)).find((c) => c.id === a.folder);
        if (!found) throw new ToolError("No folder has that id: media_folders lists them.");
        if (isFinals(found)) throw new ToolError(NOT_FINALS);
        if (found.kind !== "manual") throw new ToolError(`"${found.name}" fills itself from a search: pick a plain folder (kind manual), or give name to make one.`);
        folder = await ctx.json<Collection>(`${at}/${enc(found.id)}`, "PATCH", { rule: rule || null });
      }
      return {
        folder: folder.id,
        name: folder.name,
        ...(name ? { made: true } : {}),
        note: rule ? "It is sorting the library now, in the background: the folder fills as it goes." : "It no longer sorts itself; the clips it filed left it.",
      };
    },
    media_share: async (a, ctx) => {
      if (!a.clip === !a.folder) throw new ToolError("Give clip (a clip's id) or folder (a folder's id), one of the two.");
      const days = a.days == null ? 7 : Number(a.days);
      if (!Number.isInteger(days) || days < 1 || days > 90) throw new ToolError("days is a whole number from 1 to 90.");
      const lib = await home(ctx);
      let what: string;
      let target: { kind: "asset" | "collection"; id: string };
      if (a.clip) {
        target = { kind: "asset", id: idOf(a.clip, "the clip's id") };
        if (fromSource(target.id)) throw new ToolError("A clip from a source a plug-in adds is shared where that source keeps it, not here.");
        what = `the clip "${String((await clip(ctx, lib, target.id)).title ?? "").slice(0, 80)}"`;
      } else {
        const found = (await foldersOf(ctx, lib)).find((c) => c.id === a.folder);
        if (!found) throw new ToolError("No folder has that id: media_folders lists them.");
        if (isFinals(found)) throw new ToolError("Finals is not a Media Library folder: share a clip, or one of the library's own folders.");
        target = { kind: "collection", id: found.id };
        what = `the folder "${found.name}"${found.count === undefined ? "" : ` (${found.count} ${found.count === 1 ? "file" : "files"})`}`;
      }
      const download = a.download === true;
      // a server on this computer with no address on the internet: the link opens here only
      const here = serverKind() === "mac" && !process.env.PUBLIC_ORIGIN;
      const can = `Anyone with the link can watch${download ? " and download the files" : ""}, no account needed, for ${days} ${days === 1 ? "day" : "days"}`;
      await ctx.sure(`Make a public link to ${what}? ${can}.${here ? " The link opens only on this computer and its network." : ""}`);
      const made = await ctx.json<ShareCreated>(`/api/library/${enc(lib)}/shares`, "POST", {
        target,
        scope: download ? "download" : "view",
        expiresInDays: days,
      });
      // the link first: what the person reads on the Yes card is the start of this answer
      return { share_link: `${ctx.origin}${made.url}`, ...(here ? { note: LOCAL_ONLY } : {}), shared: what, viewers: can, expires: `${when(made.expiresAt)} UTC` };
    },
  },
  steps: {
    media_get: "Reading the clip",
    voice_check: "Checking pauses in the narration",
    media_inspect: "Inspecting the footage",
    media_look: "Looking at the footage",
    media_update: "Updating the clip",
    media_add_to_folder: "Filing clips in a folder",
    media_folder_change: "Changing a folder",
    media_smart_folder: "Setting what goes in a folder",
    media_share: "Making a share link",
  },
};

