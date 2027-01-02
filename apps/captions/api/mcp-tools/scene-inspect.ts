import { pictureProfile } from "../editor/reference-profile";
import type { LookResult } from "../editor/look";
import { libraryDb } from "../library/db";
import { wordsOf } from "../library/transcribe";
import { auditionAudio, auditionClip, inspectableVersions, libraryTools, LOOK_BUDGET_MS } from "./library";
import { str, ToolError, type Args, type ToolContext, type ToolModule } from "./types";

// Same batch size as media_look and individual editor_look. Continue with the
// boundary sample to keep the change between consecutive pages measurable.
const PAGE = 12;
const number = { type: "number", minimum: 0 };
const index = { type: "integer", minimum: 0 };
const regionKeys = ["x", "y", "width", "height"];
type Region = { x: number; y: number; width: number; height: number };
const full = { x: 0, y: 0, width: 1, height: 1 };
type Source = { version_id: string } | { review: string; n: number } | { edit: string; version: string; artifact?: string };
type Range = { source: Source; start_s: number; end_s: number; region: Region };
type Frame = { jpeg: string; at: number; label?: string };
type Page = { frames: (Frame | null)[]; info: Args; sheets?: string[] };

function id(v: unknown): v is string {
  return typeof v === "string" && /^[\w-]+$/.test(v);
}

function parseRange(raw: unknown): Range {
  const a = (raw ?? {}) as Args;
  const { version_id, review, n, edit, version, start_s, end_s } = a;
  if (typeof start_s !== "number" || typeof end_s !== "number" ||
      !Number.isFinite(start_s) || !Number.isFinite(end_s) || start_s < 0 || end_s <= start_s)
    throw new ToolError("Give start_s and a later end_s in seconds.");
  const region = a.region === undefined ? full : a.region as Region;
  if (!region || ![region.x, region.y, region.width, region.height].every(Number.isFinite) ||
      region.x < 0 || region.y < 0 || region.width <= 0 || region.height <= 0 ||
      region.x + region.width > 1 || region.y + region.height > 1)
    throw new ToolError("Use a positive region inside the picture in 0–1 coordinates.");
  if (a.artifact !== undefined && (!id(a.artifact) || !id(edit) || !id(version)))
    throw new ToolError("Give edit, version and artifact.");
  let source: Source;
  if (id(version_id) && review === undefined && edit === undefined) source = { version_id };
  else if (id(review) && version_id === undefined && edit === undefined && typeof n === "number" && Number.isSafeInteger(n) && n > 0)
    source = { review, n };
  else if (id(edit) && id(version) && review === undefined && version_id === undefined) source = { edit, version, ...(id(a.artifact) && { artifact: a.artifact }) };
  else throw new ToolError("Choose one source per range: version_id, review id with n, or edit with version.");
  return { source, start_s, end_s, region };
}

async function readFrames(ctx: ToolContext, source: Source, times: number[], until: number): Promise<Page> {
  if ("version_id" in source) {
    // This call checks workspace, clip visibility and which computer holds
    // the original. Only use the resolved version for transcript lookup.
    const look = await libraryTools.handlers.media_look({ ...source, times_s: times }, ctx) as {
      frames: { requested_s?: number; atS?: number }[]; _images?: { jpeg: string }[];
      versionId: string; thumbnail_only?: boolean; note?: string;
    };
    const frames = times.map(t => {
      const i = look.frames.findIndex(f => f.requested_s === t);
      const at = look.frames[i]?.atS, jpeg = look._images?.[i]?.jpeg;
      return at != null && jpeg && !look.thumbnail_only ? { jpeg, at } : null;
    });
    const words = wordsOf(libraryDb(), look.versionId)?.filter(w => w.s < until && w.e > times[0]);
    return { frames, info: { version_id: look.versionId, words, note: look.note ??
      (!frames.some(Boolean) ? "No timed video frames available. Still images cannot show motion." : undefined) } };
  }
  if ("review" in source) {
    const path = "/api/review/assets/" + source.review;
    const view = await ctx.json<{ asset: { versions: { n: number; fps?: number; duration: number }[] } }>(path + "?quiet=1");
    const v = view.asset.versions.find(v => v.n === source.n);
    if (!v) throw new ToolError("Review version not found.");
    const frames: Page["frames"] = [];
    for (const t of times) {
      // Mirror the Review reader's last-frame seek, never count a clamped
      // frame after the end as a hold.
      if (t >= v.duration) { frames.push(null); continue; }
      const at = Math.max(0, Math.min(Math.round(t * 1000) / 1000, v.duration - 1 / (v.fps || 25)));
      const response = await ctx.api(path + "/v/" + source.n + "/frame?w=480&t=" + at);
      if (response.status === 202) { frames.push(null); continue; }
      const data = Buffer.from(await response.arrayBuffer());
      if (data[0] !== 255 || data[1] !== 216) throw new ToolError("Review returned no JPEG for this time.");
      frames.push({ at, jpeg: data.toString("base64") });
    }
    return { frames, info: { fps: v.fps, duration_s: v.duration,
      ...(frames.includes(null) ? { note: "Some times are past the end or still being prepared. Retry pending frames." } : {}) } };
  }

  if (source.artifact) {
    const report = await ctx.json<{ timeline_offset_s?: number; coverage?: { out_s: number; in_s: number };
      state?: string; error?: string; frames?: { timeS: number; requestedS: number; data: string }[] }>("/api/editor/render-check", "POST",
      { ...source, timestamps: times, frameWidth: 640, framesOnly: true });
    const frames = times.map(t => {
      if (!report.coverage || t >= report.coverage.out_s - report.coverage.in_s) return null;
      const image = report.frames?.find(f => f.requestedS === t);
      return image ? { at: image.timeS, jpeg: image.data } : null;
    });
    return { frames, info: { timeline_offset_s: report.timeline_offset_s, state: report.state, note: report.error ??
      (report.state ? "Repeat this request when the computer finishes preparing the frames." : undefined) } };
  }
  const q = new URLSearchParams({ rendered: "1", frameWidth: "640", times: times.join(",") });
  const look = await ctx.json<LookResult>(`/api/editor/${source.edit}/drafts/${source.version}/look?${q}`);
  const info = { picture: look.source, note: look.note, notes: look.notes, tiles: look.tiles };
  // A staged contact sheet includes labels, and failed individual reads have
  // placeholders. Never measure either as rendered motion.
  if (!look.individual || look.note)
    return { frames: times.map(() => null), sheets: look.images, info: { ...info, unmeasured: "Showing uncropped draft previews. No complete rendered sequence available." } };
  return { info, frames: times.map(t => {
    const i = look.tiles.findIndex(tile => tile.t === t);
    const tile = look.tiles[i], jpeg = look.images[i];
    return tile && tile.key !== "gap" && jpeg ? { jpeg, at: t, label: tile.key } : null;
  }) };
}

// Use a common small grid to compare different pixel sizes. Report the
// observed shift and error, including ambiguity on blank or repeated plates.
// This is image registration, not a claim about what the subject did.
const W = 64, H = 48;
type Grid = Uint8ClampedArray;
function difference(a: Grid, b: Grid) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 4)
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  return +(sum / (W * H * 3)).toFixed(3);
}

function motion(a: Grid, b: Grid) {
  const rgb_delta = difference(a, b);
  if (!rgb_delta) return { rgb_delta };
  const dx = 8, dy = 6;
  let best = Infinity, next = Infinity, baseline = 0, x = 0, y = 0;
  for (let j = -dy; j <= dy; j++) for (let i = -dx; i <= dx; i++) {
    let sum = 0;
    const offset = (j * W + i) * 4;
    for (let row = dy; row < H - dy; row++) for (let col = dx; col < W - dx; col++) {
      const k = (row * W + col) * 4;
      sum += Math.abs(a[k] - b[k + offset]) + Math.abs(a[k + 1] - b[k + 1 + offset]) + Math.abs(a[k + 2] - b[k + 2 + offset]);
    }
    if (!i && !j) baseline = sum;
    if (sum < best) { next = best; best = sum; x = i; y = j; }
    else next = Math.min(next, sum);
  }
  return {
    rgb_delta,
    shift: best === next ? null : { dx: x, dy: y, search_edge: Math.abs(x) === dx || Math.abs(y) === dy },
    shift_error: +(best / ((W - 2 * dx) * (H - 2 * dy) * 3)).toFixed(3),
    improvement: baseline ? +(1 - best / baseline).toFixed(4) : 0,
  };
}

async function inspect(range: Range, ctx: ToolContext, samples: number, offset: number) {
  const step = (range.end_s - range.start_s) / samples;
  const times = Array.from({ length: Math.min(PAGE, samples - offset) }, (_, i) => range.start_s + (offset + i) * step);
  if (new Set(times).size !== times.length || times.at(-1)! >= range.end_s)
    throw new ToolError("Choose fewer samples or a longer range for distinct timestamps.");
  const page = await readFrames(ctx, range.source, times, range.start_s + (offset + times.length) * step);
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const cols = Math.min(4, times.length), width = 300, height = 200;
  const sheet = createCanvas(cols * width, Math.ceil(times.length / cols) * (height + 24));
  const draw = sheet.getContext("2d");
  draw.fillStyle = "#111111";
  draw.fillRect(0, 0, sheet.width, sheet.height);
  draw.fillStyle = "#ffffff";
  draw.font = "15px sans-serif";
  const grid = createCanvas(W, H).getContext("2d");
  const grids: (Grid | null)[] = [];
  const frames: Args[] = [];
  for (const [i, t] of times.entries()) {
    const frame = page.frames[i];
    const x = (i % cols) * width, y = Math.floor(i / cols) * (height + 24);
    const row: Args = { sample: offset + i, requested_s: t };
    if (typeof page.info.timeline_offset_s === "number") row.timeline_s = t + page.info.timeline_offset_s;
    frames.push(row);
    if (!frame) {
      grids.push(null);
      row.missing = true;
      draw.fillText(`${t.toFixed(4)} s · unavailable`, x + 8, y + height + 17);
      continue;
    }
    const image = await loadImage(Buffer.from(frame.jpeg, "base64"));
    const r = range.region;
    const crop = [image.width * r.x, image.height * r.y, image.width * r.width, image.height * r.height] as const;
    const scale = Math.min(width / crop[2], height / crop[3]);
    const w = crop[2] * scale, h = crop[3] * scale;
    draw.drawImage(image, ...crop, x + (width - w) / 2, y + (height - h) / 2, w, h);
    draw.fillText(`${offset + i} · ${frame.at.toFixed(4)} s`, x + 8, y + height + 17);
    grid.drawImage(image, ...crop, 0, 0, W, H);
    const pixels = grid.getImageData(0, 0, W, H).data;
    grids.push(pixels);
    if ("version_id" in range.source) row.decoded_s = frame.at;
    else row.seek_s = frame.at;
    if (frame.label) row.layer = frame.label;
    const prev = grids[i - 1];
    if (prev && page.frames[i - 1]?.at === frame.at) row.repeated_time = true;
    else if (prev) row.from_previous = motion(prev, pixels);
  }
  return {
    report: { ...range, ...page.info, step_s: step, complete: !grids.includes(null), frames },
    grids, images: page.sheets ?? (grids.some(Boolean) ? [(await sheet.encode("jpeg", 90)).toString("base64")] : []),
  };
}

/** Called after readFrames has checked access to this exact range source. */
async function sound(range: Range, ctx: ToolContext, at: number, duration: number) {
  const source = range.source;
  if ("version_id" in source) {
    const { visible: [row] } = await inspectableVersions(ctx, [source.version_id]);
    if (row) return auditionClip(ctx, row, at, duration, Date.now() + LOOK_BUDGET_MS);
    return;
  }
  if ("review" in source) {
    const { readMeta, sourcePath, workspaceOfVideo } = await import("../review");
    const meta = await readMeta(source.review);
    const version = meta?.versions.find(v => v.n === source.n);
    if (!meta || !version || version.removed || version.status !== "ready") return;
    const data = await auditionAudio(meta.owner, (await workspaceOfVideo(meta)) ?? null,
      { src: sourcePath(meta.id, version.n), at, duration });
    if (data) return { data, basis: "review" };
    return;
  }
  const { readEdit, readDraft } = await import("../editor/store");
  const edit = readEdit(source.edit);
  const draft = readDraft(source.edit, source.version);
  if (!edit || !draft) return;
  let src: string | null;
  if (source.artifact) {
    const { rangeStatus, rangeFile } = await import("../editor/range-preview");
    const status = await rangeStatus(edit.id, source.version, source.artifact);
    if (!status || !("coverage" in status)) return;
    src = rangeFile(edit.id, source.artifact);
  } else {
    src = await (await import("../editor/look")).currentPreview(edit.id, source.version, draft.timeline);
  }
  if (!src) return;
  const data = await auditionAudio(ctx.user.username, edit.projectId ?? null, { src, at, duration });
  if (data) return { data, basis: source.artifact ? "range_preview" : "matching_preview" };
}

export const sceneInspectTools: ToolModule = {
  defs: [{
    name: "scene_inspect",
    description: "See one or compare two moving scenes from library clips, Review videos or rendered drafts. Returns timed contact sheets, sampled RGB changes and estimated motion, plus library word times when available. Select a region to isolate a detail. No quality verdict.",
    inputSchema: {
      type: "object",
      properties: {
        ranges: { type: "array", minItems: 1, maxItems: 2, items: {
          type: "object", description: "Give version_id, review (asset id) with n, or edit with version and optional artifact for an excerpt. Times are file-relative. End is exclusive.",
          properties: {
            version_id: str, review: str, n: { type: "integer", minimum: 1 }, edit: str, version: str, artifact: str,
            start_s: number, end_s: number,
            region: { type: "object", description: "Normalized top-left corner and size in 0–1.", required: regionKeys,
              properties: Object.fromEntries(regionKeys.map(key => [key, { ...number, maximum: 1 }])) },
          }, required: ["start_s", "end_s"],
        } },
        reference_profile: { type: "boolean", description: "Summarize each range’s sample page with palette, brightness, motion and times of strongest changes. Compare a reference to a draft at the same sampling interval." },
        audition: { type: "boolean", description: "Hear each pictured range as a separately labeled MP3, e.g. the original and edited join. Audio pages cover up to 30 seconds per range." },
        audition_offset_s: { ...number, description: "Seconds into each range. Resume with next_audition_offset_s." },
        samples: { type: "integer", minimum: 2, description: "Equally spaced samples per range, default 8. For frame steps use duration × fps. Up to 12 per page." },
        offset: { ...index, description: "Resume using next_offset with the same ranges and samples." },
      },
      required: ["ranges"],
    },
  }],
  handlers: {
    scene_inspect: async ({ ranges, reference_profile, samples = 8, offset = 0, audition, audition_offset_s = 0 }, ctx) => {
      if (!Array.isArray(ranges) || !ranges.length || ranges.length > 2) throw new ToolError("Give one or two ranges.");
      if (typeof samples !== "number" || !Number.isSafeInteger(samples) || samples < 2 ||
          typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset >= samples)
        throw new ToolError("Use at least two samples and a valid sample offset.");
      if (!Number.isFinite(audition_offset_s) || Number(audition_offset_s) < 0) throw new ToolError("Use a non-negative audio offset.");
      const parsed = ranges.map(parseRange);
      const pages = [];
      for (const range of parsed) pages.push(await inspect(range, ctx, samples, offset));
      const [a, b] = pages;
      const report = {
        samples, offset,
        ...(offset + PAGE < samples ? { next_offset: offset + PAGE - 1 } : {}),
        ranges: pages.map(p => reference_profile === true ? { ...p.report, reference_profile: pictureProfile(p.report.frames, p.grids) } : p.report),
        ...(b ? { between_ranges_rgb_delta: a.grids.map((g, i) => g && b.grids[i] ? difference(g, b.grids[i]) : null) } : {}),
        measurement: "Ordered by sample index, aligned by fraction of each range. Library decoded_s is the frame timestamp. Review and draft seek_s are seek targets. RGB delta is mean absolute channel change (0–255) on a 64×48 crop grid. Low values only indicate similar samples. Shift matches the central area within ±8 horizontal and ±6 vertical grid cells, positive right/down. A tie gives null. Check the match error and images before interpreting a shift across cuts, zooms or occlusions.",
        _images: pages.flatMap((p, i) => p.images.map(jpeg => ({ text: `Range ${i + 1} in sample order`, jpeg }))),
      };
      if (audition !== true) return report;
      const { _images, ...facts } = report;
      const blocks: Args[] = [];
      const audio: Args[] = [];
      let more = false;
      for (const [i, range] of parsed.entries()) {
        const start = range.start_s + Number(audition_offset_s);
        if (start >= range.end_s) continue;
        const end = Math.min(range.end_s, start + 30);
        more ||= end < range.end_s;
        const clip = await sound(range, ctx, start, end - start);
        audio.push({ range: i + 1, requested_s: [start, end], ...(clip ? { basis: clip.basis } : { unavailable: true }) });
        if (clip) blocks.push({ type: "text", text: `Range ${i + 1} · ${start}–${end}s · ${clip.basis}` },
          { type: "audio", mimeType: "audio/mpeg", data: clip.data });
      }
      return [{ type: "text", text: JSON.stringify({ ...facts, audio, ...(more ? { next_audition_offset_s: Number(audition_offset_s) + 30 } : {}) }) },
        ..._images.flatMap(i => [{ type: "text", text: i.text }, { type: "image", mimeType: "image/jpeg", data: i.jpeg }]), ...blocks];
    },
  },
  steps: { scene_inspect: "Comparing pictures and timing" },
};
