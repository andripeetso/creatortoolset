import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Item, Timeline, TimelineSource } from "../../../contracts/editor";
import type { SfxSound } from "../sfx";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-card-cues-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-card-cues-test-secret";

const { cardCuesFile, cardsDir, MAX_CARD_CUES, normalizeCardCues, readCardCues, scriptFile, writeCardCues } = await import("./state");
const { buildCardsDraw, extractScriptCues } = await import("./device");
const { makePrompt } = await import("./prompts");
const { cutMoments, laySfx } = await import("../bed");
const { SFX_TRACKS, sfxTypesForCueKind } = await import("../sfx");
const { emptyTracks } = await import("../timeline");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const FPS = 30;
const src = (id: string, durS: number, w = 1080, file?: string): TimelineSource => ({
  versionId: id,
  name: id,
  fps: FPS,
  tc: 0,
  dur: Math.round(durS * FPS),
  w,
  h: w ? 1920 : 0,
  ...(file ? { file } : {}),
});
const item = (s: string, rec: number, len: number): Item => ({ src: s, in: 0, rec, len });
const sound = (id: string, type: SfxSound["type"], durS = 1.5, onsetS?: number): SfxSound => ({
  type,
  src: src(id, durS, 0),
  ...(onsetS !== undefined ? { onsetS } : {}),
});

describe("card cues schema, normalization & persistence", () => {
  it("normalizes, filters out-of-bounds/invalid entries, deduplicates same kind within 0.04s, sorts, and caps at 100", () => {
    const raw = [
      { at: -0.1, kind: "pop", label: "negative" },
      { at: Number.NaN, kind: "pop" },
      { at: Number.POSITIVE_INFINITY, kind: "pop" },
      { at: 3.01, kind: "pop", label: "past maxSeconds" },
      { at: 1.0, kind: "   " },
      { at: 1.42, kind: "POP", label: "  gift   lands  " },
      { at: 1.45, kind: "pop", label: "within 0.04s dup" },
      { at: 1.42, kind: "whoosh", label: "different kind same time" },
      { at: 1.48, kind: "pop", label: "beyond 0.04s kept" },
      { at: 0.2, kind: "tear", label: "rip open" },
      { at: 3.0, kind: "chime" },
      null,
      "bad",
    ];
    expect(normalizeCardCues(raw, 3.0)).toEqual([
      { at: 0.2, kind: "tear", label: "rip open" },
      { at: 1.42, kind: "pop", label: "gift lands" },
      { at: 1.42, kind: "whoosh", label: "different kind same time" },
      { at: 1.48, kind: "pop", label: "beyond 0.04s kept" },
      { at: 3, kind: "chime" },
    ]);

    // Caps at 100 cues
    const many = Array.from({ length: 150 }, (_, idx) => ({ at: idx * 0.1, kind: "pop", label: `p${idx}` }));
    const capped = normalizeCardCues(many, 60);
    expect(capped).toHaveLength(MAX_CARD_CUES);
    expect(capped[0]!.at).toBe(0);
    expect(capped[99]!.at).toBe(9.9);
  });

  it("resolves cards/<variant>/<cardId>.cues.json and round-trips readCardCues / writeCardCues", async () => {
    const editId = "edit-cues-1";
    expect(cardCuesFile(editId, "bad", "c1")).toBeNull();
    expect(cardCuesFile(editId, "v1", "c99")).toBeNull();

    const p = cardCuesFile(editId, "v1", "c1", true);
    expect(p).toBe(path.join(cardsDir(editId, "v1"), "c1.cues.json"));
    expect(existsSync(path.dirname(p!))).toBe(true);
    expect(readCardCues(editId, "v1", "c1")).toEqual([]);

    const saved = await writeCardCues(
      editId,
      "v1",
      "c1",
      [
        { at: 1.42, kind: "pop", label: "gift lands" },
        { at: 1.44, kind: "pop", label: "deduped" },
        { at: 9.99, kind: "hit", label: "out of range" },
      ],
      2.5,
    );
    expect(saved).toEqual([{ at: 1.42, kind: "pop", label: "gift lands" }]);
    expect(readCardCues(editId, "v1", "c1", 2.5)).toEqual([{ at: 1.42, kind: "pop", label: "gift lands" }]);
  });
});

describe("backwards-compatible cue extraction & script safety", () => {
  it("extractScriptCues older-Mac fallback extracts card.cue?.(1.42, 'pop', 'gift lands') without throwing", () => {
    const script = `
      function kitFrame(t, card) {
        const stage = document.getElementById("stage");
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, card.width, card.height);
        stage.innerHTML = "";
        stage.appendChild(canvas);
        card.cue?.(1.42, "pop", "gift lands");
        if (t >= 0.4 && t < 0.45) {
          card.cue?.(0.42, "whoosh", "box enters");
        }
      }
    `;
    const t0 = Date.now();
    const cues = extractScriptCues(script, { id: "c1", text: "Gift", seconds: 2.5, width: 1080, height: 1920, fps: 30 });
    expect(Date.now() - t0).toBeLessThan(200);
    expect(cues).toEqual([
      { at: 0.42, kind: "whoosh", label: "box enters" },
      { at: 1.42, kind: "pop", label: "gift lands" },
    ]);
  });

  it("extractScriptCues also captures bare cue(...) calls and never throws on broken or looping scripts", () => {
    const bare = `function kitFrame(t, card) { cue(0.6, "impact", "title slam"); }`;
    expect(extractScriptCues(bare, { id: "c1", seconds: 2 })).toEqual([{ at: 0.6, kind: "impact", label: "title slam" }]);

    const broken = `function kitFrame(t, card) { card.cue?.(0.5, "pop"); throw new Error("boom"); }`;
    expect(extractScriptCues(broken, { id: "c1", seconds: 2 })).toEqual([{ at: 0.5, kind: "pop" }]);

    const syntaxErr = `function kitFrame(t, card) { card.cue?.(0.5, "pop"); const x = ; }`;
    expect(extractScriptCues(syntaxErr, { id: "c1", seconds: 2 })).toEqual([]);

    const loop = `function kitFrame(t, card) { card.cue?.(0.2, "chime"); while (true) {} }`;
    const t0 = Date.now();
    const got = extractScriptCues(loop, { id: "c1", seconds: 2 }, { timeoutMs: 40 });
    expect(Date.now() - t0).toBeLessThan(200);
    expect(got).toEqual([{ at: 0.2, kind: "chime" }]);
  });

  it("buildCardsDraw prepends safe no-op guard for bare cue( without altering optional card.cue?.", () => {
    const editId = "edit-guard-1";
    mkdirSync(cardsDir(editId, "v1"), { recursive: true });
    writeFileSync(scriptFile(editId, "v1"), `function kitFrame(t, card) { cue(0.5, "pop"); }`);
    const draw = buildCardsDraw(editId, "v1", {
      style: "clean",
      calls: 1,
      draws: 1,
      drawn: [],
      liked: [],
      width: 1080,
      height: 1920,
      fps: 30,
      cards: [{ id: "c1", text: "Hi", seconds: 2 }],
    });
    expect(draw?.script).toContain('if (typeof globalThis.cue !== "function") globalThis.cue = function(){};');

    // Optional chaining card.cue?. does NOT need bare cue guard
    writeFileSync(scriptFile(editId, "v1"), `function kitFrame(t, card) { card.cue?.(0.5, "pop"); }`);
    const draw2 = buildCardsDraw(editId, "v1", {
      style: "clean",
      calls: 1,
      draws: 1,
      drawn: [],
      liked: [],
      width: 1080,
      height: 1920,
      fps: 30,
      cards: [{ id: "c1", text: "Hi", seconds: 2 }],
    });
    expect(draw2?.script).toBe(`function kitFrame(t, card) { card.cue?.(0.5, "pop"); }`);
  });

  it("makePrompt documents optional card.cue?.(atSeconds, kind, label)", () => {
    const p = makePrompt({
      brief: "clean motion graphics",
      width: 1080,
      height: 1920,
      fps: 30,
      cards: [{ id: "c1", text: "Hello", seconds: 2 }],
      made: 0,
      inspirations: 0,
    });
    expect(p.system).toContain("card.cue?.(atSeconds, kind, label)");
  });
});

describe("cutMoments & laySfx card-cue integration", () => {
  it("maps card cues to exact cardStartS + cue.at (±1 frame) on A3..A9, prioritizing and layering cleanly", async () => {
    const editId = "edit-cue-sfx-1";
    await writeCardCues(
      editId,
      "v1",
      "c1",
      [
        { at: 0.9, kind: "whoosh", label: "box flies in" },
        { at: 1.42, kind: "pop", label: "gift lands" },
      ],
      3,
    );

    const tracks = emptyTracks();
    tracks.V1.items = [{ ...item("rec", 0, 20 * FPS), link: "a" }];
    tracks.A1.items = [{ ...item("rec", 0, 20 * FPS), link: "a" }];
    // Overlay card c1 placed on V3 starting at 10.0 s (frame 300) for 3.0 s
    tracks.V3 = { name: "Overlay", items: [item("card-c1", 10 * FPS, 3 * FPS)] };
    const tl: Timeline = {
      name: "v1",
      fps: FPS,
      width: 1080,
      height: 1920,
      sources: {
        rec: src("rec", 20),
        "card-c1": src("card-c1", 3, 1080, "cards/v1/c1.webm"),
      },
      tracks,
      markers: [],
    };

    const moments = cutMoments(tl, { editId });
    expect(moments).toEqual([
      {
        at: 10.9,
        prio: 5,
        types: sfxTypesForCueKind("whoosh"),
        kind: "whoosh",
        label: "box flies in",
        cardId: "c1",
        source: "card-cue",
      },
      {
        at: 11.42,
        prio: 5,
        types: sfxTypesForCueKind("pop"),
        kind: "pop",
        label: "gift lands",
        cardId: "c1",
        source: "card-cue",
      },
    ]);

    const laid = laySfx(tl, [sound("w1", "whoosh", 1.5), sound("p1", "pop", 0.5)], { editId, style: "cinematic" });
    const placedItems = SFX_TRACKS.flatMap((tr) => (laid.tracks[tr]?.items ?? []).map((it) => ({ tr, ...it })));
    expect(placedItems).toHaveLength(2);

    const whoosh = placedItems.find((i) => i.src === "w1")!;
    const pop = placedItems.find((i) => i.src === "p1")!;
    expect(whoosh.tr).toBe("A3");
    expect(pop.tr).toBe("A4"); // overlaps whoosh tail -> layered cleanly onto A4
    expect(Math.abs(whoosh.rec - (10 + 0.9) * FPS)).toBeLessThanOrEqual(1);
    expect(Math.abs(pop.rec - (10 + 1.42) * FPS)).toBeLessThanOrEqual(1);
    expect(whoosh.gainDb).toBe(-13); // cinematic whoosh
    expect(pop.gainDb).toBe(-15); // cinematic pop
  });

  it("maps semantic cue kinds (tear, impact, chime) and anti-stacks rapid duplicate same-type cues", () => {
    expect(sfxTypesForCueKind("tear")[0]).toBe("paper");
    expect(sfxTypesForCueKind("impact")[0]).toBe("hit");
    expect(sfxTypesForCueKind("chime")[0]).toBe("ding");

    const tracks = emptyTracks();
    tracks.V1.items = [item("rec", 0, 10 * FPS)];
    tracks.V2.items = [item("card-c1", 2 * FPS, 3 * FPS)];
    const tl: Timeline = {
      name: "v1",
      fps: FPS,
      width: 1080,
      height: 1920,
      sources: {
        rec: src("rec", 10),
        "card-c1": src("card-c1", 3, 1080, "cards/v1/c1.mp4"),
      },
      tracks,
      markers: [],
    };

    const laid = laySfx(tl, [sound("p1", "pop", 0.4), sound("p2", "pop", 0.4)], {
      cardCues: {
        c1: [
          { at: 1.0, kind: "pop", label: "first" },
          { at: 1.1, kind: "pop", label: "too close same type -> anti-stacked" },
          { at: 1.5, kind: "pop", label: "spaced enough -> kept" },
        ],
      },
    });
    const placed = SFX_TRACKS.flatMap((tr) => laid.tracks[tr]?.items ?? []);
    expect(placed).toHaveLength(2);
    expect(Math.abs(placed[0]!.rec - (2 + 1.0) * FPS)).toBeLessThanOrEqual(1);
    expect(Math.abs(placed[1]!.rec - (2 + 1.5) * FPS)).toBeLessThanOrEqual(1);
  });
});
