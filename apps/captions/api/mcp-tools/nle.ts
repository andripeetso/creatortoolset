import { nleCommandSummary } from "../../src/lib/nle/commands";
import { decodeSoundMap, enrichNleStateSound, fetchSoundMap } from "../editor/audio-view";
import type { SourceSound } from "../editor/sound";
import type { TimedWord } from "../library/transcribe";
import { ToolError, type Args, type ToolContext, type ToolModule } from "./types";

// The editor commands: the timeline open on the page the chat's message was sent from, read and changed there as the
// person's own edits (src/lib/nle/commands.ts or FilmCraft native engine, run through api/editor/nle-bridge.ts).
// api/mcp.ts lists them only on a turn sent from a timeline page, so no other chat carries them.

const VALID_INCLUDES = new Set(["words", "details", "markers", "sources"]);
const MAX_WORDS_RETURN = 500;
const AUTO_WINDOW_WORDS_THRESHOLD = 400;
const AUTO_WINDOW_HALF_S = 30;
const MAX_LOOK_TIMES = 6;
const MAX_SFX_PER_BATCH = 5;
const SPEECH_MERGE_GAP_S = 0.35;

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export interface SpeechClip {
  ref?: string;
  rec: number;
  len: number;
  in: number;
  speed?: number;
  src_key: string;
  off?: boolean;
}

export interface ProjectedWord {
  w: string;
  s: number;
  e: number;
}

/** Project source-level transcript words onto live timeline seconds, accounting for unsaved cuts, trims, and speed. */
export function projectLiveWords(speechClips: SpeechClip[], wordsBySrc: Record<string, TimedWord[]>): ProjectedWord[] {
  const out: ProjectedWord[] = [];
  for (const clip of speechClips) {
    if (clip.off || !(clip.len > 0) || !clip.src_key) continue;
    const words = wordsBySrc[clip.src_key];
    if (!words?.length) continue;
    const speed = typeof clip.speed === "number" && Number.isFinite(clip.speed) && clip.speed > 0 ? clip.speed : 1;
    const clipStart = clip.rec;
    const clipEnd = clip.rec + clip.len;
    const srcStart = clip.in;
    const srcEnd = clip.in + clip.len * speed;
    for (const word of words) {
      if (word.e <= srcStart || word.s >= srcEnd) continue;
      const tlS = Math.max(clipStart, clipStart + (word.s - srcStart) / speed);
      const tlE = Math.min(clipEnd, clipStart + (word.e - srcStart) / speed);
      if (tlE <= tlS) continue;
      out.push({ w: word.w, s: round3(tlS), e: round3(tlE) });
    }
  }
  out.sort((a, b) => a.s - b.s || a.e - b.e);
  return out;
}

/** Merge projected word timestamps separated by less than `gapS` seconds into continuous speech spans. */
export function mergeSpeechSpans(words: ProjectedWord[], gapS = SPEECH_MERGE_GAP_S): [number, number][] {
  const spans: [number, number][] = [];
  for (const w of words) {
    const last = spans.at(-1);
    if (last && w.s - last[1] <= gapS) {
      last[1] = Math.max(last[1], w.e);
    } else {
      spans.push([w.s, w.e]);
    }
  }
  return spans;
}

function sanitizeResolvedSource(raw: Record<string, unknown>, versionId: string, sound: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "path" || k === "localPath" || k === "local" || k === "localSize") continue;
    out[k] = v;
  }
  out.versionId = versionId;
  out.sound = sound;
  return out;
}

/** Verify the draft the message was sent from belongs to this account and the chat's workspace. */
async function checkPage(ctx: ToolContext): Promise<{ edit: string; draft: string; workspace?: string; canEdit?: boolean }> {
  const page = await ctx.json<{ edit: string; draft: string; workspace?: string; canEdit?: boolean }>("/api/editor/nle/page");
  // the edit route refuses an edit that is not this account's (404); its view says which workspace it is in and its drafts
  const e = await ctx.json<{ projectId?: string; drafts?: unknown }>(`/api/editor/${encodeURIComponent(page.edit)}`);
  if (page.workspace && e.projectId && e.projectId !== page.workspace) {
    throw new ToolError("That draft is in another workspace than this chat's: switch the app to its workspace first.");
  }
  // the app's editor lists its drafts by name, a plug-in's (the studio's) as { name, … }
  const drafts = Array.isArray(e.drafts) ? e.drafts.map((d) => (typeof d === "string" ? d : (d as { name?: unknown } | null)?.name)) : null;
  if (drafts && !drafts.includes(page.draft)) throw new ToolError("Not found, or not this account's.");
  return page;
}

/** Fetch transcript words for non-local source keys in this edit's workspace. */
async function fetchWordsForSpeechClips(ctx: ToolContext, editId: string, speechClips: SpeechClip[]): Promise<Record<string, TimedWord[]>> {
  const ids = [...new Set(speechClips.filter((c) => !c.off && c.src_key && !c.src_key.startsWith("local_")).map((c) => c.src_key))].slice(0, 50);
  if (!ids.length) return {};
  const res = await ctx.json<{ words?: Record<string, TimedWord[]> }>(
    `/api/editor/${encodeURIComponent(editId)}/words?sources=${ids.map(encodeURIComponent).join(",")}`,
  );
  return res.words ?? {};
}

const ref = {
  description: 'Clips by ref from nle_state ("V2:3" = the third clip on V2), picked before the command runs',
  anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
};

export const NLE_TOOLS = new Set(["nle_state", "nle_look", "nle_run"]);

export const nleTools: ToolModule = {
  defs: [
    {
      name: "nle_state",
      description:
        'Read the timeline open in the user\'s editor (including unsaved edits): clips by ref (V2:3) with rec, len, src, src_key, playhead, In/Out, and selection. Pass from_s/to_s to window long timelines, and include ("details", "words", "markers", "sources"; default ["markers"]) for headroom, framing, audio, or live word timestamps. Never name a child in a clip, a track or your reply.',
      inputSchema: {
        type: "object",
        properties: {
          from_s: { type: "number", description: "Window start in timeline seconds" },
          to_s: { type: "number", description: "Window end in timeline seconds" },
          include: {
            type: "array",
            items: { type: "string", enum: ["words", "details", "markers", "sources"] },
            description: 'Extra sections to include (default ["markers"])',
          },
        },
      },
      dockOnly: true,
    },
    {
      name: "nle_look",
      description:
        "Look at rendered Program monitor frames from the user's open timeline (including unsaved edits). Pass times in seconds (up to 6); leave empty to inspect the current playhead.",
      inputSchema: {
        type: "object",
        properties: {
          times: { type: "array", items: { type: "number" }, description: "Up to 6 timestamps in timeline seconds (default: current playhead)" },
          max_width: { type: "integer", description: "Optional max long-edge pixels (default 768, clamped 320..1280)" },
        },
      },
      dockOnly: true,
    },
    {
      name: "nle_run",
      description: `Edits the timeline open in the user's editor as one atomic undo step; Save stays theirs. Commands run in order (all or none); refs are read on the timeline before the first command. Read nle_state first. Times are seconds.\n${nleCommandSummary()}`,
      inputSchema: {
        type: "object",
        properties: {
          commands: {
            type: "array",
            items: { type: "object", properties: { id: { type: "string" }, params: { type: "object" }, ref }, required: ["id"] },
          },
        },
        required: ["commands"],
      },
      dockOnly: true,
    },
  ],
  handlers: {
    nle_state: async (a, ctx) => {
      const page = await checkPage(ctx);
      const options: Record<string, unknown> = {};
      let fromS: number | undefined;
      let toS: number | undefined;
      if (a.from_s !== undefined) {
        if (typeof a.from_s !== "number" || !Number.isFinite(a.from_s) || a.from_s < 0) {
          throw new ToolError("from_s must be a non-negative number in seconds.");
        }
        fromS = a.from_s;
        options.from_s = fromS;
      }
      if (a.to_s !== undefined) {
        if (typeof a.to_s !== "number" || !Number.isFinite(a.to_s) || a.to_s < 0) {
          throw new ToolError("to_s must be a non-negative number in seconds.");
        }
        toS = a.to_s;
        options.to_s = toS;
      }
      if (fromS !== undefined && toS !== undefined && toS < fromS) {
        throw new ToolError("to_s must be >= from_s.");
      }
      let wantsWords = false;
      if (a.include !== undefined) {
        if (!Array.isArray(a.include)) throw new ToolError('include must be an array of "words", "details", "markers", or "sources".');
        const cleaned: string[] = [];
        for (const item of a.include) {
          if (typeof item !== "string" || !VALID_INCLUDES.has(item)) {
            throw new ToolError(`Unknown include value "${String(item)}". Valid values: words, details, markers, sources.`);
          }
          if (!cleaned.includes(item)) cleaned.push(item);
        }
        options.include = cleaned;
        wantsWords = cleaned.includes("words");
      }

      const res = await ctx.json<Args>("/api/editor/nle/wait", "POST", {
        kind: "state",
        ...(Object.keys(options).length ? { options } : {}),
      });
      if (res.status !== "done" || !isObj(res.result)) return res;

      const result: Record<string, unknown> = { ...res.result };
      const speechClips = Array.isArray(result.speech_clips) ? (result.speech_clips as SpeechClip[]) : [];
      delete result.speech_clips;

      if (wantsWords) {
        const wordsBySrc = await fetchWordsForSpeechClips(ctx, page.edit, speechClips);
        const projected = projectLiveWords(speechClips, wordsBySrc);
        const length = typeof result.length === "number" && Number.isFinite(result.length) ? result.length : 0;
        const playhead = typeof result.playhead === "number" && Number.isFinite(result.playhead) ? result.playhead : 0;
        const explicitWindow = fromS !== undefined || toS !== undefined;
        let winFrom = fromS ?? 0;
        let winTo = toS ?? Math.max(winFrom, length);
        let windowed = projected;
        if (explicitWindow) {
          windowed = winFrom === winTo
            ? projected.filter((w) => w.e >= winFrom && w.s <= winTo)
            : projected.filter((w) => w.e > winFrom && w.s < winTo);
        } else if (projected.length > AUTO_WINDOW_WORDS_THRESHOLD) {
          winFrom = Math.max(0, playhead - AUTO_WINDOW_HALF_S);
          winTo = Math.min(length || playhead + AUTO_WINDOW_HALF_S, playhead + AUTO_WINDOW_HALF_S);
          windowed = projected.filter((w) => w.e > winFrom && w.s < winTo);
        }
        const shown = windowed.slice(0, MAX_WORDS_RETURN);
        result.words = shown.map((w) => [w.w, w.s, w.e]);
        result.words_window = {
          from_s: round3(winFrom),
          to_s: round3(winTo),
          total: projected.length,
          truncated: shown.length < projected.length,
        };
        const counts = isObj(result.counts) ? { ...result.counts } : {};
        counts.words = projected.length;
        result.counts = counts;
      }

      // Attach measured LUFS (src_lufs / plays_lufs) and voice-vs-music balance summary to audio tracks.
      if (isObj(result.tracks)) {
        const audioSrcIds = new Set<string>();
        for (const [tid, tr] of Object.entries(result.tracks)) {
          if (!/^A\d+$/.test(tid) || !isObj(tr) || !Array.isArray(tr.clips)) continue;
          for (const clip of tr.clips) {
            if (isObj(clip) && !clip.off && typeof clip.src_key === "string" && clip.src_key && !clip.src_key.startsWith("local_")) {
              audioSrcIds.add(clip.src_key);
            }
          }
        }
        if (audioSrcIds.size) {
          const sound = await fetchSoundMap(
            (batch) => ctx.json<Record<string, SourceSound>>("/api/editor/sound", "POST", { sources: batch }),
            [...audioSrcIds],
          );
          if (Object.keys(sound).length) {
            enrichNleStateSound(result, sound, decodeSoundMap(sound));
          }
        }
      }

      return { ...res, result };
    },

    nle_look: async (a, ctx) => {
      await checkPage(ctx);
      const options: Record<string, unknown> = {};
      if (a.times !== undefined) {
        if (!Array.isArray(a.times)) throw new ToolError("times must be an array of up to 6 timestamps in seconds.");
        if (a.times.length > MAX_LOOK_TIMES) throw new ToolError(`Give at most ${MAX_LOOK_TIMES} times in seconds.`);
        const cleaned: number[] = [];
        for (const t of a.times) {
          if (typeof t !== "number" || !Number.isFinite(t) || t < 0) {
            throw new ToolError("Each timestamp in times must be a non-negative number in seconds.");
          }
          cleaned.push(t);
        }
        if (cleaned.length) options.times = cleaned;
      }
      if (a.max_width !== undefined) {
        if (typeof a.max_width !== "number" || !Number.isFinite(a.max_width)) {
          throw new ToolError("max_width must be a number (320..1280).");
        }
        options.max_width = Math.max(320, Math.min(1280, Math.round(a.max_width)));
      }

      const res = await ctx.json<Args>("/api/editor/nle/wait", "POST", { kind: "look", options });
      if (res.status !== "done" || !isObj(res.result)) return res;

      const r = res.result;
      const rawImages = Array.isArray(r.images) ? (r.images as Array<Record<string, unknown>>) : [];
      const frames = Array.isArray(r.frames)
        ? r.frames
        : rawImages.map((img) => ({
            t: img.t,
            frame: img.frame,
            width: img.width,
            height: img.height,
            clips: Array.isArray(img.clips) ? img.clips : [],
          }));
      let emptyCount = 0;
      const _images: Array<{ text: string; jpeg: string; mimeType?: string }> = [];
      for (const img of rawImages) {
        const rawStr = typeof img.jpeg === "string" ? img.jpeg.trim() : "";
        const mimeMatch = /^data:(image\/[^;]+);base64,/i.exec(rawStr);
        const mimeType = mimeMatch ? mimeMatch[1]!.toLowerCase() : "image/jpeg";
        const rawJpeg = rawStr.replace(/^data:image\/[^;]+;base64,/i, "").trim();
        if (!rawJpeg) {
          emptyCount++;
          continue;
        }
        const t = typeof img.t === "number" ? img.t.toFixed(2) : String(img.t ?? "?");
        const frame = typeof img.frame === "number" ? img.frame : "?";
        const clips = Array.isArray(img.clips) && img.clips.length ? ` — ${(img.clips as unknown[]).map(String).join(", ")}` : "";
        _images.push({
          text: `Program @ ${t}s (frame ${frame})${clips}`,
          jpeg: rawJpeg,
          ...(mimeType !== "image/jpeg" ? { mimeType } : {}),
        });
      }

      const warning =
        rawImages.length === 0
          ? "No frames were returned from the Program monitor."
          : emptyCount > 0
            ? `${emptyCount} of ${rawImages.length} frame(s) could not be captured from the Program monitor.`
            : undefined;
      return {
        status: "done",
        fps: r.fps,
        playhead: r.playhead,
        frames,
        ...(warning ? { warning } : {}),
        _images,
      };
    },

    nle_run: async (a, ctx) => {
      if (!Array.isArray(a.commands) || !a.commands.length) throw new ToolError("Give the commands to run, in order.");
      if (a.commands.length > 50) throw new ToolError("Give 1 to 50 commands.");
      const page = await checkPage(ctx);
      if (page.canEdit === false) throw new ToolError("AI Editor is read-only for your account");
      const editPath = `/api/editor/${encodeURIComponent(page.edit)}`;

      const rawCommands = a.commands.map((c, i) => {
        if (!isObj(c) || typeof c.id !== "string" || !c.id.trim()) {
          throw new ToolError(`Command ${i + 1}: give an object with a string id.`);
        }
        if (c.id === "camera") {
          throw new ToolError("Color grading and camera transforms are not available in nle_run.");
        }
        return c;
      });

      const sfxCommands = rawCommands.filter((c) => c.id === "placeSfx");
      if (sfxCommands.length > MAX_SFX_PER_BATCH) {
        throw new ToolError(`Give at most ${MAX_SFX_PER_BATCH} placeSfx commands in one nle_run batch.`);
      }
      // Validate placeSfx inputs up front before generating/paying for any sound.
      for (const c of sfxCommands) {
        const p = isObj(c.params) ? c.params : {};
        if (typeof p.prompt !== "string" || !p.prompt.trim()) {
          throw new ToolError("placeSfx requires params.prompt describing the sound effect.");
        }
        if (p.at !== undefined && (typeof p.at !== "number" || !Number.isFinite(p.at) || p.at < 0)) {
          throw new ToolError("placeSfx params.at must be a non-negative number in seconds.");
        }
        if (p.seconds !== undefined && (typeof p.seconds !== "number" || !Number.isFinite(p.seconds) || p.seconds < 0.5 || p.seconds > 10)) {
          throw new ToolError("placeSfx params.seconds must be between 0.5 and 10.");
        }
        if (p.track !== undefined && (typeof p.track !== "string" || !/^A[2-9]$/.test(p.track.trim()))) {
          throw new ToolError("placeSfx params.track must be an audio track A2..A9.");
        }
        if (p.gainDb !== undefined && (typeof p.gainDb !== "number" || !Number.isFinite(p.gainDb) || p.gainDb < -40 || p.gainDb > 12)) {
          throw new ToolError("placeSfx params.gainDb must be between -40 and +12 dB.");
        }
      }

      const needsExistingSources = rawCommands.some((c) => c.id === "placeClip" || c.id === "swapTake");
      const needsSpeechSpans = rawCommands.some((c) => c.id === "lowerUnderVoice");
      const needsNormalize = rawCommands.some((c) => c.id === "normalize");
      let existingSourceKeys = new Set<string>();
      let audioContext: Record<string, unknown> | undefined;

      if (needsExistingSources || needsSpeechSpans || needsNormalize) {
        const inc: string[] = [];
        if (needsExistingSources || needsNormalize) inc.push("sources");
        if (needsSpeechSpans) inc.push("words");
        const pre = await ctx.json<Args>("/api/editor/nle/wait", "POST", {
          kind: "state",
          options: { include: inc },
        });
        if (pre.status !== "done" || !isObj(pre.result)) return pre;
        const sr = pre.result;
        if (isObj(sr.sources)) {
          existingSourceKeys = new Set(Object.keys(sr.sources));
        }
        if (needsSpeechSpans) {
          const speechClips = Array.isArray(sr.speech_clips) ? (sr.speech_clips as SpeechClip[]) : [];
          const wordsBySrc = speechClips.length ? await fetchWordsForSpeechClips(ctx, page.edit, speechClips) : {};
          const projected = projectLiveWords(speechClips, wordsBySrc);
          const speechSpansS = mergeSpeechSpans(projected);
          const fps = typeof sr.fps === "number" && sr.fps > 0 ? sr.fps : 30;
          audioContext = {
            ...(audioContext ?? {}),
            speechSpansS,
            speechSpans: speechSpansS.map(([s, e]) => [Math.round(s * fps), Math.round(e * fps)]),
          };
        }
      }

      const resolvedSources: Record<string, Record<string, unknown>> = {};
      // Resolve placeClip / swapTake library clips BEFORE generating/billing any SFX so bad clip ids fail early.
      for (const cmd of rawCommands) {
        if (cmd.id === "placeClip" || cmd.id === "swapTake") {
          const p = isObj(cmd.params) ? cmd.params : {};
          const src = typeof p.src === "string" ? p.src.trim() : "";
          if (src && !existingSourceKeys.has(src) && !resolvedSources[src]) {
            const clip = await ctx.json<{ source: Record<string, unknown>; sound: boolean }>(`${editPath}/clips/${encodeURIComponent(src)}`);
            resolvedSources[src] = sanitizeResolvedSource(clip.source, src, clip.sound !== false);
          }
        }
      }

      const generatedSfx: { prompt: string; versionId: string }[] = [];
      const sfxNote = () =>
        generatedSfx.length
          ? ` (SFX already saved in Media Library — reuse via placeClip without regenerating: ${generatedSfx.map((g) => `${g.versionId} ("${g.prompt}")`).join(", ")})`
          : "";

      const rewrittenCommands: Record<string, unknown>[] = [];
      try {
        for (const cmd of rawCommands) {
          if (cmd.id === "placeSfx") {
            const p = isObj(cmd.params) ? cmd.params : {};
            const prompt = String(p.prompt).trim();
            const sfx = await ctx.json<Args>(`${editPath}/sfx`, "POST", {
              prompt,
              ...(typeof p.seconds === "number" ? { seconds: p.seconds } : {}),
              timeout_ms: 15_000,
            });
            if (sfx.waiting) {
              throw new ToolError(`SFX "${prompt}" is waiting for a computer to save it; try again when online.`);
            }
            const versionId = String(sfx.versionId ?? "");
            if (!versionId) throw new ToolError(`SFX "${prompt}" did not return a Media Library clip id.`);
            const clip = await ctx.json<{ source: Record<string, unknown>; sound: boolean }>(`${editPath}/clips/${encodeURIComponent(versionId)}`);
            resolvedSources[versionId] = sanitizeResolvedSource(clip.source, versionId, clip.sound !== false);
            generatedSfx.push({ prompt, versionId });
            const clipDur = typeof clip.source.dur === "number" && typeof clip.source.fps === "number" && clip.source.fps > 0
              ? clip.source.dur / clip.source.fps
              : undefined;
            const requestedLen = typeof p.seconds === "number" ? p.seconds : undefined;
            const effectiveLen =
              requestedLen !== undefined && (clipDur === undefined || requestedLen < clipDur - 0.02)
                ? requestedLen
                : undefined;
            rewrittenCommands.push({
              id: "placeClip",
              params: {
                src: versionId,
                track: typeof p.track === "string" && p.track.trim() ? p.track.trim() : "A3",
                ...(typeof p.at === "number" ? { at: p.at } : {}),
                ...(effectiveLen !== undefined ? { len: effectiveLen } : {}),
                mode: "auto_track",
                withAudio: true,
                gainDb: typeof p.gainDb === "number" ? p.gainDb : -12,
              },
            });
            continue;
          }

          rewrittenCommands.push(cmd);
        }

        if (needsNormalize) {
          const allIds = [...new Set([...existingSourceKeys, ...Object.keys(resolvedSources)])].filter((id) => !id.startsWith("local_"));
          if (allIds.length) {
            const measuredBlocks: Record<string, string> = {};
            for (let i = 0; i < allIds.length; i += 50) {
              try {
                const sound = await ctx.json<Record<string, { blocks?: string }>>("/api/editor/sound", "POST", { sources: allIds.slice(i, i + 50) });
                for (const [id, info] of Object.entries(sound)) {
                  if (typeof info?.blocks === "string" && info.blocks.length > 0) measuredBlocks[id] = info.blocks;
                }
              } catch {
                // Native Mac can still measure loudness locally from disk; Web NLE will report if loudness is missing.
              }
            }
            if (Object.keys(measuredBlocks).length) {
              audioContext = { ...(audioContext ?? {}), measuredBlocks };
            }
          }
        }

        const res = await ctx.json<Args>("/api/editor/nle/wait", "POST", {
          kind: "run",
          commands: rewrittenCommands,
          ...(Object.keys(resolvedSources).length ? { resolvedSources } : {}),
          ...(audioContext ? { audioContext } : {}),
        });
        if (generatedSfx.length && isObj(res)) {
          return { ...res, sfx: generatedSfx };
        }
        return res;
      } catch (err) {
        if (generatedSfx.length) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new ToolError(`${msg}${sfxNote()}`);
        }
        throw err;
      }
    },
  },
  steps: {
    nle_state: "Reading the timeline",
    nle_look: "Looking at the timeline",
    nle_run: "Editing the timeline",
  },
};

