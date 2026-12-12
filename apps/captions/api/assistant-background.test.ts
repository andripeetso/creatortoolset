import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AssistantView } from "../contracts/assistant";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-background-"));
process.env.APP_SECRET = "assistant-background-secret";
process.env.PUBLIC_ORIGIN = "http://localhost";

const { createUser } = await import("./users");
const app = (await import("./boot")).default;
const { MAC_NOTE, MAC_NOTE_KEEPS, sweepWork } = await import("./assistant");
const { pairDevice, touchDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");

createUser("alex", "password1", { role: "admin" });
const mac = pairDevice("alex", "Alex's Mac");
await saveSettings(
  {
    ...structuredClone(DEFAULT_SETTINGS),
    instances: [
      { id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id },
      { id: "opencode", driver: "opencode", name: "OpenCode", enabled: true, device: mac.device.id },
    ],
    default: { instance: "claude", model: "claude-opus-5-5", effort: "xhigh" },
  },
  "alex",
);

const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const cookie = (await app.request("/api/auth/login", { method: "POST", ...json({ username: "alex", password: "password1" }) })).headers.get("set-cookie")!.split(";")[0]!;
const viewOf = async () => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as AssistantView;
const newChat = async () => expect((await app.request("/api/assistant", { method: "DELETE", headers: { cookie } })).status).toBe(200);
const asMac = { authorization: `Bearer ${mac.token}` };
type RelayJob = { id: string; system: string; user: string; resume?: string; wake?: boolean; mcp?: { url: string; token: string } };
/** The Mac's long poll; `keeps`: its app keeps a run for work a reply leaves running, and says so. */
const claim = async (keeps = true): Promise<RelayJob> => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json(keeps ? { background: true } : {}, asMac) })).json()) as RelayJob;
const say = async (text: string) => expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
/** A reply's last post from the Mac; with `work`, the id of work its AI left running. */
const done = async (id: string, text: string, work?: string) => {
  await app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text, session_id: "ses-1", ...(work ? { background: { id: work, tasks: ["Render the cut"] } } : {}) }, asMac) });
  await vi.waitFor(async () => expect((await viewOf()).messages.at(-1)).toMatchObject({ status: "done", text }));
};
const alive = async (work: string) => (await app.request(`/api/devices/relay/background/${work}/alive`, { method: "POST", ...json({}, asMac) })).status;
const ended = async (work: string, body: Record<string, unknown> = {}) => (await app.request(`/api/devices/relay/background/${work}/ended`, { method: "POST", ...json(body, asMac) })).status;
const cards = async () => (await viewOf()).messages.flatMap((m) => m.work ?? []).map((w) => ({ id: w.id, kind: w.kind, title: w.title, status: w.status, detail: w.detail }));
/** One tool call with a reply's own token, as the run on the Mac makes it: whether the server took it. */
const callsTool = async (token: string) => {
  const r = await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "setup_status", arguments: {} } }, { authorization: `Bearer ${token}` }) });
  return r.status === 200;
};

describe("work a chat's AI leaves running on the Mac when its reply ends", () => {
  it("retains the surviving task, ignores stale snapshots and wakes only once for a retried completion", async () => {
    await newChat();
    const polled = claim();
    await say("Render two cuts");
    const job = await polled;
    const id = "work-two-cuts";
    const url = `/api/devices/relay/background/${id}`;
    const both = { tasks: ["First cut", "Second cut"], taskIds: ["first", "second"] };
    const post = async (route: string, data: unknown, headers = asMac) =>
      (await app.request(`${url}/${route}`, { method: "POST", ...json(data, headers) })).status;
    const other = { authorization: `Bearer ${pairDevice("alex", "Other computer").token}` };
    await app.request(`/api/devices/relay/${job.id}/done`, {
      method: "POST", ...json({ text: "Rendering.", session_id: "ses-1", background: { id, ...both } }, asMac),
    });
    await vi.waitFor(async () => expect((await cards())[0]?.detail).toBe("First cut · Second cut"));
    expect(await post("alive", { revision: 2, tasks: ["Second cut"], taskIds: ["second"] })).toBe(200);
    const after = (await viewOf()).messages.at(-1)!.work![0]!;
    expect(after).toMatchObject({ detail: "Second cut", status: "running" });
    expect(after).not.toHaveProperty("taskIds");
    expect(await post("alive", { ...both, revision: 1 })).toBe(200);
    expect(await post("alive", { revision: 3, tasks: ["Second cut"], taskIds: ["second"] })).toBe(200);
    expect(await post("alive", { ...both, revision: 4 }, other)).toBe(404);
    expect(await post("ended", { eventId: id }, other)).toBe(404);
    expect(await post("ended", { eventId: "other-job" })).toBe(400);
    expect((await viewOf()).messages.at(-1)!.work![0]).toEqual(after);
    const next = claim();
    expect(await post("ended", { eventId: id })).toBe(200);
    const woke = await next;
    expect(woke).toMatchObject({ resume: "ses-1", wake: true });
    await done(woke.id, "Both cuts are ready.");
    const messages = (await viewOf()).messages;
    expect(await post("ended", { eventId: id })).toBe(200);
    expect(await post("alive", { revision: 5, ...both })).toBe(404);
    expect((await viewOf()).messages).toEqual(messages);
  });

  it("is a running card on that reply, and its end starts the chat's next reply by itself", async () => {
    await newChat();
    // the Mac's poll says what its app does before the reply is started: one that keeps the run is told to use that
    const polled = claim();
    await say("Make the documentary");
    const first = await polled;
    expect(first.system).toContain(MAC_NOTE_KEEPS);
    await done(first.id, "The render is running.", "work-0001");
    expect(await cards()).toEqual([{ id: "background:work-0001", kind: "background", title: "Working in the background", status: "running", detail: "Render the cut" }]);
    expect(await alive("work-0001")).toBe(200);

    // the Mac says the work is over: the card ends and the chat goes on with no message from the person
    const next = claim();
    expect(await ended("work-0001")).toBe(200);
    const woke = await next;
    expect(woke.user).toContain("The work you left running in the background has ended.");
    // it resumes the session the Mac keeps, and says it is the reply for that work's end: the Mac lets it carry the turn its CLI began
    expect(woke).toMatchObject({ resume: "ses-1", wake: true });
    expect((await cards())[0]).toMatchObject({ status: "done", detail: "Finished" });
    // the run on the Mac goes on with the first reply's tool token: it acts for the reply being written now
    expect(await callsTool(first.mcp!.token)).toBe(true);
    expect((await viewOf()).messages.at(-1)?.steps).toContain("Checking what's set up");
    await done(woke.id, "The documentary is in Review.");
    expect(await alive("work-0001")).toBe(404);
    // that reply left nothing running: the token ends with it
    expect((await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${first.mcp!.token}` }) })).status).toBe(401);
  });

  it("Stop ends the card, the Mac is told the work is not wanted, and the chat is not started for it", async () => {
    await newChat();
    await say("Render it");
    await done((await claim()).id, "Rendering.", "work-0002");
    expect((await app.request("/api/assistant/background/work-0002/stop", { method: "POST", headers: { cookie } })).status).toBe(200);
    expect((await cards())[0]).toMatchObject({ status: "stopped", detail: "Stopped" });
    expect(await alive("work-0002")).toBe(404);
    expect(await ended("work-0002", { error: "The run on this Mac ended" })).toBe(200);
    expect((await viewOf()).messages.at(-1)).toMatchObject({ role: "assistant", text: "Rendering." });
    expect((await app.request("/api/assistant/background/work-0002/stop", { method: "POST", headers: { cookie } })).status).toBe(404);
  });

  it("work a later reply has already read ends quietly, work that went with a stopped reply is stopped, and work that failed starts the chat to recover", async () => {
    await newChat();
    await say("Render it");
    await done((await claim()).id, "Rendering.", "work-0003");
    expect(await ended("work-0003", { quiet: true })).toBe(200);
    expect((await cards())[0]).toMatchObject({ status: "done" });
    expect((await viewOf()).messages.at(-1)).toMatchObject({ role: "assistant", text: "Rendering." });

    await say("Once more");
    await done((await claim()).id, "Rendering once more.", "work-0006");
    expect(await ended("work-0006", { stopped: true })).toBe(200);
    expect((await cards()).at(-1)).toMatchObject({ id: "background:work-0006", status: "stopped" });
    expect((await viewOf()).messages.at(-1)).toMatchObject({ role: "assistant", text: "Rendering once more." });

    await say("Again");
    await done((await claim()).id, "Rendering again.", "work-0004");
    const next = claim();
    expect(await ended("work-0004", { error: "The run on this Mac ended" })).toBe(200);
    const recover = await next;
    expect(recover.user).toContain("Work background:work-0004 failed: The run on this Mac ended.");
    await done(recover.id, "Started it again.");
  });

  it("a message while the work runs leaves the kept run its tools, and its reply is not a reason to give the work up", async () => {
    await newChat();
    await say("Render it");
    const first = await claim();
    await done(first.id, "Rendering.", "work-0007");
    // the person asks how it goes: the reply is written by the same run on the Mac, with the first reply's token
    await say("How is it going?");
    const asked = await claim();
    expect(asked.wake).toBeUndefined();
    expect(await callsTool(first.mcp!.token)).toBe(true);
    expect((await viewOf()).messages.at(-1)?.steps).toContain("Checking what's set up");
    await done(asked.id, "Halfway.");
    // the work is still running: that reply's end did not take the run's token with it
    expect(await callsTool(first.mcp!.token)).toBe(true);
    expect((await cards())[0]).toMatchObject({ status: "running" });
    const next = claim();
    expect(await ended("work-0007")).toBe(200);
    const woke = await next;
    expect(await callsTool(first.mcp!.token)).toBe(true);
    expect((await viewOf()).messages.at(-1)?.steps).toContain("Checking what's set up");
    await done(woke.id, "It is in Review.");
  });

  it("a long job of many such steps is never cut short: each end of work starts the next reply", async () => {
    await newChat();
    await say("Make the whole documentary");
    await done((await claim()).id, "Step 0 is running.", "step-0000");
    for (let n = 1; n <= 12; n++) {
      const next = claim();
      expect(await ended(`step-${String(n - 1).padStart(4, "0")}`)).toBe(200);
      const job = await next;
      expect(job.user).toContain("The work you left running in the background has ended.");
      await done(job.id, `Step ${n} is running.`, `step-${String(n).padStart(4, "0")}`);
    }
    expect(await ended("step-0012", { quiet: true })).toBe(200);
  });

  it("a Mac that stops saying it is alive fails the card, and an app that ends the run with the reply is told so", async () => {
    await newChat();
    const polled = claim(false);
    await say("Render it");
    const job = await polled;
    expect(job.system).toContain(MAC_NOTE);
    expect(job.system).not.toContain("you are started again by yourself");
    await done(job.id, "Rendering.", "work-0005");
    expect(await alive("work-0005")).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // the Mac is asleep (it says nothing at all): its card waits for it, however long
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await sweepWork();
      await sweepWork();
      expect((await cards())[0]).toMatchObject({ status: "running" });
      // it is back, and its run is still there
      touchDevice(mac.device.id);
      expect(await alive("work-0005")).toBe(200);
      // back again later, but silent about the work (its app was restarted): the work is lost, and the chat picks it up
      vi.setSystemTime(Date.now() + 4 * 60_000);
      touchDevice(mac.device.id);
      await sweepWork();
      await sweepWork(); // two sweeps in a row find it over
      vi.useRealTimers();
      const recover = await claim();
      expect(recover.user).toContain("Work background:work-0005 failed: The computer stopped running it.");
      expect((await cards())[0]).toMatchObject({ status: "failed" });
      expect(await alive("work-0005")).toBe(404);
      await done(recover.id, "On it.");
    } finally {
      vi.useRealTimers();
    }
  });
});
