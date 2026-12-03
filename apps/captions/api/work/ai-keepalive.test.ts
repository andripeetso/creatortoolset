import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "work-ai-keepalive-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "work-ai-keepalive-secret";

let aiHandler: () => Promise<unknown> = async () => ({ text: "ok", provider: "anthropic", mac: false });
let callHandler: () => Promise<unknown> = async () => ({ ok: true });

vi.mock("./serve", () => ({
  serveAi: () => aiHandler(),
  serveCall: () => callHandler(),
}));

const { client } = await import("./computer");
const { createUser, setOff } = await import("../users");
const app = (await import("../boot")).default;
const { libraryDb } = await import("../library/db");
const { enqueueJob } = await import("../library/jobs");
const { pairDevice } = await import("../lib/devices");
const { AI_KEEPALIVE } = await import("./routes");

let token = "";
let jobId = 0;

beforeAll(() => {
  setOff(createUser("tiny", "password1", { role: "user" }), []);
  const paired = pairDevice("tiny", "Tiny Mac");
  token = paired.token;
  enqueueJob(libraryDb(), "tiny", "e1:v1", "critique", "tiny", false, "edit_jobs");
  const row = libraryDb().prepare("SELECT id FROM edit_jobs ORDER BY id DESC LIMIT 1").get() as { id: number };
  jobId = row.id;
  libraryDb().prepare("UPDATE edit_jobs SET state = 'running', device = ? WHERE id = ?").run(paired.device.id, jobId);
  AI_KEEPALIVE.ms = 25;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("work /:id/ai and /:id/call keepalive streaming", () => {
  it("flushes headers and keepalive newlines before a slow AI call finishes, and parses cleanly with res.json()", async () => {
    let finish!: (v: unknown) => void;
    aiHandler = () => new Promise((r) => (finish = r));

    const res = await app.request(`/api/devices/relay/work/${jobId}/ai`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ system: "s", user: "u" }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.headers.get("cache-control")).toContain("no-transform");

    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const chunks: string[] = [];

    // First keepalive arrives immediately before finish() is called
    const first = await reader.read();
    expect(first.done).toBe(false);
    chunks.push(dec.decode(first.value));
    expect(chunks[0]).toBe("\n");

    // Second keepalive arrives on the interval while AI is still running
    const second = await reader.read();
    expect(second.done).toBe(false);
    chunks.push(dec.decode(second.value));
    expect(chunks[1]).toBe("\n");

    finish({ text: "done", provider: "anthropic", mac: false });
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(dec.decode(next.value));
    }
    expect(JSON.parse(chunks.join(""))).toEqual({ text: "done", provider: "anthropic", mac: false });
  });

  it("works end-to-end with the computer worker client().post()", async () => {
    aiHandler = async () => {
      await new Promise((r) => setTimeout(r, 60));
      return { text: "reviewed", provider: "anthropic", mac: false };
    };
    const c = client({
      server: "http://example.invalid",
      token,
      fetch: async (u, init) => app.request(String(u).replace("http://example.invalid", ""), init),
    });
    expect(await c.post(`work/${jobId}/ai`, { system: "s", user: "u" })).toEqual({ text: "reviewed", provider: "anthropic", mac: false });
  });

  it("streams keepalives on /:id/call and surfaces thrown errors as { error }", async () => {
    callHandler = async () => {
      await new Promise((r) => setTimeout(r, 40));
      throw new Error("Not this account's edit");
    };
    const res = await app.request(`/api/devices/relay/work/${jobId}/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ fn: "grade", args: [] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(await res.json()).toEqual({ error: "Not this account's edit" });
  });

  it("stops the keepalive timer cleanly when the client cancels mid-call", async () => {
    let finish!: (v: unknown) => void;
    aiHandler = () => new Promise((r) => (finish = r));

    const res = await app.request(`/api/devices/relay/work/${jobId}/ai`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ system: "s", user: "u" }),
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    // resolving after the client left must not throw or reject
    finish({ text: "late", provider: "anthropic", mac: false });
    await new Promise((r) => setTimeout(r, 60));
  });
});
