import { describe, expect, it } from "vitest";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { annotateLookJpeg, computeCropBox, parseAspectRatio } from "./look-overlay";

async function makeTestJpeg(w: number, h: number, color = "#224466"): Promise<Buffer> {
  const canvas = createCanvas(w, h);
  const g = canvas.getContext("2d");
  g.fillStyle = color;
  g.fillRect(0, 0, w, h);
  return canvas.encode("jpeg", 85);
}

describe("look-overlay", () => {
  it("parses colon, slash, x, and decimal aspect ratios", () => {
    expect(parseAspectRatio("9:16")).toEqual({ ratio: 9 / 16, label: "9:16" });
    expect(parseAspectRatio("4/5")).toEqual({ ratio: 0.8, label: "4:5" });
    expect(parseAspectRatio("1x1")).toEqual({ ratio: 1, label: "1:1" });
    expect(parseAspectRatio(1.5).ratio).toBeCloseTo(1.5, 4);
    expect(parseAspectRatio("invalid")).toEqual({ ratio: 9 / 16, label: "9:16" });
  });

  it("computes clamped crop box coordinates for 9:16 inside 16:9", () => {
    const box = computeCropBox(1920, 1080, { aspect: "9:16", x: 0.5, y: 0.5, zoom: 1 });
    expect(box.ph).toBe(1080);
    expect(box.pw).toBe(608);
    expect(box.cx).toBeCloseTo(0.5, 2);
    expect(box.cy).toBeCloseTo(0.5, 2);

    // Extreme x near edge clamps inside frame
    const rightEdge = computeCropBox(1920, 1080, { aspect: "9:16", x: 0.99, y: 0.5, zoom: 1 });
    expect(rightEdge.px + rightEdge.pw).toBe(1920);
    expect(rightEdge.x1).toBe(1);

    // Zoom shrinks crop box
    const zoomed = computeCropBox(1920, 1080, { aspect: "9:16", x: 0.3, y: 0.4, zoom: 2 });
    expect(zoomed.pw).toBe(304);
    expect(zoomed.ph).toBe(540);
    expect(zoomed.cx).toBeCloseTo(0.3, 2);
    expect(zoomed.cy).toBeCloseTo(0.4, 2);
  });

  it("annotates a JPEG with grid and crop_preview overlay without changing dimensions", async () => {
    const base = await makeTestJpeg(640, 360);
    const { jpeg, cropBox } = await annotateLookJpeg(base, {
      grid: true,
      cropPreview: { aspect: "9:16", x: 0.35, y: 0.5, zoom: 1.2, mode: "overlay" },
    });
    expect(cropBox).toBeDefined();
    expect(cropBox?.aspect).toBe("9:16");
    const img = await loadImage(jpeg);
    expect(img.width).toBe(640);
    expect(img.height).toBe(360);
    expect(jpeg.equals(base)).toBe(false);
  });

  it("outputs exact cropped pixels when crop_preview mode is crop", async () => {
    const base = await makeTestJpeg(640, 360);
    const { jpeg, cropBox } = await annotateLookJpeg(base, {
      cropPreview: { aspect: "9:16", x: 0.5, y: 0.5, zoom: 1, mode: "crop" },
    });
    expect(cropBox).toBeDefined();
    const img = await loadImage(jpeg);
    expect(img.width).toBe(cropBox!.pw);
    expect(img.height).toBe(cropBox!.ph);
    expect(img.width / img.height).toBeCloseTo(9 / 16, 2);
  });
});
