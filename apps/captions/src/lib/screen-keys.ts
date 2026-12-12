/** A single badge from the recording's local screen-keys.json. The original movie has no badges. */
export type KeyBadge = { t: number; label: string; typing: boolean };
export type KeyStyle = {
  keyboard?: "off" | "shortcuts" | "all";
  hiddenKeys?: number[];
  keySize?: number;
  keyDuration?: number;
  keyPosition?: "top" | "bottom";
};

type Edit = KeyStyle & { trim?: { start: number; end: number }; cuts?: { start: number; end: number }[] };

export function readKeyBadges(value: unknown): KeyBadge[] {
  if (!Array.isArray(value)) return [];
  return value.filter((key) => Number.isFinite(key?.t) && key.t >= 0 && typeof key.label === "string" && key.label && typeof key.typing === "boolean")
    .sort((a, b) => a.t - b.t);
}

/** Look back only through the current kept part. Keys just before a trim or inside a cut must never reappear. */
export function visibleKeys(keys: KeyBadge[], look: Edit, t: number) {
  if (!keys.length || look.keyboard === "off" || (look.trim && (t < look.trim.start || t >= look.trim.end))) return [];
  let start = Math.max(t - (look.keyDuration ?? 1.4), look.trim?.start ?? 0);
  for (const cut of look.cuts ?? []) {
    if (cut.start <= t && t < cut.end) return [];
    if (cut.end <= t) start = Math.max(start, cut.end);
  }
  let lo = 0, hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  const shown: KeyBadge[] = [];
  for (let i = lo - 1; i >= 0 && keys[i].t >= start; i--) {
    if (look.hiddenKeys?.includes(i)) continue;
    if (look.keyboard === "shortcuts" && keys[i].typing) continue;
    // A rapid sequence reads left to right. After a pause a new key starts its own group.
    if (shown.length && shown[0].t - keys[i].t > 0.6) break;
    shown.unshift(keys[i]);
  }
  return shown;
}

/** Keycaps stay at output size as the desktop zooms and pans. Show as much of a sequence as fits. */
export function drawKeys(ctx: CanvasRenderingContext2D, keys: KeyBadge[], look: Edit, t: number) {
  const shown = visibleKeys(keys, look, t);
  if (!shown.length) return;
  const { width, height } = ctx.canvas;
  const short = Math.min(width, height);
  const h = short * 0.065 * (look.keySize ?? 1);
  const gap = h * 0.12;
  const edge = short * 0.055;
  const y = look.keyPosition === "top" ? edge : height - edge - h;
  const duration = look.keyDuration ?? 1.4;
  ctx.save();
  ctx.font = `600 ${h * 0.54}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  const row: Array<{ badge: KeyBadge; w: number }> = [];
  let used = 0;
  for (let i = shown.length - 1; i >= 0; i--) {
    const w = Math.min(width - 2 * edge, Math.max(h, ctx.measureText(shown[i].label).width + h * 0.62));
    if (row.length && used + gap + w > width - 2 * edge) break;
    used += w + (row.length ? gap : 0);
    row.unshift({ badge: shown[i], w });
  }
  let x = (width - used) / 2;
  for (const { badge, w } of row) {
    const age = t - badge.t;
    const top = y + h * 0.12 * Math.max(0, 1 - age / 0.12) ** 2;
    ctx.globalAlpha = Math.min(1, Math.max(0, (duration - age) / 0.22));
    ctx.beginPath();
    ctx.roundRect(x, top, w, h, h * 0.22);
    ctx.fillStyle = "rgba(15, 17, 23, 0.9)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.42)";
    ctx.lineWidth = h * 0.022;
    ctx.stroke();
    ctx.fillStyle = "white";
    ctx.fillText(badge.label, x + w / 2, top + h * 0.52, w - h * 0.35);
    x += w + gap;
  }
  ctx.restore();
}
