import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-core-"));
process.env.APP_SECRET = "assistant-core-secret";

// one made-up module, added before the server is built: how a tool file under mcp-tools/ reaches the AI
const { MODULES } = await import("./mcp-tools");
const { ToolError } = await import("./mcp-tools/types");
MODULES.push({
  defs: [
    { name: "tiny_prefs", description: "How the user wants to work, by one of the app's own routes.", inputSchema: { type: "object", properties: {} } },
    { name: "tiny_card", description: "Leaves a card.", inputSchema: { type: "object", properties: { id: { type: "string" } } }, dockOnly: true },
    { name: "tiny_wipe", description: "Asks first.", inputSchema: { type: "object", properties: { what: { type: "string" } } } },
  ],
  handlers: {
    tiny_prefs: async (_a, ctx) => ({ talk: (await ctx.json<{ talk: string }>("/api/work-prefs")).talk, as: ctx.user.username }),
    tiny_card: async (a) => ({ id: a.id, status: a.status }),
    tiny_wipe: async (a, ctx) => {
      if (!a.what) throw new ToolError("Say what.");
      await ctx.sure(`Wipe ${String(a.what)}?`);
      wiped.push(`${String(a.what)} by ${ctx.user.username}`);
      return { wiped: a.what };
    },
  },
  steps: { tiny_prefs: "Checking the tiny things" },
  work: (name, _a, r) => (name === "tiny_card" ? { card: { id: `edit:${String(r.id)}:new`, kind: "edit", title: "Tiny edit", href: `/editor/${String(r.id)}`, status: r.status === "done" ? "done" : "running" } } : null),
});
const wiped: string[] = [];

const { createUser, findUser, newApiKey } = await import("./users");
const app = (await import("./boot")).default;
const { handle, pluginToolsOf } = await import("./mcp");
const { checkWork, noteWork, routeOf, runInChat, sweepWork, WAKE, workEnded } = await import("./assistant");
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");
import type { AssistantMessage, AssistantView } from "../contracts/assistant";
import type { ActionNeeded } from "../contracts/library";
const { actionDone } = await import("./lib/action-done");

/** A loaded plug-in whose source is the install's Media Library (LibrarySource.main): a drop "for the library" is refused there. */
const pluggedLibrary = !!(await import("./library/sources")).mainSource();
const ana = createUser("ana", "password1");
createUser("nico", "password1");
const fullKey = `Bearer ${newApiKey(ana, "full")}`;
const mac = pairDevice("ana", "Ana's Mac");
// ana's Media Library is set up (setupAt), so the library tools run instead of the setup card (mediaReady)
(await import("./library/db")).libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_ana', 'ana', 'Library', 'local', ?, 0)").run(JSON.stringify({ setupAt: "2026-11-01T00:00:00.000Z" }));
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ana");

const cookieOf = async (username: string) => {
  const r = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  return r.headers.get("set-cookie")!.split(";")[0]!;
};
const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const rpc = async (authorization: string, method: string, params: unknown = {}) =>
  (await (await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method, params }, { authorization }) })).json()) as {
    result: { tools?: Array<Record<string, unknown>>; content?: Array<{ text: string }>; isError?: boolean; instructions?: string };
  };
const tool = async (authorization: string, name: string, args: Record<string, unknown> = {}) => {
  const r = (await rpc(authorization, "tools/call", { name, arguments: args })).result;
  return { error: !!r.isError, text: r.content![0]!.text };
};
/** The Mac takes the reply's job: its token is the assistant's own, for that reply only. */
const claim = async () => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; user: string; mcp: { token: string } };
const finish = (id: string, text = "Done.") => app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text }, { authorization: `Bearer ${mac.token}` }) });
const viewOf = async (cookie: string) => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as AssistantView;
/** A turn of ana's, with the Mac holding its job: the token to call tools as that reply, and how to end it. */
const turn = async (cookie: string, text: string) => {
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
  const job = await claim();
  return { job, token: `Bearer ${job.mcp.token}`, end: async () => void (await finish(job.id)) };
};

describe("tools kept in their own files", () => {
  it("are listed after the built-in ones, a dock-only one for the assistant alone, and the listing says nothing but name, description and schema (and, to an AI app outside, a title and labels)", async () => {
    const outside = (await rpc(fullKey, "tools/list")).result.tools!;
    expect(outside.map((t) => t.name)).toEqual(expect.arrayContaining(["workshop_projects", "tiny_prefs", "tiny_wipe"]));
    expect(outside.map((t) => t.name)).not.toContain("tiny_card");
    // a plug-in's tool is labelled as one that can remove, so the AI app asks first (mcp.ts annotationsOf)
    const labels = { title: "Tiny prefs", readOnlyHint: false, destructiveHint: true, openWorldHint: false };
    expect(outside.find((t) => t.name === "tiny_prefs")).toEqual({ name: "tiny_prefs", title: "Tiny prefs", description: "How the user wants to work, by one of the app's own routes.", inputSchema: { type: "object", properties: {} }, annotations: labels });
    expect((await tool(fullKey, "tiny_card", { id: "e1" })).text).toBe("tiny_card is for the assistant only.");
    const t = await turn(await cookieOf("ana"), "List them");
    expect((await rpc(t.token, "tools/list")).result.tools!.map((x) => x.name)).toEqual(expect.arrayContaining(["tiny_card", "navigate"]));
    await t.end();
  });

  it("call the site's own routes as the caller, show their step under the reply and leave their card", async () => {
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "How do I like to work?");
    expect(JSON.parse((await tool(t.token, "tiny_prefs")).text)).toMatchObject({ as: "ana" });
    await tool(t.token, "tiny_card", { id: "e7" });
    const reply = (await viewOf(cookie)).messages.at(-1)!;
    expect(reply.steps).toEqual(["Checking the tiny things", "tiny card"]);
    expect(reply.work).toEqual([{ id: "edit:e7:new", kind: "edit", title: "Tiny edit", href: "/editor/e7", status: "running" }]);
    await t.end();
  });

  it("a plug-in's tools bring their own step, card and a paragraph for the guide; a plug-in may answer a module's tool in its place", async () => {
    const plugged = pluginToolsOf([
      {
        id: "tiny",
        tools: {
          defs: [{ name: "tiny_prefs", description: "The plug-in's own.", inputSchema: { type: "object", properties: {} } }],
          handlers: { tiny_prefs: async () => ({ from: "plug-in" }) },
          replaces: ["tiny_prefs"],
          steps: { tiny_prefs: "Asking the plug-in" },
          guide: "On this install the footage is the catalog.",
        },
      } as never,
    ]);
    expect(plugged.steps).toEqual({ tiny_prefs: "Asking the plug-in" });
    const call = async () => new Response("{}", { status: 404 });
    const init = (await handle(call, new Headers({ authorization: fullKey }), { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, "https://tools.example.com", ana, plugged)) as { result: { instructions: string } };
    expect(init.result.instructions.endsWith("\n\nOn this install the footage is the catalog.")).toBe(true);
    const listed = (await handle(call, new Headers({ authorization: fullKey }), { jsonrpc: "2.0", id: 2, method: "tools/list" }, "https://tools.example.com", ana, plugged)) as { result: { tools: Array<{ name: string; description: string }> } };
    expect(listed.result.tools.filter((t) => t.name === "tiny_prefs").map((t) => t.description)).toEqual(["The plug-in's own."]);
    // a dock-only tool is never a plug-in's to replace, as the assistant's own are not
    expect(() => pluginToolsOf([{ id: "p", tools: { defs: [{ name: "tiny_card", description: "x", inputSchema: {} }], handlers: { tiny_card: async () => ({}) }, replaces: ["tiny_card"] } } as never])).toThrow(/not a built-in tool/);
  });
});

describe("a report to the team", () => {
  it("waits on the Send report card with the chat and what failed in it, and goes to the team only on Send report", async () => {
    const sent: unknown[] = [];
    const real = globalThis.fetch;
    process.env.CT_PING_URL = "http://reports.test/api/ping";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== "http://reports.test/api/ping/report") return real(url, init);
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      const cookie = await cookieOf("ana");
      // what failed for ana before she asked: a request and an export
      expect((await app.request("/api/no-such-thing", { headers: { cookie } })).status).toBe(404);
      workEnded("ana", "export:x1", { status: "failed", detail: "The encoder stopped" });
      const t = await turn(cookie, "Claude says test failed after I signed in");
      const asked = await tool(t.token, "report_bug", { what: "Claude says test failed after I signed in", context: "setup_status: not connected" });
      expect(asked.text).toContain("Send this bug report to the Creator Toolset team?");
      await t.end();
      expect(sent).toEqual([]);
      const card = (await viewOf(cookie)).messages.at(-1)!.confirms![0]!;
      expect((await app.request(`/api/assistant/confirms/${card.id}`, { method: "POST", ...json({ yes: true }, { cookie }) })).status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: "bug", what: "Claude says test failed after I signed in", context: "setup_status: not connected" });
      expect((sent[0] as { chat: unknown[] }).chat.at(-1)).toEqual({ role: "user", text: "Claude says test failed after I signed in" });
      expect(sent[0]).toMatchObject({
        failedRequests: expect.arrayContaining([expect.objectContaining({ what: "GET /api/no-such-thing", status: 404, error: "Not Found" })]),
        failedWork: expect.arrayContaining([expect.objectContaining({ what: "Export", error: "The encoder stopped" })]),
      });
    } finally {
      globalThis.fetch = real;
      delete process.env.CT_PING_URL;
    }
  });
});

describe("Report a problem (the dialog)", () => {
  it("shows what failed and every field it sends, and sends nothing before Send", async () => {
    const sent: unknown[] = [];
    const real = globalThis.fetch;
    process.env.CT_PING_URL = "http://reports.test/api/ping";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).startsWith("http://reports.test/")) return real(url, init);
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      const cookie = await cookieOf("ana");
      await app.request("/api/still-not-a-thing", { headers: { cookie } });
      // a refusal of the account gate itself counts too
      findUser("ana")!.read = ["enhance"];
      try {
        expect((await app.request("/api/enhance/x", { method: "POST", headers: { cookie } })).status).toBe(403);
      } finally {
        findUser("ana")!.read = undefined;
      }
      const shown = (await (await app.request("/api/bug-report", { headers: { cookie } })).json()) as Record<string, unknown>;
      expect(Object.keys(shown)).toEqual(expect.arrayContaining(["id", "version", "os", "system", "server", "role", "providers", "computers", "failedRequests", "failedWork", "failedJobs"]));
      expect(JSON.stringify(shown.failedRequests)).toContain("GET /api/still-not-a-thing");
      expect(shown.failedRequests).toEqual(expect.arrayContaining([expect.objectContaining({ what: "POST /api/enhance/x", status: 403, error: "Audio Enhancer is read-only for your account" })]));
      const draft = await app.request("/api/bug-report", { method: "POST", ...json({ what: "Export never finishes", page: "/exports" }, { cookie }) });
      const drafted = (await draft.json()) as { sent: boolean; report: Record<string, unknown> };
      expect(drafted.sent).toBe(false);
      expect(sent).toEqual([]);
      const r = await app.request("/api/bug-report", { method: "POST", ...json({ kind: "bug", what: "Export never finishes", steps: "Pressed Export", page: "/exports", send: true }, { cookie }) });
      expect(await r.json()).toMatchObject({ sent: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: "bug", what: "Export never finishes", page: "/exports", id: shown.id, failedRequests: drafted.report.failedRequests });
    } finally {
      globalThis.fetch = real;
      delete process.env.CT_PING_URL;
    }
  });
});

describe("a tool asks before it deletes", () => {
  it("in the dock the question waits on a card: nothing changes until Yes, which runs it as the person; No drops it; the AI is told how each was answered", async () => {
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "Wipe the tiny things");
    const asked = await tool(t.token, "tiny_wipe", { what: "the cache" });
    expect(asked.error).toBe(false);
    expect(asked.text).toContain('Asked the user: "Wipe the cache?" Nothing has been changed.');
    // asked again in the same reply: still one card
    await tool(t.token, "tiny_wipe", { what: "the cache" });
    await tool(t.token, "tiny_wipe", { what: "the logs" });
    // what a tool checks before it asks still answers at once
    expect(await tool(t.token, "tiny_wipe")).toEqual({ error: true, text: "Say what." });
    expect(wiped).toEqual([]);
    await t.end();
    const cards = (await viewOf(cookie)).messages.at(-1)!.confirms!;
    expect(cards.map((q) => [q.question, q.status])).toEqual([["Wipe the cache?", "waiting"], ["Wipe the logs?", "waiting"]]);
    // the call it stands for never reaches the dock
    expect(JSON.stringify(await viewOf(cookie))).not.toContain("tiny_wipe");

    // someone else's card is not found; a bad answer is refused
    const nico = await cookieOf("nico");
    expect((await app.request(`/api/assistant/confirms/${cards[0]!.id}`, { method: "POST", ...json({ yes: true }, { cookie: nico }) })).status).toBe(404);
    expect((await app.request(`/api/assistant/confirms/${cards[0]!.id}`, { method: "POST", ...json({}, { cookie }) })).status).toBe(400);
    expect(wiped).toEqual([]);

    const yes = await app.request(`/api/assistant/confirms/${cards[0]!.id}`, { method: "POST", ...json({ yes: true }, { cookie }) });
    expect(yes.status).toBe(200);
    expect(wiped).toEqual(["the cache by ana"]);
    expect((await app.request(`/api/assistant/confirms/${cards[0]!.id}`, { method: "POST", ...json({ yes: true }, { cookie }) })).status).toBe(409);
    expect((await app.request(`/api/assistant/confirms/${cards[1]!.id}`, { method: "POST", ...json({ yes: false }, { cookie }) })).status).toBe(200);
    expect(wiped).toEqual(["the cache by ana"]);
    expect((await viewOf(cookie)).messages.at(-1)!.confirms!.map((q) => q.status)).toEqual(["done", "no"]);

    const next = await turn(cookie, "And now?");
    expect(next.job.user).toContain('[asked: "Wipe the cache?" → yes, done');
    expect(next.job.user).toContain('[asked: "Wipe the logs?" → the user said no]');
    await next.end();
  });

  it("deleting a scheduled task asks first, with the task's name", async () => {
    const cookie = await cookieOf("ana");
    const made = (await (await app.request("/api/automations", { method: "POST", ...json({ name: "Monday comments", prompt: "Read them", schedule: { kind: "interval", everyMinutes: 60 }, timezone: "UTC", enabled: false }, { cookie }) })).json()) as { id: string };
    expect(made.id).toBeTruthy();
    const t = await turn(cookie, "Delete that task");
    expect((await tool(t.token, "delete_scheduled_task", { id: made.id })).text).toContain('Asked the user: "Delete the scheduled task "Monday comments"?"');
    expect((await tool(t.token, "delete_scheduled_task", { id: "nope" })).error).toBe(true);
    await t.end();
    const list = async () => ((await (await app.request("/api/automations", { headers: { cookie } })).json()) as { items: Array<{ id: string }> }).items.map((x) => x.id);
    expect(await list()).toContain(made.id);
    const card = (await viewOf(cookie)).messages.at(-1)!.confirms![0]!;
    expect((await app.request(`/api/assistant/confirms/${card.id}`, { method: "POST", ...json({ yes: true }, { cookie }) })).status).toBe(200);
    expect(await list()).not.toContain(made.id);
  });
});

describe("progress and recovery", () => {
  it("retains a whole interim sentence, counts changes once, and ignores a stopped call's later updates", async () => {
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "Make two thumbnails");
    const send = (kind: string, body: unknown) => app.request(`/api/devices/relay/${t.job.id}/${kind}`, { method: "POST", ...json(body, { authorization: `Bearer ${mac.token}` }) });
    await send("text", { text: "Making" });
    await send("text", { text: "Making both thumbnails now." });
    await send("step", { label: "Command: cat /home/example/private" });
    const first = (await viewOf(cookie)).messages.at(-1)!;
    expect(first).toMatchObject({ status: "thinking", text: "Making both thumbnails now.", steps: ["Running a command"], progress: { count: 1 } });
    await send("step", { label: "Command: cat /home/example/private" });
    await send("text", { text: first.text });
    expect((await viewOf(cookie)).messages.at(-1)!.progress).toEqual(first.progress);
    await tool(t.token, "tiny_prefs");
    await tool(t.token, "tiny_wipe");
    expect((await viewOf(cookie)).messages.at(-1)?.progress).toMatchObject({ count: 3, completed: "Checking the tiny things", result: "Could not complete this step" });
    const status = await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "status?" }, { cookie }) });
    const snapshot = await status.json() as AssistantView;
    expect(snapshot.messages.at(-1)).toMatchObject({ status: "done", text: expect.stringContaining("The reply is still open") });
    expect(snapshot.messages.filter((m) => m.status === "thinking").map((m) => m.id)).toEqual([first.id]);
    await app.request("/api/assistant/stop", { method: "POST", ...json({ reply: first.id }, { cookie }) });
    await send("text", { text: "This late chunk must stay out of the stopped reply." });
    const stopped = await viewOf(cookie);
    expect(stopped.messages.find((m) => m.id === first.id)?.text).toBe("Making both thumbnails now.\n\n*Stopped.*");
    expect(stopped.resumable).toBe(first.id);
  });

  it("answers status without a provider run and resumes the original task once by reply id", async () => {
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "Finish the tiny film");
    await tool(t.token, "tiny_card", { id: "checkpoint", status: "done" });
    await app.request(`/api/devices/relay/${t.job.id}/fail`, { method: "POST", ...json({ error: "Computer disconnected" }, { authorization: `Bearer ${mac.token}` }) });
    await vi.waitFor(async () => expect((await viewOf(cookie)).messages.at(-1)?.status).toBe("error"));
    const { id, resumable } = await viewOf(cookie);
    expect(resumable).toBeTruthy();
    const post = (data: unknown) => app.request(`/api/assistant/chats/${id}/turn`, { method: "POST", ...json(data, { cookie }) });
    const status = await (await post({ text: "status?" })).json() as AssistantView;
    expect(status.messages.at(-1)).toMatchObject({ status: "done", text: expect.stringContaining("1 of 1 tasks reported completion") });
    expect(status.resumable).toBe(resumable);
    expect((await post({ text: "Resume", resumeOf: "stale" })).status).toBe(409);
    const again = () => post({ text: "Resume", resumeOf: resumable });
    const pair = await Promise.all([again(), again()]);
    expect(pair.map((r) => r.status).sort()).toEqual([200, 202]);
    const resumed = await claim();
    expect(resumed.user).toContain("Finish the tiny film");
    expect(resumed.user).toContain("edit:checkpoint:new (done)");
    expect(resumed.user).toContain("continue only the missing steps");
    await finish(resumed.id);
    await vi.waitFor(async () => expect((await viewOf(cookie)).messages.at(-1)?.status).toBe("done"));
    expect((await again()).status).toBe(200);
    const after = await viewOf(cookie);
    expect(after.resumable).toBeUndefined();
    expect(after.messages.filter((m) => m.resumeOf === resumable)).toHaveLength(1);
    expect(after.messages.find((m) => m.id === resumable)?.status).toBe("error");
  });
});

describe("Retry", () => {

  it("keeps a failed reply that holds a card of work it started, and still says the question once even if retried twice", async () => {
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "Edit the tiny reel");
    await tool(t.token, "tiny_card", { id: "e40" });
    await app.request(`/api/devices/relay/${t.job.id}/fail`, { method: "POST", ...json({ error: "The Mac lost the job" }, { authorization: `Bearer ${mac.token}` }) });
    await vi.waitFor(async () => expect((await viewOf(cookie)).messages.at(-1)).toMatchObject({ status: "error" }));
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Edit the tiny reel", again: true }, { cookie }) })).status).toBe(202);
    const end = (await viewOf(cookie)).messages.slice(-3);
    expect(end.map((m: AssistantMessage) => [m.role, m.status ?? null])).toEqual([["user", null], ["assistant", "error"], ["assistant", "thinking"]]);
    expect(end[1]!.work?.length).toBeGreaterThan(0);
    // a stale retry while already thinking is 404, never a second user bubble
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Edit the tiny reel", again: true }, { cookie }) })).status).toBe(404);
    const second = await claim();
    await app.request(`/api/devices/relay/${second.id}/fail`, { method: "POST", ...json({ error: "Timed out again" }, { authorization: `Bearer ${mac.token}` }) });
    await vi.waitFor(async () => expect((await viewOf(cookie)).messages.at(-1)).toMatchObject({ status: "error", text: expect.stringContaining("Timed out again") }));
    // retrying again walks back past the kept error reply to the same user prompt (even with empty text)
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "", again: true }, { cookie }) })).status).toBe(202);
    const afterSecond = (await viewOf(cookie)).messages.slice(-3);
    expect(afterSecond.map((m: AssistantMessage) => [m.role, m.status ?? null])).toEqual([["user", null], ["assistant", "error"], ["assistant", "thinking"]]);
    await finish((await claim()).id);
    // a rejected 404 retry on a snoozed finished chat must not unsnooze it in memory
    const chatId = (await viewOf(cookie)).id;
    const until = Date.now() + 60_000;
    expect((await app.request(`/api/assistant/chats/${chatId}/snooze`, { method: "POST", ...json({ until }, { cookie }) })).status).toBe(200);
    expect((await app.request(`/api/assistant/chats/${chatId}/turn`, { method: "POST", ...json({ text: "Edit the tiny reel", again: true }, { cookie }) })).status).toBe(404);
    const chats = ((await (await app.request("/api/assistant/chats", { headers: { cookie } })).json()) as { chats: Array<{ id: string; snoozed?: number }> }).chats;
    expect(chats.find((x) => x.id === chatId)?.snoozed).toBe(until);
    await app.request(`/api/assistant/chats/${chatId}/snooze`, { method: "POST", ...json({ until: null }, { cookie }) });
  });
});

describe("work the assistant started ends", () => {
  it("a card whose work stopped without telling the chat stops spinning: two sweeps in a row must find it over", async () => {
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "Start the tiny edit");
    await tool(t.token, "tiny_card", { id: "e20" });
    await t.end();
    let alive = true;
    checkWork("edit", () => {
      throw new Error("a check that fails says nothing: the next one answers");
    });
    checkWork("edit:e20", () => (alive ? null : { status: "stopped", detail: "Stopped" }));
    const card = async () => (await viewOf(cookie)).messages.flatMap((m: AssistantMessage) => m.work ?? []).find((w) => w.id === "edit:e20:new");
    await sweepWork();
    await sweepWork();
    expect(await card()).toMatchObject({ status: "running" });
    alive = false;
    await sweepWork();   // the first miss: its own end may still be on its way
    expect(await card()).toMatchObject({ status: "running" });
    await sweepWork();
    expect(await card()).toMatchObject({ status: "stopped", detail: "Stopped" });
  });

  it("an orphaned card that no registered check recognizes stops after two sweeps", async () => {
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "Start an orphaned job");
    const reply = (await viewOf(cookie)).messages.at(-1)!.id;
    noteWork("ana", reply, { id: "orphan:99", kind: "edit", title: "Orphaned", href: "/editor/orphan99", status: "running" });
    await t.end();
    checkWork("orphan", () => undefined);
    const card = async () => (await viewOf(cookie)).messages.flatMap((m: AssistantMessage) => m.work ?? []).find((w) => w.id === "orphan:99");
    await sweepWork();
    expect(await card()).toMatchObject({ status: "running" });
    await sweepWork();
    expect(await card()).toMatchObject({ status: "stopped", detail: "Stopped" });
  });

  it("an edit done on a later try clears its failed cards further up; another edit's failure stays", async () => {
    const cookie = await cookieOf("ana");
    for (const id of ["e30", "e31"]) {
      const t = await turn(cookie, `Start ${id}`);
      await tool(t.token, "tiny_card", { id });
      await t.end();
      workEnded("ana", `edit:${id}`, { status: "failed", detail: "Not in a footage folder" });
    }
    // a run that only waits (for a folder) also ends "done", and clears nothing
    const waits = await turn(cookie, "Retry e30");
    await tool(waits.token, "tiny_card", { id: "e30" });
    await waits.end();
    expect(workEnded("ana", "edit:e30", { status: "done", detail: "Waits for a Project files folder" })).toBe(true);
    expect((await viewOf(cookie)).messages.flatMap((m: AssistantMessage) => m.work ?? []).filter((w) => w.id === "edit:e30:new")[0]).toMatchObject({ status: "failed" });
    const again = await turn(cookie, "Retry e30 again");
    await tool(again.token, "tiny_card", { id: "e30" });
    await again.end();
    expect(workEnded("ana", "edit:e30", { status: "done", detail: "Done", redone: true })).toBe(true);
    const cards = (await viewOf(cookie)).messages.flatMap((m: AssistantMessage) => m.work ?? []);
    expect(cards.filter((w) => w.id === "edit:e30:new").map((w) => [w.status, w.detail])).toEqual([["done", "Done on a later try"], ["done", "Waits for a Project files folder"], ["done", "Done"]]);
    expect(cards.find((w) => w.id === "edit:e31:new")).toMatchObject({ status: "failed" });
  });

  it("its running card gets its end and the chat says so once, with answer buttons; work nobody started from the chat says nothing", async () => {
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "Start the tiny edit");
    await tool(t.token, "tiny_card", { id: "e9" });
    await t.end();
    // the reply that started it has ended; while ANOTHER reply is being written in that chat the line waits for it to end
    const other = await turn(cookie, "And something else meanwhile");
    expect(workEnded("ana", "edit:e9", { status: "done", detail: "First cut is ready", say: "The first cut of Tiny edit is ready.", choices: ["Show me", "Carry on"] })).toBe(true);
    let messages = (await viewOf(cookie)).messages;
    expect(messages.at(-1)!.status).toBe("thinking");
    expect(messages.at(-3)!.work![0]).toMatchObject({ status: "done", detail: "First cut is ready" });
    await other.end();
    messages = (await viewOf(cookie)).messages;
    expect(messages.slice(-2).map((m: AssistantMessage) => [m.role, m.text, m.status])).toEqual([["assistant", "Done.", "done"], ["assistant", "The first cut of Tiny edit is ready.", "done"]]);
    expect(messages.at(-1)!.choices).toEqual(["Show me", "Carry on"]);

    // work that ends while the reply that started it is still being written, and that reply then reads it with a tool:
    // the reply says so itself, and no second line follows it
    const same = await turn(cookie, "Start another and wait for it");
    await tool(same.token, "tiny_card", { id: "e10" });
    expect(workEnded("ana", "edit:e10", { status: "done", detail: "Ready", say: "Not said: the reply says it", href: "/editor/e10/first" })).toBe(true);
    await tool(same.token, "tiny_card", { id: "e10", status: "done" });
    await same.end();
    messages = (await viewOf(cookie)).messages;
    expect(messages.at(-1)).toMatchObject({ text: "Done.", work: [{ id: "edit:e10:new", status: "done", href: "/editor/e10/first" }] });
    // the same, but the reply never looks at it again: the line comes once the reply has ended
    const blind = await turn(cookie, "Start a third and move on");
    await tool(blind.token, "tiny_card", { id: "e11" });
    expect(workEnded("ana", "edit:e11", { status: "done", say: "The third is ready." })).toBe(true);
    await blind.end();
    expect((await viewOf(cookie)).messages.at(-1)!.text).toBe("The third is ready.");
    // ended already, or never started from the chat: nothing more is said
    expect(workEnded("ana", "edit:e9", { status: "done", say: "Again" })).toBe(false);
    expect(workEnded("ana", "edit:e", { status: "done", say: "Not this one" })).toBe(false);
    expect((await viewOf(cookie)).messages.at(-1)!.text).toBe("The third is ready.");
  });

  it("work that failed wakes its chat with one reply; work that reply starts and that fails again, or the reply failing, wakes nothing more", async () => {
    process.env.PUBLIC_ORIGIN = "https://tiny.example";
    try {
      const cookie = await cookieOf("ana");
      const said = async () => (await viewOf(cookie)).messages.slice(-3).map((m: AssistantMessage) => [m.role, m.text, m.status ?? null]);
      const fail = (id: string) => workEnded("ana", `edit:${id}`, { status: "failed", detail: "Not in a footage folder", say: `Cut failed on ${id}.`, choices: ["Retry"], wake: true });
      const t = await turn(cookie, "Edit the tiny video");
      await tool(t.token, "tiny_card", { id: "e30" });
      await t.end();
      expect(fail("e30")).toBe(true);
      // the line, then the chat's own ask, answered on the Mac like any turn
      const woken = await claim();
      expect(await said()).toEqual([["assistant", "Cut failed on e30.", "done"], ["user", WAKE, null], ["assistant", "", "thinking"]]);
      expect((await viewOf(cookie)).messages.at(-2)!.woke).toBe(true);
      // the woken reply runs the work again and it fails again: the line only
      await tool(`Bearer ${woken.mcp.token}`, "tiny_card", { id: "e31" });
      await finish(woken.id, "Added the folder and ran it again.");
      expect(fail("e31")).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(await said()).toEqual([["user", WAKE, null], ["assistant", "Added the folder and ran it again.", "done"], ["assistant", "Cut failed on e31.", "done"]]);

      // once the person writes, a failure wakes the chat again; that woken reply failing starts nothing
      const again = await turn(cookie, "Try the other folder");
      await tool(again.token, "tiny_card", { id: "e32" });
      await again.end();
      expect(fail("e32")).toBe(true);
      const second = await claim();
      await app.request(`/api/devices/relay/${second.id}/fail`, { method: "POST", ...json({ error: "The Mac lost the job" }, { authorization: `Bearer ${mac.token}` }) });
      await new Promise((r) => setTimeout(r, 50));
      const end = (await viewOf(cookie)).messages;
      expect(end.at(-1)).toMatchObject({ role: "assistant", status: "error" });
      expect(end.at(-2)).toMatchObject({ role: "user", text: WAKE });
      expect(end.filter((m: AssistantMessage) => m.status === "thinking")).toEqual([]);
    } finally {
      delete process.env.PUBLIC_ORIGIN;
    }
  });

  it("a card on the line work posted carries the person's last ask on once it is done, and once only; never an ask the app sent", async () => {
    const cookie = await cookieOf("ana");
    const tail = async (n: number) => (await viewOf(cookie)).messages.slice(-n).map((m: AssistantMessage) => [m.role, m.text, m.status ?? null, !!m.action]);
    const go = { say: (ask: string) => ask, url: "https://tiny.example/api/mcp", admin: true };
    const card = (workspace: string) => ({ kind: "setup", workspace, title: "Set up the Media Library", line: "Set it up", actions: [] }) as unknown as ActionNeeded;
    const setUp = (workspace: string) => actionDone("ana", (a) => a.kind === "setup" && a.workspace === workspace, go);
    // user ask → reply → the work's line with its wait card
    const t = await turn(cookie, "Edit the tiny video");
    await tool(t.token, "tiny_card", { id: "e40" });
    await t.end();
    expect(workEnded("ana", "edit:e40", { status: "done", detail: "Waits for setup", say: "e40 waits for the Media Library setup.", action: card("tiny-ws") })).toBe(true);
    expect(await tail(3)).toEqual([["user", "Edit the tiny video", null, false], ["assistant", "Done.", "done", false], ["assistant", "e40 waits for the Media Library setup.", "done", true]]);
    setUp("tiny-ws");
    const job = await claim();
    expect(await tail(3)).toEqual([["assistant", "e40 waits for the Media Library setup.", "done", false], ["user", "Edit the tiny video", null, false], ["assistant", "", "thinking", false]]);
    await finish(job.id, "Carried on.");
    const n = (await viewOf(cookie)).messages.length;
    setUp("tiny-ws");   // the card is gone: nothing more
    expect((await viewOf(cookie)).messages.length).toBe(n);

    // the last ask is the app's own (a woken reply that failed): the card goes, and the chat waits for the person
    process.env.PUBLIC_ORIGIN = "https://tiny.example";
    try {
      const u = await turn(cookie, "Edit the other one");
      await tool(u.token, "tiny_card", { id: "e41" });
      await u.end();
      workEnded("ana", "edit:e41", { status: "failed", say: "Cut failed on e41.", wake: true });
      const woken = await claim();
      await tool(`Bearer ${woken.mcp.token}`, "tiny_card", { id: "e42" });
      await app.request(`/api/devices/relay/${woken.id}/fail`, { method: "POST", ...json({ error: "The Mac lost the job" }, { authorization: `Bearer ${mac.token}` }) });
      expect(workEnded("ana", "edit:e42", { status: "done", say: "e42 waits for the Media Library setup.", action: card("tiny-ws-2") })).toBe(true);
      setUp("tiny-ws-2");
      await new Promise((r) => setTimeout(r, 50));
      expect(await tail(3)).toEqual([["user", WAKE, null, false], ["assistant", "Claude on the Mac: The Mac lost the job", "error", false], ["assistant", "e42 waits for the Media Library setup.", "done", false]]);
    } finally {
      delete process.env.PUBLIC_ORIGIN;
    }
  });

  it("persisted pendingResume and pendingWake survive a simulated restart even when another job ends with say only or noteWork touches a different card", async () => {
    const { readFileSync, utimesSync, writeFileSync } = await import("node:fs");
    const convFile = path.join(process.env.DATA_DIR!, "assistant", "ana.json");
    const patchDisk = (patch: { pendingResume?: string; pendingWake?: boolean }) => {
      const data = JSON.parse(readFileSync(convFile, "utf8")) as Record<string, unknown>;
      Object.assign(data, patch);
      writeFileSync(convFile, JSON.stringify(data));
      // bump mtime so load() reloads from disk as after a process restart while in-memory `later` is empty
      const future = Date.now() / 1000 + 5;
      utimesSync(convFile, future, future);
    };
    process.env.PUBLIC_ORIGIN = "https://tiny.example";
    try {
      const cookie = await cookieOf("ana");
      // 1) pendingResume persisted before restart survives a say-only workEnded + noteWork for a different card
      const setup1 = await turn(cookie, "Start jobs before restart");
      await tool(setup1.token, "tiny_card", { id: "rstA" });
      await setup1.end();
      const thinking1 = await turn(cookie, "Still replying across restart");
      const reply1 = (await viewOf(cookie)).messages.at(-1)!.id;
      patchDisk({ pendingResume: "Carry on with the pre-restart cut." });
      expect(workEnded("ana", "edit:rstA", { status: "done", detail: "Ready", say: "rstA is ready." })).toBe(true);
      noteWork("ana", reply1, { id: "edit:other1:new", kind: "edit", title: "Other 1", href: "/editor/other1", status: "running" });
      await thinking1.end();
      const resumed = await claim();
      const msgs1 = (await viewOf(cookie)).messages;
      expect(msgs1.some((m: AssistantMessage) => m.role === "assistant" && m.text === "rstA is ready.")).toBe(true);
      expect(msgs1.at(-2)).toMatchObject({ role: "user", woke: true, text: "Carry on with the pre-restart cut." });
      await finish(resumed.id, "Resumed cleanly.");

      // 2) pendingWake persisted before restart survives a say-only workEnded + noteWork for a different card
      const setup2 = await turn(cookie, "Start failing job before restart");
      await tool(setup2.token, "tiny_card", { id: "rstW" });
      await setup2.end();
      const thinking2 = await turn(cookie, "Still replying when wake waits");
      const reply2 = (await viewOf(cookie)).messages.at(-1)!.id;
      patchDisk({ pendingWake: true });
      expect(workEnded("ana", "edit:rstW", { status: "done", detail: "Ready", say: "rstW is ready." })).toBe(true);
      noteWork("ana", reply2, { id: "edit:other2:new", kind: "edit", title: "Other 2", href: "/editor/other2", status: "running" });
      await thinking2.end();
      const woken = await claim();
      const msgs2 = (await viewOf(cookie)).messages;
      expect(msgs2.some((m: AssistantMessage) => m.role === "assistant" && m.text === "rstW is ready.")).toBe(true);
      expect(msgs2.at(-2)).toMatchObject({ role: "user", woke: true, text: WAKE });
      await finish(woken.id, "Woken cleanly.");
    } finally {
      delete process.env.PUBLIC_ORIGIN;
    }
  });
});

describe("a Video Note read back", () => {
  it("a new note comes with its summary, and with what is said in it when asked; a long recording is cut and says so", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const NOTE = "11111111-2222-4333-8444-555555555555";
    const dir = path.join(process.env.DATA_DIR!, "clips", NOTE);
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    // as processClip leaves a fresh note: a summary and chapters, no blocks yet
    writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id: NOTE, name: "Tiny tumbles plan", owner: "ana", duration: 60, bytes: 1, mime: "video/mp4", status: "ready", progress: 1, summary: "A plan for the first class.", chapters: [{ t: 0, title: "Start" }], createdAt: now, updatedAt: now }));
    writeFileSync(path.join(dir, "transcript.json"), JSON.stringify({ words: ["We", "start", "with", "a", "roll."].map((text, i) => ({ text, start: i, end: i + 1 })) }));
    const t = await turn(await cookieOf("ana"), "Sum it up");
    const plain = JSON.parse((await tool(t.token, "notes_get", { id: NOTE })).text);
    expect(plain).toMatchObject({ id: NOTE, status: "ready", summary: "A plan for the first class.", chapters: ["0:00.00 Start"] });
    expect(plain.transcript).toBeUndefined();
    expect(JSON.parse((await tool(t.token, "notes_get", { id: NOTE, transcript: true })).text).transcript).toBe("We start with a roll.");
    writeFileSync(path.join(dir, "transcript.json"), JSON.stringify({ words: Array.from({ length: 4000 }, (_, i) => ({ text: "tumble", start: i, end: i + 1 })) }));
    const long = JSON.parse((await tool(t.token, "notes_get", { id: NOTE, transcript: true })).text).transcript as string;
    expect(long.length).toBeLessThan(12_200);
    expect(long).toContain("(cut: 27,999 characters in all; the page has the rest)");
    await t.end();
  });
});

describe("a file dropped for the Media Library", () => {
  /** A file dropped in the chat, uploaded as the dock does (one part). */
  const drop = async (cookie: string, name: string) => {
    const bytes = Buffer.alloc(4096, 7);
    const { id, partSize } = (await (await app.request("/api/assistant/files", { method: "POST", ...json({ name, mime: "video/mp4", size: bytes.length }, { cookie }) })).json()) as { id: string; partSize: number };
    await app.request(`/api/assistant/files/${id}/parts/1`, { method: "POST", headers: { cookie, "upload-length": String(bytes.length), "upload-part-size": String(partSize), "content-length": String(bytes.length), "content-type": "application/octet-stream" }, body: bytes });
    expect((await app.request(`/api/assistant/files/${id}/complete`, { method: "POST", headers: { cookie } })).status).toBe(200);
    return id;
  };

  // with a plug-in loaded that IS the Media Library there is no storage library to drop into: nothing to compare against
  it.skipIf(pluggedLibrary)("goes into the workspace's own library, also on an install whose Media Library is a plug-in's source where no plug-in serves this workspace (chat-to-library.test.ts: one that does)", async () => {
    const { registerLibrarySlot, resetLibrarySlots } = await import("./library/sources");
    const { libraryDb } = await import("./library/db");
    (await import("./mcp")).SORT_WAIT_S.added = 0; // the line as it is the moment the file is in, without waiting for the sorting
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "Put this in my library");
    // the library takes a person's files (Upload all); under none a chat's save is refused (upload-hardening.test.ts)
    await (await import("./library/access")).ensureLibrary("ana");
    libraryDb().prepare(`UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all')`).run();
    const count = () => (libraryDb().prepare("SELECT COUNT(*) AS n FROM assets").get() as { n: number }).n;
    // an extra source beside the app's own library changes nothing: the file goes in
    registerLibrarySlot("tiny", { source: { id: "extras", label: "Extras" } });
    const added = JSON.parse((await tool(t.token, "use_file", { file: await drop(cookie, "Sea.mp4"), to: "library" })).text) as { said: string };
    expect(added.said).toMatch(/^1 clip added/);
    const before = count();
    expect(before).toBeGreaterThan(0);
    // a source that is the server's Media Library, with no plug-in serving this workspace: the workspace's own library takes it
    resetLibrarySlots();
    registerLibrarySlot("tiny", { source: { id: "catalog", label: "Footage catalog", main: true } });
    try {
      // (the same bytes as Sea.mp4: the library's duplicate check answers with that asset, still in the library)
      const two = JSON.parse((await tool(t.token, "use_file", { files: [await drop(cookie, "Talk.mp4"), await drop(cookie, "Roll.mp4")], to: "library" })).text) as { said: string; files: { version_id?: string; error?: string }[] };
      expect(two.files.map((f) => [!!f.version_id, f.error])).toEqual([[true, undefined], [true, undefined]]);
      expect(count()).toBe(before);
    } finally {
      resetLibrarySlots();
      await t.end();
    }
  });
});

describe("a search a plug-in's Media Library refuses", () => {
  // with the real plug-in loaded its own source is the main one: this test's made-up source would not be the one searched
  it.skipIf(pluggedLibrary)("says the source's own reason instead of finding nothing; any other failure still lists nothing", async () => {
    const { registerLibrarySlot, resetLibrarySlots, SourceRefusal } = await import("./library/sources");
    let fail: Error = new SourceRefusal("This account's AI has no footage access: an admin turns it on in Settings.");
    registerLibrarySlot("tiny", {
      source: { id: "catalog", label: "Footage catalog", main: true, list: async () => { throw fail; } },
      policies: [{ sourceId: "catalog", canSee: () => true }],
    });
    try {
      const refused = JSON.parse((await tool(fullKey, "media_search", { q: "mat" })).text) as { files: unknown[]; note?: string };
      expect(refused.files).toEqual([]);
      expect(refused.note).toBe("Footage catalog: This account's AI has no footage access: an admin turns it on in Settings.");
      // an error that is no refusal keeps its words to itself
      fail = new Error("catalog.internal:8080 ECONNREFUSED");
      const broken = JSON.parse((await tool(fullKey, "media_search", { q: "mat" })).text) as { files: unknown[]; note?: string };
      expect(broken.files).toEqual([]);
      expect(broken.note).toBeUndefined();
    } finally {
      resetLibrarySlots();
    }
  });
});

describe("the built-in Finals tools", () => {
  const FINALS = ["finals_pieces", "finals_piece_update", "finals_piece_trash"];
  const listed = async () => (await rpc(fullKey, "tools/list")).result.tools!.map((t) => String(t.name));
  const guide = async () => String((await rpc(fullKey, "initialize")).result.instructions);

  it.skipIf(pluggedLibrary)("are left out, with their paragraph, where a plug-in's source is the Media Library (its page never shows the app's own pieces)", async () => {
    const { registerLibrarySlot, resetLibrarySlots } = await import("./library/sources");
    expect(await listed()).toEqual(expect.arrayContaining(FINALS));
    expect(await guide()).toContain("finals_pieces lists them");
    registerLibrarySlot("tiny", { source: { id: "catalog", label: "Footage catalog", main: true } });
    try {
      expect((await listed()).filter((n) => FINALS.includes(n))).toEqual([]);
      expect(await guide()).not.toContain("finals_pieces");
      // and a call by name is not served either
      expect((await tool(fullKey, "finals_pieces")).error).toBe(true);
    } finally {
      resetLibrarySlots();
    }
  });
});

describe("the assistant asks for a folder", () => {
  it("in the Mac app the reply gets a Choose a folder button; anywhere else the AI is told to ask for a drop or a typed path", async () => {
    const cookie = await cookieOf("ana");
    const from = async (context: Record<string, unknown>) => {
      expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Edit my shoot", context }, { cookie }) })).status).toBe(202);
      const job = await claim();
      return { token: `Bearer ${job.mcp.token}`, end: () => finish(job.id) };
    };
    const browser = await from({ path: "/editor", title: "AI Editor" });
    expect(await tool(browser.token, "ask_folder", { why: "the shoot to edit" })).toEqual({ error: true, text: "The user is not in the Creator Toolset Mac app, so no button can choose a folder: ask them to drop the folder on the chat, or to type its path." });
    await browser.end();
    expect((await viewOf(cookie)).messages.at(-1)!.folderAsk).toBeUndefined();
    const mac = await from({ path: "/editor", title: "AI Editor", mac: true });
    expect((await tool(mac.token, "ask_folder", { why: "the  shoot to edit" })).error).toBe(false);
    await mac.end();
    expect((await viewOf(cookie)).messages.at(-1)!.folderAsk).toEqual({ why: "the shoot to edit" });
    // the chosen folder comes as the next message's folder, as a drop does
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "", paths: ["/Users/you/Movies/Tiny shoot"] }, { cookie }) })).status).toBe(202);
    const next = await claim();
    expect(next.user).toContain('The user dropped a folder from their computer: "/Users/you/Movies/Tiny shoot" (its path there).');
    await finish(next.id);
  });
});

describe("a scheduled run has nobody at the screen", () => {
  it("opening a page or asking for a key is refused there, in words the AI can act on", async () => {
    const run = runInChat("ana", { task: { id: "t1", name: "Weekly" }, prompt: "Do the weekly thing", preface: "", fresh: true, route: routeOf("ana", false)!, url: "http://localhost/api/mcp" });
    const job = await claim();
    const token = `Bearer ${job.mcp.token}`;
    expect(await tool(token, "navigate", { path: "/workshop" })).toEqual({ error: true, text: "Nobody is at the screen in a scheduled run: say it in your answer instead." });
    expect((await tool(token, "ask_secret", { env: "DEEPGRAM_API_KEY", why: "x" })).error).toBe(true);
    expect((await viewOf(await cookieOf("ana"))).navigate).toBeNull();
    await finish(job.id);
    await run;
  });
});
