import { describe, expect, it } from "vitest";
import type { Cue, Word } from "../types";
import { captionCards, captionsStale, fromOf, remapCaptions, withoutCards, type From } from "./captions";
import type { NleTimeline } from "./model";

// 30 fps, one recording "s1": the old cut plays frames 0–89 of it, then frames 200–289
const FPS = 30;
const OLD: From[] = [[0, 90, "s1", 0], [90, 90, "s1", 200]];
const w = (id: number, text: string, start: number, end = start + 0.3): Word => ({ id, text, start, end });
const WORDS = [w(1, "Tiny", 1), w(2, "acrobats", 2.5), w(3, "flip", 3.5), w(4, "today", 4.5)];
const cue = (id: number, words: Word[], lines?: number[]): Cue => ({ id, start: words[0]!.start, end: words.at(-1)!.end, words, ...(lines ? { lines } : {}) });
const DATA = { words: WORDS, cues: [cue(1, [WORDS[0]!]), cue(2, [WORDS[1]!, WORDS[2]!], [1, 1]), cue(3, [WORDS[3]!])], style: { fontFamily: "Anton" }, peaks: [0.1] };
const texts = (r: ReturnType<typeof remapCaptions>) => r.data.cues!.map((c) => [c.words.map((x) => x.text).join(" "), c.start, c.end]);

describe("captions from an older cut", () => {
  const tl = (items: { rec: number; len: number; src: string; in: number; enabled?: boolean }[], from = OLD) =>
    ({ tracks: { V1: { items: [] }, A1: { items } }, captions: { project: "p", clip: "c", burn: false, from } }) as unknown as NleTimeline;
  const cut = OLD.map(([rec, len, src, inn]) => ({ rec, len, src, in: inn }));

  it("is derived from A1: the same clips are current, a trim or a moved clip is not", () => {
    expect(fromOf(tl(cut))).toEqual(OLD);
    expect(captionsStale(tl(cut))).toBe(false);
    expect(captionsStale(tl([cut[0]!, { ...cut[1]!, len: 80 }]))).toBe(true);
    expect(captionsStale(tl([cut[0]!, { ...cut[1]!, rec: 100 }]))).toBe(true);
    // a clip switched off doesn't play, so it isn't in the cut
    expect(captionsStale(tl([...cut, { rec: 180, len: 30, src: "s1", in: 400, enabled: false }]))).toBe(false);
    expect(captionsStale({ tracks: { A1: { items: cut } } } as unknown as NleTimeline)).toBe(false);
  });
});

describe("Update Captions moves his captions by source frames", () => {

  it("matches a full scan for unsorted words and repeated, overlapping source ranges", () => {
    let seed = 42;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor(seed / 2 ** 32 * n);
    };
    const word = (id: number) => {
      const t = random(40);
      return w(id, String(id), t, t + 1);
    };
    for (let run = 0; run < 50; run++) {
      const words = Array.from({ length: 16 }, (_, i) => word(i + 1));
      const originalWords = words.map((x) => word(x.id));
      // Whole-second words and cuts at 1 fps need no rounding or clipping.
      const cuts = Array.from({ length: 8 }, (_, i): From => [i * 20, 1 + random(16), "s1", random(24)]);
      const scan = (list: Word[]) => cuts.map(([rec, len, , inn]) => list
        .filter((x) => x.start >= inn && x.start < inn + len)
        .map((x) => ({ ...x, start: x.start + rec - inn, end: x.end + rec - inn })));
      const numbered = (groups: Word[][]) => {
        const sorted = groups.flat().sort((a, b) => a.start - b.start);
        sorted.forEach((x, i) => { x.id = i + 1; });
        return sorted;
      };
      const groups = scan(words);
      const expected = numbered(groups);
      const { data } = remapCaptions({ words, originalWords, cues: [cue(1, words)] }, [[0, 40, "s1", 0]], [...cuts].reverse(), 1);
      expect(data.words).toEqual(expected);
      expect(data.originalWords).toEqual(numbered(scan(originalWords)));
      expect(data.cues!.map((c) => c.words)).toEqual(groups.filter((g) => g.length));
    }
  });

  it("uses half-open midpoint boundaries and moves positions with the first use only", () => {
    const words = [w(1, "left", 4, 6 - 4e-6), w(2, "edge", 4, 6 - 1e-6), w(3, "end", 6, 8)];
    const posSegments = [{ id: 1, start: 6, end: 7, x: null, y: null }];
    const cuts: From[] = [[0, 2, "s1", 5], [10, 10, "s1", 0]];
    const { data } = remapCaptions({ words, posSegments }, [[0, 10, "s1", 0]], cuts, 1);
    expect(data.words!.map((x) => x.text)).toEqual(["edge", "left", "edge", "end"]);
    expect(data.posSegments).toEqual([{ ...posSegments[0], start: 1, end: 2 }]);
  });

  it("new material: only what no old clip had is heard, and his word fixes stay", () => {
    const fixed = { ...DATA, words: DATA.words.map((x) => (x.id === 1 ? { ...x, text: "Tinyy" } : x)), cues: [{ ...DATA.cues[0]!, words: [{ ...WORDS[0]!, text: "Tinyy" }] }, ...DATA.cues.slice(1)] };
    // the second part runs 1 s longer, and a new recording "s2" is put at the end
    const r = remapCaptions(fixed, OLD, [[0, 90, "s1", 0], [90, 120, "s1", 200], [210, 30, "s2", 0]], FPS);
    expect(r.fill).toEqual([[6, 8]]);
    expect(texts(r)[0]).toEqual(["Tinyy", 1, 1.3]);
    expect(r.data.cues![1]!.lines).toEqual([1, 1]);
  });

  it("texts on screen move with their start; one whose start was cut out goes", () => {
    const t = (id: number, start: number) => ({ id, text: "Tiny", start, end: start + 1 }) as never;
    const r = remapCaptions({ ...DATA, texts: [t(1, 1), t(2, 4)] }, OLD, [[0, 90, "s1", 200]], FPS);
    expect(r.data.texts!.map((x) => [x.start, x.end])).toEqual([[1, 2]]);
  });
});

describe("the registry's caption commands", async () => {
  const { COMMANDS } = await import("./commands");
  const items = OLD.map(([rec, len, src, inn]) => ({ src, rec, len, in: inn }));
  const state = (captions?: object, a1 = items) => ({ tl: { timeline: { fps: FPS }, sources: {}, tracks: { A1: { items: a1 } }, ...(captions ? { captions } : {}) } as unknown as NleTimeline, sel: [], playhead: 0, marks: [null, null] as [null, null] });
  const link = { project: "p", clip: "c", burn: false, from: OLD };

  it("Make Captions only without captions, Update Captions only from an older cut; both ask the page", () => {
    expect(COMMANDS.makeCaptions.enabled(state())).toBe(true);
    expect(COMMANDS.makeCaptions.enabled(state(link))).toBe(false);
    expect(COMMANDS.makeCaptions.run(state(), {}).captionsAsk).toBe("make");
    expect(COMMANDS.updateCaptions.enabled(state(link))).toBe(false);
    const older = state(link, [items[0]!]);
    expect(COMMANDS.updateCaptions.enabled(older)).toBe(true);
    expect(COMMANDS.updateCaptions.run(older, {}).captionsAsk).toBe("update");
  });

  it("burn in: on, off, or switched", () => {
    expect(COMMANDS.burnCaptions.enabled(state())).toBe(false);
    expect(COMMANDS.burnCaptions.run(state(link), {}).tl.captions!.burn).toBe(true);
    expect(COMMANDS.burnCaptions.run(state(link), { on: 0 }).tl.captions).toEqual(link);
    expect(COMMANDS.burnCaptions.run(state({ ...link, burn: true }), { on: 1 }).tl.captions!.burn).toBe(true);
  });
});

describe("the AI Editor's caption cards", () => {
  const tracks = (v4: object) => ({ tracks: { V1: { items: [] }, V4: { name: "CAPTIONS", items: [{ src: "c", rec: 0, len: 25, in: 0 }], ...v4 }, A1: { name: "CAPTIONS", items: [] } } }) as unknown as NleTimeline;
  it("are clips on a picture track named CAPTIONS that would show", () => {
    expect(captionCards(tracks({}))).toBe(true);
    expect(captionCards(tracks({ name: "Captions (off)" }))).toBe(true);
    expect(captionCards(tracks({ hidden: true }))).toBe(false);
    expect(captionCards(tracks({ enabled: false }))).toBe(false);
    expect(captionCards(tracks({ name: "B-ROLL" }))).toBe(false);
  });
  it("are hidden only in what a burned render shows, never in the timeline itself", () => {
    const tl = tracks({});
    const shown = withoutCards(tl);
    expect(shown.tracks.V4!.hidden).toBe(true);
    expect(shown.tracks.V4!.items).toEqual(tl.tracks.V4!.items);
    expect(tl.tracks.V4!.hidden).toBeUndefined();
  });
});
