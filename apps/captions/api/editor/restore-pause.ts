import { endOf, rateOf, toSaved, trim, withKeys, type NleTimeline } from "../../src/lib/nle/model";

/** Use the editor's linked ripple trim. Source coordinates survive restoring an earlier pause. */
export function restorePause(raw: NleTimeline, request: unknown, conflict?: (message: string) => void): NleTimeline | null {
  const { src, next_in, prev_out, rec } = (request ?? {}) as Record<string, unknown>;
  if (typeof src !== "string" || !Number.isSafeInteger(next_in) || (rec !== undefined && !Number.isSafeInteger(rec))) return null;
  const tl = withKeys(raw);
  const items = tl.tracks.V1?.items ?? [];
  const matches = items.filter(i => i.src === src && i.in === next_in && (rec === undefined || i.rec === rec));
  const next = matches[0];
  if (!next || matches.length !== 1) return null;
  const prev = items.find(i => i.src === src && endOf(i) === next.rec);
  if (!prev || prev.freeze || prev.ramp || (prev.speed ?? 1) !== 1) return null;
  const rate = rateOf(tl, prev);
  if (prev_out !== undefined && (typeof prev_out !== "number" || !Number.isFinite(prev_out) ||
      Math.abs(prev.in + prev.len * rate - prev_out) > 1e-6)) {
    conflict?.("The left edge of this V1 gap has changed. Check the current source frames.");
    return null;
  }
  const delta = Math.round((next.in - prev.in) / rate) - prev.len;
  if (delta < 1) return null;
  let out = trim(tl, prev._k!, "tail", delta, true);
  if (out.tracks.V1.items.find(i => i._k === next._k)?.rec !== next.rec + delta) return null;
  // A person can unlink the voice without changing either side of the cut. Fill the
  // space already opened by the ripple, preserving the person's link choices.
  for (const [id, track] of Object.entries(tl.tracks)) {
    if (!id.startsWith("A")) continue;
    const left = track.items.find(i => i.src === src && endOf(i) === next.rec);
    const right = track.items.find(i => i.src === src && i.rec === next.rec);
    if (!left && !right) continue;
    if (!track.locked && left && right && left.in === prev.in && left.rec === prev.rec && right.in === next.in &&
        !left.freeze && !left.ramp && rateOf(tl, left) === rate) {
      if (left.link === undefined) out = trim(out, left._k!, "tail", delta);
      if (out.tracks[id].items.find(i => i._k === left._k)?.len === left.len + delta) continue;
    }
    conflict?.(`Check ${id} at frame ${next.rec}. Its audio is locked or does not match the V1 gap.`);
    return null;
  }
  return toSaved(out);
}
