import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "mcp-"));
process.env.APP_SECRET = "mcp-test-secret";

const { createUser, newApiKey } = await import("./users");
const app = (await import("./boot")).default;
const { handle, workFor, writerAsk } = await import("./mcp");
const { libraryDb } = await import("./library/db");

const user = createUser("mcpowner", "password1");
// the Media Library is set up (setupAt): the library tools answer, not the setup card (mediaReady)
libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_mcp', 'mcpowner', 'Library', 'local', ?, 0)").run(JSON.stringify({ setupAt: "2026-11-01T00:00:00.000Z" }));
const full = `Bearer ${newApiKey(user, "full")}`;
const review = `Bearer ${newApiKey(user)}`;

let id = 0;
const rpc = (method: string, params: unknown = {}, authorization = full) =>
  app.request("/api/mcp", {
    method: "POST",
    headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
const tool = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await (await rpc("tools/call", { name, arguments: args })).json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  return { error: r.result.isError, value: r.result.isError ? r.result.content[0]!.text : JSON.parse(r.result.content[0]!.text) };
};

/** Stands in for the site's routes behind handle(): answers by "METHOD /path" (no query), records each request. */
function fakeSite(routes: Record<string, (body: Record<string, any>) => unknown>) {
  const hits: { method: string; path: string; body?: Record<string, any> }[] = [];
  const call = async (path: string, init: RequestInit) => {
    const method = String(init.method ?? "GET");
    const body = init.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, any>);
    hits.push({ method, path, body });
    const answer = routes[`${method} ${path.split("?")[0]}`];
    return answer
      ? new Response(JSON.stringify(answer(body ?? {})), { headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ error: "no route in this test" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { call, hits };
}
/** One tools/call through handle(), against a fake site. */
async function callWith(site: ReturnType<typeof fakeSite>, name: string, args: Record<string, unknown>) {
  const r = (await handle(site.call, new Headers({ authorization: full }), { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }, "https://tools.example.com", user)) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { error: r.result.isError, value: (r.result.isError ? r.result.content[0]!.text : JSON.parse(r.result.content[0]!.text)) as any };
}

describe("Creator Toolset as a remote MCP server", () => {
  it("answers only a Full key", async () => {
    expect((await rpc("tools/list", {}, review)).status).toBe(401);
    expect((await rpc("tools/list", {}, "")).status).toBe(401);
    expect((await rpc("tools/list")).status).toBe(200);
  });

  it("speaks MCP: initialize, notifications, tools/list, unknown methods", async () => {
    const init = (await (await rpc("initialize", { protocolVersion: "2025-06-18" })).json()) as { result: { protocolVersion: string; instructions: string } };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.instructions).toContain("Content Workshop");
    expect(init.result.instructions).toContain("plain, everyday language for content creators");
    const note = await app.request("/api/mcp", {
      method: "POST",
      headers: { authorization: full, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(note.status).toBe(202);
    const list = (await (await rpc("tools/list")).json()) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name)).toContain("workshop_chat");
    expect(((await (await rpc("nope")).json()) as { error: { code: number } }).error.code).toBe(-32601);
    expect((await app.request("/api/mcp", { headers: { authorization: full } })).status).toBe(405);
  });

  it("drives the Workshop through the site's own routes, as the AI's text", async () => {
    const s = (await tool("workshop_new_session", { title: "From the phone", notes: "the idea" })).value as { id: string; pieces: Array<{ id: string }> };
    expect(s.pieces).toHaveLength(1);
    // an AI writes new words from the material workshop_chat gives (no AI on this account: no writer's turn)
    expect((await tool("workshop_chat", { session: s.id, piece: s.pieces[0]!.id, message: "Two lines" })).value).toMatchObject({ write_it_yourself: true });
    const edited = (await tool("workshop_edit_piece", { session: s.id, piece: s.pieces[0]!.id, blocks: [{ text: "Line one" }, { text: "Line two" }], caption: "Post" })).value;
    expect(edited.blocks.map((b: { text: string }) => b.text)).toEqual(["Line one", "Line two"]);
    // a piece's link opens its session on that piece, not on the first one
    expect(edited.href).toBe(`/workshop/sessions/${s.id}?doc=${s.pieces[0]!.id}`);
    expect(workFor("workshop_chat", { session: s.id, piece: "p2" }, { reply: { status: "thinking" } })!.card.href).toBe(`/workshop/sessions/${s.id}?doc=p2`);
    await tool("workshop_update_session", { session: s.id, status: "writing" });
    const read = (await tool("workshop_session", { session: s.id })).value;
    expect(read.status).toBe("writing");
    expect(read.pieces[0].caption).toBe("Post");
    // linking a post goes through the session's own PATCH (it checks the link, and moves the session on)
    const linked = (await tool("workshop_update_session", { session: s.id, post_url: "https://www.instagram.com/reel/TinyAcro1/" })).value;
    expect(linked.posted.shortcode).toBe("TinyAcro1");
    expect((await tool("workshop_update_session", { session: s.id, post_url: "not a link" })).error).toBe(true);
    expect((await tool("workshop_update_session", { session: s.id, remove_post: true })).value.posted).toBeUndefined();
    expect((await tool("workshop_sessions")).value.sessions.map((x: { id: string }) => x.id)).toContain(s.id);
    expect(await tool("workshop_session", { session: "00000000-0000-4000-8000-000000000000" })).toEqual({ error: true, value: "Not found, or not this account's." });
    expect((await tool("list_reviews")).value).toEqual({ reviews: [] });
    expect(await tool("review_set_approval", { link: "not a link", status: "approved" })).toEqual({ error: true, value: expect.stringContaining("That isn't a review link") });
    expect(await tool("review_set_approval", { link: "00000000-0000-4000-8000-000000000000", status: "changes" })).toEqual({ error: true, value: "Not found, or not this account's." });
    expect(await tool("instagram_refresh", { account: "nobody" })).toEqual({ error: true, value: "No account of yours is called @nobody: instagram_add_account adds it." });
    expect(await tool("instagram_posts", { account: "nobody" })).toEqual({ error: true, value: "No account of yours is called @nobody: instagram_add_account adds it." });
    expect((await tool("instagram_posts", { account: "nobody", since: "not a date" })).error).toBe(true);
    expect((await tool("get_review", { link: "not a link" })).error).toBe(true);
    // links start with this server's address: PUBLIC_ORIGIN, else the one the request came in on
    expect((await tool("get_review", { link: "not a link" })).value).toContain("http://localhost/review/<id>");
    process.env.PUBLIC_ORIGIN = "https://tools.example.com/";
    try {
      expect((await tool("get_review", { link: "not a link" })).value).toContain("https://tools.example.com/review/<id>");
    } finally {
      delete process.env.PUBLIC_ORIGIN;
    }
  });

  it("turns a Review video's share link on (the same link each time) and off", async () => {
    const { addVersion } = await import("./review");
    const added = await addVersion(undefined, { owner: "mcpowner", name: "TinyReel_A.mp4", mime: "video/mp4", bytes: 1 }, async () => {});
    const on = (await tool("review_share", { link: added!.meta.id })).value as { share_link: string };
    expect(on.share_link).toMatch(/\/r\/[0-9a-f-]{36}$/);
    expect((await tool("review_share", { link: added!.meta.id })).value.share_link).toBe(on.share_link);
    const token = on.share_link.split("/r/")[1];
    expect((await app.request(`/api/review/s/${token}`)).status).toBe(200);
    expect((await tool("review_share", { link: added!.meta.id, on: false })).value).toMatchObject({ shared: false });
    expect((await app.request(`/api/review/s/${token}`)).status).toBe(404);
  });

  it("lists a plug-in's tools after the built-in ones and calls its handler with the account and the site's routes", async () => {
    const { handle, pluginToolsOf } = await import("./mcp");
    const seen: string[] = [];
    const call = async (path: string) => {
      seen.push(path);
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    };
    const plugged = pluginToolsOf([
      {
        id: "tiny",
        tools: {
          defs: [{ name: "tiny_echo", description: "Echo a line for the Tiny Acrobatics test plug-in.", inputSchema: { type: "object", properties: {} } }],
          handlers: {
            tiny_echo: async (args: Record<string, unknown>, ctx: { user: { username: string }; origin: string; api: (p: string) => Promise<Response> }) => {
              const r = (await (await ctx.api("/api/workshop/projects")).json()) as { ok: boolean };
              return { text: args.text, as: ctx.user.username, origin: ctx.origin, routed: r.ok };
            },
          },
        },
      },
    ]);
    const headers = new Headers({ authorization: full });
    const list = (await handle(call, headers, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "https://tools.example.com", user, plugged)) as {
      result: { tools: Array<{ name: string }> };
    };
    const names = list.result.tools.map((t) => t.name);
    expect(names.at(-1)).toBe("tiny_echo");
    expect(names).not.toContain("setup_status");
    const res = (await handle(
      call,
      headers,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tiny_echo", arguments: { text: "hi" } } },
      "https://tools.example.com",
      user,
      plugged,
    )) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(res.result.isError).toBeUndefined();
    expect(JSON.parse(res.result.content[0]!.text)).toEqual({ text: "hi", as: "mcpowner", origin: "https://tools.example.com", routed: true });
    expect(seen).toEqual(["/api/workshop/projects"]);
  });

  it("refuses at boot a plug-in tool that shadows a built-in or has no handler", async () => {
    const { pluginToolsOf } = await import("./mcp");
    const def = (name: string) => ({ name, description: "x", inputSchema: { type: "object", properties: {} } });
    expect(() => pluginToolsOf([{ id: "tiny", tools: { defs: [def("workshop_projects")], handlers: { workshop_projects: async () => ({}) } } }])).toThrow(
      "plug-in tiny: tool workshop_projects is already served",
    );
    expect(() => pluginToolsOf([{ id: "tiny", tools: { defs: [def("setup_status")], handlers: { setup_status: async () => ({}) } } }])).toThrow(
      "plug-in tiny: tool setup_status is already served",
    );
    expect(() => pluginToolsOf([{ id: "tiny", tools: { defs: [def("tiny_only")], handlers: {} } }])).toThrow("plug-in tiny: tool tiny_only has no handler");
    expect(pluginToolsOf([{ id: "tiny" }]).defs).toEqual([]);
  });

  // plugin-examples/hello is what a new plug-in is copied from (PLUGINS.md), so its tool must keep loading.
  it("serves the example plug-in's tool", async () => {
    const { pluginToolsOf } = await import("./mcp");
    const hello = (await import("../plugin-examples/hello/plugin")).default;
    const plugged = pluginToolsOf([hello]);
    expect(plugged.defs.map((d) => d.name)).toEqual(["hello_greet"]);
    expect(await plugged.handlers.get("hello_greet")!({ name: "Tiny" }, { user: { username: "mcpowner" } } as never)).toEqual({ greeting: "hello, Tiny" });
  });

  // With the owner's plug-in folder present it answers editor_list and editor_run instead, so the built-ins are checked only without it.
  it.skipIf(existsSync(new URL("../plugins/baby-acrobatics", import.meta.url)))("the built-in AI Editor tools answer with no plug-in", async () => {
    expect((await tool("editor_list")).value).toEqual({ edits: [] });
    expect((await tool("editor_run", { edit: "x", kind: "send_to_review" })).value).toContain("needs the draft");
  });

  it("lets a plug-in replace a built-in tool by name: its version is listed once and its handler answers the call", async () => {
    const { handle, pluginToolsOf } = await import("./mcp");
    const def = (name: string, description: string) => ({ name, description, inputSchema: { type: "object", properties: {} } });
    const plugged = pluginToolsOf([
      {
        id: "tiny",
        tools: {
          defs: [def("editor_list", "Tiny Acrobatics edits.")],
          handlers: { editor_list: async () => ({ edits: ["tiny-edit"] }) },
          replaces: ["editor_list"],
        },
      },
    ]);
    const headers = new Headers({ authorization: full });
    const call = async () => new Response("{}");
    const list = (await handle(call, headers, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "https://tools.example.com", user, plugged)) as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const hits = list.result.tools.filter((t) => t.name === "editor_list");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.description).toBe("Tiny Acrobatics edits.");
    const res = (await handle(
      call,
      headers,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "editor_list", arguments: {} } },
      "https://tools.example.com",
      user,
      plugged,
    )) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(res.result.isError).toBeUndefined();
    expect(JSON.parse(res.result.content[0]!.text)).toEqual({ edits: ["tiny-edit"] });
  });

  it("refuses a replace that names no built-in, a built-in twice, or a name the plug-in does not serve", async () => {
    const { pluginToolsOf } = await import("./mcp");
    const def = (name: string) => ({ name, description: "x", inputSchema: { type: "object", properties: {} } });
    const handler = async () => ({});
    expect(() => pluginToolsOf([{ id: "tiny", tools: { defs: [def("tiny_only")], handlers: { tiny_only: handler }, replaces: ["tiny_only"] } }])).toThrow(
      "plug-in tiny: tiny_only is not a built-in tool it can replace",
    );
    expect(() => pluginToolsOf([{ id: "tiny", tools: { defs: [def("setup_status")], handlers: { setup_status: handler }, replaces: ["setup_status"] } }])).toThrow(
      "plug-in tiny: setup_status is not a built-in tool it can replace",
    );
    expect(() => pluginToolsOf([{ id: "tiny", tools: { defs: [], handlers: {}, replaces: ["editor_list"] } }])).toThrow(
      "plug-in tiny: replaces tool editor_list but serves no tool of that name",
    );
    expect(() =>
      pluginToolsOf([
        { id: "tiny", tools: { defs: [def("editor_list")], handlers: { editor_list: handler }, replaces: ["editor_list"] } },
        { id: "tinier", tools: { defs: [def("editor_list")], handlers: { editor_list: handler }, replaces: ["editor_list"] } },
      ]),
    ).toThrow("plug-in tinier: editor_list is already replaced by another plug-in");
    expect(() =>
      pluginToolsOf([
        { id: "tiny", tools: { defs: [def("editor_list")], handlers: { editor_list: handler }, replaces: ["editor_list"] } },
        { id: "tinier", tools: { defs: [def("editor_list")], handlers: { editor_list: handler } } },
      ]),
    ).toThrow("plug-in tinier: tool editor_list is already served");
  });

  it("can plan without opening an edit and carry a format choice into a stopped agent edit", async () => {
    const site = fakeSite({ "POST /api/editor": () => ({ id: "edit_tiny" }) });
    const brief = "Use my podcast interview";
    const guide = await callWith(site, "editor_guide", { brief, format: "documentary" });
    expect(guide.value).toMatchObject({ basis: "selected", format: "documentary", first_move: expect.stringContaining("what the material supports") });
    const args = { sources: ["v_a"], brief, mode: "agent", start: false };
    expect((await callWith(site, "editor_create", { ...args, format: "unknown" })).error).toBe(true);
    expect(site.hits).toHaveLength(0);
    const edit = await callWith(site, "editor_create", { ...args, format: guide.value.format });
    expect(edit.value).toMatchObject({ status: "made", note: expect.stringContaining("without starting") });
    expect(site.hits).toHaveLength(1);
    expect(site.hits[0]!.body).toMatchObject({ brief, mode: "agent", policy: { format: "documentary" } });
  });

  // replaced (UNIFIED-PRD §4.7, §4.8): the edit is read once for the Downloads card; voice_make is gated on setup
  it("editor_create makes the edit from the takes and starts it at analyze; start=false only makes it", async () => {
    const site = fakeSite({ "POST /api/editor": () => ({ id: "edit_tiny" }), "POST /api/editor/edit_tiny/run": () => ({ ok: true }), "GET /api/editor/edit_tiny": () => ({ jobs: [] }) });
    const out = await callWith(site, "editor_create", {
      sources: ["v_a", "v_b"],
      name: "Tiny Acrobatics cut",
      brief: "A short hype reel",
      script: "Hook line",
      versions: 2,
      target_s: 45,
      broll_folder: "coll_b",
    });
    // then the edit is read once: a step queued with no reader and Downloads off answers the card instead (downloadsWaiting)
    expect(site.hits.map((h) => `${h.method} ${h.path}`)).toEqual(["POST /api/editor", "POST /api/editor/edit_tiny/run", "GET /api/editor/edit_tiny"]);
    expect(site.hits[0]!.body).toEqual({ sources: ["v_a", "v_b"], name: "Tiny Acrobatics cut", brief: "A short hype reel", script: "Hook line", versions: 2, targetS: 45, brollCollectionId: "coll_b" });
    expect(site.hits[1]!.body).toEqual({ from: "analyze" });
    expect(out.value).toEqual({ id: "edit_tiny", name: "Tiny Acrobatics cut", status: "started", link: "https://tools.example.com/editor/edit_tiny", note: expect.any(String) });

    // a queued step with no reader and Downloads off: the answer is the card, not the edit (UNIFIED-PRD 4.7)
    const waiting = fakeSite({
      "POST /api/editor": () => ({ id: "edit_tiny" }),
      "POST /api/editor/edit_tiny/run": () => ({ ok: true }),
      "GET /api/editor/edit_tiny": () => ({ jobs: [{ id: 3, state: "queued", downloads: { libraryId: "lib_t", workspace: "ws_t" } }] }),
    });
    const asked = await callWith(waiting, "editor_create", { sources: ["v_a"] });
    expect(asked.value).toEqual({ action_needed: expect.objectContaining({ kind: "downloads", libraryId: "lib_t", workspace: "ws_t", actions: [expect.objectContaining({ id: "turn_on" })] }), stop: expect.any(String) });

    // voice_make saves into the Media Library, which this account has set up (the gate passes; a library not set up is media-ready.test.ts)
    // only where the built-in AI Editor answers: mcp.ts notHere hides its tools, voice_make included, where a plug-in answers /api/editor (studio runs)
    if (!(await import("./lib/plugin")).pluginReplaces("/api/editor")) {
      const voice = fakeSite({ "POST /api/editor/voice": () => ({ versionId: "v_x", name: "Tiny voice", voice: { name: "Tiny" }, libraryId: "lib_mcp", assetId: "a_x" }) });
      expect((await callWith(voice, "voice_make", { text: "Hello" })).value).toMatchObject({ version_id: "v_x", voice: "Tiny" });
      expect(voice.hits.map((h) => `${h.method} ${h.path}`)).toEqual(["POST /api/editor/voice"]);
    }

    const made = fakeSite({ "POST /api/editor": () => ({ id: "edit_tiny" }) });
    const kept = await callWith(made, "editor_create", { sources: ["v_a"], start: false });
    expect(made.hits.map((h) => `${h.method} ${h.path}`)).toEqual(["POST /api/editor"]);
    expect(made.hits[0]!.body).toEqual({ sources: ["v_a"] }); // no targetS or brollCollectionId unless given
    expect(kept.value).toMatchObject({ id: "edit_tiny", name: "Untitled edit", status: "made" });

    const none = fakeSite({});
    expect(await callWith(none, "editor_create", { sources: [] })).toEqual({ error: true, value: expect.stringContaining("Give sources") });
    expect(none.hits).toHaveLength(0);
  });

  it("media_search searches the first library with the q, kind, folder and since the AI gave", async () => {
    const site = fakeSite({
      "GET /api/library": () => ({ libraries: [{ id: "lib_home" }, { id: "lib_other" }] }),
      "GET /api/library/lib_home/assets": () => ({
        items: [
          {
            id: "a1",
            versionId: "v1",
            title: "Handstand take",
            kind: "video",
            state: "ready",
            durationS: 12.5,
            tags: ["gym"],
            description: { text: "Tiny Acrobatics handstand on the mat" },
            capturedAt: Date.parse("2026-11-09T15:30:00Z"),
          },
        ],
      }),
    });
    const out = await callWith(site, "media_search", { q: "handstand", kind: "video", folder: "coll_b", since: "2026-11-09T00:00:00Z", limit: 5 });
    const search = site.hits.find((h) => h.path.startsWith("/api/library/lib_home/assets"))!;
    expect(Object.fromEntries(new URL(search.path, "https://x.test").searchParams)).toEqual({
      limit: "5",
      q: "handstand",
      kind: "video",
      collectionId: "coll_b",
      from: String(Date.parse("2026-11-09T00:00:00Z")),
    });
    expect(site.hits.some((h) => h.path.includes("lib_other"))).toBe(false);
    expect(out.value).toEqual({
      library: "lib_home",
      files: [
        {
          id: "a1",
          versionId: "v1",
          title: "Handstand take",
          kind: "video",
          state: "ready",
          durationS: 12.5,
          tags: ["gym"],
          description: "Tiny Acrobatics handstand on the mat",
          captured: "2026-11-09 15:30",
        },
      ],
    });
    await callWith(site, "media_search", {});
    const newest = new URL(site.hits.at(-1)!.path, "https://x.test").searchParams;
    expect(Object.fromEntries(newest)).toEqual({ limit: "50" }); // no q: the newest files
  });

  // replaced (UNIFIED-PRD §4.8): the tool asks the library (setup, a plug-in's refusal) before it imports
  it("media_import_folder sends the folder, since as epoch ms and the folder id, and shapes the files and scripts", async () => {
    const site = fakeSite({
      "GET /api/library": () => ({ libraries: [{ id: "lib_home" }] }),
      "GET /api/library/lib_home/assets": () => ({ items: [{ id: "a1", versionId: "v_1", kind: "video", state: "ready", durationS: 40, width: 1920, roll: "a" }] }),
      "POST /api/library/import-folder": () => ({
        libraryId: "lib_home",
        imported: [
          { file: "/Tiny/Footage/Take 1.mov", versionId: "v_1" },
          { file: "/Tiny/Footage/Broken.mov", error: "unreadable" },
        ],
        scripts: [{ file: "/Tiny/Footage/script.txt", text: "Hook line" }],
      }),
    });
    const out = await callWith(site, "media_import_folder", { path: "/Tiny/Footage", since: "2026-11-10T00:00:00+02:00", folder: "coll_b" });
    // the library's own answer is asked first (mcp.ts media_import_folder), so the import is the POST
    expect(site.hits.find((h) => h.method === "POST")!.body).toEqual({ path: "/Tiny/Footage", since: Date.parse("2026-11-10T00:00:00+02:00"), collectionId: "coll_b" });
    expect(out.value).toEqual({
      imported: 1,
      said: "1 clip added: 1 A-roll",
      files: [
        { file: "/Tiny/Footage/Take 1.mov", version_id: "v_1" },
        { file: "/Tiny/Footage/Broken.mov", error: "unreadable" },
      ],
      scripts: [{ file: "/Tiny/Footage/script.txt", text: "Hook line" }],
      note: expect.stringContaining("editor_create can take them"),
    });

    const nothing = fakeSite({ "GET /api/library": () => ({ libraries: [{ id: "lib_home" }] }), "POST /api/library/import-folder": () => ({ libraryId: "lib_home", imported: [], scripts: [] }) });
    const none = await callWith(nothing, "media_import_folder", { path: "/Tiny/Footage" });
    expect(none.value).toEqual({ imported: 0, files: [], scripts: [], note: "No media files there changed since then." });
    expect(nothing.hits.find((h) => h.method === "POST")!.body).toEqual({ path: "/Tiny/Footage" }); // no since: all of it

    const bad = fakeSite({ "GET /api/library": () => ({ libraries: [{ id: "lib_home" }] }) });
    expect(await callWith(bad, "media_import_folder", { path: "/Tiny/Footage", since: "yesterday" })).toEqual({ error: true, value: expect.stringContaining("is not a date") });
    expect(bad.hits.filter((h) => h.method === "POST")).toHaveLength(0);   // only the library answer is asked, never the import
  });

  it("says in one line how the clips just added were sorted, and media_search with versions waits for the rest", async () => {
    const cards = [
      ...["v1", "v2", "v3"].map((v) => ({ versionId: v, kind: "video", state: "ready", durationS: 60, width: 1920, roll: "a" })),
      ...["v4", "v5", "v6", "v7", "v8", "v9", "v10", "v11", "v12"].map((v) => ({ versionId: v, kind: "video", state: "ready", durationS: 8, width: 1920, roll: "b" })),
    ];
    let sorted = false; // the last clip's transcript comes after the first look
    const site = fakeSite({
      "GET /api/library": () => ({ libraries: [{ id: "lib_home" }] }),
      "GET /api/library/lib_home/assets": () => ({ items: sorted ? cards : [...cards.slice(0, 11), { versionId: "v12", kind: "video", state: "processing" }] }),
      "POST /api/library/import-folder": () => ({ libraryId: "lib_home", imported: cards.map((c) => ({ file: `/Tiny/${c.versionId}.mov`, versionId: c.versionId })), scripts: [] }),
    });
    const { SORT_WAIT_S } = await import("./mcp");
    const was = { ...SORT_WAIT_S };
    SORT_WAIT_S.added = 0;
    try {
      const out = await callWith(site, "media_import_folder", { path: "/Tiny" });
      expect(out.value.said).toBe("12 clips added: 3 A-roll, 8 B-roll, 1 still being sorted");
      expect(out.value.note).toContain("media_search with these versions");
      sorted = true;
      const later = await callWith(site, "media_search", { versions: cards.map((c) => c.versionId), roll: "b" });
      expect(later.value.said).toBe("12 clips added: 3 A-roll, 9 B-roll");
      const asked = new URL(site.hits.at(-1)!.path, "https://x.test").searchParams;
      expect(asked.get("roll")).toBe("b");
      expect(asked.get("versions")).toBe(cards.map((c) => c.versionId).join(","));
    } finally {
      Object.assign(SORT_WAIT_S, was);
    }
  });

  describe("instagram_comments", () => {
    const T = { new: Date.parse("2026-11-09T10:00:00Z"), mid: Date.parse("2026-10-20T10:00:00Z"), old: Date.parse("2026-10-01T10:00:00Z") };
    /** The Analyzer account @tinyacrobatics: a newer post with a link, one with only a shortcode, an older one, and a row with neither. */
    const site = (stuck: string[] = []) =>
      fakeSite({
        "GET /api/instagram/accounts": () => [{ id: "acc_t", username: "tinyacrobatics" }],
        "GET /api/instagram/accounts/acc_t": () => ({
          id: "acc_t",
          username: "tinyacrobatics",
          jobs: [],
          catalog: [
            { shortcode: "PostNew", url: "https://www.instagram.com/reel/PostNew/", takenAt: T.new },
            { shortcode: "PostMid", takenAt: T.mid },
            { shortcode: "PostOld", url: "https://www.instagram.com/p/PostOld/", takenAt: T.old },
            { takenAt: T.new },
          ],
        }),
        "POST /api/instagram": (b) => ({
          posts: (b.urls as string[]).map((u) => {
            const sc = /\/(?:p|reel)\/([^/]+)\//.exec(u)![1]!;
            const status = stuck.includes(sc) ? "pending" : sc === "PostOld" ? "failed" : "complete";
            // a post being pulled is processing (its comments still pending); a pulled one is ready
            return { id: `id_${sc}`, shortcode: sc, status: status === "pending" ? "processing" : "ready", comments: { status }, hasComments: sc !== "PostOld" };
          }),
        }),
        "GET /api/instagram/id_PostMid": () => ({ id: "id_PostMid", shortcode: "PostMid", ...(stuck.includes("PostMid") ? { status: "processing", comments: { status: "pending" } } : { status: "ready", comments: { status: "complete" } }) }),
        "GET /api/instagram/id_PostNew/comments": () => ({
          comments: [
            { text: "How long did it take you?", likeCount: 4, replyCount: 0, judged: { kind: "question" } },
            { text: "Buy my course now!", likeCount: 50, replyCount: 0, judged: { kind: "spam" } },
            { text: "Great video", likeCount: 9, replyCount: 1, judged: { kind: "praise" } },
          ],
        }),
        "GET /api/instagram/id_PostMid/comments": () => ({
          comments: [
            { text: "Where is the mat from?", likeCount: 20, replyCount: 2, judged: { kind: "question" } },
            { text: "ok", likeCount: 1, replyCount: 0 },
          ],
        }),
      });

    it("reads the posts since a date, leaves out spam, and sorts the comments by likes", async () => {
      const fake = site();
      const out = await callWith(fake, "instagram_comments", { account: "@TinyAcrobatics", since: "2026-10-15" });
      expect(fake.hits.find((h) => h.method === "POST")!.body).toEqual({
        urls: ["https://www.instagram.com/reel/PostNew/", "https://www.instagram.com/p/PostMid/"],
        recipe: { preset: "custom", jobs: ["comments"] },
        run: "now",
      });
      expect(out.value).toEqual({
        account: "tinyacrobatics",
        posts: 2,
        comments: [
          { post: "PostMid", text: "Where is the mat from?", likes: 20, replies: 2, kind: "question" },
          { post: "PostNew", text: "Great video", likes: 9, replies: 1, kind: "praise" },
          { post: "PostNew", text: "How long did it take you?", likes: 4, replies: 0, kind: "question" },
          { post: "PostMid", text: "ok", likes: 1, replies: 0 },
        ],
        total: 4,
      });
      expect(out.value).not.toHaveProperty("pending");
    });

    it("takes the posts given by shortcode, lists a failed one, and says so when no post is in range", async () => {
      const fake = site();
      const out = await callWith(fake, "instagram_comments", { account: "tinyacrobatics", shortcodes: ["PostOld"] });
      expect(fake.hits.find((h) => h.method === "POST")!.body!.urls).toEqual(["https://www.instagram.com/p/PostOld/"]);
      expect(out.value).toEqual({ account: "tinyacrobatics", posts: 1, comments: [], total: 0, failed: ["PostOld"] });
      expect(fake.hits.some((h) => h.path === "/api/instagram/id_PostOld/comments")).toBe(false); // no comments file for a failed post

      const none = site();
      const empty = await callWith(none, "instagram_comments", { account: "tinyacrobatics", since: "2030-01-01" });
      expect(empty.value).toMatchObject({ posts: 0, comments: [] });
      expect(none.hits.some((h) => h.method === "POST")).toBe(false);
    });

    it("caps the comments at max, and lists a post still pulling as pending, waiting 45 s at most", async () => {
      vi.useFakeTimers();
      try {
        const fake = site(["PostMid"]);
        const pending = callWith(fake, "instagram_comments", { account: "tinyacrobatics", shortcodes: ["PostNew", "PostMid"], max: 1 });
        await vi.advanceTimersByTimeAsync(50_000);
        const out = await pending;
        expect(out.value.pending).toEqual(["PostMid"]);
        expect(out.value.note).toContain("instagram_comments again");
        expect(out.value.total).toBe(2); // the spam left out, the cap applied after the count
        expect(out.value.comments).toEqual([{ post: "PostNew", text: "Great video", likes: 9, replies: 1, kind: "praise" }]);
        expect(fake.hits.filter((h) => h.path === "/api/instagram/id_PostMid").length).toBeGreaterThan(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("refuses dock-only folder_list to an outside API key", async () => {
    const res = await tool("folder_list", { path: "/tmp" });
    expect(res.error).toBe(true);
    expect(res.value).toContain("folder_list is for the assistant only.");
  });

  it("separates an approved opening from its full cut and a completed film in the Review index", async () => {
    const asset = (count: number, approved: number, open: number) => ({
      versions: Array.from({ length: count }, (_, i) => ({ n: i + 1, createdAt: 100 + i })),
      approval: { status: "approved", of: 99 + approved },
      latestOpenComments: open,
    });
    const call = async (path: string) => Response.json(path === "/api/review" ? [asset(6, 5, 71), asset(11, 11, 0)] : []);
    const response = await handle(call, new Headers({ authorization: full }), {
      jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "list_reviews", arguments: {} },
    }, "https://tools.example.com", user) as { result: { content: { text: string }[] } };
    expect(JSON.parse(response.result.content[0]!.text).reviews).toMatchObject([
      { latest_version: 6, approval: "none", latest_open_comments: 71 },
      { latest_version: 11, approval: "approved", latest_open_comments: 0 },
    ]);
  });

  it("get_review omits invalid images on 503/409/500 or non-image frame responses and includes an HTTP status note", async () => {
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const assetId = "11111111-1111-4111-8111-111111111111";
    const call = async (reqPath: string) => {
      if (reqPath === `/api/review/assets/${assetId}`) {
        return new Response(
          JSON.stringify({
            asset: {
              id: assetId,
              name: "Cut v1",
              versions: [
                { n: 1, createdAt: 1000, name: "v1.mp4", duration: 30, fps: 30, width: 1920, height: 1080, status: "ready" },
                { n: 2, createdAt: 2000, name: "v2.mp4", status: "ready" },
              ],
              approval: { of: 1000, status: "changes" },
            },
            comments: [
              { id: "latest", version: 2, text: "Latest", author: "ana", t: 1, createdAt: 2001, resolved: false },
              { id: "c_ok", version: 1, text: "Good frame", author: "ana", t: 2, createdAt: 1000, resolved: false },
              { id: "c_503", version: 1, text: "Mac offline", author: "ana", t: 5, createdAt: 1001, resolved: false },
              { id: "c_409", version: 1, text: "Conflict", author: "ana", t: 10, createdAt: 1002, resolved: false },
              { id: "c_500", version: 1, text: "Crash", author: "ana", t: 15, createdAt: 1003, resolved: false },
              { id: "c_202", version: 1, text: "Rendering", author: "ana", t: 20, createdAt: 1004, resolved: false },
              { id: "c_json200", version: 1, text: "Bad proxy", author: "ana", t: 25, createdAt: 1005, resolved: false },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (reqPath.includes("c=c_ok") || reqPath.includes("c=latest")) return new Response(fakeJpeg, { status: 200, headers: { "content-type": "image/jpeg" } });
      if (reqPath.includes("c=c_503")) return new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "content-type": "application/json" } });
      if (reqPath.includes("c=c_409")) return new Response(JSON.stringify({ error: "not ready" }), { status: 409, headers: { "content-type": "application/json" } });
      if (reqPath.includes("c=c_500")) return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
      if (reqPath.includes("c=c_202")) return new Response(JSON.stringify({ line: "still making it" }), { status: 202, headers: { "content-type": "application/json" } });
      if (reqPath.includes("c=c_json200")) return new Response(JSON.stringify({ error: "unexpected" }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response("not found", { status: 404 });
    };
    const res = (await handle(
      call,
      new Headers({ authorization: full }),
      { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "get_review", arguments: { link: `https://tools.example.com/review/${assetId}?v=1`, frames: 6 } } },
      "https://tools.example.com",
      user,
    )) as { result: { content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>; isError?: boolean } };

    expect(res.result.isError).toBeUndefined();
    const images = res.result.content.filter((c) => c.type === "image");
    expect(JSON.parse(res.result.content[0]!.text!)).toMatchObject({
      selected_version: 1, approval: "changes", approval_version: 1,
      versions: [{ approval: "changes", open_notes: 6 }, { n: 2 }],
    });
    // Only c_ok produces an image block — never base64-encoded JSON from 503/409/500/202/json-200
    expect(JSON.parse(res.result.content[0]!.text!).frame_coverage).toMatchObject({
      eligible: 6, returned: ["c_ok"], unavailable: ["c_503", "c_409", "c_500", "c_202", "c_json200"], next_offset: null,
    });
    const later = await handle(call, new Headers({ authorization: full }), {
      jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "get_review", arguments: { link: assetId, frames: 1, frame_offset: 0, checks: [{ output: "clean", comments: ["c_ok", "c_ok", "other"] }, { output: "captions", comments: [] }] } },
    }, "https://tools.example.com", user) as { result: { content: { text: string }[] } };
    expect(JSON.parse(later.result.content[0]!.text)).toMatchObject({
      selected_version: 2, approval: "none", comment_scope: "all versions",
      versions: [{ approval: "changes", open_notes: 6 }, { open_notes: 1 }],
    });
    expect(JSON.parse(later.result.content[0]!.text).reported_coverage).toMatchObject([
      { output: "clean", total: 7, reported_checked: 1, unknown: ["other"], missing: ["c_503", "c_409", "c_500", "c_202", "c_json200", "latest"] },
      { output: "captions", total: 7, reported_checked: 0 },
    ]);
    expect(JSON.parse(later.result.content[0]!.text).frame_coverage).toMatchObject({ offset: 0, returned: ["latest"], next_offset: 1 });
    const older = await handle(call, new Headers({ authorization: full }), {
      jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "get_review", arguments: { link: assetId, frames: 1, frame_offset: 1 } },
    }, "https://tools.example.com", user) as typeof later;
    expect(JSON.parse(older.result.content[0]!.text).frame_coverage.returned).toEqual(["c_ok"]);
    expect(images).toHaveLength(1);
    expect(images[0]).toEqual({ type: "image", mimeType: "image/jpeg", data: Buffer.from(fakeJpeg).toString("base64") });

    const texts = res.result.content.filter((c) => c.type === "text").map((c) => c.text ?? "");
    expect(texts).toContain("Frame at 0:05.00 unavailable (HTTP 503)");
    expect(texts).toContain("Frame at 0:10.00 unavailable (HTTP 409)");
    expect(texts).toContain("Frame at 0:15.00 unavailable (HTTP 500)");
    expect(texts).toContain("Its frame: still making it");
    expect(texts).toContain("Frame at 0:25.00 unavailable (HTTP 200)");
  });

  it("lists media_inspect and media_look with read-only annotations", async () => {
    const { LABELLED, annotationsOf } = await import("./mcp");
    const list = (await (await rpc("tools/list")).json()) as { result: { tools: Array<{ name: string; annotations?: { readOnlyHint: boolean; destructiveHint: boolean } }> } };
    for (const name of ["media_inspect", "media_look"]) {
      expect(LABELLED.has(name)).toBe(true);
      expect(annotationsOf(name)).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      const def = list.result.tools.find((t) => t.name === name);
      expect(def).toBeDefined();
      expect(def!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it("builds render_sandbox work cards across Review-filed, staged, unfiled, and empty branches and resolves step labels from MODULE_STEPS", async () => {
    const { stepFor } = await import("./mcp");
    expect(stepFor("render_sandbox", {})).toBe("Rendering in isolated sandbox");
    expect(stepFor("timeline_reframe", {})).toBe("Reframing the timeline");

    // 1. Review-filed branch
    expect(workFor("render_sandbox", { title: "Hero cut", variant: "v2" }, { assetId: "ast-1", versionN: 3, editId: "ed-1", variant: "v2" })).toEqual({
      card: {
        id: "review:ast-1",
        kind: "review",
        title: "Hero cut",
        href: "/review/ast-1?v=3",
        status: "done",
        detail: "Filed v3 in Review",
      },
    });

    // 2. Staged branch
    expect(workFor("render_sandbox", { variant: "v1" }, { editId: "ed-2", variant: "v1", staged: true })).toEqual({
      card: {
        id: "edit:ed-2:sandbox:v1",
        kind: "edit",
        title: "Sandbox render (v1)",
        href: "/editor/ed-2",
        status: "done",
        detail: "Staged for visual inspection",
      },
    });

    // 3. Unfiled edit branch
    expect(workFor("render_sandbox", { title: "Draft cut" }, { editId: "ed-3", variant: "v1", staged: false })).toEqual({
      card: {
        id: "edit:ed-3:sandbox:v1",
        kind: "edit",
        title: "Draft cut",
        href: "/editor/ed-3",
        status: "done",
        detail: "Sandbox render ready",
      },
    });

    // Neither assetId nor editId -> null
    expect(workFor("render_sandbox", {}, {})).toBeNull();
  });

  it("upload_file accepts POSIX and Windows paths and emits a matching shell or PowerShell command", async () => {
    const { buildUploadCommand } = await import("./mcp");

    // Pure helper checks: POSIX quoting and Windows PowerShell single-quote escaping
    const posix = buildUploadCommand("/Users/tiny/My's Video/clip.mov", 3, 1024, "https://tools.example.com/api/upload/tok'1");
    expect(posix.shell).toBe("sh");
    expect(posix.command).toContain("dd if='/Users/tiny/My'\\''s Video/clip.mov'");
    expect(posix.command).toContain("'https://tools.example.com/api/upload/tok'\\''1/'\"$n\"");
    expect(posix.command).toContain("bs=1024 skip=$((n-1)) count=1");
    expect(posix.command).toContain("seq 1 3");
    expect(posix.command).toMatch(/^\(for n in \$\(seq 1 3\);.*\|\| exit 1; done\)$/);

    const aligned = buildUploadCommand("/Users/tiny/clip.mov", 2, 16 * 1024 * 1024, "https://tools.example.com/api/upload/ctu_abc.def");
    expect(aligned.command).toContain("bs=65536 skip=$(((n-1)*256)) count=256");
    expect(aligned.command).toMatch(/(\/api\/upload\/ctu_[\w.-]+)\//);

    // Running the POSIX command with a failing curl exits non-zero and stops before subsequent parts
    const { spawnSync } = await import("node:child_process");
    const { chmodSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const scratch = mkdtempSync(path.join(tmpdir(), "mcp-upload-cmd-"));
    try {
      const sampleFile = path.join(scratch, "clip.bin");
      const callsLog = path.join(scratch, "calls.log");
      const fakeCurl = path.join(scratch, "curl");
      writeFileSync(sampleFile, Buffer.alloc(2048, 7));
      writeFileSync(fakeCurl, `#!/bin/sh\necho "$@" >> "${callsLog}"\nexit 22\n`);
      chmodSync(fakeCurl, 0o755);
      const failingPosix = buildUploadCommand(sampleFile, 3, 1024, "https://tools.example.com/api/upload/tok", "posix");
      const run = spawnSync("sh", ["-c", failingPosix.command], {
        env: { ...process.env, PATH: `${scratch}:${process.env.PATH ?? ""}` },
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      const logged = readFileSync(callsLog, "utf8").trim().split("\n");
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("/tok/1");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }

    const win = buildUploadCommand("C:\\Users\\Tiny\\My's Videos\\clip.mov", 2, 2048, "https://tools.example.com/api/upload/tok");
    expect(win.shell).toBe("powershell");
    expect(win.command).toContain("[System.IO.File]::OpenRead('C:\\Users\\Tiny\\My''s Videos\\clip.mov')");
    expect(win.command).toContain("while ($read -lt $buf.Length) { $got=$fs.Read($buf,$read,$buf.Length-$read); if ($got -le 0) { break }; $read+=$got }");
    expect(win.command).toContain('if ($read -le 0) { throw "Unexpected EOF at part $n" }');
    expect(win.command).not.toContain("if ($read -le 0) { break }");
    expect(win.command).toContain("$chunk=New-Object byte[] $read; [Array]::Copy($buf,$chunk,$read)");
    expect(win.command).not.toContain("$buf[0..($read-1)]");
    expect(win.command).toContain("Invoke-RestMethod -Method Put");
    expect(win.command).toContain("for ($n=1; $n -le 2; $n++)");

    // Defense-in-depth rejection of control chars in both filePath and uploadUrlBase
    for (const bad of ["a\nb", "a\rb", "a\0b"]) {
      expect(() => buildUploadCommand(`/Users/tiny/${bad}.mov`, 1, 1024, "https://tools.example.com/api/upload/tok")).toThrow();
      expect(() => buildUploadCommand("/Users/tiny/clip.mov", 1, 1024, `https://tools.example.com/api/upload/${bad}`)).toThrow();
    }

    const winCurly = buildUploadCommand("C:\\Users\\Tiny\\Tiny\u2019s \u2018Reel\u2018\\clip.mov", 1, 1024, "https://tools.example.com/api/upload/tok");
    expect(winCurly.shell).toBe("powershell");
    expect(winCurly.command).toContain("[System.IO.File]::OpenRead('C:\\Users\\Tiny\\Tiny\u2019\u2019s \u2018\u2018Reel\u2018\u2018\\clip.mov')");

    const unc = buildUploadCommand("\\\\nas\\footage\\clip.mp4", 1, 1024, "https://tools.example.com/api/upload/tok");
    expect(unc.shell).toBe("powershell");

    // End-to-end MCP tool call with Windows path, POSIX path, and rejected relative/control-char paths
    const site = fakeSite({
      "POST /api/assistant/files": (b) => ({ id: `f_${b.name}`, partSize: 1024 }),
    });
    const winRes = await callWith(site, "upload_file", { path: "C:\\Users\\tiny\\Videos\\tiny_acro.mp4", size: 2500 });
    expect(winRes.error).toBeUndefined();
    expect(winRes.value.file).toBe("f_tiny_acro.mp4");
    expect(winRes.value.shell).toBe("powershell");
    expect(winRes.value.command).toContain("Invoke-RestMethod -Method Put");

    const posixRes = await callWith(site, "upload_file", { path: "/Users/tiny/Movies/tiny_acro.mov", size: 500 });
    expect(posixRes.error).toBeUndefined();
    expect(posixRes.value.file).toBe("f_tiny_acro.mov");
    expect(posixRes.value.shell).toBe("sh");
    expect(posixRes.value.command).toContain("curl -fsS -X PUT");

    const relRes = await callWith(site, "upload_file", { path: "relative/clip.mp4", size: 500 });
    expect(relRes.error).toBe(true);

    for (const badPath of ["/Users/tiny/a\nb.mov", "C:\\Users\\tiny\\a\rb.mov", "/Users/tiny/a\0b.mov"]) {
      const badRes = await callWith(site, "upload_file", { path: badPath, size: 500 });
      expect(badRes.error).toBe(true);
    }
  });

  it("sanitizes multi-hop and untrusted X-Forwarded-Proto headers when building MCP origin", async () => {
    const prevPublicOrigin = process.env.PUBLIC_ORIGIN;
    delete process.env.PUBLIC_ORIGIN;
    try {
      const callWithProto = async (protoHeader: string) => {
        const res = await app.request("/api/mcp", {
          method: "POST",
          headers: {
            authorization: full,
            "content-type": "application/json",
            "x-forwarded-proto": protoHeader,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ++id,
            method: "tools/call",
            params: { name: "upload_file", arguments: { path: "/Users/tiny/Movies/tiny_proto.mov", size: 500 } },
          }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
        expect(body.result.isError).toBeUndefined();
        return JSON.parse(body.result.content[0]!.text) as { command: string };
      };

      // Multi-hop header picks first token trimmed/lowercased
      const multi = await callWithProto(" HTTPS , http ");
      expect(multi.command).toContain("'https://localhost/api/upload/");

      // Untrusted / injected proto falls back to request URL protocol (http)
      for (const bad of ["javascript", "https;id", "https://evil.example#", "ftp, https"]) {
        const fallback = await callWithProto(bad);
        expect(fallback.command).toContain("'http://localhost/api/upload/");
        expect(fallback.command).not.toContain(bad);
      }
    } finally {
      if (prevPublicOrigin === undefined) delete process.env.PUBLIC_ORIGIN;
      else process.env.PUBLIC_ORIGIN = prevPublicOrigin;
    }
  });

  it("persists Workshop material receipts across simulated server restarts", async () => {
    const { resetMaterialReceiptsCache } = await import("./mcp");
    const s = (await tool("workshop_new_session", { title: "Restart Material Check", notes: "tiny notes" })).value as {
      id: string;
      pieces: Array<{ id: string }>;
    };
    const pieceId = s.pieces[0]!.id;

    // Fetch material via workshop_chat
    expect((await tool("workshop_chat", { session: s.id, piece: pieceId, message: "Write it" })).value).toMatchObject({
      write_it_yourself: true,
    });
    expect(existsSync(path.join(process.env.DATA_DIR!, "mcp-material-receipts.json"))).toBe(true);

    // Simulate server restart by clearing the in-memory receipt cache
    resetMaterialReceiptsCache();

    // Editing the piece with newly written words still succeeds without asking for workshop_chat again
    const edited = await tool("workshop_edit_piece", {
      session: s.id,
      piece: pieceId,
      blocks: [{ text: "Fresh words written after restart" }],
    });
    expect(edited.error).toBeUndefined();
    expect(edited.value.blocks.map((b: { text: string }) => b.text)).toEqual(["Fresh words written after restart"]);
  });

  it("reloads disk material receipts on cache miss and merges peer receipts on save without losing them", async () => {
    const { readFileSync, writeFileSync } = await import("node:fs");
    const receiptsFile = path.join(process.env.DATA_DIR!, "mcp-material-receipts.json");

    const s1 = (await tool("workshop_new_session", { title: "Peer Process A", notes: "tiny notes" })).value as {
      id: string;
      pieces: Array<{ id: string }>;
    };
    const s2 = (await tool("workshop_new_session", { title: "Peer Process B", notes: "tiny notes" })).value as {
      id: string;
      pieces: Array<{ id: string }>;
    };
    const pieceA = s1.pieces[0]!.id;
    const pieceB = s2.pieces[0]!.id;

    // Warm in-memory cache in this process, then simulate another process writing a receipt for pieceA + a peer key
    const existing = existsSync(receiptsFile) ? (JSON.parse(readFileSync(receiptsFile, "utf8")) as Record<string, number>) : {};
    const peerTs = Date.now();
    writeFileSync(receiptsFile, JSON.stringify({ ...existing, [`mcpowner:${pieceA}`]: peerTs, "peer-user:peer-piece": peerTs }));

    // Without clearing cache, this process sees pieceA's receipt from disk on cache miss
    const editedA = await tool("workshop_edit_piece", {
      session: s1.id,
      piece: pieceA,
      blocks: [{ text: "Words written after peer process fetched material" }],
    });
    expect(editedA.error).toBeUndefined();
    expect(editedA.value.blocks.map((b: { text: string }) => b.text)).toEqual(["Words written after peer process fetched material"]);

    // Now simulate another peer writing a brand-new key right before this process calls workshop_chat for pieceB
    const beforeSave = JSON.parse(readFileSync(receiptsFile, "utf8")) as Record<string, number>;
    writeFileSync(receiptsFile, JSON.stringify({ ...beforeSave, "peer-user:concurrent-piece": peerTs + 1 }));

    expect((await tool("workshop_chat", { session: s2.id, piece: pieceB, message: "Write it" })).value).toMatchObject({
      write_it_yourself: true,
    });

    // Disk file retains both this process's new receipt and the peer process's concurrent receipt
    const afterSave = JSON.parse(readFileSync(receiptsFile, "utf8")) as Record<string, number>;
    expect(afterSave[`mcpowner:${pieceB}`]).toBeTypeOf("number");
    expect(afterSave["peer-user:concurrent-piece"]).toBe(peerTs + 1);
    expect(afterSave["peer-user:peer-piece"]).toBe(peerTs);
  });
});

describe("what the assistant asks the Workshop's writer", () => {
  it("is the person's typed words with the assistant's as notes, or the assistant's own when their last message had none", () => {
    expect(writerAsk({ text: "Write a reel" }, "A reel about balance", undefined, [])).toEqual({ text: "Write a reel", found: "A reel about balance", pasted: [] });
    // a clip or a paste sent alone: the writer was asked with no message and answered "Write a message first"
    expect(writerAsk({ text: " " }, "A reel about balance", "From the clip", ["their paste"])).toEqual({
      text: "A reel about balance",
      found: "From the clip",
      pasted: [{ name: "Pasted text", text: "their paste" }],
    });
    // nobody typed (a scheduled run, an answer button): the assistant's message as it is
    expect(writerAsk(undefined, "A reel", undefined, [])).toEqual({ text: "A reel" });
  });
});
