import { existsSync, mkdtempSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// A message sent while its videos still upload, and messages sent while a reply is being written: they wait on the server.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-send-now-"));
process.env.APP_SECRET = "assistant-test-secret";

const { createUser, newApiKey } = await import("./users");
const { readWorkPrefs } = await import("./work-prefs");
const app = (await import("./boot")).default;
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");
const { resumeFromDisk, routeOf, runInChat, WAIT_MS } = await import("./assistant");
const { ARRIVAL, ORPHAN_MS, sweep } = await import("./assistant-files");
const { onAttention } = await import("./lib/attention");
type View = import("../contracts/assistant").AssistantView;
type Attention = import("./lib/attention").Attention;

const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** An account with its own Mac running Claude Code: its cookie, and the Mac's side of the relay (the fake AI). */
async function person(name: string) {
  const user = createUser(name, "password1");
  const mac = pairDevice(name, `${name}'s Mac`);
  await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, name);
  const login = await app.request("/api/auth/login", { method: "POST", ...json({ username: name, password: "password1" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const device = { authorization: `Bearer ${mac.token}` };
  type Job = { id: string; user: string; files?: Record<string, string>; mcp: { token: string } };
  return {
    cookie,
    user,
    /** The Mac's next job (long-polls: a promise that settles when there is one). */
    claim: async () => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) })).json()) as Job,
    ask: (id: string, body: Record<string, unknown>) => app.request(`/api/devices/relay/${id}/ask`, { method: "POST", ...json(body, device) }),
    answer: (id: string, text: string) => app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text }, device) }),
    view: async () => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as View,
    send: (body: Record<string, unknown>) => app.request("/api/assistant/turn", { method: "POST", ...json(body, { cookie }) }),
    newChat: async () => (await (await app.request("/api/assistant", { method: "DELETE", headers: { cookie } })).json()) as View,
    open: (id: string) => app.request(`/api/assistant/past/${id}/open`, { method: "POST", headers: { cookie } }),
    stop: (body?: Record<string, unknown>) => app.request("/api/assistant/stop", { method: "POST", ...(body ? json(body, { cookie }) : { headers: { cookie } }) }),
    /** Starts an upload (one part of `size` bytes); returns its id and the calls that finish it. */
    upload: async (name: string, size = 4096, mime = "video/mp4") => {
      const { id, partSize } = (await (await app.request("/api/assistant/files", { method: "POST", ...json({ name, mime, size }, { cookie }) })).json()) as { id: string; partSize: number };
      return {
        id,
        part: () =>
          app.request(`/api/assistant/files/${id}/parts/1`, {
            method: "POST",
            headers: { cookie, "upload-length": String(size), "upload-part-size": String(partSize), "content-length": String(size), "content-type": "application/octet-stream" },
            body: Buffer.alloc(size, 1),
          }),
        complete: () => app.request(`/api/assistant/files/${id}/complete`, { method: "POST", headers: { cookie } }),
      };
    },
  };
}

/** One MCP tool call, as the reply's job token or an access key would make it. */
async function tool(token: string, name: string, args: Record<string, unknown>) {
  const r = await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization: `Bearer ${token}` }) });
  const out = ((await r.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;
  return { text: out.content[0]!.text, error: !!out.isError };
}

/** Whether a promise is still waiting after a moment (the Mac has no job yet). */
const stillWaiting = async (p: Promise<unknown>) => (await Promise.race([p.then(() => "settled"), tick(150).then(() => "waiting")])) === "waiting";
/** The view once its newest message is no longer being written. */
async function settled(p: Awaited<ReturnType<typeof person>>) {
  let v = await p.view();
  for (let i = 0; i < 50 && v.messages.at(-1)?.status === "thinking"; i++) v = (await tick(), await p.view());
  return v;
}

/** The view once that earlier chat no longer says it is working. */
async function quiet(p: Awaited<ReturnType<typeof person>>, chat: string) {
  let v = await p.view();
  for (let i = 0; i < 50 && v.past.find((c) => c.id === chat)?.working; i++) v = (await tick(), await p.view());
  return v;
}

const heard: Attention[] = [];
onAttention((a) => void heard.push(a));

afterEach(() => {
  vi.useRealTimers();
});

describe("a message sent while its video uploads", () => {
  it("is in the chat at once, waits for the last part, then runs with the video", async () => {
    const p = await person("typed");
    const clip = await p.upload("Beach.mov");
    const r = await p.send({ text: "Caption this", files: [clip.id] });
    expect(r.status).toBe(202);
    const v = (await r.json()) as View;
    expect(v.messages.at(-2)).toMatchObject({ role: "user", text: "Caption this", files: [{ id: clip.id, name: "Beach.mov", uploading: true }] });
    expect(v.messages.at(-1)).toMatchObject({ role: "assistant", status: "thinking", wait: { for: "videos", videos: 1, text: "Waiting for a video to upload" } });
    const job = p.claim();
    expect(await stillWaiting(job)).toBe(true);
    // the last part lands: the server joins the file itself (a locked phone never says /complete) and the turn runs
    expect((await clip.part()).status).toBe(200);
    const got = await job;
    expect(got.user).toContain(`"Beach.mov"`);
    expect(got.user).toContain(`file id ${clip.id}`);
    expect(got.user).toContain("Caption this");
    // /complete afterwards is answered the same, once
    expect(((await (await clip.complete()).json()) as { id: string }).id).toBe(clip.id);
    const during = await p.view();
    expect(during.messages.at(-2)!.files).toEqual([{ id: clip.id, name: "Beach.mov" }]);
    expect(during.messages.at(-1)!.wait).toBeUndefined();
    await p.answer(got.id, "Captioned.");
    expect((await settled(p)).messages.at(-1)).toMatchObject({ text: "Captioned.", status: "done", started: expect.any(Number), took: expect.any(Number) });
  });

  it("with two videos, runs once both are in, however close together they finish", async () => {
    const p = await person("ugo");
    const [a, b] = [await p.upload("A.mp4"), await p.upload("B.mp4")];
    expect((await p.send({ text: "Both", files: [a.id, b.id] })).status).toBe(202);
    const job = p.claim();
    await a.part();
    await a.complete();
    expect((await p.view()).messages.at(-1)!.wait).toMatchObject({ for: "videos", videos: 1 });
    expect(await stillWaiting(job)).toBe(true);
    await b.part();
    await Promise.all([b.complete(), b.complete()]);
    const got = await job;
    expect(got.user).toContain(`file id ${a.id}`);
    expect(got.user).toContain(`file id ${b.id}`);
    await p.answer(got.id, "Seen both.");
    expect((await settled(p)).messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(["Seen both."]);
  });

  it("a video whose last part landed before the message runs without /complete", async () => {
    const p = await person("ivy");
    const clip = await p.upload("Quick.mp4");
    await clip.part();
    const job = p.claim();
    expect((await p.send({ text: "Small one", files: [clip.id] })).status).toBe(202);
    const got = await job;
    expect(got.user).toContain(`file id ${clip.id}`);
    await p.answer(got.id, "Seen.");
  });

  it("a file finished before the message also goes (nothing waits)", async () => {
    const p = await person("val");
    const clip = await p.upload("Done.mp4");
    await clip.part();
    await clip.complete();
    expect(((await (await p.send({ text: "Go", files: [clip.id] })).json()) as View).messages.at(-1)!.wait).toBeUndefined();
    const got = await p.claim();
    await p.answer(got.id, "Ok.");
    // an id that was never this account's upload is refused, as before
    expect((await p.send({ text: "x", files: ["00000000-0000-4000-8000-000000000000"] })).status).toBe(400);
  });

  it("Stop ends the wait: the message stays, the reply says stopped, and the video arriving later runs nothing", async () => {
    const p = await person("wes");
    const clip = await p.upload("Late.mp4");
    await p.send({ text: "Never mind", files: [clip.id] });
    const r = await p.stop();
    expect(r.status).toBe(200);
    const v = (await r.json()) as View;
    expect(v.messages.at(-2)!.text).toBe("Never mind");
    expect(v.messages.at(-1)).toMatchObject({ text: "*Stopped.*", status: "done" });
    const job = p.claim();
    await clip.part();
    expect(await stillWaiting(job)).toBe(true);
    expect((await p.stop()).status).toBe(404);
    // the next message goes as usual (and takes the job the Mac is waiting for)
    await p.send({ text: "Hello" });
    const got = await job;
    expect(got.user).toContain("Hello");
    await p.answer(got.id, "Hi.");
  });

  it("survives a restart: the conversation file keeps the turn, and it runs once the video is in", async () => {
    const p = await person("xan");
    const clip = await p.upload("Restart.mp4");
    await p.send({ text: "After the restart", files: [clip.id], pasted: [{ name: "Notes", text: "Tiny Acrobatics plan" }] });
    const onDisk = JSON.parse(readFileSync(path.join(process.env.DATA_DIR!, "assistant", "xan.json"), "utf-8")) as { held: Record<string, { files: string[] }> };
    expect(Object.values(onDisk.held)[0]!.files).toEqual([clip.id]);
    // the server starts again: the conversation is read from its file
    resumeFromDisk();
    await tick();
    expect((await p.view()).messages.at(-1)).toMatchObject({ status: "thinking", wait: { for: "videos" } });
    const job = p.claim();
    await clip.part();
    const got = await job;
    expect(got.user).toContain("After the restart");
    expect(got.files).toEqual({ "pasted/01-notes.txt": "Tiny Acrobatics plan" });
    await p.answer(got.id, "Back.");
    expect((await settled(p)).messages.at(-1)).toMatchObject({ text: "Back.", status: "done" });
  });

  it("a video that stops arriving: the reply says so plainly, and the person hears it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const p = await person("yul");
    const clip = await p.upload("Lost.mp4");
    await p.send({ text: "Here", files: [clip.id] });
    heard.length = 0;
    await vi.advanceTimersByTimeAsync(WAIT_MS + 2000);
    // the wake-up reads the upload from disk: wait for that with the clock still moved on
    let last = (await p.view()).messages.at(-1)!;
    for (let i = 0; i < 100 && last.status === "thinking"; i++) last = (await new Promise((r) => setImmediate(r)), await p.view()).messages.at(-1)!;
    vi.useRealTimers();
    expect(last).toMatchObject({ status: "error", text: `"Lost.mp4" was not uploaded, so this message got no reply: add it again and send the message again.` });
    expect(heard).toMatchObject([{ username: "yul", kind: "failed", reply: last.id, title: "Here" }]);
  });

  it("rebinds a held turn when a restarted upload replaces the original upload id", async () => {
    const p = await person("zoe");
    const original = await p.upload("Retake.mp4");
    expect((await p.send({ text: "Use the retake", files: [original.id] })).status).toBe(202);
    const job = p.claim();
    expect(await stillWaiting(job)).toBe(true);

    // Client restarts upload with a new id and rebinds the held turn from original.id -> fresh.id
    const fresh = await p.upload("Retake.mp4");
    const rebind = await app.request("/api/assistant/rebind", {
      method: "POST",
      ...json({ from: original.id, to: fresh.id }, { cookie: p.cookie }),
    });
    expect(rebind.status).toBe(200);
    expect(await rebind.json()).toEqual({ ok: true, rebound: true });

    // Completing the new upload unblocks the held turn with the new file id
    expect((await fresh.part()).status).toBe(200);
    const got = await job;
    expect(got.user).toContain(`file id ${fresh.id}`);
    expect(got.user).not.toContain(`file id ${original.id}`);
    await p.answer(got.id, "Got the rebound video.");
    const done = await settled(p);
    expect(done.messages.at(-2)!.files).toEqual([{ id: fresh.id, name: "Retake.mp4" }]);
    expect(done.messages.at(-1)).toMatchObject({ text: "Got the rebound video.", status: "done" });

    // Rejects unknown target upload id
    const bad = await app.request("/api/assistant/rebind", {
      method: "POST",
      ...json({ from: original.id, to: "00000000-0000-4000-8000-000000000000" }, { cookie: p.cookie }),
    });
    expect(bad.status).toBe(400);
  });
});

describe("a message sent with later: the phone keeps uploading after the reply", () => {
  it("starts at once, tells the AI the videos are on their way, use_file waits for one, and the message stops saying uploading once it is in", async () => {
    const p = await person("lea");
    const [a, b] = [await p.upload("Story 1.mov"), await p.upload("Story 2.mov")];
    expect((await p.view()).videosLater).toBe(true);
    const r = await p.send({ text: "Edit this story", files: [a.id, b.id], later: true });
    expect(r.status).toBe(202);
    expect(((await r.json()) as View).messages.at(-1)!.wait).toBeUndefined();
    const got = await p.claim();
    expect(got.user).toContain(`still uploading from their phone: "Story 1.mov", file id ${a.id}`);
    expect(got.user).toContain(`file id ${b.id}`);
    // a tool that takes the file waits for it: briefly here, then says to call again
    ARRIVAL.ms = 300;
    const early = await tool(got.mcp.token, "use_file", { file: a.id, to: "review" });
    expect(early).toMatchObject({ error: true });
    expect(early.text).toContain("still uploading");
    ARRIVAL.ms = 5000;
    const waiting = tool(got.mcp.token, "use_file", { file: a.id, to: "review" });
    await tick(100);
    await a.part();
    expect((await waiting).error).toBe(false);
    // the reply ends while one video is still on its way: nothing is lost, and it lands later
    await p.answer(got.id, "Started the edit.");
    expect((await settled(p)).messages.at(-2)!.files).toEqual([{ id: a.id, name: "Story 1.mov" }, { id: b.id, name: "Story 2.mov", uploading: true }]);
    await b.part();
    await tick();
    expect((await p.view()).messages.at(-2)!.files).toEqual([{ id: a.id, name: "Story 1.mov" }, { id: b.id, name: "Story 2.mov" }]);
  });

  it("takes up to 50 videos in one message", async () => {
    const p = await person("max");
    const ids = await Promise.all(Array.from({ length: 50 }, async (_, i) => (await p.upload(`Clip ${i}.mov`)).id));
    expect((await p.send({ text: "All of them", files: ids, later: true })).status).toBe(202);
    expect((await p.send({ text: "Too many", files: [...ids, ids[0]] })).status).toBe(400);
  });
});

describe("messages sent while a reply is being written", () => {
  it("queue in order: each runs after the one before, with the chat up to its own message", async () => {
    const p = await person("zed");
    expect((await p.send({ text: "First" })).status).toBe(202);
    const first = await p.claim();
    expect((await p.send({ text: "Second" })).status).toBe(202);
    const v = (await (await p.send({ text: "Third" })).json()) as View;
    expect(v.messages.slice(-4).map((m) => [m.text, m.wait?.for])).toEqual([["Second", undefined], ["", "reply"], ["Third", undefined], ["", "reply"]]);
    const next = p.claim();
    expect(await stillWaiting(next)).toBe(true);
    await p.answer(first.id, "Answer one");
    const second = await next;
    expect(second.user).toContain("Answer one");
    expect(second.user).toContain("Second");
    expect(second.user).not.toContain("Third");
    await p.answer(second.id, "Answer two");
    const third = await p.claim();
    expect(third.user).toContain("Answer two");
    await p.answer(third.id, "Answer three");
    expect((await settled(p)).messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(["Answer one", "Answer two", "Answer three"]);
  });

  it("Stop stops the one being written; the queued one runs next. { reply } stops a queued one", async () => {
    const p = await person("ada");
    await p.send({ text: "Long" });
    const running = await p.claim();
    await p.send({ text: "Keep" });
    const v = (await (await p.send({ text: "Drop" })).json()) as View;
    const drop = v.messages.at(-1)!.id;
    expect((await p.stop({ reply: drop })).status).toBe(200);
    expect((await p.view()).messages.at(-1)).toMatchObject({ id: drop, text: "*Stopped.*", status: "done" });
    const next = p.claim();
    expect((await p.stop()).status).toBe(200);
    const keep = await next;
    expect(keep.user).toContain("Keep");
    await p.answer(keep.id, "Kept.");
    await p.answer(running.id, "too late");
  });

  it("a message sent during a scheduled run in the open chat waits for it", async () => {
    const p = await person("bea");
    const conv = await p.view();
    const run = runInChat("bea", { chat: conv.id, task: { id: "t1", name: "Daily" }, prompt: "Daily check", preface: "", fresh: true, route: routeOf("bea", false)!, url: "http://localhost/api/mcp" });
    const scheduled = await p.claim();
    await p.send({ text: "Mine" });
    const next = p.claim();
    expect(await stillWaiting(next)).toBe(true);
    await p.answer(scheduled.id, "Checked.");
    await run;
    const mine = await next;
    expect(mine.user).toContain("Mine");
    await p.answer(mine.id, "Yours.");
  });
});

describe("the attention hook", () => {
  it("is called when a reply ends and when it asks, not for a Stop", async () => {
    const p = await person("cal");
    heard.length = 0;
    await p.send({ text: "Do the thing" });
    const job = await p.claim();
    await p.answer(job.id, "Did   the\nthing.");
    const v = await settled(p);
    expect(heard).toEqual([{ username: "cal", reply: v.messages.at(-1)!.id, chat: v.id, kind: "done", title: "Do the thing", body: "Did the thing.", path: `/?chat=${v.id}`, sentAt: v.messages.at(-2)!.at }]);
    // an Allow / Deny on the Mac
    heard.length = 0;
    await p.send({ text: "Make a file" });
    const asking = await p.claim();
    await p.ask(asking.id, { ask_id: "req-1", tool: "Bash", description: "Create made.txt", reason: "", detail: "touch made.txt" });
    expect(heard).toMatchObject([{ kind: "asks", body: "Needs approval · Run a command: Create made.txt", title: "Do the thing" }]);
    await p.answer(asking.id, "Made.");
    await settled(p);
    heard.length = 0;
    await p.send({ text: "Stop me" });
    await p.claim();
    await p.stop();
    await tick();
    expect(heard).toEqual([]);
  });
});

describe("New chat and an earlier chat while a reply runs or waits", () => {
  it("New chat while a reply is written: the new chat is empty, the reply ends in the earlier one, which says it is working till then", async () => {
    const p = await person("dan");
    await p.send({ text: "Old question" });
    const job = await p.claim();
    const old = (await p.view()).id;
    const v = await p.newChat();
    expect(v.messages).toEqual([]);
    expect(v.id).not.toBe(old);
    expect(v.past[0]).toMatchObject({ id: old, working: true });
    await p.answer(job.id, "Old answer");
    const after = await quiet(p, old);
    expect(after.messages).toEqual([]);
    expect(after.past[0]!.working).toBeUndefined();
    // opening it again shows the finished answer
    const r = await p.open(old);
    expect(r.status).toBe(200);
    expect(((await r.json()) as View).messages.map((m) => [m.text, m.status])).toEqual([["Old question", undefined], ["Old answer", "done"]]);
  });

  it("New chat while a reply waits for its video: the video landing starts it, and it answers in its own chat", async () => {
    const p = await person("eli");
    const clip = await p.upload("Pier.mp4");
    await p.send({ text: "Caption the pier", files: [clip.id] });
    const old = (await p.view()).id;
    expect((await p.newChat()).past[0]).toMatchObject({ id: old, working: true });
    const job = p.claim();
    await clip.part();
    const got = await job;
    expect(got.user).toContain("Caption the pier");
    expect(got.user).toContain(`file id ${clip.id}`);
    await p.answer(got.id, "Pier captioned.");
    expect((await quiet(p, old)).messages).toEqual([]);
    const opened = (await (await p.open(old)).json()) as View;
    expect(opened.messages.at(-2)!.files).toEqual([{ id: clip.id, name: "Pier.mp4" }]);
    expect(opened.messages.at(-1)).toMatchObject({ text: "Pier captioned.", status: "done" });
  });

  it("a reply waiting for its videos holds only its own chat: a message in the new chat is answered meanwhile, and one after it in the old chat still waits", async () => {
    const p = await person("kit");
    const clip = await p.upload("Dock.mp4");
    await p.send({ text: "Edit the dock clip", files: [clip.id] });
    await p.send({ text: "And make it short" });   // same chat, behind the video's reply
    const old = (await p.view()).id;
    await p.newChat();
    const v = (await (await p.send({ text: "What day is it?" })).json()) as View;
    expect(v.messages.at(-1)!.wait).toBeUndefined();   // not held behind the old chat's videos
    const now = await p.claim();
    expect(now.user).toContain("What day is it?");
    expect(now.user).not.toContain("dock");
    await p.answer(now.id, "Tuesday.");
    const next = p.claim();
    expect(await stillWaiting(next)).toBe(true);   // "And make it short" still waits for the video's reply
    await clip.part();
    const first = await next;
    expect(first.user).toContain("Edit the dock clip");
    await p.answer(first.id, "Dock edited.");
    const second = await p.claim();
    expect(second.user).toContain("And make it short");
    expect(second.user).toContain("Dock edited.");
    await p.answer(second.id, "Shortened.");
    const opened = (await (await p.open(old)).json()) as View;
    expect(opened.messages.at(-1)).toMatchObject({ text: "Shortened.", status: "done" });
  });

  it("a queued reply's prompt is its own chat up to its message, whatever chat is open when its turn comes; another chat answers meanwhile", async () => {
    const p = await person("fay");
    await p.send({ text: "Alpha one" });
    const first = await p.claim();
    await p.send({ text: "Alpha two" });
    const alpha = (await p.view()).id;
    await p.newChat();
    // a different chat: not held behind Alpha's replies
    const v = (await (await p.send({ text: "Beta one" })).json()) as View;
    expect(v.messages.map((m) => [m.text, m.wait?.for])).toEqual([["Beta one", undefined], ["", undefined]]);
    const third = await p.claim();
    expect(third.user).toContain("Beta one");
    expect(third.user).not.toContain("Alpha");
    const next = p.claim();
    expect(await stillWaiting(next)).toBe(true);
    await p.answer(first.id, "Answer alpha one");
    const second = await next;
    expect(second.user).toContain("Answer alpha one");
    expect(second.user).toContain("Alpha two");
    expect(second.user).not.toContain("Beta");
    await p.answer(second.id, "Answer alpha two");
    await p.answer(third.id, "Answer beta");
    expect((await settled(p)).messages.map((m) => m.text)).toEqual(["Beta one", "Answer beta"]);
    const opened = (await (await p.open(alpha)).json()) as View;
    expect(opened.messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(["Answer alpha one", "Answer alpha two"]);
  });

  it("Stop reaches a reply in an earlier chat by its id, and a queued one's Stop leaves the running one alone", async () => {
    const p = await person("gus");
    await p.send({ text: "Keep going" });
    const job = await p.claim();
    const queued = ((await (await p.send({ text: "Then this" })).json()) as View).messages.at(-1)!.id;
    const running = (await p.view()).messages.at(-3)!.id;
    const old = (await p.view()).id;
    await p.newChat();
    // the new chat has nothing of its own to stop
    expect((await p.stop()).status).toBe(404);
    expect((await p.stop({ reply: queued })).status).toBe(200);
    expect((await p.view()).past[0]).toMatchObject({ id: old, working: true });
    expect((await p.stop({ reply: running })).status).toBe(200);
    await p.answer(job.id, "too late");
    await quiet(p, old);
    const opened = (await (await p.open(old)).json()) as View;
    expect(opened.messages.filter((m) => m.role === "assistant").map((m) => [m.text, m.status])).toEqual([["*Stopped.*", "done"], ["*Stopped.*", "done"]]);
  });

  it("deleting an earlier chat whose reply runs stops it, drops the one queued there, and the new chat's message goes next", async () => {
    const p = await person("ida");
    await p.send({ text: "Alpha one" });
    const first = await p.claim();
    await p.send({ text: "Alpha two" });
    const alpha = (await p.view()).id;
    await p.newChat();
    await p.send({ text: "Beta one" });
    const next = p.claim();
    const r = await app.request(`/api/assistant/past/${alpha}`, { method: "DELETE", headers: { cookie: p.cookie } });
    expect(r.status).toBe(200);
    expect(((await r.json()) as View).past.map((c) => c.id)).not.toContain(alpha);
    const beta = await next;
    expect(beta.user).toContain("Beta one");
    expect(beta.user).not.toContain("Alpha");
    await p.answer(first.id, "late");
    await p.answer(beta.id, "Answer beta");
    const v = await settled(p);
    expect(v.messages.map((m) => m.text)).toEqual(["Beta one", "Answer beta"]);
    expect(v.past).toEqual([]);
  });

  it("an earlier chat opens while a reply is written in the open one, which then keeps working among the earlier chats", async () => {
    const p = await person("hal");
    await p.send({ text: "Done one" });
    await p.answer((await p.claim()).id, "Fine.");
    const done = (await settled(p)).id;
    await p.newChat();
    await p.send({ text: "Slow one" });
    const job = await p.claim();
    const slow = (await p.view()).id;
    const r = await p.open(done);
    expect(r.status).toBe(200);
    const v = (await r.json()) as View;
    expect(v.id).toBe(done);
    expect(v.past.find((c) => c.id === slow)).toMatchObject({ working: true });
    await p.answer(job.id, "Slow answer.");
    expect((await quiet(p, slow)).messages.map((m) => m.text)).toEqual(["Done one", "Fine."]);
  });
});

// What the iPhone app reads from the server: these stay as they are for a file sent without a path.
describe("the phone's contract", () => {
  it("sendNow, queued messages behind a reply waiting for its video, the join and the routes after it", async () => {
    const p = await person("ola");
    expect((await p.view()).sendNow).toBe(true);
    const clip = await p.upload("Phone.mov");
    expect((await p.send({ text: "One", files: [clip.id] })).status).toBe(202);
    // a 2nd and a 3rd while the first waits for its video: taken, in order, each waiting its turn
    expect((await p.send({ text: "Two" })).status).toBe(202);
    const v = (await (await p.send({ text: "Three" })).json()) as View;
    expect(v.messages.map((m) => [m.text, m.wait?.for])).toEqual([["One", undefined], ["", "videos"], ["Two", undefined], ["", "reply"], ["Three", undefined], ["", "reply"]]);
    const job = p.claim();
    expect((await clip.part()).status).toBe(200);
    const one = await job;
    expect(one.user).toContain("One");
    // the join is done: the parts still list (a tab that closed before /complete goes straight to it), /complete answers with the file
    expect((await app.request(`/api/assistant/files/${clip.id}/parts`, { headers: { cookie: p.cookie } })).status).toBe(200);
    const again = await clip.part();
    // a part sent again after the join is taken as landed: the file is whole
    expect(again.status).toBe(200);
    const done = await clip.complete();
    expect(done.status).toBe(200);
    expect(((await done.json()) as { id: string }).id).toBe(clip.id);
    // a thinking reply with no wait is the one being written
    const now = await p.view();
    expect(now.messages[1]).toMatchObject({ status: "thinking" });
    expect(now.messages[1]!.wait).toBeUndefined();
    await p.answer(one.id, "Did one.");
    const two = await p.claim();
    expect(two.user).toContain("Two");
    await p.answer(two.id, "Did two.");
    const three = await p.claim();
    expect(three.user).toContain("Three");
    await p.answer(three.id, "Did three.");
    expect((await settled(p)).messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(["Did one.", "Did two.", "Did three."]);
  });
});

describe("a video dropped in the Mac app goes as its path", () => {
  it("nothing uploads: the reply starts at once and is told where the video is", async () => {
    const p = await person("pia");
    const r = await p.send({ text: "Edit these", localFiles: ["/Users/tiny/Movies/walkthru-1.mp4"] });
    expect(r.status).toBe(202);
    const v = (await r.json()) as View;
    expect(v.messages.at(-2)).toMatchObject({ text: "Edit these", localFiles: ["/Users/tiny/Movies/walkthru-1.mp4"] });
    expect(v.messages.at(-2)!.files).toBeUndefined();
    expect(v.messages.at(-1)!.wait).toBeUndefined();
    const job = await p.claim();
    expect(job.user).toContain(`The user dropped a file from their computer: "/Users/tiny/Movies/walkthru-1.mp4" (its path there).`);
    await p.answer(job.id, "On it.");
    expect(existsSync(path.join(process.env.DATA_DIR!, "assistant", "files", "pia"))).toBe(false);
  });

  it("use_file with its path on a server elsewhere asks the dock to send that one file; the reply carries on once it lands", async () => {
    const p = await person("rae");
    await p.send({ text: "Put it in Review", localFiles: ["/Users/tiny/Movies/walkthru-2.mp4"], context: { path: "/", mac: true } });
    const job = await p.claim();
    const asked = JSON.parse((await tool(job.mcp.token, "use_file", { path: "/Users/tiny/Movies/walkthru-2.mp4", to: "review" })).text) as { sending: string; note: string };
    expect(asked.sending).toBe("walkthru-2.mp4");
    expect(asked.note).toContain("end your reply");
    // asked twice: one send
    await tool(job.mcp.token, "use_file", { path: "/Users/tiny/Movies/walkthru-2.mp4", to: "review" });
    await p.answer(job.id, "Sending it to Review first.");
    let v = await p.view();
    const sendReply = v.messages.at(-1)!;
    expect(v.messages.filter((m) => m.send)).toHaveLength(1);
    expect(sendReply).toMatchObject({ status: "thinking", send: { path: "/Users/tiny/Movies/walkthru-2.mp4", name: "walkthru-2.mp4", to: "Review" }, wait: { for: "videos", text: `Sending "walkthru-2.mp4" to Review` } });
    // the dock uploads that file and names its upload; the last part starts the reply
    const clip = await p.upload("walkthru-2.mp4");
    const named = await app.request(`/api/assistant/sends/${sendReply.id}`, { method: "POST", ...json({ id: clip.id }, { cookie: p.cookie }) });
    expect(named.status).toBe(200);
    const next = p.claim();
    expect(await stillWaiting(next)).toBe(true);
    await clip.part();
    const carry = await next;
    expect(carry.user).toContain(`"walkthru-2.mp4" is on this server now, file id ${clip.id}: carry on, use_file with it to review`);
    expect(carry.user).not.toContain(`The user dropped a file from their computer:`);
    expect(carry.user).toContain("Put it in Review");
    const used = JSON.parse((await tool(carry.mcp.token, "use_file", { file: clip.id, to: "review" })).text) as { href: string };
    expect(used.href).toMatch(/^\/review\//);
    await p.answer(carry.id, "In Review.");
    v = await settled(p);
    expect(v.messages.at(-1)).toMatchObject({ id: sendReply.id, text: "In Review.", status: "done" });
  });

  it("use_file with path rejects remote browsers and scheduled runs instead of stalling conv.held", async () => {
    const p = await person("rem");
    // remote browser: no context.mac
    await p.send({ text: "Put it in Review", context: { path: "/" } });
    const job = await p.claim();
    const res = await tool(job.mcp.token, "use_file", { path: "/Users/tiny/Movies/remote.mp4", to: "review" });
    expect(res.error).toBe(true);
    expect(res.text).toContain("Mac app");
    await p.answer(job.id, "Open the Mac app.");
    expect((await settled(p)).messages.filter((m) => m.send)).toHaveLength(0);

    // scheduled (unattended) turn
    const conv = await p.view();
    const run = runInChat("rem", { chat: conv.id, task: { id: "t-send", name: "Nightly" }, prompt: "Send file", preface: "", fresh: true, route: routeOf("rem", false)!, url: "http://localhost/api/mcp" });
    const sched = await p.claim();
    const schedRes = await tool(sched.mcp.token, "use_file", { path: "/Users/tiny/Movies/nightly.mp4", to: "review" });
    expect(schedRes.error).toBe(true);
    expect(schedRes.text).toContain("scheduled run");
    await p.answer(sched.id, "Skipped.");
    await run;
  });

  it("use_file with path validates version_of and preserves name and version_of across Held into the resume prompt", async () => {
    const p = await person("ver");
    // first create a real Review video so version_of resolves
    const seed = await p.upload("Base.mp4");
    await seed.part();
    await seed.complete();
    await p.send({ text: "Upload v2", context: { path: "/", mac: true } });
    const job = await p.claim();
    const first = JSON.parse((await tool(job.mcp.token, "use_file", { file: seed.id, to: "review", name: "Demo" })).text) as { id: string };
    // invalid combination fails fast before queuing a send
    const bad = await tool(job.mcp.token, "use_file", { path: "/Users/tiny/Movies/v2.mp4", to: "notes", version_of: first.id });
    expect(bad.error).toBe(true);
    expect(bad.text).toContain("version_of goes with to: review");

    const asked = JSON.parse((await tool(job.mcp.token, "use_file", { path: "/Users/tiny/Movies/v2.mp4", to: "review", name: "Demo v2", version_of: first.id })).text) as { sending: string };
    expect(asked.sending).toBe("v2.mp4");
    await p.answer(job.id, "Sending v2.");
    const reply = (await p.view()).messages.at(-1)!;
    const clip = await p.upload("v2.mp4");
    expect((await app.request(`/api/assistant/sends/${reply.id}`, { method: "POST", ...json({ id: clip.id }, { cookie: p.cookie }) })).status).toBe(200);
    const next = p.claim();
    await clip.part();
    const carry = await next;
    expect(carry.user).toContain(`name: "Demo v2"`);
    expect(carry.user).toContain(`version_of: "${first.id}"`);
    await p.answer(carry.id, "Uploaded v2.");
  });

  it("a Media Library send with sound files the Mac-added clip into Music and tags it as source='ai', without repeating the dropped-file note", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { ensureLibrary } = await import("./library/access");
    const { libraryDb } = await import("./library/db");
    const p = await person("mel");
    const libId = await ensureLibrary("mel");
    libraryDb().prepare(`UPDATE libraries SET settings = '{"upload":"proxies","setupAt":"2026-12-01T00:00:00Z"}' WHERE id = ?`).run(libId);
    mkdirSync(path.join(process.env.DATA_DIR!, "storage"), { recursive: true });
    writeFileSync(path.join(process.env.DATA_DIR!, "storage", "mel.json"), JSON.stringify({ schemaVersion: 3, folders: [{ id: "f1", role: "footage", name: "Media", origin: { host: "this-computer", path: "/Volumes/Work/Media" }, make: true, createdAt: 0, reach: {} }] }));
    const now = Date.now();
    libraryDb().prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, 'audio', ?, 'ver_song', 'mel', ?)").run("ast_song", libId, "cafe bday.wav", now);
    // simulate auto-filing putting a short song into Sound effects before POST /sends/:reply applies the user's sound="music"
    libraryDb().prepare("INSERT INTO collections (id, library_id, parent_id, name, kind, created_at, created_by) VALUES ('col_sfx', ?, NULL, 'Sound effects', 'manual', ?, 'mel')").run(libId, now);
    libraryDb().prepare("INSERT INTO collection_items (collection_id, asset_id, position, added_by) VALUES ('col_sfx', 'ast_song', 1, 'mel')").run();
    libraryDb().prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES ('ast_song', 'sound effect', 'ai')").run();
    await p.send({ text: "Add this song to music", localFiles: ["/Users/tiny/Downloads/cafe bday.wav"], context: { path: "/", mac: true } });
    const job = await p.claim();
    await tool(job.mcp.token, "use_file", { path: "/Users/tiny/Downloads/cafe bday.wav", to: "library", sound: "music" });
    await p.answer(job.id, "Adding to Music.");
    const reply = (await p.view()).messages.at(-1)!;
    const next = p.claim();
    const res = await app.request(`/api/assistant/sends/${reply.id}`, { method: "POST", ...json({ added: "ast_song" }, { cookie: p.cookie }) });
    expect(res.status).toBe(200);
    const carry = await next;
    expect(carry.user).toContain(`"cafe bday.wav" is in the Media Library now (in Music), read where it is on the user's computer (version_id ver_song)`);
    expect(carry.user).not.toContain(`The user dropped a file from their computer:`);
    const folders = libraryDb()
      .prepare("SELECT c.name FROM collection_items ci JOIN collections c ON c.id = ci.collection_id WHERE ci.asset_id = ?")
      .all("ast_song") as { name: string }[];
    const tags = libraryDb().prepare("SELECT tag, source FROM asset_tags WHERE asset_id = ?").all("ast_song") as { tag: string; source: string }[];
    expect(folders.map((f) => f.name)).toEqual(["Music"]);
    expect(tags).toEqual([{ tag: "music", source: "ai" }]);
    await p.answer(carry.id, "Added to Music.");
  });

  it("a send answered with an error ends the reply with that reason (mid-upload after { id } too); one the AI can fix is handed back to it, once", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { ensureLibrary } = await import("./library/access");
    const { libraryDb } = await import("./library/db");
    const p = await person("ned");
    const libId = await ensureLibrary("ned");
    libraryDb().prepare(`UPDATE libraries SET settings = '{"upload":"proxies","setupAt":"2026-12-01T00:00:00Z"}' WHERE id = ?`).run(libId);
    mkdirSync(path.join(process.env.DATA_DIR!, "storage"), { recursive: true });
    writeFileSync(path.join(process.env.DATA_DIR!, "storage", "ned.json"), JSON.stringify({ schemaVersion: 3, folders: [{ id: "f1", role: "footage", name: "Media", origin: { host: "this-computer", path: "/Volumes/Work/Media" }, make: true, createdAt: 0, reach: {} }] }));
    await p.send({ text: "Add to library", localFiles: ["/Users/tiny/Downloads/clip.mov"], context: { path: "/", mac: true } });
    const job = await p.claim();
    await tool(job.mcp.token, "use_file", { path: "/Users/tiny/Downloads/clip.mov", to: "library" });
    await p.answer(job.id, "Adding it.");
    const reply = (await p.view()).messages.at(-1)!;
    // one the chat marks fixable: the AI carries on with why, so it can copy the file somewhere the Mac reads and send again
    const next = p.claim();
    const res = await app.request(`/api/assistant/sends/${reply.id}`, { method: "POST", ...json({ error: "This Mac cannot read that file", fixable: true }, { cookie: p.cookie }) });
    expect(res.status).toBe(200);
    const carry = await next;
    expect(carry.user).toContain(`"clip.mov": This Mac cannot read that file`);
    expect(carry.user).toContain("copy it into one of them");
    // the reason stays on the reply, whatever becomes of the AI's turn
    expect((await p.view()).messages.find((x) => x.id === reply.id)).toMatchObject({ status: "thinking", steps: [`"clip.mov": This Mac cannot read that file`] });
    // the hand-back is saved with the chat, so a restart can't give the same reply a second go
    const saved = JSON.parse(readFileSync(path.join(process.env.DATA_DIR!, "assistant", "ned.json"), "utf-8")) as { resent?: string[] };
    expect(saved.resent).toEqual([reply.id]);
    expect((await app.request(`/api/assistant/sends/${reply.id}`, { method: "POST", ...json({ gone: true }, { cookie: p.cookie }) })).status).toBe(404);
    // its own send failing again ends it with the error: no going round
    await tool(carry.mcp.token, "use_file", { path: "/Volumes/Work/Media/clip.mov", to: "library" });
    await p.answer(carry.id, "Trying again.");
    const again = (await p.view()).messages.at(-1)!;
    const res2 = await app.request(`/api/assistant/sends/${again.id}`, { method: "POST", ...json({ error: "Still unreadable", fixable: true }, { cookie: p.cookie }) });
    expect(((await res2.json()) as View).messages.at(-1)).toMatchObject({ status: "error", text: "Still unreadable" });

    // mid-upload failure after { id } was posted still settles conv.held cleanly
    await p.send({ text: "Send to review", localFiles: ["/Users/tiny/Downloads/big.mov"], context: { path: "/", mac: true } });
    const job2 = await p.claim();
    await tool(job2.mcp.token, "use_file", { path: "/Users/tiny/Downloads/big.mov", to: "review" });
    await p.answer(job2.id, "Sending.");
    const reply2 = (await p.view()).messages.at(-1)!;
    const up = await p.upload("big.mov");
    expect((await app.request(`/api/assistant/sends/${reply2.id}`, { method: "POST", ...json({ id: up.id }, { cookie: p.cookie }) })).status).toBe(200);
    // not one the AI can fix: it ends there, in the error
    const fail = await app.request(`/api/assistant/sends/${reply2.id}`, { method: "POST", ...json({ error: "Disk disconnected" }, { cookie: p.cookie }) });
    expect(fail.status).toBe(200);
    expect(((await fail.json()) as View).messages.at(-1)).toMatchObject({ status: "error", text: "Disk disconnected" });
  });

  it("a send answered as read where it is takes only a Media Library send of a clip of this account's", async () => {
    const p = await person("ula");
    await p.send({ text: "Captions please", localFiles: ["/Volumes/Card/flip.mov"], context: { path: "/", mac: true } });
    const job = await p.claim();
    await tool(job.mcp.token, "use_file", { path: "/Volumes/Card/flip.mov", to: "captions" });
    await p.answer(job.id, "Sending it first.");
    const reply = (await p.view()).messages.at(-1)!;
    // not a Media Library send, and no such clip: refused, and the send still waits for its file
    expect((await app.request(`/api/assistant/sends/${reply.id}`, { method: "POST", ...json({ added: "v_nobody" }, { cookie: p.cookie }) })).status).toBe(400);
    expect((await app.request(`/api/assistant/sends/${reply.id}`, { method: "POST", ...json({ gone: true }, { cookie: p.cookie }) })).status).toBe(200);
  });

  it("a send whose file isn't in the window any more says in one line to drop it again", async () => {
    const p = await person("sid");
    await p.send({ text: "Captions please", localFiles: ["/Users/tiny/Movies/old.mov"], context: { path: "/", mac: true } });
    const job = await p.claim();
    await tool(job.mcp.token, "use_file", { path: "/Users/tiny/Movies/old.mov", to: "captions" });
    await p.answer(job.id, "Sending it first.");
    const reply = (await p.view()).messages.at(-1)!;
    const r = await app.request(`/api/assistant/sends/${reply.id}`, { method: "POST", ...json({ gone: true }, { cookie: p.cookie }) });
    expect(((await r.json()) as View).messages.at(-1)).toMatchObject({ status: "done", text: `"old.mov" was not sent (the page was reloaded): drop it in the chat again.` });
    // nothing waits any more
    expect((await app.request(`/api/assistant/sends/${reply.id}`, { method: "POST", ...json({ gone: true }, { cookie: p.cookie }) })).status).toBe(404);
  });

  it("multiple use_file(path) calls in one turn settle into one resumed reply (or one merged error when all fail; one resumed turn when the AI can fix any of them)", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { ensureLibrary } = await import("./library/access");
    const { libraryDb } = await import("./library/db");
    const p = await person("sfx");
    const libId = await ensureLibrary("sfx");
    libraryDb().prepare(`UPDATE libraries SET settings = '{"upload":"proxies","setupAt":"2026-12-01T00:00:00Z"}' WHERE id = ?`).run(libId);
    mkdirSync(path.join(process.env.DATA_DIR!, "storage"), { recursive: true });
    writeFileSync(path.join(process.env.DATA_DIR!, "storage", "sfx.json"), JSON.stringify({ schemaVersion: 3, folders: [{ id: "f1", role: "footage", name: "Media", origin: { host: "this-computer", path: "/Volumes/Work/Media" }, make: true, createdAt: 0, reach: {} }] }));
    const now = Date.now();
    libraryDb().prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, 'audio', ?, 'ver_w', 'sfx', ?)").run("ast_w", libId, "whoosh.wav", now);
    libraryDb().prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, 'audio', ?, 'ver_p', 'sfx', ?)").run("ast_p", libId, "pop.wav", now);

    // 1) All succeed: waits for every sibling, collapses into ONE resumed turn carrying all version_ids
    await p.send({ text: "Add both sounds", context: { path: "/", mac: true } });
    const job1 = await p.claim();
    await tool(job1.mcp.token, "use_file", { path: "/tmp/sfx/whoosh.wav", to: "library", sound: "effect" });
    await tool(job1.mcp.token, "use_file", { path: "/tmp/sfx/pop.wav", to: "library", sound: "effect" });
    await p.answer(job1.id, "Sending both sounds.");
    const sends1 = (await p.view()).messages.filter((m) => m.status === "thinking" && m.send);
    expect(sends1).toHaveLength(2);
    const next1 = p.claim();
    expect((await app.request(`/api/assistant/sends/${sends1[0]!.id}`, { method: "POST", ...json({ added: "ast_w" }, { cookie: p.cookie }) })).status).toBe(200);
    expect(await stillWaiting(next1)).toBe(true);
    expect((await app.request(`/api/assistant/sends/${sends1[1]!.id}`, { method: "POST", ...json({ added: "ast_p" }, { cookie: p.cookie }) })).status).toBe(200);
    const carry1 = await next1;
    expect(carry1.user).toContain(`"whoosh.wav" is in the Media Library now (in Sound effects)`);
    expect(carry1.user).toContain(`version_id ver_w`);
    expect(carry1.user).toContain(`"pop.wav" is in the Media Library now (in Sound effects)`);
    expect(carry1.user).toContain(`version_id ver_p`);
    await p.answer(carry1.id, "Placed both sounds.");
    const after1 = await settled(p);
    expect(after1.messages.filter((m) => m.text === "Placed both sounds.")).toHaveLength(1);
    expect(after1.messages.filter((m) => m.status === "error")).toHaveLength(0);

    // 2) Partial failure: surviving sibling resumes once and reports the failed file to the AI (no orphan red bubble)
    await p.send({ text: "Add two more", context: { path: "/", mac: true } });
    const job2 = await p.claim();
    await tool(job2.mcp.token, "use_file", { path: "/tmp/sfx/whoosh2.wav", to: "library", sound: "effect" });
    await tool(job2.mcp.token, "use_file", { path: "/tmp/sfx/missing.wav", to: "library", sound: "effect" });
    await p.answer(job2.id, "Sending two more.");
    const sends2 = (await p.view()).messages.filter((m) => m.status === "thinking" && m.send);
    expect(sends2).toHaveLength(2);
    const next2 = p.claim();
    expect((await app.request(`/api/assistant/sends/${sends2[0]!.id}`, { method: "POST", ...json({ added: "ast_w" }, { cookie: p.cookie }) })).status).toBe(200);
    expect(await stillWaiting(next2)).toBe(true);
    expect((await app.request(`/api/assistant/sends/${sends2[1]!.id}`, { method: "POST", ...json({ error: `Could not send "missing.wav": not found` }, { cookie: p.cookie }) })).status).toBe(200);
    const carry2 = await next2;
    expect(carry2.user).toContain(`version_id ver_w`);
    expect(carry2.user).toContain(`Could not send "missing.wav": not found`);
    await p.answer(carry2.id, "Used whoosh2; missing.wav failed.");
    expect((await settled(p)).messages.filter((m) => m.status === "error")).toHaveLength(0);

    // 3) All fail, the first in a way the AI can fix: ONE resumed turn carries every file's error, so it can fix and resend
    await p.send({ text: "Add three bad files", context: { path: "/", mac: true } });
    const job3 = await p.claim();
    await tool(job3.mcp.token, "use_file", { path: "/tmp/sfx/a.wav", to: "library", sound: "effect" });
    await tool(job3.mcp.token, "use_file", { path: "/tmp/sfx/b.wav", to: "library", sound: "effect" });
    await tool(job3.mcp.token, "use_file", { path: "/tmp/sfx/c.wav", to: "library", sound: "effect" });
    await p.answer(job3.id, "Sending three.");
    const sends3 = (await p.view()).messages.filter((m) => m.status === "thinking" && m.send);
    expect(sends3).toHaveLength(3);
    const next3 = p.claim();
    expect((await app.request(`/api/assistant/sends/${sends3[0]!.id}`, { method: "POST", ...json({ error: "denied", fixable: true }, { cookie: p.cookie }) })).status).toBe(200);
    expect((await app.request(`/api/assistant/sends/${sends3[1]!.id}`, { method: "POST", ...json({ error: "denied" }, { cookie: p.cookie }) })).status).toBe(200);
    const lastFail = await app.request(`/api/assistant/sends/${sends3[2]!.id}`, { method: "POST", ...json({ error: "denied" }, { cookie: p.cookie }) });
    expect(lastFail.status).toBe(200);
    const carry3 = await next3;
    expect(carry3.user).toContain(`- "a.wav": denied\n- "b.wav": denied\n- "c.wav": denied`);
    expect(carry3.user).toContain("Fix what you can and send again");
    await p.answer(carry3.id, "None of the three could be read.");
    expect((await settled(p)).messages.filter((m) => m.status === "error")).toHaveLength(0);

    // 3b) All fail and the AI can fix none: ONE red error with a line per file (not one bubble per file)
    await p.send({ text: "Add two bad files", context: { path: "/", mac: true } });
    const job3b = await p.claim();
    await tool(job3b.mcp.token, "use_file", { path: "/tmp/sfx/d.wav", to: "library", sound: "effect" });
    await tool(job3b.mcp.token, "use_file", { path: "/tmp/sfx/e.wav", to: "library", sound: "effect" });
    await p.answer(job3b.id, "Sending two.");
    const sends3b = (await p.view()).messages.filter((m) => m.status === "thinking" && m.send);
    expect(sends3b).toHaveLength(2);
    expect((await app.request(`/api/assistant/sends/${sends3b[0]!.id}`, { method: "POST", ...json({ error: "denied" }, { cookie: p.cookie }) })).status).toBe(200);
    const lastFail3b = await app.request(`/api/assistant/sends/${sends3b[1]!.id}`, { method: "POST", ...json({ error: "denied" }, { cookie: p.cookie }) });
    const errs = ((await lastFail3b.json()) as View).messages.filter((m) => m.status === "error");
    expect(errs).toHaveLength(1);
    expect(errs[0]!.text).toBe(`"d.wav": denied\n"e.wav": denied`);

    // 4) Cancelling one sibling while another is ready folds cancellation into the surviving turn (no dangling *Stopped.* below it)
    await p.send({ text: "Add two and cancel second", context: { path: "/", mac: true } });
    const job4 = await p.claim();
    await tool(job4.mcp.token, "use_file", { path: "/tmp/sfx/keep.wav", to: "library", sound: "effect" });
    await tool(job4.mcp.token, "use_file", { path: "/tmp/sfx/drop.wav", to: "library", sound: "effect" });
    await p.answer(job4.id, "Sending two.");
    const sends4 = (await p.view()).messages.filter((m) => m.status === "thinking" && m.send);
    expect(sends4).toHaveLength(2);
    const next4 = p.claim();
    expect((await app.request(`/api/assistant/sends/${sends4[0]!.id}`, { method: "POST", ...json({ added: "ast_w" }, { cookie: p.cookie }) })).status).toBe(200);
    expect(await stillWaiting(next4)).toBe(true);
    expect((await app.request("/api/assistant/stop", { method: "POST", ...json({ reply: sends4[1]!.id }, { cookie: p.cookie }) })).status).toBe(200);
    const carry4 = await next4;
    expect(carry4.user).toContain(`version_id ver_w`);
    expect(carry4.user).toContain(`"drop.wav" was cancelled by the user.`);
    // a cancelled file is never one to fix and send again
    expect(carry4.user).not.toContain("send again");
    await p.answer(carry4.id, "Used keep.wav only.");
    const after4 = await settled(p);
    expect(after4.messages.some((m) => m.text === "*Stopped.*")).toBe(false);
    expect(after4.messages.at(-1)?.text).toBe("Used keep.wav only.");
  });
});

describe("an upload's X and Stop delete the server copy; nobody's upload stays", () => {
  const partsOf = (p: { cookie: string }, id: string) => app.request(`/api/assistant/files/${id}/parts`, { headers: { cookie: p.cookie } });
  const del = (p: { cookie: string }, id: string) => app.request(`/api/assistant/files/${id}`, { method: "DELETE", headers: { cookie: p.cookie } });

  it("DELETE removes the account's own upload, in progress or finished; anyone else's or a bad id is not found", async () => {
    const p = await person("tia2");
    const other = await person("ugo2");
    const going = await p.upload("Going.mp4");
    expect((await partsOf(p, going.id)).status).toBe(200);
    expect((await del(other, going.id)).status).toBe(404);
    expect((await del(p, going.id)).status).toBe(200);
    expect((await partsOf(p, going.id)).status).toBe(404);
    expect((await del(p, going.id)).status).toBe(404);
    const done = await p.upload("Done.mp4");
    await done.part();
    await done.complete();
    expect((await del(p, done.id)).status).toBe(200);
    expect(existsSync(path.join(process.env.DATA_DIR!, "assistant", "files", "tia2", done.id))).toBe(false);
    expect((await del(p, "../ugo2")).status).toBe(404);
  });

  it("Stop on a reply waiting for its video deletes the video's server copy", async () => {
    const p = await person("vic");
    const clip = await p.upload("Stopped.mp4");
    await p.send({ text: "Never mind", files: [clip.id] });
    expect((await p.stop()).status).toBe(200);
    let st = (await partsOf(p, clip.id)).status;
    for (let i = 0; i < 50 && st !== 404; i++) st = (await tick(), (await partsOf(p, clip.id)).status);
    expect(st).toBe(404);
  });

  it("the sweep removes an upload with no part for an hour, and keeps a fresh one, a finished one and one a waiting message names", async () => {
    const p = await person("wyn");
    const [old, fresh, done, phone] = [await p.upload("Old.mp4"), await p.upload("Fresh.mp4"), await p.upload("Done.mp4"), await p.upload("Pocket.mov")];
    await done.part();
    await done.complete();
    // a phone put away mid-upload: its message waits for the video
    await p.send({ text: "Caption this", files: [phone.id] });
    const dir = (id: string) => path.join(process.env.DATA_DIR!, "assistant", "files", "wyn", id);
    const ago = new Date(Date.now() - ORPHAN_MS - 60_000);
    for (const id of [old.id, phone.id]) utimesSync(path.join(dir(id), "parts"), ago, ago);
    utimesSync(dir(done.id), ago, ago);
    await sweep("wyn");
    expect(existsSync(dir(old.id))).toBe(false);
    expect(existsSync(dir(fresh.id))).toBe(true);
    expect(existsSync(dir(done.id))).toBe(true);
    expect(existsSync(dir(phone.id))).toBe(true);
    // the phone comes back: its last part lands and the message is answered
    const job = p.claim();
    expect((await phone.part()).status).toBe(200);
    const got = await job;
    expect(got.user).toContain(`file id ${phone.id}`);
    await p.answer(got.id, "Captioned.");
  });
});

describe("a dropped file's type", () => {
  it("is a footage type, never the page type an upload named (it is served under it later)", async () => {
    const p = await person("mimetest");
    const up = await p.upload("Clip.mp4", 4096, "text/html");
    await up.part();
    const done = (await (await up.complete()).json()) as { mime: string };
    expect(done.mime).toBe("video/mp4");
  });
});

describe("headless: the user's own AI sends a file with upload_file", () => {
  it("gets a command that PUTs the parts to a link; the file id then works in use_file", async () => {
    const p = await person("sol");
    const key = newApiKey(p.user, "full");
    const size = 1000;
    const out = await tool(key, "upload_file", { path: "/Users/tiny/Movies/it's.mov", size });
    const { file, command } = JSON.parse(out.text) as { file: string; command: string };
    expect(command).toContain(`dd if='/Users/tiny/Movies/it'\\''s.mov'`);
    const link = /(\/api\/upload\/ctu_[\w.-]+)\//.exec(command)![1]!;
    const put = (n: number, bytes: number, at = link) => app.request(`${at}/${n}`, { method: "PUT", headers: { "content-length": String(bytes), "content-type": "application/octet-stream" }, body: Buffer.alloc(bytes, 1) });
    expect((await put(1, 10)).status).toBe(400); // a part's length is checked
    expect((await put(1, size, "/api/upload/ctu_nope")).status).toBe(404);
    expect((await put(1, size)).status).toBe(200);
    // the last part joined it: use_file takes it at once, on the key too
    const used = await tool(key, "use_file", { file, to: "review" });
    expect(used.error).toBe(false);
    expect(JSON.parse(used.text).href).toMatch(/^\/review\//);
  });
});

describe("which project a message is for", () => {
  it("says nothing with no project, then names the chat's own: the app's pick changes a new chat's, not this one's", async () => {
    const p = await person("ann");
    await p.send({ text: "Hi" });
    const none = await p.claim();
    expect(none.user).not.toContain("current workspace");
    await p.answer(none.id, "Hello.");
    await settled(p);
    const made = async (name: string) => ((await (await app.request("/api/workshop/projects", { method: "POST", ...json({ name }, { cookie: p.cookie }) })).json()) as { id: string }).id;
    const first = await made("Tiny Acrobatics");
    await made("Tiny   Acrobatics\nshop");
    await p.send({ text: "What next?" });
    const old = await p.claim();
    // a chat from before the account had a workspace is the first brand's, as the list files it, not the one the
    // window that sends to it has open (the newest, picked when it was made)
    expect(old.user).toContain(`The user's current workspace is "Tiny Acrobatics" (id ${first})`);
    await p.answer(old.id, "A plan.");
    await settled(p);
    await p.newChat();
    await p.send({ text: "What next?" });
    const shop = await p.claim();
    // a new chat's is the one picked in the app; its name is told on one line
    expect(shop.user).toContain(`The user's current workspace is "Tiny Acrobatics shop"`);
    await p.answer(shop.id, "A reel.");
    await settled(p);
    await app.request("/api/workshop/workspace", { method: "PATCH", ...json({ currentProjectId: first }, { cookie: p.cookie }) });
    await p.send({ text: "And here?" });
    const back = await p.claim();
    // the chat keeps the workspace its first message with one set
    expect(back.user).toContain(`The user's current workspace is "Tiny Acrobatics shop"`);
    expect(back.user).not.toContain(`(id ${first})`);
    await p.answer(back.id, "A carousel.");
  });

  it("a reply that waited is told the workspace's instructions as they are when it starts, not as they were when its message was sent", async () => {
    const p = await person("cora");
    const { id } = (await (await app.request("/api/workshop/projects", { method: "POST", ...json({ name: "Tiny Acrobatics" }, { cookie: p.cookie }) })).json()) as { id: string };
    const systemOf = (job: { id: string }) => (job as unknown as { system: string }).system;
    await p.send({ text: "One" });
    const one = await p.claim();
    expect(one.user).toContain("Workspace: Tiny Acrobatics");
    expect(one.user).not.toContain("Never show faces");
    // sent while the first reply is being written, so it waits; the instructions change before it starts
    await p.send({ text: "Two" });
    expect((await app.request(`/api/workshop/projects/${id}`, { method: "PATCH", ...json({ notes: "Never show faces." }, { cookie: p.cookie }) })).status).toBe(200);
    await p.answer(one.id, "Done.");
    const two = await p.claim();
    expect(two.user).toContain("Instructions:\nNever show faces.");
    expect(systemOf(two)).toBe(systemOf(one));
    await p.answer(two.id, "Done.");
    await settled(p);
    // nothing of it is kept with the chat: the next reply reads it again
    expect(readFileSync(path.join(process.env.DATA_DIR!, "assistant", "cora.json"), "utf-8")).not.toContain("Never show faces");
  });
});

describe("does the dropped footage belong here?", () => {
  it("asks only with footage, names the open project, and Don't ask again under that offer turns it off", async () => {
    const p = await person("tom");
    await app.request("/api/workshop/projects", { method: "POST", ...json({ name: "Paper grabbers" }, { cookie: p.cookie }) });
    await p.send({ text: "Hi" });
    const plain = await p.claim();
    expect(plain.user).not.toContain("The workspace open in the app");
    // every message says which project is open, with its id for the tools
    expect(plain.user).toMatch(/The user's current workspace is "Paper grabbers" \(id [0-9a-f-]{36}\)\./);
    await p.answer(plain.id, "Hello.");
    await settled(p);
    const clip = await p.upload("app-walkthrough.mp4");
    await clip.part();
    await p.send({ text: "Edit this", files: [clip.id] });
    const asks = await p.claim();
    expect(asks.user).toContain(`The workspace open in the app is "Paper grabbers"`);
    // named once: the question says which project it is
    expect(asks.user).not.toContain("The user's current workspace is");
    expect(asks.user).toContain(`"Keep it in Paper grabbers"`);
    await tool(asks.mcp.token, "offer_choices", { choices: ["New workspace", "Keep it in Paper grabbers", "Don't ask again"] });
    await p.answer(asks.id, "This looks like an app walkthrough, not Paper grabbers.");
    await settled(p);
    await p.send({ text: "Don't ask again" });
    const off = await p.claim();
    expect(readWorkPrefs("tom").askFit).toBe(false);
    expect(off.user).toContain("That answer turned the question off");
    await p.answer(off.id, "Ok, I won't ask.");
    await settled(p);
    await p.send({ text: "And this one", files: [clip.id] });
    const quiet = await p.claim();
    expect(quiet.user).not.toContain("The workspace open in the app");
    expect(quiet.user).toContain(`The user's current workspace is "Paper grabbers"`);
    await p.answer(quiet.id, "Ok.");
    await settled(p);
    // the same words with no such offer above them change nothing
    await app.request("/api/work-prefs", { method: "PUT", ...json({ askFit: true }, { cookie: p.cookie }) });
    await p.send({ text: "Don't ask again" });
    await p.answer((await p.claim()).id, "?");
    expect(readWorkPrefs("tom").askFit).toBe(true);
  });
});
