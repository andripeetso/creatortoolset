import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import type { EditStepChoice, EditStepDef, StepInfo, StepRow, StepsView } from "../../contracts/editor-steps";
import type { AuthVars } from "../auth";
import { listDevices } from "../lib/devices";
import { env } from "../lib/env";
import { folderPluginRows, folderPluginsEnabled, pluginsFolder } from "../lib/folder-plugins";
import { loadedPluginInfo, pluginEditorSteps } from "../lib/plugin";
import { writeJsonAtomic } from "../library/media/run";
import { lutsApp } from "./luts";

/**
 * The AI Editor's post-processing steps per account (contracts/editor-steps.ts): which ones new edits use, and with
 * which values. One file per account, $DATA_DIR/edit-steps/<user>.json. The plug-ins the team makes come with the app as
 * folders in editor-steps/ (in the Mac app: Resources/server/source/editor-steps): the steps, and others such as an Audio
 * Enhancer engine. Download in Community copies one into the person's plug-ins folder, and the Mac app's own alert
 * switches it on. Nothing in a folder runs before that.
 */

type Saved = Record<string, { use?: boolean; values?: Record<string, string> }>;
const fileOf = (user: string) => path.join(env.dataDir, "edit-steps", `${user}.json`);

function readSaved(user: string): Saved {
  try {
    return JSON.parse(readFileSync(fileOf(user), "utf8")) as Saved;
  } catch {
    return {};
  }
}

const valuesOf = (st: StepInfo, saved?: Record<string, string>): Record<string, string> =>
  Object.fromEntries((st.options ?? []).map((o) => [o.id, saved?.[o.id] ?? o.default]));

/** The folder the bundled plug-ins are in: beside the app's source in the Mac app, editor-steps/ in a checkout. */
const bundledDir = () => process.env.CT_EDITOR_STEPS ?? [path.resolve("source/editor-steps"), path.resolve("editor-steps")].find((d) => existsSync(d)) ?? "";

/**
 * The plug-ins that come with the app, read as text from each folder's plugin.ts (nothing in them runs): its plug-in id,
 * name, line and kind. The kind is read only before the first { or [ after the id, so a step option's kind never stands in.
 */
export function bundledPlugins(): { folder: string; pluginId: string; title: string; about: string; kind: string }[] {
  const root = bundledDir();
  if (!root) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((d) => {
    const file = path.join(root, d.name, "plugin.ts");
    if (!d.isDirectory() || !existsSync(file)) return [];
    const text = readFileSync(file, "utf8");
    const at = text.search(/\bid:\s*"/);
    const near = (key: string, upTo = 600) => new RegExp(`\\b${key}:\\s*"([^"]+)"`).exec(text.slice(at, at + upTo))?.[1];
    const pluginId = at < 0 ? undefined : near("id");
    const head = text.slice(at, at + 600).search(/[{[]/);
    return pluginId ? [{ folder: d.name, pluginId, title: near("name") ?? pluginId, about: near("about") ?? "", kind: near("kind", head < 0 ? 600 : head) ?? "" }] : [];
  });
}

/** Step ids declared inside a plugin.ts `steps: [...]` array, read as text without running it. */
function stepIdsInPluginText(text: string): string[] {
  const at = text.search(/\bsteps:\s*\[/);
  if (at < 0) return [];
  const start = text.indexOf("[", at);
  let depth = 0;
  let objDepth = 0;
  let inStr: string | null = null;
  let escaped = false;
  let chunk = "";
  const ids: string[] = [];
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (objDepth === 1 && depth === 1) chunk += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      if (objDepth === 1 && depth === 1) chunk += ch;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) break;
    } else if (ch === "{") {
      objDepth++;
      if (objDepth === 1 && depth === 1) chunk = "";
    } else if (ch === "}") {
      if (objDepth === 1 && depth === 1) {
        const m = /\bid:\s*["']([^"']+)["']/.exec(chunk);
        if (m?.[1]) ids.push(m[1]);
      }
      objDepth--;
    } else if (objDepth === 1 && depth === 1) {
      chunk += ch;
    }
  }
  return ids;
}

/** Maps step id → pluginId across bundled editor-steps/ and (on This Mac) the user's plug-ins folder, without running any code. */
function stepPluginsInDir(root: string, map: Map<string, string>): void {
  if (!root || !existsSync(root)) return;
  for (const d of readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith(".")) continue;
    const file = path.join(root, d.name, "plugin.ts");
    if (!existsSync(file)) continue;
    try {
      const text = readFileSync(file, "utf8");
      const at = text.search(/\bid:\s*"/);
      const pluginId = at < 0 ? undefined : /\bid:\s*"([^"]+)"/.exec(text.slice(at, at + 200))?.[1];
      if (!pluginId) continue;
      for (const stepId of stepIdsInPluginText(text)) if (!map.has(stepId)) map.set(stepId, pluginId);
    } catch {
      /* unreadable plugin folder */
    }
  }
}

/** Resolves the plugin id that provides `stepId`, if known from loaded, bundled, or folder plug-ins. */
function stepPluginMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of pluginEditorSteps()) map.set(s.id, s.pluginId);
  stepPluginsInDir(bundledDir(), map);
  if (folderPluginsEnabled()) stepPluginsInDir(pluginsFolder(), map);
  return map;
}

function pluginIdForStep(stepId: string, map: Map<string, string>, plugins: ReturnType<typeof loadedPluginInfo>): string | undefined {
  return map.get(stepId) ?? plugins.find((p) => p.id === stepId || p.id === `editor-${stepId}`)?.id;
}

/**
 * The loaded steps, then the plug-ins that come with the app (on the Mac app's own server): each one not loaded, and each
 * loaded one that adds no step; then, on every server, any other loaded plug-in that adds no step. Settings → AI Editor shows the "on" rows, Community all of them, each under its tool.
 */
export function stepsView(user: string): StepsView {
  const saved = readSaved(user);
  const loaded = pluginEditorSteps();
  const canAdd = folderPluginsEnabled();
  const rows: StepRow[] = loaded.map(({ run: _run, pluginId, ...info }) => ({
    ...info,
    pluginId,
    state: "on" as const,
    use: saved[info.id]?.use ?? true,
    values: valuesOf(info, saved[info.id]?.values),
  }));
  const withSteps = new Set(loaded.map((s) => s.pluginId));
  const plugins = loadedPluginInfo();
  const stepPlugins = stepPluginMap();
  // the person's own folder (the Mac app's own server): a plug-in from there has its folder, so its row gets the Mac app's switch
  const mine = canAdd ? folderPluginRows().filter((r) => r.id && r.folder) : [];
  const folderOf = (id: string) => mine.find((r) => r.id === id)?.folder;
  for (const r of rows) r.folder = folderOf(r.pluginId!);
  for (const s of availableSteps(user)) {
    if (!s.onComputer || rows.some((r) => r.id === s.id)) continue;
    const pluginId = pluginIdForStep(s.id, stepPlugins, plugins);
    rows.push({
      id: s.id,
      title: s.title,
      about: "",
      state: "on",
      onComputer: true,
      ...(pluginId ? { pluginId } : {}),
      use: saved[s.id]?.use === true,
      values: { ...(saved[s.id]?.values ?? {}) },
    } as StepRow);
  }
  if (canAdd) {
    const running = new Set(plugins.map((p) => p.id));
    for (const b of bundledPlugins()) {
      if (withSteps.has(b.pluginId)) continue;
      const state = running.has(b.pluginId) ? "loaded" : existsSync(path.join(pluginsFolder(), b.folder)) ? "off" : "add";
      rows.push({ id: b.pluginId, title: b.title, about: b.about, kind: b.kind, state, folder: b.folder, use: false, values: {} });
    }
  }
  // every other loaded plug-in that adds no step, on any server (one a hosted server is built with, in CT_PLUGINS): Installed
  for (const p of plugins) {
    if (withSteps.has(p.id) || rows.some((r) => r.id === p.id)) continue;
    rows.push({ id: p.id, title: p.name, about: p.about, kind: p.kind, state: "loaded", folder: folderOf(p.id), use: false, values: {} });
  }
  // one from the person's folder that was switched off stays listed, with its switch off
  for (const r of mine) {
    if (!r.on && !rows.some((x) => x.id === r.id || x.pluginId === r.id)) rows.push({ id: r.id!, title: r.name, about: r.about, state: "off", folder: r.folder, use: false, values: {} });
  }
  return { steps: rows, canAdd };
}

/** The steps a new edit of this account uses: loaded or on a paired computer, in use, with their values (lowest order first); none from a plug-in in `off` (off in the edit's workspace). */
export function chosenSteps(user: string, off: ReadonlyArray<string> = []): EditStepChoice[] {
  const saved = readSaved(user);
  const local = pluginEditorSteps();
  const localIds = new Set(local.map((s) => s.id));
  const chosen: EditStepChoice[] = local
    .filter((s) => (saved[s.id]?.use ?? true) && !off.includes(s.pluginId))
    .map((s) => ({ id: s.id, values: valuesOf(s, saved[s.id]?.values) }));
  const remote = availableSteps(user).filter((s) => s.onComputer && !localIds.has(s.id));
  if (remote.length) {
    const plugins = loadedPluginInfo();
    const stepPlugins = stepPluginMap();
    for (const s of remote) {
      const pluginId = pluginIdForStep(s.id, stepPlugins, plugins);
      if (off.includes(s.id) || (pluginId && off.includes(pluginId)) || off.includes(`editor-${s.id}`)) continue;
      if (saved[s.id]?.use !== true) continue;
      chosen.push({ id: s.id, values: { ...(saved[s.id]?.values ?? {}) } });
    }
  }
  return chosen;
}

const MAX_STEPS = 20;
const short = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/**
 * Checks a list of step choices into the shape an edit and an editing style keep. A step loaded here gets a value for
 * each of its options (the one sent when valid, else its default); one only on a computer is kept as sanitized strings.
 */
export function cleanSteps(given: unknown): EditStepChoice[] | string {
  if (!Array.isArray(given) || given.length > MAX_STEPS) return `steps is a list of at most ${MAX_STEPS}`;
  const loaded = pluginEditorSteps();
  const out: EditStepChoice[] = [];
  for (const g of given as { id?: unknown; values?: unknown }[]) {
    if (!g || !short(g.id, 100) || !g.id || out.some((x) => x.id === g.id)) return "Each step has its own id";
    const sent = g.values && typeof g.values === "object" && !Array.isArray(g.values) ? (g.values as Record<string, unknown>) : {};
    const st = loaded.find((s) => s.id === g.id);
    const values = st
      ? Object.fromEntries(
          (st.options ?? []).map((o) => {
            const v = sent[o.id];
            const ok = short(v, 2000) && (o.kind !== "choice" || !!o.choices?.some((c) => c.value === v));
            return [o.id, ok ? (v as string) : o.default];
          }),
        )
      : (Object.fromEntries(Object.entries(sent).filter(([k, v]) => k.length <= 100 && short(v, 2000)).slice(0, MAX_STEPS)) as Record<string, string>);
    out.push({ id: g.id, values });
  }
  return out;
}

/**
 * Every post-processing step available to `owner`: those loaded on this server, plus any step id reported by one of
 * `owner`'s paired computers (e.g. a hosted server where a step like face refinement runs on the person's Mac).
 */
export function availableSteps(owner: string): EditStepDef[] {
  const out: EditStepDef[] = pluginEditorSteps().map((s) => ({
    id: s.id,
    title: s.title,
    ...(s.options?.length ? { options: s.options } : {}),
  }));
  const seen = new Set(out.map((s) => s.id));
  for (const d of listDevices((x) => x.owner === owner)) {
    for (const id of d.work?.steps ?? []) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, title: id, onComputer: true });
    }
  }
  return out;
}

/** A change to one loaded or paired-computer step's use or values, or what is wrong with it. */
export async function changeStep(user: string, id: string, body: Record<string, unknown>): Promise<string | null> {
  const st = pluginEditorSteps().find((s) => s.id === id);
  const remote = st ? undefined : availableSteps(user).find((s) => s.id === id);
  if (!st && !remote) return "No such step in this app";
  const saved = readSaved(user);
  const next = { ...saved[id] };
  if (body.use !== undefined) {
    if (typeof body.use !== "boolean") return "use is true or false";
    next.use = body.use;
  }
  if (body.values !== undefined) {
    const given = body.values as Record<string, unknown>;
    if (!given || typeof given !== "object" || Array.isArray(given)) return "values is an object";
    if (st) {
      const values = { ...next.values };
      for (const [k, v] of Object.entries(given)) {
        const o = st.options?.find((x) => x.id === k);
        if (!o) return `${st.title} has no option "${k}"`;
        if (typeof v !== "string" || v.length > 2000) return `${o.label}: a text of at most 2000 characters`;
        if (o.kind === "choice" && !o.choices?.some((c) => c.value === v)) return `${o.label} is one of ${o.choices?.map((c) => c.value).join(", ")}`;
        values[k] = v;
      }
      next.values = values;
    } else {
      const merged = { ...next.values };
      for (const [k, v] of Object.entries(given)) {
        if (k.length <= 100 && short(v, 2000)) merged[k] = v;
      }
      next.values = Object.fromEntries(Object.entries(merged).slice(0, MAX_STEPS));
    }
  }
  await mkdir(path.dirname(fileOf(user)), { recursive: true });
  await writeJsonAtomic(fileOf(user), { ...saved, [id]: next });
  return null;
}

export const editStepsApp = new Hono<{ Variables: AuthVars }>();

editStepsApp.get("/", (c) => c.json(stepsView(c.get("user").username)));
// the LUTs added under Colour (luts.ts)
editStepsApp.route("/luts", lutsApp);

editStepsApp.put("/:id", async (c) => {
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const user = c.get("user").username;
  const why = await changeStep(user, c.req.param("id"), body);
  if (why) return c.json({ error: why, code: "invalid" }, 400);
  return c.json(stepsView(user));
});

/** Download: the plug-in's folder goes into the plug-ins folder (once). Switching it on is the Mac app's, in its own alert. */
editStepsApp.post("/add/:folder", async (c) => {
  if (!folderPluginsEnabled() || c.get("user").role !== "admin") return c.json({ error: "Not found" }, 404);
  const b = bundledPlugins().find((x) => x.folder === c.req.param("folder"));
  if (!b) return c.json({ error: "No such plug-in", code: "invalid" }, 400);
  const dest = path.join(pluginsFolder(), b.folder);
  if (!existsSync(dest)) await cp(path.join(bundledDir(), b.folder), dest, { recursive: true });
  return c.json({ folder: b.folder });
});
