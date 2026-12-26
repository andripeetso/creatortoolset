import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "production-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "production-test-secret";
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { createUser, newApiKey } = await import("../users");
const app = (await import("../boot")).default;
const { addVersion, reviewJobsDone } = await import("../review");
const account = (username: string) => `Bearer ${newApiKey(createUser(username, "password1"), "full")}`;
const owner = account("creator");
const other = account("other");
function request(url: string, body?: unknown, authorization = owner) {
  return app.request(url, {
    method: body ? "POST" : "GET",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function tool(name: string, args: Record<string, unknown>) {
  const r = await request("/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const value = await r.json() as { result: { isError?: boolean; content: { text: string }[] } };
  expect(value.result?.isError, JSON.stringify(value)).toBeFalsy();
  return JSON.parse(value.result.content[0].text);
}

it("attaches to existing Review versions without an edit, checks stale updates and keeps the map with the version after reordering", async () => {
  const add = async (name: string, id?: string) => {
    const result = await addVersion(id, { owner: "creator", name, mime: "video/mp4", bytes: 1 }, async () => {});
    await reviewJobsDone();
    return result!;
  };
  const first = await add("opening.mp4");
  const link = first.meta.id;
  const second = await add("revision.mp4", link);
  const root = "/api/review/assets/" + link;
  const url = root + "/production";
  const note = await (await request(root + "/comments", { version: 1, t: 1, text: "Stay on the photograph." })).json() as { id: string };
  const map = {
    version: 1, groups: [{ start: 0, end: 2, key: "photograph", sha256: "ab".repeat(32) }],
    outputs: [{ output: "teaser", key: "photograph" }],
  };
  expect((await request(url, map, other)).status).toBe(404);
  expect((await request(url, map)).status).toBe(200);
  expect((await request(url, { ...map, revision: 0 })).status).toBe(409);
  expect((await request(url, { ...map, version_id: second.versionId })).status).toBe(409);
  expect((await request(url + "?version=1", undefined, other)).status).toBe(404);
  expect(await tool("production_attach", {
    link, version: 2, groups: "key,start,end,sha256\nphotograph,1,4," + "cd".repeat(32),
    outputs: "output,key\nteaser,photograph",
    responses: [{ comment_id: note.id, text: "Extended", at: 3 }],
  })).toMatchObject({ revision: 1, version: 2 });
  expect(await tool("production_history", { link, version: 1, compare_to: 2, handles_s: 0.5 })).toMatchObject({
    comparison: {
      outputs: [{ output: "teaser", input_impact: "changed", target_inputs: "unchanged" }],
      by_key: [{ preview: [{ review: link, n: 1, start_s: 0, end_s: 2.5 }, { review: link, n: 2, start_s: 0.5, end_s: 4.5 }] }],
    },
  });
  expect(await tool("feedback_trace", { link, comment_id: note.id })).toMatchObject({
    notes: [{ original: { text: "Stay on the photograph." }, destinations: [
      { version: 2, responses: [{ at: 3 }], layers: [{ match: "beat" }] },
    ] }],
  });
  expect(await tool("production_attach", { link, version: 2, revision: 1, groups: [{ key: "later", start: 0, end: 3 }] })).toMatchObject({ revision: 2 });
  expect((await request(url + "?map_revision=1&version=1", undefined, other)).status).toBe(404);
  expect((await request(root + "/order", { order: [2, 1] })).status).toBe(200);
  expect(await tool("production_history", { link, version: 1 })).toMatchObject({
    versions: [{ version_id: second.versionId }, { version_id: first.versionId }],
    map: { groups: [{ key: "later", start: 0 }] }, revisions: [2, 1],
  });
  expect(await tool("production_history", { link, version: 1, map_revision: 1 })).toMatchObject({
    map: { revision: 1, groups: [{ key: "photograph", start: 1 }] },
  });
  const { saved: [ref] } = await tool("reference_add", { title: "Tiny opening", source: "opening.mp4", review_id: link });
  const linked = await tool("context_get", { id: ref.id, history: true });
  expect(linked.history.review.notes.items[0].original.text).toBe("Stay on the photograph.");
  expect(linked.history.review.versions[0].version_id).toBe(second.versionId);
});
