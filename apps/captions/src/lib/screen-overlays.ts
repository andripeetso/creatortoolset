import { sentences, type Cover, type Word } from "./screen-edit";
import type { Rect, ScreenEvents, ScreenLook } from "./screen-recording";

type Context = CanvasRenderingContext2D;
const phrases = new WeakMap<Word[], Word[]>();

export function drawWords(ctx: Context, words: Word[], look: ScreenLook, t: number) {
  let lines = phrases.get(words);
  if (!lines) {
    lines = sentences(words);
    phrases.set(words, lines);
  }
  const line = lines.find((l) => l.start <= t && t < l.end);
  if (!line) return;
  const { width: w, height: h } = ctx.canvas;
  const short = Math.min(w, h),
    size = short * 0.039 * (look.captionSize ?? 1);
  const bottom = look.keyboard !== "off" && look.keyPosition !== "top" ? short * (0.085 + 0.065 * (look.keySize ?? 1)) : short * 0.07;
  ctx.save();
  ctx.font = `650 ${size}px system-ui,sans-serif`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  const rows: string[] = [];
  for (const word of line.text.split(" ")) {
    const row = rows.at(-1);
    if (!row || ctx.measureText(row + " " + word).width > w * 0.82) rows.push(word);
    else rows[rows.length - 1] += " " + word;
  }
  rows.forEach((row, i) => {
    const y = h - bottom - size * (0.8 + 1.38 * (rows.length - 1 - i));
    const width = Math.min(w * 0.82, ctx.measureText(row).width) + size * 0.8;
    ctx.fillStyle = "rgba(12,14,22,0.88)";
    ctx.beginPath();
    ctx.roundRect((w - width) / 2, y - size * 0.68, width, size * 1.36, size * 0.23);
    ctx.fill();
    ctx.fillStyle = look.captionColour ?? "#ffffff";
    ctx.fillText(row, w / 2, y, w * 0.82);
  });
  ctx.restore();
}

const scratch = new WeakMap<HTMLCanvasElement, HTMLCanvasElement>();
/** All regions are stored in normalized screen coordinates, so they travel with a zoom, even in vertical exports. */
export function drawAreas(ctx: Context, look: ScreenLook, t: number, detected: Cover[] | undefined, frame: Rect) {
  const active = (p: Cover) => p.start <= t && p.end > t;
  const manual = look.areas?.filter(active) ?? [];
  const covers = look.coverSensitive && detected ? detected.filter(active) : [];
  if (!manual.length && !covers.length) return;
  const rect = (r: Rect) => ({ x: frame.x + r.x * frame.w, y: frame.y + r.y * frame.h, w: r.w * frame.w, h: r.h * frame.h });
  const canvas = ctx.canvas;
  ctx.save();
  for (const area of manual) {
    const { x, y, w, h } = rect(area);
    if (area.kind === "blur") {
      // Downsample first so this also works on canvases without filter support.
      let temp = scratch.get(canvas);
      if (!temp) {
        temp = document.createElement("canvas");
        scratch.set(canvas, temp);
      }
      const n = Math.max(1, Math.min(canvas.width, canvas.height) * 0.018);
      temp.width = Math.max(1, Math.round(w / n));
      temp.height = Math.max(1, Math.round(h / n));
      const c = temp.getContext("2d")!;
      c.drawImage(canvas, x, y, w, h, 0, 0, temp.width, temp.height);
      ctx.drawImage(temp, x, y, w, h);
    }
  }
  for (const region of [...manual.filter((a) => a.kind === "cover"), ...covers]) {
    const { x, y, w, h } = rect(region);
    ctx.fillStyle = "#1c1e28";
    ctx.fillRect(Math.floor(x), Math.floor(y), Math.ceil(w) + 1, Math.ceil(h) + 1);
  }
  for (const area of manual) {
    const { x, y, w, h } = rect(area);
    ctx.save();
    ctx.lineWidth = Math.max(2, Math.min(canvas.width, canvas.height) * 0.004);
    if (area.kind === "highlight") {
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.rect(frame.x, frame.y, frame.w, frame.h);
      ctx.fillStyle = "rgba(9,11,23,0.48)";
      ctx.fill("evenodd");
      ctx.strokeStyle = "#ffdf64";
      ctx.strokeRect(x, y, w, h);
    } else if (area.kind === "lens") {
      // Magnify the already masked image, never expose the original pixels under a cover.
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, 2 * Math.PI);
      ctx.clip();
      ctx.drawImage(canvas, x + w / 4, y + h / 4, w / 2, h / 2, x, y, w, h);
      ctx.strokeStyle = "white";
      ctx.stroke();
    }
    ctx.restore();
  }
  ctx.restore();
}

export function inputLabel(
  events: Pick<ScreenEvents, "rightClicks" | "scrolls">,
  clicks: ScreenEvents["clicks"],
  t: number,
  start: number,
) {
  const last = (path: number[][]) => {
    let a = 0,
      b = path.length;
    while (a < b) {
      const i = (a + b) >>> 1;
      if (path[i][0] <= t) a = i + 1;
      else b = i;
    }
    return a - 1;
  };
  const at = last(clicks);
  const click = clicks[at],
    prev = clicks[at - 1];
  if (click && click[0] >= start && t - click[0] < 0.56) {
    if (events.rightClicks?.some((p) => p[0] === click[0])) return "Right click";
    if (prev && prev[0] >= start && click[0] - prev[0] < 0.4 && Math.hypot(click[1] - prev[1], click[2] - prev[2]) < 0.012)
      return "Double click";
  }
  const s = events.scrolls?.[last(events.scrolls)];
  if (!s || s[0] < start || t - s[0] > 0.36) return "";
  return "Scroll " + (Math.abs(s[3]) > Math.abs(s[4]) ? (s[3] > 0 ? "←" : "→") : s[4] > 0 ? "↑" : "↓");
}

export function drawInputLabel(ctx: Context, label: string, x: number, y: number) {
  const { width, height } = ctx.canvas,
    size = Math.min(width, height) * 0.026;
  ctx.save();
  ctx.font = `600 ${size}px system-ui, sans-serif`;
  const w = ctx.measureText(label).width + size;
  const left = Math.max(0, Math.min(width - w, x + size)),
    top = Math.max(0, Math.min(height - size * 1.6, y - size * 1.9));
  ctx.fillStyle = "rgba(15,17,23,.88)";
  ctx.beginPath();
  ctx.roundRect(left, top, w, size * 1.6, size * 0.45);
  ctx.fill();
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillStyle = "white";
  ctx.fillText(label, left + w / 2, top + size * 0.82);
  ctx.restore();
}
