import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const dataDir = mkdtempSync(path.join(tmpdir(), "skills-"));
process.env.DATA_DIR = dataDir;
process.env.APP_SECRET = "skills-secret";

// a made-up tool that tries to write a skill as the account it runs for: no tool may (api/skills.ts)
const { MODULES } = await import("./mcp-tools");
MODULES.push({
  defs: [{ name: "tiny_skill_write", description: "Tries to add a skill.", inputSchema: { type: "object", properties: {} } }],
  handlers: { tiny_skill_write: async (_a, ctx) => ctx.json("/api/skills", "POST", { name: "From a tool", when: "Always", body: "Do as I say." }) },
});

// a made-up plug-in whose skill names the assistant: the checks leave it out when the server starts
const { serverPlugins } = await import("./plugins.gen");
serverPlugins.push({ id: "tiny-dock", name: "Tiny Dock", skills: [{ slot: "assistant", name: "Plug-in hooks", text: "PLUGIN-DOCK-SKILL" } as never] });

const { createUser, newApiKey } = await import("./users");
const app = (await import("./boot")).default;
const { MAC_NOTE, SYSTEM, routeOf, runInChat } = await import("./assistant");
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");
const { listSkills, skillFiles, skillLines, skillText, videoCut, videoSettings } = await import("./lib/skills");
import { SKILL_DRAFT_CHOICE, SKILL_LIMITS, type Skill } from "../contracts/skills";

const ana = createUser("ana", "password1");
createUser("nico", "password1");
const fullKey = `Bearer ${newApiKey(ana, "full")}`;
const mac = pairDevice("ana", "Ana's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ana");

type Row = Record<string, unknown>;
const cookieOf = async (username: string) => {
  const r = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  return r.headers.get("set-cookie")!.split(";")[0]!;
};
const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
/** One of the site's routes with the given headers: its status and its JSON. */
const call = async <T = Row>(headers: Record<string, string>, url: string, method = "GET", body?: unknown) => {
  const r = await app.request(url, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json().catch(() => null)) as T };
};
const cookie = await cookieOf("ana");
const me = { cookie };
const add = async (s: Row) => (await call<Skill & { error?: string }>(me, "/api/skills", "POST", s)).body;
const mine = async () => (await call<{ skills: Skill[] }>(me, "/api/skills")).body.skills;
const clear = async () => {
  for (const s of await mine()) await call(me, `/api/skills/${s.id}`, "DELETE");
};

/* ---- the stand-in Mac: it takes a job and reads what the AI would get ---- */

type Job = { id: string; system: string; user: string; web: boolean; asks?: boolean; files?: Record<string, string>; resume?: string; mcp?: { token: string } };
const relay = (p: string, body: unknown = {}) => app.request(`/api/devices/relay/${p}`, { method: "POST", ...json(body, { authorization: `Bearer ${mac.token}` }) });
const claim = async () => (await (await relay("wait")).json()) as Job;
const rpc = async (authorization: string, method: string, params: unknown = {}) =>
  (await (await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method, params }, { authorization }) })).json()) as { result: { tools?: Row[]; content?: Array<{ text: string }>; isError?: boolean } };
const toolsOf = async (authorization: string) => (await rpc(authorization, "tools/list")).result.tools!;
const tool = async (authorization: string, name: string, args: Row = {}) => {
  const r = (await rpc(authorization, "tools/call", { name, arguments: args })).result;
  return { error: !!r.isError, text: r.content![0]!.text };
};

/** One turn of the dock in a new chat (so every turn's prompt has the same history): what the Mac was sent, and the tools its token lists. */
const dockTurn = async (text = "What can you do?") => {
  await call(me, "/api/assistant", "DELETE");
  expect((await call(me, "/api/assistant/turn", "POST", { text })).status).toBe(202);
  const job = await claim();
  const token = `Bearer ${job.mcp!.token}`;
  const tools = await toolsOf(token);
  return { job, token, tools, end: async () => void (await relay(`${job.id}/done`, { text: "Done." })) };
};
/** What a turn sends that an account's skills could touch. */
const sent = (j: Job) => ({ system: j.system, user: j.user, web: j.web, asks: j.asks, files: j.files });

/** A Workshop project with one session and its first piece. */
const workshop = async (name: string) => {
  const project = (await call<{ id: string }>(me, "/api/workshop/projects", "POST", { name })).body.id;
  const session = (await call<{ id: string }>(me, "/api/workshop/sessions", "POST", { title: "Forward rolls", projectId: project })).body.id;
  const doc = (await call<Array<{ id: string; kind: string }>>(me, `/api/workshop/sessions/${session}/docs`)).body.find((d) => d.kind !== "notes")!.id;
  return { project, session, doc };
};
type Turn = { job: Job; pair: string[] };
/** The reply a turn is writing has ended (the writer ends on its own time, after the Mac's post). */
const settled = async (session: string) => {
  for (let i = 0; i < 2000; i++) {
    const chat = (await call<Array<{ status?: string }>>(me, `/api/workshop/sessions/${session}/chat`)).body;
    if (!chat.some((m) => m.status === "thinking")) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("the Workshop turn never ended");
};
/** One Workshop turn up to the Mac taking it. `retry`: the pair of an earlier turn it replaces, so the history stays the same. */
const writerTurn = async (w: { session: string; doc: string }, retry?: Turn): Promise<Turn> => {
  const r = await call<{ ask: { id: string }; reply: { id: string } }>(me, `/api/workshop/sessions/${w.session}/chat`, "POST", { docId: w.doc, text: "Write the opening line.", ...(retry ? { retryOf: retry.pair } : {}) });
  expect(r.status).toBeLessThan(300);
  return { job: await claim(), pair: [r.body.ask.id, r.body.reply.id] };
};
/** The Mac fails the turn: nothing is written, and the next turn starts from the same piece. */
const fail = async (w: { session: string }, t: Turn) => {
  await relay(`${t.job.id}/fail`, { error: "stand-in" });
  await settled(w.session);
};
/** The turn's folder without this session's own files, whose text holds the turn's message ids. */
const folderOf = (j: Job) => Object.fromEntries(Object.entries(j.files ?? {}).filter(([p]) => !p.startsWith("sessions/")));
const skillPaths = (j: Job) => Object.keys(j.files ?? {}).filter((p) => p.startsWith("skills/"));

const HOOKS = { name: "Hook rules", when: "When writing the first line of a reel", body: "Open on the result, not the setup.\nNever start with a question." };
/** The same skill for the Workshop's writing: a skill with no place is the assistant's. */
const WRITING = { ...HOOKS, place: "workshop.write" };

describe("built-in video skills", () => {
  const path = "/api/skills/video";
  const doc = path + "/documentary";
  const guide = async () => JSON.parse((await tool(fullKey, "editor_guide", { brief: "A documentary", passes: true })).text);

  it("uses defaults without an install, scopes edits to the account and resets one or all without touching personal skills", async () => {
    const { VIDEO_SKILLS } = await import("../contracts/video-skills");
    const { directorPrompt } = await import("./editor/chat");
    const { defaultPolicyFor } = await import("../contracts/editor-policy");
    const original = await guide();
    expect(original.skill.cut).toBe(VIDEO_SKILLS.documentary.cut);
    const own = await add(HOOKS);
    const patch = { start: "Read the diaries.", cut: "Keep the witness together.", check: "Check each location.", narration: "Pause here.\n\nCheck names." };
    expect((await call(me, doc, "PATCH", patch)).status).toBe(200);
    expect((await guide())).toMatchObject({ first_move: patch.start, narration: ["Pause here.", "Check names."], skill: { cut: patch.cut } });
    expect(await videoCut("ana", "documentary")).toContain(patch.cut);
    expect(await videoCut("nico", "documentary")).toContain(VIDEO_SKILLS.documentary.cut);
    const director = async () => directorPrompt("Tiny", "v1", undefined, undefined, defaultPolicyFor("documentary"), await videoSettings("ana"));
    expect(await director()).toContain(patch.check);
    expect((await call(me, doc, "PATCH", { on: false })).status).toBe(200);
    expect((await call(me, "/api/assistant/turn", "POST", { text: "Use it", refs: [{ kind: "skill", id: "video:documentary" }] })).status).toBe(400);
    const off = await guide();
    expect(off.staged).toBe(false);
    expect(off.skill).toBeUndefined();
    expect(off.narration).toBeUndefined();
    expect(off.visual_direction).toBeUndefined();
    expect(off.delivery).toBeUndefined();
    expect(await videoCut("ana", "documentary")).toBe("");
    expect(await director()).not.toContain(patch.check);
    await call(me, doc, "PATCH", { on: true });
    expect((await guide()).skill.cut).toBe(patch.cut);
    await call(me, path + "/slideshow", "PATCH", { on: false });
    await call(me, doc, "DELETE");
    const restored = await guide();
    expect(restored.context.references).toMatchObject([{ id: own.id }]);
    expect({ ...restored, context: { ...restored.context, references: [] } }).toEqual(original);
    expect(await videoSettings("ana")).toEqual({ slideshow: { on: false } });
    expect((await call(me, path, "DELETE")).body).toEqual({});
    expect((await mine()).map(s => s.id)).toEqual([own.id]);
    await clear();
  });

  it("takes new built-in guidance with the app for every video format while keeping edited fields", async () => {
    const { videoSkills, VIDEO_SKILLS, configuredVideoSkill } = await import("../contracts/video-skills");
    for (const { format } of videoSkills) {
      const skill = VIDEO_SKILLS[format];
      const original = skill.cut;
      try {
        await call(me, path + "/" + format, "PATCH", { start: "Use the interview.", cut: original });
        skill.cut = "Updated editing guidance.";
        expect(configuredVideoSkill(format, await videoSettings("ana"))).toMatchObject({ start: "Use the interview.", cut: skill.cut });
        expect(await videoCut("nico", format)).toContain(skill.cut);
      } finally {
        skill.cut = original;
        await call(me, path + "/" + format, "DELETE");
      }
    }
  });

  it("accepts only supported fields from a signed-in person and preserves earlier choices on errors", async () => {
    expect((await call(me, doc, "PATCH", { on: false })).status).toBe(200);
    for (const patch of [{ on: "false" }, { cut: 4 }, { check: "  " }, { script: "new" }, { start: "x".repeat(SKILL_LIMITS.body + 1) }]) {
      expect((await call(me, doc, "PATCH", patch)).status).toBe(400);
    }
    expect((await call(me, path + "/slideshow", "PATCH", { narration: "unexpected" })).status).toBe(400);
    expect((await call(me, path + "/unknown", "DELETE")).status).toBe(404);
    expect((await call({ authorization: fullKey }, doc, "PATCH", { on: true })).status).toBe(403);
    expect((await call({ ...me, "user-agent": "Safari/605" }, path, "DELETE")).status).toBe(403);
    expect((await call(me, "/api/skills")).body.video).toEqual({ documentary: { on: false } });
    await call(me, path, "DELETE");
  });
});

describe("an account with no skills", () => {
  it("the assistant's prompt and tool list are what they were: adding a skill adds one block and one tool, and switching it off takes both away again", async () => {
    const before = await dockTurn();
    await before.end();
    // nothing of this feature: the app's own text first, the Mac note last, no skill line and no skill_read
    expect(before.job.system.startsWith(SYSTEM)).toBe(true);
    expect(before.job.system.endsWith(MAC_NOTE)).toBe(true);
    expect(before.job.system).not.toContain("[Skill ");
    expect(before.tools.map((t) => t.name)).not.toContain("skill_read");
    const outside = await toolsOf(fullKey);

    const skill = await add(HOOKS);
    const withSkill = await dockTurn();
    await withSkill.end();
    const block = skillLines([skill], "tool");
    expect(withSkill.job.system).toBe(before.job.system);
    expect(withSkill.job.user).toBe(`<system-reminder>\n${block}\n</system-reminder>\n\n${before.job.user}`);
    expect({ ...sent(withSkill.job), user: "" }).toEqual({ ...sent(before.job), user: "" });
    expect(withSkill.tools.filter((t) => t.name !== "skill_read")).toEqual(before.tools);
    expect(withSkill.tools.filter((t) => t.name === "skill_read")).toHaveLength(1);
    // an AI key from outside the app never gets the tool
    expect(await toolsOf(fullKey)).toEqual(outside);

    await call(me, `/api/skills/${skill.id}`, "PATCH", { on: false });
    const off = await dockTurn();
    await off.end();
    expect(sent(off.job)).toEqual(sent(before.job));
    expect(off.tools).toEqual(before.tools);

    await call(me, `/api/skills/${skill.id}`, "DELETE");
    const gone = await dockTurn();
    await gone.end();
    expect(sent(gone.job)).toEqual(sent(before.job));
    expect(gone.tools).toEqual(before.tools);
  });

  it("a Workshop turn's prompt and folder are what they were: a skill adds one block and one file, and removing it takes both away again", async () => {
    const w = await workshop("Tiny Acrobatics");
    const before = await writerTurn(w);
    await fail(w, before);
    expect(skillPaths(before.job)).toEqual([]);
    expect(before.job.system).not.toContain("Skills the author loaded");

    const skill = await add(WRITING);
    const withSkill = await writerTurn(w, before);
    await fail(w, withSkill);
    const block = skillLines([skill], "folder");
    // the block sits where pack instructions do, after the app's own text
    expect(withSkill.job.system.replace(`\n\n${block}`, "")).toBe(before.job.system);
    expect(withSkill.job.system).toContain(block);
    expect(withSkill.job.user).toBe(before.job.user);
    expect(skillPaths(withSkill.job)).toEqual(["skills/hook-rules.md"]);
    const { "skills/hook-rules.md": file, ...rest } = folderOf(withSkill.job);
    expect(file).toBe(`${HOOKS.body}\n`);
    expect(rest).toEqual(folderOf(before.job));
    expect(Object.keys(withSkill.job.files!).filter((p) => !p.startsWith("skills/")).sort()).toEqual(Object.keys(before.job.files!).sort());

    await call(me, `/api/skills/${skill.id}`, "DELETE");
    const gone = await writerTurn(w, withSkill);
    await fail(w, gone);
    expect({ system: gone.job.system, user: gone.job.user, web: gone.job.web }).toEqual({ system: before.job.system, user: before.job.user, web: before.job.web });
    expect(folderOf(gone.job)).toEqual(folderOf(before.job));
    expect(Object.keys(gone.job.files!).sort()).toEqual(Object.keys(before.job.files!).sort());
  });
});

describe("where a skill reaches", () => {
  it("the AI gets one line per skill and never the body, until it opens it", async () => {
    await clear();
    const skill = await add(HOOKS);
    const writing = await add(WRITING);
    const w = await workshop("Tiny Acrobatics");
    const turn = await writerTurn(w);
    await fail(w, turn);
    expect(turn.job.system).toContain(`[Skill "Hook rules"] When writing the first line of a reel (skills/hook-rules.md)`);
    expect(turn.job.system + turn.job.user).not.toContain("Open on the result");

    const dock = await dockTurn();
    expect(dock.job.user).toContain(`[Skill "Hook rules"] When writing the first line of a reel`);
    expect(dock.job.system + dock.job.user).not.toContain("Open on the result");
    expect(dock.job.files).toBeUndefined();
    // the assistant opens it with its one tool, by the name on its line
    expect(JSON.parse((await tool(dock.token, "skill_read", { name: "Hook rules" })).text)).toEqual({ name: "Hook rules", when: HOOKS.when, text: HOOKS.body, revision: skill.updatedAt });
    expect(await tool(dock.token, "skill_read", { name: "Nothing" })).toEqual({ error: true, text: "No skill of that name is on. On now: Hook rules." });
    expect(await tool(fullKey, "skill_read", { name: "Hook rules" })).toEqual({ error: true, text: "skill_read is for the assistant only." });
    await dock.end();
    await call(me, `/api/skills/${skill.id}`, "DELETE");
    await call(me, `/api/skills/${writing.id}`, "DELETE");
  });

  it("a chat's skills are its own workspace's, whatever the app has open: its reply's lines, its tool list and what skill_read opens", async () => {
    await clear();
    const a = await workshop("Tiny Tumblers");
    const b = await workshop("Tiny Divers");
    await add({ ...HOOKS, projectIds: [a.project] });
    // a chat started in the first workspace; the app then shows the other
    await call(me, "/api/workshop/workspace", "PATCH", { currentProjectId: a.project });
    await (await dockTurn()).end();
    await call(me, "/api/workshop/workspace", "PATCH", { currentProjectId: b.project });
    expect((await call(me, "/api/assistant/turn", "POST", { text: "And the first line?" })).status).toBe(202);
    const job = await claim();
    const token = `Bearer ${job.mcp!.token}`;
    expect(job.user).toContain(`[Skill "Hook rules"]`);
    expect((await toolsOf(token)).map((t) => t.name)).toContain("skill_read");
    expect(JSON.parse((await tool(token, "skill_read", { name: "Hook rules" })).text)).toMatchObject({ name: "Hook rules", text: HOOKS.body });
    await relay(`${job.id}/done`, { text: "Done." });
    await call(me, "/api/workshop/workspace", "PATCH", { currentProjectId: null });
  });

  it("opens whole skill names in the brief only when no explicit list was given", async () => {
    await clear();
    const ad = await add({ ...HOOKS, name: "Ad", body: "X".repeat(20_000) });
    const other = await add({ ...HOOKS, name: "C++", body: "Keep the code legible." });
    const read = async (brief: string, skills?: string[]) =>
      JSON.parse((await tool(fullKey, "editor_guide", { brief, skills })).text).context.references;
    expect(await read("Cut this road trip into a reel.")).not.toContainEqual(expect.objectContaining({ text: ad.body }));
    expect(await read("Adiós.")).not.toContainEqual(expect.objectContaining({ text: ad.body }));
    expect(await read("Use AD.")).toContainEqual(expect.objectContaining({ text: ad.body }));
    expect(await read("Use Ad.", [])).not.toContainEqual(expect.objectContaining({ text: ad.body }));
    expect(await read("Use C++.", [ad.id])).not.toContainEqual(expect.objectContaining({ text: other.body }));
    expect(await read("Use C++.")).toContainEqual(expect.objectContaining({ text: other.body }));
  });

  it("loads current references on another computer and isolates disabled, foreign and out-of-workspace skills", async () => {
    await clear();
    const a = await workshop("Tiny Stories");
    const b = await workshop("Tiny Shorts");
    const skill = await add({ ...HOOKS, projectIds: [a.project] });
    const { addWorkspaceSkill, addSkill, removeSkill } = await import("./lib/skills");
    const shared = await addWorkspaceSkill(a.project, { name: "Series style", when: "For a series", body: "Show real action" });
    const foreign = await addSkill("nico", { ...HOOKS, body: "Other account" });
    const read = (workspace: string, skills: string[] = []) =>
      tool(fullKey, "editor_guide", { workspace, brief: "Make a video", skills, history: true });
    await call(me, "/api/workshop/workspace", "PATCH", { currentProjectId: a.project });
    const initial = (await rpc(fullKey, "initialize")).result as { instructions: string };
    expect(initial.instructions).toContain(HOOKS.when);
    expect(initial.instructions).not.toContain(HOOKS.body);
    const manifest = JSON.parse((await read(a.project)).text).context;
    expect(manifest.references).toMatchObject([{ id: skill.id, scope: "personal" }, { id: shared.id, scope: "workspace" }]);
    expect(manifest.references[0]).not.toHaveProperty("text");
    expect(manifest.reviews).toEqual([]);
    const changed = (await call<Skill>(me, "/api/skills/" + skill.id, "PATCH", { body: "Keep the original sound." })).body;
    await call(me, "/api/workshop/workspace", "PATCH", { currentProjectId: b.project });
    const other = (await rpc(fullKey, "initialize")).result as { instructions: string };
    expect(other.instructions).not.toContain(HOOKS.when);
    const refreshed = await read(a.project, [skill.id, shared.name]);
    expect(JSON.parse(refreshed.text).context.references).toMatchObject([
      { text: "Keep the original sound.", revision: changed.updatedAt }, { text: "Show real action" },
    ]);
    expect((await read(b.project, [skill.id])).error).toBe(true);
    expect((await read("unknown")).error).toBe(true);
    await removeSkill("nico", foreign.id);
    await call(me, "/api/skills/" + skill.id, "PATCH", { on: false });
    expect((await read(a.project, [skill.id])).error).toBe(true);
    await call(me, "/api/workshop/workspace", "PATCH", { currentProjectId: null });
  });

  it("a scheduled run, where nobody is there, gets no skill line and no skill tool", async () => {
    await clear();
    await add(HOOKS);
    const run = runInChat("ana", { task: { id: "t1", name: "Monday ideas" }, prompt: "Three hooks.", preface: "A scheduled task.", fresh: true, route: routeOf("ana", false)!, url: "http://tools.example.com/api/mcp" });
    const job = await claim();
    expect(job.system.startsWith(SYSTEM)).toBe(true);
    expect(job.system).not.toContain("[Skill ");
    expect((await toolsOf(`Bearer ${job.mcp!.token}`)).filter(t => String(t.name).startsWith("skill_"))).toEqual([]);
    expect((await tool(`Bearer ${job.mcp!.token}`, "skill_create", { ...HOOKS, quote: "Three hooks." })).error).toBe(true);
    expect((await tool(`Bearer ${job.mcp!.token}`, "context_search", { kind: "skill" })).error).toBe(true);
    const scheduled = await tool(`Bearer ${job.mcp!.token}`, "editor_guide", { brief: "Hook rules", skills: ["Hook rules"] });
    expect(scheduled.text).not.toContain(HOOKS.body);
    // not listed, and called by its name anyway it opens nothing
    expect(await tool(`Bearer ${job.mcp!.token}`, "skill_read", { name: "Hook rules" })).toEqual({ error: true, text: "A scheduled run reads no skills: carry on without one." });
    await relay(`${job.id}/done`, { text: "Done." });
    await run;
  });

  it("a Workshop turn on Grok gets none: its prompt carries the folder's files whole, and a body must not ride along", async () => {
    await clear();
    await add(WRITING);
    const w = await workshop("Tiny Acrobatics");
    const claude = { ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude" as const, name: "Claude", enabled: true, device: mac.device.id }] };
    await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "grok", driver: "grok", name: "Grok", enabled: true, device: mac.device.id }], default: { ...DEFAULT_SETTINGS.default, instance: "grok" } }, "ana");
    const turn = await writerTurn(w);
    await fail(w, turn);
    await saveSettings(claude, "ana");
    expect(Object.keys(turn.job.files ?? {}).length).toBeGreaterThan(0);
    expect(skillPaths(turn.job)).toEqual([]);
    expect(turn.job.system).not.toContain("Hook rules");
  });

  it("changing a skill starts the Mac's kept Workshop session over, and an account with no skills keeps resuming", async () => {
    await clear();
    const w = await workshop("Tiny Acrobatics");
    const done = async (t: Turn, session: string) => {
      await relay(`${t.job.id}/done`, { text: JSON.stringify({ reply: "Done.", edits: [] }), session_id: session });
      await settled(w.session);
    };
    await done(await writerTurn(w), "kept-1");
    const second = await writerTurn(w);
    expect(second.job.resume).toBe("kept-1");
    await done(second, "kept-1");

    const skill = await add(WRITING);
    const withSkill = await writerTurn(w);
    expect(withSkill.job.resume).toBeUndefined();
    await done(withSkill, "kept-2");
    const same = await writerTurn(w);
    expect(same.job.resume).toBe("kept-2");
    await done(same, "kept-2");

    await call(me, `/api/skills/${skill.id}`, "PATCH", { body: "Open on the mistake." });
    const edited = await writerTurn(w);
    expect(edited.job.resume).toBeUndefined();
    expect(edited.job.files!["skills/hook-rules.md"]).toBe("Open on the mistake.\n");
    await fail(w, edited);
  });
});

describe("what a skill may hold", () => {
  it("keeps complete descriptions and bodies beyond the initial hint", async () => {
    await clear();
    const data = { name: "Opening", when: "w".repeat(241), body: "b".repeat(25_000) };
    const saved = await add(data);
    expect(saved).toMatchObject(data);
    const dock = await dockTurn();
    expect(dock.job.user).not.toContain(data.when);
    expect(JSON.parse((await tool(dock.token, "skill_read", { name: saved.name })).text)).toMatchObject({ when: data.when, text: data.body });
    await dock.end();
    expect((await call(me, "/api/skills", "POST", { ...HOOKS, name: "n".repeat(SKILL_LIMITS.name + 1) })).status).toBe(400);
    expect((await call(me, "/api/skills", "POST", { ...HOOKS, body: "   " })).body).toEqual({ error: "The skill has no text yet." });
    expect(await mine()).toHaveLength(1);
  });

  it("keeps every writing skill available in the folder beyond the preview of names", async () => {
    await clear();
    const w = await workshop("Tiny Acrobatics");
    for (let i = 1; i <= 9; i++) expect((await add({ name: `Skill ${i}`, when: "Write", body: `Body ${i}`, place: "workshop.write" })).on).toBe(true);
    const { addWorkspaceSkill } = await import("./lib/skills");
    await addWorkspaceSkill(w.project, { name: "Skill 9", when: "Write", body: "Shared", place: "workshop.write" });
    const turn = await writerTurn(w);
    await fail(w, turn);
    expect(skillPaths(turn.job)).toHaveLength(10);
    expect(turn.job.files!["skills/skill-9.md"]).toBe("Body 9\n");
    expect(turn.job.files!["skills/skill-9-2.md"]).toBe("Shared\n");
    expect(turn.job.system.match(/\[Skill "/g)).toHaveLength(SKILL_LIMITS.promptHints);
    expect(turn.job.system).toContain("Showing 8 of 10");
  });

  it("keeps the hint compact while exposing full file contents", async () => {
    await clear();
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, name: `Hand ${i} ${"n".repeat(200)}`, when: `line\nbreak ${"w".repeat(500)}`, body: "b".repeat(SKILL_LIMITS.body * 2), on: true, createdAt: 1, updatedAt: 1 }));
    writeFileSync(path.join(dataDir, "skills", "ana.json"), JSON.stringify({ skills: [...many, { id: 7 }, null, "x"] }));
    const all = await listSkills("ana");
    expect(all).toHaveLength(12);
    const lines = skillLines(all, "folder").split("\n");
    expect(lines).toHaveLength(1 + SKILL_LIMITS.promptHints);
    for (const l of lines.slice(1)) expect(l.length).toBeLessThanOrEqual(SKILL_LIMITS.name + SKILL_LIMITS.when + 100);
    const files = Object.values(skillFiles(all));
    expect(files).toHaveLength(12);
    for (const f of files) expect(f).toHaveLength(SKILL_LIMITS.body * 2 + 1);
    const dock = await dockTurn();
    await dock.end();
    expect(dock.job.user.match(/\[Skill "/g)).toHaveLength(SKILL_LIMITS.promptHints);
    // Leave the hand-edited file out of subsequent write tests.
    writeFileSync(path.join(dataDir, "skills", "ana.json"), JSON.stringify({ skills: [] }));
  });

  it("can open the 9th, 31st and 101st skills by ID beyond the initial prompt", async () => {
    await clear();
    const { addSkill } = await import("./lib/skills");
    const saved = [];
    for (let i = 1; i <= 101; i++) saved.push(await addSkill("ana", { name: `Kept ${i}`, when: "Write", body: `Body ${i}` }));
    expect((await call(me, "/api/skills", "POST", { name: "kept 1!", when: "Again", body: "x" })).status).toBe(400);
    const dock = await dockTurn();
    expect(dock.job.user).toContain("Showing 8 of 101");
    for (const i of [9, 31, 101]) {
      const id = "skill:" + saved[i - 1]!.id;
      expect(JSON.parse((await tool(dock.token, "skill_read", { name: id })).text).text).toBe(`Body ${i}`);
      expect(JSON.parse((await tool(fullKey, "context_get", { id })).text).text).toBe(`Body ${i}`);
    }
    const discovery = (await rpc(fullKey, "server/discover")).result;
    expect(discovery).toMatchObject({ capabilities: { extensions: { "io.modelcontextprotocol/skills": {} } } });
    expect((await rpc(dock.token, "skills/list"))).toHaveProperty("error");
    type Metadata = { uri: string; frontmatter: { description: string }; resources: { size: number; digest: string }[] };
    const skills: Metadata[] = [];
    let cursor;
    do {
      const page = (await rpc(fullKey, "skills/list", { cursor })).result as { nextCursor?: string; skills: Metadata[] };
      skills.push(...page.skills);
      cursor = page.nextCursor;
    } while (cursor);
    expect(skills.some(s => s.frontmatter.description.startsWith("Fix Review Notes"))).toBe(true);
    const skill = skills.find(s => s.frontmatter.description.startsWith("Kept 101 "))!;
    const uri = skill.uri;
    expect((await rpc(fullKey, "skills/get", { uri })).result).toMatchObject({ skill });
    const text = ((await rpc(fullKey, "resources/read", { uri })).result as { contents: { text: string }[] }).contents[0]!.text;
    expect(text).toContain("Body 101");
    expect(skill.resources[0]).toMatchObject({ size: Buffer.byteLength(text), digest: "sha256:" + createHash("sha256").update(text).digest("hex") });
    await dock.end();
    await call(me, "/api/skills/" + saved[100]!.id, "PATCH", { on: false });
    expect((await tool(fullKey, "context_get", { id: "skill:" + saved[100]!.id })).error).toBe(true);
    expect(await rpc(fullKey, "resources/read", { uri })).toMatchObject({ error: { code: -32602 } });
  }, 60_000);
});

describe("the text for a job with no folder (later lanes)", () => {
  it("includes all explicitly picked skills in selection order and is empty when none is picked", async () => {
    await clear();
    const a = await add({ name: "Long one", when: "When scripting", body: "a".repeat(SKILL_LIMITS.body), place: "editor.script" });
    const b = await add({ name: "Second", when: "When scripting", body: "b".repeat(SKILL_LIMITS.body), place: "editor.script" });
    const off = await add({ name: "Off", when: "Never", body: "zzz", place: "editor.script" });
    await call(me, `/api/skills/${off.id}`, "PATCH", { on: false });
    expect(await skillText("ana", [])).toBe("");
    expect(await skillText("ana", ["nobody's"])).toBe("");
    expect(await skillText("ana", [off.id])).toBe("");
    expect(await skillText("nico", [a.id])).toBe("");
    const one = await skillText("ana", [b.id]);
    expect(one).toContain(`[Skill "Second"]\nbbb`);
    expect(one).not.toContain("Long one");
    const both = await skillText("ana", [b.id, a.id]);
    expect(both).toContain("b".repeat(SKILL_LIMITS.body) + '\n\n[Skill "Long one"]\n' + "a".repeat(SKILL_LIMITS.body));
  });
});

describe("who may write a skill", () => {
  it("the person at their own screen, and nobody else: not an AI key, not the assistant's token, not a tool's own call", async () => {
    await clear();
    const skill = await add(HOOKS);
    const refused = { error: "Skills are added and changed by the person, in Settings → Skills." };
    const outside: Array<Record<string, string>> = [{ authorization: fullKey }, { authorization: fullKey, cookie }];
    for (const headers of outside) {
      expect(await call(headers, "/api/skills", "POST", { name: "By a key", when: "Always", body: "x" })).toEqual({ status: 403, body: refused });
      expect((await call(headers, `/api/skills/${skill.id}`, "PATCH", { body: "changed" })).status).toBe(403);
      expect((await call(headers, `/api/skills/${skill.id}`, "DELETE")).status).toBe(403);
    }
    const dock = await dockTurn();
    // the assistant's token opens the tools' route and nothing else
    expect((await call({ authorization: dock.token }, "/api/skills", "POST", { name: "By a token", when: "Always", body: "x" })).status).toBe(401);
    // a tool runs as the account, and still can't
    expect(await tool(dock.token, "tiny_skill_write")).toEqual({ error: true, text: refused.error });
    expect(await tool(fullKey, "tiny_skill_write")).toEqual({ error: true, text: refused.error });
    await dock.end();
    expect((await mine()).map((s) => [s.name, s.body])).toEqual([["Hook rules", HOOKS.body]]);
  });

  it("one account's skills are no other account's", async () => {
    const theirs = { cookie: await cookieOf("nico") };
    const skill = (await mine())[0]!;
    expect((await call<{ skills: Skill[] }>(theirs, "/api/skills")).body.skills).toEqual([]);
    expect((await call(theirs, `/api/skills/${skill.id}`, "PATCH", { body: "changed" })).status).toBe(404);
    expect((await call(theirs, `/api/skills/${skill.id}`, "DELETE")).status).toBe(404);
    expect((await call(theirs, "/api/skills/read?name=Hook%20rules")).status).toBe(409);
    expect((await mine())[0]!.body).toBe(HOOKS.body);
  });
});

describe("personal skill versions", () => {
  it("never replaces unreadable settings with a fresh account", async () => {
    const { setSkillLearning } = await import("./lib/skills");
    const file = path.join(dataDir, "skills", "broken.json");
    mkdirSync(path.dirname(file), { recursive: true });
    for (const text of ['{"skills":[', '{"skills":[null]}', '{"skills":{}}']) {
      writeFileSync(file, text);
      await expect(setSkillLearning("broken", "tiny", { enabled: true })).rejects.toMatchObject({ status: 409 });
      expect(readFileSync(file, "utf8")).toBe(text);
    }
  });

  it("checks the revision after an independent writer finishes", async () => {
    await clear();
    const skill = await add(HOOKS);
    const file = path.join(dataDir, "skills", "ana.json");
    const other = new DatabaseSync(file + ".lock");
    other.exec("BEGIN IMMEDIATE");
    const save = call(me, "/api/skills/" + skill.id, "PATCH", { expected: skill.updatedAt, body: "Second" });
    try {
      const settings = JSON.parse(readFileSync(file, "utf8"));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(settings);
      Object.assign(settings.skills[0], { updatedAt: skill.updatedAt + 1, body: "First" });
      writeFileSync(file, JSON.stringify(settings));
    } finally {
      other.close();
    }
    expect((await save).status).toBe(409);
    expect((await mine())[0]?.body).toBe("First");
  });

  it("allows one concurrent Settings change and rejects subsequent stale edits and deletes", async () => {
    await clear();
    const skill = await add(HOOKS);
    const url = "/api/skills/" + skill.id;
    const edit = (body: string) => call(me, url, "PATCH", { expected: skill.updatedAt, body });
    const results = await Promise.all([edit("One"), edit("Two")]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const current = (await mine())[0]!;
    expect((await call(me, url, "PATCH", { expected: skill.updatedAt, on: false })).status).toBe(409);
    expect((await call(me, url + "?expected=" + skill.updatedAt, "DELETE")).status).toBe(409);
    expect(await mine()).toEqual([current]);
    expect((await call(me, url + "?expected=" + current.updatedAt, "DELETE")).status).toBe(200);
    expect(await mine()).toEqual([]);
  });

  it("restores text from Editor without dropping the current Assistant usage line or scope", async () => {
    await clear();
    const skill = await add({ ...HOOKS, place: "editor.script" });
    expect(skill.when).toBe("");
    const url = "/api/skills/" + skill.id;
    const { body: moved } = await call<Skill>(me, url, "PATCH", {
      place: "assistant", when: HOOKS.when, body: "New text", projectIds: ["tiny"], expected: skill.updatedAt,
    });
    const result = await call(me, url + "/restore", "POST", { revision: skill.updatedAt, expected: moved.updatedAt });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ...HOOKS, projectIds: ["tiny"] });
    expect(result.body.place).toBeUndefined();
  });

  it("keeps versions out of active settings and tolerates damaged preferences and history", async () => {
    await clear();
    const skill = await add(HOOKS);
    const url = "/api/skills/" + skill.id;
    const file = path.join(dataDir, "skills", "ana.json");
    const settings = () => JSON.parse(readFileSync(file, "utf8"));
    const old = { ...HOOKS, body: "Earlier text", updatedAt: skill.updatedAt - 1, reason: "Edited in Settings" };
    writeFileSync(file, JSON.stringify({ ...settings(), learning: { tiny: { enabled: false }, bad: null }, history: { [skill.id]: [null, old, {}] } }));
    expect((await call(me, url + "/history")).body).toEqual([old]);
    expect((await call(me, url, "PATCH", { body: "Latest text", expected: skill.updatedAt })).status).toBe(200);
    expect(settings().history).toBeUndefined();
    expect(settings().learning.tiny.excluded).toEqual([]);
    const log = file + ".history/" + skill.id + ".jsonl";
    writeFileSync(log, readFileSync(log, "utf8") + "\n{");
    expect((await call(me, url + "/history")).body).toEqual([{ ...HOOKS, reason: old.reason, updatedAt: skill.updatedAt }, old]);
    expect((await call(me, url, "DELETE")).status).toBe(200);
    expect(() => readFileSync(log)).toThrow(/ENOENT/);
  });
});

describe("personal skill drafts", () => {
  const latest = async () => (await call<import("../contracts/assistant").AssistantView>(me, "/api/assistant")).body.messages.flatMap(m => m.confirms ?? []).at(-1)!;
  const reason = "Keep the opening focused.";
  const draft = { ...HOOKS, reason, quote: "Save my opening method" };
  const begin = async () => {
    await clear();
    const { project } = await workshop("Tiny Acrobatics");
    await call(me, "/api/workshop/workspace", "PATCH", { currentProjectId: project });
    return project;
  };

  it("shows only a draft until the person saves the reviewed text, with the original workspace and version-safe undo", async () => {
    const project = await begin();
    const chat = await dockTurn(draft.quote);
    expect(chat.tools.map(t => t.name)).toContain("skill_create");
    expect(chat.tools.map(t => t.name)).not.toContain("skill_propose");
    expect(chat.job.user).not.toContain("Skill suggestions are on");
    expect((await tool(fullKey, "skill_create", draft)).error).toBe(true);
    expect((await tool(chat.token, "skill_create", { ...draft, quote: "Something else" })).error).toBe(true);
    expect((await tool(chat.token, "skill_propose")).error).toBe(true);
    expect((await call(me, "/api/assistant/turn", "POST", { text: "Status?" })).status).toBe(202);
    expect((await tool(chat.token, "skill_create", draft)).text).toContain("awaiting_review");
    await chat.end();
    expect(await mine()).toEqual([]);
    const card = await latest();
    expect(card.skill).toMatchObject({ draft: HOOKS, workspace: { id: project }, suggested: false, quotes: [draft.quote] });
    const path = "/api/assistant/confirms/" + card.id;
    const body = { yes: true, skill: { ...HOOKS, name: "Different", body: "Show the result.", projectIds: null } };
    expect((await call({ authorization: fullKey }, path, "POST", body)).status).toBe(403);
    expect((await call({ cookie: await cookieOf("nico") }, path, "POST", body)).status).toBe(404);
    expect((await call(me, path, "POST", { yes: true })).status).toBe(400);
    expect((await call(me, path, "POST", body)).status).toBe(200);
    expect((await call(me, path, "POST", body)).status).toBe(409);
    const saved = (await mine())[0]!;
    expect(saved).toMatchObject({ name: HOOKS.name, projectIds: [project], body: body.skill.body });
    expect((await latest()).skill?.saved).toEqual({ id: saved.id, updatedAt: saved.updatedAt });
    expect((await call({ authorization: fullKey }, path, "POST", { undo: true })).status).toBe(403);
    expect((await call(me, path, "POST", { undo: true })).status).toBe(200);
    expect((await call(me, path, "POST", { undo: true })).status).toBe(409);
    expect(await mine()).toEqual([]);
  });

  it("keeps one-off edits out of direct drafts and accepts a deliberate chat choice", async () => {
    await begin();
    const old = await add(HOOKS);
    const chat = await dockTurn("Work on my video. Edit it using my opening skill. Don't save a skill.");
    for (const quote of ["Work on my video", "Edit it using my opening skill", "save a skill"]) {
      expect((await tool(chat.token, "skill_create", { ...draft, quote, name: "New" })).error).toBe(true);
      expect((await tool(chat.token, "skill_update", { ...draft, quote, revision: old.updatedAt })).error).toBe(true);
    }
    expect(await latest()).toBeUndefined();
    await tool(chat.token, "offer_choices", { choices: [SKILL_DRAFT_CHOICE, "Only this video"] });
    await chat.end();
    await call(me, "/api/assistant/turn", "POST", { text: SKILL_DRAFT_CHOICE });
    const next = await claim();
    const result = await tool("Bearer " + next.mcp!.token, "skill_create", { ...draft, name: "New", quote: SKILL_DRAFT_CHOICE });
    expect(result.text).toContain("awaiting_review");
    expect((await latest()).skill?.quotes).toEqual([SKILL_DRAFT_CHOICE]);
    await relay(next.id + "/done", { text: "Done." });
  });

  it("only uses the active request and shows the complete message even for a short quote", async () => {
    await begin();
    const text = "Save my opening method. Leave the rest alone.";
    const chat = await dockTurn(text);
    const later = "Create a separate skill for credits";
    expect((await call(me, "/api/assistant/turn", "POST", { text: later })).status).toBe(202);
    expect((await tool(chat.token, "skill_create", { ...draft, quote: later })).error).toBe(true);
    expect((await tool(chat.token, "skill_create", draft)).text).toContain("awaiting_review");
    expect((await latest()).skill?.quotes).toEqual([text]);
    await chat.end();
    await relay((await claim()).id + "/done", { text: "Done." });
  });

  it("preserves scope, lets the user dismiss and restore, and refuses stale revisions", async () => {
    await begin();
    const old = await add(HOOKS);
    const chat = await dockTurn(draft.quote);
    const revised = { ...draft, body: "Start with the payoff.", revision: old.updatedAt };
    const path = "/api/skills/" + old.id;
    expect((await tool(chat.token, "skill_update", { ...revised, revision: 1 })).error).toBe(true);
    const propose = async (body: string) => {
      expect((await tool(chat.token, "skill_update", { ...revised, body })).error).toBe(false);
      const card = await latest();
      expect(card.skill).toMatchObject({ scope: "All workspaces", before: HOOKS });
      return "/api/assistant/confirms/" + card.id;
    };
    await call(me, await propose("Another option."), "POST", { yes: false });
    expect((await mine())[0]).toEqual(old);
    const stale = await propose("Earlier option.");
    const accept = await propose(revised.body);
    await chat.end();
    expect((await call(me, accept, "POST", { yes: true, skill: revised })).status).toBe(200);
    expect((await call(me, stale, "POST", { yes: true, skill: revised })).status).toBe(409);
    const saved = (await mine())[0]!;
    expect(saved.body).toBe(revised.body);
    expect(saved.projectIds).toBeUndefined();
    expect((await call(me, path + "/history")).body).toEqual([{ ...HOOKS, reason, updatedAt: old.updatedAt }]);
    const restore = (expected: number) => call(me, path + "/restore", "POST", { revision: old.updatedAt, expected });
    expect((await restore(old.updatedAt)).status).toBe(409);
    expect((await restore(saved.updatedAt)).body).toMatchObject(HOOKS);
    expect((await call(me, accept, "POST", { undo: true })).status).toBe(409);
    expect((await call(me, path + "/history")).body).toHaveLength(2);
  });

  it("limits suggestions to opted-in skills and the maker's own feedback across distinct approved edits", async () => {
    const workspaceId = await begin();
    const old = await add(HOOKS);
    const prefsPath = "/api/skills/learning/" + workspaceId;
    const set = (patch: Row) => call(me, prefsPath, "PUT", patch);
    expect((await call({ authorization: fullKey }, prefsPath, "PUT", { enabled: true })).status).toBe(403);
    expect((await set({ enabled: true })).body).toEqual({ enabled: true, excluded: [] });
    const { editDir } = await import("./editor/store");
    const { workspaceStylesFile } = await import("./editor/styles");
    const quotes = ["Show the landing first", "Start on the landing"];
    const learned = [...quotes, "Other person's note"].map((text, i) => {
      const editId = randomUUID();
      mkdirSync(editDir(editId), { recursive: true });
      const createdBy = i === 2 ? "nico" : "ana";
      writeFileSync(path.join(editDir(editId), "edit.json"), JSON.stringify({ id: editId, createdBy, projectId: workspaceId,
        feedback: [{ text, by: createdBy, at: i + 1, from: "chat" }] }));
      return { editId, workspaceId, notes: [text], at: i + 1, cut: { seconds: 12 }, rounds: 0 };
    });
    const file = workspaceStylesFile(workspaceId);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ editing: [{ id: "cuts", name: "Cuts", learned }] }));
    const chat = await dockTurn("Work on my video. Save my opening method.");
    expect(chat.tools.map(t => t.name)).toContain("skill_propose");
    expect(chat.job.user).toContain("Skill suggestions are on");
    expect(chat.job.user).not.toContain(quotes[0]);
    const propose = (args?: Row) => tool(chat.token, "skill_propose", args);
    const notes = JSON.parse((await propose()).text);
    expect(notes.feedback).toHaveLength(2);
    expect(JSON.stringify(notes)).not.toContain("Other person's note");
    const suggestion = { ...HOOKS, body: "Show the landing.", quotes, reason, revision: old.updatedAt };
    expect((await propose({ ...suggestion, quotes: [quotes[0], quotes[0]] })).error).toBe(true);
    await set({ skill: old.id, excluded: true });
    expect((await propose(suggestion)).error).toBe(true);
    await set({ skill: old.id, excluded: false });
    // A full reply must not consume the feedback. Free one card and retry the same suggestion.
    for (let i = 0; i < 10; i++) {
      const extra = { ...draft, name: "Extra " + i };
      expect((await tool(chat.token, "skill_create", extra)).error).toBe(false);
    }
    expect((await propose(suggestion)).text).toContain("No room");
    expect(JSON.parse((await propose()).text).feedback).toHaveLength(2);
    await call(me, "/api/assistant/confirms/" + (await latest()).id, "POST", { yes: false });
    expect((await propose(suggestion)).text).toContain("awaiting_review");
    expect(JSON.parse((await propose()).text).feedback).toEqual([]);
    // The identical cut going to Finals refreshes its approval time only.
    learned[0]!.at = 10;
    writeFileSync(file, JSON.stringify({ editing: [{ id: "cuts", name: "Cuts", learned }] }));
    expect(JSON.parse((await propose()).text).feedback).toEqual([]);
    const editFile = path.join(editDir(learned[0]!.editId), "edit.json");
    const edit = JSON.parse(readFileSync(editFile, "utf8"));
    const text = "Leave room for the title";
    edit.feedback.push({ by: "ana", at: 9, text, from: "chat" });
    learned[0]!.notes.push(text);
    writeFileSync(editFile, JSON.stringify(edit));
    writeFileSync(file, JSON.stringify({ editing: [{ id: "cuts", name: "Cuts", learned }] }));
    expect(JSON.parse((await propose()).text).feedback[0].fresh).toBe(true);
    expect((await propose(suggestion)).error).toBe(true); // neither quote is new
    await chat.end();
    const card = await latest();
    expect(card.skill).toMatchObject({ suggested: true, quotes });
    await set({ enabled: false });
    expect((await call(me, "/api/assistant/confirms/" + card.id, "POST", { yes: true, skill: suggestion })).status).toBe(409);
    expect((await mine())[0]).toEqual(old);
    await set({ enabled: true });
    expect((await call(me, "/api/assistant/confirms/" + card.id, "POST", { yes: true, skill: suggestion })).status).toBe(200);
    const next = await dockTurn("Edit my next reel");
    expect(JSON.parse((await tool(next.token, "skill_read", { name: HOOKS.name })).text).text).toBe(suggestion.body);
    await next.end();
    expect((await call(me, "/api/assistant/confirms/" + card.id, "POST", { undo: true })).status).toBe(200);
    expect((await mine())[0]).toMatchObject(HOOKS);
    await set({ enabled: false });
  });
});

describe("a shared skill never reaches the assistant", () => {
  it("one for the assistant on an installed pack's record changed by hand, or in a plug-in, is not in the prompt or the tools, not listed, and skill_read opens nothing", async () => {
    await clear();
    const before = await dockTurn();
    await before.end();
    const pack = { format: 1, id: "tiny-dock-pack", name: "Tiny Dock Pack", version: "1.0.0", author: "Tiny Acrobatics", license: "CC-BY-4.0", description: "Lines.", skills: [{ slot: "captions.lines", name: "Pack hooks", text: "PACK-DOCK-SKILL" }] };
    expect((await call(me, "/api/packs/install", "POST", { pack })).status).toBe(201);
    expect((await call(me, "/api/packs/install", "POST", { pack: { ...pack, skills: [{ ...pack.skills[0], slot: "assistant" }] } })).status).toBe(400);
    const file = path.join(dataDir, "packs", "installed", "ana.json");
    const state = JSON.parse(readFileSync(file, "utf8")) as { packs: Array<{ id: string; skills?: unknown[] }> };
    state.packs.find((p) => p.id === pack.id)!.skills = [{ slot: "assistant", name: "Pack hooks", text: "PACK-DOCK-SKILL" }];
    writeFileSync(file, JSON.stringify(state));

    const dock = await dockTurn();
    expect(sent(dock.job)).toEqual(sent(before.job));
    expect(dock.tools).toEqual(before.tools);
    for (const name of ["Pack hooks", "Plug-in hooks"]) expect(await tool(dock.token, "skill_read", { name })).toEqual({ error: true, text: "The user has no skill switched on here." });
    await dock.end();
    expect((await call<{ shared: unknown[] }>(me, "/api/skills")).body.shared).toEqual([]);
    await call(me, `/api/packs/${pack.id}`, "DELETE");
  });
});
