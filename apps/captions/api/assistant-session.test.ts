import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// A chat keeps its Claude session on the Mac: the next Claude turn reopens it and is sent only what came after.
const DATA = (process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-session-")));
process.env.APP_SECRET = "assistant-test-secret";
afterAll(() => rmSync(DATA, { recursive: true, force: true }));
vi.setConfig({ testTimeout: 30_000 });

type View = import("../contracts/assistant").AssistantView;
type Job = { id: string; user: string; session?: string; resume?: string; fork?: boolean; chat?: boolean; mcp?: { token: string } };
const json = (body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const usage = { input: 10, output: 5, cost_usd: 0.1 };
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

/** A person whose Mac runs one CLI; `sessions`: their Mac's app keeps a chat's session for every CLI (its poll says so). */
async function person(name: string, driver = "claude", sessions = true) {
  const app = (await import("./boot")).default;
  const { createUser } = await import("./users");
  const { pairDevice } = await import("./lib/devices");
  const { saveSettings } = await import("./lib/providers");
  const { DEFAULT_SETTINGS } = await import("../contracts/providers");
  createUser(name, "password1");
  const mac = pairDevice(name, `${name}'s Mac`);
  await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: driver, driver, name: driver, enabled: true, device: mac.device.id }], default: { instance: driver, model: "", effort: "recommended" } } as never, name);
  const login = await app.request("/api/auth/login", json({ username: name, password: "password1" }));
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const device = { authorization: `Bearer ${mac.token}` };
  const view = async () => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View;
  const reply = async () => (await view()).messages.at(-1)!;
  return {
    app,
    view,
    send: (text: string) => app.request("/api/assistant/turn", json({ text }, { cookie })),
    sendTo: (chat: string, text: string) => app.request(`/api/assistant/chats/${chat}/turn`, json({ text }, { cookie })),
    branch: async (chat: string, from: string) => (await (await app.request(`/api/assistant/chats/${chat}/branch`, json({ from }, { cookie }))).json()) as { id: string },
    replyIn: async (chat: string) => ((await (await app.request(`/api/assistant/chats/${chat}`, { headers: { cookie } })).json()) as View).messages.at(-1)!,
    claim: async () => (await (await app.request("/api/devices/relay/wait", json(sessions ? { sessions: true } : {}, device))).json()) as Job,
    relay: (id: string, what: string, body: unknown) => app.request(`/api/devices/relay/${id}/${what}`, json(body, device)),
    settled: async () => {
      for (let i = 0; i < 100 && (await reply()).status === "thinking"; i++) await new Promise((r) => setTimeout(r, 20));
      return reply();
    },
  };
}

describe("a chat's Claude session", () => {
  it("is reopened with only what is new, and started again from the whole chat when the Mac no longer has it", async () => {
    const a = await person("ana");
    await a.send("First question about the reel");
    const first = await a.claim();
    expect(first.session).toBeTruthy();
    expect(first.chat).toBe(true);
    expect(first.resume).toBeUndefined();
    await a.relay(first.id, "done", { text: "First answer", usage, session_id: "sess-1" });
    expect(await a.settled()).toMatchObject({ status: "done", text: "First answer" });

    await a.send("Second question");
    const second = await a.claim();
    expect(second).toMatchObject({ session: first.session, resume: "sess-1" });
    expect(second.user).toContain("Second question");
    expect(second.user).not.toContain("First question about the reel");
    await a.relay(second.id, "done", { text: "Second answer", usage, session_id: "sess-1", session_state: "resumed" });
    await a.settled();

    // the session is gone on the Mac: the same turn runs once more, sent the whole chat, and its new session is kept
    await a.send("Third question");
    const gone = await a.claim();
    expect(gone.resume).toBe("sess-1");
    await a.relay(gone.id, "fail", { error: "the Claude session this turn resumes is gone", gone: true });
    const again = await a.claim();
    expect(again.resume).toBeUndefined();
    expect(again.user).toContain("First question about the reel");
    expect(again.user).toContain("Third question");
    await a.relay(again.id, "done", { text: "Third answer", usage, session_id: "sess-2" });
    expect(await a.settled()).toMatchObject({ status: "done", text: "Third answer" });

    await a.send("Fourth question");
    const fourth = await a.claim();
    expect(fourth.resume).toBe("sess-2");
    expect(fourth.user).not.toContain("Third question");
    await a.relay(fourth.id, "done", { text: "Fourth answer", usage, session_id: "sess-2" });
    await a.settled();
  });

  it("is kept by every CLI whose Mac app keeps one; an older app's other CLIs run from the chat's text", async () => {
    const cleo = await person("cleo", "codex");
    // the Mac is polling (as it always is) when the message comes: its poll said it keeps sessions
    const polled = cleo.claim();
    await tick();
    await cleo.send("Cut the reel");
    const first = await polled;
    expect(first).toMatchObject({ chat: true });
    await cleo.relay(first.id, "done", { text: "Cut it", usage, session_id: "thread-1" });
    await cleo.settled();
    await cleo.send("Tighter");
    expect(await cleo.claim()).toMatchObject({ resume: "thread-1" });

    const olga = await person("olga", "codex", false);
    await olga.send("Cut the reel");
    const old = await olga.claim();
    expect(old.session).toBeUndefined();
    expect(old.chat).toBeUndefined();
  });

  it("never repeats an app tool call just because a reopened session reports it is gone", async () => {
    const a = await person("cutters");
    await a.send("Review the film");
    await a.relay((await a.claim()).id, "done", { text: "Reviewed", session_id: "cut-session" });
    await a.settled();
    await a.send("Select the shots");
    const job = await a.claim();
    expect(job.resume).toBe("cut-session");
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "work_checkpoint", arguments: {
      completed: "Saved the selects", evidence: "selects.csv", next: "Check audio",
    } } };
    const result = await a.app.request("/api/mcp", json(call, { authorization: `Bearer ${job.mcp!.token}` }));
    expect(await result.json()).toMatchObject({ result: { content: [{ text: expect.stringContaining("saved") }] } });
    await a.relay(job.id, "fail", { error: "Session no longer available", gone: true });
    await tick();
    expect((await a.view()).messages.at(-1)).toMatchObject({ status: "error" });
    expect((await a.view()).resumable).toBeTruthy();
  });

  it("a Gemini turn that fails before it says or does anything, on a session it reopened, runs again from the whole chat", async () => {
    const gil = await person("gil", "gemini");
    const polled = gil.claim();
    await tick();
    await gil.send("First about the reel");
    const first = await polled;
    await gil.relay(first.id, "done", { text: "Ok", usage, session_id: "g-1" });
    await gil.settled();
    await gil.send("Second");
    const again = await gil.claim();
    expect(again.resume).toBe("g-1");
    await gil.relay(again.id, "fail", { error: "Gemini: Error resuming session" });
    const fresh = await gil.claim();
    expect(fresh.resume).toBeUndefined();
    expect(fresh.user).toContain("First about the reel");
    await gil.relay(fresh.id, "done", { text: "Done", usage, session_id: "g-2" });
    expect(await gil.settled()).toMatchObject({ status: "done", text: "Done" });
  });

  it("a branched chat reopens its session as a new one, and its reply reads the chat's earlier messages", async () => {
    const bo = await person("bo");
    await bo.send("Plan the reel");
    const first = await bo.claim();
    await bo.relay(first.id, "done", { text: "Planned", usage, session_id: "s-main" });
    const done = await bo.settled();
    const chat = (await bo.view()).id!;
    const branch = await bo.branch(chat, done.id);
    await bo.sendTo(branch.id, "Another way");
    const forked = await bo.claim();
    expect(forked).toMatchObject({ resume: "s-main", fork: true });
    expect(forked.user).not.toContain("Plan the reel");
    // the reply's own tool reads what came before it in its chat
    const read = await bo.app.request("/api/mcp", json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_history", arguments: {} } }, { authorization: `Bearer ${forked.mcp!.token}` }));
    expect(JSON.stringify(await read.json())).toContain("Plan the reel");
    const page = await bo.app.request("/api/mcp", json({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "chat_history", arguments: { skip: 1, count: 1 } } }, { authorization: `Bearer ${forked.mcp!.token}` }));
    const history = JSON.stringify(await page.json());
    expect(history).toContain("Planned");
    expect(history).not.toContain("Plan the reel");
    expect(history).not.toContain("Another way");
    await bo.relay(forked.id, "done", { text: "Other plan", usage, session_id: "s-fork" });
    for (let i = 0; i < 100 && (await bo.replyIn(branch.id)).status === "thinking"; i++) await tick(20);
    await bo.sendTo(branch.id, "More");
    expect(await bo.claim()).toMatchObject({ resume: "s-fork" });
  });

  it("a scheduled run that starts fresh reopens nothing; one that carries the chat on does", async () => {
    const fay = await person("fay");
    const { runInChat, routeOf } = await import("./assistant");
    await fay.send("Weekly plan");
    const first = await fay.claim();
    await fay.relay(first.id, "done", { text: "Plan", usage, session_id: "s-fay" });
    await fay.settled();
    const chat = (await fay.view()).id!;
    const run = (fresh: boolean) => runInChat("fay", { chat, task: { id: "t1", name: "Weekly" }, prompt: "Do the weekly thing", preface: "", fresh, route: routeOf("fay", true)!, url: "http://localhost/api/mcp" });
    const fresh = run(true);
    const alone = await fay.claim();
    expect(alone.resume).toBeUndefined();
    await fay.relay(alone.id, "done", { text: "Done", usage, session_id: "s-alone" });
    await fresh;
    const carried = run(false);
    const job = await fay.claim();
    expect(job.resume).toBe("s-fay");
    await fay.relay(job.id, "done", { text: "Done again", usage, session_id: "s-fay" });
    expect(await carried).toMatchObject({ chat, text: "Done again" });
  });

  it("is let go after two failed turns in a row, and never kept when the Mac could not reopen its id", async () => {
    const di = await person("di");
    await di.send("One");
    const one = await di.claim();
    await di.relay(one.id, "done", { text: "A", usage, session_id: "s-di" });
    await di.settled();
    for (const text of ["Two", "Three"]) {
      await di.send(text);
      const job = await di.claim();
      expect(job.resume).toBe("s-di");
      await di.relay(job.id, "fail", { error: "crashed" });
      await di.settled();
    }
    await di.send("Four");
    const four = await di.claim();
    expect(four.resume).toBeUndefined();
    expect(four.user).toContain("One");
    await di.relay(four.id, "done", { text: "D", usage, session_id: "not/an id" });
    await di.settled();
    await di.send("Five");
    expect((await di.claim()).resume).toBeUndefined();
  });

  it("is not reopened on another provider or computer, nor while another reply in the chat is being written", async () => {
    const { reopen } = await import("./assistant");
    const kept = { id: "s", instance: "claude", driver: "claude", device: "mac1", seen: "r1" };
    const msgs = [
      { id: "u1", role: "user", text: "a", at: 1 },
      { id: "r1", role: "assistant", text: "b", at: 2, status: "done" },
      { id: "u2", role: "user", text: "c", at: 3 },
      { id: "r2", role: "assistant", text: "", at: 4, status: "thinking" },
    ] as Parameters<typeof reopen>[2];
    const route = (instance: string, device: string) => ({ instance: { id: instance, driver: "claude" }, device }) as Parameters<typeof reopen>[1];
    expect(reopen(kept, route("claude", "mac1"), msgs, "r2")?.since.map((m) => m.id)).toEqual(["u2", "r2"]);
    expect(reopen({ ...kept, driver: "codex" }, route("claude", "mac1"), msgs, "r2")).toBeUndefined();
    expect(reopen(kept, route("claude-2", "mac1"), msgs, "r2")).toBeUndefined();
    expect(reopen(kept, route("claude", "mac2"), msgs, "r2")).toBeUndefined();
    expect(reopen({ ...kept, seen: "gone" }, route("claude", "mac1"), msgs, "r2")).toBeUndefined();
    expect(reopen({ ...kept, failed: 2 }, route("claude", "mac1"), msgs, "r2")).toBeUndefined();
    expect(reopen(kept, route("claude", "mac1"), [...msgs, { id: "r3", role: "assistant", text: "", at: 5, status: "thinking" }] as typeof msgs, "r3")).toBeUndefined();
  });

  it("records the AI provider and model on each reply across model swaps", async () => {
    const app = (await import("./boot")).default;
    const { createUser } = await import("./users");
    const { pairDevice } = await import("./lib/devices");
    const { saveSettings } = await import("./lib/providers");
    const { DEFAULT_SETTINGS } = await import("../contracts/providers");
    createUser("eli", "password1");
    const mac = pairDevice("eli", "Eli's Mac");
    await saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        instances: [
          { id: "claude", driver: "claude", name: "Claude Code", enabled: true, device: mac.device.id },
          { id: "codex", driver: "codex", name: "Codex", enabled: true, device: mac.device.id },
        ],
        default: { instance: "claude", model: "claude-opus-5-5", effort: "recommended" },
      } as never,
      "eli",
    );
    const login = await app.request("/api/auth/login", json({ username: "eli", password: "password1" }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const device = { authorization: `Bearer ${mac.token}` };
    const claim = async () => (await (await app.request("/api/devices/relay/wait", json({ sessions: true }, device))).json()) as Job;
    const relay = (id: string, what: string, body: unknown) => app.request(`/api/devices/relay/${id}/${what}`, json(body, device));
    const view = async () => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View;

    await app.request("/api/assistant/turn", json({ text: "Turn 1" }, { cookie }));
    const j1 = await claim();
    await relay(j1.id, "done", { text: "Answer 1", usage });
    for (let i = 0; i < 100 && (await view()).messages.at(-1)?.status === "thinking"; i++) await tick(20);

    await app.request(
      "/api/assistant/turn",
      json({ text: "Turn 2", ai: { instance: "codex", model: "gpt-6-luna", effort: "high" } }, { cookie }),
    );
    const j2 = await claim();
    await relay(j2.id, "done", { text: "Answer 2", usage });
    for (let i = 0; i < 100 && (await view()).messages.at(-1)?.status === "thinking"; i++) await tick(20);

    const replies = (await view()).messages.filter((m) => m.role === "assistant");
    expect(replies.map((r) => r.ai)).toEqual([
      { instance: "claude", driver: "claude", model: "claude-opus-5-5", name: "Claude Code" },
      { instance: "codex", driver: "codex", model: "gpt-6-luna", name: "Codex" },
    ]);
  });

  it("restores reply.ai to the original provider when all limit fallbacks also hit a limit", async () => {
    const app = (await import("./boot")).default;
    const { createUser } = await import("./users");
    const { pairDevice } = await import("./lib/devices");
    const { saveSettings } = await import("./lib/providers");
    const { DEFAULT_SETTINGS } = await import("../contracts/providers");
    createUser("gus", "password1");
    const mac = pairDevice("gus", "Gus's Mac");
    await saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        instances: [
          { id: "claude", driver: "claude", name: "Claude Code", enabled: true, device: mac.device.id },
          { id: "codex", driver: "codex", name: "Codex", enabled: true, device: mac.device.id },
        ],
        default: { instance: "claude", model: "claude-opus-5-5", effort: "recommended" },
      } as never,
      "gus",
    );
    const login = await app.request("/api/auth/login", json({ username: "gus", password: "password1" }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const device = { authorization: `Bearer ${mac.token}` };
    const claim = async () => (await (await app.request("/api/devices/relay/wait", json({ sessions: true }, device))).json()) as Job;
    const relay = (id: string, what: string, body: unknown) => app.request(`/api/devices/relay/${id}/${what}`, json(body, device));
    const view = async () => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View;

    await app.request("/api/assistant/turn", json({ text: "Try both" }, { cookie }));
    const j1 = await claim();
    await relay(j1.id, "fail", { error: "You've hit your limit · resets 5pm", limit: true });
    const j2 = await claim();
    await relay(j2.id, "fail", { error: "You've hit your limit · resets 6pm", limit: true });
    for (let i = 0; i < 100 && (await view()).messages.at(-1)?.status === "thinking"; i++) await tick(20);

    const last = (await view()).messages.at(-1);
    expect(last).toMatchObject({
      status: "error",
      ai: { instance: "claude", driver: "claude", model: "claude-opus-5-5", name: "Claude Code" },
    });

    // A command already started, even though the provider hasn't written any text.
    await app.request("/api/assistant/turn", json({ text: "Render once" }, { cookie }));
    const active = await claim();
    await relay(active.id, "step", { label: "Running a command" });
    await relay(active.id, "fail", { error: "Hit a usage limit", limit: true });
    await tick();
    expect((await view()).messages.at(-1)).toMatchObject({ status: "error", ai: { instance: "claude" } });
  });
});
