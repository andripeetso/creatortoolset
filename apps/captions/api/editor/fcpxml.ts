import path from "node:path";
import { pathToFileURL } from "node:url";
import { isStillSource, trackIdsOf, type AnyTrackId, type Item, type Timeline, type TimelineSource } from "../../contracts/editor";
import { motion, retime } from "./carry";
import { fitted } from "./framing";
import { meanSpeed } from "./plan";

/**
 * A draft as FCPXML 1.10 (Final Cut Pro's own exchange format): one asset per source, the speaker track (V1) as the spine
 * with each clip's own sound (A1), overlay video tracks V2..V9 on lanes +1..+8, extra audio tracks A2..A9 on lanes -1..-8,
 * audio volume adjustments (`<adjust-volume>`), and timeline markers. Times are exact rationals: 1001-based for
 * 23.976, 29.97 and 59.94 fps.
 *
 * Checked in Resolve 21.2: each clip lands on its frame from 01:00:00:00 with its source in-point, at 25, 50, 29.97
 * and 59.94 fps; a file that is not at its path is found by name in a folder the import is told to search (with none,
 * a scripted import fails); adjust-transform comes in as Resolve's Zoom and Tilt (scale 1.2 and position "0 5" on a
 * 1080 timeline = Zoom 1.2, Tilt 54 px up). Resolve keeps no marker from an FCPXML in any form (on a clip, a chapter
 * marker, a to-do, version 1.9) and writes none into its own: the lines' markers reach Resolve in the OTIO (otio.ts).
 * A reframed shot's moving window (Item.path) is its position keyed in the clip's own time (keyframeAnimation, linear
 * between keys every frame it eases, framing.ts panKeys, summed with the shot's moves in carry.ts motion); Final Cut
 * plays it, Resolve reads moving transforms from an FCPXML less surely than from the OTIO, which carries the same keys.
 *
 * A planned shot's moves (punch, zoom, shake, a whip) are keyframes on adjust-transform, its freezes, ramp and
 * reverse a timeMap, a dissolve a Cross Dissolve centred on the cut (carry.ts says what else is left out).
 */

const gcd = (a: number, b: number): number => {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) [x, y] = [y, x % y];
  return x || 1;
};

/** A frame's duration as [num, den] seconds: 1001/30000 for 29.97, 1/25 for 25. */
export function frameDuration(fps: number): [number, number] {
  const ntsc = Math.round(fps * 1.001);
  if (Math.abs(fps - (ntsc * 1000) / 1001) < 0.01 && Math.abs(fps - Math.round(fps)) > 0.001) return [1001, ntsc * 1000];
  if (Number.isInteger(fps) && fps > 0) return [1, fps];
  return [1000, Math.max(1, Math.round(fps * 1000))];
}

/** `frames` at `fps` as an FCPXML time: "0s", "2s", "1001/500s". */
export function time(frames: number, fps: number): string {
  const [n, d] = frameDuration(fps);
  const num = Math.round(frames) * n;
  if (!num) return "0s";
  const g = gcd(Math.abs(num), d);
  return d / g === 1 ? `${num / g}s` : `${num / g}/${d / g}s`;
}

/** Adds two frame offsets at possibly different frame rates into one exact reduced FCPXML rational time. */
function addTime(f1: number, fps1: number, f2: number, fps2: number): string {
  const [n1, d1] = frameDuration(fps1);
  const [n2, d2] = frameDuration(fps2);
  const lcm = (d1 / gcd(d1, d2)) * d2;
  const num = Math.round(f1) * n1 * (lcm / d1) + Math.round(f2) * n2 * (lcm / d2);
  if (!num) return "0s";
  const g = gcd(Math.abs(num), lcm);
  return lcm / g === 1 ? `${num / g}s` : `${num / g}/${lcm / g}s`;
}

const pct = (px: number, of: number) => Math.round((px / of) * 100 * 1000) / 1000;
const esc = (s: string | undefined) => (s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** An absolute path as a file URL; a relative one (a zip's media/) as a relative URL. */
const url = (file: string) => (path.isAbsolute(file) ? pathToFileURL(file).href : file.split("/").map(encodeURIComponent).join("/"));

/** Reads gainDb / gain_db (non-zero dB) from an item, supporting both Timeline and Edj v2 naming. */
const itemGainDb = (i: Item): number | undefined => {
  const g = i.gainDb ?? (i as Item & { gain_db?: number }).gain_db;
  return typeof g === "number" && Number.isFinite(g) && g !== 0 ? Math.round(g * 1000) / 1000 : undefined;
};

/** Finds matching A1 voice gain for a V1 spine clip when gain is stored on A1. */
function spineGainDb(tl: Timeline, v1: Item): number | undefined {
  const own = itemGainDb(v1);
  if (own !== undefined) return own;
  const a1 = tl.tracks.A1?.items.find((a) => (v1.link && a.link === v1.link) || (a.src === v1.src && a.rec === v1.rec && a.len === v1.len));
  return a1 ? itemGainDb(a1) : undefined;
}

/** Standard FCPXML audio role token for an audio track name. */
function audioRoleOf(trackId: AnyTrackId, trackName: string): string {
  const lower = trackName.trim().toLowerCase();
  if (trackId === "A1" || lower.includes("voice") || lower.includes("dialog")) return "dialogue";
  if (trackId === "A2" || lower.includes("music")) return "music";
  return "effects";
}

/** The draft as an FCPXML 1.10 document; `files` maps each source key to its media path. */
export function toFcpxml(tl: Timeline, files: Record<string, string>): string {
  const overlayV = trackIdsOf(tl.tracks, "V", true).filter((t) => (tl.tracks[t]?.items.length ?? 0) > 0);
  const extraA = trackIdsOf(tl.tracks, "A", true).filter((t) => (tl.tracks[t]?.items.length ?? 0) > 0);
  const v1Items = [...tl.tracks.V1.items].sort((a, b) => a.rec - b.rec);
  const soloA1 = v1Items.length === 0 && (tl.tracks.A1?.items.length ?? 0) > 0;
  const allActiveTracks: AnyTrackId[] = ["V1", ...overlayV, ...(soloA1 ? (["A1"] as const) : []), ...extraA];
  const allItems = allActiveTracks.flatMap((t) => tl.tracks[t]?.items ?? []);

  const ids = new Map<string, { asset: string; format: string }>();
  const res: string[] = [`    <format id="r1" frameDuration="${time(1, tl.fps)}" width="${tl.width}" height="${tl.height}"/>`];
  const used = [...new Set(allItems.map((i) => i.src))];
  const dissolves = (["V1", ...overlayV] as AnyTrackId[]).some((t) => tl.tracks[t]!.items.some((i) => i.enter === "dissolve"));
  if (dissolves) res.push(`    <effect id="rx" name="Cross Dissolve" uid="${CROSS_DISSOLVE}"/>`);
  used.forEach((key, k) => {
    const s = tl.sources[key];
    const file = files[key];
    const ownerTrack = allActiveTracks.find((t) => tl.tracks[t]?.items.some((i) => i.src === key)) ?? "V1";
    if (!s || !file) throw new Error(`${ownerTrack}: no media for ${key}`);
    const format = `r${2 + 2 * k}`;
    const asset = `r${3 + 2 * k}`;
    ids.set(key, { asset, format });
    const still = isStillSource(s);
    const maxLen = Math.max(1, ...allItems.filter((i) => i.src === key).map((i) => Math.round((i.len * s.fps) / tl.fps)));
    const assetDur = still ? maxLen : s.dur;
    res.push(`    <format id="${format}" frameDuration="${time(1, s.fps)}" width="${s.w || tl.width}" height="${s.h || tl.height}"/>`);
    res.push(
      still
        ? `    <asset id="${asset}" name="${esc(s.name)}" start="${time(s.tc, s.fps)}" duration="${time(assetDur, s.fps)}" hasVideo="${s.w ? 1 : 0}" format="${format}">`
        : `    <asset id="${asset}" name="${esc(s.name)}" start="${time(s.tc, s.fps)}" duration="${time(assetDur, s.fps)}" hasVideo="${s.w ? 1 : 0}" hasAudio="1" format="${format}" audioSources="1" audioChannels="2" audioRate="48000">`,
      `      <media-rep kind="original-media" src="${esc(url(file))}"/>`,
      `    </asset>`,
    );
  });

  // the sequence starts at 01:00:00:00 and a spine's offsets are in its time, so they count from there (as Resolve writes them)
  const t0 = 3600 * Math.round(tl.fps);

  interface SpineSeg {
    kind: "clip" | "gap";
    rec: number;
    len: number;
    item?: Item;
    src?: TimelineSource;
    id?: { asset: string; format: string };
    srcStartFrames?: number;
    dissolve?: string[];
    markers: string[];
    connected: string[];
  }

  const segs: SpineSeg[] = [];
  let at = 0;
  for (const i of v1Items) {
    if (i.rec < at) throw new Error(`V1: the clip at ${i.rec} overlaps the one before`);
    if (i.rec > at) segs.push({ kind: "gap", rec: at, len: i.rec - at, markers: [], connected: [] });
    let dissolve: string[] | undefined;
    if (i.enter === "dissolve") {
      const d = dissolveFrames(tl, i);
      const half = i.rec ? Math.floor(d / 2) : 0; // the first shot fades in from black, from its first frame
      dissolve = [`          <transition name="Cross Dissolve" offset="${time(t0 + i.rec - half, tl.fps)}" duration="${time(d, tl.fps)}">`, `            <filter-video ref="rx" name="Cross Dissolve"/>`, `          </transition>`];
    }
    const s = tl.sources[i.src]!;
    segs.push({ kind: "clip", rec: i.rec, len: i.len, item: i, src: s, id: ids.get(i.src)!, srcStartFrames: s.tc + i.in, dissolve, markers: [], connected: [] });
    at = i.rec + i.len;
  }

  // Ensure a trailing spine gap exists when connected tracks extend past V1 (or V1 is empty)
  const maxConnectedEnd = [
    ...overlayV.flatMap((t) => tl.tracks[t]!.items.map((i) => i.rec + i.len)),
    ...(soloA1 ? tl.tracks.A1.items.map((i) => i.rec + i.len) : []),
    ...extraA.flatMap((t) => tl.tracks[t]!.items.map((i) => i.rec + i.len)),
  ].reduce((m, end) => Math.max(m, end), 0);
  if (maxConnectedEnd > at) {
    segs.push({ kind: "gap", rec: at, len: maxConnectedEnd - at, markers: [], connected: [] });
    at = maxConnectedEnd;
  } else if (!segs.length && tl.markers.length) {
    const markerEnd = Math.max(1, ...tl.markers.map((m) => m.rec + 1));
    segs.push({ kind: "gap", rec: 0, len: markerEnd, markers: [], connected: [] });
    at = markerEnd;
  }

  const parentFor = (rec: number): SpineSeg | undefined =>
    segs.find((s) => s.rec <= rec && rec < s.rec + s.len) ?? [...segs].reverse().find((s) => s.rec <= rec) ?? segs[0];

  const offsetInParent = (parent: SpineSeg, rec: number): string =>
    parent.kind === "clip" ? addTime(parent.srcStartFrames!, parent.src!.fps, rec - parent.rec, tl.fps) : time(rec - parent.rec, tl.fps);

  // Attach timeline markers onto their enclosing spine clip or gap
  for (const m of tl.markers) {
    const seg = parentFor(m.rec);
    if (!seg) continue;
    if (seg.kind === "clip") {
      const s = seg.src!;
      const i = seg.item!;
      const frame = s.tc + i.in + Math.round(((m.rec - i.rec) * s.fps) / tl.fps);
      seg.markers.push(`<marker start="${time(frame, s.fps)}" duration="${time(1, s.fps)}" value="${esc(m.name)}" note="${esc(m.note)}"/>`);
    } else {
      seg.markers.push(`<marker start="${time(m.rec - seg.rec, tl.fps)}" duration="${time(1, tl.fps)}" value="${esc(m.name)}" note="${esc(m.note)}"/>`);
    }
  }

  // Attach V2..V9 as connected video asset-clips on lanes +1..+8
  for (const t of overlayV) {
    const lane = Number(t.slice(1)) - 1; // V2 -> +1, ..., V9 -> +8
    const items = [...tl.tracks[t]!.items].sort((a, b) => a.rec - b.rec);
    for (const i of items) {
      const parent = parentFor(i.rec);
      if (!parent) continue;
      const s = tl.sources[i.src]!;
      const id = ids.get(i.src)!;
      const off = offsetInParent(parent, i.rec);
      parent.connected.push(...connectedVideoClip(tl, i, s, id, lane, off));
    }
  }

  // Attach solo A1 (when V1 is empty) and A2..A9 as connected audio clips on distinct negative lanes
  const audioTracksToAttach: Array<{ track: AnyTrackId; lane: number }> = [
    ...(soloA1 ? [{ track: "A1" as AnyTrackId, lane: -1 }] : []),
    ...extraA.map((t) => ({ track: t, lane: soloA1 ? -Number(t.slice(1)) : -(Number(t.slice(1)) - 1) })), // when soloA1: A1 -> -1, A2 -> -2..A9 -> -9; else A2 -> -1..A9 -> -8
  ];
  for (const { track, lane } of audioTracksToAttach) {
    const tr = tl.tracks[track]!;
    const role = audioRoleOf(track, tr.name);
    const items = [...tr.items].sort((a, b) => a.rec - b.rec);
    for (const i of items) {
      const parent = parentFor(i.rec);
      if (!parent) continue;
      const s = tl.sources[i.src]!;
      const id = ids.get(i.src)!;
      const off = offsetInParent(parent, i.rec);
      parent.connected.push(...connectedAudioClip(tl, i, s, id, lane, off, role, tr.name));
    }
  }

  const spine: string[] = [];
  for (const seg of segs) {
    if (seg.kind === "gap") {
      const inner = [...seg.markers, ...seg.connected];
      const open = `<gap name="Gap" offset="${time(t0 + seg.rec, tl.fps)}" duration="${time(seg.len, tl.fps)}"`;
      if (inner.length) spine.push(`          ${open}>`, ...inner.map((l) => `            ${l}`), `          </gap>`);
      else spine.push(`          ${open}/>`);
    } else {
      if (seg.dissolve) spine.push(...seg.dissolve);
      spine.push(...assetClip(tl, seg.item!, seg.src!, seg.id!, t0, seg.markers, seg.connected));
    }
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE fcpxml>`,
    `<fcpxml version="1.10">`,
    `  <resources>`,
    ...res,
    `  </resources>`,
    `  <library>`,
    `    <event name="AI Editor">`,
    `      <project name="${esc(tl.name)}">`,
    `        <sequence format="r1" duration="${time(at, tl.fps)}" tcStart="${time(t0, tl.fps)}" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
    `          <spine>`,
    ...spine.map((l) => `  ${l}`),
    `          </spine>`,
    `        </sequence>`,
    `      </project>`,
    `    </event>`,
    `  </library>`,
    `</fcpxml>`,
    ``,
  ].join("\n");
}

/** Final Cut's Cross Dissolve, by the id its own files give it. */
const CROSS_DISSOLVE = "FxPlug:4731E73A-8DAC-4113-9A30-AE85B1761265";
/** A dissolve's length: as the preview's, 0.3 s or half the shot when that is shorter. */
export const dissolveFrames = (tl: Timeline, i: Item) => Math.max(2, Math.round(Math.min(0.3 * tl.fps, i.len / 2)));

function clipInnerVisual(tl: Timeline, i: Item, s: TimelineSource): string[] {
  const srcFrames = (rec: number) => s.tc + i.in + Math.round(((rec - i.rec) * s.fps) / tl.fps);
  const inner: string[] = [];
  // a planned shot's freezes, ramp or reverse, point by point; else its speed: source time runs `speed` times as fast
  const map = retime(tl, i);
  const speed = meanSpeed(i, tl.fps);
  if (map) {
    inner.push(`<timeMap>`, ...map.map((p) => `  <timept time="${time(Math.round(p.t * s.fps), s.fps)}" value="${time(Math.round(p.v * s.fps), s.fps)}" interp="linear"/>`), `</timeMap>`);
  } else if (speed !== 1) {
    const d = (i.len * s.fps) / tl.fps;
    inner.push(`<timeMap>`, `  <timept time="0s" value="0s" interp="linear"/>`, `  <timept time="${time(Math.round(d), s.fps)}" value="${time(Math.round(d * speed), s.fps)}" interp="linear"/>`, `</timeMap>`);
  }
  // position is in hundredths of the frame's height on both axes, + x right, + y up; a reframed window is in x
  const pos = (k: { x: number; y: number }) => `${pct(k.x, tl.height)} ${pct(k.y, tl.height)}`;
  const keys = motion(tl, i);
  if (keys.length > 1) {
    const anim = (name: string, v: (k: (typeof keys)[number]) => string) => [
      `  <param name="${name}">`,
      `    <keyframeAnimation>`,
      ...keys.map((k) => `      <keyframe time="${time(srcFrames(i.rec + k.f), s.fps)}" value="${v(k)}" interp="linear" curve="linear"/>`),
      `    </keyframeAnimation>`,
      `  </param>`,
    ];
    inner.push(`<adjust-transform>`, ...anim("position", pos), ...anim("scale", (k) => `${k.zoom} ${k.zoom}`), `</adjust-transform>`);
  } else if (keys[0]!.zoom !== 1 || keys[0]!.x || keys[0]!.y) {
    inner.push(`<adjust-transform position="${pos(keys[0]!)}" scale="${keys[0]!.zoom} ${keys[0]!.zoom}"/>`);
  }
  return inner;
}

function assetClip(
  tl: Timeline,
  i: Item,
  s: TimelineSource,
  id: { asset: string; format: string },
  t0: number,
  markers: string[],
  connected: string[],
): string[] {
  const inner = clipInnerVisual(tl, i, s);
  const gain = spineGainDb(tl, i);
  if (gain !== undefined) inner.push(`<adjust-volume amount="${gain}dB"/>`);
  inner.push(...markers, ...connected);
  const disabled = i.enabled === false ? ` enabled="0"` : "";
  const open = `<asset-clip ref="${id.asset}" name="${esc(s.name)}" offset="${time(t0 + i.rec, tl.fps)}" start="${time(s.tc + i.in, s.fps)}" duration="${time(i.len, tl.fps)}" format="${id.format}" tcFormat="NDF"${disabled}`;
  return inner.length ? [`          ${open}>`, ...inner.map((l) => `            ${l}`), `          </asset-clip>`] : [`          ${open}/>`];
}

function connectedVideoClip(
  tl: Timeline,
  i: Item,
  s: TimelineSource,
  id: { asset: string; format: string },
  lane: number,
  offset: string,
): string[] {
  const inner = clipInnerVisual(tl, i, s);
  const gain = itemGainDb(i);
  if (gain !== undefined) inner.push(`<adjust-volume amount="${gain}dB"/>`);
  const disabled = i.enabled === false ? ` enabled="0"` : "";
  const open = `<asset-clip ref="${id.asset}" lane="${lane}" name="${esc(s.name)}" offset="${offset}" start="${time(s.tc + i.in, s.fps)}" duration="${time(i.len, tl.fps)}" format="${id.format}" tcFormat="NDF"${disabled}`;
  return inner.length ? [`${open}>`, ...inner.map((l) => `  ${l}`), `</asset-clip>`] : [`${open}/>`];
}

function connectedAudioClip(
  tl: Timeline,
  i: Item,
  s: TimelineSource,
  id: { asset: string; format: string },
  lane: number,
  offset: string,
  role: string,
  trackName: string,
): string[] {
  const inner: string[] = [];
  const gain = itemGainDb(i);
  if (gain !== undefined) inner.push(`<adjust-volume amount="${gain}dB"/>`);
  const disabled = i.enabled === false ? ` enabled="0"` : "";
  const audioRoleAttr = trackName ? ` audioRole="${esc(trackName)}"` : "";
  const open = `<audio ref="${id.asset}" lane="${lane}" offset="${offset}" name="${esc(s.name)}" start="${time(s.tc + i.in, s.fps)}" duration="${time(i.len, tl.fps)}" role="${esc(role)}"${audioRoleAttr} srcCh="1, 2"${disabled}`;
  return inner.length ? [`${open}>`, ...inner.map((l) => `  ${l}`), `</audio>`] : [`${open}/>`];
}

const param7 = (id: string, value: string, keys: string[] = []) => `<parameter><parameterid>${id}</parameterid><name>${id}</name><value>${value}</value>${keys.join("")}</parameter>`;
const effect7 = (name: string, id: string, params: string[]) =>
  `<filter><effect><name>${name}</name><effectid>${id}</effectid><effectcategory>motion</effectcategory><effecttype>motion</effecttype><mediatype>video</mediatype>${params.join("")}</effect></filter>`;

/** A picture's Basic Motion (framing and moves) and Time Remap (speed, reverse), as FCP 7 XML filters. */
function filters7(tl: Timeline, i: Item, s: TimelineSource, speed: number): string {
  const fit = s.w ? fitted(s, tl.width, tl.height).w / s.w : 1;
  const keys = motion(tl, i);
  const scale = (k: (typeof keys)[number]) => `${Math.round(k.zoom * fit * 100 * 1000) / 1000}`;
  const center = (k: (typeof keys)[number]) => `<horiz>${Math.round((k.x / tl.width) * 1e5) / 1e5}</horiz><vert>${Math.round((-k.y / tl.height) * 1e5) / 1e5}</vert>`;
  const inAtSeq = s.fps === tl.fps ? Math.round(i.in) : Math.round((i.in * tl.fps) / s.fps);
  const when = (k: (typeof keys)[number]) => inAtSeq + Math.round(k.f * speed);
  const kf = (v: (k: (typeof keys)[number]) => string) => (keys.length > 1 ? keys.map((k) => `<keyframe><when>${when(k)}</when><value>${v(k)}</value></keyframe>`) : []);
  const out: string[] = [];
  if (keys.length > 1 || scale(keys[0]!) !== "100" || keys[0]!.x || keys[0]!.y) {
    out.push(effect7("Basic Motion", "basic", [param7("scale", scale(keys[0]!), kf(scale)), param7("center", center(keys[0]!), kf(center))]));
  }
  const reverse = !!i.fx?.some((f) => f.type === "reverse");
  if (speed !== 1 || reverse) {
    out.push(effect7("Time Remap", "timeremap", [param7("variablespeed", "0"), param7("speed", `${Math.round(speed * 100 * 1000) / 1000}`), param7("reverse", reverse ? "TRUE" : "FALSE"), param7("frameblending", "FALSE")]));
  }
  return out.join("");
}

/** An audio clip's Audio Levels filter (gainDb / gain_db) in FCP 7 XML. */
function audioFilters7(i: Item): string {
  const db = itemGainDb(i);
  if (db === undefined) return "";
  const level = Math.round(Math.pow(10, db / 20) * 1e5) / 1e5;
  return `<filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid><effectcategory>audiolevels</effectcategory><effecttype>audiolevels</effecttype><mediatype>audio</mediatype><parameter><parameterid>level</parameterid><name>Level</name><valuemin>0</valuemin><valuemax>3.98109</valuemax><value>${level}</value></parameter><parameter><parameterid>gaindb</parameterid><name>Gain (dB)</name><value>${db}</value></parameter></effect></filter>`;
}

/** An FCP 7 XML rate: whole timebase, NTSC flag for 23.976, 29.97 and 59.94. */
const rate7 = (fps: number) => `<rate><timebase>${Math.round(fps)}</timebase><ntsc>${Number.isInteger(fps) ? "FALSE" : "TRUE"}</ntsc></rate>`;

/**
 * The draft as FCP 7 XML (xmeml 4), the timeline Premiere Pro opens as a new project: every active video track
 * (V1..V9), every active audio track (A1..A9) with Audio Levels volume filters, and sequence markers. Clipitem timing
 * uses the sequence rate while each <file> carries its native source rate. Each picture's framing, reframed window and
 * moves are Basic Motion (scale in % of the file's own size, keyframed), its speed and reverse Time Remap.
 */
export function toFcp7Xml(tl: Timeline, files: Record<string, string>): string {
  const written = new Set<string>();
  const t0 = 3600 * Math.round(tl.fps);
  const clip = (track: AnyTrackId, i: Item, k: number, kind: "video" | "audio") => {
    const s = tl.sources[i.src];
    const file = files[i.src];
    if (!s || !file) throw new Error(`${track}: no media for ${i.src}`);
    const still = isStillSource(s);
    const dur = still ? Math.max(1, Math.round((i.len * s.fps) / tl.fps)) : s.dur;
    const id = `file-${i.src}`;
    // the file in full the first time it is named, by id after that
    const fileXml = written.has(id)
      ? `<file id="${esc(id)}"/>`
      : (written.add(id),
        `<file id="${esc(id)}"><name>${esc(s.name)}</name><pathurl>${esc(url(file))}</pathurl>${rate7(s.fps)}<duration>${dur}</duration>` +
          `<timecode>${rate7(s.fps)}<frame>${s.tc}</frame><displayformat>NDF</displayformat></timecode>` +
          `<media>${s.w ? `<video><samplecharacteristics><width>${s.w}</width><height>${s.h}</height></samplecharacteristics></video>` : ""}${still ? "" : "<audio><channelcount>2</channelcount></audio>"}</media></file>`);
    // FCP 7 XML clipitem start/end/in/out/duration share the clipitem's <rate>, so express clipitem timing in
    // sequence frames (tl.fps) while keeping the source's native rate and duration on <file>.
    const speed = kind === "video" ? meanSpeed(i, tl.fps) : 1;
    const clipDur = s.fps === tl.fps ? dur : Math.max(1, Math.round((dur * tl.fps) / s.fps));
    const clipIn = s.fps === tl.fps ? Math.round(i.in) : Math.round((i.in * tl.fps) / s.fps);
    const clipOut = clipIn + Math.round(i.len * speed);
    const clipStart = Math.round(i.rec);
    const clipEnd = Math.round(i.rec + i.len);
    const clipId = track === "V1" || track === "A1" ? `${kind}-${k + 1}` : `${kind}-${track.toLowerCase()}-${k + 1}`;
    const disabled = i.enabled === false ? "<enabled>FALSE</enabled>" : "";
    const fx = kind === "video" ? filters7(tl, i, s, speed) : audioFilters7(i);
    return `          <clipitem id="${clipId}"><name>${esc(s.name)}</name><duration>${clipDur}</duration>${rate7(tl.fps)}` +
      `<start>${clipStart}</start><end>${clipEnd}</end><in>${clipIn}</in><out>${clipOut}</out>${disabled}${fileXml}` +
      `<sourcetrack><mediatype>${kind}</mediatype>${kind === "audio" ? "<trackindex>1</trackindex>" : ""}</sourcetrack>${fx}</clipitem>`;
  };

  // All active video tracks (V1 always present, plus active V2..V9)
  const vTrackIds: AnyTrackId[] = ["V1", ...trackIdsOf(tl.tracks, "V", true).filter((t) => (tl.tracks[t]?.items.length ?? 0) > 0)];
  const videoTracksXml: string[] = [];
  let end = 0;
  for (const t of vTrackIds) {
    const items = [...(tl.tracks[t]?.items ?? [])].sort((a, b) => a.rec - b.rec);
    for (const i of items) end = Math.max(end, i.rec + i.len);
    const clips = items.map((i, k) => (tl.sources[i.src]?.w ? clip(t, i, k, "video") : null)).filter((l): l is string => !!l);
    videoTracksXml.push(`        <track>`, ...clips, `        </track>`);
  }

  // All active audio tracks (A1 uses A1 items when present, else V1's non-still items; plus active A2..A9)
  const aTrackIds: AnyTrackId[] = ["A1", ...trackIdsOf(tl.tracks, "A", true).filter((t) => (tl.tracks[t]?.items.length ?? 0) > 0)];
  const audioTracksXml: string[] = [];
  for (const t of aTrackIds) {
    const rawItems = t === "A1" && !(tl.tracks.A1?.items.length) ? tl.tracks.V1.items : (tl.tracks[t]?.items ?? []);
    const items = [...rawItems].sort((a, b) => a.rec - b.rec);
    for (const i of items) end = Math.max(end, i.rec + i.len);
    const clips = items.map((i, k) => (isStillSource(tl.sources[i.src]) ? null : clip(t, i, k, "audio"))).filter((l): l is string => !!l);
    audioTracksXml.push(`        <track>`, ...clips, `        </track>`);
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE xmeml>`,
    `<xmeml version="4">`,
    `  <sequence id="sequence-1">`,
    `    <name>${esc(tl.name)}</name>`,
    `    <duration>${end}</duration>`,
    `    ${rate7(tl.fps)}`,
    `    <timecode>${rate7(tl.fps)}<frame>${t0}</frame><displayformat>NDF</displayformat></timecode>`,
    `    <media>`,
    `      <video>`,
    `        <format><samplecharacteristics>${rate7(tl.fps)}<width>${tl.width}</width><height>${tl.height}</height></samplecharacteristics></format>`,
    ...videoTracksXml,
    `      </video>`,
    `      <audio>`,
    ...audioTracksXml,
    `      </audio>`,
    `    </media>`,
    ...tl.markers.map((m) => `    <marker><name>${esc(m.name)}</name><comment>${esc(m.note)}</comment><in>${m.rec}</in><out>-1</out></marker>`),
    `  </sequence>`,
    `</xmeml>`,
    ``,
  ].join("\n");
}

