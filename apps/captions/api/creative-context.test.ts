import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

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
  const item = { title: "Landing", quote: "Keep the gesture", source: "media:take", start_s: 1, end_s: 3 };
  const { saved: [first] } = await tool("reference_add", item);
  expect((await tool("reference_search", { q: "GESTURE" })).hits[0].id).toBe(first.id);
  expect((await tool("context_search", { source: "media:take", from_s: 2, to_s: 4 })).hits[0]).toMatchObject({ id: first.id, start_s: 1, end_s: 3 });
  expect((await tool("context_search", { source: "media:take", from_s: 3 })).total).toBe(0);
  await expect(tool("reference_search", { from_s: 2, to_s: 1 })).rejects.toThrow(/range/);
  const second = await tool("reference_add", { ...first, reason: "The hand stays still" });
  expect(second.revision).toBe(2);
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
