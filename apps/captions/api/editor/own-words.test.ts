import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { EditingStyle, EditingStylesView } from "../../contracts/editor-styles";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "own-words-test-"));
process.env.APP_SECRET = "own-words-test-secret";

const { createUser } = await import("../users");
const app = (await import("../boot")).default;
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { pairDevice } = await import("../lib/devices");
const { saveSettings } = await import("../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../contracts/providers");
const { routeOf, runInChat } = await import("../assistant");

const ana = createUser("ana", "password1", { role: "admin" });
const mac = pairDevice("ana", "Ana's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ana");

const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const cookie = (await app.request("/api/auth/login", { method: "POST", ...json({ username: "ana", password: "password1" }) })).headers.get("set-cookie")!.split(";")[0]!;
const site = (route: string, method = "GET", body?: unknown) => app.request(route, { method, ...(body === undefined ? { headers: { cookie } } : json(body, { cookie })) });
const styles = async () => ((await (await site("/api/editor/styles")).json()) as EditingStylesView).styles;
const styleOf = async (id: string) => (await styles()).find((s) => s.id === id)!;
const newChat = async () => expect((await site("/api/assistant", "DELETE")).status).toBe(200);

const tool = async (authorization: string, name: string, args: Record<string, unknown> = {}) => {
  const res = await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization }) });
  const r = ((await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;
  const text = r.content[0]!.text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { error: !!r.isError, text, value: (r.isError || !/^[[{]/.test(text) ? text : JSON.parse(text)) as any };
};

type Job = { id: string; mcp: { token: string } };
const claim = async () => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as Job;
const turn = async (text: string, pasted: string[] = []) => {
  const body = { text, ...(pasted.length ? { pasted: pasted.map((t, i) => ({ name: `Paste ${i + 1}`, text: t })) } : {}) };
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json(body, { cookie }) })).status).toBe(202);
  const job = await claim();
  return {
    token: `Bearer ${job.mcp.token}`,
    end: async (said = "Done.") => {
      await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: said }, { authorization: `Bearer ${mac.token}` }) });
      await vi.waitFor(async () => expect(((await (await site("/api/assistant")).json()) as { messages: Array<{ status?: string }> }).messages.at(-1)!.status).toBe("done"));
    },
  };
};

describe.skipIf(rootReplaced)("own-words.ts assistant synthesis and workspace distillation", () => {
  it("allows multi-line synthesis combining phrases across multiple user messages in the same chat", async () => {
    await newChat();
    const t1 = await turn("Keep every interview breath natural and never jump-cut mid-thought.");
    await t1.end();
    const t2 = await turn("Use subtle documentary lower thirds with clean sans typography.");
    const saved = await tool(t2.token, "editor_style_save", {
      name: "Doc multi-turn",
      notes: "Keep every interview breath natural and never jump-cut mid-thought\nUse subtle documentary lower thirds with clean sans typography",
    });
    expect(saved.error).toBe(false);
    expect((await styleOf(saved.value.id)).notes).toBe(
      "Keep every interview breath natural and never jump-cut mid-thought\nUse subtle documentary lower thirds with clean sans typography",
    );
    await t2.end();
  });

  it("allows explicit user-requested synthesis grounded in chat/paste context while still refusing ungrounded hallucinations", async () => {
    await newChat();
    const t1 = await turn("For my YouTube essays I love wide calm establishing frames, steady voiceover pacing, and clean chapter cards.");
    await t1.end();
    const t2 = await turn("Distill our discussion into clean style notes for my essay style.");
    const ok = await tool(t2.token, "editor_style_save", {
      name: "YouTube Essay",
      notes: "Wide calm establishing frames, steady voiceover pacing, clean chapter cards for YouTube essays.",
    });
    expect(ok.error).toBe(false);
    expect((await styleOf(ok.value.id)).notes).toContain("Wide calm establishing frames");

    // Completely ungrounded text is still refused even when synthesis was requested
    const hallucinated = await tool(t2.token, "editor_style_save", {
      name: "Hallucinated",
      notes: "Aggressive strobe flashes with neon cyberpunk glitches and airhorn drops.",
    });
    expect(hallucinated.error).toBe(true);
    await t2.end();
  });

  it("allows clean distillation of saved workspace context docs into style notes", async () => {
    const proj = (await (await site("/api/workshop/projects", "POST", {
      name: "Northwind Studio",
      notes: "Brand tone: cinematic outdoor filmmaking, natural ambient soundscapes, warm golden-hour color grade, and minimal unobtrusive titles.",
    })).json()) as { id: string };
    expect(proj.id).toBeTruthy();

    await newChat();
    const t = await turn("Create an editing style matching our workspace brand guidelines.");
    const saved = await tool(t.token, "editor_style_save", {
      name: "Northwind Outdoor",
      notes: "Cinematic outdoor filmmaking with natural ambient soundscapes, warm golden-hour color grade, and minimal unobtrusive titles.",
    });
    expect(saved.error).toBe(false);
    expect((await styleOf(saved.value.id) as EditingStyle).notes).toContain("golden-hour");
    await t.end();
  });

  it("still refuses non-empty notes on unattended scheduled runs while allowing empty/omitted notes", async () => {
    const run = runInChat("ana", {
      task: { id: "t-sched", name: "Nightly" },
      prompt: "Distill a style with calm landscape framing and gentle acoustic pacing",
      preface: "",
      fresh: true,
      route: routeOf("ana", true)!,
      url: "http://localhost/api/mcp",
    });
    const job = await claim();
    const refused = await tool(`Bearer ${job.mcp.token}`, "editor_style_save", {
      name: "Scheduled Notes",
      notes: "Calm landscape framing and gentle acoustic pacing",
    });
    expect(refused.error).toBe(true);
    const allowedEmpty = await tool(`Bearer ${job.mcp.token}`, "editor_style_save", {
      name: "Scheduled No Notes",
    });
    expect(allowedEmpty.error).toBe(false);
    await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Done." }, { authorization: `Bearer ${mac.token}` }) });
    await run;
  });
});
