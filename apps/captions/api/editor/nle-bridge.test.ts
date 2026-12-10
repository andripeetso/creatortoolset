import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The chat's editor commands (mcp-tools/nle.ts, editor/nle-bridge.ts): listed only on a turn sent from a timeline page,
// run by a fake page that takes the request and answers it, refused for another workspace and for a Read only member.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "nle-bridge-"));
process.env.APP_SECRET = "nle-bridge-secret";

const app = (await import("../boot")).default;
const { createUser, setRead } = await import("../users");
const { mintJobToken } = await import("../auth");
const { pairDevice } = await import("../lib/devices");
const { saveSettings } = await import("../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../contracts/providers");
const { serverPlugins } = await import("../plugins.gen");
const { timelineOf, NLE_WAIT_MS_BY_KIND } = await import("./nle-bridge");

const ana = createUser("nle-ana", "password1");
const mac = pairDevice("nle-ana", "Ana's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "nle-ana");
const json = (body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const cookie = (await app.request("/api/auth/login", json({ username: "nle-ana", password: "password1" }))).headers.get("set-cookie")!.split(";")[0]!;
const CLIENT = "tab-1";
const activeReplies: string[] = [];

afterEach(async () => {
  while (activeReplies.length) {
    const replyId = activeReplies.pop()!;
    await app.request("/api/assistant/stop", json({ reply: replyId }, { cookie }));
  }
});

/** A message sent from `page` in its own chat: the token its reply's tools are called with. */
async function turnFrom(page: string, workspace?: string): Promise<string> {
  const { id } = (await (await app.request("/api/assistant/chats", { method: "POST", headers: { cookie } })).json()) as { id: string };
  const sent = await app.request(`/api/assistant/chats/${id}/turn`, json({ text: "Make it 26 s", context: { path: page, title: "Editor", client: CLIENT }, ...(workspace ? { workspace } : {}) }, { cookie }));
  expect(sent.status).toBe(202);
  const chat = (await (await app.request(`/api/assistant/chats/${id}`, { headers: { cookie } })).json()) as { messages: Array<{ id: string }> };
  const replyId = chat.messages.at(-1)!.id;
  activeReplies.push(replyId);
  return `Bearer ${mintJobToken("nle-ana", replyId)}`;
}
const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) =>
  ((await (await app.request("/api/mcp", json({ jsonrpc: "2.0", id: 1, method, params }, { authorization: token }))).json()) as { result: Record<string, unknown> }).result;
const names = async (token: string) => ((await rpc(token, "tools/list")).tools as Array<{ name: string }>).map((t) => t.name);
const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = (await rpc(token, "tools/call", { name, arguments: args })) as {
    content: Array<{ type?: string; text?: string; mimeType?: string; data?: string }>;
    isError?: boolean;
  };
  return { error: !!r.isError, text: r.content[0]!.text ?? "", content: r.content };
};
/** The page: waits for the requests for its window. */
async function pending(): Promise<
  Array<{
    id: string;
    kind: string;
    edit: string;
    draft: string;
    options?: Record<string, unknown>;
    commands?: unknown[];
    resolvedSources?: Record<string, Record<string, unknown>>;
    audioContext?: Record<string, unknown>;
  }>
> {
  for (let i = 0; i < 200; i++) {
    const r = (await (await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie } })).json()) as { requests: Awaited<ReturnType<typeof pending>> };
    if (r.requests.length) return r.requests;
    await new Promise((ok) => setTimeout(ok, 10));
  }
  throw new Error("no request came");
}
const reply = (body: unknown) => app.request("/api/editor/nle/reply", json(body, { cookie }));

// a plug-in's own timeline pages replace the app's: its suite checks those
describe.skipIf(serverPlugins.length > 0)("editor commands in the chat", () => {
  it("are listed only on a timeline page, and run on the page that sent the message", async () => {
    const make = async (name: string) => ((await (await app.request("/api/workshop/projects", json({ name }, { cookie }))).json()) as { id: string }).id;
    const tiny = await make("Tiny Acrobatics");
    const other = await make("Other Brand");
    const made = (await (await app.request("/api/editor/empty", json({ name: "Rolls", projectId: tiny }, { cookie }))).json()) as { id: string; draft: string };

    const library = await turnFrom("/library", tiny);
    expect((await names(library)).filter((n) => n.startsWith("nle_"))).toEqual([]);
    expect((await call(library, "nle_state")).text).toContain("navigate to the draft");
    // a project's page is not a timeline (an account writes three replies at once: this one is read off its path)
    expect(timelineOf(`/editor/p/${made.id}`)).toBeNull();
    expect(timelineOf("/editor/e%201/v2?t=3")).toEqual({ edit: "e 1", draft: "v2" });

    const editor = await turnFrom(`/editor/${made.id}/${made.draft}?t=3`, tiny);
    const listed = (await rpc(editor, "tools/list")).tools as Array<{ name: string; description: string }>;
    expect(listed.filter((t) => t.name.startsWith("nle_")).map((t) => t.name)).toEqual(["nle_state", "nle_look", "nle_run"]);
    const runDesc = listed.find((t) => t.name === "nle_run")!.description;
    expect(runDesc).toContain("setLength(seconds)");
    expect(runDesc).toContain("placeClip(");
    expect(runDesc).not.toMatch(/\bcamera\b/);
    expect(listed.find((t) => t.name === "nle_state")!.description).toContain("Never name a child");

    // the round trip: the page takes the request and answers; a second answer to it is dropped
    const run = call(editor, "nle_run", { commands: [{ id: "setLength", params: { seconds: 26 } }] });
    const [asked] = await pending();
    expect(asked).toMatchObject({ kind: "run", edit: made.id, draft: made.draft, commands: [{ id: "setLength", params: { seconds: 26 } }] });
    expect((await reply({ id: asked.id, result: { length: 26 } })).status).toBe(204);
    expect(JSON.parse((await run).text)).toMatchObject({ status: "done", result: { length: 26 } });
    expect((await reply({ id: asked.id, result: { length: 3 } })).status).toBe(204);
    // a late answer to the old request does not answer the next one
    const state = call(editor, "nle_state");
    const [next] = await pending();
    await reply({ id: asked.id, result: { length: 3 } });
    await reply({ id: next.id, error: "Command 1 (nudgeOn): nothing to do it on" });
    const refused = await state;
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("Command 1 (nudgeOn): nothing to do it on");

    // nobody answers in time (8 s, cut short here): the editor is not open there
    const wait = NLE_WAIT_MS_BY_KIND as { state: number };
    const was = wait.state;
    wait.state = 150;
    const quiet = await call(editor, "nle_state").finally(() => (wait.state = was));
    expect(JSON.parse(quiet.text)).toMatchObject({ status: "not_open" });
    expect(quiet.text).toContain("navigate");

    // a message from the same timeline in a chat of another workspace
    const elsewhere = await turnFrom(`/editor/${made.id}/${made.draft}`, other);
    expect((await call(elsewhere, "nle_state")).text).toContain("another workspace");

    // a Read only member of the Editor may inspect (nle_state / nle_look) but cannot mutate (nle_run)
    setRead(ana, ["editor"]);
    expect((await call(editor, "nle_run", { commands: [{ id: "start" }] })).text).toContain("read-only");
    expect((await call(editor, "nle_run", { commands: [{ id: "placeSfx", params: { prompt: "whoosh" } }] })).text).toContain("read-only");
    expect((await (await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie } })).json())).toEqual({ requests: [] });
    // read-only nle_state still works and the page can reply
    const roState = call(editor, "nle_state");
    const [roAsk] = await pending();
    expect(roAsk.kind).toBe("state");
    expect((await reply({ id: roAsk.id, result: { fps: 30, length: 10, playhead: 0, tracks: {} } })).status).toBe(204);
    expect(JSON.parse((await roState).text)).toMatchObject({ status: "done", result: { length: 10 } });
    setRead(ana, []);
  }, 25_000);

  it("nle_look captures frames as MCP image blocks, clamps max_width, and rejects >6 timestamps", async () => {
    const make = async (name: string) => ((await (await app.request("/api/workshop/projects", json({ name }, { cookie }))).json()) as { id: string }).id;
    const tiny = await make("Tiny Acrobatics Look");
    const made = (await (await app.request("/api/editor/empty", json({ name: "Look Reel", projectId: tiny }, { cookie }))).json()) as { id: string; draft: string };
    const editor = await turnFrom(`/editor/${made.id}/${made.draft}`, tiny);

    // Rejects >6 times before asking page
    const tooMany = await call(editor, "nle_look", { times: [0, 1, 2, 3, 4, 5, 6] });
    expect(tooMany.error).toBe(true);
    expect(tooMany.text).toContain("at most 6");

    // Valid call clamps max_width and converts images -> MCP image content blocks (without base64 in JSON text)
    const look = call(editor, "nle_look", { times: [1.5], max_width: 100 });
    const [asked] = await pending();
    expect(asked).toMatchObject({ kind: "look", options: { times: [1.5], max_width: 320 } });
    await reply({
      id: asked.id,
      result: {
        fps: 30,
        playhead: 0,
        images: [{ t: 1.5, frame: 45, width: 320, height: 568, clips: ["V1:1", "V2:1"], jpeg: "FAKEJPEGDATA" }],
      },
    });
    const out = await look;
    expect(out.error).toBe(false);
    expect(out.text).not.toContain("FAKEJPEGDATA");
    expect(JSON.parse(out.text)).toMatchObject({
      status: "done",
      fps: 30,
      playhead: 0,
      frames: [{ t: 1.5, frame: 45, width: 320, height: 568, clips: ["V1:1", "V2:1"] }],
    });
    expect(out.content.some((c) => c.type === "text" && c.text?.includes("Program @ 1.50s (frame 45) — V1:1, V2:1"))).toBe(true);
    expect(out.content.some((c) => c.type === "image" && c.mimeType === "image/jpeg" && c.data === "FAKEJPEGDATA")).toBe(true);
  });

  it("nle_state projects live words from /words and strips speech_clips; nle_run rejects camera and pre-resolves workspace clips", async () => {
    const { libraryDb } = await import("../library/db");
    const { saveTranscript } = await import("../library/transcribe");
    const make = async (name: string) => ((await (await app.request("/api/workshop/projects", json({ name }, { cookie }))).json()) as { id: string }).id;
    const tiny = await make("Tiny Acrobatics Live");
    const other = await make("Other Workspace Live");
    const made = (await (await app.request("/api/editor/empty", json({ name: "Live Reel", projectId: tiny }, { cookie }))).json()) as { id: string; draft: string };

    const probe = JSON.stringify({ duration: 10, width: 1080, height: 1920, fps: 30, rotation: 0, format: "mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" });
    libraryDb()
      .prepare("INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, 'local', '{}', 0)")
      .run("lib_nle_tiny", "nle-ana", "Tiny Lib");
    libraryDb()
      .prepare("INSERT OR IGNORE INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, ?, ?, 'local', '{}', 0)")
      .run("lib_nle_other", "other-ws", "Other Lib");
    libraryDb()
      .prepare("INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_nle_1', 'lib_nle_tiny', 'video', 'Clip A', 'nle-ana', 0), ('ast_nle_2', 'lib_nle_other', 'video', 'Foreign Clip', 'nle-ana', 0)")
      .run();
    libraryDb()
      .prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, probe, created_by, created_at) VALUES ('ver_nle_1', 'ast_nle_1', 1, 'k1', 1, 's1', 'ready', ?, 'nle-ana', 0), ('ver_nle_2', 'ast_nle_2', 1, 'k2', 1, 's2', 'ready', ?, 'nle-ana', 0)")
      .run(probe, probe);
    saveTranscript(
      libraryDb(),
      "ver_nle_1",
      "deepgram",
      "en",
      [{ start: 1.0, end: 2.6, text: "Hello Tiny Acrobatics" }],
      [
        { w: "Hello", s: 1.0, e: 1.4 },
        { w: "Tiny", s: 1.5, e: 1.9 },
        { w: "Acrobatics", s: 2.0, e: 2.6 },
      ],
    );

    const editor = await turnFrom(`/editor/${made.id}/${made.draft}`, tiny);

    // nle_state with include: ["words"] projects live words accounting for unsaved speed=2.0
    const st = call(editor, "nle_state", { include: ["words"] });
    const [stAsk] = await pending();
    expect(stAsk).toMatchObject({ kind: "state", options: { include: ["words"] } });
    await reply({
      id: stAsk.id,
      result: {
        fps: 30,
        length: 5,
        playhead: 0,
        tracks: {},
        counts: { clips: 1, markers: 0 },
        speech_clips: [{ ref: "A1:1", rec: 0, len: 1.0, in: 1.0, speed: 2.0, src_key: "ver_nle_1" }],
      },
    });
    const stRes = JSON.parse((await st).text);
    expect(stRes.result.speech_clips).toBeUndefined();
    expect(stRes.result.words).toEqual([
      ["Hello", 0, 0.2],
      ["Tiny", 0.25, 0.45],
      ["Acrobatics", 0.5, 0.8],
    ]);
    expect(stRes.result.words_window).toEqual({ from_s: 0, to_s: 5, total: 3, truncated: false });
    expect(stRes.result.counts.words).toBe(3);

    // nle_run rejects camera immediately without touching the page
    const cam = await call(editor, "nle_run", { commands: [{ id: "camera", ref: "V1:1", params: { exposure: 0.4 } }] });
    expect(cam.error).toBe(true);
    expect(cam.text).toContain("Color grading");

    // nle_run pre-resolves external library version into flat resolvedSources
    const place = call(editor, "nle_run", {
      commands: [{ id: "placeClip", params: { src: "ver_nle_1", track: "V2", at: 1.0, len: 2.0 } }],
    });
    const [preState] = await pending();
    expect(preState).toMatchObject({ kind: "state", options: { include: ["sources"] } });
    await reply({ id: preState.id, result: { fps: 30, length: 5, playhead: 0, tracks: {}, sources: {} } });
    const [runAsk] = await pending();
    expect(runAsk.kind).toBe("run");
    expect(runAsk.resolvedSources?.ver_nle_1).toMatchObject({ versionId: "ver_nle_1", name: "Clip A", fps: 30, sound: true });
    expect(runAsk.resolvedSources?.ver_nle_1?.path).toBeUndefined();
    await reply({ id: runAsk.id, result: { length: 5 } });
    expect(JSON.parse((await place).text)).toMatchObject({ status: "done" });

    // nle_run refuses a clip from another workspace before sending run to the editor
    const bad = call(editor, "nle_run", {
      commands: [{ id: "placeClip", params: { src: "ver_nle_2", track: "V2", at: 0 } }],
    });
    const [preBad] = await pending();
    await reply({ id: preBad.id, result: { fps: 30, length: 5, playhead: 0, tracks: {}, sources: {} } });
    const badRes = await bad;
    expect(badRes.error).toBe(true);
    expect((await (await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie } })).json())).toEqual({ requests: [] });

    // nle_state point query (from_s === to_s) includes the word spanning that exact timestamp
    const pt = call(editor, "nle_state", { from_s: 0.3, to_s: 0.3, include: ["words"] });
    const [ptAsk] = await pending();
    await reply({
      id: ptAsk.id,
      result: {
        fps: 30,
        length: 5,
        playhead: 0.3,
        tracks: {},
        counts: { clips: 1, markers: 0 },
        speech_clips: [{ ref: "A1:1", rec: 0, len: 1.0, in: 1.0, speed: 2.0, src_key: "ver_nle_1" }],
      },
    });
    const ptRes = JSON.parse((await pt).text);
    expect(ptRes.result.words).toEqual([["Tiny", 0.25, 0.45]]);

    // nle_look strips data:image/jpeg;base64, prefix and warns on empty jpeg frames
    const lookPrefix = call(editor, "nle_look", { times: [0.5, 1.0] });
    const [lpAsk] = await pending();
    await reply({
      id: lpAsk.id,
      result: {
        fps: 30,
        playhead: 0,
        images: [
          { t: 0.5, frame: 15, width: 320, height: 568, clips: ["V1:1"], jpeg: "data:image/jpeg;base64,STRIPPEDOK" },
          { t: 1.0, frame: 30, width: 320, height: 568, clips: ["V1:1"], jpeg: "" },
        ],
      },
    });
    const lpOut = await lookPrefix;
    expect(lpOut.error).toBe(false);
    expect(lpOut.content.some((c) => c.type === "image" && c.data === "STRIPPEDOK")).toBe(true);
    expect(JSON.parse(lpOut.text).warning).toContain("could not be captured");

    // nle_state with from_s > length never returns an inverted window (from_s > to_s)
    const past = call(editor, "nle_state", { from_s: 12, include: ["words"] });
    const [pastAsk] = await pending();
    await reply({
      id: pastAsk.id,
      result: { fps: 30, length: 5, playhead: 0, tracks: {}, counts: { clips: 0, markers: 0 }, speech_clips: [] },
    });
    const pastRes = JSON.parse((await past).text);
    expect(pastRes.result.words_window.from_s).toBe(12);
    expect(pastRes.result.words_window.to_s).toBe(12);

    // nle_look preserves non-JPEG MIME types and warns when images array is empty
    const lookPng = call(editor, "nle_look", { times: [0.5] });
    const [pngAsk] = await pending();
    await reply({
      id: pngAsk.id,
      result: {
        fps: 30,
        playhead: 0,
        images: [{ t: 0.5, frame: 15, width: 320, height: 568, clips: ["V1:1"], jpeg: "data:image/png;base64,PNGDATA" }],
      },
    });
    const pngOut = await lookPng;
    expect(pngOut.content.some((c) => c.type === "image" && c.mimeType === "image/png" && c.data === "PNGDATA")).toBe(true);

    const lookEmpty = call(editor, "nle_look", { times: [0.5] });
    const [emptyAsk] = await pending();
    await reply({ id: emptyAsk.id, result: { fps: 30, playhead: 0, images: [] } });
    expect(JSON.parse((await lookEmpty).text).warning).toContain("No frames were returned");

    // nle_run rejects invalid commands BEFORE running placeSfx side effects
    const badCombo = await call(editor, "nle_run", {
      commands: [
        { id: "placeSfx", params: { prompt: "whoosh", at: 1.0 } },
        { id: "camera", ref: "V1:1", params: { exposure: 0.3 } },
      ],
    });
    expect(badCombo.error).toBe(true);
    expect(badCombo.text).toContain("Color grading");
    expect((await (await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie } })).json())).toEqual({ requests: [] });
  });
});

describe("SQLite-backed NLE bridge queue", () => {
  it("persists queued asks across restarts, claims each once, reconciles expired rows, and delivers cross-process replies", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { reconcileNleBridge, resetNleBridgeForTest } = await import("./nle-bridge");

    // Seed the SQLite DB via an initial pending poll, then simulate another process enqueuing an active ask and an expired ask
    expect((await (await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie } })).json())).toEqual({ requests: [] });
    const dbPath = path.join(process.env.DATA_DIR!, "editor", "nle-bridge.db");
    const peer = new DatabaseSync(dbPath);
    try {
      const now = Date.now();
      const liveAsk = { id: "ask-live-1", edit: "edit-1", draft: "v1", kind: "state" };
      const staleAsk = { id: "ask-stale-1", edit: "edit-1", draft: "v1", kind: "state" };
      peer
        .prepare("INSERT INTO nle_asks (id, username, client, payload, state, created_at, expires_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)")
        .run(liveAsk.id, "nle-ana", CLIENT, JSON.stringify(liveAsk), now, now + 60_000);
      peer
        .prepare("INSERT INTO nle_asks (id, username, client, payload, state, created_at, expires_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)")
        .run(staleAsk.id, "nle-ana", CLIENT, JSON.stringify(staleAsk), now - 60_000, now - 1_000);

      // Simulate restart before claiming
      resetNleBridgeForTest();
      expect(reconcileNleBridge(now)).toBe(0); // openBridgeDb already pruned the expired row on startup

      // GET /pending hands out only the live ask, and hands it out at most once
      const first = (await (await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie } })).json()) as {
        requests: Array<{ id: string }>;
      };
      expect(first.requests.map((r) => r.id)).toEqual(["ask-live-1"]);
      const second = (await (await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie } })).json()) as {
        requests: Array<{ id: string }>;
      };
      expect(second.requests).toEqual([]);

      // Cross-process POST /reply (no local waiter in this process) writes the reply into SQLite for the waiting process
      expect((await reply({ id: "ask-live-1", result: { length: 42 } })).status).toBe(204);
      const row = peer.prepare("SELECT state, reply_json, reply_error FROM nle_asks WHERE id = ?").get("ask-live-1") as {
        state: string;
        reply_json: string | null;
        reply_error: string | null;
      };
      expect(row).toEqual({ state: "replied", reply_json: JSON.stringify({ length: 42 }), reply_error: null });

      // Cross-process waiter pickup: if a live POST /wait is running, a peer DB write resolves it
      if (serverPlugins.length === 0) {
        const make = async (name: string) => ((await (await app.request("/api/workshop/projects", json({ name }, { cookie }))).json()) as { id: string }).id;
        const tiny = await make("Tiny Acrobatics CrossProc");
        const made = (await (await app.request("/api/editor/empty", json({ name: "CrossProc", projectId: tiny }, { cookie }))).json()) as {
          id: string;
          draft: string;
        };
        const editor = await turnFrom(`/editor/${made.id}/${made.draft}`, tiny);
        const waitPromise = call(editor, "nle_state");
        const [claimed] = await pending();
        // Simulate another worker process handling POST /reply by updating SQLite directly
        peer
          .prepare("UPDATE nle_asks SET state = 'replied', reply_json = ?, reply_error = NULL WHERE id = ?")
          .run(JSON.stringify({ fps: 30, length: 99, playhead: 0, tracks: {} }), claimed.id);
        const waitRes = JSON.parse((await waitPromise).text) as { status: string; result?: { length: number } };
        expect(waitRes).toMatchObject({ status: "done", result: { length: 99 } });
      }
    } finally {
      peer.close();
      resetNleBridgeForTest();
    }
  });

  it("enforces workspace-level viewer/read-only permissions on GET /page and POST /wait (kind: run)", async () => {
    const { addMember, createWorkspace, updateMember } = await import("../lib/workspaces");
    const tinyWs = ((await (
      await app.request("/api/workshop/projects", json({ name: "Tiny Acrobatics Viewer" }, { cookie }))
    ).json()) as { id: string }).id;
    const ws = createWorkspace("nle-ana", "Tiny Acrobatics Team");
    createUser("nle-viewer", "password1");
    addMember(ws, "nle-viewer");
    // Workspace-scoped viewer role (account-level user.read is empty, so account has editor access)
    updateMember(ws, "nle-viewer", "owner", {
      rbacRole: "viewer",
      workspaces: [tinyWs],
      workspaceRoles: { [tinyWs]: { role: "viewer" } },
    });
    const viewerMac = pairDevice("nle-viewer", "Viewer Mac");
    await saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: viewerMac.device.id }] },
      "nle-viewer",
    );

    const viewerCookie = (
      await app.request("/api/auth/login", json({ username: "nle-viewer", password: "password1" }))
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;

    const { id: chatId } = (await (
      await app.request("/api/assistant/chats", { method: "POST", headers: { cookie: viewerCookie } })
    ).json()) as { id: string };
    const sent = await app.request(
      `/api/assistant/chats/${chatId}/turn`,
      json(
        { text: "Check timeline", context: { path: "/editor/edit-1/v1", title: "Editor", client: CLIENT }, workspace: tinyWs },
        { cookie: viewerCookie },
      ),
    );
    expect(sent.status).toBe(202);
    const chat = (await (await app.request(`/api/assistant/chats/${chatId}`, { headers: { cookie: viewerCookie } })).json()) as {
      messages: Array<{ id: string }>;
    };
    const replyId = chat.messages.at(-1)!.id;
    const viewerToken = `Bearer ${mintJobToken("nle-viewer", replyId)}`;
    try {
      const pageRes = await app.request("/api/editor/nle/page", {
        headers: { cookie: viewerCookie, authorization: viewerToken, "x-ct-workspace": tinyWs },
      });
      expect(pageRes.status).toBe(200);
      expect(await pageRes.json()).toMatchObject({ canEdit: false });

      const runRes = await app.request(
        "/api/editor/nle/wait",
        json(
          { kind: "run", commands: [{ id: "start" }] },
          { cookie: viewerCookie, authorization: viewerToken, "x-ct-workspace": tinyWs },
        ),
      );
      expect(runRes.status).toBe(403);
      expect((await runRes.json()) as { error: string }).toMatchObject({ error: expect.stringContaining("read-only") });
    } finally {
      await app.request("/api/assistant/stop", json({ reply: replyId }, { cookie: viewerCookie }));
    }
  });

  it("enforces team-level read-only permissions via team fallback when the member has no Workshop brand project", async () => {
    const { addMember, createWorkspace, updateMember } = await import("../lib/workspaces");
    const { currentWorkspaceId } = await import("../lib/workspace-scope");
    const { sessionOf } = await import("../auth");
    const { hasTeam } = await import("../lib/env");

    expect(hasTeam()).toBe(true);
    const owner = createUser("nle-team-owner", "password1");
    const teamWs = createWorkspace(owner.username, "Tiny Acrobatics No-Brand Team");
    const member = createUser("nle-team-ro", "password1");
    addMember(teamWs, member.username);
    updateMember(teamWs, member.username, "owner", { rbacRole: "viewer" });

    // Confirm no Workshop brand project exists for this member so currentWorkspaceId is undefined
    expect(await currentWorkspaceId(sessionOf(member))).toBeUndefined();

    const memberMac = pairDevice(member.username, "Team RO Mac");
    await saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: memberMac.device.id }] },
      member.username,
    );

    const memberCookie = (
      await app.request("/api/auth/login", json({ username: member.username, password: "password1" }))
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;

    const { id: chatId } = (await (
      await app.request("/api/assistant/chats", { method: "POST", headers: { cookie: memberCookie } })
    ).json()) as { id: string };
    const sent = await app.request(
      `/api/assistant/chats/${chatId}/turn`,
      json({ text: "Check timeline", context: { path: "/editor/edit-team-1/v1", title: "Editor", client: CLIENT } }, { cookie: memberCookie }),
    );
    expect(sent.status).toBe(202);
    const chat = (await (await app.request(`/api/assistant/chats/${chatId}`, { headers: { cookie: memberCookie } })).json()) as {
      messages: Array<{ id: string }>;
    };
    const replyId = chat.messages.at(-1)!.id;
    const memberToken = `Bearer ${mintJobToken(member.username, replyId)}`;
    try {
      const pageRes = await app.request("/api/editor/nle/page", {
        headers: { cookie: memberCookie, authorization: memberToken },
      });
      expect(pageRes.status).toBe(200);
      expect(await pageRes.json()).toMatchObject({ edit: "edit-team-1", draft: "v1", canEdit: false });

      const runRes = await app.request(
        "/api/editor/nle/wait",
        json({ kind: "run", commands: [{ id: "start" }] }, { cookie: memberCookie, authorization: memberToken }),
      );
      expect(runRes.status).toBe(403);
      expect(await runRes.json()).toMatchObject({ code: "READ_ONLY" });
    } finally {
      await app.request("/api/assistant/stop", json({ reply: replyId }, { cookie: memberCookie }));
    }
  });

  it("waits cleanly through a brief SQLite write lock during openBridgeDb instead of falling back to in-memory queue", async () => {
    const { Worker } = await import("node:worker_threads");
    const { DatabaseSync } = await import("node:sqlite");
    const { reconcileNleBridge, resetNleBridgeForTest } = await import("./nle-bridge");

    // Ensure DB file and schema exist, seed an expired row, then close our handle to force a fresh openBridgeDb()
    reconcileNleBridge();
    const dbPath = path.join(process.env.DATA_DIR!, "editor", "nle-bridge.db");
    const seed = new DatabaseSync(dbPath);
    try {
      seed
        .prepare("INSERT INTO nle_asks (id, username, client, payload, state, created_at, expires_at) VALUES (?, ?, ?, ?, 'queued', 1, 2)")
        .run("expired-lock-test", "nle-ana", CLIENT, "{}");
    } finally {
      seed.close();
    }
    resetNleBridgeForTest();

    const ready = new Int32Array(new SharedArrayBuffer(4));
    const workerCode = `
      import { workerData } from "node:worker_threads";
      import { DatabaseSync } from "node:sqlite";
      const d = new DatabaseSync(workerData.dbPath);
      d.exec("BEGIN EXCLUSIVE");
      const view = new Int32Array(workerData.ready);
      Atomics.store(view, 0, 1);
      Atomics.notify(view, 0);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      d.exec("COMMIT");
      d.close();
    `;
    const worker = new Worker(workerCode, { eval: true, workerData: { dbPath, ready: ready.buffer } });
    const workerDone = new Promise<void>((resolve, reject) => {
      worker.on("error", reject);
      worker.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
    });
    while (Atomics.load(ready, 0) === 0) {
      Atomics.wait(ready, 0, 0, 50);
    }

    // With busy_timeout = 2000 (previously 100), openBridgeDb waits out the 250ms exclusive lock and prunes the expired row on disk
    reconcileNleBridge(10);
    await workerDone;

    const inspect = new DatabaseSync(dbPath);
    try {
      const row = inspect.prepare("SELECT id FROM nle_asks WHERE id = ?").get("expired-lock-test");
      expect(row).toBeUndefined();
    } finally {
      inspect.close();
    }
  });

  it("drains asks enqueued in memQueued during a transient openBridgeDb failure once SQLite opens on the next request", async () => {
    const { renameSync, rmSync, writeFileSync } = await import("node:fs");
    const { resetNleBridgeForTest } = await import("./nle-bridge");

    const editorDir = path.join(process.env.DATA_DIR!, "editor");
    const backupDir = path.join(process.env.DATA_DIR!, "editor-backup-transient");
    const token = await turnFrom("/editor/edit-mem-fallback/v1");

    resetNleBridgeForTest();
    renameSync(editorDir, backupDir);
    // Block mkdirSync(editorDir) with a regular file so openBridgeDb fails transiently during POST /wait
    writeFileSync(editorDir, "blocked");
    try {
      const waitResPromise = Promise.resolve(
        app.request("/api/editor/nle/wait", json({ kind: "state" }, { cookie, authorization: token })),
      );
      // Let POST /wait run up to enqueueAsk (which falls back to memQueued) and register its waiter
      await new Promise((r) => setTimeout(r, 30));

      // Restore the real editor directory so GET /pending opens SQLite cleanly
      rmSync(editorDir, { force: true });
      renameSync(backupDir, editorDir);

      const pendingRes = (await (
        await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie } })
      ).json()) as { requests: Array<{ id: string; edit: string; draft: string; kind: string }> };
      expect(pendingRes.requests).toHaveLength(1);
      expect(pendingRes.requests[0]).toMatchObject({ edit: "edit-mem-fallback", draft: "v1", kind: "state" });

      expect((await reply({ id: pendingRes.requests[0]!.id, result: { fps: 30, length: 12, playhead: 0, tracks: {} } })).status).toBe(204);
      const doneRes = await waitResPromise;
      expect(doneRes.status).toBe(200);
      expect(await doneRes.json()).toMatchObject({ status: "done", result: { length: 12 } });
    } finally {
      rmSync(editorDir, { force: true, recursive: true });
      if (await import("node:fs").then((fs) => fs.existsSync(backupDir))) {
        renameSync(backupDir, editorDir);
      }
      resetNleBridgeForTest();
    }
  });

  it("a fallback ask lands in SQLite soon after, so another worker's /pending can deliver it without this worker polling", async () => {
    const { renameSync, rmSync, writeFileSync } = await import("node:fs");
    const { DatabaseSync } = await import("node:sqlite");
    const { reconcileNleBridge, resetNleBridgeForTest } = await import("./nle-bridge");

    const editorDir = path.join(process.env.DATA_DIR!, "editor");
    const backupDir = path.join(process.env.DATA_DIR!, "editor-backup-persist-soon");
    const token = await turnFrom("/editor/edit-mem-persist/v1");

    reconcileNleBridge(); // creates the editor directory the test moves aside
    resetNleBridgeForTest();
    renameSync(editorDir, backupDir);
    writeFileSync(editorDir, "blocked");
    try {
      const waitResPromise = Promise.resolve(
        app.request("/api/editor/nle/wait", json({ kind: "state" }, { cookie, authorization: token })),
      );
      await new Promise((r) => setTimeout(r, 30));
      rmSync(editorDir, { force: true });
      renameSync(backupDir, editorDir);

      // no /pending on this worker: the row must appear on its own
      await new Promise((r) => setTimeout(r, 600));
      const dbPath = path.join(process.env.DATA_DIR!, "editor", "nle-bridge.db");
      const inspect = new DatabaseSync(dbPath);
      try {
        const row = inspect.prepare("SELECT state FROM nle_asks WHERE username = ? AND client = ? AND state = 'queued'").get("nle-ana", CLIENT);
        expect(row).toBeDefined();
      } finally {
        inspect.close();
      }

      const pendingRes = (await (
        await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie } })
      ).json()) as { requests: Array<{ id: string }> };
      expect(pendingRes.requests).toHaveLength(1);
      expect((await reply({ id: pendingRes.requests[0]!.id, result: { length: 3 } })).status).toBe(204);
      expect(await (await waitResPromise).json()).toMatchObject({ status: "done", result: { length: 3 } });
    } finally {
      rmSync(editorDir, { force: true, recursive: true });
      if (await import("node:fs").then((fs) => fs.existsSync(backupDir))) {
        renameSync(backupDir, editorDir);
      }
      resetNleBridgeForTest();
    }
  });

  it("enforces per-edit workspace RBAC on /nle/wait and resolves POST /wait when another process writes the reply to SQLite", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { DatabaseSync } = await import("node:sqlite");
    const { addMember, createWorkspace, setMemberWorkspaceRole, workspaceOf } = await import("../lib/workspaces");
    const { setCurrentProjectId } = await import("../lib/workshop/workspace");
    const { findUser } = await import("../users");

    // 1. Cross-process SQLite reply: another process updates nle_asks directly on disk without touching in-memory waiters
    const crossTok = await turnFrom("/editor/edit-cross-proc/v1");
    const waitCross = Promise.resolve(
      app.request("/api/editor/nle/wait", json({ kind: "state" }, { cookie, authorization: crossTok })),
    );
    const reqs = await pending();
    expect(reqs).toHaveLength(1);
    const dbPath = path.join(process.env.DATA_DIR!, "editor", "nle-bridge.db");
    const extDb = new DatabaseSync(dbPath);
    try {
      extDb
        .prepare("UPDATE nle_asks SET state = 'replied', reply_json = ? WHERE id = ?")
        .run(JSON.stringify({ fps: 30, length: 42, playhead: 0, tracks: {} }), reqs[0]!.id);
    } finally {
      extDb.close();
    }
    const crossDone = await waitCross;
    expect(crossDone.status).toBe(200);
    expect(await crossDone.json()).toMatchObject({ status: "done", result: { length: 42 } });

    // 2. Per-edit workspace RBAC: member is viewer on wsViewer and editor on wsEditor
    createUser("nle-member", "password1");
    const memberCookie = (
      await app.request("/api/auth/login", json({ username: "nle-member", password: "password1" }))
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const memberMac = pairDevice("nle-member", "Tiny Acrobatics Member Mac");
    await saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: memberMac.device.id }] },
      "nle-member",
    );
    const wsViewer = ((await (await app.request("/api/workshop/projects", json({ name: "Tiny Acrobatics Viewer" }, { cookie }))).json()) as { id: string }).id;
    const wsEditor = ((await (await app.request("/api/workshop/projects", json({ name: "Tiny Acrobatics Editor" }, { cookie }))).json()) as { id: string }).id;
    expect(wsViewer).toBeTruthy();
    expect(wsEditor).toBeTruthy();

    const team = workspaceOf("nle-ana") ?? createWorkspace("nle-ana", "Tiny Acrobatics NLE Team");
    addMember(team, "nle-member", { workspaces: [wsViewer, wsEditor] });
    setMemberWorkspaceRole(team, "nle-member", "owner", wsViewer, { role: "viewer" });
    setMemberWorkspaceRole(team, "nle-member", "owner", wsEditor, { role: "editor" });

    const viewerEdit = (
      (await (await app.request("/api/editor/empty", json({ name: "Viewer NLE", projectId: wsViewer }, { cookie }))).json()) as { id: string }
    ).id;
    const editorEdit = (
      (await (await app.request("/api/editor/empty", json({ name: "Editor NLE", projectId: wsEditor }, { cookie }))).json()) as { id: string }
    ).id;
    expect(viewerEdit).toBeTruthy();
    expect(editorEdit).toBeTruthy();

    const activeReplies: string[] = [];
    const memberTurn = async (page: string) => {
      const { id } = (await (await app.request("/api/assistant/chats", { method: "POST", headers: { cookie: memberCookie } })).json()) as { id: string };
      const sent = await app.request(
        `/api/assistant/chats/${id}/turn`,
        json({ text: "Cut it", context: { path: page, title: "Editor", client: CLIENT } }, { cookie: memberCookie }),
      );
      expect(sent.status).toBe(202);
      const chat = (await (await app.request(`/api/assistant/chats/${id}`, { headers: { cookie: memberCookie } })).json()) as {
        messages: Array<{ id: string }>;
      };
      const replyId = chat.messages.at(-1)!.id;
      activeReplies.push(replyId);
      return `Bearer ${mintJobToken("nle-member", replyId)}`;
    };

    try {
      // Active workspace = wsEditor (editor), yet kind: "run" on viewerEdit (wsViewer) is refused with 403 READ_ONLY!
      await setCurrentProjectId(findUser("nle-member")!, wsEditor);
      const viewerTok = await memberTurn(`/editor/${viewerEdit}/v1`);
      const blockedRun = await app.request("/api/editor/nle/wait", json({ kind: "run", commands: [{ op: "marker_add", at: 0, text: "Tiny" }] }, { cookie: memberCookie, authorization: viewerTok }));
      const blockedBody = await blockedRun.json();
      expect(blockedRun.status, JSON.stringify(blockedBody)).toBe(403);
      expect(blockedBody).toMatchObject({ code: "READ_ONLY" });

      // Active workspace = wsViewer (viewer), yet kind: "run" on editorEdit (wsEditor) is allowed and reaches pending!
      await setCurrentProjectId(findUser("nle-member")!, wsViewer);
      const editorTok = await memberTurn(`/editor/${editorEdit}/v1`);
      const allowedWait = Promise.resolve(
        app.request("/api/editor/nle/wait", json({ kind: "run", commands: [{ op: "marker_add", at: 0, text: "Tiny" }] }, { cookie: memberCookie, authorization: editorTok })),
      );
      let memberReqs: Array<{ id: string; edit: string; kind: string }> = [];
      for (let i = 0; i < 100 && !memberReqs.length; i++) {
        const r = (await (
          await app.request(`/api/editor/nle/pending?client=${CLIENT}`, { headers: { cookie: memberCookie } })
        ).json()) as { requests: Array<{ id: string; edit: string; kind: string }> };
        memberReqs = r.requests;
        if (!memberReqs.length) await new Promise((ok) => setTimeout(ok, 10));
      }
      expect(memberReqs[0]).toMatchObject({ edit: editorEdit, kind: "run" });
      await app.request(
        "/api/editor/nle/reply",
        json({ id: memberReqs[0]!.id, result: { ok: true } }, { cookie: memberCookie }),
      );
      expect((await allowedWait).status).toBe(200);
    } finally {
      for (const reply of activeReplies) {
        await app.request("/api/assistant/stop", json({ reply }, { cookie: memberCookie }));
      }
    }
  });
});
