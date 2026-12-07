import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "../../contracts/assistant";
import type { EditMeta } from "./store";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-ended-"));
process.env.APP_SECRET = "editor-ended-secret";
process.env.PUBLIC_ORIGIN = "https://tiny.example";

// one made-up tool whose work card is one version's cut card (cut:<editId>:<variant>), as the editor's tools make them
const { MODULES } = await import("../mcp-tools");
MODULES.push({
  defs: [{ name: "tiny_cut", description: "Starts one version's tiny work.", inputSchema: { type: "object", properties: { id: { type: "string" }, variant: { type: "string" }, resume: { type: "string" } } } }],
  handlers: { tiny_cut: async (a) => ({ id: a.id }) },
  work: (name, a) =>
    name === "tiny_cut"
      ? { card: { id: `cut:${a.id}:${a.variant}`, kind: "edit" as const, title: "Tiny edit", href: `/editor/${a.id}`, status: "running" as const, ...(a.resume ? { resume: String(a.resume) } : {}) } }
      : null,
});

const { createUser } = await import("../users");
const app = (await import("../boot")).default;
const { pairDevice } = await import("../lib/devices");
const { saveSettings } = await import("../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../contracts/providers");
const { newEditChat, sweepWork, workEnded } = await import("../assistant");
const { libraryDb } = await import("../library/db");
const { enqueueJob, MAX_ATTEMPTS } = await import("../library/jobs");
const { editStopped, runEnded } = await import("./ended");
const { releaseQuietDevices } = await import("./engine");
const { readEdit, saveEdit } = await import("./store");
const { CARDS_DRAW_KIND } = await import("../../contracts/devices");
const { randomUUID } = await import("node:crypto");
import type { JobRow } from "../library/jobs";

createUser("rita", "password1");
const mac = pairDevice("rita", "Rita's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "rita");

createUser("sam", "password1");
const samMac = pairDevice("sam", "Sam's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: samMac.device.id }] }, "sam");

const cookieOf = async (username: string) => {
  const r = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  return r.headers.get("set-cookie")!.split(";")[0]!;
};
const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const claimFor = async (token: string) => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${token}` }) })).json()) as { id: string; user?: string; mcp: { token: string } };
const claim = () => claimFor(mac.token);
const finishFor = (token: string, id: string, text = "Done.") => app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text }, { authorization: `Bearer ${token}` }) });
const finish = (id: string, text = "Done.") => finishFor(mac.token, id, text);
const messagesOf = async (cookie: string): Promise<AssistantMessage[]> => ((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: AssistantMessage[] }).messages;
/** The person writes; the turn is claimed by the Mac, whose token is the reply's own. */
const sent = async (cookie: string, text: string, deviceToken = mac.token) => {
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
  const job = await claimFor(deviceToken);
  return { id: job.id, token: `Bearer ${job.mcp.token}` };
};
const cutWork = async (token: string, id: string, variant: string, resume?: string) => {
  const r = await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tiny_cut", arguments: { id, variant, ...(resume ? { resume } : {}) } } }, { authorization: token }) });
  expect(((await r.json()) as { result: { isError?: boolean } }).result.isError).toBeFalsy();
};
/** Each version's card as the chat has it: [variant, status]. A line that says the work carries a copy of its card, so the cards are taken by id. */
const cardsOf = async (cookie: string, id: string) => {
  const cards = new Map((await messagesOf(cookie)).flatMap((m) => m.work ?? []).filter((w) => w.id.startsWith(`cut:${id}:`)).map((w) => [w.id, w.status] as const));
  return [...cards].map(([cid, status]) => [cid.slice(-1), status] as const).sort();
};

/** An edit this store has, with its versions' jobs in the edit_jobs table (queued unless a test changes them). */
const editWith = async (username: string, extra: Partial<EditMeta> = {}) => {
  const id = randomUUID();
  await saveEdit({ id, name: "Tiny edit", workspaceId: "ws", createdBy: username, createdAt: Date.now(), sources: [], ...extra } as unknown as EditMeta);
  return id;
};
const jobFor = (editId: string, variant: string, kind: string, state: "failed" | "done" | "queued" | "running", error?: string, actor = "rita"): JobRow => {
  const db = libraryDb();
  enqueueJob(db, "lib", `${editId}:${variant}`, kind, actor, false, "edit_jobs");
  db.prepare("UPDATE edit_jobs SET state = ?, error = ? WHERE version_id = ? AND kind = ?").run(state, error ?? null, `${editId}:${variant}`, kind);
  return db.prepare("SELECT * FROM edit_jobs WHERE version_id = ? AND kind = ?").get(`${editId}:${variant}`, kind) as unknown as JobRow;
};

describe("a version's cut card ends by its own version's work", () => {
  it("its own job fails for good: its card ends failed; a sibling still queued keeps its card running", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Cut two versions, one fails");
    await cutWork(t.token, id, "A");
    await cutWork(t.token, id, "B");
    await finish(t.id);
    jobFor(id, "B", "post", "queued");
    runEnded(jobFor(id, "A", "post", "failed", "boom"));
    expect(await cardsOf(cookie, id)).toEqual([["A", "failed"], ["B", "running"]]);
  });

  it("its version is filed in Review: its card ends done and the others keep running", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Cut two versions, one is filed");
    await cutWork(t.token, id, "A");
    await cutWork(t.token, id, "B");
    await finish(t.id);
    jobFor(id, "B", "post", "queued");
    runEnded(jobFor(id, "A", "file", "done"));
    expect(await cardsOf(cookie, id)).toEqual([["A", "done"], ["B", "running"]]);
  });

  it("the edit is stopped: every version's card ends stopped, and an edit's end leaves a version's card alone", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Cut two versions, then stop");
    await cutWork(t.token, id, "A");
    await cutWork(t.token, id, "B");
    await finish(t.id);
    expect(workEnded("rita", `edit:${id}`, { status: "done" })).toBe(false);
    expect(await cardsOf(cookie, id)).toEqual([["A", "running"], ["B", "running"]]);
    editStopped(id);
    expect(await cardsOf(cookie, id)).toEqual([["A", "stopped"], ["B", "stopped"]]);
  });

  it("checkWork('cut') reaps orphaned cut cards after two sweeps while keeping active ones running", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Orphaned cut cards");
    await cutWork(t.token, id, "A");
    await cutWork(t.token, id, "B");
    await cutWork(t.token, id, "C");
    await finish(t.id);
    // A finished without runEnded, B failed without runEnded, C is still queued
    jobFor(id, "A", "file", "done");
    jobFor(id, "B", "post", "failed", "encoder died");
    jobFor(id, "C", "post", "queued");
    await sweepWork();
    await sweepWork();
    expect(await cardsOf(cookie, id)).toEqual([["A", "done"], ["B", "failed"], ["C", "running"]]);
  });

  it("shared-workspace teammate actor resolves teammate's cut card and resumes teammate's chat", async () => {
    const samCookie = await cookieOf("sam");
    const id = await editWith("rita");
    const t = await sent(samCookie, "Cut version A as teammate", samMac.token);
    await cutWork(t.token, id, "A", "Inspect version A now.");
    await finishFor(samMac.token, t.id);
    runEnded(jobFor(id, "A", "file", "done", undefined, "sam"));
    expect(await cardsOf(samCookie, id)).toEqual([["A", "done"]]);
    const msgs = await messagesOf(samCookie);
    expect(msgs.some((m) => m.role === "user" && m.woke && m.text === "Inspect version A now.")).toBe(true);
    // clean up the queued resume turn so later tests stay tidy
    const resumed = await claimFor(samMac.token);
    await finishFor(samMac.token, resumed.id);
  });

  it("directorPass fires only after file completes with no queued/running jobs left for the variant", async () => {
    const id = await editWith("rita", { byTool: ["brief"], directorPending: true, flags: { director: true } });
    newEditChat("rita", id, "Tiny edit");

    // 1) preview done while file is queued: directorPass must NOT fire yet
    jobFor(id, "A", "file", "queued");
    runEnded(jobFor(id, "A", "preview", "done"));
    await new Promise((r) => setTimeout(r, 50));
    expect(readEdit(id)?.directed).toBeUndefined();

    // 2) file done while another job for variant A is still queued: directorPass must NOT fire yet
    jobFor(id, "A", "post", "queued");
    runEnded(jobFor(id, "A", "file", "done"));
    await new Promise((r) => setTimeout(r, 50));
    expect(readEdit(id)?.directed).toBeUndefined();

    // 3) once no queued/running jobs remain for A and file is done: directorPass fires and marks directed
    libraryDb().prepare("UPDATE edit_jobs SET state = 'done' WHERE version_id = ? AND kind = 'post'").run(`${id}:A`);
    runEnded(jobFor(id, "A", "file", "done"));
    for (let i = 0; i < 20 && !readEdit(id)?.directed; i++) await new Promise((r) => setTimeout(r, 25));
    expect(readEdit(id)?.directed).toBe(true);
    // drain the director turn on Rita's Mac so it doesn't interfere with later tests
    const dirTurn = await claim();
    await finish(dirTurn.id);
  });

  it("whole-edit failure (variant === '') ends running cut cards cleanly", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Whole-edit failure");
    await cutWork(t.token, id, "A");
    await cutWork(t.token, id, "B");
    await finish(t.id);
    runEnded(jobFor(id, "", "script", "failed", "script failed"));
    expect(await cardsOf(cookie, id)).toEqual([["A", "failed"], ["B", "failed"]]);
  });

  it("abandoned device job released by releaseQuietDevices notifies runEnded and ends its cut card", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Device job fails quietly");
    await cutWork(t.token, id, "A");
    await finish(t.id);
    const db = libraryDb();
    enqueueJob(db, "lib", `${id}:A`, CARDS_DRAW_KIND, "rita", false, "edit_jobs");
    db.prepare("UPDATE edit_jobs SET state = 'running', attempts = ?, device = 'dead-dev' WHERE version_id = ? AND kind = ?").run(MAX_ATTEMPTS, `${id}:A`, CARDS_DRAW_KIND);
    expect(releaseQuietDevices(db, () => false, runEnded)).toBe(1);
    expect(await cardsOf(cookie, id)).toEqual([["A", "failed"]]);
  });

  it("expired leased job exhausting attempts via requeueExpired invokes runEnded and ends its cut card", async () => {
    const { requeueExpired } = await import("../library/jobs");
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Leased job expires");
    await cutWork(t.token, id, "A");
    await finish(t.id);
    const db = libraryDb();
    enqueueJob(db, "lib", `${id}:A`, "post", "rita", false, "edit_jobs");
    db.prepare("UPDATE edit_jobs SET state = 'running', attempts = ?, lease_until = 100 WHERE version_id = ? AND kind = 'post'").run(MAX_ATTEMPTS, `${id}:A`);
    expect(requeueExpired(db, 500, "edit_jobs", runEnded)).toBe(1);
    expect(await cardsOf(cookie, id)).toEqual([["A", "failed"]]);
  });

  it("checkWork('edit') reports stopped for trashed edits", async () => {
    const { noteWork } = await import("../assistant");
    const cookie = await cookieOf("rita");
    const id = await editWith("rita", { trashedAt: Date.now() });
    const t = await sent(cookie, "Trashed edit card");
    const reply = (await messagesOf(cookie)).at(-1)!.id;
    noteWork("rita", reply, { id: `edit:${id}:new`, kind: "edit", title: "Trashed edit", href: `/editor/${id}`, status: "running" });
    await finish(t.id);
    jobFor(id, "A", "file", "done");
    await sweepWork();
    await sweepWork();
    const card = (await messagesOf(cookie)).flatMap((m) => m.work ?? []).find((w) => w.id === `edit:${id}:new`);
    expect(card).toMatchObject({ status: "stopped", detail: "Stopped" });
  });

  it("checkWork('cut') and checkWork('edit') report done when a newer file step succeeded after an older Stopped row", async () => {
    const { noteWork } = await import("../assistant");
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Stopped earlier then re-filed");
    const reply = (await messagesOf(cookie)).at(-1)!.id;
    noteWork("rita", reply, { id: `edit:${id}:new`, kind: "edit", title: "Re-filed edit", href: `/editor/${id}`, status: "running" });
    await cutWork(t.token, id, "A");
    await finish(t.id);
    const db = libraryDb();
    // Simulate a re-run where file's row has an older id (re-enqueued in place) but newer done_at than the older Stopped broll row
    jobFor(id, "A", "file", "done");
    jobFor(id, "A", "broll", "failed", "Stopped");
    db.prepare("UPDATE edit_jobs SET started_at = 1000, done_at = NULL WHERE version_id = ? AND kind = 'broll'").run(`${id}:A`);
    db.prepare("UPDATE edit_jobs SET started_at = 2000, done_at = 2500 WHERE version_id = ? AND kind = 'file'").run(`${id}:A`);
    await sweepWork();
    await sweepWork();
    const editCard = (await messagesOf(cookie)).flatMap((m) => m.work ?? []).find((w) => w.id === `edit:${id}:new`);
    expect(editCard).toMatchObject({ status: "done", detail: "Done" });
    expect(await cardsOf(cookie, id)).toEqual([["A", "done"]]);
  });

  it("queues Director's pass behind a busy edit chat on Draft 1 and launches it once the busy turn finishes (without re-firing on later cuts)", async () => {
    const { startEditTurn } = await import("../assistant");
    const id = await editWith("rita", { byTool: ["brief"], directorPending: true, flags: { director: true } });
    newEditChat("rita", id, "Tiny edit");
    // Occupy the edit's chat so directorPass queues behind it instead of dropping
    expect(startEditTurn("rita", { id, name: "Tiny edit" }, "User is already chatting", true)).toBeTruthy();
    const busyTurn = await claim();

    runEnded(jobFor(id, "A", "file", "done"));
    for (let i = 0; i < 20 && !readEdit(id)?.directed; i++) await new Promise((r) => setTimeout(r, 25));
    expect(readEdit(id)?.directorPending).toBeUndefined();
    expect(readEdit(id)?.directed).toBe(true);

    // Finish the busy turn -> queued Director's pass launches automatically
    await finish(busyTurn.id);
    const dirTurn = await claim();
    expect(dirTurn.user).toContain("Director's pass");
    await finish(dirTurn.id);

    // A later manual cut filing must never re-trigger the first-cut Director's pass
    runEnded(jobFor(id, "A", "file", "done"));
    await new Promise((r) => setTimeout(r, 50));
    expect(readEdit(id)?.directed).toBe(true);
    expect(readEdit(id)?.directorPending).toBeUndefined();
  });

  it("signals Director's pass on the chat card when Draft 1 files with directorPending active", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita", { byTool: ["brief"], directorPending: true, flags: { director: true } });
    const t = await sent(cookie, "Start edit with director pass");
    await cutWork(t.token, id, "A");
    await finish(t.id);

    runEnded(jobFor(id, "A", "file", "done"));
    for (let i = 0; i < 20 && !readEdit(id)?.directed; i++) await new Promise((r) => setTimeout(r, 25));

    const msgs = await messagesOf(cookie);
    const card = msgs.flatMap((m) => m.work ?? []).find((w) => w.id === `cut:${id}:A`);
    expect(card).toMatchObject({ status: "done", detail: "Director's pass" });
    expect(msgs.some((m) => m.text?.includes("running Director's pass now"))).toBe(true);

    const dirTurn = await claim();
    await finish(dirTurn.id);
  });

  it("queues Director's pass and signals it on the chat card even when Draft 1 files while the edit chat is busy", async () => {
    const { startEditTurn } = await import("../assistant");
    const cookie = await cookieOf("rita");
    const id = await editWith("rita", { byTool: ["brief"], directorPending: true, flags: { director: true } });
    const t = await sent(cookie, "Start edit while chatting");
    await cutWork(t.token, id, "A");
    await finish(t.id);

    // Occupy the edit's own chat so Director's pass queues behind the active reply
    newEditChat("rita", id, "Tiny edit");
    expect(startEditTurn("rita", { id, name: "Tiny edit" }, "User is chatting", true)).toBeTruthy();
    const busyTurn = await claim();

    runEnded(jobFor(id, "A", "file", "done"));
    for (let i = 0; i < 20 && !readEdit(id)?.directed; i++) await new Promise((r) => setTimeout(r, 25));

    const msgs = await messagesOf(cookie);
    const card = msgs.flatMap((m) => m.work ?? []).find((w) => w.id === `cut:${id}:A`);
    expect(card).toMatchObject({ status: "done", detail: "Director's pass" });
    expect(readEdit(id)?.directed).toBe(true);
    expect(readEdit(id)?.directorPending).toBeUndefined();

    await finish(busyTurn.id);
    const dirTurn = await claim();
    expect(dirTurn.user).toContain("Director's pass");
    await finish(dirTurn.id);
  });

  it("variant-scoped critique completion ends ONLY that variant's critique card and never fires another variant's resume", async () => {
    const { noteWork } = await import("../assistant");
    const { saveDraft } = await import("./store");
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Critique v1 and v2");
    const reply = (await messagesOf(cookie)).at(-1)!.id;
    noteWork(
      "rita",
      reply,
      { id: `edit:${id}:v1:critique:101`, kind: "edit", title: "Tiny edit", href: `/editor/${id}`, status: "running", detail: "Looking at the cut" },
      false,
      "The look at v1 is done.",
    );
    noteWork(
      "rita",
      reply,
      { id: `edit:${id}:v2:critique:102`, kind: "edit", title: "Tiny edit", href: `/editor/${id}`, status: "running", detail: "Looking at the cut" },
      false,
      "The look at v2 is done.",
    );
    await finish(t.id);

    await saveDraft(id, "v1", { timeline: { name: "v1", fps: 30, width: 1080, height: 1920, sources: {}, tracks: {} as any, markers: [] }, notes: [], critique: { ok: true, fails: [], round: 1 } });
    // v2 critique is still running while v1 critique finishes
    jobFor(id, "v2", "critique", "running");
    runEnded(jobFor(id, "v1", "critique", "done"));

    const msgs = await messagesOf(cookie);
    const v1Card = msgs.flatMap((m) => m.work ?? []).find((w) => w.id === `edit:${id}:v1:critique:101`);
    const v2Card = msgs.flatMap((m) => m.work ?? []).find((w) => w.id === `edit:${id}:v2:critique:102`);
    expect(v1Card).toMatchObject({ status: "done", detail: "Look passed" });
    expect(v2Card).toMatchObject({ status: "running" });
    expect(msgs.some((m) => m.role === "user" && m.text === "The look at v1 is done.")).toBe(true);
    expect(msgs.some((m) => m.role === "user" && m.text === "The look at v2 is done.")).toBe(false);

    // Drain v1's resume turn cleanly
    const resumed = await claim();
    await finish(resumed.id);
  });

  it("skipped/unchecked critique ends as failed without triggering a fake 'done' resume loop", async () => {
    const { noteWork } = await import("../assistant");
    const { saveDraft } = await import("./store");
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Skipped critique test");
    const reply = (await messagesOf(cookie)).at(-1)!.id;
    noteWork(
      "rita",
      reply,
      { id: `edit:${id}:v2:critique:202`, kind: "edit", title: "Tiny edit", href: `/editor/${id}`, status: "running", detail: "Looking at the cut" },
      false,
      "The look at v2 is done.",
    );
    await finish(t.id);

    await saveDraft(id, "v2", {
      timeline: { name: "v2", fps: 30, width: 1080, height: 1920, sources: {}, tracks: {} as any, markers: [] },
      notes: [],
      unchecked: "Not checked before Review: No AI connected",
    });
    runEnded(jobFor(id, "v2", "critique", "done"));

    const msgs = await messagesOf(cookie);
    const v2Card = msgs.flatMap((m) => m.work ?? []).find((w) => w.id === `edit:${id}:v2:critique:202`);
    expect(v2Card).toMatchObject({ status: "failed", detail: "Not checked before Review: No AI connected" });
    expect(msgs.some((m) => m.text?.includes("Could not check"))).toBe(true);
    expect(msgs.some((m) => m.role === "user" && m.text === "The look at v2 is done.")).toBe(false);
  });

  it("prevents two concurrently finishing variants from both claiming Director's pass", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita", { byTool: ["brief"], directorPending: true, flags: { director: true } });
    const t = await sent(cookie, "Two variants finish concurrently");
    await cutWork(t.token, id, "A");
    await cutWork(t.token, id, "B");
    await finish(t.id);
    const before = (await messagesOf(cookie)).length;

    const jobA = jobFor(id, "A", "file", "done");
    const jobB = jobFor(id, "B", "file", "done");
    // Fire both synchronously before async directorPass updates edit.json
    runEnded(jobA);
    runEnded(jobB);
    for (let i = 0; i < 20 && !readEdit(id)?.directed; i++) await new Promise((r) => setTimeout(r, 25));

    const msgs = await messagesOf(cookie);
    const added = msgs.slice(before);
    const cardA = msgs.flatMap((m) => m.work ?? []).find((w) => w.id === `cut:${id}:A`);
    const cardB = msgs.flatMap((m) => m.work ?? []).find((w) => w.id === `cut:${id}:B`);
    expect(cardA).toMatchObject({ status: "done", detail: "Director's pass" });
    expect(cardB).toMatchObject({ status: "done", detail: "In Review" });
    expect(added.filter((m) => m.text?.includes("running Director's pass now"))).toHaveLength(1);

    const dirTurn = await claim();
    await finish(dirTurn.id);
  });

  it("does not fire Director's pass on pass 1 when edit.style.passes is true and B-roll/cards have not run yet", async () => {
    const id = await editWith("rita", {
      byTool: ["brief"],
      directorPending: true,
      flags: { director: true },
      brollCollectionId: "col_a",
      style: { id: "s1", name: "Passes", notes: "", pace: "tight", passes: true },
    });
    newEditChat("rita", id, "Tiny edit");

    // Pass 1 finishes: broll pass is still pending -> directorPass MUST NOT fire yet
    runEnded(jobFor(id, "v1", "file", "done"));
    await new Promise((r) => setTimeout(r, 60));
    expect(readEdit(id)?.directed).toBeUndefined();
    expect(readEdit(id)?.directorPending).toBe(true);

    // Once broll pass has run (no nextPass left), filing triggers Director's pass
    const { markPasses } = await import("./passes");
    await markPasses(id, { v1: "broll" });
    runEnded(jobFor(id, "v1", "file", "done"));
    for (let i = 0; i < 20 && !readEdit(id)?.directed; i++) await new Promise((r) => setTimeout(r, 25));
    expect(readEdit(id)?.directed).toBe(true);
    const dirTurn = await claim();
    await finish(dirTurn.id);
  });

  it("checkWork handles jobId-scoped cut cards and variant-scoped unchecked critique cards", async () => {
    const { noteWork } = await import("../assistant");
    const { saveDraft } = await import("./store");
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Sweep jobId-scoped cards");
    const reply = (await messagesOf(cookie)).at(-1)!.id;
    noteWork("rita", reply, { id: `cut:${id}:v1:901`, kind: "edit", title: "Tiny edit", href: `/editor/${id}`, status: "running" });
    noteWork("rita", reply, { id: `edit:${id}:v2:critique:902`, kind: "edit", title: "Tiny edit", href: `/editor/${id}`, status: "running" });
    await finish(t.id);

    await saveDraft(id, "v2", {
      timeline: { name: "v2", fps: 30, width: 1080, height: 1920, sources: {}, tracks: {} as any, markers: [] },
      notes: [],
      unchecked: "Not checked before Review: rate limited",
    });
    jobFor(id, "v1", "file", "done");
    jobFor(id, "v2", "critique", "done");

    await sweepWork();
    await sweepWork();

    const work = (await messagesOf(cookie)).flatMap((m) => m.work ?? []);
    expect(work.find((w) => w.id === `cut:${id}:v1:901`)).toMatchObject({ status: "done" });
    expect(work.find((w) => w.id === `edit:${id}:v2:critique:902`)).toMatchObject({
      status: "failed",
      detail: "Not checked before Review: rate limited",
    });
  });

  it("formats bare 'Not checked before Review' without repeating itself and includes variant in cutName when multiple Review variants exist", async () => {
    const { noteWork } = await import("../assistant");
    const { saveDraft, saveStep } = await import("./store");
    const { cutName } = await import("./ended");
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    await saveStep(id, "review", { v1: { assetId: "ast_1", n: 1 }, v2: { assetId: "ast_2", n: 3 } });
    await saveStep(id, "plan", { lines: [], plans: [{ name: "v1", title: "Clean", lines: [] }], notes: [] });
    expect(cutName(readEdit(id)!, "v1")).toBe("Draft 1 · v1");

    const t = await sent(cookie, "Bare unchecked critique test");
    const reply = (await messagesOf(cookie)).at(-1)!.id;
    noteWork("rita", reply, { id: `edit:${id}:v1:critique:303`, kind: "edit", title: "Tiny edit", href: `/editor/${id}`, status: "running" });
    await finish(t.id);

    await saveDraft(id, "v1", {
      timeline: { name: "v1", fps: 30, width: 1080, height: 1920, sources: {}, tracks: {} as any, markers: [] },
      notes: [],
      unchecked: "Not checked before Review",
    });
    const before = (await messagesOf(cookie)).length;
    runEnded(jobFor(id, "v1", "critique", "done"));

    const msgs = (await messagesOf(cookie)).slice(before);
    const line = msgs.find((m) => m.text?.includes("Could not check"));
    expect(line?.text).toBe("Could not check Draft 1 · v1 of “Tiny edit” — the draft is still ready in Review.");
    expect(line?.work?.[0]?.href).toBe("/review/ast_1?v=1");
  });

  it("links passed critique card to the exact Review version and attaches its Review Draft card", async () => {
    const { noteWork } = await import("../assistant");
    const { saveDraft, saveStep } = await import("./store");
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    await saveStep(id, "review", { v1: { assetId: "ast_4", n: 4 } });

    const t = await sent(cookie, "Passed critique review card test");
    const reply = (await messagesOf(cookie)).at(-1)!.id;
    noteWork("rita", reply, { id: `edit:${id}:v1:critique:404`, kind: "edit", title: "Tiny edit", href: `/editor/${id}`, status: "running", detail: "Looking at the cut" });
    await finish(t.id);

    await saveDraft(id, "v1", {
      timeline: { name: "v1", fps: 30, width: 1080, height: 1920, sources: {}, tracks: {} as any, markers: [] },
      notes: [],
      critique: { ok: true, fails: [], round: 1 },
    });
    const before = (await messagesOf(cookie)).length;
    runEnded(jobFor(id, "v1", "critique", "done"));

    const msgs = (await messagesOf(cookie)).slice(before);
    const line = msgs.find((m) => m.text?.includes("The look at Draft 4"));
    expect(line?.work?.[0]).toMatchObject({ status: "done", detail: "Look passed", href: "/review/ast_4?v=4" });
    expect(line?.media).toEqual([
      expect.objectContaining({
        id: "review:ast_4:4",
        href: "/review/ast_4?v=4",
        cut: expect.objectContaining({ asset: "ast_4", n: 4, editor: `/editor/${id}/v1` }),
      }),
    ]);
  });
});
