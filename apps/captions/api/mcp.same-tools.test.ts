import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// What the assistant is sent for an account with no editing style: the dock's tool list, an outside AI key's tool list
// and the prompt, compared character for character with a golden file. The golden was written by this same test on
// the commit before the assistant could save a style, so this file must keep running as it is on an older checkout: it
// imports nothing newer than the assistant itself. UPDATE_GOLDEN=1 writes the file from what this checkout sends, with
// the tools in ADDED taken out (so it stays "main without the style tools"); never on a branch that adds a tool.

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "same-tools-"));
process.env.APP_SECRET = "same-tools-secret";

const { createUser, newApiKey } = await import("./users");
const app = (await import("./boot")).default;
const { serverPlugins } = await import("./plugins.gen");
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");

const ana = createUser("ana", "password1");
const fullKey = `Bearer ${newApiKey(ana, "full")}`;
const mac = pairDevice("ana", "Ana's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ana");

type Tool = { name: string; description: string; inputSchema: unknown };
type Golden = { system: string; user: string; dock: Tool[]; outside: string[] };
const json = (body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const toolsOf = async (authorization: string) =>
  ((await (await app.request("/api/mcp", json({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { authorization }))).json()) as { result: { tools: Tool[] } }).result.tools
    // what the model reads of each tool; a title and annotations are labels for the AI app around it
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

const file = path.join(import.meta.dirname, "golden", "assistant-no-style.json");
/** The tools every account gets since: the list is main's with these in it and nothing else moved. */
const ADDED = ["workspace_files", "workshop_project_update", "channel_posts", "find_sound_effects", "editor_feedback", "editor_cut", "editor_timeline", "editor_style_save", "editor_style_propose", "animation_style_save", "voice_make", "editor_view", "editor_takes", "broll_search", "editor_patch", "card_make", "sfx_add", "editor_render", "editor_history", "editor_restore", "editor_look", "editor_critique", "editor_rebuild", "editor_answer", "editor_step_use", "design_get", "design_make", "design_update", "carousel_style_save"];
/** The tools only the app's own assistant gets since: an outside AI key is never given them, so its list does not move. */
const DOCK_ADDED = ["folder_list", "chats_list", "chat_read"];
/** The tools only an outside AI key gets since: the dock never gets them (upload_file would upload raw files from a chat). */
const OUTSIDE_ADDED = ["upload_file"];
/** The assistant's tools an outside AI key gets since, with the same definition as the dock's. */
const OPENED = ["use_file"];
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

// a plug-in adds its own tools and guide: the golden is the app's own, with none loaded
describe.skipIf(serverPlugins.length > 0)("an account with no editing style", () => {
  it("gets main's prompt and main's tool list plus editor_style_save, in the dock and on an outside AI key", async () => {
    const cookie = (await app.request("/api/auth/login", json({ username: "ana", password: "password1" }))).headers.get("set-cookie")!.split(";")[0]!;
    expect((await app.request("/api/assistant/turn", json({ text: "What can you do?" }, { cookie }))).status).toBe(202);
    const job = (await (await app.request("/api/devices/relay/wait", json({}, { authorization: `Bearer ${mac.token}` }))).json()) as { id: string; system: string; user: string; mcp: { token: string } };
    const dock = await toolsOf(`Bearer ${job.mcp.token}`);
    const outside = await toolsOf(fullKey);
    await app.request(`/api/devices/relay/${job.id}/done`, json({ text: "Done." }, { authorization: `Bearer ${mac.token}` }));

    const main = (list: Tool[]) => list.filter((t) => !ADDED.includes(t.name) && !DOCK_ADDED.includes(t.name));
    const mainOutside = (list: Tool[]) => main(list).filter((t) => !OPENED.includes(t.name) && !OUTSIDE_ADDED.includes(t.name));
    if (process.env.UPDATE_GOLDEN) writeFileSync(file, `${JSON.stringify({ system: job.system, user: job.user, dock: main(dock), outside: mainOutside(outside).map((t) => t.name) } satisfies Golden, null, 1)}\n`);
    const golden = JSON.parse(readFileSync(file, "utf8")) as Golden;

    expect(job.system).toBe(golden.system);
    expect(job.user).toBe(golden.user);
    // every tool main lists, in main's order, each definition character for character
    expect(JSON.stringify(main(dock))).toBe(JSON.stringify(golden.dock));
    expect(JSON.stringify(mainOutside(outside))).toBe(JSON.stringify(golden.outside.map((name) => golden.dock.find((t) => t.name === name))));
    if (process.env.UPDATE_GOLDEN) return;

    // what is new: these tools, the same definitions for both callers
    expect(dock.filter((t) => ADDED.includes(t.name)).map((t) => t.name)).toEqual(ADDED);
    expect(outside.filter((t) => ADDED.includes(t.name))).toEqual(dock.filter((t) => ADDED.includes(t.name)));
    expect(outside.filter((t) => OPENED.includes(t.name))).toEqual(dock.filter((t) => OPENED.includes(t.name)));
    // and these for the app's own assistant alone
    expect(dock.filter((t) => DOCK_ADDED.includes(t.name)).map((t) => t.name)).toEqual(DOCK_ADDED);
    expect(outside.some((t) => DOCK_ADDED.includes(t.name))).toBe(false);
    // and these for an outside key alone
    expect(outside.filter((t) => OUTSIDE_ADDED.includes(t.name)).map((t) => t.name)).toEqual(OUTSIDE_ADDED);
    expect(dock.some((t) => OUTSIDE_ADDED.includes(t.name))).toBe(false);
    // folder_list looks through folders on the person's computer: an outside key can't call it either
    const called = await (await app.request("/api/mcp", json({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "folder_list", arguments: { path: "/tmp" } } }, { authorization: fullKey }))).text();
    expect(called).toContain("folder_list is for the assistant only.");
    // what every turn of every person now carries: say so in the commit when a number moves
    const def = dock.find((t) => t.name === "editor_style_save")!;
    expect(Buffer.byteLength(def.description)).toBeLessThanOrEqual(300);
    expect(Buffer.byteLength(def.description)).toBe(264);
    // the description, the name and ten typed fields (those alone are 387 bytes; size is 52, passes 28), and the comma before it in the
    // list: 534; upload_file adds 345 (its 182-byte description, path and size); channel_posts 426 (the connected
    // social accounts' numbers and posts, read again first when over an hour old; its 279-byte description, platform and refresh)
    // design_get, design_make and design_update add 2084 (the Designer's three tools: find and read a design, start
    // one, change its frames and single layers and copy a video's moment in; their 473-, 355- and 511-byte descriptions as they are now; design_update's name renames a design;
    // design_get's outline reads a big design as ids, kinds, names and words; design_update's notes name the change each is about, and as names a new frame or layer for the changes after it). Reading is a tool of its
    // own so an AI app outside does not ask before every look. How a design is written and changed is not in them:
    // design_get hands it over when a design is read, so it costs nothing on a turn that designs nothing
    // editor_cut adds 519 (a draft's timeline as Review shows it, and its edits cut into the next version; its 273-byte
    // description). How edits are written is not in it: the tool hands that over when the timeline is read
    // voice_make adds 497 (the script spoken in one of the person's ElevenLabs voices, a take for a video with nothing filmed; its
    // 315-byte description, text, voice and name)
    // animation_style_save adds 419 (an animation style set up by talking: its 216-byte description, id, name, brief and pictures)
    // carousel_style_save adds 409 (a carousel style, the Designer's looks, set up the same way: its 210-byte description,
    // id, name, brief and pictures). In main's own list instagram_post grew by 67 (pictures: its slides shown) and
    // instagram_search by 25 (a kind with no words lists that kind's most watched), in the golden
    // chats_list and chat_read add 705, in the dock only (one chat looks the person's other chats up: finds them, by
    // words too, and reads one; their 207- and 205-byte descriptions, query, id, limit and before)
    // workshop_project_update adds 699 (a project's name, instructions, colour and language changed in a chat: its 322-byte
    // description, project, name, instructions, the sixteen colours and language); its draft_from adds 158 (instructions
    // drafted from what the user gave, as the project form's Write it for me does); its theirs adds 82 (instructions that
    // are the user's own words, where the account's writer would otherwise draft them)
    // folder_list adds 824, in the dock only (a folder on the person's computer looked through, subfolders too, before
    // saying a file is not there; its 635-byte description, path, depth and match)
    // workspace_files adds 418 (the current workspace's context files listed, or one's text read by lines: its
    // description, file, from and to), so a chat reads what was added beyond the summary its turn carries
    // editor_feedback adds 510 (the person's notes on a cut kept word for word, the next version made from the last: its
    // description, edit and text); editor_style_save's playbook adds 242 (what the AI researched about a kind of edit, kept
    // apart from the notes: 55 bytes of description, text and sources). In main's own list review_set_approval grew by 101
    // (words: the person's own message approving a video, which a style learns from), in the golden
    // find_sound_effects adds 635 (its tool text, with the type list)
    // design_update's sizes and fill add 132 (frames copied into other sizes, a frame copied once per row of words: 81 bytes of
    // description and the two fields); its components line adds 172 (a part repeated on several frames made one main
    // component placed as instances, with properties); its styles add 144 (the design's colour, text and effect styles:
    // 117 bytes of description and the field); animation_style_save's from_video adds 173 (a reference video's stills as
    // a style's pictures: 145 bytes of description and the field)
    // editor_style_propose adds 483 (a style suggested from a reference video, pictures or finished edits, which only the
    // person keeps: its description, from_video, pictures and from_finished)
    // editor_timeline adds 378 (make a timeline directly with optional sources laid end to end on v1, no AI cut: its
    // 203-byte description, name and sources); upload_file moved to OUTSIDE_ADDED (dock drops 240 bytes)
    // editor_style_save's animation_style adds 119 (81 bytes of description + escaped quotes + the field)
    // the chat as the editor (mcp-tools/editor-agent.ts: editor_view … editor_step_use, fourteen tools, including render staging, editor_render, editor_history, editor_restore, multi-track/speed editor_patch, edit-scoped editor_step_use, plus transparent/per-card-script card_make and editor_view card_script) adds 10859
    expect(bytes(dock) - bytes(main(dock))).toBe(21793);
    // an outside key gets those and use_file (1427, as the dock lists it, with its sound for a song or a sound effect): a file its AI sent with upload_file goes on from there
    expect(bytes(outside) - bytes(mainOutside(outside))).toBe(21931);
  });
});
