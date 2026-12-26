import { fileOf, read, write } from "./lib/setup-store";
import { hostname } from "node:os";
import { Hono } from "hono";
import { aiFor, configuredFor } from "./ai-complete";
import { hasTeam, serverKind } from "./lib/env";
import { isOnline, listDevices } from "./lib/devices";
import { connectState } from "./connect/state";
import { joinServer, saveJoin } from "./lib/server-join";
import { readConnectors } from "./lib/connectors/store";
import { publicApifyStatus, readApify } from "./lib/instagram/apify";
import { deviceEmbeds } from "./lib/device-embed";
import { availableEngines } from "./lib/speech";
import { agyProgress, removeAgy } from "./lib/antigravity";
import { accountFolder, addMcp, projectLaunch, connectCli, installCli, localAiView, planOf, setsUp, signIn, updateCli, CLI_IDS, MAC_ONLY, OTHER_AIS } from "./lib/local-ai";
import { pluginsOffIn } from "./lib/plugin-workspaces";
import { getWorkspace, ownedProjects } from "./lib/workshop/workspace";
import { ensureLibrary, mediaReady } from "./library/access";
import { currentWorkspaceId } from "./lib/workspace-scope";
import { hasKey } from "./my-keys";
import { captionsComputer } from "./transcribe";
import { pluginNeeds } from "./lib/plugin";
import {
  apiKeysOf,
  findUser,
  type SessionUser,
} from "./users";
import { viaTunnel, type AuthVars } from "./auth";
import { MY_KEYS } from "../contracts/service-keys";
import { canUpdateProgram, type CliId, type LocalAiView, type SignInResult } from "../contracts/local-ai";
import type { Driver } from "../contracts/providers";
import { firstTask, type FirstBookmark } from "../contracts/first-task";
import { isTool, TOOLS, type Have, type SetupView, type Tool, HOME_TILES, isHomeTile, type HomeTile } from "../contracts/tools";
import { isPlan } from "../contracts/plans";

/**
 * First-run setup and Settings → Setup: the tools a person uses (their own list, apart from Admin → Access), the plan
 * their AI runs on, whether they finished setup, and what they have set up (contracts/tools.ts Have) for the
 * readiness rows. $DATA_DIR/setup/<username>.json; accounts only (a share-link visitor has no setup).
 *
 *   GET  /api/setup  → SetupView
 *   GET  /api/setup/computers → ComputersView  this computer, plus the account's other computers (devices) with online state
 *   PUT  /api/setup  { tools?: Tool[], plan?: PlanId | null, done?: boolean } → SetupView
 *   GET  /api/setup/ai[?fresh=1]       → LocalAiView   the AI CLIs found on this computer (owner only; fresh reads them again)
 *   POST /api/setup/ai/signin  { id }  → SignInResult  starts the tool's own sign-in (the three CLIs, Grok, Meta, Cursor, Antigravity); its browser opens (CT_LOCAL=1)
 *   POST /api/setup/ai/connect { id, device } → ConnectResult connects it as this account's AI after a real check (always 200)
 *   POST /api/setup/ai/mcp     { id }  → McpResult     adds Creator Toolset to it, with one new Full key (CT_LOCAL=1)
 *   POST /api/setup/ai/install { id }  → SignInResult  installs it (the three CLIs, Grok, Meta, Cursor) by the vendor's own route, Antigravity
 *                                                  from Google's pinned release (lib/antigravity.ts), then checks it runs (CT_LOCAL=1)
 *   GET  /api/setup/ai/progress        → { done, total }  Antigravity's download in progress (0 of 0 when none runs)
 *   POST /api/setup/ai/remove          → SignInResult  deletes the Antigravity program it downloaded (the sign-in stays)
 *   POST /api/setup/join { link }      → { ok, server, device } joins another server behind its one-time link (not hosted)
 */

/** What this account has set up, each the way the tool that needs it checks. */
export async function haveFor(user: SessionUser): Promise<Have[]> {
  const u = user.username;
  const have: Have[] = MY_KEYS.filter((k) => hasKey(user, k.env)).map(
    (k) => k.env,
  );
  const workspace = await currentWorkspaceId(user);
  for (const [job, key] of [["notes", "ai"], ["editor", "editorAi"], ["captions", "captionsAi"],
    ["analyzer", "analyzerAi"], ["library", "libraryAi"], ["workshop", "ownAi"]] as const) {
    if (configuredFor(aiFor(user, job, "check", undefined, { workspaceId: workspace }))) have.push(key);
  }
  // transcripts without a key: This Mac's own model, or a speech model on one of the person's computers (lib/speech.ts);
  // the AI Editor takes only Parakeet on a non-Mac computer (availableEngines(..., "editor")), so it tracks its own Have.
  if (availableEngines(user, "transcripts").includes("local")) have.push("deviceTranscripts");
  if (availableEngines(user, "editor").includes("local")) have.push("editorDeviceTranscripts");
  // a speech model the person downloaded to one of their computers that hears their languages (not the server's own
  // small one): the Content Analyzer's road, asked the way it asks (transcribe.ts wavBlock)
  if (captionsComputer(user, undefined, "transcripts")) have.push("computerTranscripts");
  // search by meaning without a key: a person's own server makes its index itself (library/embed.ts embedRoute)
  if (deviceEmbeds()) have.push("deviceSearch");
  if ((await ownedProjects(u)).length) have.push("project");
  if (
    readConnectors(u).accounts.some(
      (a) => a.platform === "instagram" && a.via === "login" && a.projectId === workspace && (!a.loginStatus || a.loginStatus === "connected"),
    )
  )
    have.push("instagram");
  const apify = publicApifyStatus(await readApify(u));
  if (apify.configured && apify.valid !== false) have.push("apify");
  await ensureLibrary(u);
  // the Media Library counts once it is set up (setupAt), not merely made (UNIFIED-PRD 4.8): THIS workspace's library, the
  // one the request works in (11-19: the account's oldest one answered, so a new workspace never showed Home's setup dot)
  if ((await mediaReady(u, await currentWorkspaceId(user))).ready) have.push("library");
  const full = (() => {
    const rec = findUser(u);
    return rec ? apiKeysOf(rec).full : null;
  })();
  if (full?.usedAt && full.usedAt >= (full.at ?? 0)) have.push("mcp");
  return have;
}

async function view(user: SessionUser): Promise<SetupView> {
  const workspace = (await currentWorkspaceId(user)) ?? null;
  const s = read(user.username) ?? {};
  // a plug-in's other way to set up a tool: its row names it, and counts it once this account has it
  const plugged = await pluginNeeds(user);
  return {
    // a saved id the app no longer has (a tool that left it) is left out: the page sends these lists back whole, and
    // a save with an unknown id in it is refused
    tools: s.tools ? s.tools.filter(isTool) : null,
    hidden: (s.hidden ?? []).filter(isHomeTile),
    plan: s.plan ?? null,
    detected: planOf(user.username),
    first: s.first?.[workspace ?? ""] ?? { workspace, revision: 0, task: null },
    done: !!s.done,
    have: [...(await haveFor(user)), ...plugged.have],
    mcpTo: s.mcpTo ?? [],
    ...(plugged.ways.length ? { ways: plugged.ways } : {}),
  };
}

export const setupApp = new Hono<{ Variables: AuthVars }>();

setupApp.use("*", async (c, next) =>
  fileOf(c.get("user").username) && c.get("user").role !== "visitor"
    ? next()
    : c.json({ error: "Sign in with an account to set up" }, 403),
);

setupApp.get("/", async (c) => c.json(await view(c.get("user"))));

// Caption Studio and Editor work independently of Content Workshop. Only expose the
// workspace picker, never Workshop content, when its full workspace route is unavailable.
setupApp.get("/workspace", async (c) => {
  const { currentProjectId, projects } = await getWorkspace(c.get("user"));
  return c.json({
    currentProjectId,
    projects: projects.map(({ id, owner, name, color, createdAt, updatedAt }) =>
      ({ id, owner, name, color, createdAt, updatedAt, audience: "", voice: "", cta: "", notes: "" })),
    pluginsOff: await pluginsOffIn(projects),
  });
});

/**
 * Connect and Agents: this computer (its name, and whether it is on the account through the relay) and the computers
 * that report to this account (devices, with what each one's CLIs report). The relay's account list needs the account
 * token, which this server does not keep, so it is not listed here (the Mac app holds it).
 */
setupApp.get("/computers", async (c) => {
  const u = c.get("user").username;
  const s = connectState();
  const others = listDevices((d) => d.owner === u).map((d) => ({
    id: d.id,
    name: d.name,
    online: isOnline(d.id),
    drivers: d.report?.drivers ?? [],
  }));
  // a hosted server is shared: only its admin sees the machine's own name and address
  const hide = hasTeam() && c.get("user").role !== "admin";
  return c.json({
    here: hide ? { name: "This server", linked: !!s, hostname: null } : { name: s?.name ?? hostname(), linked: !!s, hostname: s?.hostname ?? null },
    others,
  });
});

/** "I already have a server": joins another server behind a one-time link it showed (lib/server-join.ts). */
setupApp.post("/join", async (c) => {
  // the server must not fetch addresses on a member's say-so (it would read what an inside address answers), nor on
  // Cloud at all; a request through a tunnel is refused the same way
  if (!ownComputer(c.get("user")) || viaTunnel(c)) return c.json({ ok: false, message: "Joining a server is done from this computer's own app." }, 403);
  const user = c.get("user");
  const b = (await c.req.json().catch(() => null)) as { link?: unknown } | null;
  const r = await joinServer(b?.link);
  if (!r.ok) return c.json(r, 400);
  saveJoin(user.username, { server: r.server, device: r.device, token: r.token, at: Date.now() });
  return c.json({ ok: true, server: r.server, device: r.device });
});

setupApp.put("/", async (c) => {
  const user = c.get("user");
  const b = (await c.req.json().catch(() => null)) as {
    tools?: unknown;
    hidden?: unknown;
    plan?: unknown;
    first?: FirstBookmark;
    done?: unknown;
  } | null;
  if (!b) return c.json({ error: "Send { tools, hidden, plan, done }" }, 400);
  const workspace = b.first !== undefined ? (await currentWorkspaceId(user)) ?? null : null;
  // Keep the compare and atomic replacement in the same turn, across all windows.
  const next = { ...(read(user.username) ?? {}) };
  if (b.first !== undefined) {
    const key = workspace ?? "";
    const revision = next.first?.[key]?.revision ?? 0;
    if (!b.first || b.first.workspace !== workspace || b.first.revision !== revision)
      return c.json({ error: "The current workspace or project changed. Reopen Home." }, 409);
    const task = firstTask(b.first.task);
    if (b.first.task !== null && !task) return c.json({ error: "Unknown project" }, 400);
    const attempt = b.first.attempt;
    if (attempt !== undefined && (typeof attempt !== "string" || !/^[a-z0-9-]{6,64}$/.test(attempt)))
      return c.json({ error: "Invalid attempt" }, 400);
    next.first = { ...next.first, [key]: { workspace, revision: revision + 1, task, ...(attempt && task ? { attempt, pending: b.first.pending === true || task.kind === "start" } : {}) } };
  }
  if (b.tools !== undefined) {
    if (!Array.isArray(b.tools) || !b.tools.every(isTool))
      return c.json({ error: `tools: some of ${TOOLS.join(", ")}` }, 400);
    // an id the page can't show (view leaves it out, so the page never sends it) stays in the file as it was saved
    next.tools = [...TOOLS.filter((t) => (b.tools as Tool[]).includes(t)), ...(next.tools ?? []).filter((t) => !isTool(t))];
  }
  if (b.hidden !== undefined) {
    if (!Array.isArray(b.hidden) || !b.hidden.every(isHomeTile))
      return c.json({ error: `hidden: some of ${HOME_TILES.join(", ")}` }, 400);
    next.hidden = [...HOME_TILES.filter((t) => (b.hidden as HomeTile[]).includes(t)), ...(next.hidden ?? []).filter((t) => !isHomeTile(t))];
  }
  if (b.plan !== undefined) {
    if (b.plan !== null && !isPlan(b.plan))
      return c.json({ error: "No such plan" }, 400);
    if (b.plan === null) delete next.plan;
    else next.plan = b.plan;
  }
  if (b.done !== undefined) next.done = b.done === true;
  write(user.username, next);
  return c.json(await view(user));
});

/* ---- your AI tool on this Mac (Connect your AI, Settings → Providers) ---- */

/**
 * The AI CLIs on this computer are the owner's: only the owner's own account on This Mac (the Mac app's own server) can
 * see, install or connect them. On a Server the box is not the person's computer: an install there landed on the box. Anyone else's subscription is never run for another account.
 */
const ownComputer = (u: SessionUser): boolean => serverKind() === "mac" && u.role === "admin";
const port = () => Number(process.env.PORT || 3000);
const cliOf = (v: unknown): CliId | null =>
  typeof v === "string" && (CLI_IDS as string[]).includes(v) ? (v as CliId) : null;
const mcpToOf = (u: string): CliId[] => read(u)?.mcpTo ?? [];
/** Connect also takes the other AIs the Mac app runs (local-ai.ts OTHER_AIS); install and sign-in the three CLIs, Grok, Meta and Cursor (VENDOR_AIS). */
const aiOf = (v: unknown): Driver | null => cliOf(v) ?? (typeof v === "string" && Object.keys(OTHER_AIS).includes(v) ? (v as Driver) : null);
const setupAiOf = (v: unknown): Driver | null => cliOf(v) ?? (typeof v === "string" && Object.hasOwn(OTHER_AIS, v) && setsUp(v as Driver) ? (v as Driver) : null);

setupApp.get("/ai", async (c) => {
  const u = c.get("user").username;
  if (!ownComputer(c.get("user"))) return c.json({ local: false, rows: [] } satisfies LocalAiView);
  return c.json(await localAiView(u, mcpToOf(u), c.req.query("fresh") === "1"));
});

setupApp.post("/ai/signin", async (c) => {
  if (!ownComputer(c.get("user"))) return c.json({ ok: false, message: MAC_ONLY }, 403);
  const b = (await c.req.json().catch(() => null)) as { id?: unknown; home?: unknown } | null;
  const id = setupAiOf(b?.id);
  if (!id) return c.json({ error: "Pick an AI this Mac can set up" }, 400);
  const home = b?.home === undefined ? undefined : accountFolder(b.home);
  if (home === null) return c.json({ error: "The account folder must be a folder in your home folder" }, 400);
  return c.json(await signIn(id, home));
});

setupApp.post("/ai/connect", async (c) => {
  if (!ownComputer(c.get("user"))) return c.json({ state: "mac", signedIn: null, answered: null, message: MAC_ONLY });
  const b = (await c.req.json().catch(() => null)) as { id?: unknown; device?: unknown } | null;
  const id = aiOf(b?.id);
  if (!id) return c.json({ error: "Pick Claude Code, Codex or Gemini CLI" }, 400);
  // device: this Mac's own id on this server (the Mac app's page reports it); the check runs through that Mac only
  return c.json(await connectCli(c.get("user").username, id, undefined, typeof b?.device === "string" ? b.device : undefined));
});

setupApp.post("/ai/install", async (c) => {
  if (!ownComputer(c.get("user"))) return c.json({ ok: false, message: MAC_ONLY }, 403);
  const id = setupAiOf(((await c.req.json().catch(() => null)) as { id?: unknown } | null)?.id);
  if (!id) return c.json({ error: "Pick an AI this Mac can set up" }, 400);
  return c.json(await installCli(id));
});

/** Antigravity's download in progress (bytes so far of the total), for the row's line while Install runs; 0 of 0 when none runs. */
setupApp.get("/ai/progress", (c) => {
  if (!ownComputer(c.get("user"))) return c.json({ error: MAC_ONLY }, 403);
  return c.json(agyProgress() ?? { done: 0, total: 0 });
});

/** Deletes the Antigravity program this app downloaded (its sign-in stays). */
setupApp.post("/ai/remove", (c) => {
  if (!ownComputer(c.get("user"))) return c.json({ ok: false, message: MAC_ONLY }, 403);
  removeAgy();
  return c.json({ ok: true } satisfies SignInResult);
});

setupApp.post("/ai/update", async (c) => {
  if (!ownComputer(c.get("user"))) return c.json({ ok: false, message: MAC_ONLY }, 403);
  const id = ((await c.req.json().catch(() => null)) as { id?: unknown } | null)?.id;
  if (!canUpdateProgram(id)) return c.json({ error: "Pick a program this Mac can update" }, 400);
  return c.json(await updateCli(id));
});

/** Optional project launch through an installed connection. No credential or prompt is returned. */
setupApp.get("/ai/project", async c => {
  const user = c.get("user");
  if (!ownComputer(user)) return c.json({ error: MAC_ONLY }, 403);
  const id = cliOf(c.req.query("id"));
  const capture = c.req.query("capture") ?? "off";
  const workspace = await currentWorkspaceId(user);
  if (!id || id === "gemini" || !workspace || !mcpToOf(user.username).includes(id) ||
      (capture !== "links" && capture !== "prompts" && capture !== "off"))
    return c.json({ error: "Pick a workspace and an installed app." }, 400);
  const command = projectLaunch(id, port(), workspace, capture);
  if (!command) return c.json({ error: "Reconnect this app with the latest Creator Toolset." }, 409);
  return c.json({ command, workspace });
});

setupApp.post("/ai/mcp", async (c) => {
  if (!ownComputer(c.get("user"))) return c.json({ ok: false, added: [], failed: [], message: MAC_ONLY }, 403);
  const u = c.get("user").username;
  const id = cliOf(((await c.req.json().catch(() => null)) as { id?: unknown } | null)?.id);
  if (!id) return c.json({ error: "Pick Claude Code or Codex" }, 400);
  const { result, mcpTo } = await addMcp(u, id, mcpToOf(u), port());
  // the targets are kept even when one failed, so the next add (or Try again) rewrites them too
  write(u, { ...(read(u) ?? {}), mcpTo });
  return c.json(result);
});
