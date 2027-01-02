import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it, vi } from "vitest";
import { sceneInspectTools } from "./scene-inspect";
import type { Args, ToolContext } from "./types";

const mediaLook = vi.hoisted(() => vi.fn());
vi.mock("./library", () => ({ libraryTools: { handlers: { media_look: mediaLook } } }));
vi.mock("../library/db", () => ({ libraryDb: () => ({}) }));
vi.mock("../library/transcribe", () => ({
  wordsOf: (_db: unknown, key: string) => key === "original" ? [{ s: 0, e: 1, w: "Before" }, { s: 1.1, e: 1.2, w: "Now" }] : null,
}));

async function frame(shift: number) {
  const c = createCanvas(64, 48);
  const g = c.getContext("2d");
  g.fillStyle = "#000";
  g.fillRect(0, 0, 64, 48);
  g.fillStyle = "#fff";
  g.fillRect(12 + shift, 15, 9, 15);
  return c.encode("jpeg", 99);
}
const cut = { edit: "first", version: "v1", start_s: 0, end_s: 1 };
const review = { review: "cut", n: 1, start_s: 4, end_s: 5 };
const original = { version_id: "original", start_s: 1, end_s: 2 };
const inspect = (args: Args, ctx = {}) => sceneInspectTools.handlers.scene_inspect(args, ctx as ToolContext) as Promise<{
  ranges: { reference_profile?: Args; complete: boolean; frames: Args[] }[]; next_offset?: number; _images: { jpeg: string }[]; between_ranges_rgb_delta?: number[];
}>;

describe("scene_inspect", () => {
  it("compares an excerpt by artifact, retaining both clocks without running a full check", async () => {
    const data = (await frame(0)).toString("base64");
    const json = vi.fn().mockResolvedValue({
      coverage: { in_s: 8, out_s: 9 }, timeline_offset_s: 8,
      frames: [0, 1 / 3, 2 / 3].map(requestedS => ({ requestedS, timeS: Number(requestedS.toFixed(3)), data })),
    });
    const result = await inspect({ ranges: [{ ...cut, artifact: "range" }], samples: 3 }, { json });
    expect(json).toHaveBeenCalledWith("/api/editor/render-check", "POST", expect.objectContaining({ artifact: "range", framesOnly: true }));
    expect(result.ranges[0].complete).toBe(true);
    expect(result.ranges[0].frames[1]).toMatchObject({ seek_s: 0.333, timeline_s: 8 + 1 / 3 });
  });

  it("registers motion and holds and compares matching positions across two different clocks", async () => {
    const a = await frame(0), b = await frame(4);
    const api = vi.fn().mockResolvedValueOnce(new Response(new Uint8Array(a)))
      .mockResolvedValueOnce(new Response(new Uint8Array(b))).mockResolvedValueOnce(new Response(new Uint8Array(b)));
    const json = vi.fn().mockResolvedValueOnce({
      individual: true, source: "composited", tiles: [0, 1 / 3, 2 / 3].map(t => ({ t, key: "V1:0" })),
      images: [a, b, b].map(buf => buf.toString("base64")),
    }).mockResolvedValueOnce({ asset: { versions: [{ n: 1, duration: 10 }] } });
    const result = await inspect({ ranges: [cut, review], samples: 3, reference_profile: true }, { api, json });
    expect(result.ranges[0].reference_profile).toMatchObject({ luma_0_255: { count: 3 }, change: { count: 2 }, grid_shift_px: { mean: 4 } });
    expect(json.mock.calls[0][0]).toContain("/api/editor/first/drafts/v1/look?rendered=1");
    expect(api).toHaveBeenCalledWith("/api/review/assets/cut/v/1/frame?w=480&t=4");
    expect(result.ranges[0].frames[1]).toMatchObject({ from_previous: { shift: { dx: 4, dy: 0 } } });
    expect(result.ranges[1].frames[2]).toMatchObject({ from_previous: { rgb_delta: 0 } });
    expect(result.between_ranges_rgb_delta).toEqual([0, 0, 0]);
    expect(result._images).toHaveLength(2);
    const sheet = await loadImage(Buffer.from(result._images[0].jpeg, "base64"));
    expect(sheet.width).toBeGreaterThan(sheet.height);
  });

  it("measures only the requested region and uses the actual library timestamps and transcript", async () => {
    const frames = [{ requested_s: 1, atS: 1.02 }, { requested_s: 1.5, atS: 1.52 }];
    mediaLook.mockResolvedValueOnce({ versionId: "original", frames,
      _images: (await Promise.all([frame(0), frame(4)])).map(img => ({ jpeg: img.toString("base64") })) });
    const result = await inspect({ samples: 2, ranges: [{ ...original, region: { x: 0.6, y: 0, width: 0.4, height: 1 } }] });
    expect(mediaLook).toHaveBeenCalledWith({ version_id: "original", times_s: [1, 1.5] }, {});
    expect(result.ranges[0]).toMatchObject({
      complete: true, words: [{ w: "Now" }], frames: [{ decoded_s: 1.02 }, { decoded_s: 1.52, from_previous: { rgb_delta: 0 } }],
    });
  });

  it("continues from a shared boundary and never measures pending or out-of-bounds frames", async () => {
    const buf = await frame(0);
    const ctx = { json: async () => ({ asset: { versions: [{ n: 1, duration: 4.97 }] } }),
      api: async (url: string) => url.endsWith("t=4.6") ? new Response(null, { status: 202 }) : new Response(new Uint8Array(buf)) };
    const args = { samples: 20, ranges: [review] };
    const a = await inspect(args, ctx);
    expect(a.next_offset).toBe(11);
    const b = await inspect({ ...args, offset: a.next_offset }, ctx);
    expect(b.ranges[0].frames[0].requested_s).toBe(a.ranges[0].frames.at(-1)?.requested_s);
    expect(b.ranges[0].frames[1].missing).toBe(true);
    expect(b.ranges[0].frames[2]).not.toHaveProperty("from_previous");
    expect(b.ranges[0].complete).toBe(false);
    expect(b.next_offset).toBeUndefined();
  });

  it("shows a staged fallback without treating its text or missing images as measured motion", async () => {
    const json = async () => ({ source: "staged_framed", tiles: [], images: ["sheet"] });
    const result = await inspect({ ranges: [cut] }, { json });
    expect(result._images[0].jpeg).toBe("sheet");
    expect(result.ranges[0]).toMatchObject({ complete: false, picture: "staged_framed" });
    expect(result.ranges[0].frames.every(f => f.missing)).toBe(true);
  });

  it("validates both ranges before reading and propagates access errors", async () => {
    const json = vi.fn().mockRejectedValue(new Error("Not found"));
    await expect(inspect({ ranges: [cut, { ...original, start_s: -1 }] }, { json })).rejects.toThrow("start_s");
    await expect(inspect({ ranges: [{ ...cut, edit: "../another" }] }, { json })).rejects.toThrow("source");
    await expect(inspect({ ranges: [{ ...cut, region: { x: -1, y: 0, width: 1, height: 1 } }] }, { json })).rejects.toThrow("region");
    expect(json).not.toHaveBeenCalled();
    await expect(inspect({ ranges: [review] }, { json })).rejects.toThrow("Not found");
  });
});
