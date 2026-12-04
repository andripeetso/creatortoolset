import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-resume-"));
process.env.APP_SECRET = "assistant-resume-secret";
process.env.PUBLIC_ORIGIN = "https://tiny.example";

// two made-up tools: one whose work card asks for the chat to go on when it ends, one whose card does not
const { MODULES } = await import("./mcp-tools");
const card = (id: string, status: "running" | "done") => ({ id: `edit:${id}`, kind: "edit" as const, title: "Tiny edit", href: `/editor/${id}`, status });
MODULES.push({
  defs: [
    { name: "tiny_resume", description: "Starts tiny work that resumes the chat.", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
    { name: "tiny_plain", description: "Starts tiny work that does not resume the chat.", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
  ],
  handlers: { tiny_resume: async (a) => ({ id: a.id }), tiny_plain: async (a) => ({ id: a.id }) },
  work: (name, a) =>
    name === "tiny_resume"
      ? { card: card(String(a.id), "running"), resume: "The edit ended. Look at it and fix what is wrong." }
      : name === "tiny_plain"
        ? { card: card(String(a.id), "running") }
        : null,
});

const { createUser } = await import("./users");
const app = (await import("./boot")).default;
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");
const { WAKE, workEnded, RESUME_MAX } = await import("./assistant");
import type { AssistantMessage, AssistantView } from "../contracts/assistant";

createUser("rita", "password1");
const mac = pairDevice("rita", "Rita's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "rita");

const RESUME_TEXT = "The edit ended. Look at it and fix what is wrong.";
const cookieOf = async (username: string) => {
  const r = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  return r.headers.get("set-cookie")!.split(";")[0]!;
};
const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const claim = async () => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; mcp: { token: string } };
const finish = (id: string, text = "Done.") => app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text }, { authorization: `Bearer ${mac.token}` }) });
const viewOf = async (cookie: string) => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as AssistantView;
const messagesOf = async (cookie: string): Promise<AssistantMessage[]> => (await viewOf(cookie)).messages;
/** The person writes; the turn is claimed by the Mac, whose token is the reply's own. */
const sent = async (cookie: string, text: string) => {
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
  const job = await claim();
  return { id: job.id, token: `Bearer ${job.mcp.token}` };
};
/** A tool call from a running turn: its work card appears under the reply. */
const work = async (token: string, tool: "tiny_resume" | "tiny_plain", id: string) => {
  const r = await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { id } } }, { authorization: token }) });
  expect(((await r.json()) as { result: { isError?: boolean } }).result.isError).toBeFalsy();
};
/** The app's own asks (woke), in order. */
const appAsks = (messages: AssistantMessage[]) => messages.filter((m) => m.role === "user" && m.woke).map((m) => m.text);

describe("work that ends lets the chat go on by itself (resume)", () => {
  it("after done: one resume turn starts with the tool's text, and its reply lands", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Cut the tiny edit");
    await work(t.token, "tiny_resume", "d1");
    await finish(t.id);
    expect(workEnded("rita", "edit:d1", { status: "done", detail: "Ready" })).toBe(true);
    const next = await claim();
    const messages = await messagesOf(cookie);
    expect(messages.slice(-2).map((m) => [m.role, m.text, m.status ?? null])).toEqual([
      ["user", RESUME_TEXT, null],
      ["assistant", "", "thinking"],
    ]);
    expect(messages.at(-2)!.woke).toBe(true);
    await finish(next.id, "Looked, it is fine.");
    expect((await messagesOf(cookie)).at(-1)).toMatchObject({ text: "Looked, it is fine.", status: "done" });
  });

  it("after failed: the resume text goes on instead of WAKE", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Render the tiny edit");
    await work(t.token, "tiny_resume", "f1");
    await finish(t.id);
    expect(workEnded("rita", "edit:f1", { status: "failed", detail: "The encoder stopped", wake: true })).toBe(true);
    const next = await claim();
    const messages = await messagesOf(cookie);
    expect(appAsks(messages).at(-1)).toBe(RESUME_TEXT);
    expect(messages.some((m) => m.text === WAKE)).toBe(false);
    await finish(next.id);
  });

  it("a stopped run never resumes; work that gave no resume leaves the chat where it is", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Start the plain edit");
    await work(t.token, "tiny_plain", "p1");
    await finish(t.id);
    const before = (await messagesOf(cookie)).length;
    expect(workEnded("rita", "edit:p1", { status: "done" })).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect((await messagesOf(cookie)).length).toBe(before);
    const s = await sent(cookie, "Start it again and stop it");
    await work(s.token, "tiny_resume", "s1");
    await finish(s.id);
    const asks = appAsks(await messagesOf(cookie)).length;
    expect(workEnded("rita", "edit:s1", { status: "stopped" })).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(appAsks(await messagesOf(cookie))).toHaveLength(asks);
  });

  it("no double turn while the chat is busy: a card ending during the resume turn starts nothing more", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Start the busy edit");
    await work(t.token, "tiny_resume", "b1");
    await finish(t.id);
    const before = appAsks(await messagesOf(cookie)).length;
    expect(workEnded("rita", "edit:b1", { status: "done" })).toBe(true);
    const resumed = await claim();
    // the resume turn makes another card, which ends while that turn is still running
    await work(`Bearer ${resumed.mcp.token}`, "tiny_resume", "b2");
    expect(workEnded("rita", "edit:b2", { status: "done" })).toBe(true);
    await finish(resumed.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(appAsks(await messagesOf(cookie))).toHaveLength(before + 1);
  });

  it(`at most ${RESUME_MAX} resume turns in a row, then one plain line; the person's message starts the count again`, async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Keep working on it");
    await work(t.token, "tiny_resume", "c0");
    await finish(t.id);
    const before = appAsks(await messagesOf(cookie)).length;
    // each resume turn makes the next card and ends; the card that ends after the last allowed turn gets no turn
    for (let i = 0; i < RESUME_MAX; i++) {
      expect(workEnded("rita", `edit:c${i}`, { status: "done" })).toBe(true);
      const r = await claim();
      await work(`Bearer ${r.mcp.token}`, "tiny_resume", `c${i + 1}`);
      await finish(r.id);
    }
    expect(workEnded("rita", `edit:c${RESUME_MAX}`, { status: "done" })).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    const messages = await messagesOf(cookie);
    expect(messages.at(-1)).toMatchObject({ role: "assistant", text: "The work is ready.", status: "done" });
    expect(messages.some((m) => m.status === "thinking")).toBe(false);
    expect(appAsks(messages)).toHaveLength(before + RESUME_MAX);

    // the person writes: the count starts again, and the next work resumes
    const again = await sent(cookie, "Thanks, go on");
    await work(again.token, "tiny_resume", "reset");
    await finish(again.id);
    expect(workEnded("rita", "edit:reset", { status: "done" })).toBe(true);
    const next = await claim();
    expect((await messagesOf(cookie)).at(-2)).toMatchObject({ role: "user", woke: true, text: RESUME_TEXT });
    await finish(next.id);
  });
});
