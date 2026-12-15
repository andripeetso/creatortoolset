import type { Usage } from "./film-credits";

type CommentTime = { id: string; t?: number; tEnd?: number; resolved?: boolean };
const location = (u: Usage) => ({
  track: u.track, rec: u.rec, src: u.sourceKey, version: u.version, at: u.at, duration: u.duration,
  from: u.from, span: u.span, beat: u.beat, line: u.line, spoken: u.spoken, action: u.action, recipe: u.recipe,
});

// Match the original source instant even across trims, extracts and speed changes. Keep ambiguous
// matches visible. A replacement may preserve only the beat, and a speed ramp needs visual inspection.
export function revisionNotes(comments: CommentTime[], before: Usage[], after: Usage[]) {
  return comments.map(({ id, t, tEnd, resolved }) => {
    const layers = t === undefined ? [] : before
      .filter(u => u.at + u.duration > t && (tEnd !== undefined && tEnd > t ? u.at < tEnd : u.at <= t))
      .map(u => {
        const at = Math.max(t, u.at);
        const sourceTime = u.ramp ? undefined : u.from + (at - u.at) * u.span / u.duration;
        const sameKind = after.filter(v => v.track[0] === u.track[0]);
        const source = sameKind.filter(v => v.src === u.src && (sourceTime === undefined ||
          (v.span ? sourceTime >= v.from && sourceTime < v.from + v.span : sourceTime === v.from)));
        const candidates = source.length ? source : sameKind.filter(v => u.beat && v.beat === u.beat);
        return {
          before: location(u),
          match: source.length ? "source" : candidates.length ? "beat" : "unmatched",
          candidates: candidates.map(v => ({
            ...location(v),
            ...(source.length && sourceTime !== undefined && v.span && !v.ramp ?
              { check_at: v.at + (sourceTime - v.from) * v.duration / v.span } : {}),
          })),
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
  for (const u of current) {
    if (!u.action || !u.track.startsWith("V")) continue;
    const key = actionLabel(u.action);
    const group = groups.get(key) ?? [];
    group.push({ at: u.at, version: u.version, callback: u.callback });
    groups.set(key, group);
  }
  for (const film of history) {
    for (const u of film.usage) {
      if (u.action && u.track.startsWith("V")) groups.get(actionLabel(u.action))?.push({
        review: film.review, n: film.n, at: u.at, version: u.version, callback: u.callback,
      });
    }
  }
  return [...groups].filter(([, uses]) => uses.length > 1).map(([action, uses]) => ({ action, uses }));
}
