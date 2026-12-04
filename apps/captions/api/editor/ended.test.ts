import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "../../contracts/assistant";
import type { EditMeta } from "./store";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "editor-ended-"));
process.env.APP_SECRET = "editor-ended-secret";
process.env.PUBLIC_ORIGIN = "https://tiny.example";

// one made-up tool whose work card is one version's cut card (cut:<editId>:<variant>), as the editor's tools make them
const { MODULES } = await import("../mcp-tools");
MODULES.push({
  defs: [{ name: "tiny_cut", description: "Starts one version's tiny work.", inputSchema: { type: "object", properties: { id: { type: "string" }, variant: { type: "string" } } } }],
  handlers: { tiny_cut: async (a) => ({ id: a.id }) },
  work: (name, a) =>
    name === "tiny_cut"
      ? { card: { id: `cut:${a.id}:${a.variant}`, kind: "edit" as const, title: "Tiny edit", href: `/editor/${a.id}`, status: "running" as const } }
      : null,
});

const { createUser } = await import("../users");
const app = (await import("../boot")).default;
const { pairDevice } = await import("../lib/devices");
const { saveSettings } = await import("../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../contracts/providers");
const { workEnded } = await import("../assistant");
const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { editStopped, runEnded } = await import("./ended");
const { saveEdit } = await import("./store");
const { randomUUID } = await import("node:crypto");
import type { JobRow } from "../library/jobs";

createUser("rita", "password1");
const mac = pairDevice("rita", "Rita's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "rita");

const cookieOf = async (username: string) => {
  const r = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  return r.headers.get("set-cookie")!.split(";")[0]!;
};
const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const claim = async () => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; mcp: { token: string } };
const finish = (id: string, text = "Done.") => app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text }, { authorization: `Bearer ${mac.token}` }) });
const messagesOf = async (cookie: string): Promise<AssistantMessage[]> => ((await (await app.request("/api/assistant", { headers: { cookie } })).json()) as { messages: AssistantMessage[] }).messages;
/** The person writes; the turn is claimed by the Mac, whose token is the reply's own. */
const sent = async (cookie: string, text: string) => {
  expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
  const job = await claim();
  return { id: job.id, token: `Bearer ${job.mcp.token}` };
};
const cutWork = async (token: string, id: string, variant: string) => {
  const r = await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tiny_cut", arguments: { id, variant } } }, { authorization: token }) });
  expect(((await r.json()) as { result: { isError?: boolean } }).result.isError).toBeFalsy();
};
/** Each version's card as the chat has it: [variant, status]. A line that says the work carries a copy of its card, so the cards are taken by id. */
const cardsOf = async (cookie: string, id: string) => {
  const cards = new Map((await messagesOf(cookie)).flatMap((m) => m.work ?? []).filter((w) => w.id.startsWith(`cut:${id}:`)).map((w) => [w.id, w.status] as const));
  return [...cards].map(([cid, status]) => [cid.slice(-1), status] as const).sort();
};

/** An edit this store has, with its versions' jobs in the edit_jobs table (queued unless a test changes them). */
const editWith = async (username: string) => {
  const id = randomUUID();
  await saveEdit({ id, name: "Tiny edit", workspaceId: "ws", createdBy: username, createdAt: Date.now(), sources: [] } as unknown as EditMeta);
  return id;
};
const jobFor = (editId: string, variant: string, kind: string, state: "failed" | "done" | "queued", error?: string): JobRow => {
  const db = libraryDb();
  enqueueJob(db, "lib", `${editId}:${variant}`, kind, "rita", false, "edit_jobs");
  db.prepare("UPDATE edit_jobs SET state = ?, error = ? WHERE version_id = ?").run(state, error ?? null, `${editId}:${variant}`);
  return db.prepare("SELECT * FROM edit_jobs WHERE version_id = ?").get(`${editId}:${variant}`) as unknown as JobRow;
};

describe("a version's cut card ends by its own version's work", () => {
  it("its own job fails for good: its card ends failed; a sibling still queued keeps its card running", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Cut two versions, one fails");
    await cutWork(t.token, id, "A");
    await cutWork(t.token, id, "B");
    await finish(t.id);
    jobFor(id, "B", "post", "queued");
    runEnded(jobFor(id, "A", "post", "failed", "boom"));
    expect(await cardsOf(cookie, id)).toEqual([["A", "failed"], ["B", "running"]]);
  });

  it("its version is filed in Review: its card ends done and the others keep running", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Cut two versions, one is filed");
    await cutWork(t.token, id, "A");
    await cutWork(t.token, id, "B");
    await finish(t.id);
    jobFor(id, "B", "post", "queued");
    runEnded(jobFor(id, "A", "file", "done"));
    expect(await cardsOf(cookie, id)).toEqual([["A", "done"], ["B", "running"]]);
  });

  it("the edit is stopped: every version's card ends stopped, and an edit's end leaves a version's card alone", async () => {
    const cookie = await cookieOf("rita");
    const id = await editWith("rita");
    const t = await sent(cookie, "Cut two versions, then stop");
    await cutWork(t.token, id, "A");
    await cutWork(t.token, id, "B");
    await finish(t.id);
    expect(workEnded("rita", `edit:${id}`, { status: "done" })).toBe(false);
    expect(await cardsOf(cookie, id)).toEqual([["A", "running"], ["B", "running"]]);
    editStopped(id);
    expect(await cardsOf(cookie, id)).toEqual([["A", "stopped"], ["B", "stopped"]]);
  });
});
