import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import type { Item, Timeline } from "../../contracts/editor";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
process.env.DATA_DIR = mkdtempSync(path.join(scratch, "editor-look-"));

const { LOOK_MAX, lookTimes, sheetsOf, spreadTimes, tileLabel, visibleAt } = await import("./look");

const item = (src: string, rec: number, len: number, inF = 0): Item => ({ src, in: inF, len, rec }) as Item;

/** A 25 fps timeline: a speaker on V1, cutaways on V2, a card (an edit's own file) on V1 */
function timeline(): Timeline {
  return {
    name: "t",
    fps: 25,
    width: 1920,
    height: 1080,
    sources: {
      clip: { name: "Interview", fps: 25, versionId: "clip" },
      broll: { name: "Harbour", fps: 50, versionId: "broll" },
      card: { name: "Title card", fps: 25, file: "cards/a.mp4" },
    },
    tracks: {
      V1: { name: "V1", items: [item("clip", 0, 100, 500), item("card", 100, 50)] },
      V2: { name: "V2", items: [item("broll", 40, 30, 200)] },
      A1: { name: "A1", items: [] },
      A2: { name: "A2", items: [] },
      A3: { name: "A3", items: [] },
    },
    markers: [],
  } as unknown as Timeline;
}

describe("visibleAt", () => {
  it("shows the speaker where nothing is on V2", () => {
    const v = visibleAt(timeline(), 1);
    expect(v?.key).toBe("V1:0");
    expect(v?.src).toBe("clip");
    // 1 s in: source frame 500 + 25 = 525, at 25 fps
    expect(v?.inS).toBeCloseTo(21, 5);
  });

  it("shows a cutaway on V2 over the speaker it covers", () => {
    const v = visibleAt(timeline(), 40 / 25 + 0.2);
    expect(v?.key).toBe("V2:40");
    expect(v?.src).toBe("broll");
    // a 50 fps source: item.in 200 is 4 s in, plus 0.2 s into the cut
    expect(v?.inS).toBeCloseTo(4.2, 5);
  });

  it("returns to the speaker when the cutaway ends, and shows a card on V1 after the speaker", () => {
    const tl = timeline();
    expect(visibleAt(tl, 70 / 25)?.key).toBe("V1:0");
    expect(visibleAt(tl, 100 / 25)?.key).toBe("V1:100");
    expect(visibleAt(tl, 100 / 25)?.src).toBe("card");
  });

  it("is undefined where nothing plays", () => {
    expect(visibleAt(timeline(), 200)).toBeUndefined();
  });
});

describe("lookTimes and spreadTimes", () => {
  it("takes two frames of each shot the viewer sees, in order", () => {
    const tl = timeline();
    const times = lookTimes(tl);
    // shots: speaker 0-1.6 s, cutaway 1.6-2.8 s, speaker 2.8-4 s, card 4-6 s: two frames each
    expect(times).toHaveLength(8);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(times.every((t) => t >= 0)).toBe(true);
  });

  it("keeps each look time on its own frame at 30 fps: a time rounded to ms falls a frame early (shows the shot before the cut)", () => {
    const tl = { ...timeline(), fps: 30 } as unknown as Timeline;
    for (const t of lookTimes(tl)) expect(Math.abs(t * 30 - Math.round(t * 30))).toBeLessThan(1e-9);
  });

  it("spreads a long list evenly to the cap and keeps the endpoints", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i);
    const picked = spreadTimes(xs, LOOK_MAX);
    expect(picked).toHaveLength(LOOK_MAX);
    expect(picked[0]).toBe(0);
    expect(picked.at(-1)).toBe(99);
  });

  it("leaves a short list as it is", () => {
    expect(spreadTimes([1, 2, 3], 24)).toEqual([1, 2, 3]);
  });
});

describe("tileLabel", () => {
  it("names the time, the track key and the clip at its clock, marking a card", () => {
    const tl = timeline();
    expect(tileLabel(tl, 1, visibleAt(tl, 1))).toBe("1.00 s · V1:0 · Interview at 0:21");
    expect(tileLabel(tl, 1.8, visibleAt(tl, 1.8))).toBe("1.80 s · V2:40 · Harbour at 0:04");
    expect(tileLabel(tl, 1.8, visibleAt(tl, 1.8))).not.toContain("card");
    expect(tileLabel(tl, 100 / 25, visibleAt(tl, 100 / 25))).toBe("4.00 s · V1:100 · Title card at 0:00 · card");
  });

  it("says a gap where nothing plays", () => {
    expect(tileLabel(timeline(), 200, undefined)).toBe("200.00 s · gap");
  });
});

describe("sheetsOf", () => {
  it("draws up to 24 tiles to a sheet, and labels them", async () => {
    const pic = createCanvas(320, 180);
    const g = pic.getContext("2d");
    g.fillStyle = "#3366aa";
    g.fillRect(0, 0, 320, 180);
    const jpg = await pic.encode("jpeg", 80);
    const cells = Array.from({ length: 25 }, (_, i) => ({ label: `${i} s · V1:0`, jpg, gap: i === 24 }));
    const sheets = await sheetsOf(cells);
    expect(sheets).toHaveLength(2);
    const first = await loadImage(Buffer.from(sheets[0]!, "base64"));
    // 4 across of 256 px, 6 down of 276 px (a 20 px label bar over each picture)
    expect([first.width, first.height]).toEqual([1024, 1656]);
    const second = await loadImage(Buffer.from(sheets[1]!, "base64"));
    expect([second.width, second.height]).toEqual([1024, 276]);
  });
});
