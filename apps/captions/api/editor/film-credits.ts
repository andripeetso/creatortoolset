import type { DatabaseSync } from "node:sqlite";
import { isStillSource, trackIdsOf, type Timeline } from "../../contracts/editor";
import type { Moment, Origin } from "../library/documentary";
import { wordsOf } from "../library/transcribe";
import { timelineWords, speechPhrases } from "./rhythm";
import { pictureUse } from "./picture-use";
import { sourceSpan } from "./plan";

export interface Usage {
  src: string;
  version: string;
  track: string;
  at: number;
  duration: number;
  from: number;
  span: number;
  title: string;
  origin?: Origin;
  action?: string;
  beat?: string;
  evidence?: string;
  callback?: string;
  staged?: boolean;
}
export function shots(d: DatabaseSync, tl: Timeline, edit: string) {
  const items: Usage[] = [];
  const read = d.prepare(`SELECT s.data,r.offset FROM source_ranges r JOIN documentary_sources s USING(library_id,origin) WHERE r.version=?`);
  const chosen = d.prepare(
    `SELECT beat,data FROM film_moments WHERE json_extract(data,'$.edit')=? AND json_extract(data,'$.version')=? AND json_extract(data,'$.decision')='selected'`,
  );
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
        const choices = chosen.all(edit, version).map((row) => ({ beat: String(row.beat), moment: JSON.parse(String(row.data)) as Moment }));
        for (const [a, b] of visible) {
          const span = (n: number) => (i.freeze || isStillSource(s) ? 0 : sourceSpan((n - i.rec) / tl.fps, i.speed, i.ramp));
          const start = part.in / (s.fps || tl.fps) + span(a);
          const choice = choices.find((x) => start >= (x.moment.start ?? 0) - 1 / tl.fps && start < (x.moment.end ?? Infinity));
          items.push({
            version,
            track,
            title: s.name,
            src: origin?.parent ?? origin?.id ?? version,
            at: a / tl.fps,
            duration: (b - a) / tl.fps,
            from: start + Number(source?.offset ?? 0),
            span: span(b) - span(a),
            origin,
            beat: choice?.beat,
            action: choice?.moment.action,
            evidence: choice?.moment.evidence,
            callback: choice?.moment.callback,
            staged: origin?.kind === "staged" || choice?.moment.staged,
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
export function compareUses(current: Usage[], previous: Usage[][]) {
  const pictures = (s: Usage[]) => s.filter((x) => x.track.startsWith("V"));
  const now = pictures(current);
  const repeats: { film: number; at: number; earlier: number; count: number; opening: boolean }[] = [];
  // Compare order, allowing a brief insert on either side. One distinctive callback alone is fine.
  for (const [film, list] of [now, ...previous.map(pictures)].entries()) {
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
  return { history: previous.length ? "available" : "unverified", within: pictureUse(now), repeats };
}
export function filmReport(d: DatabaseSync, owner: string, workspace: string, edit: string, tl: Timeline) {
  const usage = shots(d, tl, edit);
  const history = d
    .prepare("SELECT review,n,data FROM filed_shots WHERE owner=? AND workspace=? AND edit<>? ORDER BY review,n")
    .all(owner, workspace, edit);
  const words = timelineWords(
    tl,
    Object.fromEntries([...new Set(tl.tracks.A1.items.map((i) => i.src))].map((key) => [key, wordsOf(d, tl.sources[key]?.versionId || key) ?? []])),
  );
  const captions = speechPhrases(words, words.at(-1)?.end ?? 0)
    .map((p) => ({ start: p.from, end: p.to, text: p.text.replace(/\p{P}/gu, "") }))
    .filter((x) => x.text.trim());
  const issues = d
    .prepare("SELECT beat, data FROM film_moments WHERE json_extract(data,'$.edit')=? AND json_extract(data,'$.decision') IN ('pending','missing')")
    .all(edit)
    .map((x) => ({ beat: x.beat, ...JSON.parse(String(x.data)) }));
  return {
    usage,
    chapters: tl.markers.map((x) => ({ at: x.rec / tl.fps, title: x.name })),
    captions,
    issues,
    compared: history.map((x) => ({ review: x.review, n: x.n })),
    ...compareUses(
      usage,
      history.map((x) => JSON.parse(String(x.data)).usage),
    ),
  };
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
) {
  const data = filmReport(d, owner, workspace, edit, tl);
  d.prepare("INSERT OR IGNORE INTO filed_shots VALUES(?,?,?,?,?,?,?)").run(owner, workspace, edit, variant, review, n, JSON.stringify(data));
  return data;
}
