import { describe, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { timelineReplays } from "../editor/picture-use";
import { editorAgentTools } from "./editor-agent";
import type { ToolContext } from "./types";

const check = (target_s: number, shots: unknown[], pauses?: unknown) =>
  editorAgentTools.handlers.editor_coverage!({ target_s, shots, pauses }, {} as ToolContext);
const video = (in_s: number, duration_s: number) => ({ kind: "video", source: "river", in_s, duration_s });

describe("planning pictures before a render", () => {
  it("checks pages, still runs and the same original across crops only when requested", async () => {
    const page = { kind: "site", source: "page", in_s: 0, duration_s: 4 };
    const still = { kind: "still", source: "photo", duration_s: 2 };
    const shots = [page, still, still, { ...page, source: "crop", original: "page", in_s: 5 }];
    const report = await editorAgentTools.handlers.editor_coverage!({ target_s: 11, shots, documentary: true }, {} as ToolContext);
    expect(report).toMatchObject({
      overrun_s: 1, replay_s: 0,
      documentary: { distinct_recordings: 1, review: [
        { at: 0, check: expect.stringContaining("opening") },
        { at: 8, check: expect.stringContaining("Four consecutive") },
        { at: 8, check: expect.stringContaining("opening") },
        { at: 8, check: expect.stringContaining("within a minute") },
      ] },
    });
    expect(await check(12, shots)).not.toHaveProperty("documentary");
  });

  it("lists the joins to compare on a page even as labels change, without bridging gaps or cutaways", async () => {
    const page = { kind: "still", source: "history", duration_s: 3 };
    expect(await check(17, [
      page, { ...page, action: "First release" }, { ...page, action: "Next release" },
      { kind: "gap", duration_s: 1, source: "history" }, page, video(0, 1), page,
    ])).toMatchObject({
      cut_checks: [{ at: 3, source: "history" }, { at: 6, source: "history" }],
      replay_s: 0,
    });
  });

  it("allows time to read from the actual reveal, including a cue that starts before a pause", async () => {
    const pause = { at: 8, duration_s: 1.3, focus: "Read the question", read_s: 1.5 };
    expect(await check(10, [video(0, 10)], [
      { ...pause, cue_s: 7.8 }, { ...pause, cue_s: 9.28 },
    ])).toMatchObject({ pause_notes: [{ at: 8, short_by_s: 1.48 }] });
    await expect(check(10, [video(0, 10)], [{ ...pause, read_s: -1 }])).rejects.toThrow("read_s");
  });

  it("spots the same visible action across fresh takes and reports unlabeled shots separately", async () => {
    const action = "Walking through town";
    const shots = [
      { ...video(0, 2), action },
      { ...video(2, 3), action: "Paying a vendor" },
      { ...video(5, 2.3), action: " walking  through TOWN " },
      { ...video(0, 1.8), source: "square", source_s: 1, action },
      { kind: "gap", duration_s: 1, source: "arrival", action },
      { ...video(9, 2), action: " " },
    ];
    expect(await check(12.1, shots)).toMatchObject({
      replay_s: 0, unlabeled_at: [10.1],
      repeated_actions: [{ action, at: [0, 5, 7.3], duration_s: 6.1 }],
    });
    expect(await check(2, [video(0, 2)])).not.toHaveProperty("repeated_actions");
  });

  it("finds neglected pauses even on a full timeline and accepts earlier holds and timed reveals", async () => {
    const shots = [video(0, 45)];
    const pause = { at: 30, duration_s: 2, focus: "Read the question" };
    expect(await check(45, shots, [
      { at: 10, duration_s: 1 },
      { ...pause, at: 16 },
      { ...pause, at: 21, cue_s: 20 },
      { ...pause, cue_s: 32 },
      { ...pause, at: 38, cue_s: 38.2 },
    ])).toMatchObject({ gaps: [], pause_notes: [
      { at: 10, need: expect.stringContaining("watch or read") },
      { at: 16, need: expect.stringContaining("when") },
      { at: 30, need: expect.stringContaining("before speech resumes") },
    ] });
    expect(await check(45, shots)).not.toHaveProperty("pause_notes");
    await expect(check(45, shots, [{ ...pause, at: 44 }])).rejects.toThrow("within the video");
    await expect(check(45, shots, [{ ...pause, cue_s: -2 }])).rejects.toThrow("cue_s");
  });

  it("distinguishes fresh sections from replays, counting overlapping prior uses only once", async () => {
    const shots = [video(6, 2), video(0, 4), video(4, 2), video(2, 5), video(0, 9)];
    expect(await check(22, shots)).toMatchObject({
      sources: 1, returning_shots: 4, replay_s: 13, most_used: [{ src: "river", shots: 5 }],
      replays: [{ at: 8, replay_s: 5 }, { at: 13, replay_s: 8 }],
    });
  });

  it("preserves provenance across renamed exports and identifies missing labels", async () => {
    expect(await check(6, [
      { ...video(4, 3), source: "export", original: "archive" },
      { ...video(5, 3), source: "crop", original: "archive", generated: false },
    ])).toMatchObject({ sources: 1, replay_s: 2, origin_unknown_at: [0], unlabeled_at: [0, 3] });
  });

  it("names missing scenes and counts AI and graphics separately from source overlap", async () => {
    const shots = [
      { kind: "still", source: "map", duration_s: 3 },
      { kind: "gap", source: "bridge opening", duration_s: 5 },
      { ...video(2, 4), generated: true, source_s: 2 },
      { kind: "graphic", source: "chapter", duration_s: 2 },
      video(4, 3),
    ];
    expect(await check(20, shots)).toMatchObject({
      planned_s: 17, generated_s: 4, generated_at: [8], graphic_s: 2, sources: 2, replay_s: 0,
      gaps: [{ at: 3, need: "bridge opening", duration_s: 5 }, { at: 17, need: "Unplanned ending", duration_s: 3 }],
    });
  });

  it("reports an empty plan and rejects missing or invalid source times instead of assuming zero", async () => {
    expect(await check(12, [])).toMatchObject({ gaps: [{ at: 0, duration_s: 12 }] });
    await expect(check(1, [{ kind: "video", source: "a", duration_s: 1 }])).rejects.toThrow("in_s");
    await expect(check(1, [video(-1, 2)])).rejects.toThrow("in_s");
    await expect(check(1, [video(0, 0)])).rejects.toThrow("duration_s");
  });

  it("checks active video layers across the whole draft in source time", () => {
    const item = { src: "a", rec: 0, in: 0, len: 50, speed: 2 };
    const tl = {
      fps: 25,
      sources: { a: { w: 1920, fps: 30, dur: 1000 }, photo: { w: 1920, fps: 30, dur: 0 } },
      tracks: {
        V1: { items: [item, { ...item, enabled: false }, { ...item, freeze: true }] },
        V2: { items: [{ ...item, in: 90, rec: 250 }, { ...item, src: "photo" }, { ...item, src: "photo" }] },
        V3: { items: [item], hidden: true },
        A1: { items: [item] },
      },
    } as unknown as Timeline;
    expect(timelineReplays(tl)).toContain("1s of earlier source footage");
    expect(timelineReplays(tl)).toContain("at 10s");
    tl.tracks.V2.items[0]!.in = 120;
    expect(timelineReplays(tl)).toBeUndefined();
  });
});

it("calls out repeated styling, staged footage, missing action and inspection outside a retimed range", async () => {
  const look = { palette: "ink", motion: "slides", opening: "date" };
  const report = await editorAgentTools.handlers.editor_coverage!({
    documentary: true, target_s: 3, look, previous_look: { ...look, palette: "Ink" },
    shots: [{ ...video(10, 3), source_s: 1, must_show: ["turn", "landing"], seen: ["Turn"], inspected_s: 11, staged: true }],
  }, {} as ToolContext);
  expect(report).toMatchObject({ documentary: { review: [
    { check: expect.stringContaining("previous film") }, { check: expect.stringContaining("Staged") },
    { check: expect.stringContaining("Unconfirmed on screen: landing.") }, { check: expect.stringContaining("selected source range") },
  ] } });
});

it("checks a supplied inspection against the selected range even without evidence labels", async () => {
  const review = (inspected_s: number) => editorAgentTools.handlers.editor_coverage!({
    documentary: true, target_s: 3, shots: [{ ...video(10, 3), inspected_s }],
  }, {} as ToolContext);
  expect(await review(10)).toMatchObject({ documentary: { review: [] } });
  for (const time of [9.9, 13, 20]) expect(await review(time)).toMatchObject({
    documentary: { review: [{ check: expect.stringContaining("selected source range") }] },
  });
});
