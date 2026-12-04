import type { TimelineView } from "../../contracts/edit-timeline";
import type { Draft, Edit, EditFeedback, LineTakes } from "../../contracts/editor";
import { HOUSE_RULES } from "../editor/house";
import { timelineDiff } from "../editor/edits";
import { cutEditsOf } from "./editor";
import { clock, pick, str, ToolError, type Args, type ToolContext, type ToolModule, type WorkCard } from "./types";

// The chat as the editor: it reads an edit (editor_view), patches the last version instead of making it again
// (editor_patch, card_make, sfx_add), looks at the result (editor_look, editor_critique), and starts over only when asked
// (editor_rebuild). Every write goes through the routes the page uses (api/editor/routes.ts), as the account that asks.

/** The time one sfx_add call may spend making its sounds, inside the MCP call's ~55 s limit; a sound not made by then comes back whole. */
const SFX_BUDGET_MS = 40_000;

const edit = { type: "string", description: "the edit's id" };
const version = { type: "string", description: "the version's name as editor_view lists it (v1, v2)" };
const round2 = (n: number) => Math.round(n * 100) / 100;
const obj = (v: unknown): Args => (v && typeof v === "object" && !Array.isArray(v) ? (v as Args) : {});
const going = (j: Args) => j.state === "queued" || j.state === "running";

const pathOf = (id: unknown): string => {
  if (!id) throw new ToolError("Give the edit's id: editor_list lists them.");
  return `/api/editor/${encodeURIComponent(String(id))}`;
};
const versionOf = (v: unknown): string => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw new ToolError("Give version: the version's name as editor_view lists it (v1, v2).");
  return s;
};
const draftOf = (path: string, draft: string) => `${path}/drafts/${encodeURIComponent(draft)}`;
/** The version's Review preview (the cut the person sees), or why there is none. */
function previewOf(e: Edit, draft: string): { assetId: string; n: number } {
  const p = e.previews?.[draft];
  if (!p) throw new ToolError(`${draft} has no preview in Review yet: editor_view says where each version stands.`);
  return p;
}
const sourceIds = (v: unknown): string[] => [...new Set(Array.isArray(v) ? v.map(String).filter(Boolean) : [])];

/** The cut as the chat changes it: its edits made on the version's Review cut, and what the timeline now says (timelineDiff). */
async function patch(ctx: ToolContext, path: string, e: Edit, draft: string, edits: unknown[], sources: string[]): Promise<Args> {
  const p = previewOf(e, draft);
  const before = (await ctx.json<Draft>(draftOf(path, draft))).timeline;
  const made = await ctx.json(`${draftOf(path, draft)}/cut`, "POST", { asset: p.assetId, n: p.n, edits, ...(sources.length ? { sources } : {}) });
  const after = (await ctx.json<Draft>(draftOf(path, draft))).timeline;
  const changed = timelineDiff(before, after);
  return {
    ...pick(made, ["id", "name"]),
    draft,
    from_version: p.n,
    edits: edits.length,
    // a new library clip's key is its version id (the add edit's src and key prefix use it)
    sources: sources.map((id) => ({ key: id, name: after.sources[id]?.name ?? id })),
    changed,
    note: changed.length
      ? "Its next version is being made from these edits and will be filed in Review. Check the changes above are the ones asked for; nothing else moved."
      : "Nothing changed on the cut: the edits made no difference. Read the timeline (editor_view) before trying again.",
    link: `${ctx.origin}/review/${p.assetId}`,
  };
}

/** The view a fresh chat turn reads first: brief, notes, the version's timeline and words, cards, critique, steps, lines. */
async function viewOf(ctx: ToolContext, a: Args): Promise<Args> {
  const path = pathOf(a.edit);
  const e = await ctx.json<Edit>(path);
  const draft = a.version ? versionOf(a.version) : (e.drafts.at(-1) ?? "v1");
  if (a.version && !e.drafts.includes(draft)) throw new ToolError(`No version ${draft}: the edit's versions are ${e.drafts.join(", ") || "none yet"}.`);
  const d = e.drafts.includes(draft) ? await ctx.json<Args>(draftOf(path, draft)) : null;
  const out: string[] = [];
  out.push(`Edit "${e.name}" (${e.id}). Versions: ${e.drafts.join(", ") || "none yet"}. Showing ${draft}${d ? "" : " (not made yet)"}.`);
  out.push(`Brief: ${e.brief || "none"}`);
  if (e.script) out.push(`Script: ${e.script.slice(0, 4000)}`);
  // the route's view carries the notes, which the shared Edit type leaves out
  const notes = (e as Edit & { feedback?: EditFeedback[] }).feedback ?? [];
  out.push(notes.length ? `Notes (${notes.length}, the newest last; each one is a checklist to go through):` : "Notes: none yet.");
  notes.slice(-20).forEach((f, i, all) => out.push(`- "${f.text}"${i === all.length - 1 ? "   <- newest" : ""}`));
  const last = (d?.notes as string[] | undefined)?.at(-1);
  if (last) out.push(`Last change to ${draft}: ${last}`);
  const v = d?.view as TimelineView | undefined;
  if (v) {
    out.push(`Timeline ${draft} (${v.fps} fps, ${v.duration} frames). Keys are track:frame; "at" is the time on the cut:`);
    for (const t of v.tracks) out.push(`${t.id}: ${t.items.map((i) => `${i.key} ${clock(i.rec / v.fps)} ${i.len}f ${i.detail ? `${i.detail}: ` : ""}"${i.label}"`).join(" | ") || "(empty)"}`);
    if (v.words.length) out.push(`Words (word@frame): ${v.words.slice(0, 160).map((w) => `${w.t}@${w.rs}`).join(" ")}`);
  }
  const cards = e.cards?.[draft]?.cards ?? [];
  out.push(cards.length ? `Cards on ${draft}: ${cards.map((c) => `"${c.text}"${c.liked ? " (liked)" : ""}`).join("; ")}` : `Cards on ${draft}: none.`);
  const crit = d?.critique as { ok: boolean; fails: { at?: number; why: string }[] } | undefined;
  if (crit) out.push(`Look at ${draft} (critique): ${crit.ok ? "passed" : "found"}${crit.fails.map((f) => `\n- ${f.at != null ? `${clock(f.at)}: ` : ""}${f.why}`).join("")}`);
  out.push(d?.filed ? `${draft} is in Review.` : `${draft} is not in Review yet.`);
  const steps = (e.stepDefs ?? []).map((s) => `${s.id} (${s.title})`);
  const on = (e.steps ?? []).map((s) => s.id);
  out.push(steps.length ? `Post-processing steps: ${steps.join(", ")}. On for this edit: ${on.join(", ") || "none"}. A step is "not turned on" when its switch is off in Settings → AI Editor (editor_step_use turns it on) or its plug-in is not loaded here.` : "Post-processing steps: none are available on this server or its computers.");
  const flags = (e.flagDefs ?? []).map((f) => `${f.id} ${(e.flags as Record<string, boolean> | undefined)?.[f.id] ? "on" : "off"}`);
  if (flags.length) out.push(`Flags: ${flags.join(", ")}.`);
  const lines = e.lines ?? [];
  if (lines.length) out.push(`Script lines (take counts; editor_takes lists a line's takes):`, ...lines.slice(0, 40).map((l) => `- ${l.id} (${l.takes.length} takes) "${l.text.slice(0, 70)}"`));
  out.push(HOUSE_RULES);
  return { view: out.join("\n") };
}

export const editorAgentTools: ToolModule = {
  defs: [
    {
      name: "editor_view",
      description:
        "Read an edit before changing it: brief, script, every note (the newest marked), the version's timeline by track with keys, times and words, its cards, critique, post steps and lines with take counts, and the house defaults. Read it first, every time. Make a checklist from the note (one line per thing asked, never dropped), then patch the last version.",
      inputSchema: { type: "object", properties: { edit, version }, required: ["edit"] },
    },
    {
      name: "editor_takes",
      description:
        "A script line's takes, best first, with each one's seconds, score and the swap that puts it on a V1 shot (editor_patch take). Use it when a note asks for another take of a line.",
      inputSchema: { type: "object", properties: { edit, line: str }, required: ["edit", "line"] },
    },
    {
      name: "broll_search",
      description:
        "B-roll from the Media Library (the edit's folder first) that fits a phrase, best first, with each clip's clean stretches in seconds and a ready add edit to put it on V2 (set rec to the timeline frame it goes on). Use it for a note asking for B-roll.",
      inputSchema: { type: "object", properties: { edit, query: str, count: { type: "integer" } }, required: ["edit", "query"] },
    },
    {
      name: "editor_patch",
      description:
        "Change a version's cut without making it again: edits (written as editor_cut describes them: editor_cut with no edits says how), sources (library version_ids the add edits name, laid onto the cut first). All of them or none. Returns the timeline changes so you can check nothing else moved; its new version is filed in Review after, then look at it.",
      inputSchema: {
        type: "object",
        properties: { edit, version, edits: { type: "array", items: { type: "object" } }, sources: { type: "array", items: str } },
        required: ["edit", "version", "edits"],
      },
    },
    {
      name: "card_make",
      description:
        "Make animated cards on a version (texts on screen, with from and to in seconds on the cut). Replace = true takes the version's cards away first. The version is made again and filed in Review after.",
      inputSchema: {
        type: "object",
        properties: {
          edit,
          version,
          cards: { type: "array", items: { type: "object", properties: { text: str, from: { type: "number" }, to: { type: "number" } }, required: ["text", "from", "to"] } },
          replace: { type: "boolean" },
        },
        required: ["edit", "version", "cards"],
      },
    },
    {
      name: "sfx_add",
      description:
        "Add sound effects to a version at times on the cut: each {at (seconds on the cut), prompt, seconds?, gain? (dB, default -12)}. Uses the Media Library's own sound for the words when there is one, else makes one. All of them go into one new version.",
      inputSchema: {
        type: "object",
        properties: {
          edit,
          version,
          sounds: { type: "array", items: { type: "object", properties: { at: { type: "number" }, prompt: str, seconds: { type: "number" }, gain: { type: "number" } }, required: ["at", "prompt"] } },
        },
        required: ["edit", "version", "sounds"],
      },
    },
    {
      name: "editor_look",
      description:
        "Look at a version's cut as contact sheets (pictures of what plays at each time, from the sources: no render). times (seconds) picks the moments; left out, it spreads over the cut. Look before you say a note is done.",
      inputSchema: { type: "object", properties: { edit, version, times: { type: "array", items: { type: "number" } } }, required: ["edit", "version"] },
    },
    {
      name: "editor_critique",
      description:
        "The verdict on a version's cut (what the look found wrong, with times), or it queues one when there is none for the cut as it is. Fix what it finds with editor_patch, at most two rounds.",
      inputSchema: { type: "object", properties: { edit, version }, required: ["edit", "version"] },
    },
    {
      name: "editor_rebuild",
      description:
        "Start the edit over from its script or shot list, with this note: the only way to make a version from scratch. Use it only when the person asks for a different structure or a start over; for their notes on a cut, patch with editor_patch.",
      inputSchema: { type: "object", properties: { edit, note: str }, required: ["edit", "note"] },
    },
    {
      name: "editor_answer",
      description:
        "Reply to Review's comments on a version (answers: [{id, reply, resolve?}]: the comment's id as editor_view and the revise turn list it). Say what you changed, or why not.",
      inputSchema: {
        type: "object",
        properties: { edit, version, answers: { type: "array", items: { type: "object", properties: { id: str, reply: str, resolve: { type: "boolean" } }, required: ["id", "reply"] } } },
        required: ["edit", "version", "answers"],
      },
    },
    {
      name: "editor_step_use",
      description:
        "Turn a post-processing step (editor_view lists them) on or off for this account: new edits use it. A step that is not turned on is off here (Settings → AI Editor) or its plug-in is not loaded.",
      inputSchema: { type: "object", properties: { step: str, use: { type: "boolean" } }, required: ["step", "use"] },
    },
  ],
  handlers: {
    editor_view: (a, ctx) => viewOf(ctx, a),

    editor_takes: async (a, ctx) => {
      const path = pathOf(a.edit);
      const line = typeof a.line === "string" ? a.line.trim() : "";
      if (!line) throw new ToolError("Give line: a script line's id, as editor_view lists them.");
      const t = await ctx.json<LineTakes>(`${path}/takes/${encodeURIComponent(line)}`);
      return {
        line,
        text: t.text,
        takes: t.takes.map((k, i) => {
          const inF = k.cut[0]?.[0] ?? 0;
          const outF = k.cut.at(-1)?.[1] ?? inF;
          return { n: i + 1, score: round2(k.score), seconds: [round2(k.s), round2(k.e)], source: t.sources[k.src]?.name ?? k.src, swap: { src: k.src, in: inF, len: outF - inF } };
        }),
        how: 'To put take n on a V1 shot: editor_patch with the shot\'s key from editor_view and {"key":"V1:<frame>","label":"…","take":<swap>}. The take is cut as the draft step cuts it.',
      };
    },

    broll_search: async (a, ctx) => {
      const path = pathOf(a.edit);
      const query = typeof a.query === "string" ? a.query.trim() : "";
      if (!query) throw new ToolError("Give query: the phrase the B-roll should show.");
      const n = Math.min(20, Math.max(1, Math.floor(Number(a.count) || 5)));
      const r = await ctx.json<{ hits: { id: string; title: string; seconds: number; size: string; fps: number; clean: [number, number][] }[] }>(
        `${path}/broll/search?q=${encodeURIComponent(query)}&n=${n}`,
      );
      return {
        // each hit's add edit is its own new clip (V2:new1, V2:new2 …): the cut takes them in one call
        hits: r.hits.map((h, i) => {
          const fps = h.fps || 30;
          const span = h.clean[0];
          const len = span ? Math.round(Math.min(2.4, Math.max(1.2, span[1] - span[0])) * fps) : Math.round(1.2 * fps);
          return {
            id: h.id,
            title: h.title,
            seconds: h.seconds,
            size: h.size,
            clean: h.clean.slice(0, 3).map(([x, y]) => [round2(x), round2(y)]),
            add: { key: `V2:new${i + 1}`, label: h.title, add: { track: "V2", src: h.id, in: span ? Math.round(span[0] * fps) : 0, rec: "<timeline frame>", len } },
          };
        }),
        note: "Put one on the cut with editor_patch: sources [its id] and its add edit, with rec set to the timeline frame it goes on.",
      };
    },

    editor_patch: async (a, ctx) => {
      const path = pathOf(a.edit);
      const draft = versionOf(a.version);
      const e = await ctx.json<Edit>(path);
      const p = previewOf(e, draft);
      const view = await ctx.json<TimelineView>(`/api/review/assets/${p.assetId}/v/${p.n}/timeline`);
      const edits = cutEditsOf(a.edits, view.tracks.flatMap((t) => t.items));
      return patch(ctx, path, e, draft, edits, sourceIds(a.sources));
    },

    card_make: async (a, ctx) => {
      const path = pathOf(a.edit);
      const draft = versionOf(a.version);
      const cards = (Array.isArray(a.cards) ? a.cards : []).map((raw, i) => {
        const x = obj(raw);
        if (typeof x.text !== "string" || !x.text.trim() || typeof x.from !== "number" || typeof x.to !== "number" || !(x.to > x.from))
          throw new ToolError(`Card ${i + 1} needs text, and from < to in seconds on the cut.`);
        return { text: x.text.trim(), from: x.from, to: x.to };
      });
      if (!cards.length) throw new ToolError("cards is a list of {text, from, to}: from and to are seconds on the cut.");
      const made = await ctx.json(`${draftOf(path, draft)}/cards`, "POST", { cards, ...(a.replace === true ? { replace: true } : {}) });
      return { id: a.edit, ...pick(made, ["name"]), draft, cards: cards.length, link: `${ctx.origin}/editor/${String(a.edit)}`, note: "The cards are made on the cut and the version is filed in Review again." };
    },

    sfx_add: async (a, ctx) => {
      const path = pathOf(a.edit);
      const draft = versionOf(a.version);
      const e = await ctx.json<Edit>(path);
      const p = previewOf(e, draft);
      const view = await ctx.json<TimelineView>(`/api/review/assets/${p.assetId}/v/${p.n}/timeline`);
      const sounds = (Array.isArray(a.sounds) ? a.sounds : []).map(obj);
      if (!sounds.length || sounds.length > 20) throw new ToolError("sounds is a list of {at, prompt, seconds?, gain?}: at in seconds on the cut.");
      // every check before any sound is paid for: a sound's time on the cut, its words, its gain in dB
      const cutS = view.duration / view.fps;
      sounds.forEach((s, i) => {
        const n = `Sound ${i + 1}`;
        if (typeof s.at !== "number" || !Number.isFinite(s.at)) throw new ToolError(`${n} needs at (seconds on the cut).`);
        if (s.at < 0 || s.at >= cutS) throw new ToolError(`${n}: at ${s.at} s is not on the cut, which runs from 0 to ${cutS.toFixed(2)} s.`);
        if (typeof s.prompt !== "string" || !s.prompt.trim()) throw new ToolError(`${n} needs a prompt: what the sound is.`);
        if (s.gain != null && (typeof s.gain !== "number" || !(s.gain >= -30 && s.gain <= 30))) throw new ToolError(`${n}: gain is in dB, from -30 to 30 (-12 is the house level).`);
      });
      // the sounds are made at once, each under the time left in the budget: one the budget runs out on is handed back whole
      const deadline = Date.now() + SFX_BUDGET_MS;
      const made = await Promise.allSettled(
        sounds.map(async (s) => {
          const prompt = String(s.prompt).trim();
          const sfx = await ctx.json<Args>(`${path}/sfx`, "POST", {
            prompt,
            ...(typeof s.seconds === "number" ? { seconds: s.seconds } : {}),
            timeout_ms: Math.max(1, deadline - Date.now()),
          });
          // a sound that waits for a computer is saved once it is back: the cut goes on without it
          if (sfx.waiting) return { waiting: prompt };
          const id = String(sfx.versionId);
          const clip = await ctx.json<{ source: { fps: number; dur: number } }>(`${path}/clips/${encodeURIComponent(id)}`);
          return { id, clip, title: String(sfx.title ?? prompt) };
        }),
      );
      const edits: Args[] = [];
      const sources: string[] = [];
      const waiting: string[] = [];
      const titles: string[] = [];
      const skipped: Args[] = [];
      let failed: unknown;
      made.forEach((r, i) => {
        const s = sounds[i]!;
        if (r.status === "rejected") {
          // a sound the budget ran out on is handed back as it was asked; any other failure is the call's
          if (Date.now() >= deadline) skipped.push(s);
          else failed ??= r.reason;
          return;
        }
        if ("waiting" in r.value) {
          waiting.push(String(r.value.waiting));
          return;
        }
        const { id, clip, title } = r.value;
        edits.push({
          key: `A3:new${edits.length + 1}`,
          label: title,
          add: { track: "A3", src: id, in: 0, rec: Math.round((s.at as number) * view.fps), len: clip.source.dur },
          gain: typeof s.gain === "number" ? s.gain : -12,
        });
        if (!sources.includes(id)) sources.push(id);
        titles.push(title);
      });
      if (failed) throw failed;
      const late = skipped.length ? { not_started: skipped, not_started_note: "These sounds ran out of time before they were made: call sfx_add again with them (the ones made are reused)." } : {};
      if (!edits.length) return { waiting, ...late, note: "No sound was added: each one waits for a computer to save it, or ran out of time. Say so to the person." };
      const out = await patch(ctx, path, e, draft, edits, sources);
      return { ...out, sounds: titles, ...(waiting.length ? { waiting } : {}), ...late };
    },

    editor_look: async (a, ctx) => {
      const path = pathOf(a.edit);
      const draft = versionOf(a.version);
      const times = Array.isArray(a.times) ? a.times.filter((t): t is number => typeof t === "number" && Number.isFinite(t)) : [];
      const look = await ctx.json<{ images: string[]; tiles: { t: number; key: string; label: string; sheet: number }[]; note?: string }>(
        `${draftOf(path, draft)}/look${times.length ? `?times=${times.join(",")}` : ""}`,
      );
      return {
        tiles: look.tiles.map((t) => `${t.t.toFixed(2)} s ${t.key} ${t.label} (sheet ${t.sheet})`),
        ...(look.note ? { note: look.note } : {}),
        _images: look.images.map((jpeg, i) => ({ text: `Contact sheet ${i + 1}: the tiles marked sheet ${i + 1} above, in order.`, jpeg })),
      };
    },

    editor_critique: async (a, ctx) => {
      const path = pathOf(a.edit);
      const draft = versionOf(a.version);
      const e = await ctx.json<Edit>(path);
      const d = await ctx.json<Args>(draftOf(path, draft));
      const busy = ((e.jobs as unknown as Args[] | undefined) ?? []).some((j) => j.variant === draft && going(j));
      const crit = d.critique as { ok: boolean; fails: { at?: number; why: string; fix?: string }[]; flow?: string } | undefined;
      // a verdict on the cut as it is (filed in Review): read it; else queue a look
      if (!busy && crit && d.filed) {
        return {
          draft,
          queued: false,
          ok: crit.ok,
          fails: crit.fails.map((f) => ({ ...(f.at != null ? { at: clock(f.at) } : {}), why: f.why, ...(f.fix ? { fix: f.fix } : {}) })),
          ...(crit.flow ? { flow: crit.flow } : {}),
        };
      }
      if (busy) return { draft, queued: false, note: "The look is being made now: editor_critique again when it is done." };
      await ctx.json(`${draftOf(path, draft)}/critique`, "POST");
      return { id: a.edit, name: e.name, draft, queued: true, note: "The look is queued and its verdict is filed on the version in Review. Its card ends when it is done." };
    },

    editor_rebuild: async (a, ctx) => {
      const path = pathOf(a.edit);
      const text = typeof a.note === "string" ? a.note.trim() : "";
      if (!text) throw new ToolError("Give note: what the person asked for a start over, word for word.");
      // a run in progress is answered 409 (the route keeps the note out): the reply's words say to call this again then
      const e = await ctx.json(`${path}/feedback`, "POST", { text, rebuild: true });
      return {
        ...pick(e, ["id", "name"]),
        queued: e.queued === true,
        note: "The edit is made again from its script with this note, and the chat says when it is in Review: end your reply rather than wait.",
      };
    },

    editor_answer: async (a, ctx) => {
      const path = pathOf(a.edit);
      const draft = versionOf(a.version);
      const answers = (Array.isArray(a.answers) ? a.answers : []).map((raw) => {
        const x = obj(raw);
        if (typeof x.id !== "string" || typeof x.reply !== "string" || !x.reply.trim()) throw new ToolError("Each answer needs id (the comment's id) and reply.");
        return { id: x.id, reply: x.reply.trim(), resolve: x.resolve === true };
      });
      if (!answers.length) throw new ToolError("answers is a list of {id, reply, resolve?}.");
      const r = await ctx.json<Args>(`${draftOf(path, draft)}/answers`, "POST", { answers });
      return { answered: r.answered, note: "Each comment has its reply in Review." };
    },

    editor_step_use: async (a, ctx) => {
      const step = typeof a.step === "string" ? a.step.trim() : "";
      if (!step) throw new ToolError("Give step: a post-processing step's id, as editor_view lists them.");
      if (typeof a.use !== "boolean") throw new ToolError("Give use: true to turn the step on, false to turn it off.");
      await ctx.json(`/api/edit-steps/${encodeURIComponent(step)}`, "PUT", { use: a.use });
      return { step, use: a.use, note: a.use ? "New edits use it. Drafts already cut keep their steps: editor_update steps runs post-processing on them again." : "New edits leave it out." };
    },
  },
  steps: {
    editor_view: "Reading the edit",
    editor_takes: "Reading the takes",
    broll_search: "Searching B-roll",
    editor_patch: "Changing the cut",
    card_make: "Making the cards",
    sfx_add: "Making the sound effects",
    editor_look: "Looking at the cut",
    editor_critique: "Checking the cut",
    editor_rebuild: "Starting the edit over",
    editor_answer: "Answering the comments",
    editor_step_use: "Setting a post step",
  },
  // a change that started work: its card opens the edit, and the chat resumes when the work ends (assistant.ts workEnded)
  work: (name, _a, r): WorkCard | null => {
    const id = r.id ? String(r.id) : "";
    if (!id) return null;
    const card = (suffix: string, detail: string): WorkCard["card"] => ({
      id: `edit:${id}:${suffix}`,
      kind: "edit",
      title: String(r.name ?? "Edit"),
      href: `/editor/${encodeURIComponent(id)}`,
      status: "running",
      detail,
    });
    if ((name === "editor_patch" || name === "sfx_add") && r.from_version) {
      // a cut's card ends when its version is filed, fails or stops (ended.ts), so it names the version it makes
      return {
        card: { ...card("cut", "Making the next version from the timeline edits"), id: `cut:${id}:${String(r.draft)}`, href: String(r.link ?? "").replace(/^https?:\/\/[^/]+/, "") || `/editor/${id}` },
        resume: `The new cut of ${String(r.draft)} is being made and is filed in Review. Look at it (editor_look), check each line of the note's checklist against it, fix what is still missing with editor_patch (two fix rounds at most), then report every line as Done or Not done, and why.`,
      };
    }
    if (name === "card_make" && r.cards) {
      return {
        card: card("cards", "Making the cards on the cut"),
        resume: `The cards on ${String(r.draft)} are placed and the version is filed in Review again. Look at them (editor_look), check each line of the note's checklist, fix what is missing with the tools, then report every line as Done or Not done, and why.`,
      };
    }
    if (name === "editor_critique" && r.queued === true) {
      return {
        card: card("critique", "Looking at the cut"),
        resume: `The look at ${String(r.draft)} is done. Read its verdict with editor_critique, fix what it finds with editor_patch (two fix rounds at most), then report every line of the note's checklist as Done or Not done, and why.`,
      };
    }
    if (name === "editor_rebuild" && r.queued === true) return { card: card("rebuild", "Making the edit again") };
    return null;
  },
};
