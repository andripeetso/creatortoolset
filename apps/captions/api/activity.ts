import { Hono } from "hono";
import type { ActivityAction, ActivityRow, ActivityState, AgentRun } from "../contracts/activity";
import type { AuthVars } from "./auth";
import type { activeExports } from "./exports";
import type { analyzerWork } from "./instagram";
import type { notesWork } from "./clips";
import type { enhancing } from "./enhance";
import type { reviewWork } from "./review";
import type { guidesWork } from "./documents";
import type { captioningWork } from "./captions-job";
import type { knowledgeWork } from "./workshop";
import type { LibraryWork } from "./library/activity";
import { stepCount, waitingLine } from "../contracts/library";
import { WORDS } from "../src/lib/wording";
import type { ServerPlugin } from "./lib/plugin";
import type { SessionUser } from "./users";

// What runs and what waits, for Home's Activity list and the Mac menu bar panel. GET /api/activity returns the app's own
// rows (the Media Library, AI Editor edits, exports, each tool's running work) and then the rows every loaded plug-in adds with its
// `activity(user)` function, so a plug-in shows its work with no Swift code. "working" rows are listed under Running,
// "ready" rows under Waiting on you; a row's href is an app path the window opens.

// The row types live in contracts/activity.ts (Home's list reads them too); plug-ins import them from here.
export type { ActivityAction, ActivityRow, ActivityState, AgentRun } from "../contracts/activity";

export type ActivityFn = (user: SessionUser) => ActivityRow[] | Promise<ActivityRow[]>;

// A Mac menu item a plug-in adds to the Go menu and the menu bar panel's Settings & More (GET /api/activity/menu). `href` is an app path, as for rows.
export interface MenuItem {
  id: string;
  title: string;
  href: string;
}

export type MenuFn = (user: SessionUser) => MenuItem[] | Promise<MenuItem[]>;

// The Mac Go menu's tools (GET /api/activity/tools): the app's own pages by name, in menu order. A tool whose gate the
// account has switched off is left out (admins see all); visitors get none. The window gives the first five a ⌘ key by path.
export interface AppTool {
  id: string;
  title: string;
  href: string;
}

const APP_TOOLS: { id: string; title: string; href: string; gate?: string }[] = [
  { id: "home", title: "Home", href: "/" },
  { id: "workshop", title: "Content Workshop", href: "/workshop", gate: "workshop" },
  { id: "editor", title: "Editor", href: "/editor", gate: "editor" },
  { id: "finals", title: "Finals", href: "/finals", gate: "media" },
  { id: "analyzer", title: "Content Analyzer", href: "/analyzer", gate: "instagram" },
];

/** The Go menu's tools this account may use, in menu order. */
export function appTools(user: SessionUser): AppTool[] {
  if (user.role === "visitor") return [];
  return APP_TOOLS
    .filter((t) => !t.gate || user.role === "admin" || !user.off.includes(t.gate))
    .map(({ id, title, href }) => ({ id, title, href }));
}

const STATES: ActivityState[] = ["working", "ready"];

/** An app path the window can open: starts with one "/" and is not "//" or "/\" (a browser reads those as another host). */
const isAppPath = (href: string) => href.startsWith("/") && !/^\/[\\/]/.test(href);

/** A plug-in whose gate this account has switched off adds nothing, as its own routes refuse it (requireGate). Admins are never refused. */
const gatedOff = (plugin: ServerPlugin, user: SessionUser) =>
  user.role !== "admin" && (plugin.gates?.ids ?? []).some((id) => user.off.includes(id));

/** One plug-in's list for this account: [] when it has none, is gated off for the account, throws or runs past timeoutMs. */
async function fromPlugins<T>(plugins: ServerPlugin[], user: SessionUser, timeoutMs: number,
  pick: (plugin: ServerPlugin) => ((user: SessionUser) => T[] | Promise<T[]>) | undefined): Promise<T[][]> {
  return Promise.all(plugins.map(async (plugin) => {
    const fn = pick(plugin);
    if (!fn || gatedOff(plugin, user)) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), timeoutMs); });
      return await Promise.race([Promise.resolve(fn(user)), timeout]);
    } catch (err) {
      console.warn(`[plug-in] ${plugin.id}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }));
}

const RUNS: AgentRun[] = ["start", "stop", "restart"];

/** A row's buttons the plug-in may show: well-formed, and for a LaunchAgent label the plug-in declared. None left = undefined. */
function cleanActions(plugin: ServerPlugin, actions: unknown): ActivityAction[] | undefined {
  if (!Array.isArray(actions)) return undefined;
  const agents = plugin.launchAgents ?? [];
  const kept = actions.filter((a): a is ActivityAction =>
    !!a && typeof a.id === "string" && typeof a.title === "string" && RUNS.includes(a.run) && agents.includes(a.label));
  return kept.length ? kept : undefined;
}

/**
 * Every plug-in's rows for this account. Visitors get none. A plug-in that throws or runs past `timeoutMs` adds
 * nothing, and its rows that are malformed are dropped, so the pill still answers. Ids gain the plug-in's id as a prefix.
 * A row's buttons that name a LaunchAgent the plug-in did not declare are dropped (the row stays).
 */
export async function pluginActivity(plugins: ServerPlugin[], user: SessionUser, timeoutMs = 3000): Promise<ActivityRow[]> {
  if (user.role === "visitor") return [];
  const out: ActivityRow[] = [];
  const results = await fromPlugins(plugins, user, timeoutMs, (p) => p.activity?.bind(p));
  plugins.forEach((plugin, i) => {
    for (const item of results[i] ?? []) {
      if (!item || typeof item.id !== "string" || typeof item.title !== "string" || typeof item.detail !== "string") continue;
      if (!STATES.includes(item.state) || typeof item.href !== "string" || !isAppPath(item.href)) continue;
      const { id, title, detail, state, href, actions, progress, reason } = item;
      const kept = cleanActions(plugin, actions);
      out.push({
        id: `${plugin.id}:${id}`, title, detail, state, href,
        ...(kept ? { actions: kept } : {}),
        ...(typeof progress === "number" && progress >= 0 && progress <= 1 ? { progress } : {}),
        ...(typeof reason === "string" && reason.trim() ? { reason: reason.slice(0, 300) } : {}),
      });
    }
  });
  return out;
}

/**
 * Every plug-in's Mac menu items for this account (the Go menu and the menu bar panel's Settings & More). Same gating and timeout as the rows; an item
 * needs a title and an app path. Ids gain the plug-in's id as a prefix.
 */
export async function pluginMenu(plugins: ServerPlugin[], user: SessionUser, timeoutMs = 3000): Promise<MenuItem[]> {
  if (user.role === "visitor") return [];
  const out: MenuItem[] = [];
  const results = await fromPlugins(plugins, user, timeoutMs, (p) => p.menu?.bind(p));
  plugins.forEach((plugin, i) => {
    for (const item of results[i] ?? []) {
      if (!item || typeof item.id !== "string" || typeof item.title !== "string" || !item.title.trim()) continue;
      if (typeof item.href !== "string" || !isAppPath(item.href)) continue;
      out.push({ id: `${plugin.id}:${item.id}`, title: item.title, href: item.href });
    }
  });
  return out;
}

/** The app's own background work for one account, as appRows reads it. */
export interface AppWork {
  libraries: LibraryWork[];
  /** the account's edits whose newest step is queued or running */
  edits: { id: string; name: string }[];
  exports: Awaited<ReturnType<typeof activeExports>>;
  /** each tool's own "what runs for this account" (left out = nothing runs there) */
  analyzer?: ReturnType<typeof analyzerWork>;
  notes?: Awaited<ReturnType<typeof notesWork>>;
  enhance?: ReturnType<typeof enhancing>;
  review?: Awaited<ReturnType<typeof reviewWork>>;
  guides?: ReturnType<typeof guidesWork>;
  captioning?: Awaited<ReturnType<typeof captioningWork>>;
  knowledge?: Awaited<ReturnType<typeof knowledgeWork>>;
}

const may = (user: SessionUser, tool: string) => user.role === "admin" || !user.off.includes(tool);

/** One tool's list, or none when its gate is off or reading it fails (said in the log): one tool never hides the others' rows. */
async function soft<T>(on: boolean, read: () => Promise<T[]>): Promise<T[]> {
  if (!on) return [];
  try {
    return await read();
  } catch (err) {
    console.warn(`[activity] ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** Read when asked, so a test of the rows loads none of the tools. Each list is the account's own, whichever screen (or the assistant) started the work. */
async function appWork(user: SessionUser): Promise<AppWork> {
  const [{ libraryWork }, { allEdits, summaryOf }, { activeExports }] = await Promise.all([import("./library/activity"), import("./editor/store"), import("./exports")]);
  // this workspace's work (an old edit is the first brand's; a source for every workspace is in each)
  const here = await (await import("./lib/workspace-scope")).inCurrentWorkspace(user);
  const edits = may(user, "editor")
    ? allEdits().filter((e) => !e.trashedAt && e.createdBy === user.username && (!here || here(e.projectId))).map((e) => summaryOf(e)).filter((e) => e.last?.state === "queued" || e.last?.state === "running")
    : [];
  const u = user.username;
  const [analyzer, notes, enhance, review, guides, captioning, knowledge] = await Promise.all([
    soft(may(user, "instagram"), async () => (await import("./instagram")).analyzerWork(u, here)),
    soft(may(user, "notes"), async () => (await import("./clips")).notesWork(u, here)),
    soft(may(user, "enhance"), async () => (await import("./enhance")).enhancing(u, here)),
    soft(may(user, "review"), async () => (await import("./review")).reviewWork(u)),
    soft(may(user, "guides"), async () => (await import("./documents")).guidesWork(u, here)),
    soft(may(user, "captions"), async () => (await import("./captions-job")).captioningWork(user)),
    soft(may(user, "workshop"), async () => (await (await import("./workshop")).knowledgeWork(u)).filter((k) => !k.projectId || !here || here(k.projectId))),
  ]);
  return { libraries: may(user, "media") ? await libraryWork(user) : [], edits, exports: await activeExports(user), analyzer, notes, enhance, review, guides, captioning, knowledge };
}

/** A running row's Stop: a POST to the tool's own stop route, which ends the work and keeps what it worked on. */
const stopAt = (post: string): Partial<ActivityRow> => ({ choices: [{ label: "Stop", post }] });
const enc = encodeURIComponent;
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const STEP: Record<string, [string, string]> = {
  files: ["file", "files"],
  transcript: ["transcript", "transcripts"],
  describe: ["description", "descriptions"],
  embed: ["search entry", "search entries"],
};

/**
 * The app's own rows. The Media Library: uploads, clips being prepared (a footage folder's clips still to come among
 * them), AI descriptions held back by the plan's limit (running, with the limit as the reason: nothing for the person to
 * do), steps that wait for a key or an AI (waiting on you: a few words, opening the page that gives it), and steps held
 * for one of the person's computers (`mark`: Waiting, unless only the person can unblock them). Then edits
 * with a step queued or running, the other tools' running work (Content Analyzer, Video Notes, Audio Enhancer, Review,
 * Guide Builder, the assistant's captions, Workshop sources being read), then renders.
 */
export function appRows(w: AppWork): ActivityRow[] {
  const rows: ActivityRow[] = [];
  for (const lib of w.libraries) {
    const add = (id: string, detail: string, more: Partial<ActivityRow> = {}) =>
      rows.push({ id: `library:${lib.id}:${id}`, title: "Media Library", detail, state: "working", href: "/library", ...more });
    const up = lib.uploading;
    if (up) add("upload", `Uploading ${count(up.files, "file")} · ${pct(up.received / Math.max(1, up.size))}`, { progress: up.received / Math.max(1, up.size) });
    const p = lib.progress;
    if (p.left > 0) {
      const download = p.lookDownload;
      const look = p.clips === 1 && p.stages?.find((s) => s.kind === "look" && s.now)?.now;
      const progress = download ? download.downloaded / download.bytes : p.share;
      const detail = download
        ? `Downloading ${download.title} for shot descriptions · ${Math.ceil(download.bytes / 1e6)} MB · ${pct(progress)}`
        : look ? `Describing shots in ${look}` : `Preparing ${count(p.clips, "clip")} · ${pct(progress)}`;
      add("prepare", detail, { progress, ...(p.canStop === false ? {} : stopAt(`/api/library/${enc(lib.id)}/stop`)) });
    }
    const ids = new Set<string>();
    for (const x of p.waiting) {
      const [one, many] = STEP[x.step] ?? ["file", "files"];
      const what = `${count(x.count, one, many)} paused`;
      if (x.limit) add("limit", what, { reason: x.missing });
      else if (!x.wait && !x.away && !x.computer) {
        const { text, href } = waitingLine(x);
        add(`key:${x.step}`, text, { state: "ready", href });
      } else {
        // library work held for a computer (api/work/waits.ts): only what the person alone can change waits on them; work a
        // computer has not taken is said in red, the rest (offline, a setting on the computer, not checked) in grey, all working
        const mark = x.wait === "needs" && x.mine ? "computer" : x.wait === "stuck" ? "stuck" : "waits";
        let id = `${mark}:${x.step}${x.device ? `:${x.device}` : ""}`;
        for (let n = 2; ids.has(id); n++) id = `${mark}:${x.step}${x.device ? `:${x.device}` : ""}:${n}`;
        ids.add(id);
        add(id, x.clip ? `Shot descriptions · ${x.clip}` : stepCount(x), {
          state: mark === "computer" ? "ready" : "working",
          href: waitingLine(x).href,
          // a group the status did not classify (an older server, beyond its window) keeps the plain line
          reason: x.reason ?? WORDS.waits.replace(/\.$/, ""),
          mark,
          ...(x.device ? { device: x.device } : {}),
          ...(x.wait === "offline" && x.devices?.length ? { devices: x.devices } : {}),
        });
      }
    }
  }
  for (const e of w.edits) rows.push({ id: `editor:${e.id}`, title: e.name, detail: "Editor", state: "working", href: `/editor/${e.id}`, ...stopAt(`/api/editor/${enc(e.id)}/stop`) });
  // the other tools: the thing worked on, the tool and what it does; how far, when the tool knows and it is not waiting
  const work = (id: string, title: string, tool: string, doing: string, href: string, stop: string, x: { waits?: boolean; progress?: number } = {}) =>
    rows.push({ id, title, detail: `${tool} · ${x.waits ? "queued" : doing}`, state: "working", href, ...(!x.waits && x.progress !== undefined ? { progress: x.progress } : {}), ...stopAt(stop) });
  const ANALYZER = { post: ["reading the post", "/instagram/"], account: ["pulling the account", "/instagram/accounts/"], ideas: ["finding ideas", "/instagram"] } as const;
  for (const a of w.analyzer ?? []) {
    const [doing, page] = ANALYZER[a.kind];
    const stop = a.kind === "ideas" ? "/api/instagram/ideas/stop" : `/api/instagram/${a.kind === "account" ? "accounts/" : ""}${enc(a.id)}/stop`;
    work(`analyzer:${a.kind}:${a.id}`, a.name, "Content Analyzer", doing, a.kind === "ideas" ? page : `${page}${a.id}`, stop, { waits: a.waits });
  }
  for (const n of w.notes ?? []) work(`notes:${n.id}${n.section ? ":section" : ""}`, n.name, "Video Notes", n.section ? "writing a section" : "making the note", `/clips/${n.id}`, `/api/clips/${enc(n.id)}/stop`, n);
  for (const e of w.enhance ?? []) work(`enhance:${e.id}`, e.name, "Audio Enhancer", "enhancing", `/enhance/${e.id}`, `/api/enhance/${enc(e.id)}/cancel`, e);
  for (const r of w.review ?? []) work(`review:${r.id}`, r.name, "Review", "preparing the video", `/review/${r.assetId}`, `/api/review/${enc(r.assetId)}/stop`, r);
  for (const g of w.guides ?? []) work(`guides:${g.id}`, g.name, "Guide Builder", "writing", "/documents", `/api/documents/${enc(g.id)}/stop`);
  // the project list, not the project: it is opened once its captions are in (api/captions-job.ts)
  for (const c of w.captioning ?? []) work(`captions:${c.id}`, c.name, "Caption Studio", "captioning", "/captions?view=projects", `/api/projects/${enc(c.id)}/captioning/stop`);
  for (const k of w.knowledge ?? []) work(`knowledge:${k.id}`, k.name, "Content Workshop", "reading the source", "/workshop", `/api/workshop/sources/${enc(k.id)}/stop`);
  for (const j of w.exports) {
    const running = j.status === "running";
    rows.push({
      id: `export:${j.id}`,
      title: j.filename,
      detail: running ? `Exporting · ${pct(j.progress)}` : "Export · queued",
      state: "working",
      href: j.projectId ? `/captions?project=${encodeURIComponent(j.projectId)}` : "/captions",
      ...(running ? { progress: j.progress } : {}),
      ...stopAt(`/api/exports/${enc(j.id)}/stop`),
    });
  }
  return rows;
}

/**
 * The app's rows for this account, then its keys out of credit (credits.ts); none for visitors, and none (said in the log)
 * when reading them fails. `every` (GET ?every=1, the Activity list): the work of every workspace of the account in one
 * answer, read once per workspace; a row in just one of them says which (`workspace`: the page opens it there). The
 * credit and budget rows are the account's, read once.
 */
async function appActivity(user: SessionUser, every = false): Promise<Array<ActivityRow & { workspace?: string }>> {
  if (user.role === "visitor") return [];
  try {
    const [{ creditRows }, { antigravityRoute }, { budgetRows }, { isAdminActor }] = await Promise.all([import("./credits"), import("./library/timeline"), import("./lib/service-usage"), import("./my-keys")]);
    const budgets = await budgetRows(user.username, user.role === "admin" || isAdminActor(user.username)).catch(() => []);
    const work = async () => appRows(await appWork(user));
    let rows: Array<ActivityRow & { workspace?: string }>;
    if (every) {
      const [{ getWorkspace, workspaceScope }, { everyWorkspace }] = await Promise.all([import("./lib/workshop/workspace"), import("../src/lib/every-workspace")]);
      const ids = (await getWorkspace(user)).projects.map((p) => p.id);
      rows = await everyWorkspace(ids, (id) => (id ? workspaceScope.run({ id }, work) : work()), (r) => r.id);
    } else rows = await work();
    return [...rows, ...creditRows(user.username, !!antigravityRoute(user.username)), ...budgets];
  } catch (err) {
    console.warn(`[activity] ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** GET /api/activity: the app's own rows and then the plug-in rows for the signed-in account (behind the account gate in boot.ts). GET /api/activity/menu: their menu items. GET /api/activity/tools: the Go menu's own tools. */
export function activityApp(plugins: ServerPlugin[]) {
  const app = new Hono<{ Variables: AuthVars }>();
  app.get("/", async (c) => {
    c.header("Cache-Control", "no-store");
    const user = c.get("user");
    const [own, added] = await Promise.all([appActivity(user, !!c.req.query("every")), pluginActivity(plugins, user)]);
    return c.json([...own, ...added]);
  });
  // POST /api/activity/credit/GEMINI_API_KEY/antigravity|without: what happens to the timelines waiting on the Gemini credit
  // of the signed-in account's key (credits.ts chooseCredit, timeline.ts creditWaitsChosen); 404 when none of theirs is out
  app.post("/credit/GEMINI_API_KEY/:choice", async (c) => {
    const choice = c.req.param("choice");
    if (choice !== "antigravity" && choice !== "without") return c.json({ error: "Not found", code: "not_found" }, 404);
    const user = c.get("user");
    const [{ chooseCredit }, timeline, { libraryDb }] = await Promise.all([import("./credits"), import("./library/timeline"), import("./library/db")]);
    if (choice === "antigravity" && !timeline.antigravityRoute(user.username)) return c.json({ error: "Needs Antigravity in Settings → Providers", code: "needs_antigravity" }, 409);
    if (!chooseCredit("GEMINI_API_KEY", user.username, choice)) return c.json({ error: "Not found", code: "not_found" }, 404);
    return c.json({ libraries: timeline.creditWaitsChosen(libraryDb(), user.username, choice) });
  });
  app.get("/menu", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await pluginMenu(plugins, c.get("user")));
  });
  app.get("/tools", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(appTools(c.get("user")));
  });
  return app;
}
