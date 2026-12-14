import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AssistantView, AssistantWork } from "../../contracts/assistant";
import type { Edit } from "../../contracts/editor";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "mcp-editor-"));
process.env.APP_SECRET = "mcp-editor-secret";

const { createUser, newApiKey } = await import("../users");
const app = (await import("../boot")).default;
// A loaded plug-in that replaces /api/editor answers the root itself, so these tests (which drive the built-in editor) run only without one.
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { definePlugin, mountPlugins } = await import("../lib/plugin");
const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { NeedsKey } = await import("../library/transcribe");
const { STEPS, tick } = await import("../editor/worker");
const { readDraft, readEdit, readStep, saveDraft, saveEdit, saveFiled, saveStep, viewOf } = await import("../editor/store");
const { draftView } = await import("../editor/edits");
const { emptyTracks } = await import("../editor/timeline");
const { addVersion, fileTimelineView } = await import("../review");
const { pairDevice, setDeviceWork } = await import("../lib/devices");
const { saveSettings } = await import("../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../contracts/providers");

// ana has the footage and the assistant; nico is another account on the same server
const ana = createUser("ana", "password1");
const nico = createUser("nico", "password1");
const anaKey = `Bearer ${newApiKey(ana, "full")}`;
const nicoKey = `Bearer ${newApiKey(nico, "full")}`;
const mac = pairDevice("ana", "Ana's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ana");
libraryDb().exec(`
  INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_a', 'ana', 'A', 'local', '{"setupAt":"2026-11-01T00:00:00.000Z"}', 0), ('lib_n', 'nico', 'N', 'local', '{"setupAt":"2026-11-01T00:00:00.000Z"}', 0);
  INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_a', 'lib_a', 'video', 'Take 1', 'ana', 0);
  INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_a', 'ast_a', 1, 'k1', 1, 'x1', 'ready', 'ana', 0);
  INSERT INTO collections (id, library_id, name, kind, created_at) VALUES ('col_a', 'lib_a', 'Tiny B-roll', 'manual', 0), ('col_n', 'lib_n', 'Theirs', 'manual', 0);
`);

const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const cookieOf = async (username: string) => {
  const r = await app.request("/api/auth/login", { method: "POST", ...json({ username, password: "password1" }) });
  return r.headers.get("set-cookie")!.split(";")[0]!;
};
const anaCookie = await cookieOf("ana");
/** One of the site's routes as ana at the screen: what a tool did is checked here, not in the tool's own answer. */
const site = (route: string, method = "GET", body?: unknown) => app.request(route, { method, ...(body === undefined ? { headers: { cookie: anaCookie } } : json(body, { cookie: anaCookie })) });
const editOf = async (id: string) => (await (await site(`/api/editor/${id}`)).json()) as Edit;
const rpc = async (authorization: string, method: string, params: unknown = {}) =>
  (await (await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method, params }, { authorization }) })).json()) as {
    result: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean };
  };
const tool = async (authorization: string, name: string, args: Record<string, unknown> = {}) => {
  const r = (await rpc(authorization, "tools/call", { name, arguments: args })).result;
  const text = r.content![0]!.text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { error: !!r.isError, text, value: (r.isError || !/^[[{]/.test(text) ? text : JSON.parse(text)) as any };
};
/** A turn of ana's with the Mac holding its job: the token to call tools as that reply, what the AI was sent, and how to end it. */
const turn = async (text: string) => {
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie: anaCookie }) })).status).toBe(202);
  const job = (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; user: string; mcp: { token: string } };
  return { token: `Bearer ${job.mcp.token}`, sent: job.user, end: () => app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Done." }, { authorization: `Bearer ${mac.token}` }) }) };
};
const chat = async () => ((await (await app.request("/api/assistant", { headers: { cookie: anaCookie } })).json()) as AssistantView).messages;
const cardOf = async (id: string) => (await chat()).flatMap((m) => m.work ?? []).find((w: AssistantWork) => w.id === id);
/** What the chat said by itself since `from` messages (the lines no reply wrote). */
const saidSince = async (from: number) => (await chat()).slice(from).filter((m) => m.role === "assistant" && m.text !== "Done.").map((m) => m.text);

/** Runs queued steps until the queue is empty: the clock is far ahead, so a step that failed is tried again at once. */
const drain = async () => {
  while (await tick(10 ** 13));
};
const real = { ...STEPS };
type Step = (typeof STEPS)[string];
/** Stand-ins for two of the worker's steps: a draft per planned version, and a preview "filed" in Review as the next version. */
const DRAFT: Step = async ({ edit, job, variant }) => {
  if (variant) return void (await saveDraft(edit.id, variant, { timeline: {} as never, notes: [] }));
  for (const p of readStep(edit.id, "plan")!.plans) enqueueJob(libraryDb(), edit.workspaceId, `${edit.id}:${p.name}`, "draft", job.actor, true, "edit_jobs");
};
const PREVIEW: Step = async ({ edit, variant }) => {
  const had = readStep(edit.id, "review") ?? {};
  await saveStep(edit.id, "review", { ...had, [variant]: { assetId: "11111111-2222-4333-8444-555555555555", n: (had[variant]?.n ?? 0) + 1 } });
};
/**
 * The worker's steps with no AI and no footage: the script plans `versions` versions, each gets a draft, and its
 * preview is "filed" in Review. B-roll is the real step (an edit with no B-roll folder: nothing to do). `over` swaps one.
 */
function standIn(versions = 1, over: Record<string, Step> = {}): void {
  Object.assign(STEPS, {
    analyze: async () => {},
    script: async ({ edit }) =>
      void (await saveStep(edit.id, "plan", { lines: [], plans: Array.from({ length: versions }, (_, i) => ({ name: `v${i + 1}`, title: `Version ${i + 1}`, lines: [] })), notes: [] })),
    draft: DRAFT,
    preview: PREVIEW,
    file: async () => {},
    ...over,
  } satisfies Record<string, Step>);
}
afterEach(() => void Object.assign(STEPS, real));

/** An edit the assistant makes and starts in a reply of its own, which then ends: the edit's id and how long the chat was. */
const started = async (name: string, more: Record<string, unknown> = {}) => {
  const t = await turn(`Edit ${name}`);
  const made = (await tool(t.token, "editor_create", { sources: ["ver_a"], name, ...more })).value as { id: string };
  await t.end();
  expect(await cardOf(`edit:${made.id}:new`)).toMatchObject({ status: "running" });
  return { id: made.id, from: (await chat()).length };
};
const failing = (why: string): Step => async () => {
  throw new Error(why);
};

describe.skipIf(rootReplaced)("an edit the assistant started ends in the chat", () => {
  it("its last step done: the card ends and the chat says the first draft is ready, once, playing the cut with its own buttons (no answers for the AI); the same edit run from its page later says nothing", async () => {
    standIn();
    const { id, from } = await started("Tiny tumbles");
    await drain();
    expect((await editOf(id)).jobs.map((j) => `${j.kind}:${j.variant} ${j.state}`)).toEqual(["analyze: done", "script: done", "draft: done", "draft:v1 done", "broll:v1 done", "post:v1 done", "preview:v1 done", "file:v1 done"]);
    expect(await cardOf(`edit:${id}:new`)).toEqual({ id: `edit:${id}:new`, kind: "edit", title: "Tiny tumbles", href: `/editor/${id}`, status: "done", detail: "Done" });
    const last = (await chat()).at(-1)!;
    expect(last).toMatchObject({ role: "assistant", status: "done", text: "Draft 1 of “Tiny tumbles” is ready." });
    expect(last.choices).toBeUndefined();
    // the cut plays in the chat, with Open in Review, Open in Editor (that version's timeline) and Approve on that Review video and version
    const asset = "11111111-2222-4333-8444-555555555555";
    expect(last.media).toMatchObject([{ id: `review:${asset}:1`, kind: "video", title: "Tiny tumbles · Draft 1", src: `/api/review/assets/${asset}/v/1/play`, poster: `/api/review/assets/${asset}/v/1/thumb`, href: `/review/${asset}?v=1`, cut: { asset, n: 1, editor: `/editor/${id}/v1` } }]);
    expect(await saidSince(from)).toEqual(["Draft 1 of “Tiny tumbles” is ready."]);

    // a typed "Show me" is the person's next message: the AI gets the line and the edit's page with it
    const next = await turn("Show me");
    expect(next.sent).toContain("Assistant: Draft 1 of “Tiny tumbles” is ready.");
    expect(next.sent).toContain(`[made: Tiny tumbles → /editor/${id}]`);
    await next.end();

    // Run again on the edit's own page: no card is running, so nobody is told
    const before = (await chat()).length;
    expect((await site(`/api/editor/${id}/run`, "POST", {})).status).toBe(200);
    await drain();
    expect((await chat()).length).toBe(before);
  });

  it("an edit made and run on its own page tells nobody in the chat", async () => {
    standIn();
    const before = (await chat()).length;
    const { id } = (await (await site("/api/editor", "POST", { name: "Tiny page", sources: ["ver_a"] })).json()) as { id: string };
    await site(`/api/editor/${id}/run`, "POST", {});
    await drain();
    expect((await editOf(id)).jobs.at(-1)).toMatchObject({ kind: "file", state: "done" });
    expect((await chat()).length).toBe(before);
  });

  it("several versions: it says how many are ready; one that failed on the way is left out of the count", async () => {
    standIn(2);
    const both = await started("Tiny rolls", { versions: 2 });
    await drain();
    expect(await saidSince(both.from)).toEqual(["Draft 1 of “Tiny rolls” is ready in 2 versions."]);
    expect(await cardOf(`edit:${both.id}:new`)).toMatchObject({ status: "done", detail: "Done" });

    // v2's draft fails for good while v1 goes on: the run ends when v1 is filed
    standIn(2, { draft: async (c) => (c.variant === "v2" ? failing("No speech found in Version 2's takes")(c) : DRAFT(c)) });
    const one = await started("Tiny spins", { versions: 2 });
    await drain();
    expect((await editOf(one.id)).jobs.filter((j) => j.variant === "v2").map((j) => `${j.kind} ${j.state}`)).toEqual(["draft failed"]);
    expect(await saidSince(one.from)).toEqual(["1 of 2 versions of “Tiny spins” is ready."]);
    expect((await chat()).at(-1)!.media?.map((m) => m.title)).toEqual(["Tiny spins · Draft 1 · Version A"]);
    expect(await cardOf(`edit:${one.id}:new`)).toMatchObject({ status: "done", detail: "1 of 2 versions done" });
  });

  it("a step that failed for good: nothing while it is still tried again, then the card fails with the reason and the chat says it in one line", async () => {
    standIn(1, { script: failing("The AI's answer has no lines") });
    const { id, from } = await started("Tiny falls");
    await tick(10 ** 13); // analyze
    await tick(10 ** 13); // script, first try: queued again
    expect((await editOf(id)).jobs.map((j) => `${j.kind} ${j.state} ${j.attempts}`)).toEqual(["analyze done 1", "script queued 1"]);
    expect(await cardOf(`edit:${id}:new`)).toMatchObject({ status: "running" });
    expect(await saidSince(from)).toEqual([]);
    await drain();
    expect((await editOf(id)).jobs.at(-1)).toMatchObject({ kind: "script", state: "failed", attempts: 3 });
    expect(await cardOf(`edit:${id}:new`)).toMatchObject({ status: "failed", detail: "The AI's answer has no lines" });
    expect(await saidSince(from)).toEqual(["“Tiny falls” did not finish: The AI's answer has no lines"]);
    expect((await chat()).at(-1)!.choices).toBeUndefined();
    // nothing more is said for an ending already said
    await drain();
    expect(await saidSince(from)).toHaveLength(1);
  });

  it("a step that needs setup ends the run at once, in the page's words; editor_retry as the assistant carries on, with its own card, and that run's end is said too", async () => {
    standIn(1, { script: async () => Promise.reject(new NeedsKey("Add your Anthropic key in Settings → API keys")) });
    const { id, from } = await started("Tiny keys");
    await drain();
    expect(await cardOf(`edit:${id}:new`)).toMatchObject({ status: "failed", detail: "Add your Anthropic key in Settings → API keys" });
    expect(await saidSince(from)).toEqual(["“Tiny keys” needs setup: Add your Anthropic key in Settings → API keys"]);
    expect((await chat()).at(-1)!.choices).toBeUndefined();

    standIn();
    const t = await turn("I added the key, try again");
    const again = (await tool(t.token, "editor_retry", { edit: id })).value;
    expect(again).toMatchObject({ id, name: "Tiny keys", retried: [{ kind: "script", state: "queued" }], link: `http://localhost/editor/${id}` });
    const reply = (await chat()).at(-1)!;
    expect(reply.steps).toEqual(["Running the failed step again"]);
    expect(reply.work).toEqual([{ id: `edit:${id}:retry`, kind: "edit", title: "Tiny keys", href: `/editor/${id}`, status: "running", detail: "The Editor is working on it" }]);
    await t.end();
    const mark = (await chat()).length;
    await drain();
    expect(await cardOf(`edit:${id}:retry`)).toMatchObject({ status: "done", detail: "Done" });
    expect(await saidSince(mark)).toEqual(["Draft 1 of “Tiny keys” is ready."]);
  });

  it("Stop: editor_stop ends the waiting steps and the card, and nothing is said; a Stop on the page while a step runs is as quiet", async () => {
    standIn();
    const waiting = await started("Tiny stop");
    const t = await turn("Stop that edit");
    expect((await tool(t.token, "editor_stop", { edit: waiting.id })).value).toEqual({ id: waiting.id, name: "Tiny stop", stopped: 1, note: "editor_retry runs the stopped steps again.", link: `http://localhost/editor/${waiting.id}` });
    expect((await chat()).at(-1)!.steps).toEqual(["Stopping the edit"]);
    await t.end();
    expect((await editOf(waiting.id)).jobs).toMatchObject([{ kind: "analyze", state: "failed", error: "Stopped" }]);
    expect(await cardOf(`edit:${waiting.id}:new`)).toMatchObject({ status: "stopped", detail: "Stopped" });
    await drain();
    expect(await saidSince(waiting.from)).toEqual([]);
    // stopped again with nothing running: the answer says so
    expect((await tool(anaKey, "editor_stop", { edit: waiting.id })).value).toMatchObject({ stopped: 0, note: "Nothing was running." });

    // the person presses Stop on the page while analyze runs: the step is aborted, and its end says nothing
    let running!: () => void;
    const isRunning = new Promise<void>((r) => (running = r));
    standIn(1, { analyze: ({ signal }) => new Promise<void>((done) => (running(), signal.addEventListener("abort", () => done()))) });
    const live = await started("Tiny halt");
    const step = tick(10 ** 13);
    await isRunning;
    expect((await site(`/api/editor/${live.id}/stop`, "POST")).status).toBe(200);
    await step;
    await drain();
    expect((await editOf(live.id)).jobs).toMatchObject([{ kind: "analyze", state: "failed", error: "Stopped" }]);
    expect(await cardOf(`edit:${live.id}:new`)).toMatchObject({ status: "stopped", detail: "Stopped" });
    expect(await saidSince(live.from)).toEqual([]);
  });

  it("a draft sent to Review: its card ends when the preview is filed, and the chat says so once", async () => {
    standIn();
    const { id } = (await (await site("/api/editor", "POST", { name: "Tiny cartwheel", sources: ["ver_a"] })).json()) as { id: string };
    await site(`/api/editor/${id}/run`, "POST", {});
    await drain();
    expect((await editOf(id)).previews.v1!.n).toBe(1);

    const t = await turn("Send v1 to Review");
    expect((await tool(t.token, "editor_run", { edit: id, kind: "send_to_review", draft: "v1" })).value).toMatchObject({
      status: "queued",
      draft: "v1",
      note: expect.stringContaining("end your reply"),
    });
    await t.end();
    const from = (await chat()).length;
    expect(await cardOf(`edit:${id}:review:v1`)).toMatchObject({ title: "v1 to Review", status: "running" });
    await drain();
    expect((await editOf(id)).previews.v1!.n).toBe(2);
    expect(await cardOf(`edit:${id}:review:v1`)).toMatchObject({ status: "done", detail: "In Review" });
    expect(await saidSince(from)).toEqual(["Draft 2 of “Tiny cartwheel” is in Review."]);
    expect((await chat()).at(-1)!.media?.map((m) => [m.title, m.cut])).toMatchObject([["Tiny cartwheel · Draft 2", { asset: "11111111-2222-4333-8444-555555555555", n: 2, editor: `/editor/${id}/v1` }]]);

    // the sound check found a stretch with no sound at all in the next draft: the chat says it with the draft
    const t2 = await turn("Send v1 to Review again");
    await tool(t2.token, "editor_run", { edit: id, kind: "send_to_review", draft: "v1" });
    await t2.end();
    const from2 = (await chat()).length;
    await saveDraft(id, "v1", { ...readDraft(id, "v1")!, critique: { ok: false, round: 1, fails: [{ n: 0, why: "Audio QC (DEAD_AIR): No sound at all for 7.9 s from 0:20 while the picture runs." }] } });
    // and the draft before it had a sound effect this one has no more: said too, by its name
    const asset = "11111111-2222-4333-8444-555555555555";
    const cut = (sfx: string[]) => ({ name: "", fps: 30, width: 1, height: 1, markers: [], sources: { ding: { name: "Ding" } }, tracks: { V1: { items: [] }, A1: { items: [] }, A3: { items: sfx.map((src) => ({ src, in: 0, len: 10, rec: 0 })) } } }) as never;
    await saveFiled(id, asset, 2, { variant: "v1", timeline: cut(["ding"]) });
    await saveFiled(id, asset, 3, { variant: "v1", timeline: cut([]) });
    await drain();
    expect(await saidSince(from2)).toEqual(["Draft 3 of “Tiny cartwheel” is in Review. No sound at all for 7.9 s from 0:20 while the picture runs. Not in this draft any more: Ding (in Draft 2)."]);
  });
});

describe.skipIf(rootReplaced)("the AI Editor's page buttons as tools", () => {
  /** An edit of ana's made on the page, not started. */
  const edit = async (name: string) => ((await (await site("/api/editor", "POST", { name, sources: ["ver_a"] })).json()) as { id: string }).id;

  it("any AI key gets the four; another account's edit is not found, and a call without an edit says what to give", async () => {
    const names = (await rpc(nicoKey, "tools/list")).result.tools!.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["editor_stop", "editor_retry", "editor_update", "editor_delete"]));
    const id = await edit("Tiny own");
    for (const name of ["editor_stop", "editor_retry", "editor_update", "editor_delete"]) {
      expect(await tool(nicoKey, name, { edit: id, name: "Mine now" }), name).toMatchObject({ error: true, text: "Not found, or not this account's." });
      expect(await tool(anaKey, name), name).toMatchObject({ error: true, text: "Give the edit's id: editor_list lists them." });
    }
    expect((await editOf(id)).name).toBe("Tiny own");
  });

  it("editor_retry runs one failed step by its id or every failed one, and refuses a step that did not fail", async () => {
    standIn(2, { preview: failing("The draft has no speaker shots") });
    const id = await edit("Tiny retry");
    await site(`/api/editor/${id}/run`, "POST", {});
    await drain();
    const jobs = (await editOf(id)).jobs;
    const [p1, p2] = jobs.filter((j) => j.kind === "preview");
    expect([p1!.state, p2!.state]).toEqual(["failed", "failed"]);

    expect(await tool(anaKey, "editor_retry", { edit: id, job: jobs[0]!.id })).toMatchObject({ error: true, text: "That step is done: only one that failed, was stopped or needs setup runs again." });
    expect(await tool(anaKey, "editor_retry", { edit: id, job: 999_999 })).toMatchObject({ error: true, text: "This edit has no step with that id: editor_get lists them." });
    expect((await tool(anaKey, "editor_retry", { edit: id, job: p1!.id })).value.retried).toEqual([{ id: p1!.id, kind: "preview", variant: "v1", state: "queued" }]);
    expect((await editOf(id)).jobs.filter((j) => j.kind === "preview").map((j) => j.state)).toEqual(["queued", "failed"]);
    await site(`/api/editor/${id}/stop`, "POST");
    // with no job: every step that failed or was stopped
    expect((await tool(anaKey, "editor_retry", { edit: id })).value.retried.map((j: { variant: string; state: string }) => `${j.variant} ${j.state}`)).toEqual(["v1 queued", "v2 queued"]);
    standIn(2);
    await drain();
    expect((await editOf(id)).jobs.every((j) => j.state === "done")).toBe(true);
    expect(await tool(anaKey, "editor_retry", { edit: id })).toMatchObject({ error: true, text: "No step of this edit failed: editor_run runs it again from a step." });
  });

  it("editor_update changes what the edit was asked for and answers with what the route kept", async () => {
    const id = await edit("Tiny update");
    const first = (await tool(anaKey, "editor_update", { edit: id, name: "Tiny tumbles, take two", brief: "Warm and quick", script: "We roll. Join us.", versions: 25, target_s: 30, broll_folder: "col_a" })).value;
    expect(first).toEqual({ id, name: "Tiny tumbles, take two", changed: ["name", "brief", "script", "versions", "target_s", "broll_folder"], versions: 20, target_s: 30, broll_folder: "col_a", link: `http://localhost/editor/${id}` });
    expect(await editOf(id)).toMatchObject({ name: "Tiny tumbles, take two", brief: "Warm and quick", script: "We roll. Join us.", versions: 20, targetS: 30, brollCollectionId: "col_a" });

    // the same again, and a name that can't be used: nothing changed, and it says so
    expect((await tool(anaKey, "editor_update", { edit: id, versions: 20, name: " " })).value).toMatchObject({ name: "Tiny tumbles, take two", changed: [], note: "Nothing changed: it was so already, or the value could not be used (a name can't be empty)." });
    expect((await tool(anaKey, "editor_update", { edit: id, broll_folder: "none" })).value).toMatchObject({ changed: ["broll_folder"], broll_folder: "none" });
    expect((await editOf(id)).brollCollectionId).toBeNull();
    // a folder that is someone else's, and a call that changes nothing
    expect(await tool(anaKey, "editor_update", { edit: id, broll_folder: "col_n" })).toMatchObject({ error: true, text: "Not found, or not this account's." });
    expect(await tool(anaKey, "editor_update", { edit: id })).toMatchObject({ error: true, text: "Nothing to change: give name, brief, script, versions, target_s, broll_folder, animation_style, intro, flags, steps, add_sources, add_steps or remove_steps." });

    // once drafts are cut, a new brief says how it gets used, and broll_folder recommends from broll (preserving V1)
    standIn();
    await site(`/api/editor/${id}/run`, "POST", {});
    await drain();
    expect((await tool(anaKey, "editor_update", { edit: id, brief: "Calm and slow" })).value.note).toBe("The drafts are as they were: editor_run from script cuts them again with this.");
    expect((await tool(anaKey, "editor_update", { edit: id, broll_folder: "col_a" })).value.note).toBe("The drafts are as they were: editor_run from broll updates B-roll (and cards) while keeping the speaker cut intact.");
    expect((await tool(anaKey, "editor_update", { edit: id, brief: "Full-bleed B-roll only", broll_folder: "none" })).value.note).toBe(
      "The drafts are as they were: editor_run from broll updates B-roll (and cards) while keeping the existing V1 speaker cut intact; only use editor_run from script if you want to recut V1 from scratch.",
    );
    expect((await tool(anaKey, "editor_update", { edit: id, name: "Tiny tumbles" })).value.note).toBeUndefined();

    // attaching an animation style directly to the edit queues cards on existing drafts
    const anim = (await tool(anaKey, "animation_style_save", { name: "Tiny pop" })).value;
    const withAnim = (await tool(anaKey, "editor_update", { edit: id, animation_style: "Tiny pop" })).value;
    expect(withAnim).toMatchObject({
      changed: ["animation_style"],
      animation_style: anim.id,
      queued: true,
      note: expect.stringContaining("Animated cards are queued for the existing drafts and will update Review once finished."),
    });
    expect(withAnim.note).toContain("End your reply");
    expect((await editOf(id)).jobs.some((j) => j.kind === "cards" && j.variant === "v1")).toBe(true);
    await drain();

    // editor_run from broll fans out to live drafts (preserving V1) instead of queueing an empty-variant no-op
    expect((await tool(anaKey, "editor_run", { edit: id, kind: "broll" })).value).toMatchObject({ status: "queued", from: "broll" });
    expect((await editOf(id)).jobs.some((j) => j.kind === "broll" && j.variant === "v1" && j.state === "queued")).toBe(true);
    await drain();
  });

  it("editor_update adds footage sent later to the same edit, and refuses a clip it can't read", async () => {
    libraryDb().exec(`
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_b', 'lib_a', 'video', 'Tiny screen recording', 'ana', 0), ('ast_n', 'lib_n', 'video', 'Theirs', 'nico', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_b', 'ast_b', 1, 'kb', 1, 'xb', 'ready', 'ana', 0), ('ver_n', 'ast_n', 1, 'kn', 1, 'xn', 'ready', 'nico', 0);
    `);
    const id = await edit("Tiny follow-up");
    // not cut yet: it simply joins the edit's footage, with nothing to run again
    expect((await tool(anaKey, "editor_update", { edit: id, add_sources: ["ver_b", "ver_a"] })).value).toEqual({ id, name: "Tiny follow-up", changed: ["add_sources"], link: `http://localhost/editor/${id}` });
    expect((await editOf(id)).sources).toEqual(["ver_a", "ver_b"]);
    expect(await tool(anaKey, "editor_update", { edit: id, add_sources: ["ver_n"] })).toMatchObject({ error: true, text: "Not found, or not this account's: ver_n. media_search gives each clip's versionId." });
    expect((await editOf(id)).sources).toEqual(["ver_a", "ver_b"]);
  });

  it("editor_update sets post-processing steps (including computer-only steps like face-refine) and queues post on existing drafts", async () => {
    const id = await edit("Tiny polish");
    // before any server or computer reports a step, requesting one explains where to switch it on
    expect(await tool(anaKey, "editor_update", { edit: id, steps: ["face-refine"] })).toMatchObject({
      error: true,
      text: expect.stringContaining("Settings → AI Editor"),
    });

    // simulate a hosted server where Ana's paired Mac reports face-refine in work.steps
    setDeviceWork(mac.device.id, { v: 1, steps: ["face-refine"], at: Date.now() });
    try {
      expect((await tool(anaKey, "editor_get", { edit: id })).value.available_steps).toEqual([
        { id: "face-refine", title: "face-refine", on_computer: true },
      ]);
      // trying flags points to steps when no flags exist
      expect(await tool(anaKey, "editor_update", { edit: id, flags: { "face-refine": true } })).toMatchObject({
        error: true,
        text: expect.stringContaining("This edit's flags: director (Director's pass)"),
      });
      // unknown step is refused with the available list
      expect(await tool(anaKey, "editor_update", { edit: id, steps: ["nope"] })).toMatchObject({
        error: true,
        text: "Unknown step: nope. Available steps: face-refine (face-refine).",
      });

      // cut a draft first, then add face-refine via editor_update: saves edit.steps and queues post for v1
      standIn();
      await site(`/api/editor/${id}/run`, "POST", {});
      await drain();
      const updated = await tool(anaKey, "editor_update", { edit: id, steps: [{ id: "face-refine", values: { smoothing: "strong" } }] });
      expect(updated.error).toBe(false);
      expect(updated.value).toMatchObject({
        changed: ["steps"],
        steps: [{ id: "face-refine", values: { smoothing: "strong" } }],
        note: expect.stringContaining("Post-processing is queued"),
      });
      const after = await editOf(id);
      expect(after.steps).toEqual([{ id: "face-refine", values: { smoothing: "strong" } }]);
      expect(after.jobs.some((j) => j.kind === "post" && j.variant === "v1" && j.state === "queued")).toBe(true);
      expect((await tool(anaKey, "editor_get", { edit: id })).value.steps).toEqual([{ id: "face-refine", values: { smoothing: "strong" } }]);

      // clearing steps with [] saves empty steps and re-queues post
      const cleared = await tool(anaKey, "editor_update", { edit: id, steps: [] });
      expect(cleared.error).toBe(false);
      expect(cleared.value).toMatchObject({ changed: ["steps"], steps: [] });
      expect((await editOf(id)).steps).toEqual([]);
      await drain();

      // changing steps alongside a cut-shaping field (brief) saves both without queueing post on the stale draft
      await saveStep(id, "voice", { ver_a: { adobe: "failed-session-id" } });
      const withBrief = await tool(anaKey, "editor_update", { edit: id, brief: "Tighter pacing", steps: ["face-refine"] });
      expect(withBrief.error).toBe(false);
      expect(withBrief.value.note).toContain("editor_run from script");
      expect((await editOf(id)).jobs.some((j) => j.kind === "post" && j.state === "queued")).toBe(false);
      // changing steps without changing voice keeps failed voice sessions in voice.json intact
      const stepOnly = await tool(anaKey, "editor_update", { edit: id, steps: [] });
      expect(stepOnly.error).toBe(false);
      expect(readStep(id, "voice")).toEqual({ ver_a: { adobe: "failed-session-id" } });
      await drain();

      // an older edit with steps: undefined cleared to [] reports nothing changed and no queued post note
      const meta = readEdit(id)!;
      delete meta.steps;
      await saveEdit(meta);
      const noop = await tool(anaKey, "editor_update", { edit: id, steps: [] });
      expect(noop.error).toBe(false);
      expect(noop.value).toMatchObject({ changed: [], note: expect.stringContaining("Nothing changed") });

      // an edit whose draft uses unprocessed local clips queues no post job, so editor_update does not claim one was queued
      const localId = await edit("Tiny local");
      const v1 = readDraft(id, "v1")!;
      await saveDraft(localId, "v1", {
        ...v1,
        timeline: { ...v1.timeline, sources: { loc1: { versionId: "ver_loc1", name: "cam.mov", fps: 30, tc: 0, dur: 90, w: 1920, h: 1080, local: true } } },
      });
      const localStep = await tool(anaKey, "editor_update", { edit: localId, steps: ["face-refine"] });
      expect(localStep.error).toBe(false);
      expect(localStep.value.changed).toEqual(["steps"]);
      expect(localStep.value.note ?? "").not.toContain("Post-processing is queued");

      // viewOf uses the viewer's own paired computers rather than only the workspace owner's
      const nicoMac = pairDevice("nico", "Nico's Mac");
      setDeviceWork(nicoMac.device.id, { v: 1, steps: ["nico-step"], at: Date.now() });
      try {
        expect(viewOf(readEdit(id)!, "nico").stepDefs).toEqual([{ id: "nico-step", title: "nico-step", onComputer: true }]);
      } finally {
        setDeviceWork(nicoMac.device.id, { v: 1, steps: [], at: Date.now() });
      }
    } finally {
      setDeviceWork(mac.device.id, { v: 1, steps: [], at: Date.now() });
    }
  });

  it("editor_update sets the flags an install's plug-ins declare, and refuses one it does not have with the list", async () => {
    const id = await edit("Tiny flags");
    expect(await tool(anaKey, "editor_update", { edit: id, flags: { "tiny-off": true } })).toMatchObject({ error: true, text: expect.stringContaining("This edit's flags: director (Director's pass)") });
    mountPlugins(app, [definePlugin({ id: "tiny-flags", editFlags: [{ id: "tiny-on", label: "Tiny on", default: true }, { id: "tiny-off", label: "Tiny off" }] })]);
    const list = "flags is {id: true or false}. This edit's flags: director (Director's pass), tiny-on (Tiny on), tiny-off (Tiny off).";
    expect(await tool(anaKey, "editor_update", { edit: id, flags: { "tiny-nope": true } })).toMatchObject({ error: true, text: list });
    expect(await tool(anaKey, "editor_update", { edit: id, flags: { "tiny-off": "yes" } })).toMatchObject({ error: true, text: list });
    expect((await tool(anaKey, "editor_update", { edit: id, flags: { "tiny-off": true } })).value).toMatchObject({ changed: ["flags"], flags: { "tiny-on": true, "tiny-off": true } });
    expect((await editOf(id)).flags).toEqual({ director: true, "tiny-on": true, "tiny-off": true });
  });

  it("editor_get lists a long recording's moments with what is said in each; an edit of takes has no such line", async () => {
    const { id } = (await (await site("/api/editor", "POST", { name: "Tiny talk", sources: ["ver_a"], moments: 3 })).json()) as { id: string };
    await saveStep(id, "plan", {
      lines: [{ id: "M1", text: "Get down on the floor yourself.", takes: [{ first: 1, last: 2, score: 0.9 }] }],
      plans: [{ name: "m1", title: "The first rule", lines: [{ line: "M1", take: { first: 1, last: 2, score: 0.9 } }] }],
      notes: [],
    });
    await saveDraft(id, "m1", { timeline: {} as never, notes: [] });
    expect((await tool(anaKey, "editor_get", { edit: id })).value.drafts).toEqual([{ name: "m1", title: "The first rule", said: "Get down on the floor yourself.", preview: "none" }]);
    const plain = await edit("Tiny takes");
    await saveStep(plain, "plan", { lines: [{ id: "L1", text: "We roll.", takes: [{ first: 1, last: 1, score: 1 }] }], plans: [{ name: "v1", title: "First", lines: [{ line: "L1", take: { first: 1, last: 1, score: 1 } }] }], notes: [] });
    await saveDraft(plain, "v1", { timeline: {} as never, notes: [] });
    expect((await tool(anaKey, "editor_get", { edit: plain })).value.drafts).toEqual([{ name: "v1", title: "First", preview: "none" }]);
  });

  it("editor_delete asks first in the dock, with the edit's name: nothing goes until Yes; an AI key from outside goes straight through", async () => {
    standIn();
    const id = await edit("Tiny goodbye");
    await site(`/api/editor/${id}/run`, "POST", {});
    const t = await turn("Delete that edit");
    const asked = await tool(t.token, "editor_delete", { edit: id });
    expect(asked.error).toBe(false);
    expect(asked.text).toContain('Asked the user: "Move the edit "Tiny goodbye" to the trash? It is still running and will stop." Nothing has been changed.');
    await t.end();
    const reply = (await chat()).at(-1)!;
    expect(reply.steps).toEqual(["Asking before the edit goes to the trash"]);
    expect(reply.confirms!.map((q) => [q.question, q.status])).toEqual([['Move the edit "Tiny goodbye" to the trash? It is still running and will stop.', "waiting"]]);
    expect((await site(`/api/editor/${id}`)).status).toBe(200);
    expect((await editOf(id)).jobs).toMatchObject([{ kind: "analyze", state: "queued" }]);

    expect((await app.request(`/api/assistant/confirms/${reply.confirms![0]!.id}`, { method: "POST", ...json({ yes: true }, { cookie: anaCookie }) })).status).toBe(200);
    expect((await site(`/api/editor/${id}`)).status).toBe(404);
    expect(((await (await site("/api/editor")).json()) as Array<{ id: string }>).map((e) => e.id)).not.toContain(id);
    await drain();

    const other = await edit("Tiny farewell");
    expect((await tool(anaKey, "editor_delete", { edit: other })).value).toEqual({ id: other, name: "Tiny farewell", trashed: true });
    expect((await site(`/api/editor/${other}`)).status).toBe(404);
  });

  it("editor_cut reads a draft's timeline as Review shows it and cuts edits into its next version: all as given or none, refused in the page's words", async () => {
    const id = await edit("Tiny tour");
    // three shots of one take with their voices, drafted and filed in Review as the page's own steps do it
    const tracks = emptyTracks();
    for (const k of [0, 1, 2]) {
      tracks.V1.items.push({ src: "ver_a", in: k * 100, len: 30, rec: k * 30, link: `c${k}` });
      tracks.A1.items.push({ src: "ver_a", in: k * 100, len: 30, rec: k * 30, link: `c${k}` });
    }
    const timeline = { name: "Tiny tour v1", fps: 30, width: 1080, height: 1920, tracks, markers: [], sources: { ver_a: { versionId: "ver_a", name: "Take 1", fps: 30, tc: 0, dur: 900, w: 1080, h: 1920 } } };
    await saveDraft(id, "v1", { timeline, notes: [] });
    expect(await tool(anaKey, "editor_cut", { edit: id, draft: "v1" })).toMatchObject({ error: true, text: "The draft v1 has no preview in Review yet: editor_get says where each draft's preview is." });
    const filed = (await addVersion(undefined, { owner: "ana", name: "Tiny tour v1.mp4", mime: "video/mp4", bytes: 1, draft: { edit: id, name: "v1" } }, (dest) => writeFile(dest, "x")))!;
    const at = { assetId: filed.meta.id, n: filed.n };
    await fileTimelineView(at.assetId, at.n, "v1-1.view.json", draftView(timeline, { ver_a: [{ w: "Hello", s: 0.1, e: 0.5 }, { w: "there", s: 0.5, e: 0.9 }] }));
    await saveStep(id, "review", { v1: at });
    await saveFiled(id, at.assetId, at.n, { variant: "v1", timeline });

    // read: the clips by key with their words, and how to write edits
    const read = (await tool(anaKey, "editor_cut", { edit: id, draft: "v1" })).value;
    expect(read).toMatchObject({ id, name: "Tiny tour", draft: "v1", version: at.n, fps: 30, words: [["Hello", 3, 15], ["there", 15, 27]], link: expect.stringContaining(`/review/${at.assetId}?v=${at.n}`) });
    expect(read.clips.map((c: { key: string }) => c.key)).toEqual(["V1:0", "V1:30", "V1:60", "A1:0", "A1:30", "A1:60"]);
    expect(read.clips[0]).toEqual({ key: "V1:0", at: "0:00.00", frames: 30, label: "Hello there", from: "Take 1", more: [0, 870] });
    expect(read.how).toContain("All the edits are made or none");
    expect(await tool(nicoKey, "editor_cut", { edit: id, draft: "v1" })).toMatchObject({ error: true, text: "Not found, or not this account's." });

    // an edit the route would drop or half-read is refused here, and one it refuses comes back in its own words
    const cut = (edits: unknown) => tool(anaKey, "editor_cut", { edit: id, draft: "v1", edits });
    expect((await cut([])).text).toContain("edits is a list with one edit per clip");
    expect((await cut([{ key: "V1:30", trim: -5 }])).text).toContain("Take 1: an edit has no trim.");
    expect((await cut([{ key: "V1:0", head: -2.5 }])).text).toContain("Hello there:");
    expect((await cut([{ key: "V1:0", remove: true }, { key: "V1:0", tail: -3 }])).text).toBe("Hello there: two edits name this clip. Give one edit per clip.");
    expect((await cut([{ key: "V1:30", remove: false, head: 0 }])).text).toContain("Take 1: this edit changes nothing");
    expect(await cut([{ key: "V1:30", remove: true }, { key: "A1:0", track: "A2" }])).toMatchObject({ error: true });
    expect(await cut([{ key: "V1:31", remove: true }])).toMatchObject({ error: true, text: "V1:31 is not on this version's timeline" });
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items).toHaveLength(3);

    // in a reply of the assistant's: the cut is made, its card opens the cut in Review, and its next version is queued
    const t = await turn("Take the second line out and start the third a little later");
    const done = await tool(t.token, "editor_cut", { edit: id, draft: "v1", edits: [{ key: "V1:30", remove: true }, { key: "V1:60", head: -10, tail: 0 }] });
    await t.end();
    expect(done.value).toMatchObject({ id, name: "Tiny tour", draft: "v1", from_version: at.n, edits: 2, link: expect.stringContaining(`/review/${at.assetId}`) });
    // and the answer shows the cut as it now stands: two shots with their voices, the third 10 frames shorter and moved up
    expect(done.value.now).toEqual([
      { track: "V1", at: "0:00.00", frames: 30, from: "Take 1" }, { track: "V1", at: "0:01.00", frames: 20, from: "Take 1" },
      { track: "A1", at: "0:00.00", frames: 30, from: "Take 1" }, { track: "A1", at: "0:01.00", frames: 20, from: "Take 1" },
    ]);
    expect(readDraft(id, "v1")!.timeline.tracks.V1.items.map((i) => [i.rec, i.len, i.in])).toEqual([[0, 30, 0], [30, 20, 210]]);
    expect((await editOf(id)).jobs.filter((j) => j.variant === "v1").map((j) => [j.kind, j.state])).toEqual([["post", "queued"]]);
    expect(await cardOf(`cut:${id}:v1`)).toMatchObject({ kind: "edit", title: "Tiny tour", href: `/review/${at.assetId}`, status: "running", detail: "Making the next version from the timeline edits" });
    // while that version is being made a second cut waits, in the route's words
    expect((await cut([{ key: "V1:0", tail: -3 }])).text).toBe("This version is still being made");
    await site(`/api/editor/${id}/stop`, "POST");
  });

  it("editor_timeline makes an edit with chosen clips laid end to end on v1 and returns its direct timeline link", async () => {
    libraryDb()
      .prepare("UPDATE asset_versions SET probe = ? WHERE id = 'ver_a'")
      .run(JSON.stringify({ duration: 4, width: 1920, height: 1080, fps: 25, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" }));
    const res = await tool(anaKey, "editor_timeline", { name: "Tiny clips", sources: ["ver_a"] });
    expect(res.error).toBe(false);
    expect(res.value).toMatchObject({ draft: "v1", placed: 1, link: expect.stringMatching(/\/editor\/[^/]+\/v1$/) });
    const tl = readDraft(res.value.id, "v1")!.timeline;
    expect(tl.width).toBe(1920);
    expect(tl.height).toBe(1080);
    expect(tl.tracks.V1.items).toEqual([{ src: "ver_a", in: 0, len: 100, rec: 0, link: "c1" }]);
    expect(tl.tracks.A1.items).toEqual([{ src: "ver_a", in: 0, len: 100, rec: 0, link: "c1" }]);
    // another account's clip is refused
    expect(await tool(nicoKey, "editor_timeline", { sources: ["ver_a"] })).toMatchObject({ error: true });
  });
});
