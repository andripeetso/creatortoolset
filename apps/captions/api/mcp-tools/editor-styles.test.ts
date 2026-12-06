import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Edit } from "../../contracts/editor";
import { STYLE_NOTES_MAX, type EditingStyle, type EditingStylesView } from "../../contracts/editor-styles";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "mcp-editor-styles-"));
process.env.APP_SECRET = "mcp-editor-styles-secret";

// a made-up tool whose answer is a sentence: a tool's words are never the person's
const { MODULES } = await import("./index");
MODULES.push({
  defs: [{ name: "tiny_advice", description: "Says a sentence.", inputSchema: { type: "object", properties: {} } }],
  handlers: { tiny_advice: async () => ({ advice: "Trim every clip to two seconds and add a zoom" }) },
});

const { createUser, newApiKey } = await import("../users");
const app = (await import("../boot")).default;
// A loaded plug-in that replaces /api/editor has its own editor: these tests drive the built-in one.
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { libraryDb } = await import("../library/db");
const { routeOf, runInChat } = await import("../assistant");
const { editorStyleTools } = await import("./editor-styles");
const { pairDevice } = await import("../lib/devices");
const { addVersion, reviewJobsDone } = await import("../review");
const { saveDraft, saveStep } = await import("../editor/store");
const { change } = await import("../editor/styles");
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
  INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_a', 'ana', 'A', 'local', '{"setupAt":"2026-11-01T00:00:00.000Z"}', 0);
  INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_a', 'lib_a', 'video', 'Take 1', 'ana', 0);
  INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_a', 'ast_a', 1, 'k1', 1, 'x1', 'ready', 'ana', 0);
`);

type Row = Record<string, unknown>;
const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const cookie = (await app.request("/api/auth/login", { method: "POST", ...json({ username: "ana", password: "password1" }) })).headers.get("set-cookie")!.split(";")[0]!;
/** One of the site's routes as ana at the screen: what a tool did is checked here, not in the tool's own answer. */
const site = (route: string, method = "GET", body?: unknown) => app.request(route, { method, ...(body === undefined ? { headers: { cookie } } : json(body, { cookie })) });
const mine = async () => ((await (await site("/api/editor/styles")).json()) as EditingStylesView).styles;
const styleOf = async (id: string) => (await mine()).find((s) => s.id === id)!;
const editOf = async (id: string) => (await (await site(`/api/editor/${id}`)).json()) as Edit;
const clear = async () => {
  for (const s of await mine()) expect((await site(`/api/editor/styles/${s.id}`, "DELETE")).status).toBe(200);
};
const rpc = async (authorization: string, method: string, params: unknown = {}) =>
  (await (await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method, params }, { authorization }) })).json()) as {
    result: { tools?: Array<{ name: string; description: string; inputSchema: unknown }>; content?: Array<{ text: string }>; isError?: boolean };
  };
// what the model reads of each tool (a title and annotations are labels for the AI app around it)
const toolsOf = async (authorization: string) =>
  (await rpc(authorization, "tools/list")).result.tools!.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
const tool = async (authorization: string, name: string, args: Row = {}) => {
  const r = (await rpc(authorization, "tools/call", { name, arguments: args })).result;
  const text = r.content![0]!.text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { error: !!r.isError, text, value: (r.isError || !/^[[{]/.test(text) ? text : JSON.parse(text)) as any };
};
type Job = { id: string; user: string; mcp: { token: string } };
const claim = async () => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as Job;
/** A turn of ana's with the Mac holding its job: the token to call tools as that reply. end(text) ends it with the AI's reply, and waits until the chat shows it. */
const turn = async (text: string) => {
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
  const job = await claim();
  return {
    token: `Bearer ${job.mcp.token}`,
    end: async (said = "Done.") => {
      await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: said }, { authorization: `Bearer ${mac.token}` }) });
      await vi.waitFor(async () => expect(((await (await site("/api/assistant")).json()) as { messages: Array<{ status?: string }> }).messages.at(-1)!.status).toBe("done"));
    },
  };
};
const newChat = async () => expect((await site("/api/assistant", "DELETE")).status).toBe(200);

const NOT_TYPED =
  "Not saved: the notes are not the user's own words in this chat. Send a whole phrase they typed themselves, or a passage of a long text they pasted with this message, word for word, or leave notes out: they write them on the style's sheet (Editor, Editing styles). Use playbook for AI-written editing guidance.";
const SHEET = "http://localhost/editor?tab=styles";

describe.skipIf(rootReplaced)("who is offered the style tools", () => {
  it("editor_style_save is everyone's; editor_style_use comes with the account's first style and goes with its last", async () => {
    const names = async (auth: string) => (await toolsOf(auth)).map((t) => t.name);
    const before = await turn("What can you do?");
    const dock = await toolsOf(before.token);
    const outside = await toolsOf(anaKey);
    await before.end();
    for (const list of [dock, outside]) {
      expect(list.map((t) => t.name)).toContain("editor_style_save");
      expect(list.map((t) => t.name)).not.toContain("editor_style_use");
    }

    const made = (await (await site("/api/editor/styles", "POST", { name: "Tiny first" })).json()) as EditingStyle;
    const withOne = await turn("And now?");
    const dockNow = await toolsOf(withOne.token);
    await withOne.end();
    const use = editorStyleTools.defs.find((d) => d.name === "editor_style_use")!;
    // the one tool more, after editor_style_save, as its file defines it; the rest of both lists is what it was
    for (const [now, was] of [[dockNow, dock], [await toolsOf(anaKey), outside]] as const) {
      expect(now.filter((t) => t.name !== "editor_style_use")).toEqual(was);
      expect(now[now.findIndex((t) => t.name === "editor_style_save") + 1]).toEqual(use);
    }
    // what an account with a style carries on every turn besides: say so in the commit when this number moves
    const bytes = (list: unknown[]) => Buffer.byteLength(JSON.stringify(list));
    expect(bytes(dockNow) - bytes(dock)).toBe(334);
    // another account's style gives this one nothing
    expect(await names(nicoKey)).not.toContain("editor_style_use");

    expect((await site(`/api/editor/styles/${made.id}`, "DELETE")).status).toBe(200);
    const after = await turn("And now?");
    expect(await toolsOf(after.token)).toEqual(dock);
    await after.end();
    expect(await toolsOf(anaKey)).toEqual(outside);
  });
});

describe.skipIf(rootReplaced)("making, changing and picking a style by asking", () => {
  it("the assistant, in a reply: makes one with the person's words as its notes, changes it, copies one from an edit, lists them, and puts one on an edit that has not run", async () => {
    await clear();
    await newChat();
    const t = await turn("Make me an editing style called Tiny fast. Cut it fast with no pauses, and keep the bloopers in. Three versions of 30 seconds, natural pace, strong punch-in.");
    // the notes as the AI sends them: other case and spacing than typed. What is kept is the person's wording
    const made = await tool(t.token, "editor_style_save", { name: "Tiny fast", notes: "cut it FAST   with no pauses, and keep the bloopers in", versions: 3, target_s: 30, pace: "natural", punch: 1.3 });
    expect(made.value).toEqual({ id: expect.any(String), name: "Tiny fast", versions: 3, target_s: 30, pace: "natural", punch: 1.3, size: "footage", has_notes: true, has_playbook: false, made: true, link: `${SHEET}&style=${made.value.id}` });
    const id = made.value.id as string;
    // and the style's sheet opens for the person
    expect(((await (await site("/api/assistant")).json()) as { navigate?: string }).navigate).toBe(`/editor?tab=styles&style=${id}`);
    expect(await styleOf(id)).toMatchObject({ name: "Tiny fast", notes: "Cut it fast with no pauses, and keep the bloopers in", versions: 3, targetS: 30, pace: "natural", punch: 1.3 });

    // a change, by id or by name: only what is sent moves; a number is kept as the route keeps it
    expect((await tool(t.token, "editor_style_save", { id, versions: 9, pace: "tight" })).value).toMatchObject({ id, versions: 5, pace: "tight", target_s: 30 });
    expect((await tool(t.token, "editor_style_save", { id: "tiny FAST", name: "Tiny faster" })).value).toMatchObject({ id, name: "Tiny faster" });
    // the working size: all offered aspect ratios, or the footage's own
    for (const [key, expected] of [
      ["1920x1080", { w: 1920, h: 1080 }],
      ["3840x2160", { w: 3840, h: 2160 }],
      ["1080x1080", { w: 1080, h: 1080 }],
      ["1080x1350", { w: 1080, h: 1350 }],
      ["1080x1920", { w: 1080, h: 1920 }],
    ] as const) {
      expect((await tool(t.token, "editor_style_save", { id, size: key })).value).toMatchObject({ id, size: key });
      expect((await styleOf(id)).size).toEqual(expected);
    }
    expect((await tool(t.token, "editor_style_save", { id, size: "footage" })).value).toMatchObject({ id, size: "footage" });
    expect((await styleOf(id)).size).toBeNull();
    expect((await styleOf(id)).notes).toBe("Cut it fast with no pauses, and keep the bloopers in");
    expect(await tool(t.token, "editor_style_save", { id })).toMatchObject({ error: true, text: "Nothing to change: give name, versions, target_s, pace, punch, passes, size, animation_style, notes or playbook." });
    // attaching an animation style by name and clearing it back to none
    const anim = (await tool(t.token, "animation_style_save", { name: "Tiny cards" })).value;
    expect(anim.note).toContain("animation_style");
    expect((await tool(t.token, "editor_style_save", { id, animation_style: "tiny cards" })).value).toMatchObject({ id, animation_style: anim.id });
    expect((await styleOf(id)).animation).toBe(anim.id);
    expect((await tool(t.token, "editor_style_save", { id, animation_style: "none" })).value).not.toHaveProperty("animation_style");
    expect((await styleOf(id)).animation).toBeNull();
    expect(await tool(t.token, "editor_style_save", { notes: "Cut it fast with no pauses" })).toMatchObject({ error: true, text: "Give the new style a name." });
    expect(await tool(t.token, "editor_style_save", { id: "nope", versions: 2 })).toMatchObject({ error: true, text: `No style has that id or name. The user's styles: Tiny faster (${id}).` });
    expect(await tool(t.token, "editor_style_save", { id, pace: "slow" })).toMatchObject({ error: true, text: "pace is one of tight, natural" });

    // a copy of an edit's choices: never its brief or script
    const from = ((await (await site("/api/editor", "POST", { name: "Tiny source", sources: ["ver_a"], versions: 4, targetS: 20, brief: "A reel for parents of crawlers." })).json()) as { id: string }).id;
    const copied = (await tool(t.token, "editor_style_save", { name: "Like Tiny source", from_edit: from })).value;
    expect(copied).toMatchObject({ name: "Like Tiny source", versions: 4, target_s: 20, has_notes: false, made: true });
    expect(JSON.stringify(await styleOf(copied.id))).not.toContain("crawlers");
    expect(await tool(t.token, "editor_style_save", { id, from_edit: from })).toMatchObject({ error: true, text: "from_edit makes a new style: leave id out." });
    expect(await tool(t.token, "editor_style_save", { name: "Nobody's", from_edit: "nope" })).toMatchObject({ error: true, text: "Not found, or not this account's." });

    // the list: each style's choices, never its notes
    const listed = await tool(t.token, "editor_style_use");
    expect(listed.value).toEqual({
      styles: [
        { id, name: "Tiny faster", versions: 5, target_s: 30, pace: "tight", punch: 1.3, size: "footage", has_notes: true, has_playbook: false },
        { id: copied.id, name: "Like Tiny source", versions: 4, target_s: 20, pace: "tight", punch: 1.15, size: "footage", has_notes: false, has_playbook: false },
      ],
      link: SHEET,
    });
    expect(listed.text).not.toContain("bloopers");

    // on an edit that has not run: made without starting, the style put on, then run
    const edit = (await tool(t.token, "editor_create", { sources: ["ver_a"], name: "Tiny styled", start: false })).value.id as string;
    expect((await editOf(edit)).style).toBeUndefined();
    expect((await tool(t.token, "editor_style_use", { edit, style: "tiny faster" })).value).toEqual({ id: edit, name: "Tiny styled", versions: 5, target_s: 30, style: "Tiny faster", link: `http://localhost/editor/${edit}` });
    expect(await editOf(edit)).toMatchObject({ versions: 5, targetS: 30, style: { id, name: "Tiny faster", notes: "Cut it fast with no pauses, and keep the bloopers in", pace: "tight" } });
    expect(await tool(t.token, "editor_style_use", { edit })).toMatchObject({ error: true, text: "Give style: a style's id or name, or none to take the edit's style off." });
    expect((await editOf(edit)).style?.id).toBe(id);
    expect(await tool(t.token, "editor_style_use", { style: id })).toMatchObject({ error: true, text: "Give the edit's id: editor_list lists them." });
    expect((await tool(t.token, "editor_style_use", { edit, style: "none" })).value).toMatchObject({ id: edit, style: "none" });
    expect((await editOf(edit)).style).toBeUndefined();
    await t.end();
    // the reply's token ends with the reply, and reaches no route by itself
    expect((await app.request("/api/editor/styles", { headers: { authorization: t.token } })).status).toBe(401);
  });

  it("the person's own AI, with an access key: the same five, and its notes are theirs to write", async () => {
    await clear();
    const made = (await tool(anaKey, "editor_style_save", { name: "Tiny calm", notes: "Leave the pauses in. Slow and warm.", target_s: 45 })).value;
    expect(made).toMatchObject({ name: "Tiny calm", versions: 1, target_s: 45, pace: "tight", punch: 1.15, has_notes: true, made: true });
    expect((await styleOf(made.id)).notes).toBe("Leave the pauses in. Slow and warm.");
    expect((await tool(anaKey, "editor_style_save", { id: made.id, punch: 1 })).value).toMatchObject({ id: made.id, punch: 1 });
    const from = ((await (await site("/api/editor", "POST", { name: "Tiny source", sources: ["ver_a"], versions: 2 })).json()) as { id: string }).id;
    const copied = (await tool(anaKey, "editor_style_save", { name: "Tiny copy", from_edit: from })).value;
    expect(copied).toMatchObject({ versions: 2, made: true });
    expect((await tool(anaKey, "editor_style_use")).value.styles.map((s: Row) => s.name)).toEqual(["Tiny calm", "Tiny copy"]);
    const edit = (await tool(anaKey, "editor_create", { sources: ["ver_a"], name: "Tiny keyed", start: false })).value.id as string;
    expect((await tool(anaKey, "editor_style_use", { edit, style: made.id })).value).toMatchObject({ id: edit, style: "Tiny calm", target_s: 45 });
    expect((await editOf(edit)).style).toMatchObject({ id: made.id, notes: "Leave the pauses in. Slow and warm." });
    // editor_create puts the style on as it makes the edit, by name in any case or by id; a name it doesn't know is refused
    const named = (await tool(anaKey, "editor_create", { sources: ["ver_a"], name: "Tiny named", style: "tiny CALM", start: false })).value.id as string;
    expect((await editOf(named)).style).toMatchObject({ id: made.id, name: "Tiny calm" });
    expect((await editOf((await tool(anaKey, "editor_create", { sources: ["ver_a"], style: copied.id, start: false })).value.id as string)).style?.id).toBe(copied.id);
    expect(await tool(anaKey, "editor_create", { sources: ["ver_a"], style: "Hard edit", start: false })).toMatchObject({ error: true, text: expect.stringContaining("No style has that id or name") });

    // another account has neither the styles nor the edit
    expect((await tool(nicoKey, "editor_style_use")).value).toEqual({ styles: [], link: SHEET });
    expect(await tool(nicoKey, "editor_style_use", { edit, style: made.id })).toMatchObject({ error: true, text: "The user has no editing style yet: editor_style_save makes one." });
    expect(await tool(nicoKey, "editor_style_save", { id: made.id, versions: 5 })).toMatchObject({ error: true, text: "The user has no editing style yet: editor_style_save makes one." });
    expect(await tool(nicoKey, "editor_style_save", { name: "Not mine", from_edit: from })).toMatchObject({ error: true, text: "Not found, or not this account's." });
    expect((await styleOf(made.id)).versions).toBe(1);
  });
});

describe.skipIf(rootReplaced)("a style's notes are the person's own words", () => {
  const refused = { error: true, text: NOT_TYPED };

  it("words the AI wrote, a tool's answer, its own earlier reply and another chat's message are refused, and nothing is saved", async () => {
    await clear();
    await newChat();
    const a = await turn("Always keep the bloopers in the cut");
    await a.end("Short clips with a zoom on every laugh work best for you.");
    await newChat();
    const b = await turn("Make me a style for my reels, you decide how");
    expect((await tool(b.token, "tiny_advice")).error).toBe(false);
    // made up by the AI
    expect(await tool(b.token, "editor_style_save", { name: "Tiny guess", notes: "Fast cuts with a punch-in on every joke" })).toMatchObject(refused);
    // a tool's answer
    expect(await tool(b.token, "editor_style_save", { name: "Tiny guess", notes: "Trim every clip to two seconds and add a zoom" })).toMatchObject(refused);
    // typed by the person, but in another chat
    expect(await tool(b.token, "editor_style_save", { name: "Tiny guess", notes: "Always keep the bloopers in the cut" })).toMatchObject(refused);
    // their words with the AI's added
    expect(await tool(b.token, "editor_style_save", { name: "Tiny guess", notes: "Make me a style for my reels, with fast cuts" })).toMatchObject(refused);
    await b.end("Short clips with a zoom on every laugh.");
    // the AI's own reply, a turn later
    const c = await turn("Yes, save that");
    expect(await tool(c.token, "editor_style_save", { name: "Tiny guess", notes: "Short clips with a zoom on every laugh" })).toMatchObject(refused);
    expect(await mine()).toEqual([]);
    // without notes the same save goes through: the name and the numbers need no check
    expect((await tool(c.token, "editor_style_save", { name: "Tiny guess", versions: 2 })).value).toMatchObject({ name: "Tiny guess", versions: 2, has_notes: false, made: true });
    await c.end();
  });

  it("an answer button they pressed is the AI's wording: refused; and notes are never put together a word at a time", async () => {
    await clear();
    await newChat();
    const a = await turn("How should my reels be cut?");
    expect((await tool(a.token, "offer_choices", { choices: ["Cut on every breath", "Leave the pauses in"] })).error).toBe(false);
    await a.end("Fast or calm?");
    // the press sends the button's words as their message
    const b = await turn("Cut on every breath");
    expect(await tool(b.token, "editor_style_save", { name: "Tiny pressed", notes: "Cut on every breath" })).toMatchObject(refused);
    await b.end();
    const c = await turn("I want it to feel like a slow morning with no music at all");
    const id = (await tool(c.token, "editor_style_save", { name: "Tiny morning" })).value.id as string;
    // single words of theirs, sent one call each, would spell a sentence they never wrote
    for (const word of ["no", "slow", "music", "all", "morning"]) expect(await tool(c.token, "editor_style_save", { id, notes: word }), word).toMatchObject(refused);
    expect(await tool(c.token, "editor_style_save", { name: "Tiny words", notes: "music" })).toMatchObject(refused);
    expect((await styleOf(id)).notes).toBe("");
    // a whole phrase of theirs is kept, in their wording
    expect((await tool(c.token, "editor_style_save", { id, notes: "a SLOW morning with no music at all" })).value).toMatchObject({ id, has_notes: true });
    expect((await styleOf(id)).notes).toBe("a slow morning with no music at all");
    await c.end();
  });

  it("a change adds the person's words under the notes the style has: what they wrote before stays, the same line is not added twice, and nothing is dropped at the cap", async () => {
    await clear();
    await newChat();
    const own = (await (await site("/api/editor/styles", "POST", { name: "Tiny mine", notes: "Open on the result." })).json()) as EditingStyle;
    const t = await turn("On Tiny mine, never use jump cuts in the middle of a sentence");
    const added = (await tool(t.token, "editor_style_save", { id: own.id, notes: "never use jump cuts in the middle of a sentence" })).value;
    expect(added).toMatchObject({ id: own.id, has_notes: true, note: "The words were added under the style's notes. The user rewrites or shortens the notes on the style's sheet." });
    expect((await styleOf(own.id)).notes).toBe("Open on the result.\nnever use jump cuts in the middle of a sentence");
    await tool(t.token, "editor_style_save", { id: own.id, notes: "Never use jump cuts in the middle of a sentence" });
    expect((await styleOf(own.id)).notes).toBe("Open on the result.\nnever use jump cuts in the middle of a sentence");
    // the AI's words on a change are refused as on a new style, and the notes stay
    expect(await tool(t.token, "editor_style_save", { id: own.id, notes: "Add a whoosh on every cut" })).toMatchObject(refused);
    expect((await styleOf(own.id)).notes).toBe("Open on the result.\nnever use jump cuts in the middle of a sentence");

    // full notes: the line does not fit, the save is refused in words, and the notes are whole
    const full = "x".repeat(STYLE_NOTES_MAX - 10);
    expect((await site(`/api/editor/styles/${own.id}`, "PUT", { notes: full })).status).toBe(200);
    expect(await tool(t.token, "editor_style_save", { id: own.id, notes: "never use jump cuts in the middle of a sentence" })).toMatchObject({ error: true, text: `The notes are at most ${STYLE_NOTES_MAX} characters` });
    expect((await styleOf(own.id)).notes).toBe(full);
    await t.end();
  });

  it("a scheduled run has nobody typing: it saves no notes, not even its own prompt's words", async () => {
    await clear();
    const run = runInChat("ana", { task: { id: "t1", name: "Weekly" }, prompt: "Make a style that keeps every pause in the cut", preface: "", fresh: true, route: routeOf("ana", false)!, url: "http://localhost/api/mcp" });
    const job = await claim();
    expect(await tool(`Bearer ${job.mcp.token}`, "editor_style_save", { name: "Tiny weekly", notes: "keeps every pause in the cut" })).toMatchObject(refused);
    await app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Done." }, { authorization: `Bearer ${mac.token}` }) });
    await run;
    expect(await mine()).toEqual([]);
  });

  it("the same save from the person's own page, and from their own AI with an access key, is kept as sent", async () => {
    await clear();
    const words = "Fast cuts with a punch-in on every joke";
    const page = (await (await site("/api/editor/styles", "POST", { name: "Tiny page", notes: words })).json()) as EditingStyle;
    expect(page.notes).toBe(words);
    // the page replaces the notes: that is the sheet's own save
    expect(((await (await site(`/api/editor/styles/${page.id}`, "PUT", { notes: "Slower." })).json()) as EditingStyle).notes).toBe("Slower.");
    const keyed = (await tool(anaKey, "editor_style_save", { name: "Tiny keyed", notes: words })).value;
    expect((await styleOf(keyed.id)).notes).toBe(words);
    expect((await tool(anaKey, "editor_style_save", { id: keyed.id, notes: "Add a whoosh on every cut" })).value).toMatchObject({ has_notes: true });
    expect((await styleOf(keyed.id)).notes).toBe(`${words}\nAdd a whoosh on every cut`);
  });
});

describe.skipIf(rootReplaced)("a style that learns, from the chat", () => {
  const refused = { error: true, text: NOT_TYPED };
  const pb = { text: "A hard edit: 0.4 to 0.8 s a shot, flash and shake on the drops, no shot longer than 2 s.", sources: [{ title: "How hard edits are cut", url: "https://example.com/hard-edits" }] };

  it("a researched playbook saved in a reply is the AI's and opens nothing; the notes are still the person's words only", async () => {
    await clear();
    await newChat();
    const own = (await (await site("/api/editor/styles", "POST", { name: "Tiny hard" })).json()) as EditingStyle;
    const t = await turn("Make a hard edit of my gameplay clips");
    expect((await tool(t.token, "editor_style_save", { id: own.id, playbook: pb })).value).toMatchObject({ id: own.id, has_notes: false, has_playbook: true });
    expect(await styleOf(own.id)).toMatchObject({ notes: "", playbook: { ...pb, by: "ai" } });
    expect(((await (await site("/api/assistant")).json()) as { navigate?: string }).navigate).not.toBe(`/editor?tab=styles&style=${own.id}`);
    // notes the AI wrote refuse the whole save, as before
    expect(await tool(t.token, "editor_style_save", { id: own.id, notes: "Cut on every beat with a flash", playbook: { ...pb, text: "Other" } })).toMatchObject(refused);
    expect((await styleOf(own.id)).playbook!.text).toBe(pb.text);
    // changed at the person's screen it is theirs, and the chat can't replace it
    expect((await site(`/api/editor/styles/${own.id}`, "PUT", { playbook: { ...pb, text: "Mine." } })).status).toBe(200);
    expect(await tool(t.token, "editor_style_save", { id: own.id, playbook: pb })).toMatchObject({ error: true, text: expect.stringContaining("the user changed this style's playbook themselves") });
    expect((await styleOf(own.id)).playbook).toMatchObject({ text: "Mine.", by: "person" });
    await t.end();
  });

  it("an approval in the chat teaches the edit's style only with words the person typed in it", async () => {
    await clear();
    await newChat();
    const s = (await (await site("/api/editor/styles", "POST", { name: "Tiny hard" })).json()) as EditingStyle;
    const edit = ((await (await site("/api/editor", "POST", { name: "Tiny clip", sources: ["ver_a"], style: s.id })).json()) as { id: string }).id;
    const shot = (rec: number) => ({ src: "ver_a", in: rec, len: 15, rec });
    await saveDraft(edit, "v1", {
      timeline: { name: "v1", fps: 30, width: 1080, height: 1920, sources: {}, markers: [], tracks: { V1: { name: "Shots", items: [0, 15, 30, 45].map(shot) }, V2: { name: "B-roll", items: [] }, A1: { name: "Voice", items: [] }, A2: { name: "Music", items: [] }, A3: { name: "SFX", items: [] } } },
      notes: [],
    });
    const added = await addVersion(undefined, { owner: "ana", name: "Tiny clip v1.mp4", mime: "video/mp4", bytes: 1 }, async () => {});
    await reviewJobsDone();
    await saveStep(edit, "review", { v1: { assetId: added!.meta.id, n: 2 } });
    const learned = async () => (await styleOf(s.id)).learned ?? [];

    const t = await turn("Love it, approve this one");
    // words the AI wrote, or none: approved, and the style learns nothing
    for (const words of ["Approved, great work on this", undefined]) {
      expect((await tool(t.token, "review_set_approval", { link: added!.meta.id, status: "approved", ...(words ? { words } : {}) })).value).toMatchObject({ id: added!.meta.id, approval: "approved" });
      expect(await learned()).toEqual([]);
    }
    // the person's own words: it learns, and the answer says nothing about it (an owner's Approve also says where Finals stands)
    const answer = (await tool(t.token, "review_set_approval", { link: added!.meta.id, status: "approved", words: "love it, approve this one" })).value;
    expect(Object.keys(answer)).toEqual(["id", "name", "approval", "finals"]);
    expect(await learned()).toEqual([{ editId: edit, workspaceId: expect.any(String), at: expect.any(Number), rounds: 1, notes: [], cut: { seconds: 2, shots: 4, avgShotS: 0.5, fxPerShot: 0, sourcesUsed: 1 } }]);
    await t.end();

    // a message shorter than a quote is taken only whole
    const ok = await turn("Ship it");
    await tool(ok.token, "review_set_approval", { link: added!.meta.id, status: "needs_review" });
    // the entry taken off by hand (× on the style's page would keep the edit from teaching it again)
    change("ana", (f) => void (f.editing.find((x) => x.id === s.id)!.learned = []));
    await tool(ok.token, "review_set_approval", { link: added!.meta.id, status: "approved", words: "ship" });
    expect(await learned()).toEqual([]);
    await tool(ok.token, "review_set_approval", { link: added!.meta.id, status: "approved", words: "ship it" });
    expect((await learned()).map((l) => l.editId)).toEqual([edit]);
    await ok.end();
  });
});

describe("F3: elevenLabsFailure 403 -> 400 and sfx_add short-circuit", () => {
  it("maps ElevenLabs 403 to non-retryable status 400 with permissions guidance (not 502)", async () => {
    const { elevenLabsFailure } = await import("../editor/voice");
    const withBody = elevenLabsFailure(
      403,
      JSON.stringify({ detail: { status: "missing_permissions", message: "The API key is missing sound_generation" } }),
      "k",
      "Sound effects in the Editor",
      "sound effect",
    );
    expect(withBody).toEqual({
      status: 400,
      message: "ElevenLabs refused the key (The API key is missing sound_generation): check permissions in Settings → API keys",
    });
    const emptyBody = elevenLabsFailure(403, "", "k", "Sound effects in the Editor", "sound effect");
    expect(emptyBody).toEqual({
      status: 400,
      message: "ElevenLabs refused the key (missing permissions): check permissions in Settings → API keys",
    });
  });

  it("short-circuits remaining sfx_add calls on first 400/403 error and points to find_sound_effects / media_search", async () => {
    const { editorAgentTools } = await import("./editor-agent");
    const editId = "22222222-2222-4222-8222-222222222222";
    const tl = {
      fps: 30,
      width: 1080,
      height: 1920,
      tracks: { V1: { items: [{ key: "V1:0", track: "V1", src: "v", in: 0, rec: 0, len: 600, label: "S" }] }, A1: { items: [] }, V2: { items: [] }, A2: { items: [] }, A3: { items: [] } },
      sources: { v: { name: "S", fps: 30, dur: 600 } },
    };
    const tlView = {
      name: "Cut",
      fps: 30,
      duration: 600,
      width: 1080,
      height: 1920,
      tracks: [{ id: "V1", items: [{ key: "V1:0", track: "V1", rec: 0, len: 600, label: "S" }] }],
      words: [],
    };
    let sfxCalls = 0;
    const ctx = {
      user: { username: "ana" },
      origin: "http://test",
      api: async () => new Response(null),
      json: async (p: string) => {
        if (p === `/api/editor/${editId}`) return { id: editId, name: "Cut", drafts: ["v1"], previews: { v1: { assetId: "ast", n: 1 } } };
        if (p === `/api/editor/${editId}/drafts/v1`) return { timeline: tl };
        if (p === "/api/review/assets/ast/v/1/timeline") return tlView;
        if (p === `/api/editor/${editId}/sfx`) {
          sfxCalls++;
          await new Promise((r) => setTimeout(r, 2));
          throw Object.assign(new Error("ElevenLabs refused the key (missing permissions): check permissions in Settings → API keys"), { status: 400 });
        }
        throw new Error(`unexpected ${p}`);
      },
      sure: async () => {},
      notTheirs: async () => false,
    };
    const sounds = Array.from({ length: 10 }, (_, k) => ({ at: k + 0.5, prompt: `whoosh ${k}` }));
    let caught: Error | null = null;
    try {
      await editorAgentTools.handlers.sfx_add!({ edit: editId, version: "v1", sounds }, ctx as never);
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).not.toBeNull();
    expect(sfxCalls).toBeLessThanOrEqual(2);
    expect(caught!.message).toContain("ElevenLabs refused the key");
    expect(caught!.message).toContain("find_sound_effects");
    expect(caught!.message).toContain("media_search");
    expect(caught!.message).not.toMatch(/ffmpeg|bash|wav/i);
  });
});
