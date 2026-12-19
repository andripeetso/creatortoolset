import type { DatabaseSync } from "node:sqlite";
import { isStillSource, trackIdsOf, type Timeline } from "../../contracts/editor";
import type { Moment, Origin } from "../library/documentary";
import { wordsOf } from "../library/transcribe";
import { timelineWords, speechPhrases } from "./rhythm";
import { compareRanges, pictureUse } from "./picture-use";
import { sourceSpan } from "./plan";
import { actionLabel, byMoment, recurringActions } from "./film-revisions";

interface MomentUse {
  at: number;
  duration: number;
  from: number;
  span: number;
  action?: string;
  beat?: string;
  evidence?: string;
  callback?: string;
  staged?: boolean;
  line?: string;
  spoken?: string;
  recipe?: string;
  frames?: { local_s: number; original_s: number; timeline_s: number; seen?: string[] }[];
  must_show?: string[];
  seen?: string[];
  unconfirmed?: string[];
  inspectionOutsideCut?: boolean;
}
export interface Usage extends MomentUse {
  rec?: number;
  sourceKey?: string;
  ramp?: boolean;
  src: string;
  version: string;
  track: string;
  title: string;
  origin?: Origin;
  // A continuous shot counts once for replay statistics, even with simultaneous actions.
  moments?: MomentUse[];
}

function evidenceFor(m: Moment, start: number, end: number, offset: number, timelineAt: (t: number) => number) {
  const labels = new Map<number, string[]>();
  for (const { at, label } of m.observations ?? []) labels.set(at, [...(labels.get(at) ?? []), label]);
  const inspected = new Set([...(m.inspected ?? []), ...labels.keys()]);
  const frames = [...inspected].filter(t => t >= start && t < end).sort((a, b) => a - b)
    .map(t => ({ local_s: t, original_s: t + offset, timeline_s: timelineAt(t), seen: labels.get(t) }));
  // Untimed notes describe the entire selection. They cannot prove which side of a trim held the detail.
  const whole = start <= (m.start ?? start) && end >= (m.end ?? end);
  const seen = [...new Set([...(whole ? m.seen ?? [] : []), ...frames.flatMap(f => f.seen ?? [])])];
  const observed = new Set(seen.map(actionLabel));
  return {
    action: m.action, evidence: m.evidence, callback: m.callback, line: m.line, recipe: m.recipe,
    must_show: m.must_show, seen, frames, inspectionOutsideCut: inspected.size > frames.length,
    unconfirmed: m.must_show?.filter(label => !observed.has(actionLabel(label))),
  };
}

export function shots(d: DatabaseSync, tl: Timeline, edit: string) {
  const items: Usage[] = [];
  const read = d.prepare(`SELECT s.data,r.offset FROM source_ranges r JOIN documentary_sources s USING(library_id,origin) WHERE r.version=?`);
  // The JSON predicates scan the moment history. Read it once per timeline, not once per clip.
  const chosen = new Map<string, { beat: string; moment: Moment }[]>();
  const rows = d.prepare(
    `SELECT beat,data FROM film_moments WHERE json_extract(data,'$.edit')=? AND json_extract(data,'$.decision')='selected' ORDER BY json_extract(data,'$.start'), beat`,
  ).all(edit);
  for (const row of rows) {
    const moment = JSON.parse(String(row.data)) as Moment;
    if (!moment.version) continue;
    const list = chosen.get(moment.version) ?? [];
    list.push({ beat: String(row.beat), moment });
    chosen.set(moment.version, list);
  }
  const above: { start: number; end: number }[] = [];
  for (const track of [...trackIdsOf(tl.tracks, "V").reverse(), ...trackIdsOf(tl.tracks, "A")]) {
    const layer = tl.tracks[track];
    if (!layer || layer.hidden || layer.mute) continue;
    const audio = track.startsWith("A");
    for (const i of layer.items) {
      if (i.enabled === false || i.len <= 0) continue;
      let visible = [[i.rec, i.rec + i.len] as [number, number]];
      if (!audio)
        for (const mask of above)
          visible = visible.flatMap(
            ([a, b]) =>
              [
                [a, Math.min(b, mask.start)],
                [Math.max(a, mask.end), b],
              ].filter(([x, y]) => x! < y!) as [number, number][],
          );
      for (const part of [i, ...(i.split ?? [])]) {
        const s = tl.sources[part.src];
        if (!s || (audio && s.sound === false)) continue;
        const version = s.versionId || part.src;
        const source = read.get(version);
        const origin: Origin | undefined = source ? JSON.parse(String(source.data)) : undefined;
        const choices = chosen.get(version) ?? [];
        for (const [a, b] of visible) {
          const span = (n: number) => (i.freeze || isStillSource(s) ? 0 : sourceSpan((n - i.rec) / tl.fps, i.speed, i.ramp));
          const start = part.in / (s.fps || tl.fps) + span(a);
          const consumed = span(b) - span(a);
          const offset = Number(source?.offset ?? 0);
          const end = start + consumed;
          const held = !consumed;
          const timelineAt = (t: number) => {
            if (held || t <= start) return a / tl.fps;
            if (t >= end) return b / tl.fps;
            if (!i.ramp?.length) return (a + (t - start) / consumed * (b - a)) / tl.fps;
            // Invert the same monotone speed curve used to compute the source interval.
            let lo = a, hi = b;
            while (hi - lo > 1e-6) {
              const mid = (lo + hi) / 2;
              if (span(mid) - span(a) < t - start) lo = mid;
              else hi = mid;
            }
            return hi / tl.fps;
          };
          const range = (left: number, right: number) => ({
            from: left + offset, span: right - left, at: timelineAt(left),
            duration: held ? (b - a) / tl.fps : timelineAt(right) - timelineAt(left),
          });
          const moments: MomentUse[] = [];
          let cursor = start;
          for (const { beat, moment } of choices) {
            const left = Math.max(start, moment.start ?? 0), right = Math.min(end, moment.end ?? Infinity);
            if (held ? left > start || start >= (moment.end ?? Infinity) : left >= right) continue;
            // Keep gaps addressable for comments without assigning a neighboring action to them.
            if (left > cursor) moments.push(range(cursor, left));
            moments.push({
              ...range(left, right), beat, staged: origin?.kind === "staged" || moment.staged,
              ...evidenceFor(moment, left, held ? start + 1 / (s.fps || tl.fps) : right, offset, timelineAt),
            });
            cursor = Math.max(cursor, right);
          }
          if (moments.length && cursor < end) moments.push(range(cursor, end));
          items.push({
            sourceKey: part.src, rec: i.rec, version, track, title: s.name, src: origin?.parent ?? origin?.id ?? version,
            origin, staged: origin?.kind === "staged", ...(i.ramp?.length ? { ramp: true } : {}),
            ...range(start, end), ...(moments.length > 1 ? { moments } : moments[0]),
          });
        }
      }
      const opacity = (i as { opacity?: number }).opacity;
      if (!audio && !tl.sources[i.src]?.alpha && (i.zoom ?? 1) >= 1 && (opacity ?? 1) === 1 && !i.fade_in && !i.fade_out)
        above.push({ start: i.rec, end: i.rec + i.len });
    }
  }
  return items.sort((a, b) => a.at - b.at || a.track.localeCompare(b.track));
}
const matches = (a: Usage, b: Usage) =>
  (a.src === b.src && (!a.span || !b.span || Math.min(a.from + a.span, b.from + b.span) > Math.max(a.from, b.from))) ||
  (!!a.action && a.action.trim().toLowerCase() === b.action?.trim().toLowerCase());
export function reuseAgainst(current: Usage[], previous: Usage[][]) {
  const pictures = (s: Usage[]) => s.filter(x => x.track.startsWith("V"));
  const voice = (s: Usage[]) => s.filter(x => x.track === "A1");
  return {
    pictures: compareRanges(pictures(current), previous.flatMap(pictures)),
    voice: compareRanges(voice(current), previous.flatMap(voice)),
  };
}

export function compareUses(current: Usage[], previous: Usage[][]) {
  const pictures = (s: Usage[]) => s.filter((x) => x.track.startsWith("V"));
  const physical = pictures(current);
  const now = byMoment(physical);
  const repeats: { film: number; at: number; earlier: number; count: number; opening: boolean }[] = [];
  // Compare order, allowing a brief insert on either side. One distinctive callback alone is fine.
  for (const [film, list] of [now, ...previous.map(list => byMoment(pictures(list)))].entries()) {
    for (let i = 0; i < now.length; i++) {
      for (let j = 0; j < (film ? list.length : i); j++) {
        if (!matches(now[i]!, list[j]!)) continue;
        let a = i + 1,
          b = j + 1,
          count = 1;
        while (a < now.length && b < (film ? list.length : i)) {
          if (matches(now[a]!, list[b]!)) {
            count++;
            a++;
            b++;
            continue;
          }
          if (now[a]!.duration <= 2 && now[a + 1] && matches(now[a + 1]!, list[b]!)) {
            a++;
            continue;
          }
          if (list[b]!.duration <= 2 && list[b + 1] && matches(now[a]!, list[b + 1]!)) {
            b++;
            continue;
          }
          break;
        }
        if (count >= 2) {
          repeats.push({ film, at: now[i]!.at, earlier: list[j]!.at, count, opening: now[i]!.at < 3 && list[j]!.at < 3 });
          i = a - 1;
          break;
        }
      }
    }
  }
  return { history: previous.length ? "available" : "unverified", within: pictureUse(physical), repeats };
}
function projectedWords(d: DatabaseSync, tl: Timeline) {
  const a1Items = tl.tracks.A1?.items ?? [];
  return timelineWords(
    tl,
    Object.fromEntries([...new Set(a1Items.map((i) => i.src))].map((key) => [key, wordsOf(d, tl.sources[key]?.versionId || key) ?? []])),
  );
}

export function currentShots(d: DatabaseSync, tl: Timeline, edit: string, words = projectedWords(d, tl)) {
  const usage = shots(d, tl, edit);
  for (const u of usage) {
    if (!u.track.startsWith("V")) continue;
    for (const part of u.moments ?? [u]) {
      const spoken = words.filter(w => w.at < part.at + part.duration && w.end > part.at).map(w => w.w).join(" ");
      if (spoken) part.spoken = spoken;
    }
  }
  return usage;
}

function buildFilmReport(d: DatabaseSync, owner: string, workspace: string, edit: string, tl: Timeline, words: ReturnType<typeof projectedWords>, variant?: string) {
  const usage = currentShots(d, tl, edit, words);
  const filed = d
    .prepare(`SELECT s.edit, s.variant, COALESCE(v.asset_id,s.review) AS review, COALESCE(v.n,s.n) AS n, s.data FROM filed_shots s
      LEFT JOIN output_versions v ON v.id=s.version_id WHERE s.owner=? AND s.workspace=? AND (s.edit<>? OR s.variant<>?) ORDER BY review,n`)
    .all(owner, workspace, edit, variant ?? "")
    .map(x => ({ edit: String(x.edit), variant: String(x.variant), review: String(x.review), n: Number(x.n), usage: JSON.parse(String(x.data)).usage as Usage[] }));
  const history = filed.filter(x => x.edit !== edit);
  const siblings = variant ? filed.filter(x => x.edit === edit) : [];
  const reuse = {
    other_edits: reuseAgainst(usage, history.map(x => x.usage)),
    other_versions: reuseAgainst(usage, siblings.map(x => x.usage)),
    versions: siblings.map(({ variant, review, n }) => ({ variant, review, n })),
    scope: "Filed cuts in this workspace, by original id and time range. Voice covers A1. Stills and holds have no timed range.",
  };
  const captions = speechPhrases(words, words.at(-1)?.end ?? 0)
    .map((p) => ({ start: p.from, end: p.to, text: p.text.replace(/\p{P}/gu, "") }))
    .filter((x) => x.text.trim());
  const issues = d
    .prepare("SELECT beat, data FROM film_moments WHERE json_extract(data,'$.edit')=? AND json_extract(data,'$.decision') IN ('pending','missing')")
    .all(edit)
    .map((x) => ({ beat: x.beat, ...JSON.parse(String(x.data)) }));
  return {
    usage, reuse,
    fps: tl.fps,
    repeated_actions: recurringActions(usage, history),
    chapters: tl.markers.map((x) => ({ at: x.rec / tl.fps, title: x.name })),
    captions,
    issues,
    compared: history.map((x) => ({ review: x.review, n: x.n })),
    ...compareUses(
      usage,
      history.map(x => x.usage),
    ),
  };
}

export function filmReport(d: DatabaseSync, owner: string, workspace: string, edit: string, tl: Timeline, variant?: string) {
  return buildFilmReport(d, owner, workspace, edit, tl, projectedWords(d, tl), variant);
}
export function fileReport(
  d: DatabaseSync,
  owner: string,
  workspace: string,
  edit: string,
  variant: string,
  review: string,
  n: number,
  tl: Timeline,
  versionId: string,
) {
  const data = filmReport(d, owner, workspace, edit, tl, variant);
  d.prepare("INSERT INTO filed_shots VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(version_id) DO NOTHING")
    .run(owner, workspace, edit, variant, review, n, JSON.stringify(data), versionId);
  return data;
}

/** Formats seconds as SRT timestamp `HH:MM:SS,mmm`. */
export function formatSrtTimestamp(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const r = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(r).padStart(3, "0")}`;
}

export interface TimelineSrtCue {
  start: number;
  end: number;
  text: string;
  words: Array<{ w: string; at: number; end: number }>;
}

/**
 * Groups projected timeline words into readable subtitle cues with exact timeline timestamps
 * (zero retranscription, zero proportional drift).
 */
export function groupTimelineWords(
  words: ReadonlyArray<{ w: string; at: number; end: number }>,
  opts?: { maxChars?: number; maxDurationS?: number; pauseSplitS?: number },
): TimelineSrtCue[] {
  const maxChars = Math.max(16, Math.min(120, Math.floor(opts?.maxChars ?? 42)));
  const maxDurationS = Math.max(1, Math.min(12, opts?.maxDurationS ?? 4.0));
  const pauseSplitS = Math.max(0.2, Math.min(3, opts?.pauseSplitS ?? 0.6));
  const cues: TimelineSrtCue[] = [];
  let buf: Array<{ w: string; at: number; end: number }> = [];
  let textLen = 0;

  const flush = () => {
    if (!buf.length) return;
    const start = buf[0]!.at;
    const end = Math.max(start + 0.05, buf[buf.length - 1]!.end);
    const text = buf.map((x) => x.w.trim()).filter(Boolean).join(" ");
    if (text) cues.push({ start, end, text, words: [...buf] });
    buf = [];
    textLen = 0;
  };

  for (const raw of words) {
    const w = raw.w.trim();
    if (!w) continue;
    const prev = buf.at(-1);
    const gap = prev ? raw.at - prev.end : 0;
    const nextLen = buf.length ? textLen + 1 + w.length : w.length;
    const nextDur = buf.length ? raw.end - buf[0]!.at : raw.end - raw.at;
    if (buf.length && (gap >= pauseSplitS || nextLen > maxChars || nextDur > maxDurationS)) {
      flush();
    }
    buf.push({ w, at: raw.at, end: Math.max(raw.at + 0.02, raw.end) });
    textLen = buf.length === 1 ? w.length : textLen + 1 + w.length;
    if (/[.!?]["')\]]*$/.test(w) && textLen >= Math.floor(maxChars * 0.45)) {
      flush();
    }
  }
  flush();
  return cues;
}

/** Builds a standard `.srt` string directly from projected timeline words with exact timestamps. */
export function srtFromTimelineWords(
  words: ReadonlyArray<{ w: string; at: number; end: number }>,
  opts?: { maxChars?: number; maxDurationS?: number; pauseSplitS?: number },
): string {
  const cues = groupTimelineWords(words, opts);
  return cues
    .map((c, idx) => `${idx + 1}\n${formatSrtTimestamp(c.start)} --> ${formatSrtTimestamp(c.end)}\n${c.text}`)
    .join("\n\n") + (cues.length ? "\n" : "");
}

/** Formats timeline chapter markers as YouTube-ready `chapters.txt` (`0:00 Title` / `1:02:03 Title`). */
export function formatChaptersTxt(chapters: ReadonlyArray<{ at: number; title: string }>): string {
  const sorted = [...chapters]
    .filter((c) => Number.isFinite(c.at) && c.at >= 0 && c.title.trim())
    .sort((a, b) => a.at - b.at);
  if (!sorted.length) return "";
  const useHours = sorted.some((c) => c.at >= 3600);
  const fmt = (sec: number) => {
    const total = Math.max(0, Math.floor(sec));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (useHours || h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${m}:${String(s).padStart(2, "0")}`;
  };
  return `${sorted.map((c) => `${fmt(c.at)} ${c.title.trim().replace(/\s+/g, " ")}`).join("\n")}\n`;
}

function csvCell(val: unknown): string {
  const s = val === undefined || val === null ? "" : String(val);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Formats clip/source usage as an RFC-4180 `credits.csv` cue sheet. */
export function formatCreditsCsv(usage: readonly Usage[]): string {
  const header = "at_s,duration_s,track,title,source,origin_kind,origin_title,origin_url,origin_license,beat,staged";
  const rows = byMoment(usage).map((u) => {
    const orig = u.origin as (Origin & { title?: string; url?: string; license?: string }) | undefined;
    return [
      Math.round(u.at * 100) / 100,
      Math.round(u.duration * 100) / 100,
      u.track,
      u.title,
      u.src,
      orig?.kind ?? "",
      orig?.title ?? "",
      orig?.url ?? "",
      orig?.license ?? "",
      u.beat ?? "",
      u.staged ? "true" : "",
    ]
      .map(csvCell)
      .join(",");
  });
  return `${[header, ...rows].join("\n")}\n`;
}

/** Builds a complete delivery bundle (`srt`, `chaptersTxt`, `creditsCsv`, and structured `report`) from a timeline. */
export function deliveryBundle(d: DatabaseSync, owner: string, workspace: string, edit: string, tl: Timeline, variant?: string) {
  const words = projectedWords(d, tl);
  const report = buildFilmReport(d, owner, workspace, edit, tl, words, variant);
  const srt = srtFromTimelineWords(words);
  const chaptersTxt = formatChaptersTxt(report.chapters);
  const creditsCsv = formatCreditsCsv(report.usage);
  return {
    report,
    srt,
    chaptersTxt,
    creditsCsv,
    wordCount: words.length,
    chapterCount: report.chapters.length,
    creditCount: report.usage.reduce((count, u) => count + (u.moments?.length ?? 1), 0),
  };
}
