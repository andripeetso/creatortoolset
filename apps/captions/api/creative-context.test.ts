import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { ContextItem, ContextPage } from "../contracts/creative-context";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "creative-context-"));
process.env.APP_SECRET = "test-context";
const app = (await import("./boot")).default;
const { createUser, newApiKey } = await import("./users");
const { chatReferences, keepReferences } = await import("./lib/creative-references");
const { addSkill, updateSkill } = await import("./lib/skills");
const { listToolsForSession } = await import("./mcp");
const u = createUser("stories", "password1");
const key = "Bearer " + newApiKey(u, "full");
const request = (url: string, method = "GET", body?: unknown, authorization = key) =>
  app.request(url, { method, headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body) });
const project = async (name: string) => (await (await request("/api/workshop/projects", "POST", { name, notes: name + " by the river" })).json() as { id: string }).id;
const a = await project("Tiny Acrobatics");
const b = await project("Second");
async function tool(name: string, args: Record<string, unknown>) {
  const res = await request("/api/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { workspace: a, ...args } } });
  const { result } = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
  const answer = result.content[0]!.text;
  if (result.isError) throw new Error(answer);
  return JSON.parse(answer);
}

it("keeps the original, compares revisions, finds backlinks, and deletes the entire record", async () => {
  expect(a).toBeTruthy();
  const item = { title: "Landing", tags: ["départ"], quote: "Keep the gesture", source: "media:take", start_s: 1, end_s: 3 };
  const { saved: [first] } = await tool("reference_add", item);
  expect((await tool("reference_search", { q: "GESTURE" })).hits[0].id).toBe(first.id);
  expect((await tool("context_search", { source: "media:take", from_s: 2, to_s: 4 })).hits[0]).toMatchObject({ id: first.id, start_s: 1, end_s: 3 });
  expect((await tool("context_search", { source: "media:take", from_s: 3 })).total).toBe(0);
  await expect(tool("reference_search", { from_s: 2, to_s: 1 })).rejects.toThrow(/range/);
  const second = await tool("reference_add", { ...first, tags: ["still"], reason: "The hand stays still" });
  expect(second.revision).toBe(2);
  expect((await tool("context_search", { tag: "départ" })).total).toBe(0);
  const earlier = await tool("context_search", { tag: "départ", all_revisions: true, q: "de\u0301part", mode: "literal" });
  expect(earlier.hits).toMatchObject([{ id: first.id, revision: 1 }]);
  await expect(tool("reference_add", first)).rejects.toThrow(/changed/);
  const pair = await tool("reference_compare", { id: first.id, other: first.id, revision: 1 });
  expect(pair.left.reason).toBeUndefined();
  expect(pair.right.reason).toBe(second.reason);
  await tool("reference_add", { entries: [{ kind: "decision", title: "Cut", text: "Hold", related: [first.id] }] });
  expect((await tool("decision_search", { related: first.id })).hits[0].title).toBe("Cut");
  expect((await request("/api/context/" + first.id + "?workspace=" + b)).status).toBe(404);
  const other = "Bearer " + newApiKey(createUser("different", "password2"), "full");
  expect((await request("/api/context?workspace=" + a, "GET", undefined, other)).status).toBe(404);
  expect((await request("/api/context/" + first.id + "?workspace=" + a + "&revision=2", "DELETE")).status).toBe(200);
  await expect(tool("context_get", { id: first.id })).rejects.toThrow(/Not found/);
});

it("refreshes enabled skills across clients with scoped full text and workspace instructions", async () => {
  const skill = await addSkill(u.username, { name: "Camera movement", when: "For motion", body: "Track the curve.", projectIds: [a] });
  const one = (await tool("skill_search", { q: "Camera movement" })).hits[0];
  expect((await tool("context_get", { id: one.id })).text).toBe("Track the curve.");
  expect((await tool("skill_search", { workspace: b, q: "Camera movement" })).hits.map((s: { id: string }) => s.id)).not.toContain(one.id);
  await updateSkill(u.username, skill.id, { body: "Watch the hand." });
  const read = await request("/api/context/" + one.id + "?workspace=" + a);
  expect(await read.json()).toMatchObject({ text: "Watch the hand." });
  expect((await tool("context_search", { kind: "workspace", q: "river" })).hits[0].title).toBe("Tiny Acrobatics");
  expect(listToolsForSession({ dock: false, domains: ["assistant"] }).map(t => t.name)).toContain("context_search");
});

it("keeps creator links and attachments once per message without turning them into instructions", async () => {
  const refs = chatReferences({ id: "m", role: "user", at: 1, text: "Watch https://example.org/clip. https://example.org/clip",
    clips: [{ id: "clip", title: "Hands", versionId: "take" }], images: [{ id: "pic", name: "Diagram" }] }, [{ name: "Transcript", text: "First hand" }]);
  expect(refs.map(x => x.source)).toEqual(["https://example.org/clip", "media:take", "image:pic", "paste:m:0"]);
  expect(chatReferences({ role: "assistant", id: "s", at: 2, text: "https://example.org" })).toEqual([]);
  keepReferences({ username: u.username, workspace: a }, refs, undefined, { chat: "c", message: "m" });
  const page = await tool("context_search", { kind: "reference", limit: 2 });
  expect(page.next_offset).toBe(2);
  expect((await tool("reference_inspect", { id: page.hits[0].id })).capture.message).toBe("m");
  await expect(tool("reference_add", { title: "Invalid", source: "x", start_s: 2, end_s: 1 })).rejects.toThrow(/end/);
});

it("serves the actual video skill and follows overrides and disabled formats", async () => {
  const { updateVideoSkill } = await import("./lib/skills");
  const id = "skill:video:documentary";
  expect((await tool("context_get", { id })).text).toContain("## Editing");
  await updateVideoSkill(u.username, "documentary", { cut: "Watch for the lift." });
  expect((await tool("context_get", { id })).text).toContain("Watch for the lift.");
  await updateVideoSkill(u.username, "documentary", { on: false });
  await expect(tool("context_get", { id })).rejects.toThrow(/Not found/);
});

it("serves a preserved picture only to its owner and workspace and removes it with the original", async () => {
  const { savedPicture, referenceStore } = await import("./lib/creative-references");
  const scope = { username: u.username, workspace: b };
  const source = "image:diagram";
  const images = new Map([[source, { type: "image/png", bytes: Buffer.from("pixels") }]]);
  const [picture] = keepReferences(scope, [{ source, title: "Diagram", kind: "reference" }], undefined, { chat: "c", message: "m" }, images);
  const url = "/api/context/" + picture!.id + "/image?workspace=";
  expect((await request(url + a)).status).toBe(404);
  expect(await (await request(url + b)).text()).toBe("pixels");
  const response = await request("/api/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "reference_inspect", arguments: { id: picture!.id, workspace: b } } });
  expect(await response.json()).toMatchObject({ result: { content: expect.arrayContaining([
    expect.objectContaining({ type: "image", mimeType: "image/png", data: Buffer.from("pixels").toString("base64") }),
  ]) } });
  const saved = referenceStore(u.username, b);
  expect(saved.count()).toBe(1);
  await saved.drop();
  expect(savedPicture(scope, picture!.id)).toBeUndefined();
  expect(saved.count()).toBe(0);
  expect(referenceStore(u.username, a).count()).toBeGreaterThan(0);
});

it("prefers a specific example over an incidental mention in a production summary", async () => {
  const { searchContext } = await import("./creative-context");
  const common = { kind: "example" as const, revision: 1, origin: "saved" };
  const hits = searchContext([
    { ...common, id: "a", title: "Notes on the landing", updated: 2 },
    { ...common, id: "b", title: "Landing and hold", updated: 1 },
  ], "landing", 0, 2, a).hits;
  expect(hits.map(x => x.id)).toEqual(["b", "a"]);
});

it("uses a private skill snapshot, validates changes and serves all bodies on an ordinary MCP client", async () => {
  const url = "/api/context/catalog?workspace=" + a;
  const original = await request(url);
  const catalog = await original.json() as { account: string; server: string; revision: string; skills: { id: string; digest: string }[] };
  expect(catalog.account).toMatch(/^[a-f0-9]{64}$/);
  expect(catalog.server).toBeTruthy();
  expect(catalog.skills.every(x => !!x.digest)).toBe(true);
  const conditional = () => app.request(url, { headers: { authorization: key, "if-none-match": original.headers.get("etag")! } });
  expect((await conditional()).status).toBe(304);
  const extra = await addSkill(u.username, { name: "Landing marks", when: "For landings", body: "Look at the floor.", projectIds: [a] });
  expect((await conditional()).status).toBe(200);
  expect(await (await request(url)).json()).toMatchObject({ skills: expect.arrayContaining([
    expect.objectContaining({ owner: "personal", id: "skill:" + extra.id, text: "Look at the floor." }),
  ]) });
  expect((await tool("context_get", { id: "skill:" + extra.id })).text).toBe("Look at the floor.");
});

it("previews import without saving, survives retries, distinguishes new observations and preserves revision links", async () => {
  const entries = [{ title: "Lift", production_id: "film-a", aliases: ["Tiny"], observed_at: 22, quote: "Stay with the face." }];
  const before = await tool("reference_add", { dry_run: true, entries });
  expect(before.saved[0].receipt).toBe("new");
  expect((await tool("context_search", { production_id: "film-a" })).total).toBe(0);
  const item = (await tool("reference_add", { entries })).saved[0];
  expect((await tool("reference_add", { entries })).saved[0]).toMatchObject({ id: item.id, receipt: "existing" });
  const reply = (await tool("reference_add", { title: "Alternate", source: "file.mov", production_id: "film-b",
    relations: [{ type: "contradicts", id: item.id, revision: 1 }] })).saved[0];
  expect((await tool("context_search", { related: item.id, relation: "contradicts" })).hits[0].id).toBe(reply.id);
  expect((await tool("context_search", { production: "Tiny" })).hits[0].id).toBe(item.id);
  expect((await tool("context_get", { id: item.id, history: true })).history.related.items).toMatchObject([{ id: reply.id }]);
  await tool("reference_add", { ...item, title: "New interpretation" });
  const pins = await tool("context_get", { id: reply.id, history: true });
  expect(pins.history.related.items).toMatchObject([{ title: "Lift", revision: 1 }]);
  await tool("reference_add", { entries, event_id: "later" });
  expect((await tool("context_search", { production_id: "film-a" })).total).toBe(2);
});

it("ranks rare words, keeps literal substring fallback and orders by the original date", async () => {
  const { searchContext } = await import("./creative-context");
  const r = { kind: "reference" as const, revision: 1, origin: "saved" };
  const rows = [
    { ...r, id: "a", title: "What did we do about the ending?", updated: 90, observed_at: 8 },
    { ...r, id: "b", title: "The ending", quote: "Two stray frames", updated: 20, observed_at: 19 },
    ...Array.from({ length: 10 }, (_, i) => ({ ...r, id: "r" + i, title: "What did we do?", updated: 5 })),
  ];
  expect(searchContext(rows, "What did we do about stray frames?", 0, 1, a).hits[0].id).toBe("b");
  expect(searchContext(rows, "traY fr", 0, 5, a, "literal").hits.map(x => x.id)).toEqual(["b"]);
  expect(searchContext(rows, "ending", 0, 5, a, "ranked", "newest").hits.map(x => x.id)).toEqual(["b","a"]);
});

it("exports a portable selection, keeping the original source and internal cross-links", async () => {
  const { saved } = await tool("reference_add", { entries: [
    { title: "First", source: "take.mov", part_id: "s" },
    { title: "Usage", quote: "Try this here", relations: [{ type: "illustrates", id: "@s", revision: 1 }] },
  ] });
  const query = saved.map((r: { id: string }) => "&id=" + r.id).join("");
  const rows = await (await request("/api/context/export?workspace=" + a + query)).json() as { title: string }[];
  expect(rows).toHaveLength(2);
  expect((await request("/api/context/export?workspace=" + b + query)).status).toBe(404);
  const copies = (await tool("reference_add", { entries: rows })).saved;
  const first = copies[rows.findIndex(r => r.title === "First")];
  expect(first.id).not.toBe(saved[0].id);
  expect(first.source).toBe("take.mov");
  expect(copies[rows.findIndex(r => r.title === "Usage")].relations[0]).toMatchObject({ id: first.id, revision: 1 });
});

it("reads linked briefs and feedback in the selected workspace without crossing into another one", async () => {
  const create = async (path: string, body: unknown) => {
    const res = await request(path, "POST", body);
    expect(res.ok).toBe(true);
    return await res.json() as { id: string };
  };
  const doc = await create("/api/workshop/sessions", { projectId: a, title: "First cut", query: "Who lands first?" });
  const edit = await create("/api/editor/empty", { projectId: a, name: "Test cut" });
  await create("/api/editor/" + edit.id + "/feedback", { text: "Hold on the mat.", rebuild: false });
  const evidence = { title: "Landing timing", text: "Look at the feet", edit_id: edit.id, workshop_id: doc.id };
  const linked = (await tool("reference_add", { ...evidence, version_id: "missing" })).saved[0];
  expect((await tool("context_get", { id: linked.id })).attachment.state).toBe("incomplete");
  const { history } = await tool("context_get", { id: linked.id, history: true });
  expect(history).toMatchObject({ workshop: { brief: "Who lands first?" },
    edit: { feedback: { items: [{ text: "Hold on the mat." }] } }, unavailable: [] });
  const unrelated = (await tool("reference_add", { ...evidence, workspace: b })).saved[0];
  const other = await tool("context_get", { workspace: b, id: unrelated.id, history: true });
  expect(other.history.unavailable).toEqual([edit.id, doc.id]);
  expect(other.history.edit).toBeUndefined();
  expect(other.history.workshop).toBeUndefined();
});

it("keeps mixed batch identities and forward links after a lost response", async () => {
  const entries = [
    { title: "Direction", text: "Use the close-up.", event_id: "direction", related: ["@shot"] },
    { title: "Close-up", source: "media:close-up", part_id: "shot" },
  ];
  const first = (await tool("reference_add", { entries })).saved;
  const retry = (await tool("reference_add", { entries })).saved;
  expect(retry).toMatchObject([
    { receipt: "existing", id: first[0].id, related: [first[1].id] },
    { receipt: "existing", id: first[1].id },
  ]);
  expect((await tool("context_search", { version_id: "close-up" })).hits).toMatchObject([{ id: first[1].id }]);
});

it("orders by capture time and keeps the first timestamp across deliveries", async () => {
  async function deliver(title: string, at: number) {
    const res = await app.request("/api/context?workspace=" + a, { method: "POST",
      headers: { authorization: key, "content-type": "application/json", "idempotency-key": title, "x-ct-captured-at": String(at) },
      body: JSON.stringify([{ title, kind: "observation", quote: title, production_id: "timed" }]) });
    expect(res.ok).toBe(true);
  }
  await deliver("Cut away", 200);
  await deliver("Keep", 100);
  await deliver("Keep", 300);
  expect((await tool("context_search", { production_id: "timed", order: "oldest" })).hits)
    .toMatchObject([{ title: "Keep", observed_at: 100 }, { title: "Cut away", observed_at: 200 }]);
});

it("resolves live skills at their exact revision and reports missing or disabled evidence", async () => {
  const skill = await addSkill(u.username, { name: "Cut timing", when: "On cuts", body: "Follow the eyes.", projectIds: [a] });
  const id = "skill:" + skill.id;
  const exported = await request("/api/context/" + id + "?workspace=" + a + "&format=markdown&revision=" + skill.updatedAt);
  expect(await exported.json()).toMatchObject({ text: expect.stringMatching(/^---\nname: ct-cut-timing-[\s\S]*Follow the eyes\./) });
  const [record] = (await tool("reference_add", { title: "Timing", text: "Second try", related: ["missing"],
    relations: [{ type: "derived_from", id, revision: skill.updatedAt }], review_id: "unknown" })).saved;
  const inspect = async () => (await (await request("/api/context/" + record.id + "?workspace=" + a + "&history=related")).json()) as
    { history: { related: { items: unknown[] }; unavailable: string[] } };
  expect((await inspect()).history).toMatchObject({ related: { items: [{ id, direct: true }] }, unavailable: ["missing"] });
  await updateSkill(u.username, skill.id, { body: "Different note." });
  expect((await inspect()).history).toMatchObject({ related: { items: [] }, unavailable: ["missing", id] });
  const full = await tool("context_get", { id: record.id, history: true });
  expect(full.history.unavailable).toContain("unknown");
});

it("exports a film-sized selection as one batch with links across the whole selection", async () => {
  const rows = Array.from({ length: 452 }, (_, i) => ({ title: "Clip " + i, source: "take" + i, part_id: String(i),
    ...(i === 0 && { related: ["@451"] }) }));
  const records = keepReferences({ username: u.username, workspace: a }, rows.map(r => ({ ...r, kind: "reference" as const })));
  const endpoint = "/api/context/export?workspace=" + a;
  const ids = records.map(r => r.id);
  const response = await request(endpoint, "POST", ids);
  expect(response.status).toBe(200);
  const saved = await response.json() as { id: string; related?: string[] }[];
  expect(saved).toHaveLength(452);
  expect(saved.find(x => x.id === ids[0])?.related).toEqual(["@" + ids[451]]);
  expect((await request(endpoint, "POST", [ids[0], "missing"])).status).toBe(404);
  expect((await request(endpoint, "POST", [false])).status).toBe(400);
  await tool("reference_add", { ...records[0], title: "Updated" });
  const old = await request(endpoint + "&revision=1", "POST", [ids[0]]);
  expect(await old.json()).toMatchObject([{ title: "Clip 0", revision: 1 }]);
});

it("preserves verified upload identity on export and separates later corrections from the original", async () => {
  const { keepFetched, removeFile } = await import("./assistant-files");
  const { preserveAttachment } = await import("./lib/reference-media");
  const { libraryDb } = await import("./library/db");
  const { homeOf } = await import("./library/access");
  const user = createUser("uploads", "password1", { role: "admin" });
  const auth = "Bearer " + newApiKey(user, "full");
  const scope = { username: user.username, workspace: "" };
  libraryDb().prepare("INSERT INTO libraries (id,workspace_id,name,storage_kind,settings,created_at) VALUES ('lib_upload',?,'Library','local',?,0)")
    .run(homeOf(user.username), JSON.stringify({ upload: "all" }));
  const file = await keepFetched(user.username, "take.wav", "audio/wav", new Response("sample").body!);
  const [ref] = keepReferences(scope, [{ title: file.name, kind: "reference", source: "file:" + file.id }], undefined, { chat: "c", message: "m" });
  await preserveAttachment(scope, ref);
  await removeFile(user.username, file.id);
  const read = async <T = ContextItem>(path: string, body?: unknown, method = body ? "POST" : "GET") => {
    const res = await request("/api/context" + path, method, body, auth);
    expect(res.ok).toBe(true);
    return await res.json() as T;
  };
  const [row] = await read<ContextItem[]>("/export", [ref.id]);
  expect(row.version_id).toBeTruthy();
  expect(row.sha256).toMatch(/^[a-f0-9]{64}$/);
  const [copy] = (await read<{ saved: ContextItem[] }>("", [row])).saved;
  expect((await read("/" + copy.id)).attachment).toMatchObject({ state: "saved", version_id: row.version_id, sha256: row.sha256 });
  const correction = await read("/" + ref.id, { ...ref, sha256: "a".repeat(64) }, "PUT");
  expect((await read("/" + ref.id)).attachment).toMatchObject({ state: "incomplete", reason: expect.stringMatching(/digest/) });
  await read("/" + ref.id, { ...correction, version_id: "different" }, "PUT");
  expect((await read("/" + ref.id)).attachment?.state).toBe("incomplete");
  expect((await read("/" + ref.id + "?revision=1")).attachment).toMatchObject({ state: "saved", version_id: row.version_id });
  expect((await read<ContextPage>("?version_id=" + row.version_id)).hits).toMatchObject([{ id: copy.id }]);
}, 60000);
