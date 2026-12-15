import type { Usage } from "./film-credits";

type CommentTime = { id: string; t?: number; tEnd?: number; resolved?: boolean };
export function byMoment(usage: readonly Usage[]): Usage[] {
  return usage.flatMap(u => u.moments ? u.moments.map(m => ({ ...u, moments: undefined, ...m })) : u);
}
const location = (u: Usage) => ({
  track: u.track, rec: u.rec, src: u.sourceKey, version: u.version, at: u.at, duration: u.duration,
  from: u.from, span: u.span, beat: u.beat, line: u.line, spoken: u.spoken, action: u.action, recipe: u.recipe,
});

// Match the original source instant even across trims, extracts and speed changes. Keep ambiguous
// matches visible. A replacement may preserve only the beat, and a speed ramp needs visual inspection.
export function revisionNotes(comments: CommentTime[], before: Usage[], after: Usage[]) {
  const original = byMoment(before);
  const current = byMoment(after);
  return comments.map(({ id, t, tEnd, resolved }) => {
    const layers = t === undefined ? [] : original
      .filter(u => u.at + u.duration > t && (tEnd !== undefined && tEnd > t ? u.at < tEnd : u.at <= t))
      .map(u => {
        const at = Math.max(t, u.at);
        const sourceTime = u.ramp ? undefined : u.from + (at - u.at) * u.span / u.duration;
        const candidates = current.flatMap(v => {
          if (v.track[0] !== u.track[0]) return [];
          const beat = !!u.beat && v.beat === u.beat;
          const source = v.src === u.src && (sourceTime === undefined
            ? v.from < u.from + u.span && (v.span ? v.from + v.span > u.from : v.from >= u.from)
            : v.span ? sourceTime >= v.from && sourceTime < v.from + v.span : sourceTime === v.from);
          if (!source && !beat) return [];
          return [{
            ...location(v), reasons: [...(beat ? ["beat"] : []), ...(source ? ["source"] : [])],
            ...(source && sourceTime !== undefined && v.span && !v.ramp ?
              { check_at: v.at + (sourceTime - v.from) * v.duration / v.span } : {}),
          }];
        });
        const sources = candidates.filter(v => v.reasons.includes("source")).length;
        return {
          before: location(u),
          match: sources ? sources === candidates.length ? "source" : "mixed" : candidates.length ? "beat" : "unmatched",
          candidates,
        };
      });
    return { comment_id: id, at: t, end: tEnd, resolved: !!resolved, layers };
  });
}

export const actionLabel = (s: string) => s.toLowerCase().trim().replace(/\s+/gu, " ");

// One recurring action is useful feedback even if it isn't part of a repeated sequence.
export function recurringActions(current: Usage[], history: { review: string; n: number; usage: Usage[] }[]) {
  type Example = { at: number; version: string; callback?: string; review?: string; n?: number };
  const groups = new Map<string, Example[]>();
  for (const u of byMoment(current)) {
    if (!u.action || !u.track.startsWith("V")) continue;
    const key = actionLabel(u.action);
    const group = groups.get(key) ?? [];
    group.push({ at: u.at, version: u.version, callback: u.callback });
    groups.set(key, group);
  }
  for (const film of history) {
    for (const u of byMoment(film.usage)) {
      if (u.action && u.track.startsWith("V")) groups.get(actionLabel(u.action))?.push({
        review: film.review, n: film.n, at: u.at, version: u.version, callback: u.callback,
      });
    }
  }
  return [...groups].filter(([, uses]) => uses.length > 1).map(([action, uses]) => ({ action, uses }));
}
