import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_EYELINE, defaultPolicyFor, type Line, type Sentence, type TimelineSource, type VersionPlan } from "../../contracts/editor";
import type { TimedWord } from "../library/transcribe";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-timeline-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-timeline-test-secret";

const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { saveTranscript } = await import("../library/transcribe");
const { ENERGY_PER_SECOND, energyFile } = await import("./analyze");
const { createEdit, editDir, postUnfinished, readDraft, readStep, saveDraft, saveEdit, saveStep, summaryOf, viewOf, readEdit } = await import("./store");
const { along, buildTimeline, sourceOf, timecodeFrames } = await import("./timeline");
const { tick } = await import("./worker");
const { fillZoom, tiltFor } = await import("./framing");

/** Two sentences per file, each two 0.25 s words with a 0.1 s gap, sentences 1 s apart. */
const words: TimedWord[] = [
  { w: "we", s: 0.5, e: 0.75 },
  { w: "roll.", s: 0.85, e: 1.1 },
  { w: "join", s: 2.1, e: 2.35 },
  { w: "us.", s: 2.45, e: 2.7 },
];
const energy = new Float32Array(4 * ENERGY_PER_SECOND);
for (const w of words) energy.fill(0.5, Math.round(w.s * ENERGY_PER_SECOND), Math.round(w.e * ENERGY_PER_SECOND));
const sentences: Sentence[] = [
  { n: 1, src: "ver_a", text: "we roll.", s: 0.5, e: 1.1, w0: 0, w1: 1 },
  { n: 2, src: "ver_a", text: "join us.", s: 2.1, e: 2.7, w0: 2, w1: 3 },
  { n: 3, src: "ver_b", text: "we roll.", s: 0.5, e: 1.1, w0: 0, w1: 1 },
  { n: 4, src: "ver_b", text: "join us.", s: 2.1, e: 2.7, w0: 2, w1: 3 },
];
const lines: Line[] = [
  { id: "L1", text: "we roll", takes: [{ first: 1, last: 1, score: 1 }, { first: 3, last: 3, score: 0.9 }] },
  { id: "L2", text: "join us", takes: [{ first: 4, last: 4, score: 1 }, { first: 2, last: 2, score: 0.9 }] },
];
const plans: VersionPlan[] = [
  { name: "v1", title: "First", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }, { line: "L2", take: { first: 4, last: 4, score: 1 } }] },
  { name: "v2", title: "Second", lines: [{ line: "L2", take: { first: 2, last: 2, score: 0.9 } }, { line: "L1", take: { first: 3, last: 3, score: 0.9 } }] },
];
const probe = { duration: 4, width: 1920, height: 1080, fps: 25, rotation: 90, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac", timecode: "01:00:00:00" };

beforeAll(() => {
  const d = libraryDb();
  d.exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'mem-a', 'A', 'local', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_a', 'lib_a', 'video', 'Take A', 'mem-a', 0), ('ast_b', 'lib_a', 'video', 'Take B', 'mem-a', 0);
  `);
  for (const [v, a, fps] of [["ver_a", "ast_a", 25], ["ver_b", "ast_b", 50]] as const) {
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at) VALUES (?, ?, 1, ?, 1, ?, ?, 'ready', 'mem-a', 0)").run(
      v,
      a,
      `libraries/lib_a/v/${v}/source`,
      `sha-${v}`,
      JSON.stringify({ ...probe, fps }),
    );
    saveTranscript(d, v, "deepgram", "en", [], words);
    mkdirSync(path.dirname(energyFile(v)), { recursive: true });
    writeFileSync(energyFile(v), energy);
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("AI Editor timeline", () => {
  it("reads start timecode, drop frame too, and turns a rotated source upright", () => {
    expect(timecodeFrames("01:00:00:00", 25)).toBe(90_000);
    expect(timecodeFrames("00:10:00;00", 29.97)).toBe(17_982);
    expect(timecodeFrames(undefined, 25)).toBe(0);
    expect(sourceOf("v", "Take A", { ...probe, fps: 25 })).toEqual({ versionId: "v", name: "Take A", fps: 25, tc: 90_000, dur: 100, w: 1080, h: 1920 });
  });

  it("lays each line's pieces on V1 and A1, linked, punches every other shot, a marker per line, frames at each rate", () => {
    const sources: Record<string, TimelineSource> = { ver_a: sourceOf("ver_a", "Take A", { ...probe, fps: 25 }), ver_b: sourceOf("ver_b", "Take B", { ...probe, fps: 50 }) };
    const { timeline: t, notes } = buildTimeline({
      name: "Tiny v1",
      plan: plans[0]!,
      lines,
      sentences,
      sources,
      words: { ver_a: words, ver_b: words },
      energy: { ver_a: energy, ver_b: energy },
      punch: 1.15,
      eyeline: {},
    });
    expect(notes).toEqual([]);
    expect([t.fps, t.width, t.height]).toEqual([25, 1080, 1920]);
    expect(t.markers.map((m) => [m.rec, m.name, m.note])).toEqual([[0, "L1", "we roll"], [t.tracks.V1.items[1]!.rec, "L2", "join us"]]);
    const [a, b] = t.tracks.V1.items;
    expect(a).toMatchObject({ src: "ver_a", rec: 0, link: "c1" });
    expect(a!.zoom).toBeUndefined();
    expect(b).toMatchObject({ src: "ver_b", rec: a!.len, link: "c2", zoom: 1.15 });
    // ver_b runs at 50 fps: its source frames are twice its timeline frames
    expect(b!.in).toBeGreaterThan(2 * 50);
    expect(t.tracks.A1.items.map((i) => [i.src, i.in, i.len, i.rec, i.link])).toEqual(t.tracks.V1.items.map((i) => [i.src, i.in, i.len, i.rec, i.link]));
    // the first take opens a little before "we" and closes a little after "roll."
    expect(a!.in).toBeLessThanOrEqual(Math.round(0.5 * 25));
    expect(a!.in + a!.len).toBeGreaterThanOrEqual(Math.round(1.1 * 25));
  });

  it("lays a camera take's separate mic under its picture, and every other line on its second camera", () => {
    const sources: Record<string, TimelineSource> = {
      ver_a: sourceOf("ver_a", "Take A", { ...probe, fps: 25 }),
      mic: sourceOf("mic", "Recorder", { ...probe, fps: 0, duration: 60, vcodec: "", width: 0, height: 0, rotation: 0 }),
      ang: sourceOf("ang", "Angle", { ...probe, fps: 30, duration: 10, rotation: 0 }),
    };
    const plan: VersionPlan = { name: "v1", title: "One take", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }, { line: "L2", take: { first: 2, last: 2, score: 1 } }] };
    const { timeline: t } = buildTimeline({
      name: "Tiny v1", plan, lines, sentences, sources, words: { ver_a: words }, energy: { ver_a: energy }, punch: 1.15, eyeline: {},
      rolls: { ver_a: { mic: { id: "mic", offset_s: 10 }, angles: [{ id: "ang", offset_s: 2 }] } },
    });
    const [v0, v1] = t.tracks.V1.items;
    const [a0, a1] = t.tracks.A1.items;
    // line 1 on the camera, line 2 on the angle at the same moment; the mic under both, at the same moment too
    expect([v0!.src, v1!.src]).toEqual(["ver_a", "ang"]);
    const s1 = Math.round((v1!.in / 30 - 2) * 25);
    expect(v1!.in).toBe(Math.round((s1 / 25 + 2) * 30));
    expect([a0!.src, a1!.src]).toEqual(["mic", "mic"]);
    expect(a0!.in).toBe(Math.round((v0!.in / 25 + 10) * 30));
    expect([a0!.link, a1!.link]).toEqual([v0!.link, v1!.link]);
    expect(Object.keys(t.sources).sort()).toEqual(["ang", "mic", "ver_a"]);
    // an angle that does not hold the stretch: the camera's own picture
    expect(along({ id: "ang", offset_s: -5 }, 10, 25, sources.ver_a!, 25, sources)).toBeNull();
    expect(along(undefined, 10, 25, sources.ver_a!, 25, sources)).toBeNull();
  });

  it("a working size of 1080x1920 from 4K vertical footage: the same cut and framing, its sources fitted into the smaller frame", async () => {
    const { shotFilter } = await import("./preview");
    const { toOtio } = await import("./otio");
    const { toFcpxml } = await import("./fcpxml");
    const uhd = { ...probe, width: 3840, height: 2160 };
    const sources: Record<string, TimelineSource> = { ver_a: sourceOf("ver_a", "Take A", { ...uhd, fps: 25 }), ver_b: sourceOf("ver_b", "Take B", { ...uhd, fps: 25 }) };
    const build = (size?: { w: number; h: number } | null) =>
      buildTimeline({ name: "Tiny v1", plan: plans[0]!, lines, sentences, sources, words: { ver_a: words, ver_b: words }, energy: { ver_a: energy, ver_b: energy }, punch: 1.3, eyeline: { ver_b: 0.3 }, size }).timeline;
    const own = build(null);
    const hd = build({ w: 1080, h: 1920 });
    expect([own.width, own.height, hd.width, hd.height]).toEqual([2160, 3840, 1080, 1920]);
    expect(build()).toEqual(own); // no size given: the footage's, as before
    // the same source frames in the same places; the tilt is in timeline pixels, so half as many
    expect(hd.sources).toEqual(own.sources);
    expect(hd.markers).toEqual(own.markers);
    expect(hd.tracks.A1).toEqual(own.tracks.A1);
    expect(hd.tracks.V1.items.map(({ tilt, ...i }) => i)).toEqual(own.tracks.V1.items.map(({ tilt, ...i }) => i));
    const tilts = hd.tracks.V1.items.map((i) => i.tilt ?? 0);
    expect(tilts.some((t) => t !== 0)).toBe(true);
    tilts.forEach((t, k) => expect(t).toBeCloseTo((own.tracks.V1.items[k]!.tilt ?? 0) / 2, 1));
    // the preview of both is 1080x1920 and frames each shot alike: the 4K source scaled down into the frame
    hd.tracks.V1.items.forEach((item, k) => expect(shotFilter(hd, item)).toBe(shotFilter(own, own.tracks.V1.items[k]!)));
    expect(shotFilter(hd, hd.tracks.V1.items[0]!)).toMatch(/^scale=1080:1920,.*pad=1080:1920:/);
    // the exports: FCPXML's sequence is 1080x1920, each clip at its own 2160x3840; OTIO names no frame size, and its
    // framing is a fraction of the fitted picture, so the same numbers
    const files = { ver_a: "/media/a.mov", ver_b: "/media/b.mov" };
    expect(toFcpxml(hd, files)).toContain(`<format id="r1" frameDuration="1/25s" width="1080" height="1920"/>`);
    expect(toFcpxml(hd, files)).toContain(`width="2160" height="3840"`);
    const params = (o: object) => [...JSON.stringify(o).matchAll(/"Parameter ID":"(transformation\w+)","Parameter Value":([-\d.e]+)/g)].map((m) => [m[1], Number(m[2])] as const);
    const [p1, p2] = [params(toOtio(hd, files)), params(toOtio(own, files))];
    expect(p1.length).toBeGreaterThan(0);
    expect(p1.map((x) => x[0])).toEqual(p2.map((x) => x[0]));
    p1.forEach(([, v], k) => expect(v).toBeCloseTo(p2[k]![1], 4));
  });

  it("the whole-edit draft queues one per version and drops drafts of versions no longer planned; each saves its timeline", async () => {
    const e = (await createEdit("mem-a", { sources: ["ver_a", "ver_b"], versions: 2 }))!;
    await saveStep(e.id, "analysis", { sentences, notes: [] });
    await saveStep(e.id, "plan", { lines, plans, notes: [] });
    await saveDraft(e.id, "v3", { timeline: {} as never, notes: [] });
    const v3copy = path.join(editDir(e.id), "post", "v3", "face-blur", "a-1.mov");
    mkdirSync(path.dirname(v3copy), { recursive: true });
    writeFileSync(v3copy, "x");
    await saveStep(e.id, "post", { v3: { files: { ver_a: v3copy }, notes: [] } });
    enqueueJob(libraryDb(), "mem-a", `${e.id}:`, "draft", "mem-a", true, "edit_jobs");
    while (await tick());
    const jobs = viewOf(readEdit(e.id)!).jobs.map((j) => [j.kind, j.variant, j.kind === "draft" ? j.state : ""]);
    // each version's draft queues its B-roll, then its post-processing (no steps: nothing to do), then its preview (it fails
    // here: the fixture has no footage); the whole-edit one none
    expect(jobs).toEqual([
      ["draft", "", "done"],
      ["draft", "v1", "done"],
      ["draft", "v2", "done"],
      ["broll", "v1", ""],
      ["broll", "v2", ""],
      ["post", "v1", ""],
      ["post", "v2", ""],
      ["preview", "v1", ""],
      ["preview", "v2", ""],
    ]);
    expect(viewOf(readEdit(e.id)!).drafts).toEqual(["v1", "v2"]);
    // the dropped version's post copies go too
    expect(existsSync(path.join(editDir(e.id), "post", "v3"))).toBe(false);
    expect(readStep(e.id, "post")?.v3).toBeUndefined();
    const v2 = readDraft(e.id, "v2")!.timeline;
    expect(v2.tracks.V1.items.map((i) => i.src)).toEqual(["ver_a", "ver_b"]);
    expect(Object.keys(v2.sources).sort()).toEqual(["ver_a", "ver_b"]);
  });

  it("a draft keeps the eye line the person set, else the one found at analyze, else the default", async () => {
    const e = (await createEdit("mem-a", { sources: ["ver_a", "ver_b"], versions: 1 }))!;
    await saveEdit({ ...readEdit(e.id)!, eyeline: { ver_b: 0.45 } });
    await saveStep(e.id, "analysis", { sentences, notes: [], eyeline: { ver_a: 0.25, ver_b: 0.25 } });
    // shots: ver_a wide, ver_b punched, ver_b wide, ver_a punched
    const take = (n: number) => ({ first: n, last: n, score: 1 });
    const four = { name: "v1", title: "Four", lines: [{ line: "L1", take: take(1) }, { line: "L2", take: take(4) }, { line: "L1", take: take(3) }, { line: "L2", take: take(2) }] };
    await saveStep(e.id, "plan", { lines, plans: [four], notes: [] });
    enqueueJob(libraryDb(), "mem-a", `${e.id}:v1`, "draft", "mem-a", true, "edit_jobs");
    while (await tick());
    expect(viewOf(readEdit(e.id)!).eyelineFound).toEqual({ ver_a: 0.25, ver_b: 0.25 });
    const t = readDraft(e.id, "v1")!.timeline;
    const punched = t.tracks.V1.items.filter((i) => i.zoom);
    expect(punched.map((i) => i.src)).toEqual(["ver_b", "ver_a"]);
    const tilt = (src: string, y: number) => tiltFor(t.sources[src]!, t.width, t.height, punched[0]!.zoom!, y);
    expect(punched.map((i) => i.tilt)).toEqual([tilt("ver_b", 0.45), tilt("ver_a", 0.25)]);
    // none found and none set: the default, as before
    await saveStep(e.id, "analysis", { sentences, notes: [] });
    await saveEdit({ ...readEdit(e.id)!, eyeline: {} });
    enqueueJob(libraryDb(), "mem-a", `${e.id}:v1`, "draft", "mem-a", true, "edit_jobs");
    while (await tick());
    expect(readDraft(e.id, "v1")!.timeline.tracks.V1.items.filter((i) => i.zoom).map((i) => i.tilt)).toEqual([tilt("ver_b", DEFAULT_EYELINE), tilt("ver_a", DEFAULT_EYELINE)]);
  });

  it("holds punch-in framing across rapid 1-2 s internal pause cuts instead of ping-ponging, and still punches after holding or on a new line", () => {
    // 6 spoken chunks of 1.5 s each separated by 0.5 s pauses inside one line, followed by a second line
    const longWords: TimedWord[] = [];
    let t = 0.5;
    for (let c = 0; c < 6; c++) {
      for (let k = 0; k < 3; k++) {
        longWords.push({ w: `w${c}_${k}`, s: t, e: t + 0.5 });
        t += 0.5;
      }
      t += 0.5; // internal pause cut
    }
    const line2Start = t + 0.5;
    longWords.push({ w: "next", s: line2Start, e: line2Start + 0.6 }, { w: "line", s: line2Start + 0.65, e: line2Start + 1.25 });
    const longEnergy = new Float32Array(Math.ceil((line2Start + 2) * ENERGY_PER_SECOND));
    for (const w of longWords) longEnergy.fill(0.5, Math.round(w.s * ENERGY_PER_SECOND), Math.round(w.e * ENERGY_PER_SECOND));
    const longSents: Sentence[] = [
      { n: 1, src: "ver_a", text: longWords.slice(0, 18).map((w) => w.w).join(" "), s: 0.5, e: line2Start - 1, w0: 0, w1: 17 },
      { n: 2, src: "ver_a", text: "next line", s: line2Start, e: line2Start + 1.25, w0: 18, w1: 19 },
    ];
    const longLines: Line[] = [
      { id: "L1", text: longSents[0]!.text, takes: [{ first: 1, last: 1, score: 1 }] },
      { id: "L2", text: "next line", takes: [{ first: 2, last: 2, score: 1 }] },
    ];
    const plan: VersionPlan = { name: "v1", title: "Calm", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }, { line: "L2", take: { first: 2, last: 2, score: 1 } }] };
    const sources: Record<string, TimelineSource> = { ver_a: sourceOf("ver_a", "Take A", { ...probe, duration: 20, fps: 25 }) };
    const { timeline } = buildTimeline({
      name: "Calm v1",
      plan,
      lines: longLines,
      sentences: longSents,
      sources,
      words: { ver_a: longWords },
      energy: { ver_a: longEnergy },
      punch: 1.15,
      eyeline: {},
    });
    const zooms = timeline.tracks.V1.items.map((it) => it.zoom ?? 1);
    // 6 internal chunks (~1.6 s each): first 3 hold wide until >= 4 s elapsed (~4.9 s), then 3 hold punched in, then line 2 flips back to wide
    expect(zooms).toEqual([1, 1, 1, 1.15, 1.15, 1.15, 1]);
  });

  it("keeps framing seamless when consecutive lines come continuously from the same take instead of toggling punch-in zoom", () => {
    // Line 1 ends at 1.10 s, Line 2 starts right after at 1.22 s in the same take (ver_a), then Line 3 cuts to ver_b
    const contWords: TimedWord[] = [
      { w: "we", s: 0.5, e: 0.75 },
      { w: "roll.", s: 0.85, e: 1.1 },
      { w: "join", s: 1.22, e: 1.5 },
      { w: "us.", s: 1.55, e: 1.85 },
    ];
    const contEnergy = new Float32Array(4 * ENERGY_PER_SECOND);
    for (const w of contWords) contEnergy.fill(0.5, Math.round(w.s * ENERGY_PER_SECOND), Math.round(w.e * ENERGY_PER_SECOND));
    const contSents: Sentence[] = [
      { n: 1, src: "ver_a", text: "we roll.", s: 0.5, e: 1.1, w0: 0, w1: 1 },
      { n: 2, src: "ver_a", text: "join us.", s: 1.22, e: 1.85, w0: 2, w1: 3 },
      { n: 3, src: "ver_b", text: "now.", s: 0.5, e: 1.1, w0: 0, w1: 1 },
    ];
    const contLines: Line[] = [
      { id: "L1", text: "we roll", takes: [{ first: 1, last: 1, score: 1 }] },
      { id: "L2", text: "join us", takes: [{ first: 2, last: 2, score: 1 }] },
      { id: "L3", text: "now", takes: [{ first: 3, last: 3, score: 1 }] },
    ];
    const plan: VersionPlan = {
      name: "v1",
      title: "Continuous",
      lines: [
        { line: "L1", take: { first: 1, last: 1, score: 1 } },
        { line: "L2", take: { first: 2, last: 2, score: 1 } },
        { line: "L3", take: { first: 3, last: 3, score: 1 } },
      ],
    };
    const sources: Record<string, TimelineSource> = {
      ver_a: sourceOf("ver_a", "Take A", { ...probe, fps: 25 }),
      ver_b: sourceOf("ver_b", "Take B", { ...probe, fps: 25 }),
    };
    const { timeline } = buildTimeline({
      name: "Continuous v1",
      plan,
      lines: contLines,
      sentences: contSents,
      sources,
      words: { ver_a: contWords, ver_b: words },
      energy: { ver_a: contEnergy, ver_b: energy },
      punch: 1.15,
      eyeline: {},
    });
    const [v0, v1, v2] = timeline.tracks.V1.items;
    expect(v0!.zoom).toBeUndefined();
    expect(v1!.zoom).toBeUndefined(); // same continuous take: no jump cut or zoom toggle
    expect(v1!.in).toBe(v0!.in + v0!.len); // exact frame handoff, no audio overlap or gap
    expect(v2!.zoom).toBe(1.15); // genuine cut to another take still punches in
  });

  it("punches in across continuous lines once PUNCH_HOLD_S elapses and splits long uncut speaker shots at natural word boundaries", () => {
    // 1. Continuous Line 1 (5 s) -> Line 2 (2 s) from the same take: Line 2 starts >= 4 s after wide hold, so it punches in
    const twoLinesWords: TimedWord[] = [];
    for (let k = 0; k < 10; k++) twoLinesWords.push({ w: k === 9 ? "one." : `a${k}`, s: 0.5 + k * 0.5, e: 0.95 + k * 0.5 });
    for (let k = 0; k < 4; k++) twoLinesWords.push({ w: k === 3 ? "two." : `b${k}`, s: 5.55 + k * 0.5, e: 6.0 + k * 0.5 });
    const e1 = new Float32Array(10 * ENERGY_PER_SECOND);
    for (const w of twoLinesWords) e1.fill(0.5, Math.round(w.s * ENERGY_PER_SECOND), Math.round(w.e * ENERGY_PER_SECOND));
    const srcA = sourceOf("ver_a", "Take A", { ...probe, duration: 20, fps: 25 });
    const contLong = buildTimeline({
      name: "ContLong",
      plan: { name: "v1", title: "CL", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }, { line: "L2", take: { first: 2, last: 2, score: 1 } }] },
      lines: [
        { id: "L1", text: twoLinesWords.slice(0, 10).map((w) => w.w).join(" "), takes: [{ first: 1, last: 1, score: 1 }] },
        { id: "L2", text: twoLinesWords.slice(10).map((w) => w.w).join(" "), takes: [{ first: 2, last: 2, score: 1 }] },
      ],
      sentences: [
        { n: 1, src: "ver_a", text: "l1", s: 0.5, e: 5.45, w0: 0, w1: 9 },
        { n: 2, src: "ver_a", text: "l2", s: 5.55, e: 7.5, w0: 10, w1: 13 },
      ],
      sources: { ver_a: srcA },
      words: { ver_a: twoLinesWords },
      energy: { ver_a: e1 },
      punch: 1.15,
      eyeline: {},
    }).timeline;
    expect(contLong.tracks.V1.items.map((x) => x.zoom ?? 1)).toEqual([1, 1.15]);
    expect(contLong.tracks.V1.items[1]!.in).toBe(contLong.tracks.V1.items[0]!.in + contLong.tracks.V1.items[0]!.len);

    // 2. One continuous 12 s uncut segment (no silences >= 0.28 s) splits on sentence boundaries and toggles punch-in seamlessly
    const longWords: TimedWord[] = [];
    for (let k = 0; k < 24; k++) {
      const endPunct = k === 7 || k === 15 || k === 23 ? "." : "";
      longWords.push({ w: `word${k}${endPunct}`, s: 0.5 + k * 0.5, e: 0.95 + k * 0.5 });
    }
    const e2 = new Float32Array(15 * ENERGY_PER_SECOND);
    for (const w of longWords) e2.fill(0.5, Math.round(w.s * ENERGY_PER_SECOND), Math.round(w.e * ENERGY_PER_SECOND));
    const singlePlan: VersionPlan = { name: "v1", title: "Long", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }] };
    const singleSents: Sentence[] = [{ n: 1, src: "ver_a", text: longWords.map((w) => w.w).join(" "), s: 0.5, e: 12.45, w0: 0, w1: 23 }];
    const singleLines: Line[] = [{ id: "L1", text: singleSents[0]!.text, takes: [{ first: 1, last: 1, score: 1 }] }];
    const splitTl = buildTimeline({
      name: "SplitLong",
      plan: singlePlan,
      lines: singleLines,
      sentences: singleSents,
      sources: { ver_a: srcA },
      words: { ver_a: longWords },
      energy: { ver_a: e2 },
      punch: 1.15,
      eyeline: {},
    }).timeline;
    expect(splitTl.tracks.V1.items.length).toBeGreaterThanOrEqual(3);
    expect(splitTl.tracks.V1.items.map((x) => x.zoom ?? 1)).toEqual([1, 1.15, 1]);
    // Exact frame handoff across all pieces on both V1 and A1
    for (let k = 1; k < splitTl.tracks.V1.items.length; k++) {
      const prev = splitTl.tracks.V1.items[k - 1]!;
      const cur = splitTl.tracks.V1.items[k]!;
      expect(cur.rec).toBe(prev.rec + prev.len);
      expect(cur.in).toBe(prev.in + prev.len);
      expect(splitTl.tracks.A1.items[k]!.in).toBe(splitTl.tracks.A1.items[k - 1]!.in + splitTl.tracks.A1.items[k - 1]!.len);
    }

    // When punch <= 1 (punch-in disabled), the 12 s shot stays unsplit
    const flatTl = buildTimeline({
      name: "NoPunch",
      plan: singlePlan,
      lines: singleLines,
      sentences: singleSents,
      sources: { ver_a: srcA },
      words: { ver_a: longWords },
      energy: { ver_a: e2 },
      punch: 1,
      eyeline: {},
    }).timeline;
    expect(flatTl.tracks.V1.items).toHaveLength(1);
  });

  it("gates punch-ins on policy.punchIn.enabled, honors policy.framingMode on V1 (including mixed-aspect fillZoom), and supports still images in sourceOf", () => {
    const srcPortrait = sourceOf("ver_a", "Take A", { ...probe, rotation: 0, width: 1080, height: 1920, duration: 20, fps: 25 });
    const srcLandscape = sourceOf("ver_b", "Screen", { ...probe, rotation: 0, width: 1920, height: 1080, duration: 20, fps: 25 });
    const srcStill = sourceOf("ver_img", "Slide 1", { ...probe, rotation: 0, width: 1920, height: 1080, duration: 0, fps: 0, acodec: "" }, "image");
    expect(srcStill).toMatchObject({ versionId: "ver_img", dur: 0, mediaKind: "image", sound: false, w: 1920, h: 1080 });

    const twoWords: TimedWord[] = [
      { w: "first", s: 0.5, e: 0.9 },
      { w: "shot", s: 1.0, e: 1.4 },
      { w: "second", s: 2.0, e: 2.4 },
      { w: "shot", s: 2.5, e: 2.9 },
    ];
    const eBuf = new Float32Array(5 * ENERGY_PER_SECOND);
    for (const w of twoWords) eBuf.fill(0.5, Math.round(w.s * ENERGY_PER_SECOND), Math.round(w.e * ENERGY_PER_SECOND));
    const sents: Sentence[] = [
      { n: 1, src: "ver_a", text: "first shot", s: 0.5, e: 1.4, w0: 0, w1: 1 },
      { n: 2, src: "ver_b", text: "second shot", s: 2.0, e: 2.9, w0: 0, w1: 1 },
    ];
    const ls: Line[] = [
      { id: "L1", text: "first shot", takes: [{ first: 1, last: 1, score: 1 }] },
      { id: "L2", text: "second shot", takes: [{ first: 2, last: 2, score: 1 }] },
    ];
    const vp: VersionPlan = {
      name: "v1",
      title: "Mixed",
      lines: [
        { line: "L1", take: { first: 1, last: 1, score: 1 } },
        { line: "L2", take: { first: 2, last: 2, score: 1 } },
      ],
    };

    // Screen demo policy: framingMode = "fit", punchIn.enabled = false -> no punch-in zoom, preserves full frame on V1
    const screenPolicy = defaultPolicyFor("screen_demo");
    const fitTl = buildTimeline({
      name: "ScreenDemo",
      plan: vp,
      lines: ls,
      sentences: sents,
      sources: { ver_a: srcPortrait, ver_b: srcLandscape },
      words: { ver_a: twoWords.slice(0, 2), ver_b: twoWords.slice(2) },
      energy: { ver_a: eBuf, ver_b: eBuf },
      punch: 1.2,
      eyeline: {},
      size: { w: 1080, h: 1920 },
      policy: screenPolicy,
    }).timeline;
    expect(fitTl.tracks.V1.items.every((i) => i.frame === "fit" && i.zoom === undefined)).toBe(true);

    // Fill policy with punchIn disabled: portrait matches canvas (no zoom), landscape V1 gets fillZoom so no black bars flash
    const baseTalking = defaultPolicyFor("short_talking");
    const fillNoPunchPolicy = { ...baseTalking, framingMode: "fill" as const, punchIn: { ...baseTalking.punchIn, enabled: false, scale: 1 } };
    const fillTl = buildTimeline({
      name: "FillMixed",
      plan: vp,
      lines: ls,
      sentences: sents,
      sources: { ver_a: srcPortrait, ver_b: srcLandscape },
      words: { ver_a: twoWords.slice(0, 2), ver_b: twoWords.slice(2) },
      energy: { ver_a: eBuf, ver_b: eBuf },
      punch: 1.2,
      eyeline: {},
      size: { w: 1080, h: 1920 },
      policy: fillNoPunchPolicy,
    }).timeline;
    expect(fillTl.tracks.V1.items[0]!.zoom).toBeUndefined();
    expect(fillTl.tracks.V1.items[1]!.zoom).toBeCloseTo(fillZoom(srcLandscape, 1080, 1920), 3);
  });

  it("draftStep fan-out removes orphaned edit_jobs rows and clears stale optional rows on re-cut versions without dropping post", async () => {
    const e = (await createEdit("mem-a", { sources: ["ver_a"], versions: 1 }))!;
    await saveStep(e.id, "analysis", { sentences, notes: [] });
    const one = { name: "v1", title: "Clean cut", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }] };
    await saveStep(e.id, "plan", { lines, plans: [one], notes: [] });
    const db = libraryDb();
    // Seed run-1 rows: a dropped v2 preview failure, plus stale failed cards/preview and failed post on kept v1
    enqueueJob(db, "mem-a", `${e.id}:v2`, "preview", "mem-a", true, "edit_jobs");
    enqueueJob(db, "mem-a", `${e.id}:v1`, "cards", "mem-a", true, "edit_jobs");
    enqueueJob(db, "mem-a", `${e.id}:v1`, "post", "mem-a", true, "edit_jobs");
    enqueueJob(db, "mem-a", `${e.id}:v1`, "preview", "mem-a", true, "edit_jobs");
    db.prepare("UPDATE edit_jobs SET state = 'failed', error = 'Video is 0.2 s short' WHERE edit_id = ? AND kind IN ('preview', 'cards', 'post')").run(e.id);
    // In-place rerun of lower-id analyze (id created by createEdit) must beat higher-id failed preview in summaryOf
    enqueueJob(db, "mem-a", `${e.id}:`, "analyze", "mem-a", true, "edit_jobs");
    expect(summaryOf(readEdit(e.id)!).last).toMatchObject({ kind: "analyze", state: "queued" });
    db.prepare("UPDATE edit_jobs SET state = 'done' WHERE edit_id = ? AND kind = 'analyze'").run(e.id);

    enqueueJob(db, "mem-a", `${e.id}:`, "draft", "mem-a", true, "edit_jobs");
    await tick();
    expect(db.prepare("SELECT kind, state FROM edit_jobs WHERE edit_id = ? AND version_id = ?").all(e.id, `${e.id}:v2`)).toEqual([]);
    const v1Kinds = (db.prepare("SELECT kind FROM edit_jobs WHERE edit_id = ? AND version_id = ? ORDER BY kind").all(e.id, `${e.id}:v1`) as { kind: string }[]).map((r) => r.kind);
    expect(v1Kinds).toEqual(["draft", "post"]);
    expect(postUnfinished(e.id, "v1")).toBe(true);
  });
});
