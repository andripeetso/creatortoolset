import path from "node:path";
import { readFile } from "node:fs/promises";
import { env } from "../lib/env";
import { dockSkills } from "../lib/skills";
import { mayChange } from "../users";
import { libraryDb } from "../library/db";
import { libraryChanged, libraryRole, mayWrite } from "../library/access";
import { searchLibrary } from "../library/search";
import {
  atomic,
  bindProjects,
  projectFolder,
  projectRoot,
  recordOrigin,
  requireProject,
  fileSource,
  saveMoment,
  eligibleSource,
  hash,
  type Moment,
  type Origin,
} from "../library/documentary";
import { SOURCE_TASK, sourceKey, destinations, fileAcquisition, linkOf, target, type SourceRequest, type SourceResult } from "../library/source-jobs";
import { libraryWorkspace } from "../work/server-work";
import { dropTask, startTask, taskFor } from "../work/tasks";
import { editRole, ownerOf, readDraft, readEdit } from "../editor/store";
import { currentShots, filmReport } from "../editor/film-credits";
import { revisionNotes } from "../editor/film-revisions";
import { guidance, scriptTool } from "./documentary-script";
import { str, ToolError, type ToolModule, type Args, type ToolContext } from "./types";

const num = { type: "number" },
  flag = { type: "boolean" },
  times = { type: "array", items: num };
const one = (...values: string[]) => ({ type: "string", enum: values });
const actions = [
  "destinations",
  "bind",
  "undo_bind",
  "project",
  "local",
  "search",
  "inspect",
  "acquire",
  "status",
  "retry",
  "cancel",
  "exclude",
  "origin",
  "file",
  "moment",
  "undo",
  "list",
  "credits",
  "changes",
  "script",
  "read_script",
  "take_plan",
  "approve_script",
  "production",
  "record",
];
export const documentaryTools: ToolModule = {
  defs: [
    {
      name: "documentary_sources",
      description:
        "Documentary tools. destinations lists folders. moment stores a line, required action, actual evidence and optional recipe. credits reports the visible cut, narration, unconfirmed details and repeated actions. changes maps timed Review comments (edit, review, n) to a new draft (variant). list searches prior choices including rejected shots. take_plan checks a passage without spending. Script review and paid takes are separate.",
      inputSchema: {
        type: "object",
        properties: {
          action: one(...actions),
          library_id: str,
          group: str,
          name: str,
          project_folder: str,
          category: str,
          computer: str,
          folder: str,
          query: str,
          channel: str,
          provider: one("youtube", "archive", "image", "page"),
          source_id: str,
          url: str,
          file: str,
          format: one("video", "audio", "image"),
          start: num,
          end: num,
          handles: num,
          full: flag,
          passage: str,
          selector: str,
          holds: times,
          job: str,
          version_id: str,
          offset: num,
          parent: str,
          creator: str,
          published: str,
          event: str,
          terms: str,
          credit: str,
          kind: one("own", "archive", "staged", "graphic", "unknown", "page"),
          beat: str,
          candidate: str,
          line: str,
          intent: str,
          action_needed: str,
          edition: str,
          era: str,
          duration: num,
          decision: one("pending", "selected", "rejected", "missing"),
          reason: str,
          evidence: str,
          must_show: { type: "array", items: str, description: "Details the line requires on screen." },
          seen: { type: "array", items: str, description: "Details seen in the whole range. After a trim only timed observations confirm a detail." },
          observations: {
            type: "array", description: "Details seen at specific frames. Give the matching must_show label and local source seconds at. These count as inspections.",
            items: { type: "object", properties: { label: str, at: num }, required: ["label", "at"] },
          },
          recipe: { type: "string", description: "Optional reference to a custom render recipe, its inputs or capture instructions." },
          comment_id: str,
          inspected: times,
          own: flag,
          callback: str,
          edit: str,
          variant: str,
          review: str,
          n: num,
          revision: num,
          text: str,
          performance: str,
          digest: str,
          part: num,
          voice: str,
          tts_text: { type: "string", description: "Optional pronunciation copy for take_plan or record. Keep the approved display spelling in the script. Pass the same copy to reuse the take." },
          retake: flag,
          stability: num,
          clone_strength: { type: "number", minimum: 0, maximum: 1, description: "For v4 Professional Voice Clones. Higher follows the training samples more closely." },
        },
        required: ["action"],
      },
    },
  ],
  handlers: { documentary_sources: run },
  steps: { documentary_sources: "Checking documentary sources" },
};
const string = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
function required(x: unknown, label: string) {
  const value = string(x);
  if (!value) throw new ToolError("Give " + label);
  return value;
}
function originOf(a: Args): Origin {
  const url = string(a.url) ? linkOf(String(a.url)) : undefined;
  const provider = string(a.provider) ?? "local";
  const id = string(a.source_id) ?? (url ? provider + ":" + hash(url) : "local:" + required(a.version_id, "the original version_id"));
  return {
    id,
    url,
    provider,
    kind: (string(a.kind) ?? (provider === "page" ? "page" : "unknown")) as Origin["kind"],
    credit: string(a.credit),
    creator: string(a.creator),
    published: string(a.published),
    event: string(a.event),
    terms: string(a.terms),
    parent: string(a.parent),
  };
}
async function run(a: Args, ctx: ToolContext) {
  const actor = ctx.user.username,
    action = String(a.action);
  const libs = (await ctx.json<{ libraries: { id: string }[] }>("/api/library")).libraries;
  const lib = string(a.library_id) ?? libs[0]?.id;
  if (!lib || !libs.some((l) => l.id === lib) || !libraryRole(actor, lib)) throw new ToolError("Choose your Media Library in this workspace");
  if (!mayChange(ctx.user, "media")) throw new ToolError("This Media Library is read only");
  const d = libraryDb(),
    workspace = libraryWorkspace(lib);
  const project = string(a.project_folder) ?? "",
    version = string(a.version_id);
  const edit = string(a.edit);
  const meta = edit ? readEdit(edit) : null;
  if (edit && (!meta || !(await editRole(actor, meta)) || (meta.projectId ?? "") !== (workspace ?? "")))
    throw new ToolError("Edit not found in this workspace");
  const check = async (id: string) => {
    const r = d
      .prepare(`SELECT a.id FROM assets a JOIN asset_versions v ON v.asset_id=a.id WHERE a.library_id=? AND v.id=? AND ${eligibleSource()}`)
      .get(lib, id);
    if (!r || !(await mayWrite(actor, lib, String(r.id), id))) throw new ToolError("Choose an eligible original");
  };
  if (version) await check(version);
  const change = <T>(fn: () => T) => {
    const result = atomic(d, fn);
    libraryChanged(lib);
    return result;
  };
  if (action === "destinations")
    return {
      library_id: lib,
      group: projectRoot(d, lib),
      computers: await destinations(actor, lib),
      folders: d.prepare("SELECT id,name,parent_id,kind,query FROM collections WHERE library_id=? ORDER BY name").all(lib),
      read_this_turn: guidance(ctx),
      enabled_skills: (await dockSkills(actor, workspace)).map((s) => s.name),
      next: [
        "Call editor_guide with format documentary, history=true and matching skills by name. Its context shows the workspace, revisions and actual text retrieved. In chat, read_this_turn also records guide calls.",
        "Bind the chosen top-level group ID once. Use project with name for a project_folder ID. Use an existing category ID from this list.",
        "Save script with complete text and separate performance. Return its revision and digest for review. approve_script, production and record require separate consent. Pass revision and digest every time.",
        "Run local with query, then search YouTube or archive with query and computer for gaps. Use status with job. Exclude known published copies by source_id.",
        "Use inspect then acquire with provider, source_id, url, computer, folder, project_folder, category, start and end in original seconds. Use full only after explaining a longer transfer. Verify samples after acquisition.",
        "Use origin for local versions. Use moment with beat, candidate, line, action_needed, duration, decision, edit, version_id, evidence and local start, end, inspected seconds. Use list before replacing a revision. Label staged sources. Record missing actions without a version.",
        "Use credits with edit and variant on the draft or review and n after filing. Recut repeated sequences, check joins, open issues and exact playback before delivery.",
      ],
    };
  if (action === "bind" || action === "undo_bind")
    return { group: change(() => bindProjects(d, lib, actor, required(a.group, "the chosen group ID"), action === "undo_bind")) };
  if (action === "project") return { project_folder: change(() => projectFolder(d, lib, actor, required(a.name, "a project name"))) };
  if (action === "local") {
    const hits = searchLibrary(lib, required(a.query, "search terms"), 50, [{ sql: eligibleSource(), params: [] }]);
    const visible = [];
    for (const x of hits)
      if (await mayWrite(actor, lib, x.asset.id, x.asset.versionId))
        visible.push({ version_id: x.asset.versionId, title: x.asset.title, seconds: x.seconds, snippet: x.snippet });
    return { hits: visible, next: "Verify the action with media_look. Search by provider for missing coverage." };
  }
  if (action === "changes" || (action === "credits" && a.review)) {
    if (!meta || !edit || !a.review || !Number.isInteger(a.n)) throw new ToolError("Give edit, review and the current Review version number n.");
    const review = String(a.review);
    const view = await ctx.json<{
      asset: { versions: { n: number; versionId?: string }[] };
      comments: { id: string; version: number; t?: number; tEnd?: number; resolved?: boolean }[];
    }>("/api/review/assets/" + encodeURIComponent(review) + "?quiet=1");
    const versionId = view.asset.versions.find(v => v.n === a.n)?.versionId;
    const row = versionId && d.prepare("SELECT variant,data FROM filed_shots WHERE owner=? AND workspace=? AND edit=? AND version_id=?")
      .get(ownerOf(meta), workspace ?? "", edit, versionId);
    if (!row) throw new ToolError("No shot list for that edit and Review version. Check get_review for a timeline or use its original upload times.");
    const report = JSON.parse(String(row.data));
    if (action === "credits") return report;
    const variant = string(a.variant) ?? String(row.variant);
    const draft = readDraft(edit, variant);
    if (!draft) throw new ToolError("Draft not found");
    const comments = view.comments.filter(c => c.version === a.n && (!a.comment_id || c.id === a.comment_id));
    const current = currentShots(d, draft.timeline, edit);
    return { review, n: a.n, edit, variant, rev: draft.rev, fps: draft.timeline.fps,
      notes: revisionNotes(comments, report.usage, current),
      next: "These are possible matches. Read the notes in get_review and compare rendered frames before resolving." };
  }
  if (action === "credits" && meta && edit) {
    const draft = readDraft(edit, string(a.variant) ?? "v1");
    if (!draft) throw new ToolError("Draft not found");
    return filmReport(d, ownerOf(meta), workspace ?? "", edit, draft.timeline, string(a.variant) ?? "v1");
  }
  if (action === "exclude") {
    const id = required(a.source_id, "the published source ID");
    d.prepare("INSERT OR REPLACE INTO source_blocks VALUES(?,?,?)").run(lib, id, required(a.reason, "the reason"));
    return { excluded: id };
  }
  if (action === "origin" && version) {
    const origin = originOf(a);
    change(() => recordOrigin(d, lib, origin, version, Number(a.offset ?? 0), {}));
    return origin;
  }
  if (action === "file" && version) {
    change(() => fileSource(d, lib, project, required(a.category, "the category ID"), version, actor));
    return { version_id: version, project_folder: project };
  }
  if (action === "list")
    return {
      moments: d
        .prepare("SELECT project,beat,candidate,revision,data FROM film_moments WHERE library_id=? AND (?='' OR project=?)")
        .all(lib, project, project)
        .map((row) => ({ ...row, data: JSON.parse(String(row.data)) as Moment }))
        .filter(row => (!a.decision || row.data.decision === a.decision) && (!version || row.data.version === version) &&
          (!a.query || JSON.stringify(row).toLowerCase().includes(String(a.query).trim().toLowerCase()))),
      jobs: d
        .prepare("SELECT ref,filed,error FROM source_jobs WHERE library_id=? AND actor=?")
        .all(lib, actor)
        .map((j) => ({ ...j, state: taskFor(SOURCE_TASK, String(j.ref))?.state })),
    };
  if (action === "moment" || action === "undo") {
    const labels = (value: unknown) => Array.isArray(value) ? [...new Set(value.map(string).filter((x): x is string => !!x))] : undefined;
    const m: Moment = {
      must_show: labels(a.must_show),
      seen: labels(a.seen),
      observations: a.observations as Moment["observations"],
      recipe: string(a.recipe),
      action: string(a.action_needed) ?? "",
      line: string(a.line) ?? "",
      intent: string(a.intent),
      edition: string(a.edition),
      era: string(a.era),
      duration: Number(a.duration),
      decision: (string(a.decision) ?? "pending") as Moment["decision"],
      reason: string(a.reason),
      version,
      evidence: string(a.evidence),
      start: a.start as number,
      end: a.end as number,
      inspected: a.inspected as number[],
      own: a.own === true,
      edit,
      callback: string(a.callback),
    };
    const beat = required(a.beat, "a beat"),
      candidate = required(a.candidate, "a candidate ID");
    return { revision: change(() => saveMoment(d, lib, project, beat, candidate, m, Number(a.revision ?? 0), action === "undo")) };
  }
  if (["script", "read_script", "take_plan", "approve_script", "record", "production"].includes(action)) return scriptTool(d, lib, project, a, ctx);
  if (!["search", "inspect", "acquire", "status", "retry", "cancel"].includes(action))
    throw new ToolError("Check the action and required edit or version");
  let r: SourceRequest;
  const lookup = (ref: string) => d.prepare("SELECT * FROM source_jobs WHERE ref=? AND library_id=? AND actor=?").get(ref, lib, actor);
  if (["status", "retry", "cancel"].includes(action)) {
    const job = lookup(required(a.job, "the job ID"));
    if (!job) throw new ToolError("Job not found");
    r = JSON.parse(String(job.request));
    if (action === "cancel") {
      dropTask(SOURCE_TASK, r.ref);
      if (!job.result) d.prepare("DELETE FROM source_jobs WHERE ref=?").run(r.ref);
      return { cancelled: !job.result, version_id: job.filed };
    }
  } else {
    const provider = String(a.provider ?? "youtube") as SourceRequest["provider"];
    const format = (a.format ?? (provider === "image" ? "image" : "video")) as SourceRequest["format"];
    const start = Number(a.start ?? 0),
      end = Number(a.end ?? (provider === "page" ? 4 : 0)),
      handles = Number(a.handles ?? (format === "image" || provider === "page" ? 0 : 1));
    if (!Number.isFinite(start + end + handles) || start < 0 || handles < 0 || (action !== "search" && format !== "image" && end <= start))
      throw new ToolError("Give a positive source range");
    const computer = required(a.computer, "the selected computer ID");
    if (!(await destinations(actor, lib)).some((x) => x.computer === computer)) throw new ToolError("Computer not found");
    const origin = action === "search" ? undefined : originOf({ ...a, provider });
    if (origin && d.prepare("SELECT 1 FROM source_blocks WHERE library_id=? AND origin=?").get(lib, origin.id))
      throw new ToolError("Excluded source");
    if (origin && provider === "youtube") {
      if (!/^youtube:[\w-]{11}$/.test(origin.id)) throw new ToolError("Choose a video search result");
      origin.url = "https://www.youtube.com/watch?v=" + origin.id.slice(8);
    }
    let query = string(a.query);
    if (query && /^https?:/i.test(query)) query = linkOf(query);
    if (a.holds !== undefined && (!Array.isArray(a.holds) || a.holds.some((x) => typeof x !== "number" || !Number.isFinite(x) || x < 0)))
      throw new ToolError("Use a duration in seconds for each hold");
    if (origin && provider === "archive" && /^archive:[\w.-]+$/.test(origin.id)) origin.url = "https://archive.org/details/" + origin.id.slice(8);
    if (origin && (provider === "page" || provider === "image") && !origin.url) throw new ToolError("Give the public source URL");
    const request = {
      mode: action as SourceRequest["mode"],
      provider,
      format,
      lib,
      start,
      end,
      handles,
      computer,
      origin,
      query: action === "search" ? query : undefined,
      file: string(a.file),
      channel: string(a.channel),
      full: a.full === true,
      passage: string(a.passage),
      selector: string(a.selector),
      holds: a.holds as number[] | undefined,
      project,
      category: string(a.category),
      folder: string(a.folder),
    };
    r = { ...request, ref: sourceKey(request) };
    if (action === "acquire") {
      requireProject(d, lib, project);
      if (!r.folder || !r.category) throw new ToolError("Choose a destination and category");
      const dest = await target(actor, r, true);
      r.dest = dest.dir;
    }
  }
  const old = lookup(r.ref);
  const task = taskFor(SOURCE_TASK, r.ref);
  if (old?.result) {
    if (action === "acquire" && old.error) throw new ToolError("Retry filing this job first: " + old.ref);
    const result = JSON.parse(String(old.result)) as SourceResult;
    let version = string(old.filed);
    if (result.media && (old.error || !version) && action === "retry") {
      r = JSON.parse(String(old.request));
      version = await fileAcquisition(actor, r, result);
    }
    if (version && action === "acquire" && r.project && r.category) {
      await check(version);
      const stored = d.prepare("SELECT sha256,full_sha256,quick,bytes,state FROM asset_versions WHERE id=?").get(version);
      const media = result.media;
      if (
        !stored ||
        !media ||
        stored.state === "missing" ||
        stored.bytes !== media.size ||
        (![stored.sha256, stored.full_sha256].includes(media.sha256!) && stored.quick !== media.quick)
      )
        throw new ToolError("Check the original file on its computer before reusing it");
      const category = r.category;
      change(() => fileSource(d, lib, r.project!, category, version!, actor));
    }
    if (result.candidates)
      result.candidates = result.candidates.filter(
        (c) => !d.prepare("SELECT 1 FROM source_blocks WHERE library_id=? AND origin=?").get(lib, c.origin.id),
      );
    if (r.origin && d.prepare("SELECT 1 FROM source_blocks WHERE library_id=? AND origin=?").get(lib, r.origin.id))
      throw new ToolError("Excluded source");
    const images = [];
    for (const [i, t] of (result.inspected ?? []).entries()) {
      const jpeg = await readFile(path.join(env.dataDir, "editor", "source-inspections", r.ref, "sample" + i + ".jpg"), "base64").catch(() => null);
      if (jpeg) images.push({ text: "Source at " + t + "s", jpeg, mimeType: "image/jpeg" });
    }
    return {
      job: r.ref,
      state: old.error && action !== "retry" ? "filing_failed" : version || !result.media ? "done" : "filing",
      version_id: version,
      filing_error: action === "retry" ? null : old.error,
      ...result,
      _images: images,
    };
  }
  if (!old || (!task && action !== "status") || (action === "retry" && (task?.state === "failed" || task?.state === "done"))) {
    if (old) r = JSON.parse(String(old.request));
    else d.prepare("INSERT INTO source_jobs(ref,library_id,actor,request) VALUES(?,?,?,?)").run(r.ref, lib, actor, JSON.stringify(r));
    if (action === "retry" && a.full === true && !r.full) {
      r.full = true;
      d.prepare("UPDATE source_jobs SET request=? WHERE ref=?").run(JSON.stringify(r), r.ref);
    }
    try {
      const started = await startTask(SOURCE_TASK, r.ref, actor, workspace, r);
      if (started.state === "done") return { job: r.ref, state: "done", next: "Read status for the verified samples and filing result." };
    } catch (e) {
      const task = taskFor(SOURCE_TASK, r.ref);
      return { job: r.ref, state: task?.state ?? "failed", error: task?.error ?? String(e), next: "Retry this job after correcting the problem." };
    }
  }
  const current = taskFor(SOURCE_TASK, r.ref);
  return {
    job: r.ref,
    state: current?.state,
    progress: current?.line,
    error: current?.error,
    next: "Use status with this job ID. Resume the same job after interruption.",
  };
}
