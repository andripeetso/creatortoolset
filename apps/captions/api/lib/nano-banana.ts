import { NB3_ASPECT_RATIOS, type Nb3AspectRatio, type Nb3GenSize, type Nb3Size, type Nb3UpscaleSize, type SplitBox, type SplitLayout, type SplitLine } from "../../contracts/design";
import { creditBack, creditOut } from "../credits";
import { keyFor, type Actor } from "../my-keys";
import { safeSvg } from "./design-check";
import { recordService } from "./service-usage";

/**
 * Gemini Nano Banana 3 (`gemini-nano-banana-3`) client for Designer:
 * - Text/reference-to-image generation (opaque or native RGBA transparent PNGs, up to 14 reference images, brand HEX)
 * - Layered SVG generation (`task: "svg_layering"`) parsed into editable Designer text, raster pieces, and vector shapes
 * - Iterative prompt editing and pixel-locked hard-mask inpainting (`base_image` + binary `mask` PNG)
 * - Background removal & specific object segmentation (`background: "transparent"`)
 * - Direct upsampling (`task: "upscale"` to 2K, 4K, or 8K)
 * - Multi-layer scene decomposition (inpainted background + full-canvas registered RGBA foregrounds cropped at alpha >= 16)
 *
 * Uses the user's own `GEMINI_API_KEY` via `keyFor` (never `process.env`) and records spend in `service-usage.ts`.
 */

export const NANO_BANANA_MODEL = "gemini-nano-banana-3";
const PLANNER_MODEL = "gemini-3.8-flash";
const BASE = "https://generativelanguage.googleapis.com";
const API_REVISION = "2026-05-20";

/** Standard paid-tier token pricing on `gemini-nano-banana-3` (USD per 1M tokens). */
const NB3_PRICE = { in: 1.5, textOut: 7.5, imageOut: 30 } as const;
const TIER_IMAGE_TOKENS: Record<Nb3Size, number> = { "1K": 1120, "2K": 1680, "4K": 3780, "8K": 11340 };
const PLANNER_PRICE = { in: 0.75, out: 3.75 } as const;

const MAX_REFERENCES = 14;
const ALPHA_THRESHOLD = 16;
const MIN_PIECE_SHARE = 0.002;
const HEX_RE = /^#[0-9a-f]{6}$/i;

/** Test seam for HTTP transport and timeout. */
export const nb3Timing = { fetch: (...a: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...a), timeoutMs: 300_000 };

/** Raised when the actor has no Gemini API key configured. */
export class GeminiKeyError extends Error {
  readonly code = "needs_key" as const;
  constructor(message: string) {
    super(message);
  }
}

/** Raised when Gemini refuses or fails a Nano Banana 3 request. */
export class NanoBananaError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface RawImage {
  bytes: Buffer;
  mime: "image/png" | "image/jpeg" | "image/webp";
}

export interface GeneratedImage {
  png: Buffer;
  width?: number;
  height?: number;
  interactionId?: string;
}

export interface GeneratedLayeredSvg {
  previewPng: Buffer;
  width?: number;
  height?: number;
  interactionId?: string;
  rawSvg: string;
  drawing?: string;
  background?: Buffer;
  pieces: { box: SplitBox; png: Buffer; name?: string }[];
  lines: SplitLine[];
}

export interface GeminiSplit {
  layout: SplitLayout;
  background: Buffer;
  pieces: Buffer[];
  names: string[];
}

/** Whether `actor` has a Gemini API key available via `keyFor`. */
export const hasGeminiKey = (actor: Actor): boolean => !!keyFor(actor, "GEMINI_API_KEY").key;

function requireGeminiKey(actor: Actor): string {
  const route = keyFor(actor, "GEMINI_API_KEY");
  if (!route.key) throw new GeminiKeyError(route.missing ?? "Add your Gemini key in Settings → API keys");
  return route.key;
}

/** Sniff PNG / JPEG / WebP MIME type from magic bytes. */
export function imageMime(b: Buffer): "image/png" | "image/jpeg" | "image/webp" {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return "image/jpeg";
}

/** Fast header-only dimensions for PNG or JPEG; falls back to `@napi-rs/canvas` for WebP/unusual encodings. */
export async function imageDimensions(b: Buffer): Promise<{ w: number; h: number } | null> {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b.toString("latin1", 12, 16) === "IHDR") {
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
      }
      if (len < 2) break;
      i += 2 + len;
    }
  }
  try {
    const { loadImage } = await import("@napi-rs/canvas");
    const img = await loadImage(b);
    return img.width > 0 && img.height > 0 ? { w: img.width, h: img.height } : null;
  } catch {
    return null;
  }
}

/** Nearest supported Nano Banana 3 aspect ratio for `w × h`. */
export function nearestAspectRatio(w: number, h: number): Nb3AspectRatio {
  if (!(w > 0 && h > 0)) return "1:1";
  const target = Math.log(w / h);
  let best: Nb3AspectRatio = "1:1";
  let bestDist = Infinity;
  for (const ar of NB3_ASPECT_RATIOS) {
    const [rw, rh] = ar.split(":").map(Number);
    const d = Math.abs(Math.log(rw! / rh!) - target);
    if (d < bestDist) {
      bestDist = d;
      best = ar;
    }
  }
  return best;
}

const cleanHexList = (hexes?: readonly string[]): string[] =>
  (hexes ?? [])
    .map((h) => h.trim().toLowerCase())
    .filter((h) => HEX_RE.test(h))
    .slice(0, 8);

const withHexPrompt = (prompt: string, hexes?: readonly string[]): string => {
  const clean = cleanHexList(hexes);
  return clean.length ? `${prompt.trim()}\nUse these exact HEX colours where appropriate: ${clean.join(", ")}.` : prompt.trim();
};

/* ---- Interactions API transport ---- */

interface InteractionBlock {
  type?: string;
  data?: string;
  mime_type?: string;
  text?: string;
}

interface InteractionResponse {
  id?: string;
  steps?: { type?: string; content?: InteractionBlock[] }[];
  outputs?: InteractionBlock[];
  output_image?: { data?: string; mime_type?: string };
  usage?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    output_image_tokens?: number;
    output_text_tokens?: number;
  };
  error?: { message?: string; status?: string };
}

interface ExtractedBlock {
  bytes: Buffer;
  mime: string;
}

function extractImages(res: InteractionResponse): ExtractedBlock[] {
  const out: ExtractedBlock[] = [];
  const push = (b: InteractionBlock | undefined) => {
    if (!b || !b.data) return;
    if (b.type === "image" || (b.mime_type && b.mime_type.startsWith("image/"))) {
      out.push({ bytes: Buffer.from(b.data, "base64"), mime: b.mime_type || "image/png" });
    }
  };
  for (const step of res.steps ?? []) {
    if (step.type && step.type !== "model_output") continue;
    for (const block of step.content ?? []) push(block);
  }
  if (!out.length) {
    for (const block of res.outputs ?? []) push(block);
  }
  if (!out.length && res.output_image?.data) {
    out.push({ bytes: Buffer.from(res.output_image.data, "base64"), mime: res.output_image.mime_type || "image/png" });
  }
  return out;
}

function formatGeminiError(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } };
    if (parsed.error?.message) return parsed.error.message.slice(0, 300);
  } catch {
    /* raw text */
  }
  if (status === 401 || status === 403) return "Gemini rejected the API key: check Settings → API keys";
  if (status === 429) return "Gemini rate limit reached: wait a moment and retry";
  return `Gemini returned ${status}`;
}

async function callInteraction(
  actor: Actor,
  body: Record<string, unknown>,
  label: string,
  tier: Nb3Size,
  signal?: AbortSignal,
): Promise<{ id?: string; images: ExtractedBlock[]; text: string }> {
  const key = requireGeminiKey(actor);
  const timeout = AbortSignal.timeout(nb3Timing.timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const r = await nb3Timing.fetch(`${BASE}/v1beta/interactions`, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "Content-Type": "application/json",
      "Api-Revision": API_REVISION,
    },
    signal: combined,
    body: JSON.stringify({ model: NANO_BANANA_MODEL, ...body }),
  });
  const raw = await r.text();
  if (!r.ok) {
    if (r.status === 402 || /billing|quota|credit|paid/i.test(raw)) {
      if (/billing|credit|paid tier/i.test(raw)) creditOut("GEMINI_API_KEY", key, "Designer pictures");
    }
    throw new NanoBananaError(formatGeminiError(r.status, raw), r.status >= 500 ? 502 : 400);
  }
  creditBack("GEMINI_API_KEY", key);
  let json: InteractionResponse;
  try {
    json = JSON.parse(raw) as InteractionResponse;
  } catch {
    throw new NanoBananaError("Gemini returned an unreadable response", 502);
  }
  const images = extractImages(json);
  const texts: string[] = [];
  for (const step of json.steps ?? []) {
    if (step.type === "model_output") {
      for (const b of step.content ?? []) if (b.type === "text" && b.text) texts.push(b.text);
    }
  }
  const u = json.usage ?? {};
  const inTok = u.total_input_tokens ?? u.input_tokens ?? 0;
  const imgTok = u.output_image_tokens ?? images.length * TIER_IMAGE_TOKENS[tier];
  const txtTok = u.output_text_tokens ?? Math.max(0, (u.total_output_tokens ?? u.output_tokens ?? 0) - imgTok);
  const costUsd = (inTok * NB3_PRICE.in + txtTok * NB3_PRICE.textOut + imgTok * NB3_PRICE.imageOut) / 1e6;
  const actorName = typeof actor === "string" ? actor : actor?.username ?? null;
  void recordService({
    service: "GEMINI_API_KEY",
    key,
    actor: actorName,
    label: `Designer: ${label}`,
    units: inTok + txtTok + imgTok,
    unit: "tokens",
    costUsd,
  });
  return { id: json.id, images, text: texts.join("\n").trim() };
}

/* ---- Canvas helpers for PNG alpha trimming & binary mask normalization ---- */

/** Crop a full-canvas transparent RGBA PNG to its tight non-empty alpha bounding box (`alpha >= threshold`). */
export async function trimAlphaPng(png: Buffer, threshold = ALPHA_THRESHOLD): Promise<{ box: SplitBox; png: Buffer } | null> {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(png);
  const w = img.width;
  const h = img.height;
  if (!(w > 0 && h > 0)) return null;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const { data } = ctx.getImageData(0, 0, w, h);
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  let nonEmpty = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = data[(y * w + x) * 4 + 3]!;
      if (a >= threshold) {
        nonEmpty++;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0 || y1 < y0 || nonEmpty / (w * h) < MIN_PIECE_SHARE) return null;
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const crop = createCanvas(cw, ch);
  const cctx = crop.getContext("2d");
  cctx.drawImage(canvas, x0, y0, cw, ch, 0, 0, cw, ch);
  return {
    box: { x: x0 / w, y: y0 / h, w: cw / w, h: ch / h },
    png: crop.toBuffer("image/png"),
  };
}

/**
 * Normalize a user-painted mask into a strict binary white-on-black PNG matching exact `targetW × targetH` dimensions,
 * as required by Nano Banana 3 hard-mask editing (`> 127` white = editable, `<= 127` black = preserved).
 */
export async function normalizeMaskPng(mask: Buffer, targetW: number, targetH: number): Promise<Buffer> {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(mask);
  const canvas = createCanvas(targetW, targetH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, 0, 0, targetW, targetH);
  const id = ctx.getImageData(0, 0, targetW, targetH);
  let whites = 0;
  for (let i = 0; i < id.data.length; i += 4) {
    // Support either opaque white-on-black masks OR alpha-painted strokes over transparent canvas
    const lum = Math.max(id.data[i]!, id.data[i + 1]!, id.data[i + 2]!);
    const alpha = id.data[i + 3]!;
    const on = lum > 127 && alpha > 127;
    const v = on ? 255 : 0;
    if (on) whites++;
    id.data[i] = v;
    id.data[i + 1] = v;
    id.data[i + 2] = v;
    id.data[i + 3] = 255;
  }
  if (!whites) throw new NanoBananaError("Paint over the area you want to edit first");
  ctx.putImageData(id, 0, 0);
  return canvas.toBuffer("image/png");
}

/** Ensure an image buffer is PNG (converts WebP if needed) so Nano Banana 3 accepts it cleanly. */
async function ensureSupportedImage(img: RawImage): Promise<{ data: string; mime: "image/png" | "image/jpeg" }> {
  if (img.mime === "image/png" || img.mime === "image/jpeg") {
    return { data: img.bytes.toString("base64"), mime: img.mime };
  }
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const loaded = await loadImage(img.bytes);
  const canvas = createCanvas(loaded.width, loaded.height);
  canvas.getContext("2d").drawImage(loaded, 0, 0);
  return { data: canvas.toBuffer("image/png").toString("base64"), mime: "image/png" };
}

/* ---- 1. Generate picture (opaque or transparent, references, HEX, multi-turn) ---- */

export async function generatePicture(
  actor: Actor,
  opts: {
    prompt: string;
    transparent?: boolean;
    aspectRatio?: Nb3AspectRatio;
    size?: Nb3GenSize;
    references?: RawImage[];
    hexColors?: string[];
    previousInteractionId?: string;
    signal?: AbortSignal;
  },
): Promise<GeneratedImage> {
  const prompt = opts.prompt.trim();
  if (!prompt) throw new NanoBananaError("Describe the picture to generate");
  const size: Nb3GenSize = opts.size ?? "2K";
  const text = withHexPrompt(
    opts.transparent
      ? `${prompt}\nRender on a clean transparent background with crisp silhouette edges and no unwanted background rectangle.`
      : prompt,
    opts.hexColors,
  );
  const refs = (opts.references ?? []).slice(0, MAX_REFERENCES);
  const input: Record<string, unknown>[] = [{ type: "text", text }];
  for (const ref of refs) {
    const enc = await ensureSupportedImage(ref);
    input.push({ type: "image", mime_type: enc.mime, data: enc.data });
  }
  const body: Record<string, unknown> = {
    input,
    generation_config: { thinking_level: "medium" },
    response_format: {
      type: "image",
      mime_type: "image/png",
      image_size: size,
      ...(opts.aspectRatio ? { aspect_ratio: opts.aspectRatio } : {}),
      ...(opts.transparent ? { background: "transparent" } : {}),
    },
    ...(opts.previousInteractionId ? { previous_interaction_id: opts.previousInteractionId } : {}),
  };
  const res = await callInteraction(actor, body, opts.transparent ? "transparent cutout" : "generate picture", size, opts.signal);
  const first = res.images.find((i) => !i.mime.includes("svg")) ?? res.images[0];
  if (!first) throw new NanoBananaError(res.text || "Gemini returned no picture", 502);
  const dim = await imageDimensions(first.bytes);
  return { png: first.bytes, width: dim?.w, height: dim?.h, interactionId: res.id };
}

/* ---- 2. Layered SVG generation (`task: "svg_layering"`) ---- */

const SVG_NUM = (s: string | undefined, fallback = 0): number => {
  const n = Number.parseFloat(s ?? "");
  return Number.isFinite(n) ? n : fallback;
};

const SVG_HEX = (raw: string | undefined): string => {
  if (!raw) return "#111111";
  const t = raw.trim();
  if (/^#[0-9a-f]{6}$/i.test(t)) return t.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(t)) return `#${t[1]}${t[1]}${t[2]}${t[2]}${t[3]}${t[3]}`.toLowerCase();
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(t);
  if (rgb) {
    const hex = (n: string) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, "0");
    return `#${hex(rgb[1]!)}${hex(rgb[2]!)}${hex(rgb[3]!)}`;
  }
  if (/^white$/i.test(t)) return "#ffffff";
  if (/^black$/i.test(t)) return "#000000";
  return "#111111";
};

function attrOf(tag: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = re.exec(tag);
  if (m) return m[1] ?? m[2];
  const style = /(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  if (style) {
    const decl = (style[1] ?? style[2] ?? "").split(";").find((d) => d.split(":")[0]?.trim().toLowerCase() === name.toLowerCase());
    if (decl) return decl.slice(decl.indexOf(":") + 1).trim();
  }
  return undefined;
}

const decodeXmlEntities = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");

/**
 * Parse a `svg_layering` SVG into editable Designer `SplitLine`s, embedded PNG `<image>` pieces,
 * and a sanitized vector-only `DrawingLayer` SVG (checked via `safeSvg`).
 */
export async function parseLayeredSvg(rawSvg: string): Promise<{
  lines: SplitLine[];
  pieces: { box: SplitBox; png: Buffer; name?: string }[];
  background?: Buffer;
  drawing?: string;
}> {
  const rootMatch = /<svg\b([^>]*)>/i.exec(rawSvg);
  const vb = attrOf(rootMatch?.[1] ?? "", "viewBox");
  const vbParts = vb ? vb.trim().split(/[\s,]+/).map(Number) : [];
  const vbX = vbParts.length === 4 && Number.isFinite(vbParts[0]) ? vbParts[0]! : 0;
  const vbY = vbParts.length === 4 && Number.isFinite(vbParts[1]) ? vbParts[1]! : 0;
  const vbW = vbParts.length === 4 && vbParts[2]! > 0 ? vbParts[2]! : SVG_NUM(attrOf(rootMatch?.[1] ?? "", "width"), 1000);
  const vbH = vbParts.length === 4 && vbParts[3]! > 0 ? vbParts[3]! : SVG_NUM(attrOf(rootMatch?.[1] ?? "", "height"), 1000);

  const lines: SplitLine[] = [];
  const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = textRe.exec(rawSvg)) !== null && lines.length < 60) {
    const attrs = tm[1] ?? "";
    const inner = tm[2] ?? "";
    const fontSize = Math.max(8, SVG_NUM(attrOf(attrs, "font-size"), vbH * 0.05));
    const fill = SVG_HEX(attrOf(attrs, "fill"));
    const weight = attrOf(attrs, "font-weight") ?? "";
    const bold = /^(bold|[6-9]00)$/i.test(weight);
    const anchor = (attrOf(attrs, "text-anchor") ?? "start").toLowerCase();
    const baseX = SVG_NUM(attrOf(attrs, "x"), vbX);
    const baseY = SVG_NUM(attrOf(attrs, "y"), vbY + fontSize);
    const tspans = [...inner.matchAll(/<tspan\b([^>]*)>([\s\S]*?)<\/tspan>/gi)];
    const chunks = tspans.length
      ? tspans.map((sp, idx) => ({
          attrs: sp[1] ?? "",
          text: decodeXmlEntities((sp[2] ?? "").replace(/<[^>]+>/g, "")).trim(),
          idx,
        }))
      : [{ attrs: "", text: decodeXmlEntities(inner.replace(/<[^>]+>/g, "")).trim(), idx: 0 }];
    let curY = baseY;
    for (const chunk of chunks) {
      if (!chunk.text) continue;
      const sx = attrOf(chunk.attrs, "x") !== undefined ? SVG_NUM(attrOf(chunk.attrs, "x"), baseX) : baseX;
      const syAttr = attrOf(chunk.attrs, "y");
      const dyAttr = attrOf(chunk.attrs, "dy");
      if (syAttr !== undefined) curY = SVG_NUM(syAttr, curY);
      else if (dyAttr !== undefined) {
        const dy = dyAttr.endsWith("em") ? SVG_NUM(dyAttr) * fontSize : SVG_NUM(dyAttr);
        curY += dy;
      } else if (chunk.idx > 0) {
        curY += fontSize * 1.15;
      }
      const cSize = Math.max(8, SVG_NUM(attrOf(chunk.attrs, "font-size"), fontSize));
      const cFill = attrOf(chunk.attrs, "fill") ? SVG_HEX(attrOf(chunk.attrs, "fill")) : fill;
      const estW = Math.min(vbW * 0.96, Math.max(cSize, chunk.text.length * cSize * 0.58));
      const left = anchor === "middle" ? sx - estW / 2 : anchor === "end" ? sx - estW : sx;
      const top = curY - cSize * 0.82;
      const x = Math.max(0, Math.min(0.99, (left - vbX) / vbW));
      const y = Math.max(0, Math.min(0.99, (top - vbY) / vbH));
      const w = Math.max(0.01, Math.min(1 - x, estW / vbW));
      const h = Math.max(0.01, Math.min(1 - y, cSize / vbH));
      lines.push({ text: chunk.text.slice(0, 500), x, y, w, h, color: cFill, ink: bold ? 0.3 : 0.2 });
    }
  }

  let background: Buffer | undefined;
  const pieces: { box: SplitBox; png: Buffer; name?: string }[] = [];
  const imgRe = /<image\b([^>]*?)\/?>/gi;
  let im: RegExpExecArray | null;
  let imgIdx = 0;
  while ((im = imgRe.exec(rawSvg)) !== null && pieces.length < 12) {
    const attrs = im[1] ?? "";
    const href = attrOf(attrs, "href") ?? attrOf(attrs, "xlink:href") ?? "";
    const dataMatch = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(href.trim());
    if (!dataMatch) continue;
    const rawBytes = Buffer.from(dataMatch[2]!.replace(/\s+/g, ""), "base64");
    const ix = SVG_NUM(attrOf(attrs, "x"), vbX);
    const iy = SVG_NUM(attrOf(attrs, "y"), vbY);
    const iw = SVG_NUM(attrOf(attrs, "width"), vbW);
    const ih = SVG_NUM(attrOf(attrs, "height"), vbH);
    const label = attrOf(attrs, "id") ?? attrOf(attrs, "aria-label");
    const box: SplitBox = {
      x: Math.max(0, Math.min(0.99, (ix - vbX) / vbW)),
      y: Math.max(0, Math.min(0.99, (iy - vbY) / vbH)),
      w: Math.max(0.01, Math.min(1, iw / vbW)),
      h: Math.max(0.01, Math.min(1, ih / vbH)),
    };
    const isFullBg = imgIdx === 0 && !background && box.w > 0.92 && box.h > 0.92 && dataMatch[1]!.toLowerCase() !== "png";
    if (isFullBg) {
      background = rawBytes;
    } else if (dataMatch[1]!.toLowerCase() === "png") {
      const trimmed = await trimAlphaPng(rawBytes).catch(() => null);
      if (trimmed) {
        pieces.push({
          box: {
            x: box.x + trimmed.box.x * box.w,
            y: box.y + trimmed.box.y * box.h,
            w: trimmed.box.w * box.w,
            h: trimmed.box.h * box.h,
          },
          png: trimmed.png,
          name: label || undefined,
        });
      } else {
        pieces.push({ box, png: rawBytes, name: label || undefined });
      }
    } else {
      pieces.push({ box, png: rawBytes, name: label || undefined });
    }
    imgIdx++;
  }

  // Strip <text>, <image>, <style>, <filter> to see if remaining pure shapes pass safeSvg
  const vectorOnly = rawSvg
    .replace(/<text\b[\s\S]*?<\/text>/gi, "")
    .replace(/<image\b[^>]*?(?:\/>|>[\s\S]*?<\/image>)/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<filter\b[\s\S]*?<\/filter>/gi, "");
  const hasShapes = /<(path|rect|circle|ellipse|polygon|polyline|line)\b/i.test(vectorOnly);
  const drawing = hasShapes ? safeSvg(vectorOnly) ?? undefined : undefined;
  return { lines, pieces, background, drawing };
}

export async function generateLayeredSvgPicture(
  actor: Actor,
  opts: {
    prompt: string;
    aspectRatio?: Nb3AspectRatio;
    size?: Nb3GenSize;
    hexColors?: string[];
    signal?: AbortSignal;
  },
): Promise<GeneratedLayeredSvg> {
  const prompt = opts.prompt.trim();
  if (!prompt) throw new NanoBananaError("Describe the graphic to generate");
  const size: Nb3GenSize = opts.size ?? "2K";
  const body: Record<string, unknown> = {
    input: withHexPrompt(prompt, opts.hexColors),
    response_modalities: ["text", "image"],
    generation_config: {
      image_config: { task: "svg_layering" },
      thinking_level: "medium",
    },
    response_format: {
      type: "image",
      image_size: size,
      ...(opts.aspectRatio ? { aspect_ratio: opts.aspectRatio } : {}),
    },
  };
  const res = await callInteraction(actor, body, "layered SVG", size, opts.signal);
  const svgBlock = res.images.find((i) => i.mime.includes("svg"));
  const pngBlock = res.images.find((i) => !i.mime.includes("svg"));
  if (!svgBlock && !pngBlock) throw new NanoBananaError(res.text || "Gemini returned no layered graphic", 502);
  const inlineSvg = /<svg[\s\S]*?<\/svg>/i.exec(res.text)?.[0] ?? "";
  const rawSvg = svgBlock ? svgBlock.bytes.toString("utf8") : inlineSvg;
  const parsed = rawSvg ? await parseLayeredSvg(rawSvg) : { lines: [], pieces: [] };
  const previewPng = pngBlock?.bytes ?? parsed.background ?? parsed.pieces[0]?.png;
  if (!previewPng) throw new NanoBananaError("Gemini returned an SVG without a preview image", 502);
  const dim = await imageDimensions(previewPng);
  return {
    previewPng,
    width: dim?.w,
    height: dim?.h,
    interactionId: res.id,
    rawSvg,
    drawing: parsed.drawing,
    background: parsed.background,
    pieces: parsed.pieces,
    lines: parsed.lines,
  };
}

/* ---- 3. Edit picture (prompt, HEX recolour, references, multi-turn, hard-mask inpainting) ---- */

export async function editPicture(
  actor: Actor,
  base: RawImage,
  opts: {
    prompt: string;
    maskPng?: Buffer;
    transparent?: boolean;
    size?: Nb3GenSize;
    references?: RawImage[];
    hexColors?: string[];
    previousInteractionId?: string;
    signal?: AbortSignal;
  },
): Promise<GeneratedImage> {
  const prompt = opts.prompt.trim();
  if (!prompt) throw new NanoBananaError("Describe the edit to make");
  const size: Nb3GenSize = opts.size ?? "2K";
  const text = withHexPrompt(prompt, opts.hexColors);
  const encBase = await ensureSupportedImage(base);
  const input: Record<string, unknown>[] = [];

  if (opts.maskPng) {
    const dim = await imageDimensions(base.bytes);
    if (!dim) throw new NanoBananaError("Could not read the picture's size for masked editing");
    const normMask = await normalizeMaskPng(opts.maskPng, dim.w, dim.h);
    input.push({
      type: "image",
      mime_type: encBase.mime,
      data: encBase.data,
      annotations: [{ type: "image_metadata", reference_type: "base_image" }],
    });
    input.push({
      type: "image",
      mime_type: "image/png",
      data: normMask.toString("base64"),
      annotations: [{ type: "image_metadata", reference_type: "mask" }],
    });
  } else {
    input.push({ type: "image", mime_type: encBase.mime, data: encBase.data });
  }

  const maxExtra = Math.max(0, MAX_REFERENCES - input.length);
  for (const ref of (opts.references ?? []).slice(0, maxExtra)) {
    const enc = await ensureSupportedImage(ref);
    input.push({ type: "image", mime_type: enc.mime, data: enc.data });
  }
  input.push({ type: "text", text });

  const body: Record<string, unknown> = {
    input,
    response_modalities: ["text", "image"],
    generation_config: { thinking_level: "medium" },
    response_format: {
      type: "image",
      mime_type: "image/png",
      image_size: size,
      ...(opts.transparent ? { background: "transparent" } : {}),
    },
    ...(opts.previousInteractionId && !opts.maskPng ? { previous_interaction_id: opts.previousInteractionId } : {}),
  };
  const res = await callInteraction(actor, body, opts.maskPng ? "masked edit" : "edit picture", size, opts.signal);
  const first = res.images.find((i) => !i.mime.includes("svg")) ?? res.images[0];
  if (!first) throw new NanoBananaError(res.text || "Gemini returned no edited picture", 502);
  const dim = await imageDimensions(first.bytes);
  return { png: first.bytes, width: dim?.w, height: dim?.h, interactionId: res.id };
}

/* ---- 4. Background removal & object extraction ---- */

export async function cutOutWithGemini(
  actor: Actor,
  image: RawImage,
  opts: { subject?: string; keepPosition?: boolean; size?: Nb3GenSize; signal?: AbortSignal } = {},
): Promise<GeneratedImage> {
  const enc = await ensureSupportedImage(image);
  const subject = opts.subject?.trim();
  const keepPos = opts.keepPosition !== false;
  const prompt = subject
    ? `Segment and extract only ${subject} onto a transparent background. ${
        keepPos
          ? "Keep the object at its exact original canvas position, scale, lighting, and edge detail."
          : "Center the isolated object on the canvas with even transparent margins and preserve all fine details."
      } Remove all other objects, shadows on surfaces, and background.`
    : "Segment and extract the main foreground subject onto a clean transparent background. Keep the subject at its exact original canvas position, scale, lighting, and fine edge details (including hair, fur, or glass). Remove the entire background cleanly with zero white halo.";
  const size: Nb3GenSize = opts.size ?? "2K";
  const body: Record<string, unknown> = {
    input: [
      { type: "image", mime_type: enc.mime, data: enc.data },
      { type: "text", text: prompt },
    ],
    generation_config: { thinking_level: "medium" },
    response_format: {
      type: "image",
      background: "transparent",
      mime_type: "image/png",
      image_size: size,
    },
  };
  const res = await callInteraction(actor, body, subject ? "extract object" : "remove background", size, opts.signal);
  const first = res.images[0];
  if (!first) throw new NanoBananaError(res.text || "Gemini returned no cutout", 502);
  const dim = await imageDimensions(first.bytes);
  return { png: first.bytes, width: dim?.w, height: dim?.h, interactionId: res.id };
}

/* ---- 5. Direct upsampling (`task: "upscale"`) ---- */

async function runUpscaleStep(actor: Actor, image: RawImage, size: Nb3UpscaleSize, signal?: AbortSignal): Promise<GeneratedImage> {
  const enc = await ensureSupportedImage(image);
  // Direct upsampling rules: image-only input (NO text prompt) and NO aspect_ratio
  const body: Record<string, unknown> = {
    input: [{ type: "image", mime_type: enc.mime, data: enc.data }],
    generation_config: { image_config: { task: "upscale" } },
    response_format: {
      type: "image",
      image_size: size,
      mime_type: "image/png",
    },
  };
  const res = await callInteraction(actor, body, `upscale ${size}`, size, signal);
  const first = res.images[0];
  if (!first) throw new NanoBananaError(res.text || "Gemini returned no upscaled picture", 502);
  const dim = await imageDimensions(first.bytes);
  return { png: first.bytes, width: dim?.w, height: dim?.h, interactionId: res.id };
}

export async function upscaleWithGemini(
  actor: Actor,
  image: RawImage,
  size: Nb3UpscaleSize = "4K",
  signal?: AbortSignal,
): Promise<GeneratedImage> {
  if (size === "8K") {
    const dim = await imageDimensions(image.bytes);
    const patches = dim ? Math.ceil(dim.w / 32) * Math.ceil(dim.h / 32) : 0;
    const longSide = dim ? Math.max(dim.w, dim.h) : 0;
    // 8K direct upsampling requires at least a 2K-tier input (>2048 patches or long side >= 4096)
    if (dim && patches <= 2048 && longSide < 4096) {
      const mid = await runUpscaleStep(actor, image, "2K", signal);
      return runUpscaleStep(actor, { bytes: mid.png, mime: "image/png" }, "8K", signal);
    }
  }
  return runUpscaleStep(actor, image, size, signal);
}

/* ---- 6. Layer decomposition (2-step planner + Nano Banana 3 registered PNG layers) ---- */

interface SplitPlan {
  objects: string[];
  lines: SplitLine[];
}

async function planSplit(actor: Actor, enc: { data: string; mime: string }, extractText: boolean, signal?: AbortSignal): Promise<SplitPlan> {
  const key = requireGeminiKey(actor);
  const timeout = AbortSignal.timeout(45_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const r = await nb3Timing.fetch(`${BASE}/v1beta/models/${PLANNER_MODEL}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    signal: combined,
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: enc.mime, data: enc.data } },
            {
              text:
                "Inspect this image for layer decomposition. " +
                "1) List 1 to 4 distinct foreground visual objects/subjects/graphics (excluding plain text if extractText is true) to isolate onto separate transparent layers, in back-to-front order. Use short clear names (e.g. 'vermilion torii gate', 'calico cat', 'coffee cup'). " +
                (extractText
                  ? "2) List every readable line of text overlaid on the image with its tight bounding box as fractions of image width/height (x, y, w, h in 0..1 from top-left), its primary hex colour (#rrggbb), and ink weight (0.30 for bold/heavy, 0.20 for regular)."
                  : "2) Return an empty lines array."),
            },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        responseJsonSchema: {
          type: "object",
          properties: {
            objects: { type: "array", items: { type: "string" } },
            lines: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  text: { type: "string" },
                  x: { type: "number" },
                  y: { type: "number" },
                  w: { type: "number" },
                  h: { type: "number" },
                  color: { type: "string" },
                  ink: { type: "number" },
                },
                required: ["text", "x", "y", "w", "h", "color", "ink"],
              },
            },
          },
          required: ["objects", "lines"],
        },
      },
    }),
  });
  if (!r.ok) return { objects: [], lines: [] };
  const body = (await r.json()) as {
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  };
  const u = body.usageMetadata ?? {};
  const outTok = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
  const actorName = typeof actor === "string" ? actor : actor?.username ?? null;
  void recordService({
    service: "GEMINI_API_KEY",
    key,
    actor: actorName,
    label: "Designer: split planner",
    units: (u.promptTokenCount ?? 0) + outTok,
    unit: "tokens",
    costUsd: ((u.promptTokenCount ?? 0) * PLANNER_PRICE.in + outTok * PLANNER_PRICE.out) / 1e6,
  });
  const text = (body.candidates?.[0]?.content?.parts ?? [])
    .filter((p) => !p.thought && p.text)
    .map((p) => p.text)
    .join("");
  try {
    const parsed = JSON.parse(text || "{}") as { objects?: unknown[]; lines?: Record<string, unknown>[] };
    const objects = (Array.isArray(parsed.objects) ? parsed.objects : [])
      .filter((o): o is string => typeof o === "string" && !!o.trim())
      .map((o) => o.trim().slice(0, 60))
      .slice(0, 4);
    const frac = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
    const lines: SplitLine[] = [];
    if (extractText && Array.isArray(parsed.lines)) {
      for (const l of parsed.lines.slice(0, 60)) {
        if (!l || typeof l.text !== "string" || !l.text.trim()) continue;
        if (!frac(l.x) || !frac(l.y) || !frac(l.w) || !frac(l.h) || l.w <= 0 || l.h <= 0) continue;
        const color = typeof l.color === "string" && HEX_RE.test(l.color.trim()) ? l.color.trim().toLowerCase() : "#111111";
        const ink = frac(l.ink) ? l.ink : 0.22;
        lines.push({
          text: l.text.trim().slice(0, 500),
          x: l.x,
          y: l.y,
          w: Math.min(1 - l.x, l.w),
          h: Math.min(1 - l.y, l.h),
          color,
          ink,
        });
      }
    }
    return { objects, lines };
  } catch {
    return { objects: [], lines: [] };
  }
}

export async function decomposeWithGemini(
  actor: Actor,
  image: RawImage,
  opts: { layers?: string[]; extractText?: boolean; size?: Nb3GenSize; signal?: AbortSignal } = {},
): Promise<GeminiSplit> {
  const enc = await ensureSupportedImage(image);
  const dim = await imageDimensions(image.bytes);
  const aspectRatio = dim ? nearestAspectRatio(dim.w, dim.h) : "1:1";
  const extractText = opts.extractText !== false;
  const userLayers = (opts.layers ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 5);

  const plan = userLayers.length
    ? { objects: userLayers, lines: extractText ? (await planSplit(actor, enc, true, opts.signal).catch(() => ({ objects: [], lines: [] }))).lines : [] }
    : await planSplit(actor, enc, extractText, opts.signal).catch(() => ({ objects: [], lines: [] }));

  const targets = plan.objects.length ? plan.objects : ["the main foreground subject", "any secondary foreground props or graphics"];
  const totalLayers = Math.min(6, Math.max(3, 1 + targets.length));
  const usedTargets = targets.slice(0, totalLayers - 1);
  const numbered = [
    `(1) the clean, fully inpainted background with all foreground subjects${plan.lines.length ? " and all text" : ""} removed`,
    ...usedTargets.map(
      (name, i) => `(${i + 2}) ${name} isolated at its exact original position and size on a transparent background${plan.lines.length ? " with no overlaid text" : ""}`,
    ),
  ];

  const prompt =
    `Decompose this image into ${numbered.length} separate full-canvas registered layers, ` +
    "keeping every element at its EXACT original pixel coordinates and scale (do not re-center, enlarge, or crop any layer): " +
    `${numbered.join(", ")}.`;

  const size: Nb3GenSize = opts.size ?? "2K";
  // Caution from Gemini docs: omit `background` (or set "auto") so Layer 0 stays opaque while Layers 1..N are transparent RGBA PNGs
  const body: Record<string, unknown> = {
    input: [
      { type: "image", mime_type: enc.mime, data: enc.data },
      { type: "text", text: prompt },
    ],
    generation_config: { thinking_level: "high" },
    response_format: {
      type: "image",
      aspect_ratio: aspectRatio,
      mime_type: "image/png",
      image_size: size,
    },
  };
  const res = await callInteraction(actor, body, "split into layers", size, opts.signal);
  const raster = res.images.filter((i) => !i.mime.includes("svg"));
  if (!raster.length) throw new NanoBananaError(res.text || "Gemini returned no layers", 502);

  const background = raster[0]!.bytes;
  const pieces: Buffer[] = [];
  const boxes: SplitBox[] = [];
  const names: string[] = [];

  for (let i = 1; i < raster.length; i++) {
    const trimmed = await trimAlphaPng(raster[i]!.bytes).catch(() => null);
    if (!trimmed) continue;
    pieces.push(trimmed.png);
    boxes.push(trimmed.box);
    const rawName = usedTargets[i - 1];
    names.push(rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1).slice(0, 50) : `Layer ${i}`);
  }

  return {
    layout: { lines: plan.lines, pieces: boxes },
    background,
    pieces,
    names,
  };
}
