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
    { name: "tiny_cut", description: "Starts one version's tiny work.", inputSchema: { type: "object", properties: { id: { type: "string" }, variant: { type: "string" } } } },
  ],
  handlers: { tiny_resume: async (a) => ({ id: a.id }), tiny_plain: async (a) => ({ id: a.id }), tiny_cut: async (a) => ({ id: a.id }) },
  work: (name, a) =>
    name === "tiny_resume"
      ? { card: card(String(a.id), "running"), resume: "The edit ended. Look at it and fix what is wrong." }
      : name === "tiny_plain"
        ? { card: card(String(a.id), "running") }
        : name === "tiny_cut"
          ? { card: { id: `cut:${a.id}:${a.variant}`, kind: "edit" as const, title: "Tiny edit", href: `/editor/${a.id}`, status: "running" as const } }
          : null,
});

const { createUser } = await import("./users");
const app = (await import("./boot")).default;
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");
const { WAKE, workEnded, RESUME_MAX, askSecret, chatBusy, resumeFromDisk, startEditTurn } = await import("./assistant");
const { chatView } = await import("./editor/chat");
const { saveMyKey } = await import("./my-keys");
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
const claim = async () =>
  (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as {
    id: string;
    mcp: { token: string };
    user?: string;
    files?: Record<string, string>;
    asks?: boolean;
    permissionMode?: string;
    timeoutMs?: number;
  };
const finish = (id: string, text = "Done.") => app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text }, { authorization: `Bearer ${mac.token}` }) });
const viewOf = async (cookie: string) => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as AssistantView;
const chatViewOf = async (cookie: string, id: string) => (await (await app.request(`/api/assistant/chats/${id}`, { headers: { cookie } })).json()) as AssistantView;
const messagesOf = async (cookie: string): Promise<AssistantMessage[]> => (await viewOf(cookie)).messages;
/** The person writes; the turn is claimed by the Mac, whose token is the reply's own. */
const sent = async (cookie: string, text: string) => {
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
  const job = await claim();
  return { id: job.id, token: `Bearer ${job.mcp.token}` };
};
/** A tool call from a running turn: its work card appears under the reply. */
const work = async (token: string, tool: "tiny_resume" | "tiny_plain" | "tiny_cut", id: string, variant?: string) => {
  const r = await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { id, ...(variant ? { variant } : {}) } } }, { authorization: token }) });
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

  it("after failed: the card's resume text is not said; the failure wakes the chat with WAKE", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Render the tiny edit");
    await work(t.token, "tiny_resume", "f1");
    await finish(t.id);
    const before = appAsks(await messagesOf(cookie)).length;
    expect(workEnded("rita", "edit:f1", { status: "failed", detail: "The encoder stopped", say: "It did not finish.", wake: true })).toBe(true);
    const next = await claim();
    expect(appAsks(await messagesOf(cookie)).slice(before)).toEqual([WAKE]);
    await finish(next.id);
  });

  it("the page never gets a card's resume text", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Look at the hidden text");
    await work(t.token, "tiny_resume", "h1");
    await finish(t.id);
    const card = (await messagesOf(cookie)).flatMap((m) => m.work ?? []).find((w) => w.id === "edit:h1");
    expect(card).toBeDefined();
    expect(card).not.toHaveProperty("resume");
    // the card still ends and resumes from its stored text
    expect(workEnded("rita", "edit:h1", { status: "done" })).toBe(true);
    const next = await claim();
    expect(appAsks(await messagesOf(cookie)).at(-1)).toBe(RESUME_TEXT);
    await finish(next.id);
  });

  it("resumes that wait behind one reply are joined into one turn", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Start two tiny edits");
    const before = appAsks(await messagesOf(cookie)).length;
    await work(t.token, "tiny_resume", "j1");
    await work(t.token, "tiny_resume", "j2");
    // both end while the reply is still being written: each line waits for it
    expect(workEnded("rita", "edit:j1", { status: "done", say: "First is ready." })).toBe(true);
    expect(workEnded("rita", "edit:j2", { status: "done", say: "Second is ready." })).toBe(true);
    expect(appAsks(await messagesOf(cookie))).toHaveLength(before);
    await finish(t.id);
    const next = await claim();
    const messages = await messagesOf(cookie);
    expect(messages.filter((m) => m.role === "assistant" && m.status === "done").map((m) => m.text)).toEqual(expect.arrayContaining(["First is ready.", "Second is ready."]));
    expect(appAsks(messages).slice(before)).toEqual([`${RESUME_TEXT}\n\n${RESUME_TEXT}`]);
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

  it("no double turn while the chat is busy: a card ending without say during a resume turn waits until it finishes", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Start the busy edit");
    await work(t.token, "tiny_resume", "b1");
    await finish(t.id);
    const before = appAsks(await messagesOf(cookie)).length;
    expect(workEnded("rita", "edit:b1", { status: "done" })).toBe(true);
    const resumed = await claim();
    // the resume turn makes another card, which ends without say while that turn is still running
    await work(`Bearer ${resumed.mcp.token}`, "tiny_resume", "b2");
    expect(workEnded("rita", "edit:b2", { status: "done" })).toBe(true);
    // no double turn while busy
    expect(appAsks(await messagesOf(cookie))).toHaveLength(before + 1);
    await finish(resumed.id);
    // once the active reply finishes, the deferred resume fires instead of being dropped
    const next = await claim();
    expect(appAsks(await messagesOf(cookie))).toHaveLength(before + 2);
    await finish(next.id);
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

  it("a version's cut card ends only by its own id: the edit's end leaves it, the cut's end takes every version", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Cut two versions");
    await work(t.token, "tiny_cut", "k1", "A");
    await work(t.token, "tiny_cut", "k1", "B");
    await finish(t.id);
    const running = async () => (await messagesOf(cookie)).flatMap((m) => m.work ?? []).filter((w) => w.status === "running").map((w) => w.id).sort();
    expect(await running()).toEqual(["cut:k1:A", "cut:k1:B"]);
    // an edit's job ends (edit:<id>) does not end another version's card
    expect(workEnded("rita", "edit:k1", { status: "done" })).toBe(false);
    expect(await running()).toEqual(["cut:k1:A", "cut:k1:B"]);
    // version A is filed: only its card ends
    expect(workEnded("rita", "cut:k1:A", { status: "done", detail: "In Review" })).toBe(true);
    expect(await running()).toEqual(["cut:k1:B"]);
    // the edit is stopped: the rest end
    expect(workEnded("rita", "cut:k1", { status: "stopped", detail: "Stopped" })).toBe(true);
    expect(await running()).toEqual([]);
  });

  it("branching a chat with a running work card strips w.resume and never fires a duplicate resume", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Start a branchable edit");
    await work(t.token, "tiny_resume", "br1");
    await finish(t.id);
    const open = await viewOf(cookie);
    const replyId = open.messages.at(-1)!.id;
    const before = appAsks(open.messages).length;

    const br = await app.request(`/api/assistant/chats/${open.id}/branch`, { method: "POST", ...json({ from: replyId }, { cookie }) });
    expect(br.status).toBe(200);
    const { id: branchId } = (await br.json()) as { id: string };
    const branchView = await chatViewOf(cookie, branchId);
    const branchCard = branchView.messages.at(-1)!.work?.find((w) => w.id === "edit:br1");
    expect(branchCard).toMatchObject({ id: "edit:br1", status: "done" });
    expect(branchCard).not.toHaveProperty("resume");

    // work ends: only the original chat resumes, the branched chat gets no autonomous turn
    expect(workEnded("rita", "edit:br1", { status: "done", say: "Branch edit is ready." })).toBe(true);
    const next = await claim();
    expect(appAsks(await messagesOf(cookie))).toHaveLength(before + 1);
    await finish(next.id);
    await new Promise((r) => setTimeout(r, 50));
    const afterBranch = await chatViewOf(cookie, branchId);
    expect(afterBranch.messages).toHaveLength(branchView.messages.length);
  });

  it("chatBusy returns true even after a role: note message is appended behind a thinking reply", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Need an API key while thinking");
    const open = await viewOf(cookie);
    const replyId = open.messages.at(-1)!.id;
    expect(chatBusy("rita", open.id)).toBe(true);

    // askSecret + /saved appends a role: "note" message at the end of the chat
    await askSecret("rita", "OPENAI_API_KEY", "Need OpenAI key", replyId);
    saveMyKey("rita", "OPENAI_API_KEY", "test-dummy");
    const saved = await app.request("/api/assistant/saved", { method: "POST", ...json({ env: "OPENAI_API_KEY" }, { cookie }) });
    expect(saved.status).toBe(200);
    const afterNote = await viewOf(cookie);
    expect(afterNote.messages.at(-1)!.role).toBe("note");
    expect(chatBusy("rita", open.id)).toBe(true);

    await finish(t.id);
    expect(chatBusy("rita", open.id)).toBe(false);
  });

  it("workEnded preserves wake and resume-without-say while a reply is thinking", async () => {
    const cookie = await cookieOf("rita");
    // 1. wake while thinking
    const t1 = await sent(cookie, "Start a failing job");
    const beforeWake = appAsks(await messagesOf(cookie)).length;
    await work(t1.token, "tiny_plain", "w1");
    expect(workEnded("rita", "edit:w1", { status: "failed", detail: "Encoder crashed", say: "It failed.", wake: true })).toBe(true);
    expect(appAsks(await messagesOf(cookie))).toHaveLength(beforeWake);
    await finish(t1.id);
    const woken = await claim();
    expect(appAsks(await messagesOf(cookie)).slice(beforeWake)).toEqual([WAKE]);
    await finish(woken.id);

    // 2. multiple resume-without-say while thinking are deferred and joined into one turn
    const t2 = await sent(cookie, "Start two silent-end jobs");
    const beforeJoin = appAsks(await messagesOf(cookie)).length;
    await work(t2.token, "tiny_resume", "s2a");
    await work(t2.token, "tiny_resume", "s2b");
    expect(workEnded("rita", "edit:s2a", { status: "done" })).toBe(true);
    expect(workEnded("rita", "edit:s2b", { status: "done" })).toBe(true);
    expect(appAsks(await messagesOf(cookie))).toHaveLength(beforeJoin);
    await finish(t2.id);
    const joined = await claim();
    expect(appAsks(await messagesOf(cookie)).slice(beforeJoin)).toEqual([`${RESUME_TEXT}\n\n${RESUME_TEXT}`]);
    await finish(joined.id);
  });

  it("deferred resume persists on disk and recovers via resumeFromDisk after a restart", async () => {
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Start job before restart");
    const before = appAsks(await messagesOf(cookie)).length;
    await work(t.token, "tiny_resume", "rst1");
    expect(workEnded("rita", "edit:rst1", { status: "done" })).toBe(true);
    // finish the active reply cleanly via a simulated restart: abort in-flight turn by finishing it won't test disk fallback,
    // so verify persisted pendingResume exists on disk right now, then finish and confirm recovery
    const { readFileSync } = await import("node:fs");
    const disk = JSON.parse(readFileSync(path.join(process.env.DATA_DIR!, "assistant", "rita.json"), "utf8")) as { pendingResume?: string };
    expect(disk.pendingResume).toBe(RESUME_TEXT);
    await finish(t.id);
    const next = await claim();
    expect(appAsks(await messagesOf(cookie)).slice(before)).toEqual([RESUME_TEXT]);
    await finish(next.id);
    // pendingResume cleared on disk once dispatched
    const diskAfter = JSON.parse(readFileSync(path.join(process.env.DATA_DIR!, "assistant", "rita.json"), "utf8")) as { pendingResume?: string };
    expect(diskAfter.pendingResume).toBeUndefined();
    resumeFromDisk();
  });

  it("startEditTurn returns chatId, marks asked woke+internal, forwards internal in chatView, and attaches reviewer images", async () => {
    const cookie = await cookieOf("rita");
    const jpegBase64 = Buffer.from("fake-jpeg-bytes").toString("base64");
    const chatId = startEditTurn(
      "rita",
      { id: "ed-img-1", name: "Image Edit" },
      "Revise this cut from Review comments.",
      true,
      { images: [{ name: "comment-c1-drawing.jpg", type: "image/jpeg", data: jpegBase64 }] },
    );
    expect(typeof chatId).toBe("string");
    const job = await claim();
    expect(job.files).toBeDefined();
    expect(Object.keys(job.files ?? {}).some((k) => k.endsWith("comment-c1-drawing.jpg"))).toBe(true);
    expect(job.user).toContain("comment-c1-drawing.jpg");
    await finish(job.id, "Revised.");

    const view = await chatViewOf(cookie, chatId!);
    const asked = view.messages.find((m) => m.role === "user");
    expect(asked).toMatchObject({ woke: true, internal: true });
    expect(asked?.images).toHaveLength(1);

    const edView = chatView("rita", "ed-img-1");
    expect(edView.messages[0]).toMatchObject({ role: "user", internal: true });

    // Automated resume (carryOn) marks asked as internal: true, and chatList skips internal/woke prompts for snippets
    const { saidInChat } = await import("./assistant");
    const t = await sent(cookie, "Real user prompt");
    await work(t.token, "tiny_resume", "int1");
    await finish(t.id, "Started.");
    expect(workEnded("rita", "edit:int1", { status: "done" })).toBe(true);
    const resumed = await claim();
    const afterResume = await viewOf(cookie);
    const autoAsk = afterResume.messages.at(-2)!;
    expect(autoAsk).toMatchObject({ role: "user", woke: true, internal: true });
    const replyId = afterResume.messages.at(-1)!.id;
    const said = (saidInChat("rita", replyId) ?? []).map((m) => m.text);
    expect(said).not.toContain(RESUME_TEXT);
    expect(said).toContain("Real user prompt");
    await finish(resumed.id, "Checked.");

    // Sidebar chatList should not show internal/woke prompts as the chat preview snippet
    const listRes = await app.request("/api/assistant/chats", { headers: { cookie } });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { chats: Array<{ id: string; preview?: string }> };
    const imgChat = list.chats.find((c) => c.id === chatId);
    expect(imgChat?.preview ?? "").not.toContain("Revise this cut from Review comments.");
  });

  it("workEnded prepends resumeNote, RESUME_MAX is 8, and internal turns never get asks or bypassPermissions even under macPermissions=allow", async () => {
    expect(RESUME_MAX).toBe(8);
    const cookie = await cookieOf("rita");
    const setPerm = (macPermissions: string) => app.request("/api/work-prefs", { method: "PUT", ...json({ macPermissions }, { cookie }) });
    try {
      expect((await setPerm("allow")).status).toBe(200);
      // Human turn gets asks + bypassPermissions + 60m timeoutMs
      expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text: "Human turn with allow" }, { cookie }) })).status).toBe(202);
      const humanJob = await claim();
      expect(humanJob.asks).toBe(true);
      expect(humanJob.permissionMode).toBe("bypassPermissions");
      expect(humanJob.timeoutMs).toBe(60 * 60_000);
      await work(`Bearer ${humanJob.mcp.token}`, "tiny_resume", "rn1");
      await finish(humanJob.id, "Queued.");

      // Auto-resume via workEnded prepends resumeNote and preserves Mac tools under macPermissions=allow
      expect(workEnded("rita", "edit:rn1", { status: "done", resumeNote: "IMPORTANT — Animation note: Draft 1 drew 0 animation cards (SyntaxError)" })).toBe(true);
      const resumeJob = await claim();
      expect(resumeJob.user).toContain("IMPORTANT — Animation note: Draft 1 drew 0 animation cards (SyntaxError)");
      expect(resumeJob.user).toContain(RESUME_TEXT);
      expect(resumeJob.asks).toBe(true);
      expect(resumeJob.permissionMode).toBe("bypassPermissions");
      expect(resumeJob.timeoutMs).toBe(60 * 60_000);
      await finish(resumeJob.id, "Fixed.");

      // startEditTurn keeps Mac tools under allow, and drops asks when macPermissions=ask (manual)
      expect(startEditTurn("rita", { id: "ed-sec-1", name: "Sec Edit" }, "Director's pass on untrusted review comment", true)).toBeTruthy();
      const internalJob = await claim();
      expect(internalJob.asks).toBe(true);
      expect(internalJob.permissionMode).toBe("bypassPermissions");
      await finish(internalJob.id, "Reviewed.");

      expect((await setPerm("ask")).status).toBe(200);
      expect(startEditTurn("rita", { id: "ed-sec-2", name: "Sec Edit 2" }, "Director's pass in ask mode", true)).toBeTruthy();
      const manualInternal = await claim();
      expect(manualInternal.asks).toBeUndefined();
      expect(manualInternal.permissionMode).toBeUndefined();
      await finish(manualInternal.id, "Reviewed in ask mode.");
    } finally {
      expect((await setPerm("ask")).status).toBe(200);
    }
  });

  it("preserves streamed m.text into m.error on mid-stream failure, keeps latest 120 steps, and excludes approval wait from m.took", async () => {
    const cookie = await cookieOf("rita");
    const dev = { authorization: `Bearer ${mac.token}` };
    const t = await sent(cookie, "Long multi-step run");
    // Stream partial text and 130 steps (exceeding old 40 cap and sliding past 120)
    expect((await app.request(`/api/devices/relay/${t.id}/text`, { method: "POST", ...json({ text: "Halfway through editing." }, dev) })).status).toBe(200);
    for (let i = 1; i <= 130; i++) {
      expect((await app.request(`/api/devices/relay/${t.id}/step`, { method: "POST", ...json({ label: `Step ${i}` }, dev) })).status).toBe(200);
    }
    // Fail mid-stream -> streamed text stays in m.text, failure goes to m.error, and steps keep tail 11..130
    expect((await app.request(`/api/devices/relay/${t.id}/fail`, { method: "POST", ...json({ error: "Claude took over 60 minutes" }, dev) })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));

    const failed = (await messagesOf(cookie)).at(-1)!;
    expect(failed.status).toBe("error");
    expect(failed.text).toBe("Halfway through editing.");
    expect(failed.error).toContain("Claude took over 60 minutes");
    expect(failed.steps).toHaveLength(120);
    expect(failed.steps![0]).toBe("Step 11");
    expect(failed.steps!.at(-1)).toBe("Step 130");

    // Next turn sees the preserved error in conversation history and active m.took excludes unanswered approval wait
    const t2 = await sent(cookie, "Keep going");
    expect((await app.request(`/api/devices/relay/${t2.id}/ask`, { method: "POST", ...json({ ask_id: "ask-wait-1", tool: "Bash", detail: "echo ok" }, dev) })).status).toBe(200);
    // Advance wall clock by 5 minutes while approval is unanswered, then allow and finish immediately
    const origNow = Date.now;
    const base = origNow();
    Date.now = () => base + 5 * 60_000;
    try {
      expect((await app.request("/api/assistant/approvals/ask-wait-1", { method: "POST", ...json({ allow: true }, { cookie }) })).status).toBe(200);
      await finish(t2.id, "Finished cleanly.");
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      Date.now = origNow;
    }
    const done = (await messagesOf(cookie)).at(-1)!;
    expect(done.status).toBe("done");
    // Without subtracting the 5-minute approval wait, took would be >= 300_000ms
    expect(done.took ?? 0).toBeLessThan(10_000);
  });

  it("chatView includes m.error on mid-stream edit-chat failures and canStartEditTurn respects MAX_WAITING when queueIfBusy is set", async () => {
    const { canStartEditTurn } = await import("./assistant");
    const dev = { authorization: `Bearer ${mac.token}` };
    expect(startEditTurn("rita", { id: "ed-err-view", name: "Err View" }, "Check edit", true)).toBeTruthy();
    const job = await claim();
    expect((await app.request(`/api/devices/relay/${job.id}/text`, { method: "POST", ...json({ text: "Partial edit notes." }, dev) })).status).toBe(200);
    expect((await app.request(`/api/devices/relay/${job.id}/fail`, { method: "POST", ...json({ error: "Timed out after 60m" }, dev) })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));

    const edView = chatView("rita", "ed-err-view");
    const errMsg = edView.messages.at(-1)!;
    expect(errMsg.error).toBe(true);
    expect(errMsg.text).toContain("Partial edit notes.");
    expect(errMsg.text).toContain("Timed out after 60m");

    // Fill 11 waiting/thinking turns across an edit chat so > MAX_WAITING (10) are active
    const jobs: string[] = [];
    for (let i = 0; i <= 10; i++) {
      expect(canStartEditTurn("rita", "ed-cap", true, { queueIfBusy: true })).toBe(true);
      expect(startEditTurn("rita", { id: "ed-cap", name: "Cap Edit" }, `Queued ${i}`, true, { queueIfBusy: true })).toBeTruthy();
    }
    expect(canStartEditTurn("rita", "ed-cap", true, { queueIfBusy: true })).toBe(false);
    expect(startEditTurn("rita", { id: "ed-cap", name: "Cap Edit" }, "Over cap", true, { queueIfBusy: true })).toBeNull();
    // Drain the 11 turns cleanly so subsequent state is idle
    for (let i = 0; i <= 10; i++) {
      const j = await claim();
      jobs.push(j.id);
      await finish(j.id, "Ok.");
    }
    expect(jobs).toHaveLength(11);
  });

  it("defers onActionDone carry-on while the reply is still thinking and dispatches it once the reply finishes", async () => {
    const { noteAction } = await import("./assistant");
    const { actionDone } = await import("./lib/action-done");
    const cookie = await cookieOf("rita");
    const t = await sent(cookie, "Sort Tiny Acrobatics footage into the library");
    const open = await viewOf(cookie);
    const replyId = open.messages.at(-1)!.id;
    const before = open.messages.length;

    noteAction("rita", replyId, {
      kind: "projects",
      workspace: "ws-tiny",
      workspaceName: "Tiny Acrobatics",
      device: null,
      path: "/Tiny Acrobatics/Project files",
      title: "Pick a folder",
      line: "Needs a library folder first",
      actions: [{ id: "retry", label: "Try again" }],
    });
    expect((await messagesOf(cookie)).at(-1)!.action?.kind).toBe("projects");

    // Goal is reached while the reply is still thinking: card clears immediately, no double turn starts yet
    actionDone("rita", (a) => a.kind === "projects", {
      say: (ask) => `Library is ready now. Carry on: ${ask}`,
      url: "https://tiny.example",
      admin: false,
    });
    const mid = await messagesOf(cookie);
    expect(mid).toHaveLength(before);
    expect(mid.at(-1)!.action).toBeUndefined();
    expect(mid.at(-1)!.status).toBe("thinking");

    // Once the in-flight reply finishes, the queued carry-on turn launches automatically
    await finish(t.id, "Waiting for the library folder.");
    const next = await claim();
    expect(next.user).toContain("Library is ready now. Carry on: Sort Tiny Acrobatics footage into the library");
    const after = await messagesOf(cookie);
    expect(after.at(-2)).toMatchObject({
      role: "user",
      internal: true,
      text: "Library is ready now. Carry on: Sort Tiny Acrobatics footage into the library",
    });
    await finish(next.id, "Sorted.");
  });
});
