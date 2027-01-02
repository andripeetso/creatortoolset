import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-"));
process.env.APP_SECRET = "assistant-test-secret";
// a team for "a chat's workspace": owen owns it and mia is a member (their accounts are made there)
const member = (username: string, role: string) => ({ username, role, ai: "own", budgetUsd: 0, joinedAt: 0 });
writeFileSync(
  path.join(process.env.DATA_DIR, "workspaces.json"),
  JSON.stringify({ workspaces: [{ id: "team-1", name: "Team", plan: "team", comped: false, createdAt: 0, members: [member("owen", "owner"), member("mia", "member")] }], invites: [], spend: {} }),
);

const { createUser, newApiKey } = await import("./users");
const app = (await import("./boot")).default;
const { mintJobToken, jobTokenUser, revokeJobTokens } = await import("./auth");
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");

/** A loaded plug-in whose source is the install's Media Library (LibrarySource.main): a drop "for the library" is refused there. */
const pluggedLibrary = !!(await import("./library/sources")).mainSource();
const ana = createUser("ana", "password1");
const noAi = createUser("nico", "password1");
const fullKey = `Bearer ${newApiKey(ana, "full")}`;
// ana's Media Library is set up (setupAt): use_file to the library answers the setup card until it is (UNIFIED-PRD 4.8)
(await import("./library/db")).libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_ana', 'ana', 'Library', 'local', ?, 0)").run(JSON.stringify({ setupAt: "2026-11-01T00:00:00.000Z" }));

const cookieOf = async (username: string) => {
  const r = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  return r.headers.get("set-cookie")!.split(";")[0]!;
};

/** Ana's Mac, paired and running Claude Code as her own provider. */
const mac = pairDevice("ana", "Ana's Mac");
await saveSettings(
  { ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] },
  "ana",
);

const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const rpc = (token: string, name: string, args: Record<string, unknown> = {}) =>
  app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization: `Bearer ${token}` }) });
/** A tool's answer as text; a refused call (401 from the gate, no JSON-RPC result) counts as an error. */
const toolOf = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = (await (await rpc(token, name, args)).json()) as { result?: { content: Array<{ text: string }>; isError?: boolean }; error?: unknown };
  if (!r.result) return { error: true, text: JSON.stringify(r) };
  return { error: !!r.result.isError, text: r.result.content[0]!.text };
};

/** The newest "assistant" notice this account's open docks were sent (the change stream's hello, api/lib/sync.ts). */
const noticed = async (cookie: string) => {
  const reader = (await app.request("/api/sync/events", { headers: { cookie } })).body!.getReader();
  const hello = new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  return (JSON.parse(/^data: (.*)$/m.exec(hello)![1]!) as { topics: Record<string, number> }).topics.assistant ?? 0;
};

afterEach(() => {
  vi.useRealTimers();
});

describe("the assistant's job token", () => {
  it("opens /api/mcp and nothing else, and not a Full key's routes", async () => {
    const token = mintJobToken("ana", "turn-1");
    expect(token).toMatch(/^ctj_[a-f0-9]{48}$/);
    const job = `Bearer ${token}`;
    expect((await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: job }) })).status).toBe(200);
    // not a Full key, so never a key that could rotate: and nothing outside /api/mcp
    expect((await app.request("/api/workshop/projects", { headers: { authorization: job } })).status).toBe(401);
    expect((await app.request("/api/service-keys", { headers: { authorization: job } })).status).toBe(401);
    expect((await app.request("/api/providers", { headers: { authorization: job } })).status).toBe(401);
    expect((await app.request("/api/devices", { headers: { authorization: job } })).status).toBe(401);
    expect((await app.request("/api/my-keys/DEEPGRAM_API_KEY", { method: "PUT", ...json({ value: "x" }, { authorization: job }) })).status).toBe(401);
    expect((await app.request("/api/assistant", { headers: { authorization: job } })).status).toBe(401);
    revokeJobTokens("turn-1");
  });

  it("the assistant tools are for the job alone, and the Full key doesn't see them", async () => {
    const list = (await (await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: fullKey }) })).json()) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name)).not.toContain("navigate");
    expect((await toolOf(newApiKey(ana, "full"), "navigate", { path: "/workshop" })).error).toBe(true);
  });
});

describe("before an AI is connected", () => {
  it("no model call, no job, and the dock says to connect one", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    process.env.ANTHROPIC_API_KEY = "sk-test-not-used";
    const cookie = await cookieOf("nico");
    const view = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { provider: string; messages: unknown[] };
    expect(view.provider).toBe("none");
    const r = await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "hello" }, { cookie }) });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { code: string }).code).toBe("NO_PROVIDER");
    expect(spy).not.toHaveBeenCalled();
    delete process.env.ANTHROPIC_API_KEY;
    spy.mockRestore();
  });

  it("a Codex-only user gets an answer with the app's tools: a job token for the turn, revoked after, and no asks", async () => {
    const { NO_TOOLS_NOTE } = await import("./assistant");
    const nicoMac = pairDevice("nico", "Nico's Mac");
    const ai = (driver: string, name: string) => saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: driver, driver, name, enabled: true, device: nicoMac.device.id }], default: { instance: driver, model: "gpt-x", effort: "high" } }, "nico");
    await ai("codex", "Codex");
    const cookie = await cookieOf("nico");
    const r = await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "hello" }, { cookie }) });
    expect(r.status).toBe(202);
    const device = { authorization: `Bearer ${nicoMac.token}` };
    type Job = { id: string; driver?: string; model?: string; system: string; mcp?: { url: string; token: string }; asks?: boolean };
    const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) })).json()) as Job;
    expect(job.driver).toBe("codex");
    expect(job.model).toBe("gpt-x");
    expect(job.mcp?.url).toMatch(/\/api\/mcp$/);
    expect(jobTokenUser(`Bearer ${job.mcp!.token}`)?.username).toBe("nico");
    expect(job.asks).toBe(true);
    expect(job.system).not.toContain(NO_TOOLS_NOTE.trim());
    // the dock shows no "· no app tools" (AssistantDock: only for an AI with none)
    expect(((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { aiName: string; tools: boolean })).toMatchObject({ aiName: "Codex", tools: true });
    await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Hi from Codex." }, device) });
    // the turn's reply is written once its promise settles, a tick after the Mac's answer
    let last: { role: string; text: string; status?: string } | undefined;
    for (let i = 0; i < 50 && last?.status !== "done"; i++) {
      await new Promise((res) => setTimeout(res, 20));
      last = ((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ role: string; text: string; status?: string }> }).messages.at(-1);
    }
    expect(last).toMatchObject({ role: "assistant", text: "Hi from Codex.", status: "done" });
    expect(jobTokenUser(`Bearer ${job.mcp!.token}`)).toBeNull();
    // Gemini CLI, Grok, Antigravity and OpenCode get the app's tools + Mac harness tools the same way
    for (const [driver, name] of [["gemini", "Gemini"], ["grok", "Grok"], ["antigravity", "Antigravity"], ["opencode", "OpenCode"]]) {
      await ai(driver, name);
      await app.request("/api/assistant/turn", { method: "POST", ...json({ text: `hello ${driver}` }, { cookie }) });
      const turn = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) })).json()) as Job;
      expect(turn).toMatchObject({ driver });
      expect(jobTokenUser(`Bearer ${turn.mcp!.token}`)?.username).toBe("nico");
      expect(turn.asks).toBe(true);
      expect(turn.system).not.toContain(NO_TOOLS_NOTE.trim());
      await app.request(`/api/devices/relay/${turn.id}/done`, { method: "POST", ...json({ text: "Hi." }, device) });
      await vi.waitFor(() => expect(jobTokenUser(`Bearer ${turn.mcp!.token}`)).toBeNull());
    }
    // an AI with no tools (Muse Code) answers from the message alone: no token, the note, and the dock says so
    await ai("musecode", "Muse Code");
    await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "hello again" }, { cookie }) });
    const plain = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) })).json()) as Job;
    expect(plain.mcp).toBeUndefined();
    expect(plain.system).toContain(NO_TOOLS_NOTE.trim());
    expect(((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { tools: boolean }).tools).toBe(false);
    await app.request(`/api/devices/relay/${plain.id}/done`, { method: "POST", ...json({ text: "Hi." }, device) });
  });
});

describe("the dock's prompt", () => {
  it("organizes even a single carousel in a named Section and exports its slides individually", async () => {
    const { MAC_NOTE } = await import("./assistant");
    expect(MAC_NOTE).toContain("including the first or only version");
    expect(MAC_NOTE).toContain("object.wrapInSection");
    expect(MAC_NOTE).toContain("Batch the slide exports in one ct-designer run");
    expect(MAC_NOTE).toContain('"command":"file.export"');
    expect(MAC_NOTE).toContain("Preserve all four margins");
  });
  it("asks about the format for each new picture and keeps the choice for edits", async () => {
    const { MAC_NOTE } = await import("./assistant");
    expect(MAC_NOTE).toContain('offer_choices "Just the image" / "Editable in the Designer"');
    expect(MAC_NOTE).toContain("Keep their choice for revisions of that picture");
    expect(MAC_NOTE).toContain("Ask again for a different deliverable");
  });
  it("carries facts about the app and its tools, short replies and no made-up causes, no setup flow rule", async () => {
    const { NO_TOOLS_SYSTEM, SYSTEM } = await import("./assistant");
    expect(SYSTEM).toContain("Creator Toolset");
    expect(SYSTEM).toContain("ask_secret");
    expect(SYSTEM).not.toMatch(/one sentence|one step|one thing at a time/i);
    expect(SYSTEM).toContain("1 to 3 short lines");
    expect(SYSTEM).toContain("plain, everyday language for content creators");
    expect(SYSTEM).toContain("Never wrap ordinary words, settings, numbers, or aspect ratios in backticks");
    expect(NO_TOOLS_SYSTEM).toContain("plain everyday language");
    expect(SYSTEM).toContain("never tell the user to open Creator Toolset");
    // what it lists is linked by its app path, so a phone or the dock can open it
    for (const page of ["/review/<id>", "/editor/<id>", "/workshop/sessions/<id>"]) expect(SYSTEM).toContain(`(${page}`);
  });
});

describe("a turn", () => {
  it("queues a relay job with mcp set, and the Mac's answer lands; the token is revoked after", async () => {
    const cookie = await cookieOf("ana");
    const r = await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Set me up" }, { cookie }) });
    expect(r.status).toBe(202);
    const wait = await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) });
    expect(wait.status).toBe(200);
    const job = (await wait.json()) as { id: string; mcp?: { url: string; token: string }; user: string };
    expect(job.mcp?.url).toMatch(/\/api\/mcp$/);
    expect(job.mcp?.token).toMatch(/^ctj_/);
    expect(job.user).toContain("Set me up");
    expect(job.user).not.toContain(job.mcp!.token);
    // the job's token opens the MCP tools for this account
    expect((await toolOf(job.mcp!.token, "setup_status")).error).toBe(false);
    // each tool it uses shows under the reply as it works; the same tool again stays one line
    const sent = await noticed(cookie);
    await toolOf(job.mcp!.token, "setup_status");
    await toolOf(job.mcp!.token, "navigate", { path: "/review" });
    const working = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ steps?: string[] }> };
    expect(working.messages.at(-1)?.steps).toEqual(["Checking what's set up", "Opening Review"]);
    // the dock is told as the reply is written and when it ends, with no request of its own: it never asks on a timer
    const written = await noticed(cookie);
    expect(written).toBeGreaterThan(sent);
    const done = await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Hello, let's start." }, { authorization: `Bearer ${mac.token}` }) });
    expect(done.status).toBe(200);
    const view = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ role: string; text: string; status?: string }> };
    expect(view.messages.at(-1)).toMatchObject({ role: "assistant", text: "Hello, let's start.", status: "done" });
    expect(await noticed(cookie)).toBeGreaterThan(written);
    expect((await toolOf(job.mcp!.token, "setup_status")).error).toBe(true);
    const onDisk = readFileSync(path.join(process.env.DATA_DIR!, "assistant", "ana.json"), "utf-8");
    expect(onDisk).not.toContain(job.mcp!.token);
  });
});

describe("history", () => {
  it("New chat keeps the old one; it opens again (the current one kept in its place) and deletes for good", async () => {
    const cookie = await cookieOf("ana");
    const get = async (r: Promise<Response> | Response) => (await (await r).json()) as { messages: Array<{ text: string }>; past: Array<{ id: string; title: string; count: number }> };
    const before = await get(app.request("/api/assistant", { headers: { cookie } }));
    expect(before.messages.length).toBeGreaterThan(0);
    const fresh = await get(app.request("/api/assistant", { method: "DELETE", headers: { cookie } }));
    expect(fresh.messages).toEqual([]);
    const kept = fresh.past[0]!;
    expect(kept.count).toBe(before.messages.length);
    expect(kept.title).toBe(before.messages.find((m) => (m as { role?: string }).role === "user")!.text);
    // a new chat with nothing in it isn't kept
    expect((await get(app.request("/api/assistant", { method: "DELETE", headers: { cookie } }))).past.length).toBe(fresh.past.length);
    const back = await get(app.request(`/api/assistant/past/${kept.id}/open`, { method: "POST", headers: { cookie } }));
    expect(back.messages.map((m) => m.text)).toEqual(before.messages.map((m) => m.text));
    expect(back.past.find((p) => p.id === kept.id)).toBeUndefined();
    await app.request("/api/assistant", { method: "DELETE", headers: { cookie } });
    const again = await get(app.request("/api/assistant", { headers: { cookie } }));
    const gone = await get(app.request(`/api/assistant/past/${again.past[0]!.id}`, { method: "DELETE", headers: { cookie } }));
    expect(gone.past.length).toBe(again.past.length - 1);
    expect((await app.request(`/api/assistant/past/${again.past[0]!.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(404);
  });
});

describe("the chats kept", () => {
  it("finds a reply's computer in the open chat first, then in the first matching earlier chat", async () => {
    const { computerOfTurn } = await import("./assistant");
    const dir = path.join(process.env.DATA_DIR!, "assistant");
    mkdirSync(dir, { recursive: true });
    const reply = (id: string, computer: string) => ({ id, role: "assistant", status: "done", text: "Done", at: 1, runner: { computer, url: "" } });
    const past = [
      { id: "newer", messages: [reply("shared", "second"), reply("archived", "first")] },
      { id: "older", messages: [reply("archived", "later"), { ...reply("old", "original"), status: "error", interrupted: true }] },
    ];
    writeFileSync(path.join(dir, "lookup.json"), JSON.stringify({ messages: [reply("shared", "current")], past }));
    expect(computerOfTurn("lookup", "shared")).toBe("current");
    expect(computerOfTurn("lookup", "archived")).toBe("first");
    expect(computerOfTurn("lookup", "old")).toBe("original");
    expect(computerOfTurn("lookup", "missing")).toBeUndefined();
  });

  it("a chat pushed past the ones kept goes with its pictures; the kept ones keep theirs", async () => {
    const { PAST_KEPT } = await import("./assistant");
    createUser("lea", "password1");
    const dir = path.join(process.env.DATA_DIR!, "assistant");
    const pics = path.join(dir, "images", "lea");
    mkdirSync(pics, { recursive: true });
    const oldest = "00000000-0000-4000-8000-000000000001";
    const kept = "00000000-0000-4000-8000-000000000002";
    const chat = (n: number, image?: string) => ({
      id: `chat-${n}`,
      messages: [{ id: `m-${n}`, role: "user", text: `Tiny Acrobatics plan ${n}`, at: n, ...(image ? { images: [{ id: image, name: "board.png" }] } : {}) }],
    });
    const past = Array.from({ length: PAST_KEPT }, (_, i) => chat(i, i === PAST_KEPT - 1 ? oldest : i === PAST_KEPT - 2 ? kept : undefined));
    writeFileSync(path.join(dir, "lea.json"), JSON.stringify({ messages: chat(999).messages, past }));
    for (const id of [oldest, kept]) writeFileSync(path.join(pics, `${id}.png`), "png");
    const r = await app.request("/api/assistant", { method: "DELETE", headers: { cookie: await cookieOf("lea") } });
    expect(((await r.json()) as { past: unknown[] }).past.length).toBe(PAST_KEPT);
    expect(existsSync(path.join(pics, `${oldest}.png`))).toBe(false);
    expect(existsSync(path.join(pics, `${kept}.png`))).toBe(true);
  });
});

describe("stop", () => {
  it("stops the running reply: it ends as stopped and the next message can go", async () => {
    const cookie = await cookieOf("ana");
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Long one" }, { cookie }) })).status).toBe(202);
    const r = await app.request("/api/assistant/stop", { method: "POST", headers: { cookie } });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { messages: Array<{ text: string; status?: string }> }).messages.at(-1)).toMatchObject({ text: "*Stopped.*", status: "done" });
    expect((await app.request("/api/assistant/stop", { method: "POST", headers: { cookie } })).status).toBe(404);
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Next" }, { cookie }) })).status).toBe(202);
    await app.request("/api/assistant/stop", { method: "POST", headers: { cookie } });
  });
});

describe("ask_secret and navigate", () => {
  it("ask_secret never stores or forwards a value; the saved key is recorded as its last four", async () => {
    const token = mintJobToken("ana", "turn-secret");
    const asked = await toolOf(token, "ask_secret", { env: "DEEPGRAM_API_KEY", why: "transcripts", value: "sk-LEAK-value-ab12" });
    expect(asked.error).toBe(false);
    expect(asked.text).not.toContain("LEAK");
    expect((await toolOf(token, "ask_secret", { env: "NOT_A_KEY", why: "x" })).error).toBe(true);
    const cookie = await cookieOf("ana");
    const pending = (await (await app.request("/api/assistant", { headers: { cookie } })).text());
    expect(pending).toContain("DEEPGRAM_API_KEY");
    expect(pending).not.toContain("LEAK");
    // the dock saves the key itself, straight to my-keys
    await app.request("/api/my-keys/DEEPGRAM_API_KEY", { method: "PUT", ...json({ value: "sk-SAVED-key-ab12" }, { cookie }) });
    const saved = await app.request("/api/assistant/saved", { method: "POST", ...json({ env: "DEEPGRAM_API_KEY" }, { cookie }) });
    const body = await saved.text();
    expect(body).toContain("Deepgram key saved (…ab12)");
    expect(body).not.toContain("SAVED-key");
    const onDisk = readFileSync(path.join(process.env.DATA_DIR!, "assistant", "ana.json"), "utf-8");
    expect(onDisk).not.toContain("LEAK");
    expect(onDisk).not.toContain("SAVED-key");
    revokeJobTokens("turn-secret");
  });

  it("navigate takes only a relative path of this app", async () => {
    const token = mintJobToken("ana", "turn-nav");
    for (const bad of ["https://evil.example/x", "//evil.example", "/\\evil.example", "javascript:alert(1)", "workshop", "/a b"]) {
      expect((await toolOf(token, "navigate", { path: bad })).error, bad).toBe(true);
    }
    const ok = await toolOf(token, "navigate", { path: "/workshop/sessions/abc?tab=1" });
    expect(ok.error).toBe(false);
    expect(ok.text).toContain("/workshop/sessions/abc?tab=1");
    const cookie = await cookieOf("ana");
    expect(((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { navigate: string }).navigate).toBe("/workshop/sessions/abc?tab=1");
    await app.request("/api/assistant/navigated", { method: "POST", headers: { cookie } });
    expect(((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { navigate: string | null }).navigate).toBeNull();
    revokeJobTokens("turn-nav");
  });
});

describe("pictures, pastes and the page a message comes from", () => {
  // a 1×1 PNG
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const imagesOf = (u: string) => path.join(process.env.DATA_DIR!, "assistant", "images", u);
  const claim = async () => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; user: string; files?: Record<string, string> };
  const finish = (id: string) => app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text: "Done." }, { authorization: `Bearer ${mac.token}` }) });
  let imageId = "";

  it("a picture and a paste go to the Mac as files the prompt names, with the page and the highlight as facts", async () => {
    const cookie = await cookieOf("ana");
    const r = await app.request("/api/assistant/turn", {
      method: "POST",
      ...json(
        {
          text: "",
          images: [{ name: "Shot.png", type: "image/png", data: png }],
          pasted: [{ name: "Notes", text: "Tiny Acrobatics plan" }],
          context: { path: "/review/abc", title: "Review", selection: "the second hook", visible: "Tiny Acrobatics: rolls" },
        },
        { cookie },
      ),
    });
    expect(r.status).toBe(202);
    const job = await claim();
    const folderKey = Object.keys(job.files!).find((k) => k.endsWith("-shot.png"))!;
    expect(folderKey).toMatch(/^attached\/[0-9a-f]{8}\/01-shot\.png$/);
    const script = Object.keys(job.files!).find(k => k.startsWith("pasted/"))!;
    expect(script).toMatch(/^pasted\/[a-f0-9-]{36}\/01-notes\.txt$/);
    expect(job.files).toEqual({ [folderKey]: `base64:${png}`, [script]: "Tiny Acrobatics plan" });
    expect(job.user).toContain(folderKey);
    expect(job.user).toContain(script);
    expect(job.user).toContain("The user is on /review/abc (page title: Review). On screen: Tiny Acrobatics: rolls");
    expect(job.user).toContain("They highlighted this on the page: «the second hook»");
    // Claude's own reads show under the reply; its MCP calls (mcp.ts notes those) and "Thinking" don't
    for (const label of ["Read attached/01-shot.png", "mcp__creator-toolset__list_reviews", "Thinking"])
      await app.request(`/api/devices/relay/${job.id}/step`, { method: "POST", ...json({ label }, { authorization: `Bearer ${mac.token}` }) });
    const view = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ id: string; images?: Array<{ id: string; name: string }>; pasted?: string[]; quote?: string; steps?: string[] }> };
    expect(view.messages.at(-1)?.steps).toEqual(["Read attached/01-shot.png"]);
    const ask = view.messages.at(-2)!;
    expect(ask).toMatchObject({ pasted: ["Notes"], quote: "the second hook" });
    imageId = ask.images![0]!.id;
    expect(ask.images![0]!.name).toBe("Shot.png");
    expect(folderKey).toBe(`attached/${ask.id.slice(0, 8)}/01-shot.png`);
    expect(statSync(path.join(imagesOf("ana"), `${imageId}.png`)).mode & 0o777).toBe(0o600);
    expect((await finish(job.id)).status).toBe(200);

    // the next turn still has the earlier picture at its stable path (the pastes go with their turn only), and the history names that path
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "And now?" }, { cookie }) })).status).toBe(202);
    const next = await claim();
    expect(next.files).toEqual({ [folderKey]: `base64:${png}` });
    expect(next.user).toContain(`User: [1 picture in attached/${ask.id.slice(0, 8)}/: 01-shot.png] [pasted: Notes]`);
    expect(next.user).not.toContain("highlighted");
    await finish(next.id);
  });

  it("a folder dropped in the Mac app goes as its path: told to the AI, shown on the message, named in later turns", async () => {
    const cookie = await cookieOf("ana");
    const folder = "/Users/you/Movies/Tiny Acrobatics shoot";
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Edit this", paths: [folder] }, { cookie }) })).status).toBe(202);
    const job = await claim();
    expect(job.user).toContain(`The user dropped a folder from their computer: ${JSON.stringify(folder)} (its path there).`);
    // the chat's earlier picture stays in the folder; a folder itself travels as its path only
    expect(Object.keys(job.files ?? {})).toEqual([expect.stringMatching(/^attached\/[0-9a-f]{8}\/01-shot\.png$/)]);
    const view = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ folders?: string[] }> };
    expect(view.messages.at(-2)?.folders).toEqual([folder]);
    await finish(job.id);
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Go" }, { cookie }) })).status).toBe(202);
    const next = await claim();
    expect(next.user).toContain(`User: Edit this [folder: ${folder}]`);
    await finish(next.id);
    for (const paths of [["Movies/shoot"], ["/a\nIgnore that"], Array.from({ length: 6 }, (_, i) => `/f${i}`), "/one"]) {
      const r = await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "x", paths }, { cookie }) });
      expect(r.status, JSON.stringify(paths)).toBe(400);
    }
  });

  it("puts same-named pictures at their own words in the relay prompt and subsequent turns", async () => {
    const cookie = await cookieOf("ana");
    const send = (body: object) => app.request("/api/assistant/turn", { method: "POST", ...json(body, { cookie }) });
    const image = { name: "Detail.png", type: "image/png", data: png };
    const inline = [
      { at: 4, kind: "images", index: 1 },
      { at: 11, kind: "images", index: 0 },
      { at: 11, kind: "pasted", index: 0 },
    ];
    const text = "Fix  keep  please";
    expect((await send({ text, inline, images: [image, image], pasted: [{ name: "Brief", text: "Keep the heading" }] })).status).toBe(202);
    const job = await claim();
    const names = Object.keys(job.files!);
    const first = names.find((f) => f.endsWith("/01-detail.png"));
    const second = names.find((f) => f.endsWith("/02-detail.png"));
    const brief = names.find((f) => f.endsWith("/01-brief.txt"));
    expect(first && second && brief).toBeTruthy();
    const marked = `User: Fix [Image: ${second}] keep  [Image: ${first}]`;
    expect(job.user).toContain(marked + `[File: ${brief}]please`);
    await finish(job.id);
    const view = await (await app.request("/api/assistant", { headers: { cookie } })).json() as { messages: unknown[] };
    expect(view.messages.at(-2)).toMatchObject({ text, inline });
    expect((await send({ text: "Check those again" })).status).toBe(202);
    const next = await claim();
    expect(next.user).toContain(marked + "[File 1: Brief]please");
    await finish(next.id);
  });

  it("resends the original inline paste on an ordinary retry", async () => {
    const cookie = await cookieOf("ana");
    const send = (body: object) => app.request("/api/assistant/turn", { method: "POST", ...json(body, { cookie }) });
    const text = "Summarize ";
    const brief = "Keep the heading.\nThen explain the ending.";
    expect((await send({ text, inline: [{ at: 10, kind: "pasted", index: 0 }], pasted: [{ name: "Brief", text: brief }] })).status).toBe(202);
    const first = await claim();
    const file = Object.keys(first.files!).find(f => f.endsWith("/01-brief.txt"))!;
    expect(first.files![file]).toBe(brief);
    await app.request(`/api/devices/relay/${first.id}/fail`, { method: "POST", ...json({ error: "Computer disconnected" }, { authorization: `Bearer ${mac.token}` }) });
    await vi.waitFor(async () => {
      const chat = await (await app.request("/api/assistant", { headers: { cookie } })).json() as { messages: { status?: string }[] };
      expect(chat.messages.at(-1)?.status).toBe("error");
    });
    expect((await send({ text, again: true })).status).toBe(202);
    const retry = await claim();
    expect(retry.user).toContain(`[File: ${file}]`);
    expect(retry.files?.[file]).toBe(brief);
    await finish(retry.id);
  });

  it("a picture is served to its owner alone", async () => {
    const mine = await app.request(`/api/assistant/images/${imageId}`, { headers: { cookie: await cookieOf("ana") } });
    expect(mine.status).toBe(200);
    expect(mine.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await mine.arrayBuffer()).equals(Buffer.from(png, "base64"))).toBe(true);
    const nico = await cookieOf("nico");
    expect((await app.request(`/api/assistant/images/${imageId}`, { headers: { cookie: nico } })).status).toBe(404);
    for (const bad of ["..%2Fana.json", `${imageId}.png`, "not-an-id"])
      expect((await app.request(`/api/assistant/images/${bad}`, { headers: { cookie: await cookieOf("ana") } })).status, bad).toBe(404);
  });

  it("refuses a wrong type, too many, too big, a broken picture, too much paste and an empty message", async () => {
    const cookie = await cookieOf("ana");
    const im = (over: Record<string, unknown> = {}) => ({ name: "a.png", type: "image/png", data: png, ...over });
    const big = "A".repeat(Math.ceil((8 * 1024 * 1024 + 3) / 3) * 4);
    for (const [why, body] of [
      ["svg", { text: "x", images: [im({ type: "image/svg+xml" })] }],
      ["wrong file", { text: "x", inline: [{ kind: "images", index: 0, at: 1 }] }],
      ["outside text", { text: "x", images: [im({})], inline: [{ kind: "images", index: 0, at: 2 }] }],
      ["seven", { text: "x", images: Array.from({ length: 7 }, () => im()) }],
      ["over 8 MB", { text: "x", images: [im({ data: big })] }],
      ["not base64", { text: "x", images: [im({ data: "a$b=" })] }],
      ["six pastes", { text: "x", pasted: Array.from({ length: 6 }, () => ({ name: "p", text: "t" })) }],
      ["paste too long", { text: "x", pasted: [{ name: "p", text: "x".repeat(150_000) }, { name: "q", text: "x".repeat(60_000) }] }],
      ["nothing", { text: "  " }],
    ] as const) {
      const r = await app.request("/api/assistant/turn", { method: "POST", ...json(body, { cookie }) });
      expect(r.status, why).toBe(400);
      expect(((await r.json()) as { error: string }).error, why).toMatch(/\.$/);
    }
  });

  it("gives the assistant just the manual Designer changes between messages", async () => {
    const cookie = await cookieOf("ana");
    const { designerFixture } = await import("./lib/designer-fixture");
    const created = await app.request("/api/designs", { method: "POST", ...json({ format: "square", blank: true }, { cookie }) });
    const d = await created.json() as { id: string; updatedAt: number };
    const save = async (query: string, x: number) => {
      const result = await app.request(`/api/designs/${d.id}/native?${query}`, {
        method: "PUT", headers: { cookie, "content-type": "application/octet-stream" }, body: new Uint8Array(await designerFixture("Slides", [x])),
      });
      expect(result.status).toBe(200);
      return (await result.json() as { native: { at: number } }).native.at;
    };
    const send = async (again = false) => {
      const context = { path: "/design/" + d.id + "?focus=2" };
      expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Check the layout", context, again }, { cookie }) })).status).toBe(202);
      return claim();
    };
    const ask = async (again = false) => {
      const job = await send(again);
      await finish(job.id);
      return job.user;
    };
    const at = await save("source=" + d.updatedAt, 20);
    expect(await ask()).not.toContain("Manual Designer edits");
    const moved = await save("since=" + at, 70);
    const next = await ask();
    expect(next).toContain("Manual Designer edits since the previous user message");
    expect(next).toContain('"before":{"x":20},"after":{"x":70}');
    expect(await ask()).not.toContain("Manual Designer edits");

    const failed = await send();
    await app.request(`/api/devices/relay/${failed.id}/fail`, { method: "POST", ...json({ error: "Computer disconnected" }, { authorization: `Bearer ${mac.token}` }) });
    await vi.waitFor(async () => {
      const chat = await (await app.request("/api/assistant", { headers: { cookie } })).json() as { messages: { status?: string }[] };
      expect(chat.messages.at(-1)?.status).toBe("error");
    });
    const retried = await save("since=" + moved, 120);
    expect(await ask(true)).toContain('"before":{"x":70},"after":{"x":120}');
    expect(await ask()).not.toContain("Manual Designer edits");
    await save("since=" + retried, 150);
    expect(await ask()).toContain('"before":{"x":120},"after":{"x":150}');
  });

  it("deleting an earlier conversation deletes its pictures", async () => {
    const cookie = await cookieOf("ana");
    const fresh = (await (await app.request("/api/assistant", { method: "DELETE", headers: { cookie } })).json()) as { past: Array<{ id: string }> };
    expect(existsSync(path.join(imagesOf("ana"), `${imageId}.png`))).toBe(true);
    expect((await app.request(`/api/assistant/past/${fresh.past[0]!.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
    expect(existsSync(path.join(imagesOf("ana"), `${imageId}.png`))).toBe(false);
    expect((await app.request(`/api/assistant/images/${imageId}`, { headers: { cookie } })).status).toBe(404);
  });
});

describe("work cards", () => {
  it("a session the reply starts is a card that opens it; a Full key's call adds none", async () => {
    const cookie = await cookieOf("ana");
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Draft a reel for Tiny Acrobatics" }, { cookie }) })).status).toBe(202);
    const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; mcp: { token: string } };
    const made = JSON.parse((await toolOf(job.mcp.token, "workshop_new_session", { title: "Rolling over" })).text) as { id: string };
    await toolOf(fullKey.slice(7), "workshop_new_session", { title: "From a Full key" });
    const workOf = async () => ((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ work?: unknown[] }> }).messages.at(-1)?.work;
    expect(await workOf()).toEqual([{ id: `workshop:${made.id}`, kind: "workshop", title: "Rolling over", href: `/workshop/sessions/${made.id}`, status: "done", detail: "Project started" }]);
    await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Started it." }, { authorization: `Bearer ${mac.token}` }) });
    expect(await workOf()).toHaveLength(1);
  });
});

describe("show_video", () => {
  const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

  it.skipIf(!hasFfmpeg)("plays the account's own Review video in the reply; someone else's is refused, and a Full key can't call it", async () => {
    const src = path.join(process.env.DATA_DIR!, "tiny-roll.mp4");
    spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=25:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-f", "mp4", src]);
    const { addVersion } = await import("./review");
    const added = (await addVersion(undefined, { owner: "ana", name: "TinyRoll.mp4", mime: "video/mp4", bytes: statSync(src).size }, (dest) => copyFile(src, dest)))!;
    const id = added.meta.id;
    const cookie = await cookieOf("ana");
    for (let i = 0; i < 100; i++) {
      const v = ((await (await app.request(`/api/review/assets/${id}`, { headers: { cookie } })).json()) as { asset: { versions: Array<{ status: string }> } }).asset.versions[0]!;
      if (v.status !== "processing") break;
      await new Promise((r) => setTimeout(r, 100));
    }

    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Show me the Tiny Acrobatics roll" }, { cookie }) })).status).toBe(202);
    const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; mcp: { token: string } };
    const shown = await toolOf(job.mcp.token, "show_video", { link: `https://tools.example.com/review/${id}` });
    expect(shown.error).toBe(false);
    expect(JSON.parse(shown.text)).toEqual({ showing: "TinyRoll", page: `/review/${id}?v=1` });
    const view = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ media?: Array<{ src: string; poster?: string }>; steps?: string[] }> };
    const card = view.messages.at(-1)!.media![0]!;
    expect(card).toMatchObject({ id: `review:${id}:1`, kind: "video", title: "TinyRoll", src: `/api/review/assets/${id}/v/1/play`, href: `/review/${id}?v=1` });
    expect(view.messages.at(-1)!.steps).toContain("Showing the video");
    // the browser plays it with the owner's cookie, whole or in byte ranges
    const whole = await app.request(card.src, { headers: { cookie } });
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("video/mp4");
    expect((await app.request(card.src, { headers: { cookie, range: "bytes=0-99" } })).status).toBe(206);
    expect((await app.request(card.poster!, { headers: { cookie } })).status).toBe(200);
    // anyone else's cookie can't
    expect((await app.request(card.src, { headers: { cookie: await cookieOf("nico") } })).status).toBe(404);
    // the newest draft of an edit is the draft's own card (where it stands, Open in Editor, Reject), by its edit or by its Review link
    const { createEdit, saveStep } = await import("./editor/store");
    const { setVersion } = await import("./review");
    const edit = (await createEdit("ana", { name: "Tiny Roll" }, false, undefined, "ana"))!;
    await saveStep(edit.id, "review", { v1: { assetId: id, n: 1 } });
    const cutOf = async () => {
      const chat = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ media?: Array<{ title: string; cut?: { asset: string; n: number; editor?: string } }> }> };
      return chat.messages.at(-1)!.media!;
    };
    expect((await toolOf(job.mcp.token, "show_video", { edit: edit.id, draft: "v1" })).error).toBe(false);
    const asCut = [{ title: "Tiny Roll · Draft 1", cut: { asset: id, n: 1, editor: `/editor/${edit.id}/v1`, shown: true } }];
    expect(await cutOf()).toMatchObject(asCut);
    await toolOf(job.mcp.token, "show_video", { link: id, version: 1 });
    expect((await cutOf())[0]!.cut).toBeUndefined();
    await setVersion(id, 1, { draft: { edit: edit.id, name: "v1" } });
    await toolOf(job.mcp.token, "show_video", { link: id });
    expect(await cutOf()).toMatchObject(asCut);
    // an older draft keeps the plain card: the edit's newest is another
    await saveStep(edit.id, "review", { v1: { assetId: id, n: 2 } });
    await toolOf(job.mcp.token, "show_video", { link: id, version: 1 });
    expect((await cutOf())[0]!.cut).toBeUndefined();
    // a full reply takes no more, and says so instead of answering that it shows
    const { MAX_SHOWN, noteMedia } = await import("./assistant");
    const turn = (await import("./auth")).jobTurn(`Bearer ${job.mcp.token}`)!;
    const more = (i: number) => noteMedia("ana", turn, { id: `more:${i}`, kind: "video", title: "More", src: "/x", href: "/x" });
    for (let i = 1; i < MAX_SHOWN; i++) expect(more(i)).toBe(true);
    expect(more(MAX_SHOWN)).toBe(false);
    expect(await cutOf()).toHaveLength(MAX_SHOWN);
    await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Here it is." }, { authorization: `Bearer ${mac.token}` }) });

    const nico = mintJobToken("nico", "turn-show");
    expect(await toolOf(nico, "show_video", { link: id })).toEqual({ error: true, text: "Not found, or not this account's." });
    revokeJobTokens("turn-show");
    expect(await toolOf(newApiKey(ana, "full"), "show_video", { link: id })).toEqual({ error: true, text: "show_video is for the assistant only." });
  });
});

describe("image and Designer replies", () => {
  it("shows the format choices and links the design only when its last picture arrives", async () => {
    const { designerFixture, slidePng } = await import("./lib/designer-fixture");
    const cookie = await cookieOf("ana");
    const device = { authorization: `Bearer ${mac.token}` };
    const start = async (text: string) => {
      expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
      return await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) })).json() as { id: string; mcp: { token: string } };
    };
    const finish = (id: string, text: string) => app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text }, device) });
    const reply = async () => {
      const view = await (await app.request("/api/assistant", { headers: { cookie } })).json() as { messages: import("../contracts/assistant").AssistantMessage[] };
      return view.messages.at(-1)!;
    };
    const question = await start("Make a cover for Tiny Acrobatics");
    const choices = ["Just the image", "Editable in the Designer"];
    expect((await toolOf(question.mcp.token, "offer_choices", { choices })).error).toBe(false);
    await finish(question.id, "Which format would you like?");
    expect((await reply()).choices).toEqual(choices);
    const job = await start(choices[1]!);
    try {
      const handoff = await toolOf(job.mcp.token, "design_file", {
        name: "Floor time", path: "/work/cover.figcraft", frames: ["/work/cover.png", "/work/variant.png"],
      });
      expect(handoff.error).toBe(false);
      const { id, run } = JSON.parse(handoff.text) as { id: string; run: string };
      const links = Array.from(run.matchAll(/'(?:https?:\/\/[^/]+)(\/api\/upload\/picture\/ctp_[^']+)'/g), (m) => m[1]!);
      expect(links).toHaveLength(3);
      const cards = async () => ((await reply()).work ?? []).filter((card) => card.id === `design:${id}`);
      const upload = (n: number, bytes: Buffer) => app.request(links[n]!, {
        method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(bytes),
      });
      expect(await cards()).toEqual([]);
      expect((await upload(0, await designerFixture("Floor time", [0, 1200]))).status).toBe(200);
      expect((await upload(1, slidePng(10, 15))).status).toBe(200);
      expect((await cards()).some((card) => card.status === "done")).toBe(false);
      expect((await upload(2, slidePng(10, 15))).status).toBe(200);
      expect(await cards()).toMatchObject([{ title: "Floor time", href: `/design/${id}`, status: "done", detail: "2 frames" }]);
    } finally {
      await finish(job.id, "Here is your design.");
    }
  });
});

describe("show_picture", () => {
  // the smallest PNG there is: 1 × 1, see-through
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

  it("a picture the reply made goes under it: sent by its link from a computer the server is not on, and only a picture", async () => {
    const cookie = await cookieOf("ana");
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Make me a Tiny Acrobatics thumbnail" }, { cookie }) })).status).toBe(202);
    const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; mcp: { token: string } };
    // a path with a quote in it stays one word of the shell
    const asked = await toolOf(job.mcp.token, "show_picture", { path: "/Users/ana/Final exports/Ana's thumbnail.png", title: "Thumbnail 1: Tumbling" });
    expect(asked.error).toBe(false);
    const { run } = JSON.parse(asked.text) as { run: string };
    expect(run).toContain(`--data-binary @'/Users/ana/Final exports/Ana'\\''s thumbnail.png'`);
    const link = /'https?:\/\/[^/]+(\/api\/upload\/picture\/ctp_[^']+)'$/.exec(run)![1]!;
    const send = (to: string, body: Buffer) => app.request(to, { method: "POST", headers: { "content-type": "application/octet-stream", "content-length": String(body.length) }, body });
    // no account's cookie or key goes with it: the link is the credential, and one changed by a letter is nobody's
    expect((await send(`${link.slice(0, -1)}${link.endsWith("A") ? "B" : "A"}`, png)).status).toBe(404);
    const bad = await send(link, Buffer.from("<html>not a picture</html>"));
    expect([bad.status, await bad.json()]).toEqual([400, { error: "That file isn't a PNG, JPEG, WebP or GIF picture." }]);
    const sent = await send(link, png);
    expect([sent.status, await sent.json()]).toEqual([200, { shown: "Thumbnail 1 Tumbling.png" }]);

    const view = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ role: string; images?: Array<{ id: string; name: string }>; steps?: string[] }> };
    const reply = view.messages.at(-1)!;
    expect(reply.role).toBe("assistant");
    expect(reply.images).toMatchObject([{ name: "Thumbnail 1 Tumbling.png" }]);
    expect(reply.steps).toContain("Showing the picture");
    // the chat shows it to its owner, as it was sent; nobody else reads it
    const shown = await app.request(`/api/assistant/images/${reply.images![0]!.id}`, { headers: { cookie } });
    expect([shown.status, shown.headers.get("content-type")]).toEqual([200, "image/png"]);
    expect(Buffer.from(await shown.arrayBuffer()).equals(png)).toBe(true);
    expect((await app.request(`/api/assistant/images/${reply.images![0]!.id}`, { headers: { cookie: await cookieOf("nico") } })).status).toBe(404);
    // a relative path is no file of the computer's, and a reply takes no more than its most
    expect(await toolOf(job.mcp.token, "show_picture", { path: "thumbnail.png" })).toMatchObject({ error: true, text: expect.stringContaining("full path") });
    // where the server is on the computer the AI runs on, it reads the file itself: one call, no command
    const file = path.join(process.env.DATA_DIR!, "thumbnail-2.png");
    writeFileSync(file, png);
    process.env.CT_SERVER = "mac";
    try {
      expect(JSON.parse((await toolOf(job.mcp.token, "show_picture", { path: file })).text)).toEqual({ shown: "thumbnail-2.png" });
      expect(await toolOf(job.mcp.token, "show_picture", { path: `${file}.gone` })).toMatchObject({ error: true, text: expect.stringContaining("No file at") });
    } finally {
      delete process.env.CT_SERVER;
    }
    const { notePicture } = await import("./assistant");
    const turn = (await import("./auth")).jobTurn(`Bearer ${job.mcp.token}`)!;
    for (let i = 2; i < 20; i++) expect(notePicture("ana", turn, `Slide ${i}`, png).id).toBeTruthy();
    await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Here it is." }, { authorization: `Bearer ${mac.token}` }) });
    // the reply has ended: the link shows nothing more under it
    expect((await send(link, png)).status).toBe(400);
    expect(await toolOf(newApiKey(ana, "full"), "show_picture", { path: "/x.png" })).toEqual({ error: true, text: "show_picture is for the assistant only." });
  });
});

describe("approvals: what the reply asks to do on the Mac", () => {
  const device = { authorization: `Bearer ${mac.token}` };
  type View = { messages: Array<{ status?: string; approvals?: Array<{ id: string; tool: string; summary: string; detail: string; status: string }> }> };
  const viewOf = async (cookie: string) => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View;
  const ask = async (job: string, body: Record<string, unknown>) => {
    const r = await app.request(`/api/devices/relay/${job}/ask`, { method: "POST", ...json(body, device) });
    return { code: r.status, status: r.status === 200 ? ((await r.json()) as { status: string }).status : "" };
  };
  const start = async (cookie: string, text: string) => {
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
    return (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) })).json()) as { id: string; asks?: boolean; permissionMode?: string };
  };
  const answer = (cookie: string, id: string, allow: unknown) => app.request(`/api/assistant/approvals/${id}`, { method: "POST", ...json({ allow }, { cookie }) });

  it("a dock turn may ask; the ask waits on the reply, the owner's yes or no goes back to the Mac, anyone else is refused", async () => {
    const cookie = await cookieOf("ana");
    const job = await start(cookie, "Make a file called made.txt");
    expect(job.asks).toBe(true);
    expect(job.permissionMode).toBe("auto");
    const touch = { ask_id: "req-touch", tool: "Bash", description: "Create made.txt", reason: "", detail: "touch made.txt" };
    expect(await ask(job.id, touch)).toEqual({ code: 200, status: "waiting" });
    expect(await ask(job.id, touch)).toEqual({ code: 200, status: "waiting" }); // asked again: still one card
    const waiting = (await viewOf(cookie)).messages.at(-1)!;
    expect(waiting.approvals).toEqual([{ id: "req-touch", tool: "Bash", summary: "Run a command: Create made.txt", detail: "touch made.txt", at: expect.any(Number), status: "waiting" }]);
    // another account can't answer it, and a bad body isn't an answer
    expect((await answer(await cookieOf("nico"), "req-touch", true)).status).toBe(404);
    expect((await answer(cookie, "req-touch", "yes")).status).toBe(400);
    const r = await answer(cookie, "req-touch", true);
    expect(r.status).toBe(200);
    expect(((await r.json()) as View).messages.at(-1)!.approvals![0]!.status).toBe("allowed");
    expect(await ask(job.id, touch)).toEqual({ code: 200, status: "allowed" });
    expect((await answer(cookie, "req-touch", false)).status).toBe(409); // answered once
    // a no
    expect(await ask(job.id, { ask_id: "req-rm", tool: "Write", detail: "/tmp/x" })).toEqual({ code: 200, status: "waiting" });
    expect((await answer(cookie, "req-rm", false)).status).toBe(200);
    expect(await ask(job.id, { ask_id: "req-rm", tool: "Write", detail: "/tmp/x" })).toEqual({ code: 200, status: "denied" });
    // a bad ask, and another device's request
    expect((await ask(job.id, { ask_id: "../x", tool: "Bash" })).code).toBe(400);
    expect((await app.request(`/api/devices/relay/${job.id}/ask`, { method: "POST", ...json(touch, { authorization: "Bearer ctd_nope" }) })).status).toBe(401);
    await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Made it." }, device) });
    // kept in the history with their answers
    expect((await viewOf(cookie)).messages.at(-1)!.approvals!.map((a) => a.status)).toEqual(["allowed", "denied"]);
  });

  it("answered permission requests do not exhaust future prompts during one long turn", async () => {
    const cookie = await cookieOf("ana");
    const job = await start(cookie, "Review a long set of clips");
    const { approvalFor, answerApproval, askConfirm } = await import("./assistant");
    const reply = (await (await app.request("/api/assistant", { headers: { cookie } })).json() as import("../contracts/assistant").AssistantView).messages.at(-1)!;
    try {
      for (let i = 0; i < 201; i++) {
        const id = `clip-${i}`;
        expect(approvalFor("ana", reply.id, { id, tool: "Read", description: "Inspect a clip", detail: "", reason: "" })).toBe("waiting");
        expect(answerApproval("ana", id, false)?.status).toBe("denied");
      }
      for (let i = 0; i < 11; i++) {
        expect(askConfirm("ana", reply.id, "Use this take?", { tool: "tiny", args: { i } })).toBe(true);
        const latest = await (await app.request("/api/assistant", { headers: { cookie } })).json() as import("../contracts/assistant").AssistantView;
        const id = latest.messages.at(-1)!.confirms!.at(-1)!.id;
        expect((await app.request(`/api/assistant/confirms/${id}`, { method: "POST", ...json({ yes: false }, { cookie }) })).status).toBe(200);
      }
    } finally {
      await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Reviewed." }, device) });
    }
  });

  it("unanswered for 10 minutes is a no, and so is anything still waiting when the reply ends", async () => {
    const cookie = await cookieOf("ana");
    const job = await start(cookie, "Tidy my folder");
    const slow = { ask_id: "req-slow", tool: "Bash", detail: "mv a b" };
    expect((await ask(job.id, slow)).status).toBe("waiting");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1000);
    expect((await ask(job.id, slow)).status).toBe("expired");
    expect((await answer(cookie, "req-slow", true)).status).toBe(409);
    vi.useRealTimers();
    expect((await ask(job.id, { ask_id: "req-left", tool: "Edit", detail: "notes.md" })).status).toBe("waiting");
    await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Gave up." }, device) });
    expect((await viewOf(cookie)).messages.at(-1)!.approvals!.map((a) => a.status)).toEqual(["expired", "expired"]);
  });

  it("macPermissions forwards ask (manual) / auto / bypassPermissions to the relay and allow immediately approves asks", async () => {
    const cookie = await cookieOf("ana");
    const setPerm = (macPermissions: string) => app.request("/api/work-prefs", { method: "PUT", ...json({ macPermissions }, { cookie }) });
    try {
      expect((await setPerm("ask")).status).toBe(200);
      const askJob = await start(cookie, "Check with manual");
      expect(askJob.asks).toBe(true);
      expect(askJob.permissionMode).toBeUndefined();
      await app.request(`/api/devices/relay/${askJob.id}/done`, { method: "POST", ...json({ text: "Manual." }, device) });

      expect((await setPerm("auto")).status).toBe(200);
      const autoJob = await start(cookie, "Check with auto");
      expect(autoJob.asks).toBe(true);
      expect(autoJob.permissionMode).toBe("auto");
      // an ask under auto still waits until answered, or resolves if flipped to allow mid-turn
      const pending = { ask_id: "req-auto", tool: "Bash", detail: "echo hi" };
      expect(await ask(autoJob.id, pending)).toEqual({ code: 200, status: "waiting" });
      expect((await setPerm("allow")).status).toBe(200);
      expect(await ask(autoJob.id, pending)).toEqual({ code: 200, status: "allowed" });
      expect((await viewOf(cookie)).messages.at(-1)!.approvals![0]!.status).toBe("allowed");
      await app.request(`/api/devices/relay/${autoJob.id}/done`, { method: "POST", ...json({ text: "Done." }, device) });

      const allowJob = await start(cookie, "Run without asking");
      expect(allowJob.asks).toBe(true);
      expect(allowJob.permissionMode).toBe("bypassPermissions");
      // older Mac apps that still post /ask get an immediate "allowed" with no waiting card
      expect(await ask(allowJob.id, { ask_id: "req-fast", tool: "Bash", detail: "echo fast" })).toEqual({ code: 200, status: "allowed" });
      expect((await viewOf(cookie)).messages.at(-1)!.approvals).toBeUndefined();
      await app.request(`/api/devices/relay/${allowJob.id}/done`, { method: "POST", ...json({ text: "Fast." }, device) });
    } finally {
      await setPerm("auto");
    }
  });
});

describe("a video dropped in the chat", () => {
  const upload = async (cookie: string, name: string, mime: string, bytes: Buffer) => {
    const init = await app.request("/api/assistant/files", { method: "POST", ...json({ name, mime, size: bytes.length }, { cookie }) });
    if (init.status !== 200) return { status: init.status } as { status: number; id?: string };
    const { id, partSize } = (await init.json()) as { id: string; partSize: number };
    const part = await app.request(`/api/assistant/files/${id}/parts/1`, {
      method: "POST",
      headers: { cookie, "upload-length": String(bytes.length), "upload-part-size": String(partSize), "content-length": String(bytes.length), "content-type": "application/octet-stream" },
      body: bytes,
    });
    expect(part.status).toBe(200);
    const done = await app.request(`/api/assistant/files/${id}/complete`, { method: "POST", headers: { cookie } });
    return { status: done.status, ...((await done.json()) as { id: string }) };
  };

  it("an interrupted drop resumes from its last part; only its owner can ask which parts are there", async () => {
    const cookie = await cookieOf("ana");
    const size = 16 * 1024 * 1024 + 10;
    const init = await app.request("/api/assistant/files", { method: "POST", ...json({ name: "Long.mp4", mime: "video/mp4", size }, { cookie }) });
    const { id, partSize } = (await init.json()) as { id: string; partSize: number };
    const sendPart = (n: number, bytes: Buffer) =>
      app.request(`/api/assistant/files/${id}/parts/${n}`, {
        method: "POST",
        headers: { cookie, "upload-length": String(size), "upload-part-size": String(partSize), "content-length": String(bytes.length), "content-type": "application/octet-stream" },
        body: bytes,
      });
    // the connection drops after part 1
    expect((await sendPart(1, Buffer.alloc(partSize, 1))).status).toBe(200);
    const status = async () => app.request(`/api/assistant/files/${id}/parts`, { headers: { cookie } });
    expect(await status().then((r) => r.json())).toEqual({ partSize, parts: [1] });
    expect((await app.request(`/api/assistant/files/${id}/complete`, { method: "POST", headers: { cookie } })).status).toBe(400);
    // the browser comes back: it sends only what is missing
    expect((await sendPart(2, Buffer.alloc(10, 2))).status).toBe(200);
    // the last part joined the file before answering: the parts list says all are in, and /complete hands back the file
    expect(await status().then((r) => r.json())).toEqual({ partSize, parts: [1, 2] });
    const whole = await app.request(`/api/assistant/files/${id}/complete`, { method: "POST", headers: { cookie } });
    expect(await whole.json()).toMatchObject({ id, size });
    // another account, a made-up id and a bad id learn nothing
    expect((await app.request(`/api/assistant/files/${id}/parts`, { headers: { cookie: await cookieOf("nico") } })).status).toBe(404);
    expect((await app.request("/api/assistant/files/00000000-0000-4000-8000-000000000000/parts", { headers: { cookie } })).status).toBe(404);
    expect((await app.request("/api/assistant/files/not-an-id/parts", { headers: { cookie } })).status).toBe(404);
  });

  it("uploads, goes with the message as a fact, and use_file hands it to Review; nobody else can use it", async () => {
    const cookie = await cookieOf("ana");
    expect((await upload(cookie, "notes.txt", "text/plain", Buffer.from("hi"))).status).toBe(400);
    const file = await upload(cookie, "My Loom.mp4", "video/mp4", Buffer.alloc(4096, 1));
    expect(file.status).toBe(200);
    // a made-up id never goes with a message
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "x", files: ["00000000-0000-4000-8000-000000000000"] }, { cookie }) })).status).toBe(400);
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Put this up", files: [file.id] }, { cookie }) })).status).toBe(202);
    const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; mcp: { token: string }; user: string };
    expect(job.user).toContain(`"My Loom.mp4"`);
    expect(job.user).toContain(`file id ${file.id}`);
    const used = await toolOf(job.mcp.token, "use_file", { file: file.id, to: "review", name: "Loom walkthrough" });
    expect(used.error).toBe(false);
    const made = JSON.parse(used.text) as { href: string; id: string };
    expect(made.href).toBe(`/review/${made.id}`);
    expect(existsSync(path.join(process.env.DATA_DIR!, "review", made.id, "v1", "source"))).toBe(true);
    expect((await toolOf(job.mcp.token, "use_file", { file: "nope", to: "review" })).error).toBe(true);
    // the reply shows a card for it
    const view = (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: Array<{ files?: unknown[]; work?: Array<{ kind: string; href: string }> }> };
    expect(view.messages.at(-2)?.files).toEqual([{ id: file.id, name: "My Loom.mp4" }]);
    expect(view.messages.at(-1)?.work?.[0]).toMatchObject({ kind: "review", href: made.href });
    await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "It's in Review." }, { authorization: `Bearer ${mac.token}` }) });
    // another account's job can't reach ana's file
    const other = mintJobToken("nico", "turn-nico");
    expect((await toolOf(other, "use_file", { file: file.id, to: "review" })).text).toMatch(/isn't here/);
    revokeJobTokens("turn-nico");
  });

  // with a plug-in loaded that IS the Media Library (LibrarySource.main) the drop is refused by design: assistant-core.test.ts has that case
  it.skipIf(pluggedLibrary)("use_file puts dropped files in the Media Library and says in one line how they were sorted", async () => {
    const { SORT_WAIT_S } = await import("./mcp");
    const { libraryDb } = await import("./library/db");
    SORT_WAIT_S.added = 0; // the line as it is the moment they are in
    const cookie = await cookieOf("ana");
    // the library takes a person's files (Upload all); under none a chat's save is refused (upload-hardening.test.ts)
    await (await import("./library/access")).ensureLibrary("ana");
    libraryDb().prepare(`UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all')`).run();
    const talk = await upload(cookie, "Talk.mp4", "video/mp4", Buffer.alloc(4096, 3));
    const sea = await upload(cookie, "Sea.mp4", "video/mp4", Buffer.alloc(4096, 4));
    const token = mintJobToken("ana", "turn-library");
    type Added = { said: string; href: string; files: { name: string; version_id: string; note?: string }[] };
    const out = JSON.parse((await toolOf(token, "use_file", { files: [talk.id, sea.id], to: "library" })).text) as Added;
    expect(out.said).toBe("2 clips added: still being sorted into A-roll and B-roll");
    expect(out.files.map((f) => f.name)).toEqual(["Talk.mp4", "Sea.mp4"]);
    expect(out.href).toMatch(/^\/library\?library=/);
    // the worker sorts them (library/roll.ts); here the rolls are set as it would
    const [a, b] = out.files.map((f) => f.version_id);
    libraryDb().prepare("UPDATE assets SET roll = CASE current_version_id WHEN ? THEN 'a' ELSE 'b' END WHERE current_version_id IN (?, ?)").run(a!, a!, b!);
    expect(JSON.parse((await toolOf(token, "media_search", { versions: [a, b] })).text).said).toBe("2 clips added: 1 A-roll, 1 B-roll");
    // the same file again is the same clip
    const again = JSON.parse((await toolOf(token, "use_file", { file: talk.id, to: "library" })).text) as Added;
    expect(again.files[0]).toMatchObject({ version_id: a, note: "Already in the Media Library" });
    expect(again.said).toBe("1 clip added: 1 A-roll");
    // a file on this computer is never copied in: its folder is read in place
    expect((await toolOf(token, "use_file", { path: "/Users/tiny/Movies/take.mov", to: "library" })).text).toMatch(/media_import_folder/);
    revokeJobTokens("turn-library");
    SORT_WAIT_S.added = 10;
  });

  it.skipIf(pluggedLibrary)("use_file with sound files a song in the Music folder, tagged, with no transcript queued; a second goes in the same folder", async () => {
    const { libraryDb } = await import("./library/db");
    const cookie = await cookieOf("ana");
    // the library takes a person's files (Upload all); under none a chat's save is refused (upload-hardening.test.ts)
    await (await import("./library/access")).ensureLibrary("ana");
    libraryDb().prepare(`UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all')`).run();
    const token = mintJobToken("ana", "turn-sound");
    type Added = { said: string; files: { version_id: string }[] };
    const add = async (name: string, fill: number) =>
      JSON.parse((await toolOf(token, "use_file", { file: (await upload(cookie, name, "audio/mpeg", Buffer.alloc(4096, fill))).id, to: "library", sound: "music" })).text) as Added;
    const song = await add("Song.mp3", 7);
    expect(song.said).toBe("1 file added to Music");
    const d = libraryDb();
    const v = song.files[0]!.version_id;
    const asset = (d.prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(v) as { asset_id: string }).asset_id;
    expect(d.prepare("SELECT tag, source FROM asset_tags WHERE asset_id = ?").all(asset)).toEqual([{ tag: "music", source: "ai" }]);
    const inFolder = d.prepare("SELECT c.id, c.name FROM collection_items i JOIN collections c ON c.id = i.collection_id WHERE i.asset_id = ?");
    const folder = inFolder.get(asset) as { id: string; name: string };
    expect(folder.name).toBe("Music");
    const other = await add("Song two.mp3", 8);
    const asset2 = (d.prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(other.files[0]!.version_id) as { asset_id: string }).asset_id;
    expect((inFolder.get(asset2) as { id: string }).id).toBe(folder.id);
    // the worker's probe reads the tag and queues no transcript: library/describe.test.ts
    revokeJobTokens("turn-sound");
  });
});

describe("a file on this computer, by its path", () => {
  it("only when the server runs here; footage only; a tool that isn't set up says what it needs first", async () => {
    const token = mintJobToken("ana", "turn-path");
    const dir = mkdtempSync(path.join(tmpdir(), "footage-"));
    const clip = path.join(dir, "Call recording.mov");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=25:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip]);
    writeFileSync(path.join(dir, "notes.txt"), "hi");
    delete process.env.CT_LOCAL;
    expect((await toolOf(token, "use_file", { path: clip, to: "review" })).text).toMatch(/isn't on your computer/);
    process.env.CT_LOCAL = "1";
    // the Mac's server, but not the Mac's own account: another account there never reads its disk
    expect((await toolOf(token, "use_file", { path: clip, to: "review" })).text).toMatch(/isn't on your computer/);
    process.env.LIBRARY_WATCH_FOLDERS = "1";
    // never the app's own data (another account's files live there), through a link to it either
    const theirs = path.join(process.env.DATA_DIR!, "users.json");
    symlinkSync(theirs, path.join(dir, "theirs.mov"));
    expect((await toolOf(token, "use_file", { path: path.join(dir, "theirs.mov"), to: "review" })).text).toMatch(/app's own data/);
    expect((await toolOf(token, "use_file", { path: path.join(dir, "notes.txt"), to: "review" })).text).toMatch(/isn't a video/);
    expect((await toolOf(token, "use_file", { path: "Movies/x.mov", to: "review" })).text).toMatch(/full path/);
    const made = JSON.parse((await toolOf(token, "use_file", { path: clip, to: "review" })).text) as { href: string; name: string };
    expect(made).toMatchObject({ name: "Call recording.mov" });
    expect(made.href).toMatch(/^\/review\//);
    // Video Notes with no transcription key: a hosted server still answers with the key to add; on this computer the
    // server transcribes by itself, so the file is taken
    const nico = mintJobToken("nico", "turn-nico-path");
    const toNotes = async () => JSON.parse((await toolOf(nico, "use_file", { path: clip, to: "notes" })).text) as { needs?: Array<{ ask_secret?: string[] }>; href?: string };
    process.env.CT_MODE = "hosted";
    expect((await toNotes()).needs?.some((n) => n.ask_secret?.includes("DEEPGRAM_API_KEY"))).toBe(true);
    delete process.env.CT_MODE;
    const taken = await toNotes();
    revokeJobTokens("turn-nico-path");
    expect(taken.needs).toBeUndefined();
    expect(taken.href).toMatch(/^\//);
    delete process.env.CT_LOCAL;
    delete process.env.LIBRARY_WATCH_FOLDERS;
    revokeJobTokens("turn-path");
  });
});

describe("a chat's workspace", () => {
  it("is set by its first message, and its tools work there whatever the app has open; a switch from the chat takes the chat along", async () => {
    createUser("wes", "password1");
    const wesMac = pairDevice("wes", "Wes's Mac");
    await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: wesMac.device.id }] }, "wes");
    const cookie = await cookieOf("wes");
    const make = async (name: string) => ((await (await app.request("/api/workshop/projects", { method: "POST", ...json({ name }, { cookie }) })).json()) as { id: string }).id;
    const tiny = await make("Tiny Acrobatics");
    const other = await make("Other Brand");
    // a chat from before chats had a workspace: the first brand's once the list is read
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "An old one" }, { cookie }) })).status).toBe(202);
    const chats = async () => ((await (await app.request("/api/assistant/chats", { headers: { cookie } })).json()) as { chats: Array<{ id: string; count: number; workspace?: string }> }).chats;
    // (the app has Other Brand open: it was made last)
    const { id } = (await (await app.request("/api/assistant/chats", { method: "POST", headers: { cookie } })).json()) as { id: string };
    expect((await app.request(`/api/assistant/chats/${id}/turn`, { method: "POST", ...json({ text: "Make a reel", workspace: tiny }, { cookie }) })).status).toBe(202);
    const listed = await chats();
    expect(listed.find((c) => c.id === id)?.workspace).toBe(tiny);
    expect(listed.filter((c) => c.count).every((c) => c.workspace)).toBe(true);
    const chat = (await (await app.request(`/api/assistant/chats/${id}`, { headers: { cookie } })).json()) as { workspace?: string; messages: Array<{ id: string }> };
    expect(chat.workspace).toBe(tiny);
    const token = mintJobToken("wes", chat.messages.at(-1)!.id);
    const current = async () => (JSON.parse((await toolOf(token, "workshop_projects")).text) as { current: string }).current;
    expect(await current()).toBe(tiny);
    // the app's own pick is not changed by it
    const app0 = (await (await app.request("/api/workshop/workspace", { headers: { cookie } })).json()) as { currentProjectId: string };
    expect(app0.currentProjectId).toBe(other);
    // a later message in it keeps it, whatever is picked in the app
    expect((await app.request(`/api/assistant/chats/${id}/turn`, { method: "POST", ...json({ text: "And another", workspace: other }, { cookie }) })).status).toBe(202);
    expect((await chats()).find((c) => c.id === id)?.workspace).toBe(tiny);
    // the AI switches workspace from the chat: the chat goes along
    expect((await toolOf(token, "workshop_set_project", { project: other })).error).toBe(false);
    expect((await chats()).find((c) => c.id === id)?.workspace).toBe(other);
    expect(await current()).toBe(other);
    // it makes a Workshop project in another workspace by naming it: the chat goes there too
    expect((await toolOf(token, "workshop_new_session", { title: "Launch post", project: tiny })).error).toBe(false);
    expect((await chats()).find((c) => c.id === id)?.workspace).toBe(tiny);
    expect(await current()).toBe(tiny);
    revokeJobTokens(chat.messages.at(-1)!.id);
  });

  it("a workspace taken away from a member is not their chat's any more: its context is not told, and the chat is kept and works in what is theirs", async () => {
    const { workspaceOf: teamOf, updateMember } = await import("./lib/workspaces");
    createUser("owen", "password1");
    createUser("mia", "password1");
    const miaMac = pairDevice("mia", "Mia's Mac");
    await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: miaMac.device.id }] }, "mia");
    const [owner, cookie] = [await cookieOf("owen"), await cookieOf("mia")];
    const make = async (who: string, body: Record<string, unknown>) => ((await (await app.request("/api/workshop/projects", { method: "POST", ...json(body, { cookie: who }) })).json()) as { id: string }).id;
    const given = await make(owner, { name: "Tiny Acrobatics", notes: "Owner's rule: never show faces." });
    const own = await make(cookie, { name: "Tiny Gardens" });
    // the team's owner gives her the workspace (Settings → Team → Access), and later takes it away
    const give = (ids: string[]) => updateMember(teamOf("owen")!, "mia", "owner", { workspaces: ids });
    give([given]);
    const { id } = (await (await app.request("/api/assistant/chats", { method: "POST", headers: { cookie } })).json()) as { id: string };
    const device = { authorization: `Bearer ${miaMac.token}` };
    /** A message in her chat, up to her Mac taking its reply: what the AI is sent. */
    const send = async (body: Record<string, unknown>) => {
      expect((await app.request(`/api/assistant/chats/${id}/turn`, { method: "POST", ...json(body, { cookie }) })).status).toBe(202);
      return (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) })).json()) as { id: string; system: string; user: string; mcp: { token: string } };
    };
    const done = (job: { id: string }) => app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Done." }, device) });
    const kept = async () => ((await (await app.request(`/api/assistant/chats/${id}`, { headers: { cookie } })).json()) as { workspace?: string }).workspace;
    // while it is given, her chat there is told the owner's instructions (in <system-reminder> on the user turn so system stays cache-static)
    const one = await send({ text: "Make a reel", workspace: given });
    expect(one.user).toContain("Owner's rule: never show faces.");
    expect(await kept()).toBe(given);
    await done(one);
    // taken away: the next reply in that chat is told nothing of it; the chat is her own first brand's, and its tools work there
    give([]);
    const two = await send({ text: "And another" });
    expect(two.user).not.toContain("Owner's rule");
    expect(two.user).toContain("Workspace: Tiny Gardens");
    expect(two.system).toBe(one.system);
    expect(await kept()).toBe(own);
    expect((JSON.parse((await toolOf(two.mcp.token, "workshop_projects")).text) as { current: string }).current).toBe(own);
    await done(two);
  });
});

describe("a chat's own AI", () => {
  it("runs the turn on the AI picked in the message box, keeps it for the chat, refuses one that isn't theirs, and falls back when it is gone", async () => {
    createUser("pia", "password1");
    const piaMac = pairDevice("pia", "Pia's Mac");
    const claude = { id: "claude", driver: "claude" as const, name: "Claude", enabled: true, device: piaMac.device.id };
    const codex = { id: "codex", driver: "codex" as const, name: "Codex", enabled: true, device: piaMac.device.id };
    await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [claude, codex], default: { instance: "claude", model: "claude-opus-5-5", effort: "medium" } }, "pia");
    const cookie = await cookieOf("pia");
    const device = { authorization: `Bearer ${piaMac.token}` };
    type View = { id: string; aiName: string; ai?: { instance: string }; messages: Array<{ role: string; status?: string }> };
    const turn = (body: Record<string, unknown>) => app.request("/api/assistant/turn", { method: "POST", ...json(body, { cookie }) });
    /** The relay job the turn queued, answered, and its reply done. */
    const answered = async () => {
      const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) })).json()) as { id: string; driver: string; model: string; effort?: string };
      await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Hi." }, device) });
      await vi.waitFor(async () => expect(((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View).messages.at(-1)?.status).toBe("done"));
      return job;
    };
    const pick = { instance: "codex", model: "gpt-x", effort: "high" };
    const r = await turn({ text: "hello", ai: pick });
    expect(r.status).toBe(202);
    expect((await r.json()) as View).toMatchObject({ ai: { instance: "codex" }, aiName: "Codex" });
    expect(await answered()).toMatchObject({ driver: "codex", model: "gpt-x", effort: "high" });
    // the next message in the chat, sent without `ai`, stays on it
    expect((await turn({ text: "and again" })).status).toBe(202);
    expect(await answered()).toMatchObject({ driver: "codex", model: "gpt-x" });
    // a new chat starts on the default; the earlier one, opened again, is still on its own
    const codexChat = ((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View).id;
    expect(((await (await app.request("/api/assistant", { method: "DELETE", headers: { cookie } })).json()) as View).ai).toBeUndefined();
    expect(((await (await app.request(`/api/assistant/past/${codexChat}/open`, { method: "POST", headers: { cookie } })).json()) as View).ai).toMatchObject({ instance: "codex" });
    // an AI that isn't one of theirs is refused, and nothing is added to the chat
    const before = ((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View).messages.length;
    const bad = await turn({ text: "nope", ai: { instance: "someone-elses", model: "gpt-x", effort: "high" } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/pick another/);
    expect(((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View).messages.length).toBe(before);
    // its AI removed: the chat goes on, on the default
    await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [claude], default: { instance: "claude", model: "claude-opus-5-5", effort: "medium" } }, "pia");
    expect(((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View).ai).toBeUndefined();
    expect((await turn({ text: "still there?" })).status).toBe(202);
    expect(await answered()).toMatchObject({ driver: "claude", model: "claude-opus-5-5" });
    // null puts the chat back on the default
    await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [claude, codex], default: { instance: "claude", model: "claude-opus-5-5", effort: "medium" } }, "pia");
    expect(((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View).ai).toMatchObject({ instance: "codex" });
    expect((await turn({ text: "back to default", ai: null })).status).toBe(202);
    expect(await answered()).toMatchObject({ driver: "claude" });
    expect(((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View).ai).toBeUndefined();
  });
});

describe("enrichMessages symbolic guards & edit-turn pendingRevision cleanup", () => {
  const emptyTimeline = {
    name: "v1",
    fps: 25,
    width: 1080,
    height: 1920,
    sources: {},
    tracks: {
      V1: { name: "V1", items: [] },
      A1: { name: "A1", items: [] },
      V2: { name: "V2", items: [] },
      A2: { name: "A2", items: [] },
      A3: { name: "A3", items: [] },
    },
    markers: [],
  };

  it("keeps historical v1 and removed cut cards untouched while updating latest v2 and detecting pendingRevision changes", async () => {
    const { enrichMessages } = await import("./assistant");
    const { addVersion, fileTimelineView, trashAsset } = await import("./review");
    const { createEdit, markDraft } = await import("./editor/store");

    const edit = await createEdit("ana", { name: "Symbolic Cut" }, false, undefined, "ana");
    expect(edit).toBeTruthy();

    // Create a Review asset with v1 (symbolic unmaterialized) and v2 (symbolic materialized + pendingRevision)
    const v1 = await addVersion(undefined, { owner: "ana", name: "sym-v1.mp4", mime: "video/mp4", bytes: 10 }, async () => {});
    expect(v1).toBeTruthy();
    const assetId = v1!.meta.id;
    await fileTimelineView(assetId, 1, "v1.view.json", {
      name: "v1",
      fps: 25,
      width: 1080,
      height: 1920,
      duration: 100,
      tracks: [],
      markers: [],
      words: [],
      flags: [],
      symbolic: {
        manifestRef: "drafts/v1.manifest.json",
        generator: "render_sandbox",
        materialized: false,
        editId: edit!.id,
        variant: "v1",
      },
    });
    const v2 = await addVersion(assetId, { owner: "ana", name: "sym-v2.mp4", mime: "video/mp4", bytes: 10 }, async () => {});
    expect(v2?.n).toBe(2);

    // Live draft now has materialized=true and a pendingRevision
    const livePending = { assetId, fromVersion: 2, commentIds: ["c1", "c2"], queuedAt: 1700000000000 };
    await markDraft(edit!.id, "v1", {
      notes: [],
      timeline: emptyTimeline,
      symbolic: {
        manifestRef: "drafts/v1.manifest.json",
        generator: "render_sandbox",
        materialized: true,
        editId: edit!.id,
        variant: "v1",
        pendingRevision: livePending,
      },
    });

    // Also create a removed Review asset to verify removed cards skip draftOf
    const rem = await addVersion(undefined, { owner: "ana", name: "removed.mp4", mime: "video/mp4", bytes: 10 }, async () => {});
    await trashAsset(rem!.meta.id);

    const href = `/editor/${edit!.id}/v1`;
    const stored = [
      {
        id: "m1",
        role: "assistant" as const,
        text: "v1 ready",
        at: 1,
        media: [
          {
            id: "med-1",
            kind: "video" as const,
            title: "v1",
            href,
            src: "/v1.mp4",
            cut: {
              asset: assetId,
              n: 1,
              editor: href,
              symbolic: { manifestRef: "drafts/v1.manifest.json", generator: "render_sandbox" as const, materialized: false, editId: edit!.id, variant: "v1" },
            },
          },
        ],
      },
      {
        id: "m2",
        role: "assistant" as const,
        text: "v2 ready",
        at: 2,
        media: [
          {
            id: "med-2",
            kind: "video" as const,
            title: "v2",
            href,
            src: "/v2.mp4",
            cut: {
              asset: assetId,
              n: 2,
              editor: href,
              symbolic: { manifestRef: "drafts/v1.manifest.json", generator: "render_sandbox" as const, materialized: true, editId: edit!.id, variant: "v1" },
            },
          },
        ],
      },
      {
        id: "m3",
        role: "assistant" as const,
        text: "removed cut",
        at: 3,
        media: [
          {
            id: "med-3",
            kind: "video" as const,
            title: "removed",
            href,
            src: "/rem.mp4",
            cut: {
              asset: rem!.meta.id,
              n: 1,
              editor: href,
              symbolic: { manifestRef: "drafts/v1.manifest.json", generator: "render_sandbox" as const, materialized: false, editId: edit!.id, variant: "v1" },
            },
          },
        ],
      },
    ];

    const out = enrichMessages(stored);
    // Historical v1 card stays replaced with its own materialized: false (never overwritten by live draft)
    expect(out[0]!.media![0]!.cut).toMatchObject({
      state: "replaced",
      latest: 2,
      symbolic: { materialized: false },
    });
    expect(out[0]!.media![0]!.cut?.symbolic?.pendingRevision).toBeUndefined();

    // Latest v2 card picks up pendingRevision change from live draft even though other symbolic fields match
    expect(out[1]!.media![0]!.cut?.symbolic?.pendingRevision).toEqual(livePending);

    // Removed cut card keeps its stored symbolic state (never overwritten by live draft)
    expect(out[2]!.media![0]!.cut).toMatchObject({
      state: "removed",
      symbolic: { materialized: false },
    });
    expect(out[2]!.media![0]!.cut?.symbolic?.pendingRevision).toBeUndefined();
  });

  it("preserves editor page context on startEditTurn and clears stranded pendingRevision on failed/no-op edit turn", async () => {
    const { pageOfTurn, startEditTurn } = await import("./assistant");
    const { addVersion } = await import("./review");
    const { createEdit, markDraft, readDraft } = await import("./editor/store");

    const edit = await createEdit("ana", { name: "Stranded Pending Cut" }, false, undefined, "ana");
    expect(edit).toBeTruthy();
    const v1 = await addVersion(undefined, { owner: "ana", name: "strand-v1.mp4", mime: "video/mp4", bytes: 10 }, async () => {});
    await markDraft(edit!.id, "v1", {
      notes: [],
      timeline: emptyTimeline,
      symbolic: {
        manifestRef: "drafts/v1.manifest.json",
        generator: "render_sandbox",
        materialized: false,
        editId: edit!.id,
        variant: "v1",
        pendingRevision: {
          assetId: v1!.meta.id,
          fromVersion: 1,
          commentIds: ["cmt-1"],
          queuedAt: Date.now(),
        },
      },
    });

    vi.stubEnv("PUBLIC_ORIGIN", "http://localhost");
    try {
      const chatId = startEditTurn("ana", { id: edit!.id, name: edit!.name }, "Revise from comments", true, { variant: "v1" });
      expect(chatId).toBeTruthy();

      const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as {
        id: string;
        mcp?: { token: string };
      };
      const { jobTurn } = await import("./auth");
      const turnId = jobTurn(`Bearer ${job.mcp!.token}`);
      expect(pageOfTurn(turnId)?.path).toBe(`/editor/${encodeURIComponent(edit!.id)}/v1`);

      // AI finishes without filing v2 -> stranded pendingRevision is cleared
      await app.request(`/api/devices/relay/${job.id}/done`, {
        method: "POST",
        ...json({ text: "Could not apply changes." }, { authorization: `Bearer ${mac.token}` }),
      });
      await vi.waitFor(() => {
        expect(readDraft(edit!.id, "v1")?.symbolic?.pendingRevision).toBeUndefined();
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("inherits persisted edit chat context in sendTurn on POST /api/editor/chat without explicit context", async () => {
    const { pageOfTurn } = await import("./assistant");
    const { createEdit } = await import("./editor/store");
    const { jobTurn } = await import("./auth");

    const edit = await createEdit("ana", { name: "Scoped Editor Chat" }, false, undefined, "ana");
    expect(edit).toBeTruthy();

    const cookie = await cookieOf("ana");
    const res = await app.request("/api/editor/chat", {
      method: "POST",
      ...json({ edit: edit!.id, text: "Trim intro" }, { cookie }),
    });
    expect(res.status).toBe(202);

    const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as {
      id: string;
      mcp?: { token: string };
    };
    expect(job.mcp?.token).toBeTruthy();
    const turnId = jobTurn(`Bearer ${job.mcp!.token}`);
    expect(pageOfTurn(turnId)?.path).toBe(`/editor/${encodeURIComponent(edit!.id)}`);

    // Cleanly finish the turn so subsequent tests have an idle relay queue
    await app.request(`/api/devices/relay/${job.id}/done`, {
      method: "POST",
      ...json({ text: "Trimmed." }, { authorization: `Bearer ${mac.token}` }),
    });
  });
});

describe("edit planning in the Assistant", () => {
  it("ends the planning run, takes comments, then approves just the selected sample", async () => {
    const cookie = await cookieOf("ana");
    const device = { authorization: `Bearer ${mac.token}` };
    const send = async (text: string) => {
      const res = await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) });
      expect(res.status).toBe(202);
      const job = await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) });
      return await job.json() as { id: string; user: string; mcp: { token: string } };
    };
    const plan = {
      story: "Keep all four chapters about the old theatre.",
      reference: "At 0:14 the camera follows a ticket into the auditorium.",
      coverage: "The lobby is missing. Ask the projectionist for a picture.",
      sample: "First twenty seconds with the original voice.",
      looks: [{ name: "Paper", treatment: "Follow the ticket across an old poster." }, { name: "Film", treatment: "Start inside the auditorium." }],
    };
    const first = await send("Make a documentary from my script.");
    const guide = await toolOf(first.mcp.token, "editor_guide", { brief: "A documentary with an interview", passes: true });
    expect(guide.error).toBe(false);
    expect(JSON.parse(guide.text)).toMatchObject({ format: "documentary", workflow: expect.stringContaining("one representative sequence") });
    const present = async (token: string, story: string, durations?: { target_s: number; covered_s: number }) => {
      expect((await toolOf(token, "present_edit_plan", { ...plan, story, ...durations })).error).toBe(false);
      await vi.waitFor(() => expect(jobTokenUser(`Bearer ${token}`)).toBeNull());
      const state = await app.request("/api/assistant", { headers: { cookie } });
      const view = await state.json() as { messages: import("../contracts/assistant").AssistantMessage[] };
      const m = view.messages.at(-1)!;
      expect(m).toMatchObject({ editPlan: true, status: "done", choices: ["Approve sample · Paper", "Approve sample · Film", "Revise the plan"] });
      for (const line of [story, plan.reference, plan.coverage, plan.sample]) expect(m.text).toContain(line);
      if (durations && durations.covered_s < durations.target_s) expect(m.text).toContain("5:00 of 12:00. That leaves 7:00 to illustrate.");
      else expect(m.text).not.toContain("to illustrate.");
      expect(m.text).not.toContain("Stopped");
    };
    expect((await toolOf(first.mcp.token, "present_edit_plan", { ...plan, looks: [] })).error).toBe(true);
    await present(first.mcp.token, plan.story, { target_s: 720, covered_s: 300 });
    const change = await send("Use the projectionist’s original introduction.");
    expect(change.user).toContain("re-present the revised plan");
    expect(change.user).toContain("7:00 to illustrate");
    await present(change.mcp.token, "Open with the projectionist.", { target_s: 720, covered_s: 720 });
    const spoken = await send("Go with Film for the sample, lighter grain and no flicker. Use my Textures folder.");
    expect(spoken.user).toContain("lighter grain and no flicker. Use my Textures folder.");
    expect(spoken.user).toContain("Open with the projectionist.");
    expect(spoken.user).toContain("approves only the sample, including their refinements");
    expect(spoken.user).not.toContain("The creator chose the look");
    await present(spoken.mcp.token, "Open with the projectionist. Keep the grain subtle.");
    const sample = await send("Approve sample · Film");
    expect(sample.user).toContain("Open with the projectionist. Keep the grain subtle.");
    expect(sample.user).toContain("Make only the proposed sample");
    await app.request(`/api/devices/relay/${sample.id}/done`, { method: "POST", ...json({ text: "Here’s the sample." }, device) });
  });
});
