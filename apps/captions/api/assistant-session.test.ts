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
type Job = { id: string; user: string; session?: string; resume?: string };
const json = (body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const usage = { input: 10, output: 5, cost_usd: 0.1 };

async function ana() {
  const app = (await import("./boot")).default;
  const { createUser } = await import("./users");
  const { pairDevice } = await import("./lib/devices");
  const { saveSettings } = await import("./lib/providers");
  const { DEFAULT_SETTINGS } = await import("../contracts/providers");
  createUser("ana", "password1");
  const mac = pairDevice("ana", "ana's Mac");
  await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ana");
  const login = await app.request("/api/auth/login", json({ username: "ana", password: "password1" }));
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const device = { authorization: `Bearer ${mac.token}` };
  const reply = async () => ((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View).messages.at(-1)!;
  return {
    send: (text: string) => app.request("/api/assistant/turn", json({ text }, { cookie })),
    claim: async () => (await (await app.request("/api/devices/relay/wait", json({}, device))).json()) as Job,
    relay: (id: string, what: string, body: unknown) => app.request(`/api/devices/relay/${id}/${what}`, json(body, device)),
    settled: async () => {
      for (let i = 0; i < 100 && (await reply()).status === "thinking"; i++) await new Promise((r) => setTimeout(r, 20));
      return reply();
    },
  };
}

describe("a chat's Claude session", () => {
  it("is reopened with only what is new, and started again from the whole chat when the Mac no longer has it", async () => {
    const a = await ana();
    await a.send("First question about the reel");
    const first = await a.claim();
    expect(first.session).toBeTruthy();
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

  it("is not reopened on another provider or computer, nor while another reply in the chat is being written", async () => {
    const { reopen } = await import("./assistant");
    const kept = { id: "s", instance: "claude", device: "mac1", seen: "r1" };
    const msgs = [
      { id: "u1", role: "user", text: "a", at: 1 },
      { id: "r1", role: "assistant", text: "b", at: 2, status: "done" },
      { id: "u2", role: "user", text: "c", at: 3 },
      { id: "r2", role: "assistant", text: "", at: 4, status: "thinking" },
    ] as Parameters<typeof reopen>[2];
    const route = (instance: string, device: string) => ({ instance: { id: instance }, device }) as Parameters<typeof reopen>[1];
    expect(reopen(kept, route("claude", "mac1"), msgs, "r2")?.since.map((m) => m.id)).toEqual(["u2", "r2"]);
    expect(reopen(kept, route("claude-2", "mac1"), msgs, "r2")).toBeUndefined();
    expect(reopen(kept, route("claude", "mac2"), msgs, "r2")).toBeUndefined();
    expect(reopen({ ...kept, seen: "gone" }, route("claude", "mac1"), msgs, "r2")).toBeUndefined();
    expect(reopen(kept, route("claude", "mac1"), [...msgs, { id: "r3", role: "assistant", text: "", at: 5, status: "thinking" }] as typeof msgs, "r3")).toBeUndefined();
  });
});
