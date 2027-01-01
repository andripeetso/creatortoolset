import { directionError, VOICE_LIMITS, voicePlan, voiceWarnings } from "../../contracts/voice-direction";
import { cleanEdits, type ItemEdit, type TimelineItem, type TimelineView } from "../../contracts/edit-timeline";
import type { Draft } from "../../contracts/editor";
import { editorStyleTools, resolveAnimation } from "./editor-styles";
import { ToolError, aliasStr, clock, pick, str, type Args, type ToolContext, type ToolModule } from "./types";

// The AI Editor's page buttons for the assistant: Stop, Retry, a change to what the edit was asked for, the trash.
// And Review's timeline of a draft with Make the next version: the same view and the same route as the page
// (api/editor/routes.ts POST drafts/:name/cut), so an edit the page would refuse is refused here in the same words.
// Listing, reading, making and running an edit are api/mcp.ts's own tools.

/** The edit's API path (accepts `edit`, `edit_id`, or `id`). */
const pathOf = (edit: unknown): string => {
  if (!edit) throw new ToolError("Give the edit's id: editor_list lists them.");
  return `/api/editor/${encodeURIComponent(String(edit))}`;
};
const editPathOf = (a: Args): string => pathOf(aliasStr(a, "edit", "edit_id", "id") ?? a.edit);
const jobsOf = (e: Args) => (e.jobs as Args[] | undefined) ?? [];
const going = (j: Args) => j.state === "queued" || j.state === "running";
const failed = (j: Args) => j.state === "failed" || j.state === "needs_key";
const linkOf = (ctx: ToolContext, e: Args) => `${ctx.origin}/editor/${String(e.id)}`;
const cloneStrength = { type: "number", minimum: 0, maximum: 1, description: "For professional clones trained on v4. In voice_list, category professional and v4Training fine_tuned confirm support. Missing training status is unknown. Higher follows the training samples more closely, independently of stability." };
const edit = { type: "string", description: "the edit's id" };

/** What an edit on the timeline may hold, as the tool names it (copy_of is the route's copyOf). */
const CUT_FIELDS = ["key", "label", "remove", "head", "tail", "move", "slip", "split", "track", "copy_of", "add", "take", "gain", "zoom", "pan", "tilt", "crop", "off"];
/** How the edits are written. It rides in the timeline's answer, so a turn that cuts nothing carries none of it. */
const HOW_TO_CUT = [
  "Each clip has key (<track>:<the frame it starts at>), at (that start as a time), frames (its length), label (its first words, or its file's name) and more ([frames of its footage before its start, after its end]: how far head and tail can make it longer). V1 is the speaker, A1 the speaker's voice, V2 the B-roll.",
  "edits is a list with one edit per clip, each naming its clip by key. Every number in an edit counts frames of this version's timeline as listed here.",
  "Edit the speaker on V1 and leave A1 alone: the voice follows every V1 edit. remove: true takes a shot out with its voice. head and tail change its start and end: negative = shorter (those words go), positive = longer (more of the take with its voice, at most `more`).",
  'split: [frames] cuts a clip at those frames of the timeline. Each piece after the first is a clip of its own with the key <track>:<the frame it starts at>, and takes its own edit in the same list: {"key":"V1:0","split":[39]} with {"key":"V1:39","remove":true} cuts a shot at frame 39 and takes its second part out.',
  'B-roll and other sound (V2..V9, A2..A9) take remove, head, tail and split too, and also move (frames later; negative = earlier) and slip (it plays that many frames later in its own clip, in the same place). A copy is one edit: its key is where the copy goes, copy_of the clip it copies, and it can carry head, tail and slip, so {"key":"V2:0","copy_of":"V2:195","tail":-30} puts a copy of V2:195 at the start, 30 frames shorter. A clip placed on another takes its place there.',
  "The order things happen in: every edit is made on this version first, and only then does what V1 lost or gained move everything after it, on every track, up or later. So B-roll that should stay on the same words needs no move when a shot before it goes: it moves up with them. Give move only to shift it against the words, in this version's frames. B-roll lying wholly over frames that go is taken out with them, and one lying partly over them gets shorter at its end.",
  "Use A1 only to silence a voice while its picture stays: remove: true, a negative head or tail, or split it around the words and remove that piece. A voice never moves or gets longer by itself.",
  "words lists [word, its first frame, the frame after its last]: cut on those.",
  "add: {track, src, in, rec, len} puts a library clip on V2..V9 or A2..A9 (key <track>:new<n>; src is its version_id, in and len are source frames, rec a timeline frame); take: {src, in, len} cuts a V1 shot from another take of its speaker (source frames); gain: dB on a sound clip (-12 is the house sound level); zoom (1–3, with optional pan/tilt in px) punches in on a V1 shot; off: true disables an overlay clip (V2..V9/A2..A9) without removing it.",
  "All the edits are made or none: one that can't be made is refused by its clip's label. The answer lists the cut as it now stands (now): check it against what was asked. editor_get says when the new version is in Review, and this tool then reads that version.",
].join(" ");

/** What the tool calls a field → the route's name for it. */
const FIELDS = { name: "name", brief: "brief", script: "script", versions: "versions", target_s: "targetS", broll_folder: "brollCollectionId", animation_style: "animation", intro: "intro", flags: "flags", steps: "steps", add_sources: "addSources" } as const;

/** Structural equality for JSON-like values, independent of object key order. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  const oa = a as Args;
  const ob = b as Args;
  const ak = Object.keys(oa).filter((k) => oa[k] !== undefined);
  const bk = Object.keys(ob).filter((k) => ob[k] !== undefined);
  return ak.length === bk.length && ak.every((k) => Object.hasOwn(ob, k) && deepEqual(oa[k], ob[k]));
}

/** True when `cleanEdits` kept `given[k]` whole (accounting for key order, numeric rounding, and `cuts`-derived take bounds). */
function sameValue(k: string, g: unknown, v: unknown): boolean {
  if (v === undefined) return false;
  if (k === "zoom") return typeof g === "number" && typeof v === "number" && Math.round(g * 1000) / 1000 === v;
  if (k === "pan" || k === "tilt" || k === "gain") return typeof g === "number" && typeof v === "number" && Math.round(g * 10) / 10 === v;
  if (k === "take" && g && typeof g === "object" && !Array.isArray(g) && v && typeof v === "object" && !Array.isArray(v)) {
    const gt = g as Args;
    const vt = v as Args;
    if (gt.cuts !== undefined && gt.in === undefined && gt.len === undefined) {
      return deepEqual({ ...gt, in: vt.in, len: vt.len }, vt);
    }
  }
  return deepEqual(g, v);
}

/**
 * editor_cut's edits, read against the clips of the version they cut (`items`): each one names its clip, and what it asks
 * for must be one the route makes whole (or it is refused here, in words).
 */
export function cutEditsOf(list: unknown, items: TimelineItem[]): ItemEdit[] {
  if (!Array.isArray(list) || !list.length) throw new ToolError("edits is a list with one edit per clip: leave it out to read the timeline and how to write them.");
  // the route keeps what it can read of an edit and drops the rest without a word: an edit it would not keep whole is refused here
  const seen = new Set<string>();
  const edits = (list as unknown[]).map((raw): ItemEdit => {
    const x = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Args) : {};
    const key = String(x.key ?? "");
    // a clip is named by its words, as on the page (a piece made by a cut in this list, and a copy, by its key)
    const label = items.find((i) => i.key === key)?.label ?? (typeof x.label === "string" && x.label.trim() ? x.label.trim().slice(0, 120) : key);
    const odd = Object.keys(x).filter((k) => !CUT_FIELDS.includes(k));
    if (odd.length) throw new ToolError(`${label || "An edit"}: an edit has no ${odd.join(", ")}. It takes ${CUT_FIELDS.join(", ")}.`);
    // a new clip (add, or a key <track>:new<n>) names nothing on the cut yet: several can come in one list
    const fresh = x.add != null || /:new\d+$/.test(key);
    if (!fresh) {
      if (seen.has(key)) throw new ToolError(`${label}: two edits name this clip. Give one edit per clip.`);
      seen.add(key);
    }
    // what the edit asks for (false and 0 ask for nothing), in the route's names
    const given: Args = {};
    if (x.remove != null && x.remove !== false) given.remove = x.remove;
    for (const k of ["head", "tail", "move", "slip"]) if (x[k] != null && x[k] !== 0) given[k] = x[k];
    if (x.track != null) given.track = x.track;
    if (Array.isArray(x.split) ? x.split.length : x.split != null) given.split = Array.isArray(x.split) ? [...new Set(x.split as number[])].sort((p, q) => p - q) : x.split;
    if (x.copy_of != null) given.copyOf = String(x.copy_of);
    // a library clip added to V2, A2 or A3 (add: {track, src, in, rec, len}), a V1 shot's new take, a sound's gain (dB), V1 zoom/pan/tilt/crop, overlay off
    if (x.add != null) given.add = x.add;
    if (x.take != null) given.take = x.take;
    if (x.gain != null && (x.add == null || x.gain !== 0)) given.gain = x.gain;
    if (x.zoom != null) given.zoom = x.zoom;
    if (x.pan != null) given.pan = x.pan;
    if (x.tilt != null) given.tilt = x.tilt;
    if (x.crop != null) given.crop = x.crop;
    if (x.off != null && x.off !== false) given.off = x.off;
    const kept = cleanEdits([{ ...given, key, label }])[0] as (ItemEdit & Args) | undefined;
    const lost = Object.keys(given).filter((k) => !sameValue(k, given[k], kept?.[k]));
    if (!kept || lost.length) throw new ToolError(`${label || "An edit"}: ${lost.length ? `${lost.map((k) => (k === "copyOf" ? "copy_of" : k)).join(", ")} can't be used on this clip as written` : "this edit changes nothing, or its key is not a clip's"}. Read the timeline (leave edits out) for the keys and how each kind of clip is edited.`);
    return kept;
  });
  return edits;
}

export const editorTools: ToolModule = {
  defs: [
    { name: "editor_stop", description: "Stop an Editor edit: its running and waiting steps end as Stopped. editor_retry carries on from there.", inputSchema: { type: "object", properties: { edit }, required: ["edit"] } },
    {
      name: "editor_retry",
      description: "Run an edit's failed step again, also one that was stopped or needs setup (job: its id, as editor_get lists them; leave out for every such step). The steps after it follow.",
      inputSchema: { type: "object", properties: { edit, job: { type: "integer" } }, required: ["edit"] },
    },
    {
      name: "editor_update",
      description:
        "Update an Editor edit's settings, post-processing steps, intro, animation style, or footage. Use add_sources for extra clips on the same video rather than making a new edit. Changing steps or animation_style re-runs on existing drafts unless render is false.",
      inputSchema: {
        type: "object",
        properties: {
          edit,
          name: { ...str, description: "Edit name." },
          brief: { ...str, description: "Editorial brief." },
          script: { ...str, description: "Script text." },
          versions: { type: "integer", description: "Version count (1-20)." },
          target_s: { type: "integer", description: "Target length in seconds (0 = natural length)." },
          broll_folder: { ...str, description: 'Media Library folder id, or "none".' },
          animation_style: { ...str, description: 'Animation style id or name, or "none".' },
          intro: {
            description: 'Opening clip {source, seconds?, reaction?, corner?}, or "none".',
            anyOf: [str, { type: "object", properties: { source: str, seconds: { type: "integer" }, reaction: str, corner: str }, required: ["source"] }],
          },
          flags: { type: "object", additionalProperties: { type: "boolean" }, description: "Edit flags {id: true|false}." },
          steps: {
            description: 'Replace full post-processing step list (e.g. face refinement): [{id, values?}] or ["id"], [] to clear.',
            type: "array",
            items: { anyOf: [str, { type: "object", properties: { id: str, values: { type: "object", additionalProperties: str } }, required: ["id"] }] },
          },
          add_steps: {
            description: "Add or update specific post-processing steps without clearing others.",
            type: "array",
            items: { anyOf: [str, { type: "object", properties: { id: str, values: { type: "object", additionalProperties: str } }, required: ["id"] }] },
          },
          remove_steps: { type: "array", items: str, description: "Remove specific post-processing step ids without clearing others." },
          render: { type: "boolean", description: "Set false to stage steps/animation_style without rendering yet; call editor_render when ready." },
          add_sources: { type: "array", items: str, description: "Additional Media Library version_ids (up to 500 total)." },
        },
        required: ["edit"],
      },
    },
    { name: "editor_delete", description: "Move an Editor edit to the trash; what still runs is stopped.", inputSchema: { type: "object", properties: { edit }, required: ["edit"] } },
    {
      name: "editor_feedback",
      description:
        "The user's notes on an edit's cut, in their own words (text: what they said, word for word, never summed up). Kept with the edit and read by every later version. It does not make a new version: patch the last one with editor_patch (see editor_view), and use editor_rebuild only to start over.",
      inputSchema: { type: "object", properties: { edit, text: str }, required: ["edit", "text"] },
    },
    // editor_cut is consolidated into unified editor_patch and kept as a transparent dispatch alias in handlers.editor_cut / api/mcp.ts.
    {
      name: "editor_timeline",
      description:
        "Make an edit with a timeline right away (no AI cut): sources (optional library version_ids, up to 500) are laid end to end on v1, ready to open and edit on the timeline. Leave sources out for an empty timeline. shape = the frame: wide (16:9, 1920×1080: YouTube, documentaries), tall (9:16) or square; left out, the first picture's own shape, and tall when the sources are sound only.",
      inputSchema: { type: "object", properties: { name: str, sources: { type: "array", items: str }, shape: { type: "string", enum: ["wide", "tall", "square"] } } },
    },
    // editing styles: make or change one, put one on an edit (editor-styles.ts)
    ...editorStyleTools.defs,
    // a video with nothing filmed starts here: the script spoken, saved as a take (api/editor/voice.ts)
    {
      name: "voice_prepare",
      description: "Queue missing audio waveforms for specific Media Library takes so voice_check can measure pauses. Uses existing computers. No paid transcription or voice generation.",
      inputSchema: { type: "object", properties: { version_ids: { type: "array", items: str, minItems: 1, maxItems: 100 } }, required: ["version_ids"] },
    },
    {
      name: "voice_plan",
      description: "Free rehearsal for a spoken script. Check for production notes and plan ordered takes with neighbouring text. Nothing is spoken or saved. Supply part to retrieve one take for voice_make.",
      inputSchema: { type: "object", properties: { text: str, clone_strength: cloneStrength, stability: { type: "number", minimum: 0, maximum: 1 }, audition: { type: "boolean", description: "Plan a short opening of up to 350 characters as take one. Keep this on for subsequent parts." }, part: { type: "integer", minimum: 1 } }, required: ["text"] },
    },
    {
      name: "voice_list",
      description: "List voices from the user's ElevenLabs account (with audio preview URLs and ElevenLabs links), or search the ElevenLabs Voice Library by keyword, language, accent, or gender. Repeat the filters with page set to next_page for more results. Free read-only lookup; never picks a voice automatically.",
      inputSchema: {
        type: "object",
        properties: {
          favorites: { type: "boolean", description: "Only personal favorites, including saved notes, stability and clone strength. No provider lookup." },
          search: { type: "string", description: "Keyword for the shared Voice Library. Call with no arguments to list saved voices." },
          language: { type: "string", description: "Language code for the shared library, e.g. es or en. Omit for all languages." },
          page: { type: "integer", minimum: 0, description: "Shared library page, starting at 0. Page 0 alone browses all voices." },
          accent: { type: "string", description: "Optional accent filter in ElevenLabs' shared Voice Library (e.g. british, australian, irish, polish, swedish)." },
          gender: { type: "string", enum: ["male", "female"], description: "Optional gender filter when searching ElevenLabs' shared Voice Library." },
        },
      },
    },
    {
      name: "voice_favorite",
      description: "Save or remove a personal narrator bookmark by exact ElevenLabs id. Use name from voice_list or a personal label. Optional notes can include pronunciation, an audition reference and delivery direction. No speech or provider change. Use saved settings explicitly when requested.",
      inputSchema: {
        type: "object",
        properties: { id: str, name: str, favorite: { type: "boolean" }, notes: str, clone_strength: cloneStrength, stability: { type: "number", minimum: 0, maximum: 1 } },
        required: ["id", "favorite"],
      },
    },
    {
      name: "voice_make",
      description: "Speak one approved passage (up to 5,000 characters) with ElevenLabs v4 and save to the Media Library. Voice is a name or id (use voice_list to show options and links first), default last used. Pass optional tts_text when pronunciation needs phonetic respelling while keeping canonical display/caption spelling in text. For long scripts use voice_plan first.",
      inputSchema: {
        type: "object",
        properties: {
          text: str,
          tts_text: { type: "string", description: "Optional pronunciation override sent to ElevenLabs instead of text; canonical spelling in text is kept for titles and aligned captions/SRT." },
          voice: str, name: str,
          timestamps: { type: "boolean", description: "Request word timings with the recording. Confirm availability with media_get." },
          retake: { type: "boolean", description: "Approve spending credits for a new read of this one passage, replacing its reuse link. Keeps the old media." },
          reuse: { type: "boolean", description: "Resume an identical saved take in this workspace, including its direction and neighbouring words. Set on the first request and each retry." },
          previous_text: { type: "string", description: "Spoken words immediately before this take, for continuity." },
          next_text: { type: "string", description: "Spoken words immediately after this take, for continuity." },
          clone_strength: cloneStrength,
          stability: { type: "number", minimum: VOICE_LIMITS.stability[0], maximum: VOICE_LIMITS.stability[1], description: "Lower for more variation, higher for steadier delivery." },
        },
        required: ["text"],
      },
    },
  ],
  handlers: {
    editor_stop: async (a, ctx) => {
      const path = editPathOf(a);
      const stopped = jobsOf(await ctx.json(path)).filter(going).length;
      const e = await ctx.json(`${path}/stop`, "POST");
      return { ...pick(e, ["id", "name"]), stopped, note: stopped ? "editor_retry runs the stopped steps again." : "Nothing was running.", link: linkOf(ctx, e) };
    },
    editor_retry: async (a, ctx) => {
      const path = editPathOf(a);
      const jobs = jobsOf(await ctx.json(path));
      // the route leaves a step that did not fail as it is and says nothing: refused here, in words
      const one = a.job == null ? undefined : jobs.find((j) => j.id === Number(a.job));
      if (a.job != null && !one) throw new ToolError("This edit has no step with that id: editor_get lists them.");
      if (one && !failed(one)) throw new ToolError(`That step is ${String(one.state)}: only one that failed, was stopped or needs setup runs again.`);
      const ids = (one ? [one] : jobs.filter(failed)).map((j) => j.id);
      if (!ids.length) throw new ToolError("No step of this edit failed: editor_run runs it again from a step.");
      let e: Args = {};
      for (const id of ids) e = await ctx.json(`${path}/jobs/${String(id)}/retry`, "POST");
      return { ...pick(e, ["id", "name"]), retried: jobsOf(e).filter((j) => ids.includes(j.id)).map((j) => pick(j, ["id", "kind", "variant", "state"])), link: linkOf(ctx, e) };
    },
    editor_update: async (a, ctx) => {
      const path = editPathOf(a);
      if (a.steps != null && (a.add_steps != null || a.remove_steps != null)) {
        throw new ToolError("Give either steps (full list) or add_steps/remove_steps, not both.");
      }
      const sent = (Object.keys(FIELDS) as (keyof typeof FIELDS)[]).filter((k) => a[k] != null);
      const hasStepDelta = a.add_steps != null || a.remove_steps != null;
      if (!sent.length && !hasStepDelta) {
        throw new ToolError(`Nothing to change: give ${[...Object.keys(FIELDS), "add_steps", "remove_steps"].join(", ").replace(/, remove_steps$/, " or remove_steps")}.`);
      }
      const before = await ctx.json(path);
      const body: Args = Object.fromEntries(sent.map((k) => [FIELDS[k], a[k]]));
      if (a.broll_folder != null && /^(none)?$/i.test(String(a.broll_folder).trim())) body.brollCollectionId = null;
      if (a.animation_style != null) body.animation = await resolveAnimation(ctx, a.animation_style);
      if (typeof a.intro === "string") body.intro = /^(none)?$/i.test(a.intro.trim()) ? null : { source: a.intro.trim() };
      const stepDefs = (before.stepDefs as Args[] | undefined) ?? [];
      if (a.flags != null) {
        // the route drops a flag it does not know and says nothing: refused here, with the ones there are
        const defs = (before.flagDefs as Args[] | undefined) ?? [];
        const given = a.flags && typeof a.flags === "object" && !Array.isArray(a.flags) ? (a.flags as Args) : {};
        const wrong = Object.keys(given).filter((id) => !defs.some((d) => d.id === id) || typeof given[id] !== "boolean");
        if (!defs.length) {
          throw new ToolError(
            stepDefs.length
              ? `This edit has no flags. Post-processing steps use steps: ${stepDefs.map((s) => `${String(s.id)} (${String(s.title)})`).join(", ")}.`
              : "This edit has no flags.",
          );
        }
        if (wrong.length || !Object.keys(given).length) throw new ToolError(`flags is {id: true or false}. This edit's flags: ${defs.map((d) => `${String(d.id)} (${String(d.label)})`).join(", ")}.`);
      }
      const findStep = (raw: string) => {
        const q = raw.trim().toLowerCase();
        return stepDefs.find((s) => String(s.id).toLowerCase() === q || String(s.title).toLowerCase() === q);
      };
      const currentSteps = ((before.steps as Args[] | undefined) ?? []).map((s) => ({
        id: String(s.id),
        values:
          s.values && typeof s.values === "object" && !Array.isArray(s.values)
            ? (Object.fromEntries(Object.entries(s.values as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>)
            : {},
      }));
      const currentByLower = new Map(currentSteps.map((s) => [s.id.toLowerCase(), s.id]));
      const unknownStepError = (unknown: string[]) =>
        new ToolError(
          stepDefs.length
            ? `Unknown step: ${unknown.join(", ")}. Available steps: ${stepDefs.map((s) => `${String(s.id)} (${String(s.title)})`).join(", ")}.`
            : "No post-processing steps are turned on yet (on this server or on a paired computer): turn the step on in Settings → AI Editor on the Mac first.",
        );
      const parseStepList = (list: unknown, fieldName: string): { id: string; values: Record<string, string>; hasValues: boolean }[] => {
        if (!Array.isArray(list)) throw new ToolError(`${fieldName} is a list of step ids or {id, values?} objects.`);
        const out: { id: string; values: Record<string, string>; hasValues: boolean }[] = [];
        const unknown: string[] = [];
        const seen = new Set<string>();
        for (const item of list as unknown[]) {
          const rawId = typeof item === "string" ? item.trim() : item && typeof item === "object" && !Array.isArray(item) && typeof (item as Args).id === "string" ? String((item as Args).id).trim() : "";
          if (!rawId) throw new ToolError("Each step must be a step id string or {id, values?}.");
          const def = findStep(rawId);
          const curId = currentByLower.get(rawId.toLowerCase());
          const id = def ? String(def.id) : (curId ?? rawId);
          if (!def && !curId) {
            unknown.push(rawId);
            continue;
          }
          if (seen.has(id)) continue;
          seen.add(id);
          const hasValues = !!(item && typeof item === "object" && !Array.isArray(item) && (item as Args).values && typeof (item as Args).values === "object" && !Array.isArray((item as Args).values));
          const rawVals = hasValues ? ((item as Args).values as Record<string, unknown>) : {};
          const values = Object.fromEntries(Object.entries(rawVals).filter(([, v]) => typeof v === "string")) as Record<string, string>;
          out.push({ id, values, hasValues });
        }
        if (unknown.length) throw unknownStepError(unknown);
        return out;
      };
      if (a.steps != null) {
        body.steps = parseStepList(a.steps, "steps").map(({ id, values }) => ({ id, values }));
      } else if (hasStepDelta) {
        if (a.remove_steps != null) {
          if (!Array.isArray(a.remove_steps)) throw new ToolError("remove_steps is a list of step ids.");
          const removeIds: string[] = [];
          const seen = new Set<string>();
          const unknown: string[] = [];
          for (const raw of a.remove_steps as unknown[]) {
            if (typeof raw !== "string" || !raw.trim()) throw new ToolError("Each entry in remove_steps must be a step id string.");
            const trimmed = raw.trim();
            const def = findStep(trimmed);
            const cur = currentSteps.find((s) => s.id.toLowerCase() === trimmed.toLowerCase());
            const id = def ? String(def.id) : cur?.id;
            if (!id) {
              unknown.push(trimmed);
              continue;
            }
            if (!seen.has(id)) {
              seen.add(id);
              removeIds.push(id);
            }
          }
          if (unknown.length) throw unknownStepError(unknown);
          body.removeSteps = removeIds;
        }
        if (a.add_steps != null) {
          const additions = parseStepList(a.add_steps, "add_steps");
          body.addSteps = additions.map(({ id, values, hasValues }) => (hasValues ? { id, values } : { id }));
        }
        if (!sent.includes("steps")) sent.push("steps");
      }
      const staged = a.render === false;
      if (staged) body.render = false;
      const e = await ctx.json(path, "PATCH", body);
      // what the route kept, not what was sent: it clamps versions and leaves out an empty name or a wrong type
      const animOf = (o: Args) => (o.animation === null ? null : (o.animation ?? (o.style as Args | undefined)?.animation ?? null));
      const field = (k: keyof typeof FIELDS) => (k === "add_sources" ? "sources" : FIELDS[k]);
      const valOf = (o: Args, k: keyof typeof FIELDS) => (k === "steps" ? (o.steps ?? []) : k === "animation_style" ? animOf(o) : o[field(k)]);
      const changed = sent.filter((k) => JSON.stringify(valOf(before, k)) !== JSON.stringify(valOf(e, k)));
      const cut = ((e.drafts as unknown[] | undefined) ?? []).length > 0;
      // new footage is read by analyze: in a run that already read the edit's footage it is not, so that run is followed by one from analyze
      const from = changed.includes("add_sources")
        ? "analyze"
        : changed.some((k) => ["brief", "script", "versions", "target_s"].includes(k))
          ? "script"
          : changed.includes("intro")
            ? "draft"
            : changed.includes("broll_folder")
              ? "broll"
              : "";
      const readWithout = !cut && from === "analyze" && jobsOf(e).some((j) => j.kind === "analyze" && j.state !== "queued");
      const postQueued = !staged && changed.includes("steps") && !from && jobsOf(e).some((j) => (j.kind === "post" || j.kind === "cards") && going(j));
      const cardsQueued = !staged && changed.includes("animation_style") && !from && !postQueued && jobsOf(e).some((j) => j.kind === "cards" && going(j));
      return {
        ...pick(e, ["id", "name"]),
        changed,
        ...(staged && changed.length ? { staged: true } : {}),
        ...(postQueued || cardsQueued ? { queued: true } : {}),
        ...(sent.includes("versions") ? { versions: e.versions } : {}),
        ...(sent.includes("target_s") ? { target_s: e.targetS } : {}),
        ...(sent.includes("broll_folder") ? { broll_folder: e.brollCollectionId ?? "none" } : {}),
        ...(sent.includes("animation_style") ? { animation_style: animOf(e) ?? "none" } : {}),
        ...(sent.includes("flags") ? { flags: e.flags } : {}),
        ...(sent.includes("steps") ? { steps: e.steps } : {}),
        ...(!changed.length
          ? { note: "Nothing changed: it was so already, or the value could not be used (a name can't be empty)." }
          : staged && cut && !from && (changed.includes("steps") || changed.includes("animation_style"))
            ? { note: "Staged without rendering yet. Stage any remaining edits/cards/SFX, then call editor_render once." }
            : cut && from
              ? {
                  note:
                    from === "broll"
                      ? "The drafts are as they were: editor_run from broll updates B-roll (and cards) while keeping the speaker cut intact."
                      : from === "script" && (changed.includes("broll_folder") || changed.includes("animation_style"))
                        ? "The drafts are as they were: editor_run from broll updates B-roll (and cards) while keeping the existing V1 speaker cut intact; only use editor_run from script if you want to recut V1 from scratch."
                        : `The drafts are as they were: editor_run from ${from} cuts them again with this.`,
                }
              : postQueued
                ? { note: "Post-processing is queued for the existing drafts and will update Review once finished (runs on the computer that has the step and original files). End your reply rather than waiting or polling — the chat reports when it finishes." }
                : cardsQueued
                  ? { note: "Animated cards are queued for the existing drafts and will update Review once finished. End your reply rather than waiting or polling — the chat reports when it finishes." }
                  : readWithout
                    ? { note: "The run under way started without this footage: wait for the chat to report it finished, then call editor_run from analyze to cut it in." }
                    : {}),
        link: linkOf(ctx, e),
      };
    },
    editor_delete: async (a, ctx) => {
      const path = editPathOf(a);
      const e = await ctx.json(path);
      await ctx.sure(`Move the edit "${String(e.name)}" to the trash?${jobsOf(e).some(going) ? " It is still running and will stop." : ""}`);
      await ctx.json(path, "DELETE");
      return { ...pick(e, ["id", "name"]), trashed: true };
    },
    editor_feedback: async (a, ctx) => {
      const path = editPathOf(a);
      const text = typeof a.text === "string" ? a.text : "";
      if (!text.trim()) throw new ToolError("Give text: what the user said about the cut, word for word.");
      const e = await ctx.json(`${path}/feedback`, "POST", { text, rebuild: false });
      return {
        ...pick(e, ["id", "name"]),
        kept: ((e.feedback as unknown[] | undefined) ?? []).length,
        queued: e.queued === true,
        note: "Kept with the edit. No version was made: patch the last one with editor_patch to do what the notes ask, or editor_rebuild to start over.",
        link: linkOf(ctx, e),
      };
    },
    editor_cut: async (a, ctx) => {
      const path = editPathOf(a);
      const e = await ctx.json(path);
      const draft = aliasStr(a, "draft", "version", "variant") ?? String(a.draft ?? "");
      const p = (e.previews as Record<string, { assetId: string; n: number }> | undefined)?.[draft];
      if (!p) throw new ToolError(`${draft ? `The draft ${draft}` : "That draft"} has no preview in Review yet: editor_get says where each draft's preview is.`);
      const view = await ctx.json<TimelineView>(`/api/review/assets/${p.assetId}/v/${p.n}/timeline`);
      const items = view.tracks.flatMap((t) => t.items);
      if (a.edits == null) {
        return {
          ...pick(e, ["id", "name"]),
          draft,
          version: p.n,
          fps: view.fps,
          clips: items.map((i) => ({ key: i.key, at: clock(i.rec / view.fps), frames: i.len, label: i.label, ...(i.detail ? { from: i.detail } : {}), more: [i.before ?? 0, i.after ?? 0] })),
          words: view.words.map((w) => [w.t, w.rs, w.re]),
          how: HOW_TO_CUT,
          link: `${ctx.origin}/review/${p.assetId}?v=${p.n}`,
        };
      }
      const edits = cutEditsOf(a.edits, items);
      const sources = Array.isArray(a.sources) ? [...new Set(a.sources.map(String).filter(Boolean))] : [];
      const render = a.render !== false;
      const made = await ctx.json(`${path}/drafts/${encodeURIComponent(draft)}/cut`, "POST", {
        asset: p.assetId,
        n: p.n,
        edits,
        ...(sources.length ? { sources } : {}),
        ...(!render ? { render: false } : {}),
      });
      // the cut as it now stands, so the AI can check what its edits made (a clip that went with frames taken out is not in it)
      const tl = (await ctx.json<Draft>(`${path}/drafts/${encodeURIComponent(draft)}`)).timeline;
      const now = Object.entries(tl.tracks).flatMap(([track, t]) => t.items.map((i) => ({ track, at: clock(i.rec / tl.fps), frames: i.len, from: tl.sources[i.src]?.name ?? i.src })));
      return {
        ...pick(made, ["id", "name"]),
        draft,
        from_version: p.n,
        edits: edits.length,
        now,
        ...(!render ? { staged: true } : {}),
        note: !render
          ? "Changes staged without rendering; call editor_render when ready."
          : "Its next version is being made from these edits and will be filed in Review. The chat reports when it is ready — end your reply rather than waiting or polling.",
        link: `${ctx.origin}/review/${p.assetId}`,
      };
    },
    editor_timeline: async (a, ctx) => {
      const sources = Array.isArray(a.sources) ? a.sources.map(String) : undefined;
      const made = await ctx.json("/api/editor/empty", "POST", { ...(a.name ? { name: String(a.name) } : {}), ...(sources?.length ? { sources } : {}), ...(a.shape ? { shape: String(a.shape) } : {}) });
      const id = String(made.id);
      const draft = String(made.draft ?? "v1");
      return {
        id,
        draft,
        ...(typeof made.placed === "number" ? { placed: made.placed } : {}),
        ...(typeof made.skipped === "number" && made.skipped > 0 ? { skipped: made.skipped } : {}),
        link: `${ctx.origin}/editor/${id}/${draft}`,
      };
    },
    voice_favorite: async (a, ctx) => ctx.json("/api/editor/voice/favorite", "POST", pick(a, ["id", "name", "favorite", "notes", "stability", "clone_strength"])),
    voice_list: async (a, ctx) => {
      const q = new URLSearchParams();
      if (a.favorites === true) q.set("favorites", "1");
      for (const k of ["search", "accent", "gender", "language"] as const) {
        if (typeof a[k] === "string" && a[k].trim()) q.set(k, a[k].trim());
      }
      if (a.page !== undefined) {
        if (typeof a.page !== "number" || !Number.isSafeInteger(a.page) || a.page < 0) throw new ToolError("Give a whole page number starting at 0.");
        q.set("page", String(a.page));
      }
      const v = await ctx.json(`/api/editor/voice${q.size ? `?${q}` : ""}`);
      return {
        voices: v.voices,
        ...(v.favorites ? { favorites: v.favorites } : {}),
        last: v.last ?? null,
        library_url: v.libraryUrl,
        ...(v.nextPage !== undefined ? { next_page: v.nextPage } : {}),
        ...(v.notice ? { notice: v.notice } : {}),
        next: "Present the voice options with their preview audio and ElevenLabs links so the user can pick one before calling voice_make.",
      };
    },
    voice_prepare: async (a, ctx) => ctx.json("/api/editor/voice/prepare", "POST", pick(a, ["version_ids"])),
    voice_plan: async (a) => {
      if (typeof a.text !== "string" || !a.text.trim()) throw new ToolError("Give the spoken script as text.");
      const settings = pick(a, ["stability", "clone_strength"]);
      const invalid = directionError(settings);
      if (invalid) throw new ToolError(invalid);
      const takes = voicePlan(a.text, a.audition === true);
      if (a.part !== undefined) {
        if (typeof a.part !== "number" || !Number.isInteger(a.part) || !takes[a.part - 1]) throw new ToolError(`Choose a part from 1 to ${takes.length}.`);
        return { part: a.part, take: { ...takes[a.part - 1], ...settings }, warnings: voiceWarnings(a.text) };
      }
      return {
        warnings: voiceWarnings(a.text),
        ...settings,
        parts: takes.map(({ text }, i) => ({ part: i + 1, characters: text.length, opening: text.slice(0, 65), ending: text.slice(-65) })),
        next: "Review the words, pronunciation, pace and emphasis. Use voice_list to show voice options and ElevenLabs links if no voice is chosen yet. With permission, test a short passage using voice_make. Pass part and the same audition setting and text to voice_plan for the exact take and its context.",
      };
    },
    voice_make: async (a, ctx) => {
      if (!a.text) throw new ToolError("Give text: what the voice says.");
      const v = await ctx.json("/api/editor/voice", "POST", pick(a, ["text", "tts_text", "voice", "name", "reuse", "retake", "timestamps", "stability", "clone_strength", "previous_text", "next_text"]));
      // Upload none and their computer offline: it goes into the Media Library once that computer is back, as use_file's
      // save does; its card runs until then (library-save.ts ends it)
      if (v.waiting) return { said: v.waiting, save: v.save, note: "Not saved yet: say the line. There is no version_id to make a video from until it is in the library." };
      return {
        version_id: v.versionId,
        ...(v.reused ? { reused: true } : {}),
        name: v.name,
        voice: (v.voice as Args).name,
        voice_id: (v.voice as Args).id,
        ...pick(a, ["stability", "clone_strength"]),
        link: `${ctx.origin}/library?library=${String(v.libraryId)}&asset=${String(v.assetId)}`,
        next: "Use voice_check on the ordered version_ids. For automatic B-roll pass them in order to editor_create with the full spoken script. For a directed cut, place them on A1 with timeline_compose.",
      };
    },
    ...editorStyleTools.handlers,
  },
  steps: {
    editor_stop: "Stopping the edit",
    editor_retry: "Running the failed step again",
    editor_update: "Updating the edit",
    // in the dock this call only asks: the edit goes on Yes
    editor_delete: "Asking before the edit goes to the trash",
    editor_feedback: "Keeping the notes on the cut",
    editor_cut: "Working on the cut's timeline",
    editor_timeline: "Making a timeline",
    voice_list: "Listing voices",
    voice_favorite: "Updating voice favorites",
    voice_prepare: "Preparing audio waveforms",
    voice_plan: "Planning the narration",
    voice_make: "Making the voice",
    ...editorStyleTools.steps,
  },
  // a retry starts work again: its card opens the edit, and ends when the run does (api/editor/ended.ts)
  work: (name, _a, r) =>
    name === "voice_make" && r.save
      ? { card: { id: `library-save:${String(r.save)}`, kind: "link", title: "Media Library", href: "/library", status: "running", detail: String(r.said) } }
      : (name === "editor_retry" || (name === "editor_feedback" && r.queued === true) || (name === "editor_update" && r.queued === true)) && r.id
      ? { card: { id: `edit:${String(r.id)}:${name === "editor_update" ? "update" : "retry"}`, kind: "edit", title: String(r.name ?? "Edit"), href: `/editor/${encodeURIComponent(String(r.id))}`, status: "running", detail: name === "editor_update" ? "Updating the cut" : "The Editor is working on it" } }
      // a cut made from timeline edits: its card opens the cut in Review, and ends when the new version is filed
      : name === "editor_cut" && r.id && r.from_version && r.staged !== true
        ? { card: { id: `cut:${String(r.id)}:${String(r.draft)}`, kind: "edit", title: String(r.name ?? "Edit"), href: String(r.link ?? "").replace(/^https?:\/\/[^/]+/, ""), status: "running", detail: "Making the next version from the timeline edits" } }
        : null,
};

export { hasStyle } from "./editor-styles";
