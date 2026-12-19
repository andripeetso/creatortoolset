import { cutChecks as checkCut, cutFields } from "./cut-checks";
import { pictureUse, type Picture } from "../editor/picture-use";
import { ToolError, type Args, type ToolDef } from "./types";

const lookFields = { palette: { type: "string" }, titles: { type: "string" }, motion: { type: "string" }, opening: { type: "string" } };
const kinds = ["video", "site", "still", "graphic", "gap"];
const seconds = { type: "number", exclusiveMinimum: 0 };
export const coverageTool: ToolDef = {
  name: "editor_coverage",
  description: "Check runtime, footage, replay time, previous cuts, voice takes and word trims. Supply captions, labels and fps to check every timed rectangle overlap. Inspect the actual footage separately.",
  inputSchema: {
    type: "object",
    properties: {
      ...cutFields,
      documentary: { type: "boolean", description: "Check source variety, opening pace and long runs of pages and stills. Advisory only. Mark page recordings as site." },
      look: { type: "object", description: "Short labels for palette, titles, motion and opening. Compare with previous_look.", properties: lookFields },
      previous_look: { type: "object", description: "The last documentary’s palette, titles, motion and opening, using the same labels as look.", properties: lookFields },
      target_s: { ...seconds, description: "Length to cover, including pauses." },
      pauses: {
        type: "array",
        description: "Narration pauses from the voice track, in seconds on the edited timeline. Include pauses still missing a visual idea.",
        items: {
          type: "object",
          properties: {
            at: { type: "number", minimum: 0 },
            duration_s: seconds,
            focus: { type: "string", description: "What the viewer can watch or read during this pause, including a purposeful hold." },
            cue_s: { type: "number", minimum: 0, description: "Timeline time when the detail becomes visible. It may already be on screen." },
            read_s: { ...seconds, description: "Time needed from cue_s to read a detail or finish an action before speech resumes. Omit for a beat that can continue under the next line." },
          },
          required: ["at", "duration_s"],
        },
      },
      shots: {
        type: "array",
        description: "One sequence in playback order. Use gap for missing or unsuitable pictures.",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: kinds },
            duration_s: seconds,
            source: { type: "string", description: "Same original ID across crops and exports. For gaps, describe the missing shot." },
            original: { type: "string", description: "Original recording ID when source is a renamed take or export. Use its original in_s and source_s." },
            action: { type: "string", description: "What viewers see, e.g. walking through town. Reuse the same short label across files, angles and takes of the same action. Only matching labels are grouped." },
            in_s: { type: "number", minimum: 0, description: "Required for video, site and timed graphics in the original file. Omit for static graphics." },
            source_s: { ...seconds, description: "Source time consumed if retimed." },
            must_show: { type: "array", items: { type: "string" }, description: "Specific facts or actions this shot needs to show, one label each. Include version or date when relevant." },
            seen: { type: "array", items: { type: "string" }, description: "Only labels confirmed by inspecting the chosen frames. Use the same wording as must_show." },
            inspected_s: { type: "number", minimum: 0, description: "Source time of the inspected frame in the original recording." },
            staged: { type: "boolean", description: "An action staged for this story." },
            generated: { type: "boolean", description: "Flag known AI imagery." },
          },
          required: ["kind", "duration_s", "source"],
        },
      },
    },
    required: ["target_s", "shots"],
  },
};

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const round = (s: number) => +s.toFixed(3);

function pauseNotes(pauses: unknown, target: number) {
  if (!Array.isArray(pauses)) throw new ToolError("Give pauses as a list.");
  const notes = [];
  for (const [i, pause] of pauses.entries()) {
    const { at, duration_s, focus, cue_s, read_s } = pause ?? {};
    if (!Number.isFinite(at) || at < 0 || !positive(duration_s) || at + duration_s > target + 1e-6)
      throw new ToolError(`Pause ${i + 1} needs a start and a positive duration within the video.`);
    if (cue_s !== undefined && (!Number.isFinite(cue_s) || cue_s < 0))
      throw new ToolError(`Pause ${i + 1} needs a nonnegative cue_s on the timeline.`);
    if (read_s !== undefined && !positive(read_s))
      throw new ToolError(`Pause ${i + 1} needs a positive read_s in seconds.`);
    if (typeof focus !== "string" || !focus.trim())
      notes.push({ at, duration_s, need: "Choose what to watch or read during this pause." });
    else if (cue_s === undefined || cue_s >= at + duration_s - 1e-6)
      notes.push({ at, duration_s, focus, need: cue_s === undefined ? "Mark when this becomes visible." : "Bring this into the pause before speech resumes." });
    else if (read_s !== undefined && cue_s + read_s > at + duration_s + 1e-6)
      notes.push({ at, duration_s, focus, short_by_s: round(cue_s + read_s - at - duration_s), need: "Start the cue earlier or simplify it so the beat lands before speech resumes." });
  }
  return notes;
}

/** Suggestions for a footage-led documentary. Intentional holds and callbacks stay the editor's decision. */
function documentaryReview(look: unknown, previous: unknown) {
  const uses = new Map<string, { at: number; count: number }>();
  const notes: { at: number; check: string }[] = [];
  const label = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
  const repeated = Object.keys(lookFields).filter(k => {
    const current = label((look as Args | undefined)?.[k]);
    return current && current === label((previous as Args | undefined)?.[k]);
  });
  if (repeated.length >= 3) notes.push({ at: 0, check: `Similar to the previous film in ${repeated.join(", ")}. Keep the series elements you need and vary the opening or treatment.` });
  let pages = 0;
  return {
    shot(kind: string, at: number, duration: number, source: string, shot: Args) {
      const note = (check: string) => notes.push({ at: round(at), check });
      pages = kind === "site" || kind === "still" ? pages + 1 : 0;
      if (pages === 4) note("Four consecutive pages or stills. Look for action that demonstrates the claim.");
      if (kind === "gap") return;
      if (shot.staged === true) note("Staged action. Label the reconstruction and keep it separate from archival evidence.");
      const { must_show, seen, inspected_s, in_s, source_s } = shot;
      if (Array.isArray(must_show) && must_show.length) {
        const observed = new Set(Array.isArray(seen) ? seen.map(label) : []);
        const missing = must_show.filter(item => label(item) && !observed.has(label(item)));
        if (missing.length) note(`Unconfirmed on screen: ${missing.join(", ")}. Check the frames or replace this shot.`);
      }
      if ((kind === "video" || kind === "site") && (inspected_s !== undefined || (Array.isArray(must_show) && must_show.length)) &&
          (typeof inspected_s !== "number" || !Number.isFinite(inspected_s) || typeof in_s !== "number" ||
           inspected_s < in_s || inspected_s >= in_s + (typeof source_s === "number" ? source_s : duration)))
        note("Inspect a frame inside the selected source range.");
      if (kind === "still" && duration > 4) note("Still held over four seconds. Check whether there is enough to read.");
      else if (at < 30 && duration > (kind === "site" ? 3 : 4)) note("Long opening shot. Check the first visible change.");
      else if (duration > 10) note("Check for movement or a change of focus within this hold.");
      if (kind !== "video" && kind !== "site") return;
      const previous = uses.get(source);
      if (previous && at - previous.at < 60) note("The same recording returns within a minute. Compare the two shots.");
      if (previous?.count === 3) note("Fourth shot from one recording. Look for another source or verify the callback.");
      uses.set(source, { at, count: (previous?.count ?? 0) + 1 });
    },
    report: () => ({ distinct_recordings: uses.size, review: notes }),
  };
}

export function coverageOfPlan(args: Args) {
  const { target_s, shots, pauses, documentary, look, previous_look } = args;
  const untimed: number[] = [];
  const variety = documentary === true ? documentaryReview(look, previous_look) : null;
  if (!positive(target_s) || !Array.isArray(shots)) throw new ToolError("Give a positive target_s and the shots in playback order.");
  const pictures: Picture[] = [];
  const gaps: { at: number; need: string; duration_s: number }[] = [];
  const generated: number[] = [], unknown: number[] = [];
  const actions = new Map<string, { action: string; at: number[]; duration_s: number }>();
  const unlabeled: number[] = [];
  const cutChecks: { at: number; source: string }[] = [];
  let previousSource: string | undefined;
  let at = 0, generatedS = 0, graphicS = 0;
  for (const [i, shot] of shots.entries()) {
    const { kind, duration_s, source, in_s, source_s, generated: ai, action } = (shot ?? {}) as Args;
    if (typeof kind !== "string" || !kinds.includes(kind) || !positive(duration_s) || typeof source !== "string" || !source.trim())
      throw new ToolError(`Shot ${i + 1} needs a kind, positive duration_s and source or missing picture description.`);
    const src = kind !== "gap" && typeof shot.original === "string" && shot.original.trim() ? shot.original.trim() : source.trim();
    variety?.shot(kind, at, duration_s, src, shot);
    // A new label or a fresh source range can still leave the framing almost unchanged.
    // These are comparison points, not defects or instructions to zoom.
    if (kind !== "gap" && previousSource === src) cutChecks.push({ at: round(at), source: src });
    previousSource = kind === "gap" ? undefined : src;
    if (kind === "gap") {
      gaps.push({ at: round(at), need: src, duration_s });
    } else {
      const label = typeof action === "string" ? action.trim().replace(/\s+/g, " ") : "";
      if (label) {
        const key = label.toLowerCase();
        const group = actions.get(key) ?? { action: label, at: [], duration_s: 0 };
        group.at.push(round(at));
        group.duration_s += duration_s;
        actions.set(key, group);
      } else unlabeled.push(round(at));
      if (ai !== true && ai !== false) unknown.push(round(at));
      if (ai === true) {
        generated.push(round(at));
        generatedS += duration_s;
      }
      if (kind === "graphic") graphicS += duration_s;
      if (kind === "graphic" && in_s === undefined && source_s === undefined) untimed.push(round(at));
      else if (kind === "still") pictures.push({ at, src });
      else {
        if (typeof in_s !== "number" || !Number.isFinite(in_s) || in_s < 0 || (source_s !== undefined && !positive(source_s)))
          throw new ToolError(`Video shot ${i + 1} needs a nonnegative in_s and, if retimed, a positive source_s.`);
        pictures.push({ at, src, from: in_s, span: source_s ?? duration_s, duration: duration_s });
      }
    }
    at += duration_s;
  }
  if (target_s - at > 1e-6) gaps.push({ at: round(at), need: "Unplanned ending", duration_s: round(target_s - at) });
  return {
    ...(variety ? { documentary: variety.report() } : {}),
    ...(at - target_s > 1e-6 ? { overrun_s: round(at - target_s) } : {}),
    planned_s: round(at), gaps, graphic_s: round(graphicS), generated_s: round(generatedS), generated_at: generated,
    ...(unknown.length ? { origin_unknown_at: unknown, origin_note: "Generated duration counts only labelled material. Verify unknown origins against originals." } : {}),
    unlabeled_at: unlabeled,
    ...(cutChecks.length ? { cut_checks: cutChecks } : {}),
    ...(actions.size ? {
      repeated_actions: [...actions.values()].filter(group => group.at.length > 1)
        .map(group => ({ ...group, duration_s: round(group.duration_s) })),
    } : {}),
    ...(pauses === undefined ? {} : { pause_notes: pauseNotes(pauses, target_s) }),
    ...(untimed.length ? { untimed_graphics_at: untimed, scope: "Graphics without an input range are excluded. Give in_s for each moving graphic." } : {}),
    ...pictureUse(pictures),
    ...checkCut(args, pictures),
  };
}
