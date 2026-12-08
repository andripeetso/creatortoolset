import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { EditorChatView } from "../../contracts/editor";

// The AI Editor's chat (editor/chat.ts): an edit's chat is one of the person's assistant chats, made on its first message,
// found again by the next one, by the phone's ?edit= and by a reply that opened the edit; New conversation lets it go.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "editor-chat-"));
process.env.APP_SECRET = "editor-chat-secret";

const app = (await import("../boot")).default;
const { createUser } = await import("../users");
const { pairDevice } = await import("../lib/devices");
const { saveSettings } = await import("../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../contracts/providers");
const { noteWork } = await import("../assistant");

createUser("ed-chat", "password1");
createUser("ed-other", "password1");
const mac = pairDevice("ed-chat", "Tiny Acrobatics Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ed-chat");
const json = (method: string, body: unknown, cookie: string) => ({ method, headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
const login = async (username: string) =>
  (await app.request("/api/auth/login", json("POST", { username, password: "password1" }, ""))).headers.get("set-cookie")!.split(";")[0]!;
const cookie = await login("ed-chat");
const get = async (url: string, c = cookie) => app.request(url, { headers: { cookie: c } });
const newEdit = async (name: string) => ((await (await app.request("/api/editor/empty", json("POST", { name }, cookie))).json()) as { id: string }).id;
const chats = async () => ((await (await get("/api/assistant/chats")).json()) as { chats: Array<{ id: string }> }).chats.map((c) => c.id);

describe("AI Editor chat", () => {
  it("no edit and an edit with no chat read as empty; an edit that isn't theirs is not found", async () => {
    const none = await get("/api/editor/chat?edit=");
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ messages: [], turn: null });
    const id = await newEdit("Tiny Acrobatics handstand");
    expect(await (await get(`/api/editor/chat?edit=${id}`)).json()).toEqual({ messages: [], turn: null });
    expect((await get(`/api/editor/chat?edit=${id}`, await login("ed-other"))).status).toBe(404);
    expect((await get("/api/editor/chat?edit=nope")).status).toBe(404);
  });

  it("a message makes the edit's chat among the person's chats, and the next one goes to the same chat", async () => {
    const id = await newEdit("Tiny Acrobatics cartwheel");
    const sent = await app.request("/api/editor/chat", json("POST", { text: "Make it shorter", edit: id }, cookie));
    expect(sent.status).toBe(202);
    const v = (await sent.json()) as EditorChatView;
    expect(v.chat).toBeTruthy();
    expect(v.messages).toMatchObject([{ role: "user", text: "Make it shorter", edit: id }]);
    expect(v.turn).toMatchObject({ steps: [] });
    expect(await chats()).toContain(v.chat);
    const again = (await (await app.request("/api/editor/chat", json("POST", { text: "And brighter", edit: id }, cookie))).json()) as EditorChatView;
    expect(again.chat).toBe(v.chat);
    expect(((await (await get(`/api/editor/chat?edit=${id}`)).json()) as EditorChatView).messages.map((m) => m.text)).toEqual(["Make it shorter", "And brighter"]);

    // New conversation: the chat stays among the person's chats, the edit's thread starts empty
    const fresh = (await (await app.request(`/api/editor/chat?edit=${id}`, { method: "DELETE", headers: { cookie } })).json()) as EditorChatView;
    expect(fresh).toEqual({ messages: [], turn: null });
    expect(await chats()).toContain(v.chat);
  });

  it("a chat whose reply opened an edit is that edit's chat", async () => {
    const id = await newEdit("Tiny Acrobatics roll");
    const { id: chat } = (await (await app.request("/api/assistant/chats", { method: "POST", headers: { cookie } })).json()) as { id: string };
    expect((await app.request(`/api/assistant/chats/${chat}/turn`, json("POST", { text: "Cut my roll video" }, cookie))).status).toBe(202);
    const reply = ((await (await get(`/api/assistant/chats/${chat}`)).json()) as { messages: Array<{ id: string }> }).messages.at(-1)!.id;
    noteWork("ed-chat", reply, { id: `edit:${id}:new`, kind: "edit", title: "Roll", href: `/editor/${id}`, status: "running" });
    expect(((await (await get(`/api/editor/chat?edit=${id}`)).json()) as EditorChatView).chat).toBe(chat);
  });

  it("directorPass includes measured Rhythm check and Spoken beat sheet in the queued turn prompt", async () => {
    process.env.PUBLIC_ORIGIN = "https://tiny.example";
    const { directorPass } = await import("./chat");
    const { readEdit, saveDraft, saveEdit } = await import("./store");
    const { emptyTracks } = await import("./timeline");
    const { libraryDb } = await import("../library/db");
    const { saveTranscript } = await import("../library/transcribe");

    const db = libraryDb();
    db.exec(`
      INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_chat', 'ed-chat', 'Lib', 'local', 0);
      INSERT OR IGNORE INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_vo', 'lib_chat', 'audio', 'Voiceover', 'ed-chat', 0);
      INSERT OR IGNORE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_vo', 'ast_vo', 1, 'k', 1, 'sha-vo', 'ready', 'ed-chat', 0);
    `);
    saveTranscript(
      db,
      "ver_vo",
      "whisper",
      "en",
      [{ start: 0.1, end: 2.5, text: "Tiny Acrobatics turns rugs into playgrounds." }],
      [
        { w: "Tiny", s: 0.1, e: 0.45 },
        { w: "Acrobatics", s: 0.5, e: 1.1 },
        { w: "turns", s: 1.15, e: 1.45 },
        { w: "rugs", s: 1.5, e: 1.8 },
        { w: "into", s: 1.85, e: 2.05 },
        { w: "playgrounds.", s: 2.1, e: 2.6 },
      ],
    );

    const id = await newEdit("Tiny Acrobatics rhythm test");
    const edit = readEdit(id)!;
    await saveEdit({ ...edit, directorPending: true, flags: { director: true } });
    const tracks = emptyTracks();
    tracks.V1.items = [{ src: "ver_vo", in: 0, len: 90, rec: 0 }];
    tracks.A1.items = [{ src: "ver_vo", in: 0, len: 90, rec: 0 }];
    await saveDraft(id, "v1", {
      timeline: {
        name: "v1",
        fps: 30,
        width: 1080,
        height: 1920,
        sources: { ver_vo: { versionId: "ver_vo", name: "Voiceover", fps: 30, tc: 0, dur: 90, w: 0, h: 0 } },
        tracks,
        markers: [],
      },
      notes: [],
    });

    await directorPass(readEdit(id)!, "v1");
    const view = (await (await get(`/api/editor/chat?edit=${id}`)).json()) as EditorChatView;
    const promptMsg = view.messages.find((m) => m.role === "user" && m.text.includes("Director's pass"));
    expect(promptMsg?.text).toContain("Rhythm check:");
    expect(promptMsg?.text).toContain("Spoken beat sheet");
    expect(promptMsg?.text).toContain("Tiny Acrobatics turns rugs into playgrounds.");
  });

  it("directorPrompt adapts its checklist and house rules to EditPolicy format", async () => {
    const { directorPrompt } = await import("./chat");
    const { defaultPolicyFor } = await import("../../contracts/editor-policy");

    const vlogPrompt = directorPrompt("POV Shopping Vlog", "v1", undefined, undefined, defaultPolicyFor("vlog_pov"));
    expect(vlogPrompt).toContain("vlog_pov");
    expect(vlogPrompt).toMatch(/chronological story flow/i);
    expect(vlogPrompt).not.toContain("open with the face on camera in the first 1.5 s");

    const shortPrompt = directorPrompt("Quick Hook Reel", "v1", undefined, undefined, defaultPolicyFor("short_talking"));
    expect(shortPrompt).toContain("short_talking");
    expect(shortPrompt).toContain("first-1.5 s face hook");
    expect(shortPrompt).toContain("open with the face on camera in the first 1.5 s");

    const demoPrompt = directorPrompt("SaaS Walkthrough", "v1", undefined, undefined, defaultPolicyFor("screen_demo"));
    expect(demoPrompt).toContain("screen_demo");
    expect(demoPrompt).toMatch(/UI never cropped/i);
  });

  it("enforces per-edit workspace RBAC on GET, POST, and DELETE /api/editor/chat regardless of active workspace", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { addMember, createWorkspace, setMemberWorkspaceRole, workspaceOf } = await import("../lib/workspaces");
    const { setCurrentProjectId } = await import("../lib/workshop/workspace");
    const { findUser } = await import("../users");

    createUser("ed-member", "password1");
    const memberCookie = await login("ed-member");
    const projectsDir = path.join(process.env.DATA_DIR!, "workshop", "projects");
    mkdirSync(projectsDir, { recursive: true });
    const wsViewer = "33333333-0000-4000-8000-000000000001";
    const wsEditor = "33333333-0000-4000-8000-000000000002";
    writeFileSync(path.join(projectsDir, `${wsViewer}.json`), JSON.stringify({ id: wsViewer, owner: "ed-chat", name: "Tiny Acrobatics Viewer Brand", createdAt: 1, updatedAt: 1 }));
    writeFileSync(path.join(projectsDir, `${wsEditor}.json`), JSON.stringify({ id: wsEditor, owner: "ed-chat", name: "Tiny Acrobatics Editor Brand", createdAt: 1, updatedAt: 1 }));

    const team = workspaceOf("ed-chat") ?? createWorkspace("ed-chat", "Tiny Acrobatics Team");
    addMember(team, "ed-member", { workspaces: [wsViewer, wsEditor] });
    setMemberWorkspaceRole(team, "ed-member", "owner", wsViewer, { role: "viewer" });
    setMemberWorkspaceRole(team, "ed-member", "owner", wsEditor, { role: "editor" });
    const memberMac = pairDevice("ed-member", "Tiny Acrobatics Member Mac");
    await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: memberMac.device.id }] }, "ed-member");

    const viewerEdit = ((await (await app.request("/api/editor/empty", json("POST", { name: "Viewer Cut", projectId: wsViewer }, cookie))).json()) as { id: string }).id;
    const editorEdit = ((await (await app.request("/api/editor/empty", json("POST", { name: "Editor Cut", projectId: wsEditor }, cookie))).json()) as { id: string }).id;

    // Active workspace is wsViewer (viewer), yet POST /api/editor/chat on editorEdit (wsEditor) succeeds!
    await setCurrentProjectId(findUser("ed-member")!, wsViewer);
    expect((await get(`/api/editor/chat?edit=${viewerEdit}`, memberCookie)).status).toBe(200);
    expect((await app.request("/api/editor/chat", json("POST", { text: "Try write", edit: viewerEdit }, memberCookie))).status).toBe(403);
    expect((await app.request(`/api/editor/chat?edit=${viewerEdit}`, { method: "DELETE", headers: { cookie: memberCookie } })).status).toBe(403);
    expect((await app.request("/api/editor/chat", json("POST", { text: "Allowed write", edit: editorEdit }, memberCookie))).status).toBe(202);

    // Switch active workspace to wsEditor (editor): viewerEdit MUST still be 403 READ_ONLY on POST/DELETE!
    await setCurrentProjectId(findUser("ed-member")!, wsEditor);
    const blocked = await app.request("/api/editor/chat", json("POST", { text: "Cross-ws write", edit: viewerEdit }, memberCookie));
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ code: "READ_ONLY" });
  });
});
