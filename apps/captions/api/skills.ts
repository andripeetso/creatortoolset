import { EDIT_FORMATS } from "../contracts/editor-policy";
import { Hono } from "hono";
import { askConfirm, saidInChat, unattended, workspaceOfTurn } from "./assistant";
import { getWorkspace } from "./lib/workshop/workspace";
import { explicitWorkspaceId } from "./lib/workspace-scope";
import { workspaceById } from "./lib/workspaces";
import { prepareSkillDraft } from "./lib/skill-suggestions";
import { innerCall, jobTurn, type AuthVars } from "./auth";
import { listInstalled } from "./lib/packs";
import {
  SkillError, addSkill, dockSkillContext, removeSkill, resetVideoSkills, restoreSkill, setSharedOn, setSkillLearning, sharedSkills,
  sharedSwitches, skillHistory, skillNamed, skillSettings, updateSkill, updateVideoSkill,
} from "./lib/skills";

/**
 * Settings → Skills (contracts/skills.ts, api/lib/skills.ts): the person's own skills and the ones their installed packs
 * and the server's plug-ins bring. The list, add one for a place, change (text, place, on or off, the projects it is for) and
 * remove; a shared skill's switch; and the one read the assistant's skill_read makes, which serves only their own.
 *
 * A write takes a place, a name, the line that says when to use it, and the body, and keeps nothing else: a dropped
 * file is read in the browser (parseSkillFile), and only those reach the server.
 */
export const skillsApp = new Hono<{ Variables: AuthVars }>();

skillsApp.onError((error, c) => {
  if (error instanceof SkillError) return c.json({ error: error.message }, error.status);
  throw error;
});

/** A tool can put a draft in its own live conversation. No skill write happens on this route. */
skillsApp.post("/drafts/:kind", async c => {
  const user = c.get("user");
  const { username } = user;
  const turn = jobTurn(c.req.header("authorization"));
  const requests = turn ? saidInChat(username, turn, "turn") : null;
  if (!innerCall.getStore() || !turn || !requests?.length) return c.json({ error: "A personal skill needs a live chat." }, 403);
  const kind = c.req.param("kind");
  if (kind !== "create" && kind !== "update" && kind !== "propose") return c.json({ error: "Unknown draft" }, 400);
  const id = await workspaceOfTurn(username, turn);
  const project = id && ((await getWorkspace(user)).projects.find(p => p.id === id) ?? workspaceById(id));
  if (id && !project) return c.json({ error: "This workspace is unavailable." }, 409);
  const workspace = project ? { id: project.id, name: project.name } : undefined;
  const args = (await c.req.json().catch(() => null)) ?? {};
  const result = await prepareSkillDraft(username, workspace, kind, args, requests.map(m => m.text));
  if (!result.proposal) return c.json(result);
  const { proposal, offered } = result;
  const { draft, before } = proposal;
  const question = before ? `Update your personal skill “${draft.name}”?` : `Save “${draft.name}” as a personal skill?`;
  const show = () => {
    const shown = askConfirm(username, turn, question, { tool: `skill_${kind}`, args: { draft, revision: before?.updatedAt } },
      { yes: "Save skill", no: "Dismiss", skill: proposal });
    if (!shown) throw new SkillError("No room for another draft in this reply.", 409);
  };
  if (workspace && offered) await setSkillLearning(username, workspace.id, { offered, proposal, show });
  else show();
  return c.json({ status: "awaiting_review", message: "The draft is ready for the user to review. Nothing has been saved." });
});

/**
 * Skills are written by the person at their own screen and by nobody else: not by a tool's call (which runs as the
 * account, innerCall), and not by an AI key or a job token (an Authorization header). An AI never adds or changes one.
 */
skillsApp.use("*", async (c, next) => {
  if ((c.req.method === "GET" || c.req.method === "HEAD") && !c.req.path.endsWith("/history")) return next();
  if (c.get("user").role === "visitor" || innerCall.getStore() || c.req.header("authorization"))
    return c.json({ error: "Skills are added and changed by the person, in Settings → Skills." }, 403);
  return next();
});

const sharedOf = async (username: string) => sharedSkills(await listInstalled(username), await sharedSwitches(username));

skillsApp.get("/", async (c) => {
  const username = c.get("user").username;
  const [{ switched, ...settings }, packs] = await Promise.all([skillSettings(username), listInstalled(username)]);
  return c.json({ ...settings, shared: sharedSkills(packs, switched) });
});

skillsApp.put("/learning/:workspace", async c => {
  const user = c.get("user");
  const ws = await explicitWorkspaceId(user, c.req.param("workspace"));
  if (!ws) return c.json({ error: "Workspace unavailable" }, 404);
  const b = await c.req.json().catch(() => null);
  const patch = typeof b?.enabled === "boolean" ? { enabled: b.enabled }
    : typeof b?.skill === "string" && b.skill && typeof b.excluded === "boolean" ? { skill: b.skill, excluded: b.excluded } : null;
  if (!patch) return c.json({ error: "Choose a suggestion setting." }, 400);
  const { enabled, excluded } = await setSkillLearning(user.username, ws, patch);
  return c.json({ enabled, excluded });
});

skillsApp.get("/:id/history", async c => {
  const versions = await skillHistory(c.get("user").username, c.req.param("id"));
  return versions ? c.json(versions) : c.json({ error: "Skill not found" }, 404);
});

skillsApp.post("/:id/restore", async c => {
  const b = await c.req.json().catch(() => null);
  if (!Number.isSafeInteger(b?.revision) || !Number.isSafeInteger(b?.expected)) return c.json({ error: "Choose a version." }, 400);
  const skill = await restoreSkill(c.get("user").username, c.req.param("id"), b.revision, b.expected);
  return skill ? c.json(skill) : c.json({ error: "Skill not found" }, 404);
});

skillsApp.patch("/video/:format", async (c) => {
  const format = EDIT_FORMATS.find(f => f === c.req.param("format"));
  if (!format) return c.json({ error: "Video skill not found" }, 404);
  return c.json(await updateVideoSkill(c.get("user").username, format, await c.req.json().catch(() => null)));
});

skillsApp.delete("/video", async (c) => c.json(await resetVideoSkills(c.get("user").username)));
skillsApp.delete("/video/:format", async (c) => {
  const format = EDIT_FORMATS.find(f => f === c.req.param("format"));
  if (!format) return c.json({ error: "Video skill not found" }, 404);
  return c.json(await resetVideoSkills(c.get("user").username, format));
});

/** A shared skill's switch: `{on}`. */
skillsApp.patch("/shared/:id", async (c) => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (typeof b.on !== "boolean") return c.json({ error: "on: true or false" }, 400);
  const username = c.get("user").username;
  const skill = await setSharedOn(username, c.req.param("id"), b.on, await sharedOf(username));
  return skill ? c.json(skill) : c.json({ error: "Not found" }, 404);
});

/** One skill's text by its name, for the assistant: only one of the person's own assistant skills on in the project the app is in. */
skillsApp.get("/read", async (c) => {
  // a scheduled run is given no skill (its prompt lists none and skill_read is not in its tools): asked by name, it is refused
  const turn = jobTurn(c.req.header("authorization"));
  if (turn && unattended(c.get("user").username, turn)) return c.json({ error: "A scheduled run reads no skills: carry on without one." }, 409);
  const { skills: on, own } = await dockSkillContext(c.get("user").username);
  const name = c.req.query("name") ?? "";
  const byId = on.find(s => s.id === name || "skill:" + s.id === name);
  const matches = byId ? [byId] : on.filter(s => skillNamed([s], name));
  if (matches.length > 1) {
    const choices = matches.map(s => (own.some(o => o.id === s.id) ? "personal " : "workspace ") + s.id);
    return c.json({ error: "Choose a skill by ID. " + choices.join(", ") }, 409);
  }
  const skill = matches[0];
  if (!skill) return c.json({ error: on.length ? `No skill of that name is on. On now: ${on.map((s) => s.name).join(", ")}.` : "The user has no skill switched on here." }, 409);
  return c.json({ name: skill.name, when: skill.when, text: skill.body, revision: skill.updatedAt });
});

skillsApp.post("/", async (c) => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  return c.json(await addSkill(c.get("user").username, b), 201);
});

skillsApp.patch("/:id", async (c) => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const expected = b.expected;
  if (expected !== undefined && (typeof expected !== "number" || !Number.isSafeInteger(expected))) return c.json({ error: "Choose a version." }, 400);
  const skill = await updateSkill(c.get("user").username, c.req.param("id"), b, expected === undefined ? undefined : { expected });
  return skill ? c.json(skill) : c.json({ error: "Not found" }, 404);
});

skillsApp.delete("/:id", async (c) => {
  const version = c.req.query("expected");
  const expected = version === undefined ? undefined : Number(version);
  if (expected !== undefined && !Number.isSafeInteger(expected)) return c.json({ error: "Choose a version." }, 400);
  return (await removeSkill(c.get("user").username, c.req.param("id"), expected)) ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404);
});
