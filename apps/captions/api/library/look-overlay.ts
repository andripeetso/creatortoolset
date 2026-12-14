/**
 * Precision framing overlays for `media_look` and `editor_look`:
 * - `grid: true`: subtle normalized `0.0..1.0` coordinate grid + edge ruler labels (`0.1`..`0.9`).
 * - `crop_preview`: exact aspect/center/zoom crop box (`mode: "overlay"` dims outside and outlines the window;
 *   `mode: "crop"` returns the exact cropped frame pixels) plus normalized coordinates for `editor_patch`.
 */

export interface CropPreviewSpec {
  /** Target aspect ratio as `"9:16"`, `"1:1"`, `"4:5"`, `"16:9"`, or a positive decimal ratio (default `"9:16"`). */
  aspect?: string | number;
  /** Horizontal center in normalized image coordinates `0..1` (default `0.5`). */
  x?: number;
  /** Vertical center in normalized image coordinates `0..1` (default `0.5`). */
  y?: number;
  /** Zoom factor `>= 1` inside the target aspect window (default `1`). */
  zoom?: number;
  /** `"overlay"` (default) shows the full frame with dimmed exterior & crop box; `"crop"` outputs only the cropped pixels. */
  mode?: "overlay" | "crop";
}

export interface NormalizedCropBox {
  aspect: string;
  ratio: number;
  zoom: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  px: number;
  py: number;
  pw: number;
  ph: number;
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export function parseAspectRatio(raw?: string | number): { ratio: number; label: string } {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0.05 && raw < 20) {
    return { ratio: raw, label: String(Math.round(raw * 1000) / 1000) };
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    const colon = /^(\d+(?:\.\d+)?)\s*[:/xX]\s*(\d+(?:\.\d+)?)$/.exec(s);
    if (colon) {
      const a = Number(colon[1]);
      const b = Number(colon[2]);
      if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) {
        const ratio = a / b;
        if (ratio > 0.05 && ratio < 20) return { ratio, label: `${colon[1]}:${colon[2]}` };
      }
    }
    const num = Number(s);
    if (Number.isFinite(num) && num > 0.05 && num < 20) {
      return { ratio: num, label: String(Math.round(num * 1000) / 1000) };
    }
  }
  return { ratio: 9 / 16, label: "9:16" };
}

/** Computes the exact pixel and normalized crop rectangle for `spec` inside an `imgW × imgH` frame. */
export function computeCropBox(imgW: number, imgH: number, spec: CropPreviewSpec): NormalizedCropBox {
  const { ratio, label } = parseAspectRatio(spec.aspect);
  const zoom = typeof spec.zoom === "number" && Number.isFinite(spec.zoom) && spec.zoom >= 1 ? Math.min(10, spec.zoom) : 1;
  const wantX = typeof spec.x === "number" && Number.isFinite(spec.x) ? clamp01(spec.x) : 0.5;
  const wantY = typeof spec.y === "number" && Number.isFinite(spec.y) ? clamp01(spec.y) : 0.5;

  const imgRatio = imgW / Math.max(1, imgH);
  let baseW: number;
  let baseH: number;
  if (imgRatio >= ratio) {
    baseH = imgH;
    baseW = imgH * ratio;
  } else {
    baseW = imgW;
    baseH = imgW / ratio;
  }

  const pw = Math.max(2, Math.min(imgW, Math.round(baseW / zoom)));
  const ph = Math.max(2, Math.min(imgH, Math.round(baseH / zoom)));
  const px = Math.max(0, Math.min(imgW - pw, Math.round(wantX * imgW - pw / 2)));
  const py = Math.max(0, Math.min(imgH - ph, Math.round(wantY * imgH - ph / 2)));

  return {
    aspect: label,
    ratio: round4(ratio),
    zoom: round4(zoom),
    x0: round4(px / imgW),
    y0: round4(py / imgH),
    x1: round4((px + pw) / imgW),
    y1: round4((py + ph) / imgH),
    w: round4(pw / imgW),
    h: round4(ph / imgH),
    cx: round4((px + pw / 2) / imgW),
    cy: round4((py + ph / 2) / imgH),
    px,
    py,
    pw,
    ph,
  };
}

import type { SKRSContext2D } from "@napi-rs/canvas";

/** Draws a subtle normalized `0.0..1.0` coordinate grid and edge tick labels onto any 2D canvas context. */
export function drawNormalizedGrid(
  g: Pick<
    SKRSContext2D,
    | "save"
    | "restore"
    | "beginPath"
    | "moveTo"
    | "lineTo"
    | "stroke"
    | "fillRect"
    | "fillText"
    | "setLineDash"
    | "strokeStyle"
    | "fillStyle"
    | "lineWidth"
    | "font"
  >,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): void {
  if (bw < 32 || bh < 32) return;
  g.save();
  const compact = Math.min(bw, bh) < 320;
  const fontSize = compact ? 9 : 11;
  g.font = `bold ${fontSize}px sans-serif`;

  for (let i = 1; i <= 9; i++) {
    const frac = i / 10;
    const isCenter = i === 5;
    const gx = Math.round(bx + bw * frac) + 0.5;
    const gy = Math.round(by + bh * frac) + 0.5;

    g.setLineDash?.(isCenter ? [] : [4, 4]);
    g.lineWidth = isCenter ? 1.5 : 1;
    g.strokeStyle = isCenter ? "rgba(0, 229, 255, 0.72)" : "rgba(255, 255, 255, 0.36)";

    g.beginPath();
    g.moveTo(gx, by);
    g.lineTo(gx, by + bh);
    g.stroke();

    g.beginPath();
    g.moveTo(bx, gy);
    g.lineTo(bx + bw, gy);
    g.stroke();

    // Draw tick labels at every 0.2 on compact tiles, every 0.1 on larger frames
    if (!compact || i % 2 === 0 || isCenter) {
      const label = frac.toFixed(1);
      const pillW = compact ? 18 : 22;
      const pillH = fontSize + 4;
      g.fillStyle = "rgba(0, 0, 0, 0.62)";
      g.fillRect(Math.min(bx + bw - pillW, Math.max(bx, gx - pillW / 2)), by + 2, pillW, pillH);
      g.fillRect(bx + 2, Math.min(by + bh - pillH, Math.max(by, gy - pillH / 2)), pillW, pillH);
      g.fillStyle = isCenter ? "#7ef9ff" : "#ffffff";
      g.fillText(label, Math.min(bx + bw - pillW + 2, Math.max(bx + 2, gx - pillW / 2 + 2)), by + fontSize + 3);
      g.fillText(label, bx + 4, Math.min(by + bh - 3, Math.max(by + fontSize + 1, gy + fontSize / 2 - 1)));
    }
  }
  g.restore();
}

/**
 * Applies optional `grid` and/or `cropPreview` overlays onto an already-decoded JPEG buffer.
 * Returns the original buffer untouched when neither option is requested.
 */
export async function annotateLookJpeg(
  jpeg: Buffer,
  opts: { grid?: boolean; cropPreview?: CropPreviewSpec },
): Promise<{ jpeg: Buffer; cropBox?: NormalizedCropBox }> {
  if (!opts.grid && !opts.cropPreview) return { jpeg };
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(jpeg);
  const w = img.width;
  const h = img.height;
  if (!(w > 0 && h > 0)) return { jpeg };

  const cropBox = opts.cropPreview ? computeCropBox(w, h, opts.cropPreview) : undefined;
  const mode = opts.cropPreview?.mode === "crop" ? "crop" : "overlay";

  if (cropBox && mode === "crop") {
    const scale = Math.min(1, 768 / Math.max(cropBox.pw, cropBox.ph));
    const cw = Math.max(2, Math.round(cropBox.pw * scale));
    const ch = Math.max(2, Math.round(cropBox.ph * scale));
    const canvas = createCanvas(cw, ch);
    const g = canvas.getContext("2d");
    g.drawImage(img, cropBox.px, cropBox.py, cropBox.pw, cropBox.ph, 0, 0, cw, ch);
    if (opts.grid) drawNormalizedGrid(g, 0, 0, cw, ch);
    return { jpeg: await canvas.encode("jpeg", 86), cropBox };
  }

  const canvas = createCanvas(w, h);
  const g = canvas.getContext("2d");
  g.drawImage(img, 0, 0, w, h);

  if (cropBox) {
    // Dim outside the crop box using 4 rectangles so the interior pixels stay 100% unaltered.
    g.fillStyle = "rgba(0, 0, 0, 0.52)";
    if (cropBox.py > 0) g.fillRect(0, 0, w, cropBox.py);
    if (cropBox.py + cropBox.ph < h) g.fillRect(0, cropBox.py + cropBox.ph, w, h - (cropBox.py + cropBox.ph));
    if (cropBox.px > 0) g.fillRect(0, cropBox.py, cropBox.px, cropBox.ph);
    if (cropBox.px + cropBox.pw < w) g.fillRect(cropBox.px + cropBox.pw, cropBox.py, w - (cropBox.px + cropBox.pw), cropBox.ph);

    // Subtle rule-of-thirds inside the crop box
    g.save();
    g.strokeStyle = "rgba(0, 229, 255, 0.38)";
    g.lineWidth = 1;
    g.setLineDash([4, 4]);
    for (const f of [1 / 3, 2 / 3]) {
      const rx = cropBox.px + cropBox.pw * f;
      const ry = cropBox.py + cropBox.ph * f;
      g.beginPath();
      g.moveTo(rx, cropBox.py);
      g.lineTo(rx, cropBox.py + cropBox.ph);
      g.stroke();
      g.beginPath();
      g.moveTo(cropBox.px, ry);
      g.lineTo(cropBox.px + cropBox.pw, ry);
      g.stroke();
    }
    g.setLineDash([]);
    g.strokeStyle = "#00e5ff";
    g.lineWidth = 2;
    g.strokeRect(cropBox.px + 1, cropBox.py + 1, Math.max(1, cropBox.pw - 2), Math.max(1, cropBox.ph - 2));

    // Center crosshair
    const cx = cropBox.px + cropBox.pw / 2;
    const cy = cropBox.py + cropBox.ph / 2;
    g.beginPath();
    g.moveTo(cx - 8, cy);
    g.lineTo(cx + 8, cy);
    g.moveTo(cx, cy - 8);
    g.lineTo(cx, cy + 8);
    g.stroke();

    // Compact badge inside top-left of crop window
    const badge = `${cropBox.aspect} z=${cropBox.zoom} x=${cropBox.cx.toFixed(2)} y=${cropBox.cy.toFixed(2)}`;
    g.font = "bold 11px sans-serif";
    const bw = Math.min(cropBox.pw - 4, badge.length * 6.5 + 10);
    g.fillStyle = "rgba(0, 0, 0, 0.72)";
    g.fillRect(cropBox.px + 4, cropBox.py + 4, bw, 16);
    g.fillStyle = "#7ef9ff";
    g.fillText(badge, cropBox.px + 8, cropBox.py + 16);
    g.restore();
  }

  if (opts.grid) drawNormalizedGrid(g, 0, 0, w, h);

  return { jpeg: await canvas.encode("jpeg", 86), cropBox };
}
