import type { ExportStatus } from "../../contracts/exports";
import { buildSrt, buildVtt } from "../../src/lib/ass";
import { exportName, renderSpecOf, storedRenderData, type StoredClip } from "../../src/lib/export-request";
import { applyScriptEdits, MAX_SCRIPT_CHARS, type ScriptEdit } from "../../src/lib/script-check";
import { DEFAULT_STYLE, type CaptionStyle, type Cue, type Word } from "../../src/lib/types";
import { exportFailure } from "../exports";
import type { Captioning } from "../projects";
import { type Args, clock, str, ToolError, type ToolModule, when } from "./types";

// Caption Studio's tools: its projects, a project's captions read back, edited, script-checked, and exported
// (burned MP4, ProRes alpha overlay, SRT, or VTT). Captions are the lines on the video; post descriptions live in Workshop.

type Clip = StoredClip & { id: string; name: string; srcFps?: number; hasOriginal?: boolean; style?: Partial<CaptionStyle> };
type Project = { id: string; name: string; fps: number | null; script?: string; clips: Clip[]; captioning?: Captioning };
/** A render as GET /api/exports lists it. */
type Export = { id: string; kind: string; filename: string; status: ExportStatus; progress: number; error?: string; projectId?: string; finals?: { status: string; error?: string } };

/** What the server is doing to a project it captions by itself (api/captions-job.ts), in words for the AI. */
const STATE: Record<Captioning, string> = {
  preparing: "Still being prepared: its captions are made next. Ask again in a minute.",
  transcribing: "Still being transcribed. Ask again in a minute.",
};
/** Default character budget per captions_get call when no explicit limit is given. */
const TEXT_MAX = 12_000;
/** The last renders of a project that captions_get names. */
const EXPORTS_MAX = 3;

const EXPORT_FORMATS = ["mp4", "h264", "h265", "clean", "srt", "vtt", "prores_alpha"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];

const linkOf = (origin: string, id: string) => `${origin}/captions?project=${id}`;
const sameName = (a: string, b: string) => a.toLowerCase().replace(/\.[^.]+$/, "") === b.toLowerCase().replace(/\.[^.]+$/, "");

function pickClip(p: Project, wantedRaw: unknown, requireCaptions = false): Clip {
  const wanted = typeof wantedRaw === "string" ? wantedRaw.trim() : "";
  const candidates = requireCaptions ? p.clips.filter((c) => c.cues?.length || c.texts?.length) : p.clips;
  const clip = wanted
    ? p.clips.find((c) => c.id === wanted || sameName(c.name, wanted))
    : candidates.length === 1
      ? candidates[0]
      : undefined;
  if (wanted && !clip) {
    throw new ToolError(`“${p.name}” has no clip “${wanted}”. Its clips: ${p.clips.map((c) => c.name).join(", ")}.`);
  }
  if (!clip && candidates.length > 1) {
    throw new ToolError(`“${p.name}” has ${candidates.length} clips${requireCaptions ? " with captions" : ""}: say which one (clip = its name): ${candidates.map((c) => c.name).join(", ")}.`);
  }
  if (!clip) {
    throw new ToolError(`“${p.name}” has no clips${requireCaptions ? " with captions" : ""} yet.`);
  }
  return clip;
}

/** A render in words: how far it is, and where the file is once it is there. */
const exportOut = (j: Export, origin: string) => ({
  export: j.id,
  file: j.filename,
  state: j.status === "done" ? "Ready" : j.status === "error" ? `Failed: ${exportFailure(j.error)}` : j.status === "queued" ? "Waiting for its turn" : `Exporting, ${Math.round(j.progress * 100)}% done`,
  ...(j.status === "done" ? { download: `${origin}/api/exports/${j.id}/file` } : {}),
  ...(j.finals?.status === "sent" ? { finals: "In Finals" } : j.finals?.error ? { finals: `Not in Finals: ${j.finals.error}` } : {}),
});

function nextWordId(cues: readonly Cue[]): () => number {
  let max = 0;
  for (const cue of cues) {
    for (const w of cue.words) {
      if (typeof w.id === "number" && w.id > max) max = w.id;
    }
  }
  return () => ++max;
}

function redistributeWords(tokens: string[], start: number, end: number, nextId: () => number): Word[] {
  const safeEnd = Math.max(end, start + 0.05 * tokens.length);
  const weights = tokens.map((t) => Math.max(1, t.replace(/[^\p{L}\p{N}]/gu, "").length));
  const total = weights.reduce((a, b) => a + b, 0) || tokens.length;
  let at = start;
  return tokens.map((text, k) => {
    const from = at;
    const to = k === tokens.length - 1 ? safeEnd : Math.min(safeEnd, from + ((safeEnd - start) * weights[k]!) / total);
    at = to;
    return { id: nextId(), text, start: from, end: to };
  });
}

function rescaleWords(words: Word[], prevStart: number, prevEnd: number, nextStart: number, nextEnd: number): Word[] {
  if (!words.length) return words;
  const prevSpan = prevEnd - prevStart;
  const nextSpan = nextEnd - nextStart;
  if (prevSpan > 0 && words.every((w) => w.start >= prevStart - 1e-6 && w.end <= prevEnd + 1e-6)) {
    return words.map((w, k) => {
      const start = Math.min(nextEnd, Math.max(nextStart, nextStart + ((w.start - prevStart) / prevSpan) * nextSpan));
      const rawEnd = k === words.length - 1 ? nextEnd : nextStart + ((w.end - prevStart) / prevSpan) * nextSpan;
      const end = Math.min(nextEnd, Math.max(start, rawEnd));
      return { ...w, start, end };
    });
  }
  const weights = words.map((w) => Math.max(1, w.text.replace(/[^\p{L}\p{N}]/gu, "").length));
  const total = weights.reduce((a, b) => a + b, 0) || words.length;
  let at = nextStart;
  return words.map((w, k) => {
    const from = at;
    const to = k === words.length - 1 ? nextEnd : Math.min(nextEnd, from + (nextSpan * weights[k]!) / total);
    at = to;
    return { ...w, start: from, end: to };
  });
}

export const captionsTools: ToolModule = {
  defs: [
    {
      name: "captions_list",
      description: "Caption Studio projects, newest first: id, name, each clip and whether it has captions yet, and the link that opens it. limit = how many (default 20).",
      inputSchema: { type: "object", properties: { limit: { type: "number" } } },
    },
    {
      name: "captions_get",
      description:
        "A Caption Studio project's captions (the lines on the video, not the post description): each line with its start time, per clip, or that they are still being made; and its exports, with the download link of a finished one. project = its id (captions_list, or use_file to: captions); optional clip filters to one clip. Use offset (0-based line index) and limit to paginate long transcripts without truncation.",
      inputSchema: {
        type: "object",
        properties: { project: str, clip: str, offset: { type: "integer" }, limit: { type: "integer" } },
        required: ["project"],
      },
    },
    {
      name: "captions_edit",
      description:
        "Edit a Caption Studio clip's caption words/cues or caption style. edits = array of { cue (0-based cue index), word (optional 0-based word index inside that cue), text, start, end }; style = partial CaptionStyle fields (fontFamily, fontSize, color, position, maxCharsPerLine, etc.) to merge.",
      inputSchema: {
        type: "object",
        properties: {
          project: str,
          clip: str,
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                cue: { type: "integer" },
                word: { type: "integer" },
                text: str,
                start: { type: "number" },
                end: { type: "number" },
              },
              required: ["cue"],
            },
          },
          style: { type: "object" },
        },
        required: ["project"],
      },
    },
    {
      name: "captions_attach_script",
      description:
        "Attach a reference script to a Caption Studio project and optionally run script-check (default check: true) to fix speech-to-text mis-hearings against the script while preserving timings.",
      inputSchema: {
        type: "object",
        properties: { project: str, script: str, clip: str, check: { type: "boolean" } },
        required: ["project", "script"],
      },
    },
    {
      name: "captions_export",
      description:
        "Export a Caption Studio project's captions in one or multiple formats in a single call: mp4/h264 (default) or h265 (burned-in video), clean (unburned original video download), prores_alpha (transparent ProRes 4444 MOV overlay), or srt / vtt (subtitle file returned directly). Use formats (array) or include_srt / include_vtt / include_clean alongside format to produce multi-deliverable bundles in one call. project = its id; clip = its name when several clips have captions; finals: true also puts rendered video files in Finals.",
      inputSchema: {
        type: "object",
        properties: {
          project: str,
          clip: str,
          format: { type: "string", enum: [...EXPORT_FORMATS] },
          formats: {
            type: "array",
            items: { type: "string", enum: [...EXPORT_FORMATS] },
            description: "Optional list of multiple deliverables to produce in one call (e.g. ['h264', 'clean', 'srt']).",
          },
          include_srt: { type: "boolean", description: "Include an .srt subtitle file alongside the primary export." },
          include_vtt: { type: "boolean", description: "Include a .vtt subtitle file alongside the primary export." },
          include_clean: { type: "boolean", description: "Include the unburned original video download URL alongside the primary export." },
          finals: { type: "boolean" },
        },
        required: ["project"],
      },
    },
  ],
  handlers: {
    captions_list: async (a, ctx) => {
      const limit = Math.min(50, Math.max(1, Math.floor(Number(a.limit)) || 20));
      const all = await ctx.json<
        Array<{
          id: string;
          name: string;
          updatedAt: number;
          clips?: Array<{ id: string; name: string; hasCaptions?: boolean; cues?: unknown[] }>;
          captioning?: keyof typeof STATE;
        }>
      >(`/api/projects?includeClips=1&clipsLimit=${limit}`);
      const projects = all.slice(0, limit).map((m) => ({
        id: m.id,
        name: m.name,
        changed: when(m.updatedAt),
        clips: (m.clips ?? []).map((c) => ({ name: c.name, captions: c.hasCaptions ?? !!c.cues?.length })),
        ...(m.captioning ? { state: STATE[m.captioning] } : {}),
        link: linkOf(ctx.origin, m.id),
      }));
      return { projects, ...(all.length > limit ? { more: all.length - limit } : {}) };
    },
    captions_get: async (a, ctx) => {
      if (!a.project) throw new ToolError("Give the project's id: captions_list lists them.");
      const p = await ctx.json<Project>(`/api/projects/${encodeURIComponent(String(a.project))}`);
      const offset = Math.max(0, Math.floor(Number(a.offset) || 0));
      const explicitLimit = a.limit !== undefined && a.limit !== null ? Math.max(1, Math.min(2000, Math.floor(Number(a.limit)) || 100)) : null;
      const targetClips = typeof a.clip === "string" && a.clip.trim() ? [pickClip(p, a.clip)] : p.clips;
      const nonEmptyCount = Math.max(1, targetClips.filter((c) => c.cues?.length).length);
      const perClipBudget = Math.max(2_000, Math.floor(TEXT_MAX / nonEmptyCount));
      const clips = targetClips.map((c) => {
        const all = (c.cues ?? []).map((q) => `${clock(q.start)} ${q.words.map((w) => w.text).join(" ")}`);
        if (!all.length) return { name: c.name, captions: "None yet" };
        const sliced = all.slice(offset, explicitLimit !== null ? offset + explicitLimit : undefined);
        let lines: string[];
        if (explicitLimit !== null) {
          lines = sliced;
        } else {
          lines = [];
          let room = perClipBudget;
          for (const line of sliced) {
            if (lines.length > 0 && room - line.length < 0) break;
            lines.push(line);
            room -= line.length;
          }
        }
        const end = offset + lines.length;
        const hasMore = end < all.length;
        const paginated = offset > 0 || hasMore || explicitLimit !== null;
        return {
          name: c.name,
          lines,
          ...(paginated ? { total: all.length } : {}),
          ...(offset > 0 ? { offset } : {}),
          ...(hasMore ? { next_offset: end } : {}),
          ...(hasMore && explicitLimit === null ? { cut: `${all.length} lines in all: call captions_get with offset: ${end} for more` } : {}),
        };
      });
      // its renders, newest first (the route lists this account's own, kept a day)
      const exports = (await ctx.json<Export[]>("/api/exports")).filter((j) => j.projectId === p.id && (j.kind === "burn" || j.kind === "overlay")).slice(0, EXPORTS_MAX);
      return {
        id: p.id,
        name: p.name,
        ...(p.captioning ? { state: STATE[p.captioning] } : {}),
        clips,
        ...(exports.length ? { exports: exports.map((j) => exportOut(j, ctx.origin)) } : {}),
        link: linkOf(ctx.origin, p.id),
      };
    },
    captions_edit: async (a, ctx) => {
      if (!a.project) throw new ToolError("Give the project's id: captions_list lists them.");
      const edits = Array.isArray(a.edits) ? (a.edits as Args[]) : [];
      const stylePatch = a.style && typeof a.style === "object" && !Array.isArray(a.style) ? (a.style as Partial<CaptionStyle>) : null;
      if (!edits.length && !stylePatch) {
        throw new ToolError("Nothing to change: give edits (cue/word changes) and/or style fields.");
      }
      const p = await ctx.json<Project>(`/api/projects/${encodeURIComponent(String(a.project))}`);
      const clip = pickClip(p, a.clip, edits.length > 0);
      const cues: Cue[] = structuredClone(clip.cues ?? []);
      const allocId = nextWordId(cues);
      let applied = 0;

      for (const raw of edits) {
        if (!raw || typeof raw !== "object") continue;
        const cueIdx = Number(raw.cue);
        if (!Number.isInteger(cueIdx) || cueIdx < 0 || cueIdx >= cues.length) {
          throw new ToolError(`Cue index ${String(raw.cue)} is out of range (0..${Math.max(0, cues.length - 1)}).`);
        }
        const cue = cues[cueIdx]!;
        if (raw.start !== undefined && (typeof raw.start !== "number" || !Number.isFinite(raw.start) || raw.start < 0)) {
          throw new ToolError(`Invalid start time (${String(raw.start)}) on cue ${cueIdx}.`);
        }
        if (raw.end !== undefined && (typeof raw.end !== "number" || !Number.isFinite(raw.end) || raw.end < 0)) {
          throw new ToolError(`Invalid end time (${String(raw.end)}) on cue ${cueIdx}.`);
        }
        if (raw.word !== undefined && raw.word !== null) {
          const wordIdx = Number(raw.word);
          if (!Number.isInteger(wordIdx) || wordIdx < 0 || wordIdx >= cue.words.length) {
            throw new ToolError(`Word index ${String(raw.word)} is out of range for cue ${cueIdx} (0..${Math.max(0, cue.words.length - 1)}).`);
          }
          const w = cue.words[wordIdx]!;
          const nextStart = typeof raw.start === "number" ? raw.start : w.start;
          const nextEnd = typeof raw.end === "number" ? raw.end : w.end;
          if (nextStart > nextEnd) {
            throw new ToolError(`Word ${wordIdx} on cue ${cueIdx} has start (${nextStart}) after end (${nextEnd}).`);
          }
          if (typeof raw.text === "string" && raw.text.trim()) {
            const trimmed = raw.text.trim();
            if (trimmed !== w.text) {
              w.text = trimmed;
              delete cue.lines;
            }
          }
          w.start = nextStart;
          w.end = nextEnd;
          cue.start = Math.min(...cue.words.map((x) => x.start));
          cue.end = Math.max(...cue.words.map((x) => x.end));
          applied++;
        } else {
          const prevStart = cue.start;
          const prevEnd = cue.end;
          const nextStart = typeof raw.start === "number" ? raw.start : cue.start;
          const nextEnd = typeof raw.end === "number" ? raw.end : cue.end;
          if (nextStart > nextEnd) {
            throw new ToolError(`Cue ${cueIdx} has start (${nextStart}) after end (${nextEnd}).`);
          }
          const timingChanged = nextStart !== prevStart || nextEnd !== prevEnd;
          cue.start = nextStart;
          cue.end = nextEnd;
          let countChanged = false;
          if (typeof raw.text === "string") {
            const tokens = raw.text.trim().split(/\s+/).filter(Boolean);
            if (!tokens.length) throw new ToolError(`Cue ${cueIdx} text cannot be empty.`);
            if (tokens.length === cue.words.length) {
              const textChanged = tokens.some((t, idx) => t !== cue.words[idx]?.text);
              cue.words = cue.words.map((w, idx) => ({ ...w, text: tokens[idx]! }));
              if (textChanged) delete cue.lines;
            } else {
              countChanged = true;
              cue.words = redistributeWords(tokens, cue.start, cue.end, allocId);
              delete cue.lines;
            }
          }
          if (timingChanged && !countChanged && cue.words.length) {
            cue.words = rescaleWords(cue.words, prevStart, prevEnd, cue.start, cue.end);
          }
          applied++;
        }
      }

      const nextStyle = stylePatch ? { ...DEFAULT_STYLE, ...(clip.style ?? {}), ...stylePatch } : clip.style;
      const updatedClip: Clip = { ...clip, cues, ...(nextStyle ? { style: nextStyle } : {}) };
      await ctx.json(`/api/projects/${encodeURIComponent(p.id)}`, "PUT", { clip: updatedClip });
      return {
        id: p.id,
        name: p.name,
        clip: clip.name,
        edits_applied: applied,
        ...(stylePatch ? { style_updated: Object.keys(stylePatch) } : {}),
        cues: cues.length,
        link: linkOf(ctx.origin, p.id),
      };
    },
    captions_attach_script: async (a, ctx) => {
      if (!a.project) throw new ToolError("Give the project's id: captions_list lists them.");
      const script = typeof a.script === "string" ? a.script.trim() : "";
      if (!script) throw new ToolError("Give script: the text to attach to the project.");
      if (script.length > MAX_SCRIPT_CHARS) {
        throw new ToolError(`The script is too long (max ${MAX_SCRIPT_CHARS.toLocaleString("en-US")} characters).`);
      }
      const p = await ctx.json<Project>(`/api/projects/${encodeURIComponent(String(a.project))}`);
      const runCheck = a.check !== false;
      let clip: Clip | undefined;
      let fixes: Array<{ before: string; after: string }> = [];
      let checkNote: string | undefined;
      let updatedClip: Clip | undefined;

      if (runCheck && p.clips.some((c) => c.cues?.length)) {
        clip = pickClip(p, a.clip, true);
        const cues: Cue[] = structuredClone(clip.cues ?? []);
        const groups = cues.map((q) => q.words);
        const flat = groups.flat();
        if (flat.length) {
          try {
            const res = await ctx.json<{ edits: ScriptEdit[] }>("/api/ai/script-check", "POST", {
              script,
              words: flat.map((w) => ({ text: w.text, ...(typeof w.confidence === "number" ? { confidence: w.confidence } : {}) })),
            });
            if (res.edits?.length) {
              const applied = applyScriptEdits(groups, res.edits, nextWordId(cues));
              let maxCueId = cues.reduce((m, q) => (typeof q.id === "number" && q.id > m ? q.id : m), 0);
              const nextCues: Cue[] = applied.groups.map((ws, i) => {
                const origIdx = applied.groupIndices[i];
                const orig = origIdx !== undefined ? cues[origIdx] : undefined;
                const nextCue: Cue = {
                  ...(orig ?? { id: ++maxCueId, start: ws[0]!.start, end: ws[ws.length - 1]!.end }),
                  words: ws,
                  start: ws[0]!.start,
                  end: ws[ws.length - 1]!.end,
                };
                const wordsChanged =
                  !orig ||
                  ws.length !== orig.words.length ||
                  ws.some((w, idx) => w.text !== orig.words[idx]?.text);
                if (wordsChanged) delete nextCue.lines;
                return nextCue;
              });
              updatedClip = { ...clip, cues: nextCues };
              fixes = applied.fixes.map((f) => ({ before: f.before, after: f.after }));
            }
          } catch (e) {
            checkNote = `Script saved, but script-check could not run: ${e instanceof Error ? e.message : String(e)}`;
          }
        }
      }

      await ctx.json(`/api/projects/${encodeURIComponent(p.id)}`, "PUT", {
        script,
        ...(updatedClip ? { clip: updatedClip } : {}),
      });
      return {
        id: p.id,
        name: p.name,
        script_saved: true,
        ...(clip ? { clip: clip.name } : {}),
        checked: runCheck && !checkNote && !!clip,
        fixes_applied: fixes.length,
        ...(fixes.length ? { fixes } : {}),
        ...(checkNote ? { note: checkNote } : {}),
        link: linkOf(ctx.origin, p.id),
      };
    },
    captions_export: async (a, ctx) => {
      if (!a.project) throw new ToolError("Give the project's id: captions_list lists them.");
      const hasMulti =
        Array.isArray(a.formats) || a.include_srt === true || a.include_vtt === true || a.include_clean === true;
      const requested: ExportFormat[] = [];
      const addFmt = (raw: unknown) => {
        const fmt = String(raw).toLowerCase() as ExportFormat;
        if (!(EXPORT_FORMATS as readonly string[]).includes(fmt)) {
          throw new ToolError(`format must be one of: ${EXPORT_FORMATS.join(", ")}.`);
        }
        if (!requested.includes(fmt)) requested.push(fmt);
      };
      if (Array.isArray(a.formats)) {
        if (!a.formats.length) throw new ToolError(`formats must contain at least one of: ${EXPORT_FORMATS.join(", ")}.`);
        for (const f of a.formats) addFmt(f);
        if (a.format !== undefined) addFmt(a.format);
      } else {
        addFmt(a.format === undefined ? "h264" : a.format);
      }
      if (a.include_clean === true) addFmt("clean");
      if (a.include_srt === true) addFmt("srt");
      if (a.include_vtt === true) addFmt("vtt");

      const p = await ctx.json<Project>(`/api/projects/${encodeURIComponent(String(a.project))}`);
      if (p.captioning) throw new ToolError(`The captions for “${p.name}” are still being made. Export it once they are there: ask again in a minute.`);
      const needsCaptions = requested.some((f) => f !== "clean");
      const clip = pickClip(p, a.clip, needsCaptions);
      const d = storedRenderData(clip);
      if (needsCaptions && (!d || (!d.cues.length && !d.texts.length))) {
        throw new ToolError(`“${clip.name}” has no captions yet, so there is nothing to export. They are made on the project's page (Transcribe).`);
      }
      const gone = new ToolError(`The video “${clip.name}” is no longer on the server, so it cannot be exported. On the project's page the video can be added again.`);
      const subtitleFmt = requested.find((f) => f === "srt" || f === "vtt");
      if (subtitleFmt && !d.cues.length) {
        throw new ToolError(`“${clip.name}” has no caption cues to export as ${subtitleFmt.toUpperCase()}.`);
      }
      if (clip.hasOriginal === false && requested.some((f) => f !== "srt" && f !== "vtt" && f !== "prores_alpha")) {
        throw gone;
      }

      const produceOne = async (fmt: ExportFormat): Promise<Args> => {
        if (fmt === "srt" || fmt === "vtt") {
          const content = fmt === "srt" ? buildSrt(d.cues, d.style) : buildVtt(d.cues, d.style);
          return {
            format: fmt,
            file: `${exportName(p.name, clip.name)}.${fmt}`,
            cues: d.cues.length,
            content,
          };
        }
        if (fmt === "clean") {
          return {
            format: "clean",
            file: clip.name,
            download: `${ctx.origin}/api/projects/${encodeURIComponent(p.id)}/clips/${encodeURIComponent(clip.id)}/original`,
          };
        }
        const isAlpha = fmt === "prores_alpha";
        // the request the page's Export dialog sends (src/components/ExportDialog.tsx exportOne), with the frames drawn
        // by the server: the page's default engine measures each line in the browser, which a tool cannot
        const job = await ctx.json<Export>("/api/exports", "POST", {
          kind: isAlpha ? "overlay" : "burn",
          format: isAlpha ? "mov" : fmt === "mp4" ? "h264" : fmt,
          name: exportName(p.name, clip.name),
          duration: d.duration,
          projectId: p.id,
          clipId: clip.id,
          width: d.width,
          height: d.height,
          // the frame rate an opened project has (src/lib/persist.ts applyServerProject)
          fps: p.fps ?? p.clips[0]?.srcFps ?? 30,
          engine: "wysiwyg",
          renderSpec: renderSpecOf(d),
          ...(a.finals === true ? { finals: true } : {}),
          chat: true,
        }).catch((e: unknown) => {
          // a video kept in the Media Library that has left it since: the route's own check finds that
          throw e instanceof ToolError && /not on the server/.test(e.message) ? gone : e;
        });
        return {
          format: fmt,
          export: job.id,
          file: job.filename,
          state: "Exporting by itself: captions_get shows when the file is ready.",
        };
      };

      if (!hasMulti && requested.length === 1) {
        const single = await produceOne(requested[0]!);
        return { id: p.id, name: p.name, ...single, link: linkOf(ctx.origin, p.id) };
      }

      const deliverables: Record<string, Args> = {};
      let firstExport: Args | undefined;
      for (const fmt of requested) {
        const item = await produceOne(fmt);
        deliverables[fmt] = item;
        if (!firstExport && item.export) firstExport = item;
      }
      return {
        id: p.id,
        name: p.name,
        formats: requested,
        deliverables,
        ...(firstExport ? { export: firstExport.export, file: firstExport.file, state: firstExport.state } : {}),
        link: linkOf(ctx.origin, p.id),
      };
    },
  },
  steps: {
    captions_list: "Looking through your Caption Studio projects",
    captions_get: "Reading the captions",
    captions_edit: "Editing the captions",
    captions_attach_script: "Attaching the script and checking captions",
    captions_export: "Starting the export",
  },
  work: (name, _a, r) => {
    const href = `/captions?project=${String(r.id)}`;
    // the card runs until the render ends: api/exports.ts ends it, and says so in the chat
    if (name === "captions_export") return r.export ? { card: { id: `export:${String(r.export)}`, kind: "captions", title: String(r.name), href, status: "running", detail: "Exporting" } } : null;
    // a render read back by the reply that started it: its card follows, and the chat does not say it a second time
    const last = name === "captions_get" ? (r.exports as Array<ReturnType<typeof exportOut>> | undefined)?.[0] : undefined;
    if (!last) return null;
    const status = last.state === "Ready" ? "done" : last.state.startsWith("Failed") ? "failed" : "running";
    return { card: { id: `export:${last.export}`, kind: "captions", title: String(r.name), href, status, detail: status === "running" ? "Exporting" : status === "done" ? (last.finals === "In Finals" ? "Ready, and in Finals" : "Ready to download") : last.state.replace(/^Failed: /, "") }, only: true };
  },
};
