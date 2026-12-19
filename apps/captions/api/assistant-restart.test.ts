import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// A restart of the server (a deploy) while the Mac writes a reply: the reply goes on in the new process.
// "Restart" here = every module loaded again over the same DATA_DIR, as a new process would find it. The modules
// loaded before stay alive, as the old process does for some seconds in a deploy's reload: a test may still post to them.
const DATA = (process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-restart-")));
process.env.APP_SECRET = "assistant-test-secret";

vi.setConfig({ testTimeout: 30_000 }); // each test loads the whole server twice and waits a second for a save

// The last relay request can still be writing the computer list. A fresh server in the
// next test shares the directory and process id, so finish that write before it pairs a Mac.
afterEach(async () => {
  await (await import("./lib/devices")).devicesSaved();
});

type View = import("../contracts/assistant").AssistantView;
type Automation = import("../contracts/automations").Automation;
type Job = { id: string; files?: Record<string, string>; jobKey: string; user: string; asks?: boolean; mcp: { token: string } };
const json = (body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** The server as a new process finds it: fresh modules, nothing in memory, the same files. */
async function boot() {
  vi.resetModules();
  const app = (await import("./boot")).default;
  const assistant = await import("./assistant");
  assistant.resumeFromDisk(); // what boot.ts does before it listens (not under tests)
  const { runAutomation } = await import("./automations");
  return { app, routeOf: assistant.routeOf, settleAfterRestart: assistant.settleAfterRestart, runAutomation, ...(await import("./users")), ...(await import("./lib/devices")), ...(await import("./lib/providers")), ...(await import("./lib/mac-claude")), ...(await import("../contracts/providers")) };
}
type Server = Awaited<ReturnType<typeof boot>>;

/** An account with its own Mac running Claude Code; `on(server)` is that person and that Mac talking to one server process. */
async function person(s: Server, name: string, driver: "claude" | "codex" = "claude") {
  s.createUser(name, "password1");
  const mac = s.pairDevice(name, `${name}'s Mac`);
  await s.saveSettings({ ...structuredClone(s.DEFAULT_SETTINGS), instances: [{ id: driver, driver, name: driver, enabled: true, device: mac.device.id }] }, name);
  const login = await s.app.request("/api/auth/login", json({ username: name, password: "password1" }));
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const device = { authorization: `Bearer ${mac.token}` };
  return (on: Server) => ({
    send: (text: string, pasted?: { name: string; text: string }[]) => on.app.request("/api/assistant/turn", json({ text, pasted }, { cookie })),
    poll: (body: unknown, signal?: AbortSignal) => on.app.request("/api/devices/relay/wait", { ...json(body, device), signal }),
    stop: () => on.app.request("/api/assistant/stop", json({}, { cookie })),
    steer: (target: string, queued: string) => on.app.request("/api/assistant/steer", json({ target, queued }, { cookie })),
    claim: async (background = false, activeReplies?: string[]) => (await (await on.app.request("/api/devices/relay/wait", json({ background, activeReplies }, device))).json()) as Job,
    relay: (id: string, what: string, body: unknown) => on.app.request(`/api/devices/relay/${id}/${what}`, json(body, device)),
    checkpoint: async (token: string, handoff = false) => {
      const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "work_checkpoint", arguments: {
        handoff, completed: "Reviewed the selects", evidence: "selects.csv row 4", next: "Verify chapter two audio",
      } } };
      const res = await on.app.request("/api/mcp", json(call, { authorization: `Bearer ${token}` }));
      expect(await res.json()).toMatchObject({ result: { content: [{ text: expect.stringContaining("saved") }] } });
    },
    tools: (token: string) => on.app.request("/api/mcp", json({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${token}` })),
    reply: async () => ((await (await on.app.request("/api/assistant", { headers: { cookie } })).json()) as View).messages.at(-1)!,
    // one chat among several, by its id
    make: async () => ((await (await on.app.request("/api/assistant/chats", { method: "POST", headers: { cookie } })).json()) as { id: string }).id,
    sendTo: (chat: string, text: string, pasted?: { name: string; text: string }[]) => on.app.request(`/api/assistant/chats/${chat}/turn`, json({ text, pasted }, { cookie })),
    replyIn: async (chat: string) => ((await (await on.app.request(`/api/assistant/chats/${chat}`, { headers: { cookie } })).json()) as View).messages.at(-1)!,
    // scheduled tasks
    task: async (body: unknown) => (await (await on.app.request("/api/automations", json(body, { cookie }))).json()) as Automation,
    tasks: async () => ((await (await on.app.request("/api/automations", { headers: { cookie } })).json()) as { items: Automation[] }).items,
  });
}

describe("a restart of the server while the Mac writes a reply", () => {
  it("the reply goes on: the same request, the same tools, its text and its end land in the chat", async () => {
    const before = await boot();
    const ana = await person(before, "ana");
    await ana(before).send("What failed?");
    const job = await ana(before).claim();
    expect((await ana(before).relay(job.id, "text", { text: "Looking" })).status).toBe(200);
    expect((await ana(before).tools(job.mcp.token)).status).toBe(200);
    // what is kept for the restart names the request and its reply: never the prompt or the token
    const kept = ["mac-claude-open", "job-tokens"].flatMap((d) => readdirSync(path.join(DATA, d)).map((f) => f + readFileSync(path.join(DATA, d, f), "utf-8"))).join("");
    expect(kept).toContain(job.id);
    expect(kept).not.toContain(job.mcp.token);
    expect(kept).not.toContain("What failed?");
    // a deploy needn't wait for this reply: a restart doesn't lose it
    expect(await (await before.app.request("/api/health")).json()).toMatchObject({ answering: 0, working: 0 });
    await tick(1100); // the old process's last save of the chat

    const after = await boot();
    expect(await ana(after).reply()).toMatchObject({ status: "thinking", text: "Looking" });
    // the Mac noticed nothing: its next posts find the request, and its tools still open
    expect((await ana(after).relay(job.id, "text", { text: "Looking at the edit" })).status).toBe(200);
    expect((await ana(after).tools(job.mcp.token)).status).toBe(200);
    expect(await ana(after).reply()).toMatchObject({ status: "thinking", text: "Looking at the edit" });
    expect((await ana(after).relay(job.id, "done", { text: "Version V1A failed.", usage: { input: 10, output: 5, cost_usd: 0.1 } })).status).toBe(200);
    await tick();
    expect(await ana(after).reply()).toMatchObject({ status: "done", text: "Version V1A failed." });
    // ended: nothing is kept, and the token no longer opens the tools
    expect(readdirSync(path.join(DATA, "mac-claude-open"))).toEqual([]);
    expect((await ana(after).tools(job.mcp.token)).status).toBe(401);
    expect(Object.values(await after.macUsageSince(Date.now() - 3_600_000))).toMatchObject([{ Assistant: { calls: 1, tokens: 15 } }]);
  });

  it("matches a lost steer acknowledgement to the saved queue after a restart", async () => {
    const before = await boot();
    const user = await person(before, "resuming");
    await user(before).send("Write a draft");
    const job = await user(before).claim();
    const first = await user(before).reply();
    await user(before).send("Shorten it");
    const queued = await user(before).reply();
    const pending = user(before).steer(first.id, queued.id);
    const input = await (await user(before).relay(job.id, "steer", {})).json() as { id: string; text: string };
    expect(input.text).toBe("Shorten it");

    const after = await boot();
    const result = await user(after).relay(job.id, "done", { text: "Short version", acceptedSteers: [input.id] });
    expect(result.status).toBe(200);
    await tick();
    expect(await user(after).reply()).toMatchObject({ id: first.id, status: "done", text: "Short version" });
    // Release the old process's simulated HTTP caller too.
    await user(before).relay(job.id, "steer", { id: input.id, accepted: true });
    await pending;
  });

  it("Stop still stops it, and a permission question still reaches the person", async () => {
    const before = await boot();
    const ben = await person(before, "ben");
    await ben(before).send("Tidy my folder");
    const job = await ben(before).claim();
    expect(job.asks).toBe(true);
    await tick(1100);

    const after = await boot();
    const ask = await ben(after).relay(job.id, "ask", { ask_id: "toolu_1", tool: "Bash", description: "List the folder", detail: "ls" });
    expect(await ask.json()).toEqual({ status: "waiting" });
    expect((await ben(after).reply()).approvals).toMatchObject([{ id: "toolu_1", status: "waiting" }]);
    expect((await ben(after).stop()).status).toBe(200);
    await tick();
    expect(await ben(after).reply()).toMatchObject({ status: "done", text: "*Stopped.*" });
    expect((await ben(after).relay(job.id, "text", { text: "late" })).status).toBe(404); // the Mac stops
  });

  it("two chats of one account being written at once both go on", async () => {
    const before = await boot();
    const dan = await person(before, "dan");
    const [a, b] = [await dan(before).make(), await dan(before).make()];
    await dan(before).sendTo(a, "First chat");
    await dan(before).sendTo(b, "Second chat");
    const jobs = [await dan(before).claim(), await dan(before).claim()];
    const [one, two] = [jobs.find((j) => j.user.includes("First chat"))!, jobs.find((j) => j.user.includes("Second chat"))!];
    await tick(1100);

    const after = await boot();
    expect(await dan(after).replyIn(a)).toMatchObject({ status: "thinking" });
    expect(await dan(after).replyIn(b)).toMatchObject({ status: "thinking" });
    expect((await dan(after).relay(two.id, "done", { text: "Two." })).status).toBe(200);
    expect((await dan(after).relay(one.id, "done", { text: "One." })).status).toBe(200);
    await tick();
    expect(await dan(after).replyIn(a)).toMatchObject({ status: "done", text: "One." });
    expect(await dan(after).replyIn(b)).toMatchObject({ status: "done", text: "Two." });
  });

  it("a scheduled run goes on too, and its task records the result", async () => {
    const before = await boot();
    const eve = await person(before, "eve");
    const made = await eve(before).task({ name: "Hook ideas", schedule: { kind: "interval", everyMinutes: 60 }, prompt: "Write three hooks" });
    void before.runAutomation("eve", made, { route: before.routeOf("eve", false)!, url: "http://localhost/api/mcp" });
    const job = await eve(before).claim();
    expect(job.user).toContain("Write three hooks");
    await eve(before).relay(job.id, "text", { text: "Hook one" });
    await tick(1100);

    const after = await boot();
    expect((await eve(after).relay(job.id, "done", { text: "Three hooks." })).status).toBe(200);
    await tick(50);
    expect((await eve(after).tasks()).find((t) => t.id === made.id)?.lastResult).toMatchObject({ status: "done", text: "Three hooks." });
  });

  it("Stop before the Mac's next post: the reply is taken up to be stopped", async () => {
    const before = await boot();
    const fay = await person(before, "fay");
    await fay(before).send("A long one");
    const job = await fay(before).claim();
    await tick(1100);

    const after = await boot();
    expect((await fay(after).stop()).status).toBe(200);
    await tick();
    expect(await fay(after).reply()).toMatchObject({ status: "done", text: "*Stopped.*" });
    expect((await fay(after).relay(job.id, "text", { text: "late" })).status).toBe(404);
  });

  it("a deploy's reload, the old process still alive beside the new: it ends the reply itself, or hands it over, and the new one never fails it", async () => {
    const before = await boot();
    const gus = await person(before, "gus");
    const [a, b] = [await gus(before).make(), await gus(before).make()];
    await gus(before).sendTo(a, "Ends in the old one");
    await gus(before).sendTo(b, "Handed over");
    const jobs = [await gus(before).claim(), await gus(before).claim()];
    const [old, handed] = [jobs.find((j) => j.user.includes("Ends in the old one"))!, jobs.find((j) => j.user.includes("Handed over"))!];
    await tick(1100);

    const after = await boot(); // the new process is up; the old one has not been told to go yet
    expect(await gus(after).replyIn(a)).toMatchObject({ status: "thinking" }); // the new one has read the chats
    expect((await gus(before).relay(old.id, "done", { text: "Done in the old one." })).status).toBe(200);
    await tick();
    // told to go: its polls end so the Mac asks the new process, and posts about a running answer are sent again there
    const poll = gus(before).claim().catch(() => null);
    await tick();
    before.leave();
    await poll;
    expect((await gus(before).relay(handed.id, "done", { text: "lost?" })).status).toBe(503);
    expect((await gus(after).relay(handed.id, "done", { text: "Done in the new one." })).status).toBe(200);
    await tick();
    expect(await gus(after).replyIn(b)).toMatchObject({ status: "done", text: "Done in the new one." });
    // the reply that ended in the old process: the new one had read the chat before that, and saw the file had changed
    expect(await gus(after).replyIn(a)).toMatchObject({ status: "done", text: "Done in the old one." });
  });

  it("a delayed progress save from the outgoing process cannot overwrite a delivered reply", async () => {
    const before = await boot();
    const editor = await person(before, "crossing");
    await editor(before).send("Review the last shot");
    const first = await editor(before).claim();
    await before.devicesSaved();
    const after = await boot();
    // The old server has a one-second progress write queued when the new server gets the answer.
    await editor(before).relay(first.id, "text", { text: "Still checking" });
    await editor(after).relay(first.id, "done", { text: "Checked the last shot." });
    await tick(1100);
    expect(await editor(after).reply()).toMatchObject({ status: "done", text: "Checked the last shot." });
  });

  it("a Mac that never posts again: a minute after boot the reply is taken up anyway, and a late answer still lands", async () => {
    const before = await boot();
    const hal = await person(before, "hal");
    await hal(before).send("Slow thinker");
    const job = await hal(before).claim();
    await tick(1100);

    const after = await boot();
    after.settleAfterRestart();
    expect(readdirSync(path.join(DATA, "mac-claude-open"))).toHaveLength(1); // running here now: still kept, for the next restart
    expect(await (await after.app.request("/api/health")).json()).toMatchObject({ answering: 0 });
    expect((await hal(after).relay(job.id, "done", { text: "Finally." })).status).toBe(200);
    await tick();
    expect(await hal(after).reply()).toMatchObject({ status: "done", text: "Finally." });
  });

  it("recovers a lost Codex run from the saved checkpoint and rejects the old runner", async () => {
    const before = await boot();
    const editor = await person(before, "editor", "codex");
    await editor(before).send("Finish the whole documentary");
    const old = await editor(before).claim();
    await editor(before).checkpoint(old.mcp.token);
    await before.devicesSaved();
    rmSync(path.join(DATA, "mac-claude-open", `${old.id}.json`));
    const after = await boot();
    const next = await editor(after).claim();
    expect(next.id).not.toBe(old.id);
    for (const text of ["Finish the whole documentary", "Reviewed the selects", "selects.csv row 4", "Verify chapter two audio", "Never repeat a completed render"]) expect(next.user).toContain(text);
    expect((await editor(after).tools(old.mcp.token)).status).toBe(401);
    expect((await editor(after).relay(old.id, "done", { text: "Late" })).status).toBe(404);
    expect((await editor(after).tools(next.mcp.token)).status).toBe(200);
    await editor(after).relay(next.id, "done", { text: "Verified." });
    await tick();
    expect(await editor(await boot()).reply()).toMatchObject({ status: "done", text: "Verified." });
  });

  it("restores the approved film across a restart, waits at review and separates a new film in the same chat", async () => {
    const s = await boot();
    const author = await person(s, "cinema", "codex");
    const a = author(s);
    const film = await a.make();
    const paste = (text: string) => [{ name: "Pasted text", text }];
    await a.sendTo(film, "A documentary on the theatre", paste("Original script"));
    const first = await a.claim();
    const call = async (job: Job, name: string, args: object, server = s) => {
      const res = await server.app.request("/api/mcp", json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization: `Bearer ${job.mcp.token}` }));
      const body = await res.json();
      expect(body).toMatchObject({ result: { content: [expect.objectContaining({ type: "text" })] } });
      return (body as { result: { content: { text: string }[] } }).result.content[0]!.text;
    };
    await call(first, "editor_guide", { brief: "A YouTube doc" });
    await call(first, "present_edit_plan", { story: "Opening night", reference: "Programme", coverage: "Lobby", sample: "The queue", looks: [{ name: "Paper", treatment: "Posters" }] });
    await vi.waitFor(async () => expect((await a.replyIn(film)).editPlan).toBe(true));
    await a.sendTo(await a.make(), "Other edit", paste("Different script"));
    const other = await a.claim();
    expect(Object.keys(other.files!)).not.toEqual(Object.keys(first.files!));
    await a.relay(other.id, "done", { text: "Read." });
    await a.sendTo(film, "Approve sample · Paper");
    const approved = await a.claim();
    expect(approved.files).toMatchObject(first.files!);
    expect(approved.user).toContain("Make only the proposed sample");
    await call(approved, "work_checkpoint", { completed: "Found the lobby", evidence: "lobby.csv", next: "Cut the approved sample", status: "working" });
    await a.relay(approved.id, "step", { label: "Running a command" });
    await a.relay(approved.id, "step", { label: "Command finished" });
    await s.devicesSaved();
    const restarted = await boot();
    const after = author(restarted);
    await after.relay(approved.id, "done", { text: "Found the lobby." });
    const continued = await after.claim();
    expect(continued.jobKey).toBe(first.jobKey);
    expect(continued.files).toMatchObject(first.files!);
    for (const text of ["Cut the approved sample", "Approve sample · Paper", "Opening night", "lobby.csv"]) expect(continued.user).toContain(text);
    for (const checkpoint of [
      { next: "Wait until the creator approves" },
      { next: "Pending feedback", status: "waiting", handoff: true },
    ]) {
      const saved = await call(continued, "work_checkpoint", { completed: "Made sample", evidence: "sample.mp4", ...checkpoint }, restarted);
      expect(JSON.parse(saved)).toMatchObject({ handoff: false, note: expect.stringContaining("without scheduling") });
    }
    await after.relay(continued.id, "done", { text: "Here is the sample.", session_id: "original-film" });
    await tick();
    expect(await after.replyIn(film)).toMatchObject({ status: "done", text: "Here is the sample." });
    await after.sendTo(film, "Revise the opening with these notes", paste("Opening notes"));
    const revision = await after.claim();
    expect(revision.files).toMatchObject(first.files!);
    expect(revision.jobKey).toBe(first.jobKey);
    await call(revision, "editor_guide", { brief: "Revise the documentary" }, restarted);
    await after.relay(revision.id, "done", { text: "Changed.", session_id: "revised-film" });
    await after.sendTo(film, "Start a new film about music", paste("Music script"));
    const music = await after.claim();
    expect(music.jobKey).not.toBe(first.jobKey);
    expect(Object.values(music.files!)).toContain("Music script");
    expect(Object.values(music.files!)).not.toContain("Original script");
    for (const text of ["Opening notes", "Approve sample", "Opening night", "theatre", "lobby.csv"]) expect(music.user).not.toContain(text);
    await call(music, "editor_guide", { brief: "Documentary about music" }, restarted);
    const short = await call(music, "editor_guide", { brief: "Music tutorial", format: "screen_demo", passes: false }, restarted);
    expect(JSON.parse(short).staged).toBe(false);
    await after.relay(music.id, "done", { text: "Read." });
    await after.sendTo(film, "Continue with the music");
    const next = await after.claim();
    expect(next.jobKey).toBe(music.jobKey);
    expect(next.files).toMatchObject(music.files!);
    expect(next.user).not.toContain("Opening night");
    await after.relay(next.id, "done", { text: "Done." });
  });

  it("continues a completed pass once without a background job and declines a duplicate handoff", async () => {
    const s = await boot();
    const editor = (await person(s, "passes", "codex"))(s);
    await editor.send("Review the selects and verify the audio");
    const first = await editor.claim();
    await editor.checkpoint(first.mcp.token, true);
    const shown = await editor.reply();
    expect(shown.steps?.at(-1)).toBe("Reviewed the selects");
    expect(JSON.stringify(shown)).not.toContain("selects.csv");
    await editor.send("status?");
    expect((await editor.reply()).text).toContain("Reviewed the selects");
    await editor.relay(first.id, "done", { text: "Selects reviewed." });
    const next = await editor.claim();
    expect(first.jobKey).toBeTruthy();
    expect(next.jobKey).toBe(first.jobKey);
    expect(next.user).toContain("Verify chapter two audio");
    expect(next.user).toContain("selects.csv row 4");
    await editor.checkpoint(next.mcp.token, true);
    await editor.relay(next.id, "done", { text: "Audio checked." });
    await tick();
    expect(await editor.reply()).toMatchObject({ status: "done", text: "Audio checked." });
  });

  it("retries only the failed chat write, even if a second write also fails", async () => {
    const s = await boot();
    const editor = await person(s, "saveagain", "codex");
    await editor(s).send("Check the mix");
    const job = await editor(s).claim(false, []);
    const blocked = path.join(DATA, "assistant", `saveagain.json.tmp-${process.pid}`);
    const done = () => editor(s).relay(job.id, "done", { text: "Mix verified.", usage: { input: 4, output: 1 } });
    mkdirSync(blocked);
    try {
      expect((await done()).status).toBe(503);
      expect((await done()).status).toBe(503);
    } finally { rmSync(blocked, { recursive: true }); }
    expect((await done()).status).toBe(200);
    expect((await done()).status).toBe(200);
    await s.devicesSaved();
    const after = await boot();
    expect(await editor(after).reply()).toMatchObject({ status: "done", text: "Mix verified." });
    expect((await editor(after).relay(job.id, "done", {})).status).toBe(200);
  });

  it("keeps the original pasted script for the next pass across a restart without exposing it in chat", async () => {
    const s = await boot();
    const editor = await person(s, "scriptpass", "codex");
    const script = { name: "story.md", text: "Chapter one starts with a close-up." };
    await editor(s).send("Cut the pasted script", [script]);
    const job = await editor(s).claim(false, []);
    expect(Object.values(job.files ?? {})).toContain(script.text);
    await editor(s).checkpoint(job.mcp.token, true);
    await s.devicesSaved();
    const next = await boot();
    await editor(next).relay(job.id, "done", { text: "First pass done." });
    const pass = await editor(next).claim(false, []);
    expect(Object.values(pass.files ?? {})).toContain(script.text);
    expect(pass.user).toContain("story.md");
    await editor(next).relay(pass.id, "done", { text: "Done." });
    await editor(next).send("Another brief");
    const fresh = await editor(next).claim(false, []);
    expect(Object.values(fresh.files ?? {})).not.toContain(script.text);
    await editor(next).relay(fresh.id, "done", { text: "OK" });
  });

  it("distinguishes a new command from the end of the previous command", async () => {
    const s = await boot();
    const editor = (await person(s, "commands", "codex"))(s);
    await editor.send("Check the export");
    const job = await editor.claim(false, []);
    for (const label of ["Running a command", "Command finished", "Running a command"])
      await editor.relay(job.id, "step", { label });
    expect((await editor.reply()).progress?.result).toBeUndefined();
    await editor.send("status?");
    expect((await editor.reply()).text).not.toContain("Command finished");
    await editor.relay(job.id, "done", { text: "Verified." });
  });

  it("keeps a refused delivery available for relaunch without reporting active work", async () => {
    const s = await boot();
    const e = (await person(s, "delivery", "codex"))(s);
    await e.send("Check the film");
    const job = await e.claim(false, []);
    const controller = new AbortController();
    const request = e.poll({ activeReplies: [], refusedReplies: { [job.id]: 413 } }, controller.signal);
    await tick();
    controller.abort();
    await request;
    expect((await e.reply()).wait?.text).toContain("413");
    expect((await e.relay(job.id, "done", { text: "Recovered." })).status).toBe(200);
    expect(await e.reply()).toMatchObject({ status: "done", text: "Recovered." });
  });

  it("redelivers a stop after restart until the owning computer acknowledges it", async () => {
    const s = await boot();
    const editor = await person(s, "stoppedjobs", "codex");
    await editor(s).send("Render the clip");
    const job = await editor(s).claim(false, []);
    await editor(s).stop();
    await s.devicesSaved();
    const after = await boot();
    const poll = (stoppedReplies: string[]) => editor(after).poll({ activeReplies: [], stoppedReplies });
    for (let i = 0; i < 2; i++)
      expect(await (await poll([])).json()).toEqual({ stopJobs: [{ id: job.id, jobKey: job.jobKey }] });
    await editor(after).send("Start a new edit");
    expect(await (await poll([job.id])).json()).not.toHaveProperty("stopJobs");
    await editor(after).stop();
  });

  it("only renews the open request's credentials when its computer returns after expiry", async () => {
    const s = await boot();
    const e = (await person(s, "toolsagain", "codex"))(s);
    const { mintJobToken, revokeJobTokens, JOB_TOKEN_MS } = await import("./auth");
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      for (const delta of [-1, 0, 1]) {
        await e.send("Review a chapter");
        const job = await e.claim(false, []);
        await vi.advanceTimersByTimeAsync(JOB_TOKEN_MS + delta);
        mintJobToken("toolsagain", "another");
        revokeJobTokens("another");
        expect((await e.tools(job.mcp.token)).status).toBe(delta < 0 ? 200 : 401);
        await e.relay(job.id, "text", { text: "Reconnected" });
        expect((await e.tools(job.mcp.token)).status).toBe(200);
        await e.relay(job.id, "done", { text: "Finished." });
        expect((await e.tools(job.mcp.token)).status).toBe(401);
      }
    } finally { vi.useRealTimers(); }
  });

  it("frees the three offline slots for a different available computer", async () => {
    const s = await boot();
    const e = (await person(s, "otherslots", "codex"))(s);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const jobs: Job[] = [];
      for (let i = 0; i < 3; i++) {
        await e.sendTo(await e.make(), "Chapter " + i);
        jobs.push(await e.claim(false, []));
      }
      await vi.advanceTimersByTimeAsync(75_000);
      const other = s.pairDevice("otherslots", "Second computer");
      const headers = { authorization: `Bearer ${other.token}` };
      await s.saveSettings({ ...structuredClone(s.DEFAULT_SETTINGS), instances: [{ id: "codex", driver: "codex", name: "Codex", enabled: true, device: other.device.id }] }, "otherslots");
      const chat = await e.make();
      await e.sendTo(chat, "Edit on the second computer");
      expect((await e.replyIn(chat)).wait).toBeUndefined();
      const fresh = await s.app.request("/api/devices/relay/wait", json({ activeReplies: [] }, headers));
      const job = await fresh.json() as Job;
      await s.app.request(`/api/devices/relay/${job.id}/done`, json({ text: "Ready." }, headers));
      for (const old of jobs) await e.relay(old.id, "done", { text: "Recovered." });
      expect((await e.replyIn(chat)).text).toBe("Ready.");
    } finally { vi.useRealTimers(); }
  });

  it("accepts an offline answer after a restart and remembers the receipt after another restart", async () => {
    const first = await boot();
    const editor = await person(first, "resend", "codex");
    const other = await person(first, "different");
    const poll = editor(first).claim(false, []);
    await editor(first).send("Verify the export");
    const job = await poll;
    await editor(first).relay(job.id, "step", { label: "Running a command" });
    await first.devicesSaved();
    const after = await boot();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      after.settleAfterRestart();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(await editor(after).reply()).toMatchObject({ status: "thinking", wait: { for: "computer" } });
      const openFile = path.join(DATA, "mac-claude-open", job.id + ".json");
      const saved = readFileSync(openFile);
      const answer = { text: "Export verified.", usage: { input: 4, output: 2, cost_usd: 0.1 } };
      expect((await editor(after).relay(job.id, "done", answer)).status).toBe(200);
      expect(await editor(after).reply()).toMatchObject({ status: "done", text: answer.text });
      expect(JSON.stringify(await editor(after).reply())).not.toContain(job.id);
      await after.devicesSaved();
      // Simulate a crash between the atomic chat save and removal of the open request.
      writeFileSync(openFile, saved);
      const again = await boot();
      expect((await editor(again).relay(job.id, "done", { ...answer, text: "Overwrite" })).status).toBe(200);
      expect((await editor(again).relay(job.id, "fail", {})).status).toBe(404);
      expect((await other(again).relay(job.id, "done", {})).status).toBe(404);
      expect(await editor(again).reply()).toMatchObject({ status: "done", text: answer.text });
      expect(readdirSync(path.join(DATA, "mac-claude-open"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps both receipts when a missing session needs a fresh provider attempt", async () => {
    const s = await boot();
    const editor = await person(s, "receipts");
    await editor(s).send("Read the notes");
    const intro = await editor(s).claim(false, []);
    await editor(s).relay(intro.id, "done", { text: "Read.", session_id: "earlier" });
    await editor(s).send("Summarize the notes");
    const old = await editor(s).claim(false, []);
    expect(old.jobKey).not.toBe(intro.jobKey);
    const failure = { gone: true, error: "Session gone" };
    expect((await editor(s).relay(old.id, "fail", failure)).status).toBe(200);
    const fresh = await editor(s).claim(false, []);
    expect(fresh.jobKey).toBe(old.jobKey);
    expect((await editor(s).relay(fresh.id, "done", { text: "Summary" })).status).toBe(200);
    await s.devicesSaved();
    const next = await boot();
    expect((await editor(next).relay(old.id, "fail", failure)).status).toBe(200);
    expect((await editor(next).relay(fresh.id, "done", { text: "Duplicate" })).status).toBe(200);
    expect(await editor(next).reply()).toMatchObject({ status: "done", text: "Summary" });
  });

  it("only resumes work the returning app no longer has, and respects Stop while offline", async () => {
    const s = await boot();
    const editor = (await person(s, "outbox", "codex"))(s);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      await editor.send("Check the whole film");
      const first = await editor.claim(false, []);
      await editor.relay(first.id, "step", { label: "Running a command" });
      await vi.advanceTimersByTimeAsync(70_000);
      const next = await editor.claim(false, []);
      expect(next.jobKey).toBe(first.jobKey);
      expect(next.user).toContain("Running a command");
      expect((await editor.relay(first.id, "done", { text: "Old answer" })).status).toBe(404);
      await vi.advanceTimersByTimeAsync(70_000);
      expect(await editor.reply()).toMatchObject({ wait: { for: "computer" } });
      expect((await editor.stop()).status).toBe(200);
      await tick();
      expect((await editor.relay(next.id, "done", { text: "Too late" })).status).toBe(404);
      expect(await editor.reply()).toMatchObject({ status: "done", text: "*Stopped.*" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a disconnected run until its computer returns and can stop it while it waits", async () => {
    const s = await boot();
    const editor = (await person(s, "reconnect", "codex"))(s);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      await editor.send("Check the whole film");
      const first = await editor.claim();
      await editor.relay(first.id, "step", { label: "Running a command" });
      await vi.advanceTimersByTimeAsync(70_000);
      await tick();
      expect(await editor.reply()).toMatchObject({ status: "thinking", wait: { for: "computer" } });
      const next = await editor.claim();
      expect(next.user).toContain("Check the whole film");
      expect(next.user).toContain("Running a command");
      expect(next.user).toContain("Check the jobs, files and deliveries");
      await editor.checkpoint(next.mcp.token);
      await vi.advanceTimersByTimeAsync(70_000);
      await tick();
      expect(await editor.reply()).toMatchObject({ status: "thinking", wait: { for: "computer" } });
      expect((await editor.stop()).status).toBe(200);
      await tick();
      expect(await editor.reply()).toMatchObject({ status: "done", text: "*Stopped.*" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a live turn can hand off background work and its session after a restart", async () => {
    const before = await boot();
    const writer = await person(before, "writer");
    const poll = writer(before).claim(true);
    await writer(before).send("Render chapter one");
    const job = await poll;
    await writer(before).checkpoint(job.mcp.token);
    await before.devicesSaved();
    const after = await boot();
    await writer(after).relay(job.id, "done", { text: "Rendering.", session_id: "saved-session", background: { id: "work-1234", tasks: ["Render chapter one"] } });
    await tick();
    expect((await writer(after).reply()).work).toMatchObject([{ id: "background:work-1234", status: "running" }]);
    const resume = writer(after).claim(true);
    expect((await writer(after).relay("background/work-1234", "ended", {})).status).toBe(200);
    const next = await resume;
    expect(next).toMatchObject({ resume: "saved-session", wake: true });
    expect(next.user).toContain("selects.csv row 4");
    await writer(after).relay(next.id, "done", { text: "Checked." });
    await tick();
  });

  it("a reply no Mac had started on says the server restarted, in words", async () => {
    const before = await boot();
    const cy = await person(before, "cy");
    await cy(before).send("Hello");
    await tick(); // sent, waiting for its Mac: nothing runs anywhere yet

    const after = await boot();
    expect(await cy(after).reply()).toMatchObject({ status: "error", text: "The server restarted during the reply. Send the message again." });
  });

  it("an answer whose caller can't take it up again is dropped: the Mac is told to stop", async () => {
    const before = await boot();
    before.createUser("dee", "password1");
    const mac = before.pairDevice("dee", "Dee's Mac");
    const device = { authorization: `Bearer ${mac.token}` };
    const provider = { instance: "claude", driver: "claude" as const, model: "claude-opus-5-5", effort: "high" as const, device: mac.device.id, scope: "workspace" as const };
    const plain = before.streamMacClaude("sys", "one", undefined, () => {}, undefined, { provider });
    plain.catch(() => {});
    const orphan = before.streamMacClaude("sys", "two", undefined, () => {}, undefined, { provider, keep: { kind: "nobody" } });
    orphan.catch(() => {});
    const claim = async () => ((await (await before.app.request("/api/devices/relay/wait", json({}, device))).json()) as Job).id;
    const ids = [await claim(), await claim()];
    await tick(200); // the pairing is on disk
    // the first one streams to its caller alone: a deploy waits for it
    expect(await (await before.app.request("/api/health")).json()).toMatchObject({ answering: 1 });

    const after = await boot();
    for (const id of ids) expect((await after.app.request(`/api/devices/relay/${id}/text`, json({ text: "x" }, device))).status).toBe(404);
    expect(readdirSync(path.join(DATA, "mac-claude-open"))).toEqual([]);
  });

  it("keeps an open-ended turn and renews its tool token on a quiet heartbeat after a restart", async () => {
    const before = await boot();
    const kai = await person(before, "kai");
    await kai(before).send("Long edit");
    const job = await kai(before).claim();
    await tick(50);

    const saved = JSON.parse(readFileSync(path.join(DATA, "mac-claude-open", `${job.id}.json`), "utf-8")) as { timeoutMs?: number };
    expect(saved.timeoutMs).toBe(0);

    const tokenKey = createHash("sha256").update(job.mcp.token).digest("hex");
    const tokenPath = path.join(DATA, "job-tokens", `${tokenKey}.json`);
    const initialExpires = (JSON.parse(readFileSync(tokenPath, "utf-8")) as { expires: number }).expires;

    const after = await boot();
    expect((await kai(after).relay(job.id, "text", { text: "" })).status).toBe(200);
    const refreshedExpires = (JSON.parse(readFileSync(tokenPath, "utf-8")) as { expires: number }).expires;
    expect(refreshedExpires).toBeGreaterThan(initialExpires);
    expect((await kai(after).reply()).progress).toBeUndefined();

    expect((await kai(after).relay(job.id, "done", { text: "All set." })).status).toBe(200);
    await tick();
    expect(await kai(after).reply()).toMatchObject({ status: "done", text: "All set." });
    expect(readdirSync(path.dirname(tokenPath))).not.toContain(path.basename(tokenPath));
  });

  it("preserves already-streamed partial text when a restart ends an unowned thinking reply", async () => {
    const before = await boot();
    const leo = await person(before, "leo");
    await leo(before).send("Write a long plan");
    const job = await leo(before).claim();
    expect((await leo(before).relay(job.id, "text", { text: "Part 1 already written." })).status).toBe(200);
    await tick(1100); // wait for saveSoon flush to disk
    // Simulate the Mac dropping / open relay file gone on restart
    rmSync(path.join(DATA, "mac-claude-open", `${job.id}.json`), { force: true });

    const after = await boot();
    expect(await leo(after).reply()).toMatchObject({
      status: "error",
      text: "Part 1 already written.",
      error: "The server restarted during the reply. Send the message again.",
    });
  });
});
