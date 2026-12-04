import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { StepsView } from "../../contracts/editor-steps";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "edit-steps-"));
process.env.CT_EDITOR_STEPS = path.resolve("editor-steps");
const { definePlugin, mountPlugins } = await import("../lib/plugin");
const { bundledPlugins, chosenSteps, editStepsApp } = await import("./steps");

const blur = definePlugin({
  id: "tiny-blur",
  editor: {
    steps: [{
      id: "blur", title: "Blur faces", about: "", order: 30, run: async () => ({}),
      options: [
        { id: "who", label: "What to blur", kind: "text", default: "everyone except me" },
        { id: "how", label: "How", kind: "choice", default: "blur", choices: [{ value: "blur", label: "Blur" }, { value: "pixels", label: "Pixels" }] },
      ],
    }],
  },
});
mountPlugins(new Hono(), [blur]);

const app = new Hono();
app.use("*", async (c, next) => { c.set("user" as never, { username: "me", role: "admin" } as never); await next(); });
app.route("/", editStepsApp);
const put = (id: string, body: unknown) => app.request(`/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("Settings → AI Editor's steps", () => {
  it("lists a loaded step on, in use, with its defaults; new edits take it", async () => {
    const view = (await (await app.request("/")).json()) as StepsView;
    expect(view.steps).toEqual([expect.objectContaining({ id: "blur", state: "on", use: true, values: { who: "everyone except me", how: "blur" } })]);
    expect(view.canAdd).toBe(false);   // not the Mac app's own server: the steps that come with the app are not offered
    expect(chosenSteps("me")).toEqual([{ id: "blur", values: { who: "everyone except me", how: "blur" } }]);
  });

  it("saves the person's values and use, and refuses what the step does not have", async () => {
    expect((await put("blur", { values: { who: "the people in the background" } })).status).toBe(200);
    expect((await put("blur", { values: { how: "smudge" } })).status).toBe(400);
    expect((await put("blur", { values: { colour: "red" } })).status).toBe(400);
    expect((await put("nope", { use: false })).status).toBe(400);
    expect(chosenSteps("me")).toEqual([{ id: "blur", values: { who: "the people in the background", how: "blur" } }]);
    await put("blur", { use: false });
    expect(chosenSteps("me")).toEqual([]);
  });

  it("puts nothing in a plug-ins folder off the Mac app's own server", async () => {
    expect((await app.request("/add/voice", { method: "POST" })).status).toBe(404);
  });

  it("on any server: every loaded plug-in that adds no step is a row, Installed, under the tool it names", async () => {
    mountPlugins(new Hono(), [blur, definePlugin({ id: "tiny-studio", name: "Tiny Studio", about: "The studio's own." }), definePlugin({ id: "tiny-faces", name: "Tiny Faces", kind: "tool" })]);
    try {
      const view = (await (await app.request("/")).json()) as StepsView;
      expect(view.canAdd).toBe(false);
      expect(view.steps.map((r) => [r.id, r.state])).toEqual([["blur", "on"], ["tiny-studio", "loaded"], ["tiny-faces", "loaded"]]);
      expect(view.steps[1]).toMatchObject({ title: "Tiny Studio", about: "The studio's own.", kind: "" });
      expect(view.steps[2]).toMatchObject({ title: "Tiny Faces", about: "", kind: "tool" });
      expect(view.steps[1]!.folder).toBeUndefined();
    } finally {
      mountPlugins(new Hono(), [blur]);
    }
  });

  it("reads the plug-ins that come with the app from their folders, without running them, each with its own kind", () => {
    expect(bundledPlugins()).toContainEqual({ folder: "voice", pluginId: "editor-voice", title: "Voice", about: "Cleans and levels the voice in every edit, on this computer", kind: "editor" });
    // its Community line: what it does, and that it uses the person's own Adobe account
    expect(bundledPlugins()).toContainEqual({
      folder: "adobe-enhance", pluginId: "adobe-enhance", title: "Adobe Enhance Speech", about: "Adobe's Enhance Speech in the Audio Enhancer, with your own Adobe account.", kind: "enhance",
    });
    // every folder names the tool it adds to (a team plug-in added later too); the steps name the AI Editor
    expect(bundledPlugins().filter((b) => !b.kind)).toEqual([]);
    expect(Object.fromEntries(bundledPlugins().map((b) => [b.folder, b.kind]))).toMatchObject({
      "adobe-enhance": "enhance",
      "blur-faces": "tool",
      colour: "editor",
      "face-refine": "editor",
      voice: "editor",
    });
  });

  it("on the Mac app's own server: Community gets every team plug-in, Settings → AI Editor only the loaded steps", async () => {
    const appFolder = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "edit-steps-app-"));
    // the team's folder: a step whose plugin.ts says no kind (an option's kind: "choice" must not stand in), and an engine
    const team = path.join(appFolder, "team");
    const plugin = (folder: string, text: string) => (mkdirSync(path.join(team, folder), { recursive: true }), writeFileSync(path.join(team, folder, "plugin.ts"), text));
    plugin("tiny-step", `export default definePlugin({ id: "tiny-step", name: "Tiny step", about: "A step.", editor: { steps: [{ id: "s", options: [{ id: "o", kind: "choice" }] }] } });`);
    plugin("tiny-enhance", `export default definePlugin({\n  id: "tiny-enhance",\n  name: "Tiny Enhance",\n  about: "Cleans voices.",\n  kind: "enhance",\n  routes,\n});`);
    Object.assign(process.env, { CT_LOCAL: "1", CT_APP_FOLDER: appFolder, CT_EDITOR_STEPS: team });
    try {
      const view = async () => (await (await app.request("/")).json()) as StepsView;
      const row = async (id: string) => (await view()).steps.find((r) => r.id === id);
      expect(await row("tiny-enhance")).toMatchObject({ title: "Tiny Enhance", about: "Cleans voices.", kind: "enhance", state: "add", folder: "tiny-enhance" });
      expect(await row("tiny-step")).toMatchObject({ kind: "", state: "add" });
      // Download: the folder goes into the plug-ins folder, the same road as a step's
      expect((await app.request("/add/tiny-enhance", { method: "POST" })).status).toBe(200);
      expect(existsSync(path.join(appFolder, "plugins", "tiny-enhance", "plugin.ts"))).toBe(true);
      expect((await row("tiny-enhance"))?.state).toBe("off");
      // switched on and loaded: Installed in Community, and no row of it among the steps
      mountPlugins(new Hono(), [blur, definePlugin({ id: "tiny-enhance", name: "Tiny Enhance" })]);
      expect((await row("tiny-enhance"))?.state).toBe("loaded");
      expect((await view()).steps.filter((r) => r.state === "on").map((r) => r.id)).toEqual(["blur"]);
    } finally {
      mountPlugins(new Hono(), [blur]);
      process.env.CT_EDITOR_STEPS = path.resolve("editor-steps");
      delete process.env.CT_LOCAL;
      delete process.env.CT_APP_FOLDER;
      rmSync(appFolder, { recursive: true, force: true });
    }
  });

  it("maps paired-computer steps to their pluginId and respects workspace-disabled plugin IDs in chosenSteps", async () => {
    const { pairDevice, setDeviceWork, touchDevice } = await import("../lib/devices");
    const { WORK_V } = await import("../../contracts/work");
    const pc = pairDevice("me", "Studio Mac");
    setDeviceWork(pc.device.id, { v: WORK_V, steps: ["face-refine", "voice", "s"] });
    touchDevice(pc.device.id);

    expect((await put("face-refine", { use: true })).status).toBe(200);
    expect((await put("voice", { use: true })).status).toBe(200);
    expect((await put("s", { use: true })).status).toBe(200);

    // Bundled editor-steps resolve face-refine → editor-face-refine and voice → editor-voice
    const view = (await (await app.request("/")).json()) as StepsView;
    expect(view.steps.find((r) => r.id === "face-refine")).toMatchObject({ onComputer: true, pluginId: "editor-face-refine", use: true });
    expect(view.steps.find((r) => r.id === "voice")).toMatchObject({ onComputer: true, pluginId: "editor-voice", use: true });

    expect(chosenSteps("me").map((c) => c.id)).toEqual(["face-refine", "voice", "s"]);
    expect(chosenSteps("me", ["editor-face-refine"]).map((c) => c.id)).toEqual(["voice", "s"]);
    expect(chosenSteps("me", ["voice"]).map((c) => c.id)).toEqual(["face-refine", "s"]);

    // Non-"editor-" custom plugin declaring step "s" (and nested option "o"): resolves step "s" → "tiny-step" without confusing options
    const customDir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "edit-steps-custom-"));
    mkdirSync(path.join(customDir, "tiny-step"), { recursive: true });
    writeFileSync(
      path.join(customDir, "tiny-step", "plugin.ts"),
      `export default definePlugin({ id: "tiny-step", name: "Tiny step", editor: { steps: [{ id: "s", options: [{ id: "o", kind: "choice" }] }] } });`,
    );
    process.env.CT_EDITOR_STEPS = customDir;
    try {
      const customView = (await (await app.request("/")).json()) as StepsView;
      expect(customView.steps.find((r) => r.id === "s")).toMatchObject({ onComputer: true, pluginId: "tiny-step" });
      expect(chosenSteps("me", ["tiny-step"]).map((c) => c.id)).toEqual(["face-refine", "voice"]);
    } finally {
      process.env.CT_EDITOR_STEPS = path.resolve("editor-steps");
      rmSync(customDir, { recursive: true, force: true });
    }
  });
});
