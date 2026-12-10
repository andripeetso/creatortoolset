import { createCanvas, loadImage } from "@napi-rs/canvas";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { Design, PictureEditAnswer, PictureGenerateAnswer, PictureUpscaleAnswer, SplitAnswer } from "../../contracts/design";

const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "nb3-test-"));
process.env.DATA_DIR = dataDir;
process.env.APP_SECRET = "nb3-test-secret";

const { Hono } = await import("hono");
const { createUser } = await import("../users");
const { saveMyKey } = await import("../my-keys");
const { designsApp } = await import("../designs");
const {
  GeminiKeyError,
  NANO_BANANA_MODEL,
  cutOutWithGemini,
  decomposeWithGemini,
  editPicture,
  generateLayeredSvgPicture,
  generatePicture,
  hasGeminiKey,
  imageDimensions,
  imageMime,
  nb3Timing,
  nearestAspectRatio,
  normalizeMaskPng,
  parseLayeredSvg,
  trimAlphaPng,
  upscaleWithGemini,
} = await import("./nano-banana");

createUser("alex", "password1", { role: "user" });
createUser("nokey", "password1", { role: "user" });
saveMyKey("alex", "GEMINI_API_KEY", "test-gemini-key");

const realFetch = nb3Timing.fetch;
afterEach(() => {
  nb3Timing.fetch = realFetch;
});
afterAll(() => {
  nb3Timing.fetch = realFetch;
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** Helper to make a real solid or patterned PNG buffer of exact dimensions. */
function makePng(w: number, h: number, draw?: (ctx: ReturnType<ReturnType<typeof createCanvas>["getContext"]>) => void): Buffer {
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  if (draw) {
    draw(ctx);
  } else {
    ctx.fillStyle = "#224488";
    ctx.fillRect(0, 0, w, h);
  }
  return c.toBuffer("image/png");
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("nano-banana utilities", () => {
  it("picks the nearest supported Nano Banana 3 aspect ratio", () => {
    expect(nearestAspectRatio(1080, 1080)).toBe("1:1");
    expect(nearestAspectRatio(1080, 1350)).toBe("4:5");
    expect(nearestAspectRatio(1920, 1080)).toBe("16:9");
    expect(nearestAspectRatio(1080, 1920)).toBe("9:16");
    expect(nearestAspectRatio(2560, 1080)).toBe("21:9");
  });

  it("detects image MIME types and pixel dimensions", async () => {
    const png = makePng(64, 48);
    expect(imageMime(png)).toBe("image/png");
    expect(await imageDimensions(png)).toEqual({ w: 64, h: 48 });
  });

  it("trims RGBA layers at alpha >= 16 and ignores faint alpha noise", async () => {
    const png = makePng(100, 100, (ctx) => {
      // Faint noise below threshold (alpha ~ 8) in top-left corner should be ignored
      ctx.fillStyle = "rgba(255, 0, 0, 0.03)";
      ctx.fillRect(0, 0, 10, 10);
      // Real opaque subject in [20..70, 30..80]
      ctx.fillStyle = "rgba(30, 140, 220, 1)";
      ctx.fillRect(20, 30, 50, 50);
    });
    const trimmed = await trimAlphaPng(png);
    expect(trimmed).not.toBeNull();
    expect(trimmed!.box.x).toBeCloseTo(0.2, 2);
    expect(trimmed!.box.y).toBeCloseTo(0.3, 2);
    expect(trimmed!.box.w).toBeCloseTo(0.5, 2);
    expect(trimmed!.box.h).toBeCloseTo(0.5, 2);
    expect(await imageDimensions(trimmed!.png)).toEqual({ w: 50, h: 50 });

    // Fully transparent (or below threshold) image returns null
    const blank = makePng(100, 100, (ctx) => {
      ctx.fillStyle = "rgba(255, 255, 255, 0.02)";
      ctx.fillRect(0, 0, 100, 100);
    });
    expect(await trimAlphaPng(blank)).toBeNull();
  });

  it("normalizes a mask PNG to exact base dimensions and pure black/white pixels", async () => {
    const softMask = makePng(20, 20, (ctx) => {
      ctx.fillStyle = "#202020";
      ctx.fillRect(0, 0, 20, 20);
      ctx.fillStyle = "#e0e0e0";
      ctx.fillRect(10, 0, 10, 20);
    });
    const normalized = await normalizeMaskPng(softMask, 40, 20);
    expect(await imageDimensions(normalized)).toEqual({ w: 40, h: 20 });
    const img = await loadImage(normalized);
    const c = createCanvas(40, 20);
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, 40, 20).data;
    // Left pixel is black (0, 0, 0, 255), right pixel is white (255, 255, 255, 255)
    expect([data[0], data[1], data[2], data[3]]).toEqual([0, 0, 0, 255]);
    const rightIdx = (10 * 40 + 35) * 4;
    expect([data[rightIdx], data[rightIdx + 1], data[rightIdx + 2], data[rightIdx + 3]]).toEqual([255, 255, 255, 255]);
  });

  it("parses layered SVG into editable text lines, embedded raster pieces, and safe vector drawing", async () => {
    const piecePng = makePng(40, 40, (ctx) => {
      ctx.fillStyle = "#ff4422";
      ctx.fillRect(0, 0, 40, 40);
    });
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">
      <rect x="0" y="0" width="1000" height="1000" fill="#101820" />
      <circle cx="500" cy="500" r="240" fill="#7c3aed" />
      <image id="badge" x="100" y="100" width="200" height="200" href="data:image/png;base64,${piecePng.toString("base64")}" />
      <text x="500" y="220" font-size="72" font-weight="700" text-anchor="middle" fill="#ffffff">SUMMER LAUNCH</text>
    </svg>`;
    const parsed = await parseLayeredSvg(rawSvg);
    expect(parsed.drawing).toBeDefined();
    expect(parsed.drawing).not.toContain("<text");
    expect(parsed.drawing).not.toContain("<image");
    expect(parsed.drawing).toContain("<circle");
    expect(parsed.pieces).toHaveLength(1);
    expect(parsed.pieces[0]!.name).toBe("badge");
    expect(parsed.pieces[0]!.box).toEqual({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 });
    expect(parsed.lines).toHaveLength(1);
    expect(parsed.lines[0]!.text).toBe("SUMMER LAUNCH");
    expect(parsed.lines[0]!.color).toBe("#ffffff");
    expect(parsed.lines[0]!.ink).toBeGreaterThan(0.24);
  });
});

describe("nano-banana API client", () => {
  it("throws GeminiKeyError when the user has no GEMINI_API_KEY configured", async () => {
    expect(hasGeminiKey("alex")).toBe(true);
    expect(hasGeminiKey("nokey")).toBe(false);
    await expect(generatePicture("nokey", { prompt: "A studio desk" })).rejects.toThrow(GeminiKeyError);
  });

  it("sends proper Interactions API headers, config, references, HEX colours, and previousInteractionId", async () => {
    const outPng = makePng(1024, 1280);
    const refPng = makePng(64, 64);
    const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    nb3Timing.fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return jsonResponse({
        id: "int_gen_1",
        outputs: [{ type: "image", mime_type: "image/png", data: outPng.toString("base64") }],
        usage: { total_input_tokens: 400, total_output_tokens: 1680 },
      });
    };

    const res = await generatePicture("alex", {
      prompt: "Minimal studio product hero",
      transparent: true,
      aspectRatio: "4:5",
      size: "2K",
      references: [{ bytes: refPng, mime: "image/png" }],
      hexColors: ["#7C3AED", "#111827"],
      previousInteractionId: "int_prev_0",
    });

    expect(res.interactionId).toBe("int_gen_1");
    expect(res.width).toBe(1024);
    expect(res.height).toBe(1280);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/v1beta/interactions");
    expect(calls[0]!.headers.get("api-revision")).toBe("2026-05-20");
    expect(calls[0]!.headers.get("x-goog-api-key")).toBe("test-gemini-key");
    expect(calls[0]!.body).toMatchObject({
      model: NANO_BANANA_MODEL,
      previous_interaction_id: "int_prev_0",
      generation_config: { thinking_level: "medium" },
      response_format: {
        type: "image",
        mime_type: "image/png",
        aspect_ratio: "4:5",
        image_size: "2K",
        background: "transparent",
      },
    });
    const inputBlocks = calls[0]!.body.input as Array<Record<string, unknown>>;
    expect(inputBlocks).toHaveLength(2);
    expect(inputBlocks[0]!.type).toBe("text");
    expect(String(inputBlocks[0]!.text)).toContain("#7c3aed, #111827");
    expect(inputBlocks[1]!.type).toBe("image");
  });

  it("sends hard-mask image_metadata annotations on editPicture", async () => {
    const basePng = makePng(120, 80);
    const rawMask = makePng(60, 40, (ctx) => {
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, 60, 40);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(20, 10, 20, 20);
    });
    const editedPng = makePng(120, 80);
    let sentBody: Record<string, unknown> = {};
    nb3Timing.fetch = async (_input, init) => {
      sentBody = JSON.parse(String(init?.body ?? "{}"));
      return jsonResponse({
        id: "int_edit_1",
        outputs: [{ type: "image", mime_type: "image/png", data: editedPng.toString("base64") }],
      });
    };

    const res = await editPicture(
      "alex",
      { bytes: basePng, mime: "image/png" },
      {
        maskPng: rawMask,
        prompt: "Replace with a brass lamp",
        size: "2K",
      },
    );

    expect(res.interactionId).toBe("int_edit_1");
    const blocks = sentBody.input as Array<Record<string, unknown>>;
    expect(blocks[0]).toMatchObject({
      type: "image",
      annotations: [{ type: "image_metadata", reference_type: "base_image" }],
    });
    expect(blocks[1]).toMatchObject({
      type: "image",
      mime_type: "image/png",
      annotations: [{ type: "image_metadata", reference_type: "mask" }],
    });
    // Mask should have been resized to match base 120x80
    const sentMaskBuf = Buffer.from(String(blocks[1]!.data), "base64");
    expect(await imageDimensions(sentMaskBuf)).toEqual({ w: 120, h: 80 });
  });

  it("upscales small inputs to 8K in two steps (2K then 8K) with image-only input and no aspect_ratio", async () => {
    const small = makePng(512, 512);
    const mid2k = makePng(2048, 2048);
    const out8k = makePng(4096, 4096);
    const bodies: Record<string, unknown>[] = [];
    nb3Timing.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      bodies.push(body);
      const img = bodies.length === 1 ? mid2k : out8k;
      return jsonResponse({
        id: `int_up_${bodies.length}`,
        outputs: [{ type: "image", mime_type: "image/png", data: img.toString("base64") }],
      });
    };

    const res = await upscaleWithGemini("alex", { bytes: small, mime: "image/png" }, "8K");
    expect(res.width).toBe(4096);
    expect(bodies).toHaveLength(2);
    for (const [i, tier] of (["2K", "8K"] as const).entries()) {
      const body = bodies[i]!;
      expect(body.input).toHaveLength(1);
      expect((body.input as Array<{ type: string }>)[0]!.type).toBe("image");
      expect(body.generation_config).toEqual({ image_config: { task: "upscale" } });
      expect(body.response_format).toMatchObject({ type: "image", image_size: tier });
      expect((body.response_format as Record<string, unknown>).aspect_ratio).toBeUndefined();
    }
  });

  it("generates layered SVG via task: svg_layering and decomposes pictures into named layers", async () => {
    const previewPng = makePng(400, 400);
    const bgPng = makePng(200, 200);
    const fgPng = makePng(200, 200, (ctx) => {
      ctx.fillStyle = "#ffaa00";
      ctx.fillRect(50, 50, 80, 80);
    });
    const svgText = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><rect x="10" y="10" width="380" height="380" fill="#222"/><text x="200" y="120" font-size="40" fill="#fff">HELLO</text></svg>`;
    nb3Timing.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (String(input).includes("generateContent")) {
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      objects: ["Golden cube"],
                      lines: [{ text: "TITLE", x: 0.1, y: 0.1, w: 0.4, h: 0.1, color: "#ffffff", ink: 0.3 }],
                    }),
                  },
                ],
              },
            },
          ],
        });
      }
      if ((body.generation_config as { image_config?: { task?: string } } | undefined)?.image_config?.task === "svg_layering") {
        return jsonResponse({
          id: "int_svg_1",
          outputs: [
            { type: "image", mime_type: "image/png", data: previewPng.toString("base64") },
            { type: "image", mime_type: "image/svg+xml", data: Buffer.from(svgText, "utf8").toString("base64") },
          ],
        });
      }
      return jsonResponse({
        id: "int_split_1",
        outputs: [
          { type: "image", mime_type: "image/png", data: bgPng.toString("base64") },
          { type: "image", mime_type: "image/png", data: fgPng.toString("base64") },
        ],
      });
    };

    const svgRes = await generateLayeredSvgPicture("alex", { prompt: "Simple badge", aspectRatio: "1:1" });
    expect(svgRes.rawSvg).toContain("<svg");
    expect(svgRes.lines[0]?.text).toBe("HELLO");
    expect(svgRes.drawing).toContain("<rect");

    const splitRes = await decomposeWithGemini("alex", { bytes: bgPng, mime: "image/png" }, { extractText: true, size: "2K" });
    expect(splitRes.pieces).toHaveLength(1);
    expect(splitRes.names).toEqual(["Golden cube"]);
    expect(splitRes.layout.lines).toHaveLength(1);
    expect(splitRes.layout.lines[0]!.text).toBe("TITLE");
    expect(splitRes.layout.pieces[0]!.x).toBeCloseTo(0.25, 2);

    const cut = await cutOutWithGemini("alex", { bytes: bgPng, mime: "image/png" }, { subject: "the lamp", keepPosition: true });
    expect(cut.png.length).toBeGreaterThan(0);
  });
});

describe("Designer Nano Banana 3 HTTP routes", () => {
  let actor = "alex";
  const app = new Hono<{ Variables: { user: unknown } }>();
  app.use("*", async (c, next) => {
    c.set("user", { username: actor, role: "user", cloud: true, off: [] });
    await next();
  });
  app.route("/api/designs", designsApp as never);

  const req = async <T = Record<string, unknown>>(method: string, url: string, body?: unknown, who = "alex") => {
    actor = who;
    const r = await app.request(url, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, body: (await r.json()) as T };
  };

  it("supports generate, edit, upscale, Gemini cutout fallback, and Gemini split end-to-end", async () => {
    const created = await req<Design>("POST", "/api/designs", { name: "NB3 studio", format: "square", blank: true });
    expect(created.status).toBe(200);
    const id = created.body.id;

    const genPng = makePng(128, 128, (ctx) => {
      ctx.fillStyle = "#112233";
      ctx.fillRect(0, 0, 128, 128);
    });
    const fgPng = makePng(128, 128, (ctx) => {
      ctx.fillStyle = "#ee4466";
      ctx.fillRect(32, 32, 64, 64);
    });
    const upPng = makePng(256, 256);

    nb3Timing.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (String(input).includes("generateContent")) {
        return jsonResponse({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ objects: ["Red box"], lines: [] }) }] } }],
        });
      }
      const cfg = (body.generation_config as { image_config?: { task?: string } } | undefined)?.image_config;
      if (cfg?.task === "upscale") {
        return jsonResponse({ id: "up", outputs: [{ type: "image", mime_type: "image/png", data: upPng.toString("base64") }] });
      }
      if (Array.isArray(body.input) && String((body.input as Array<{ text?: string }>).find((b) => b.text)?.text ?? "").includes("Decompose this image")) {
        return jsonResponse({
          id: "split",
          outputs: [
            { type: "image", mime_type: "image/png", data: genPng.toString("base64") },
            { type: "image", mime_type: "image/png", data: fgPng.toString("base64") },
          ],
        });
      }
      return jsonResponse({ id: "gen", outputs: [{ type: "image", mime_type: "image/png", data: genPng.toString("base64") }] });
    };

    // 1. Missing key returns 400 with code: "needs_key"
    const noKeyDesign = await req<Design>("POST", "/api/designs", { name: "No key", format: "square", blank: true }, "nokey");
    const noKeyGen = await req<{ code?: string }>("POST", `/api/designs/${noKeyDesign.body.id}/pictures/generate`, { prompt: "A cat" }, "nokey");
    expect(noKeyGen.status).toBe(400);
    expect(noKeyGen.body.code).toBe("needs_key");

    // 2. Generate picture
    const gen = await req<PictureGenerateAnswer>("POST", `/api/designs/${id}/pictures/generate`, {
      prompt: "Minimal poster background",
      aspectRatio: "1:1",
      size: "2K",
    });
    expect(gen.status).toBe(200);
    expect(gen.body.id).toMatch(/\.png$/);
    expect(gen.body.interactionId).toBe("gen");

    // 3. Edit picture
    const ed = await req<PictureEditAnswer>("POST", `/api/designs/${id}/pictures/${gen.body.id}/edit`, {
      prompt: "Warm golden hour lighting",
      hexColors: ["#f59e0b"],
    });
    expect(ed.status).toBe(200);
    expect(ed.body.id).toMatch(/\.png$/);

    // 4. Upscale picture
    const up = await req<PictureUpscaleAnswer>("POST", `/api/designs/${id}/pictures/${ed.body.id}/upscale`, { size: "4K" });
    expect(up.status).toBe(200);
    expect(up.body.width).toBe(256);

    // 5. Cutout with no Mac paired automatically falls back to Nano Banana 3
    const cut = await req<{ id: string }>("POST", `/api/designs/${id}/pictures/${gen.body.id}/cutout`, { subject: "center object" });
    expect(cut.status).toBe(200);
    expect(cut.body.id).toMatch(/\.png$/);

    // 6. Split with no Mac paired automatically falls back to Nano Banana 3 and returns named pieces
    const sp = await req<SplitAnswer>("POST", `/api/designs/${id}/pictures/${gen.body.id}/split`, { extractText: false });
    expect(sp.status).toBe(200);
    expect(sp.body.background).toMatch(/\.png$/);
    expect(sp.body.pieces).toHaveLength(1);
    expect(sp.body.pieces[0]!.name).toBe("Red box");

    // 7. Unused draft pictures can be deleted; pictures referenced by a page layer stay protected
    const draft = await req<PictureGenerateAnswer>("POST", `/api/designs/${id}/pictures/generate`, { prompt: "Draft to discard" });
    expect(draft.status).toBe(200);
    const delUnused = await req<{ removed: boolean }>("DELETE", `/api/designs/${id}/pictures/${draft.body.id}`);
    expect(delUnused).toEqual({ status: 200, body: { removed: true } });

    // Place gen.body.id on a frame, then confirm DELETE refuses to remove it
    const placed = await req("POST", `/api/designs/${id}/pages`, {
      frames: [{ id: "p1", layers: [{ id: "l1", type: "image", picture: gen.body.id, fit: "cover", x: 0, y: 0, w: 1080, h: 1080 }] }],
    });
    expect(placed.status).toBe(200);
    const delUsed = await req<{ removed: boolean }>("DELETE", `/api/designs/${id}/pictures/${gen.body.id}`);
    expect(delUsed).toEqual({ status: 200, body: { removed: false } });
  });

  it("reads text refusals and inline SVGs from outputs, handles zero-width/opaque-PNG SVGs, saves real JPEG extensions, and interpolates extractText", async () => {
    // 1. outputs text refusal message surfaces to caller
    nb3Timing.fetch = async () => jsonResponse({ id: "refused", outputs: [{ type: "text", text: "Blocked by safety policy" }] });
    await expect(generatePicture("alex", { prompt: "Blocked prompt" })).rejects.toThrow("Blocked by safety policy");

    // 2. inline <svg> inside outputs text block parses cleanly, opaque full-frame PNG becomes background, width="0" does not produce NaN
    const opaqueBg = makePng(64, 64, (ctx) => {
      ctx.fillStyle = "#112233";
      ctx.fillRect(0, 0, 64, 64);
    });
    const fgBadge = makePng(64, 64, (ctx) => {
      ctx.fillStyle = "#ff4400";
      ctx.fillRect(16, 16, 20, 20);
    });
    const inlineSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="0" height="-10"><image x="0" y="0" width="1000" height="1000" href="data:image/png;base64,${opaqueBg.toString("base64")}" /><image id="sticker" x="100" y="100" width="300" height="300" href="data:image/png;base64,${fgBadge.toString("base64")}" /><text x="100" y="200" font-size="40" fill="#ffffff">Hi</text></svg>`;
    nb3Timing.fetch = async () =>
      jsonResponse({
        id: "int_inline_svg",
        outputs: [
          { type: "image", mime_type: "image/png", data: opaqueBg.toString("base64") },
          { type: "text", text: `Here is your graphic:\n${inlineSvg}` },
        ],
      });
    const layered = await generateLayeredSvgPicture("alex", { prompt: "Poster" });
    expect(layered.background).toBeDefined();
    expect(layered.pieces).toHaveLength(1);
    expect(layered.pieces[0]!.name).toBe("sticker");
    expect(Number.isFinite(layered.lines[0]!.x)).toBe(true);
    expect(Number.isFinite(layered.pieces[0]!.box.w)).toBe(true);

    // 3. JPEG embedded inside a layered SVG is saved with .jpg extension instead of .png
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    const jpegSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><image x="0" y="0" width="1000" height="1000" href="data:image/jpeg;base64,${fakeJpeg.toString("base64")}" /></svg>`;
    nb3Timing.fetch = async () =>
      jsonResponse({
        id: "int_jpg_svg",
        outputs: [
          { type: "image", mime_type: "image/png", data: opaqueBg.toString("base64") },
          { type: "image", mime_type: "image/svg+xml", data: Buffer.from(jpegSvg, "utf8").toString("base64") },
        ],
      });
    const created = await req<Design>("POST", "/api/designs", { name: "SVG ext", format: "square", blank: true });
    const genSvg = await req<PictureGenerateAnswer>("POST", `/api/designs/${created.body.id}/pictures/generate`, { prompt: "Poster", svg: true });
    expect(genSvg.status).toBe(200);
    expect(genSvg.body.svg?.background).toMatch(/\.jpg$/);

    // 4. planSplit interpolates extractText instead of sending literal variable name
    let plannerPrompt = "";
    nb3Timing.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (String(input).includes("generateContent")) {
        plannerPrompt = String((body.contents as Array<{ parts: Array<{ text?: string }> }>)[0]!.parts[1]!.text);
        return jsonResponse({ candidates: [{ content: { parts: [{ text: JSON.stringify({ objects: ["Mug"], lines: [] }) }] } }] });
      }
      return jsonResponse({ id: "sp", outputs: [{ type: "image", mime_type: "image/png", data: opaqueBg.toString("base64") }] });
    };
    await decomposeWithGemini("alex", { bytes: opaqueBg, mime: "image/png" }, { extractText: false });
    expect(plannerPrompt).not.toContain("extractText");
    expect(plannerPrompt).not.toContain("excluding plain text");
  });
});
