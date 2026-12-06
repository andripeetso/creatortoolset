import { afterEach, describe, expect, it } from "vitest";
import {
  LABELLED,
  RETIRED_TOOL_ALIASES,
  SPECIALIZED_DOMAINS,
  annotationsOf,
  clearEnabledDomains,
  domainOfTool,
  domainsForPage,
  enableSessionDomains,
  getEnabledDomains,
  handle,
  listToolsForSession,
  normalizeDomain,
  pluginToolsOf,
} from "./mcp";
import { aliasStr, normalizeToolArgs } from "./mcp-tools/types";
import type { SessionUser } from "./users";

const USER: SessionUser = { username: "consolidation-user", role: "admin", cloud: false, off: [] };
const ORIGIN = "https://toolset.test";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type CapturedCall = { path: string; method: string; body: unknown };

function mockCall(routes: (path: string, method: string, body: unknown) => Response | null) {
  const seen: CapturedCall[] = [];
  const call = async (path: string, init: RequestInit): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ path, method, body });
    const res = routes(path, method, body);
    return res ?? jsonRes({ error: `Unhandled route ${method} ${path}` }, 404);
  };
  return { call, seen };
}

async function rpc(
  call: (path: string, init: RequestInit) => Promise<Response>,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = { authorization: "Bearer ctk_consolidation_session_a" },
) {
  const res = await handle(call, new Headers(headers), { jsonrpc: "2.0", id: 1, method, params }, ORIGIN, USER, pluginToolsOf([]));
  return (res as { result?: Record<string, unknown>; error?: { code: number; message: string } }).result!;
}

afterEach(() => {
  clearEnabledDomains();
});

describe("WS-18A: MCP tool consolidation, dynamic domain loading & terminology aliases", () => {
  describe("(a) Consolidated tool surface & schema reduction", () => {
    it("loads only core tools (~30) by default in listToolsForSession({}) and cuts schema size by >= 50%", () => {
      const coreTools = listToolsForSession({});
      const allTools = listToolsForSession({ includeAll: true });

      const coreNames = new Set(coreTools.map((t) => t.name));
      const allNames = new Set(allTools.map((t) => t.name));

      expect(coreTools.length).toBeLessThanOrEqual(35);
      expect(coreTools.length).toBeGreaterThanOrEqual(25);
      expect(allTools.length).toBeGreaterThan(coreTools.length * 2);

      const coreBytes = JSON.stringify(coreTools).length;
      const allBytes = JSON.stringify(allTools).length;
      const reduction = 1 - coreBytes / allBytes;
      expect(reduction).toBeGreaterThanOrEqual(0.5);

      // Canonical unified tools + dynamic loader must be in core
      for (const name of ["tools_enable", "editor_patch", "sfx_add", "media_search", "media_inspect", "media_look", "editor_view", "editor_render"]) {
        expect(coreNames.has(name)).toBe(true);
      }

      // Retired overlapping aliases must never be advertised in default OR full schemas
      for (const retired of RETIRED_TOOL_ALIASES.keys()) {
        expect(coreNames.has(retired)).toBe(false);
        expect(allNames.has(retired)).toBe(false);
      }
      expect(allNames.has("editor_cut")).toBe(false);
      expect(allNames.has("broll_search")).toBe(false);
      expect(allNames.has("find_sound_effects")).toBe(false);

      // Specialized domain tools are excluded from default core session
      for (const name of ["design_make", "workshop_chat", "captions_edit", "anim_build", "instagram_posts", "finals_pieces", "notes_list"]) {
        expect(coreNames.has(name)).toBe(false);
        expect(allNames.has(name)).toBe(true);
      }
    });

    it("exposes unified schemas on editor_patch, sfx_add, and media_search and labels tools_enable as read-only", () => {
      const byName = new Map(listToolsForSession({}).map((t) => [t.name, t]));

      const patchProps = (byName.get("editor_patch")!.inputSchema as { properties: Record<string, unknown> }).properties;
      expect(patchProps).toHaveProperty("edit");
      expect(patchProps).toHaveProperty("version");
      expect(patchProps).toHaveProperty("draft");
      expect(patchProps).toHaveProperty("sources");
      expect(patchProps).toHaveProperty("render");

      const sfxProps = (byName.get("sfx_add")!.inputSchema as { properties: Record<string, unknown> }).properties;
      expect(sfxProps).toHaveProperty("edit");
      expect(sfxProps).toHaveProperty("sounds");
      expect(sfxProps).toHaveProperty("type");
      expect(sfxProps).toHaveProperty("words");
      expect(sfxProps).toHaveProperty("count");
      expect(sfxProps).toHaveProperty("mode");

      const mediaProps = (byName.get("media_search")!.inputSchema as { properties: Record<string, unknown> }).properties;
      expect(mediaProps).toHaveProperty("q");
      expect(mediaProps).toHaveProperty("query");
      expect(mediaProps).toHaveProperty("edit");
      expect(mediaProps).toHaveProperty("count");

      expect(LABELLED.has("tools_enable")).toBe(true);
      expect(annotationsOf("tools_enable")).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    });

    it("omits retired aliases in JSON-RPC tools/list responses too", async () => {
      const { call } = mockCall(() => null);
      const full = (await rpc(call, "tools/list", {})).tools as Array<{ name: string }>;
      const scoped = (await rpc(call, "tools/list", { scoped: true })).tools as Array<{ name: string }>;

      const fullNames = new Set(full.map((t) => t.name));
      const scopedNames = new Set(scoped.map((t) => t.name));

      expect(scoped.length).toBeLessThanOrEqual(35);
      expect(full.length).toBeGreaterThan(scoped.length * 2);
      for (const retired of ["editor_cut", "broll_search", "find_sound_effects"]) {
        expect(fullNames.has(retired)).toBe(false);
        expect(scopedNames.has(retired)).toBe(false);
      }
      expect(scopedNames.has("tools_enable")).toBe(true);
    });
  });

  describe("(b) Dynamic domain loading via tools_enable", () => {
    it("dynamically unlocks a single domain and reflects it in subsequent scoped tools/list calls", async () => {
      const { call } = mockCall(() => null);
      const sessionHeaders = { authorization: "Bearer ctk_dyn_session_1" };

      const before = ((await rpc(call, "tools/list", { scoped: true }, sessionHeaders)).tools as Array<{ name: string }>).map((t) => t.name);
      expect(before).not.toContain("design_make");
      expect(before).not.toContain("design_get");

      const res = (await rpc(call, "tools/call", { name: "tools_enable", arguments: { domain: "designs" } }, sessionHeaders)) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(res.isError).toBeFalsy();
      const payload = JSON.parse(res.content[0]!.text) as {
        enabled: string[];
        active_domains: string[];
        tool_names: string[];
        tools: Array<{ name: string; inputSchema: unknown }>;
      };
      expect(payload.enabled).toEqual(["designs"]);
      expect(payload.active_domains).toContain("core");
      expect(payload.active_domains).toContain("designs");
      expect(payload.tool_names).toEqual(expect.arrayContaining(["design_get", "design_make", "design_update", "carousel_style_save"]));
      expect(payload.tools.length).toBe(payload.tool_names.length);

      const after = ((await rpc(call, "tools/list", { scoped: true }, sessionHeaders)).tools as Array<{ name: string }>).map((t) => t.name);
      expect(after).toEqual(expect.arrayContaining(["design_get", "design_make", "design_update", "carousel_style_save"]));
      expect(after).not.toContain("captions_edit");

      // Session isolation: a separate session does not inherit session 1's enabled domains
      const otherSession = ((await rpc(call, "tools/list", { scoped: true }, { authorization: "Bearer ctk_dyn_session_2" })).tools as Array<{ name: string }>).map((t) => t.name);
      expect(otherSession).not.toContain("design_make");
    });

    it("supports multiple domains, friendly domain aliases, 'all', and rejects invalid domains", async () => {
      const { call } = mockCall(() => null);
      const sessionHeaders = { authorization: "Bearer ctk_dyn_session_multi" };

      const multi = (await rpc(
        call,
        "tools/call",
        { name: "tools_enable", arguments: { domains: ["workshop", "caption-studio"] } },
        sessionHeaders,
      )) as { content: Array<{ text: string }>; isError?: boolean };
      expect(multi.isError).toBeFalsy();
      const multiData = JSON.parse(multi.content[0]!.text) as { enabled: string[]; tool_names: string[] };
      expect(multiData.enabled).toEqual(["workshop", "captions"]);
      expect(multiData.tool_names).toEqual(expect.arrayContaining(["workshop_chat", "captions_list", "captions_export"]));

      const bad = (await rpc(
        call,
        "tools/call",
        { name: "tools_enable", arguments: { domain: "bogus_domain" } },
        sessionHeaders,
      )) as { content: Array<{ text: string }>; isError?: boolean };
      expect(bad.isError).toBe(true);
      expect(bad.content[0]!.text).toMatch(/Unknown tool domain/i);

      const empty = (await rpc(call, "tools/call", { name: "tools_enable", arguments: {} }, sessionHeaders)) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(empty.isError).toBe(true);
      expect(empty.content[0]!.text).toMatch(/Specify domain or domains/i);

      const allRes = (await rpc(
        call,
        "tools/call",
        { name: "tools_enable", arguments: { domain: "all" } },
        { authorization: "Bearer ctk_dyn_session_all" },
      )) as { content: Array<{ text: string }>; isError?: boolean };
      expect(allRes.isError).toBeFalsy();
      const allData = JSON.parse(allRes.content[0]!.text) as { enabled: string[] };
      expect(allData.enabled).toEqual([...SPECIALIZED_DOMAINS]);
    });

    it("merges session-enabled domains into programmatic listToolsForSession({ sessionKey })", () => {
      enableSessionDomains("sess-prog", ["animator"]);
      expect(getEnabledDomains("sess-prog")).toEqual(["animator"]);
      const names = listToolsForSession({ sessionKey: "sess-prog" }).map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["anim_build", "anim_inspect", "anim_patch", "anim_preview", "anim_render"]));
      expect(normalizeDomain("designer")).toBe("designs");
      expect(normalizeDomain("instagram")).toBe("analyzer");
      expect(normalizeDomain("video-notes")).toBe("notes");
      expect(domainOfTool("design_make")).toBe("designs");
      expect(domainOfTool("editor_patch")).toBe("core");
    });
  });

  describe("(c) Backward-compatible transparent dispatch aliases & unified routing", () => {
    it("dispatches retired editor_cut in read mode, legacy cut mode, and extended patch mode without 'Unknown tool'", async () => {
      const { call, seen } = mockCall((path, method) => {
        if (path === "/api/editor/ed-1" && method === "GET") {
          return jsonRes({ id: "ed-1", name: "Demo Edit", previews: { v1: { assetId: "rev-1", n: 2 } } });
        }
        if (path === "/api/review/assets/rev-1/v/2/timeline" && method === "GET") {
          return jsonRes({
            fps: 30,
            tracks: [{ name: "V1", items: [{ key: "V1:0", rec: 0, len: 90, label: "clip1", before: 15, after: 15 }] }],
            words: [{ t: "hello", rs: 0, re: 15 }],
          });
        }
        if (path === "/api/editor/ed-1/drafts/v1" && method === "GET") {
          return jsonRes({
            filed: null,
            view: {
              fps: 30,
              tracks: [{ name: "V1", items: [{ key: "V1:0", rec: 0, len: 90, label: "clip1", before: 15, after: 15 }] }],
              words: [],
            },
            timeline: {
              fps: 30,
              sources: { s1: { name: "clip1.mp4" } },
              tracks: { V1: { items: [{ src: "s1", rec: 0, len: 90 }] } },
            },
          });
        }
        if (path === "/api/editor/ed-1/drafts/v1/cut" && method === "POST") {
          return jsonRes({ id: "ed-1", name: "Demo Edit", revision: 3 });
        }
        return null;
      });

      // 1. Legacy read mode via retired editor_cut
      const readRes = (await rpc(call, "tools/call", {
        name: "editor_cut",
        arguments: { edit: "ed-1", draft: "v1" },
      })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(readRes.isError).toBeFalsy();
      const readData = JSON.parse(readRes.content[0]!.text) as { clips: Array<{ key: string }>; version: number };
      expect(readData.version).toBe(2);
      expect(readData.clips[0]!.key).toBe("V1:0");

      // 2. Extended editor_cut with render: false routes transparently to unified editor_patch
      const stagedRes = (await rpc(call, "tools/call", {
        name: "editor_cut",
        arguments: { edit: "ed-1", draft: "v1", edits: [{ key: "V1:0", speed: 1.5 }], render: false },
      })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(stagedRes.isError).toBeFalsy();
      const cutPost = seen.find((c) => c.path === "/api/editor/ed-1/drafts/v1/cut" && c.method === "POST");
      expect(cutPost).toBeDefined();
      expect(cutPost!.body).toMatchObject({ render: false });
    });

    it("dispatches retired find_sound_effects AND unified sfx_add (find mode) to /api/sfx/find", async () => {
      const { call, seen } = mockCall((path, method) => {
        if (path === "/api/sfx/find" && method === "POST") {
          return jsonRes({ added: [{ name: "Soft Whoosh", versionId: "v-sfx-1" }], skipped: 0 });
        }
        return null;
      });

      const legacyRes = (await rpc(call, "tools/call", {
        name: "find_sound_effects",
        arguments: { type: "whoosh", words: "soft air", count: 2 },
      })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(legacyRes.isError).toBeFalsy();

      const unifiedRes = (await rpc(call, "tools/call", {
        name: "sfx_add",
        arguments: { type: "whoosh", words: "soft air", count: 2 },
      })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(unifiedRes.isError).toBeFalsy();

      const sfxCalls = seen.filter((c) => c.path === "/api/sfx/find" && c.method === "POST");
      expect(sfxCalls.length).toBe(2);
      expect(sfxCalls[0]!.body).toEqual({ type: "whoosh", words: "soft air", count: 2 });
      expect(sfxCalls[1]!.body).toEqual({ type: "whoosh", words: "soft air", count: 2 });
    });

    it("dispatches retired broll_search AND unified media_search({ edit, q }) to edit-scoped B-roll search", async () => {
      const { call, seen } = mockCall((path, method) => {
        if (path.startsWith("/api/editor/ed-broll/broll/search") && method === "GET") {
          return jsonRes({
            hits: [
              {
                id: "ver-b1",
                title: "Harbour Sunset",
                kind: "video",
                seconds: 6,
                size: "1920x1080",
                fps: 30,
                clean: [[0, 4]],
              },
            ],
          });
        }
        return null;
      });

      const legacy = (await rpc(call, "tools/call", {
        name: "broll_search",
        arguments: { edit_id: "ed-broll", q: "harbour", limit: 3 },
      })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(legacy.isError).toBeFalsy();
      const legacyData = JSON.parse(legacy.content[0]!.text) as { hits: Array<{ src: string; add?: { key: string } }> };
      expect(legacyData.hits[0]!.src).toBe("ver-b1");
      expect(legacyData.hits[0]!.add?.key).toBe("V2:new1");

      const unified = (await rpc(call, "tools/call", {
        name: "media_search",
        arguments: { edit_id: "ed-broll", query: "harbour", count: 3 },
      })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(unified.isError).toBeFalsy();
      const unifiedData = JSON.parse(unified.content[0]!.text) as { hits: Array<{ src: string; add?: { key: string } }> };
      expect(unifiedData.hits[0]!.src).toBe("ver-b1");
      expect(unifiedData.hits[0]!.add?.key).toBe("V2:new1");

      expect(seen.filter((c) => c.path === "/api/editor/ed-broll/broll/search?q=harbour&n=3").length).toBe(2);
    });
  });

  describe("(d) Consistent terminology aliases across tools", () => {
    it("normalizes workspace_id/project_id, piece_id/session_id, draft/variant/version, edit_id/id in normalizeToolArgs", () => {
      expect(aliasStr({ workspace_id: "ws-1" }, "project", "project_id", "workspace_id")).toBe("ws-1");

      // workspace_id <-> project_id <-> project
      expect(normalizeToolArgs({ workspace_id: "ws-1" }, "workshop_sessions")).toMatchObject({
        project: "ws-1",
        project_id: "ws-1",
        workspace_id: "ws-1",
      });
      expect(normalizeToolArgs({ project_id: "ws-2" }, "workshop_new_session")).toMatchObject({
        project: "ws-2",
        workspace_id: "ws-2",
      });
      // Preserves explicit null on schedule_task
      expect(normalizeToolArgs({ id: "t1", project: null }, "schedule_task").project).toBeNull();

      // piece_id <-> session_id <-> session on session-only tools
      expect(normalizeToolArgs({ piece_id: "s-1" }, "workshop_session")).toMatchObject({
        session: "s-1",
        session_id: "s-1",
        piece: "s-1",
        piece_id: "s-1",
      });
      // Does NOT cross-alias session_id into piece when both are distinct concepts
      const editPiece = normalizeToolArgs({ session_id: "s-1", piece_id: "p-2" }, "workshop_edit_piece");
      expect(editPiece.session).toBe("s-1");
      expect(editPiece.piece).toBe("p-2");
      const onlySession = normalizeToolArgs({ session_id: "s-1" }, "workshop_edit_piece");
      expect(onlySession.session).toBe("s-1");
      expect(onlySession.piece).toBeUndefined();

      // draft <-> variant <-> version
      expect(normalizeToolArgs({ edit_id: "e-1", variant: "v2" }, "editor_patch")).toMatchObject({
        edit: "e-1",
        edit_id: "e-1",
        draft: "v2",
        version: "v2",
        variant: "v2",
      });
      expect(normalizeToolArgs({ id: "e-1", draft: "v3" }, "editor_view")).toMatchObject({
        edit: "e-1",
        version: "v3",
        draft: "v3",
      });
      // Review show_video with numeric version does not clobber draft
      const reviewShow = normalizeToolArgs({ link: "https://x/review/abc", version: 2 }, "show_video");
      expect(reviewShow.version).toBe(2);
      expect(reviewShow.draft).toBeUndefined();
    });

    it("resolves terminology aliases end-to-end in live MCP tools/call dispatch", async () => {
      const { call, seen } = mockCall((path, method) => {
        if (path.startsWith("/api/workshop/sessions?projectId=ws-42") && method === "GET") {
          return jsonRes([]);
        }
        if (path === "/api/workshop/sessions/sess-9" && method === "GET") {
          return jsonRes({ id: "sess-9", title: "My Session", status: "draft", posts: [] });
        }
        if (path === "/api/workshop/sessions/sess-9/chat" && method === "GET") {
          return jsonRes([]);
        }
        if (path === "/api/workshop/sessions/sess-9/docs" && method === "GET") {
          return jsonRes([]);
        }
        if (path === "/api/editor/ed-7" && method === "GET") {
          return jsonRes({ id: "ed-7", name: "Edit Seven", brief: "", drafts: [], jobs: [], previews: {} });
        }
        if (path === "/api/editor/ed-7/drafts/v2" && method === "GET") {
          return jsonRes({
            filed: null,
            view: {
              fps: 30,
              tracks: [{ name: "V1", items: [{ key: "V1:0", rec: 0, len: 60, label: "intro" }] }],
              words: [],
            },
            timeline: { fps: 30, sources: {}, tracks: { V1: { items: [] } } },
          });
        }
        if (path === "/api/editor/ed-7/drafts/v2/cut" && method === "POST") {
          return jsonRes({ id: "ed-7", name: "Edit Seven", revision: 2 });
        }
        return null;
      });

      const wsRes = (await rpc(call, "tools/call", {
        name: "workshop_sessions",
        arguments: { workspace_id: "ws-42" },
      })) as { isError?: boolean };
      expect(wsRes.isError).toBeFalsy();
      expect(seen.some((c) => c.path === "/api/workshop/sessions?projectId=ws-42")).toBe(true);

      const sessRes = (await rpc(call, "tools/call", {
        name: "workshop_session",
        arguments: { piece_id: "sess-9" },
      })) as { isError?: boolean };
      expect(sessRes.isError).toBeFalsy();
      expect(seen.some((c) => c.path === "/api/workshop/sessions/sess-9")).toBe(true);

      const edRes = (await rpc(call, "tools/call", {
        name: "editor_get",
        arguments: { edit_id: "ed-7" },
      })) as { isError?: boolean };
      expect(edRes.isError).toBeFalsy();
      expect(seen.some((c) => c.path === "/api/editor/ed-7")).toBe(true);

      const patchRes = (await rpc(call, "tools/call", {
        name: "editor_patch",
        arguments: { id: "ed-7", variant: "v2", edits: [{ key: "V1:0", speed: 1.25 }], render: false },
      })) as { isError?: boolean };
      expect(patchRes.isError).toBeFalsy();
      expect(seen.some((c) => c.path === "/api/editor/ed-7/drafts/v2/cut" && c.method === "POST")).toBe(true);
    });
  });

  describe("(e) Page-aware tool scoping", () => {
    it("auto-loads matching specialized domain tools for designer, workshop, captions, and editor timeline pages", async () => {
      expect(domainsForPage("designer")).toEqual(["designs"]);
      expect(domainsForPage("/design/d-123")).toEqual(["designs"]);
      expect(domainsForPage("/workshop/sessions/s1")).toEqual(["workshop"]);
      expect(domainsForPage("captions")).toEqual(["captions"]);
      expect(domainsForPage("/editor/ed-1/v1?t=3")).toEqual(["nle", "editor_admin"]);
      expect(domainsForPage("/editor/p/ed-1")).toEqual(["editor_admin"]);

      const designerNames = listToolsForSession({ page: "designer" }).map((t) => t.name);
      expect(designerNames).toEqual(expect.arrayContaining(["design_get", "design_make", "design_update", "carousel_style_save", "tools_enable"]));
      expect(designerNames).not.toContain("workshop_chat");
      expect(designerNames).not.toContain("captions_edit");

      const workshopNames = listToolsForSession({ page: "workshop" }).map((t) => t.name);
      expect(workshopNames).toEqual(expect.arrayContaining(["workshop_projects", "workshop_sessions", "workshop_chat"]));
      expect(workshopNames).not.toContain("design_make");

      const captionsNames = listToolsForSession({ page: "captions" }).map((t) => t.name);
      expect(captionsNames).toEqual(expect.arrayContaining(["captions_list", "captions_get", "captions_edit", "captions_export"]));
      expect(captionsNames).not.toContain("design_make");

      const timelineNames = listToolsForSession({ page: "/editor/ed-1/v1" }).map((t) => t.name);
      expect(timelineNames).toEqual(expect.arrayContaining(["nle_state", "nle_look", "nle_run", "editor_stop", "editor_delete"]));

      const editorOverviewNames = listToolsForSession({ page: "/editor/p/ed-1" }).map((t) => t.name);
      expect(editorOverviewNames).toContain("editor_stop");
      expect(editorOverviewNames).not.toContain("nle_state");

      // Via JSON-RPC tools/list with page param
      const { call } = mockCall(() => null);
      const rpcDesigner = ((await rpc(call, "tools/list", { page: "designer" })).tools as Array<{ name: string }>).map((t) => t.name);
      expect(rpcDesigner).toEqual(expect.arrayContaining(["design_make", "editor_patch", "tools_enable"]));
      expect(rpcDesigner).not.toContain("workshop_chat");
      expect(rpcDesigner.length).toBeLessThanOrEqual(40);
    });
  });

  describe("(f) Alias isolation, filter preservation, and plugin/nle scoping regressions", () => {
    it("does not inject workspace for use_file or edit_id/draft for review show_video", () => {
      const useFile = normalizeToolArgs({ path: "/tmp/a.mp4", use: "library", workspace_id: "ws-1" }, "use_file");
      expect(useFile.workspace).toBeUndefined();
      expect(useFile.project).toBe("ws-1");

      const showReviewById = normalizeToolArgs({ id: "asset-42", version: 2 }, "show_video");
      expect(showReviewById.edit_id).toBeUndefined();
      expect(showReviewById.edit).toBeUndefined();
      expect(showReviewById.draft).toBeUndefined();

      const showReviewByLink = normalizeToolArgs({ link: "https://example.test/r/tok", version: 3 }, "show_video");
      expect(showReviewByLink.draft).toBeUndefined();

      const showEditor = normalizeToolArgs({ edit: "ed-9", variant: "v2" }, "show_video");
      expect(showEditor.draft).toBe("v2");
    });

    it("preserves roll/folder filters on media_search instead of routing to broll_search", async () => {
      const { call, seen } = mockCall((path, method) => {
        if (path === "/api/library" && method === "GET") {
          return jsonRes({ libraries: [{ id: "lib-1" }] });
        }
        if (path === "/api/library/lib-1/sources" && method === "GET") {
          return jsonRes({ sources: [] });
        }
        if (path.startsWith("/api/library/lib-1/search") && method === "GET") {
          return jsonRes([{ asset: { id: "a1", title: "Walk", kind: "video", activeVersionId: "v1" } }]);
        }
        return null;
      });
      const res = (await rpc(call, "tools/call", {
        name: "media_search",
        arguments: { edit: "ed-1", q: "sunrise", roll: "broll", folder: "outdoor" },
      })) as { isError?: boolean };
      expect(res.isError).toBeFalsy();
      expect(
        seen.some(
          (c) =>
            c.path.startsWith("/api/library/lib-1/search") &&
            c.path.includes("roll=broll") &&
            c.path.includes("collectionId=outdoor"),
        ),
      ).toBe(true);
      expect(seen.some((c) => c.path.includes("/broll/search"))).toBe(false);
    });

    it("respects explicit nle: false even when nle domain is requested, and keeps find_sound_effects when sfx_add is suppressed by an editor plugin", async () => {
      const noNle = listToolsForSession({ nle: false, domains: ["nle"] }).map((t) => t.name);
      expect(noNle).not.toContain("nle_state");
      expect(noNle).not.toContain("nle_run");

      const withNle = listToolsForSession({ nle: true, domains: ["nle"] }).map((t) => t.name);
      expect(withNle).toContain("nle_state");

      const { Hono } = await import("hono");
      const { mountReplacedRoutes } = await import("./lib/plugin");
      mountReplacedRoutes(new Hono(), [
        {
          id: "alt-editor",
          replaces: { paths: ["/api/editor"], routes: new Hono() },
        } as never,
      ]);
      try {
        const names = listToolsForSession({ includeAll: true }).map((t) => t.name);
        expect(names).not.toContain("sfx_add");
        expect(names).toContain("find_sound_effects");
      } finally {
        mountReplacedRoutes(new Hono(), []);
      }
    });
  });
});
