import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "telemetry-"));
process.env.APP_SECRET = "telemetry-secret";
vi.mock("../plugins.gen", () => ({ serverPlugins: [] }));

const t = await import("./telemetry");
const { createUser, newApiKey } = await import("../users");
const app = (await import("../boot")).default;

const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
const realFetch = globalThis.fetch;
const fakeFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  if (String(url).startsWith("https://ping.test")) {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: 204 });
  }
  return realFetch(url, init);
});
vi.stubGlobal("fetch", fakeFetch);
process.env.CT_PING_URL = "https://ping.test/api/ping";

const admin = `Bearer ${newApiKey(createUser("ana", "password1", { role: "admin" }), "full")}`;
const req = (method: string, p: string, body?: unknown) =>
  app.request(p, { method, headers: { authorization: admin, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

afterEach(() => {
  sent.length = 0;
  delete process.env.CT_CHANNEL;
});

describe("usage and crash reports", () => {
  it("merges crashes recorded during a temporary read failure with the previous queue", async () => {
    process.env.CT_CHANNEL = "release";
    const spool = path.join(process.env.DATA_DIR!, "crash-pending.json");
    mkdirSync(spool); // simulates a read error even when running as root
    try {
      fakeFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      t.reportCrash("server", new Error("during outage"), Date.now(), true);
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      rmdirSync(spool);
    }
    writeFileSync(spool, JSON.stringify([{ message: "before outage" }]));
    fakeFetch.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await t.sendPendingCrashes();
    expect(JSON.parse(readFileSync(spool, "utf8")).map((r: { message: string }) => r.message)).toEqual(["before outage", "during outage"]);
    await t.sendPendingCrashes();
    expect(existsSync(spool)).toBe(false);
  });

  it("imports only known native events once and does not replay incidents collected with reporting off", async () => {
    vi.stubEnv("CT_CHANNEL", "release");
    vi.stubEnv("CT_SERVER", "mac");
    vi.stubEnv("CT_APP_FOLDER", process.env.DATA_DIR!);
    const { incidentsFor } = await import("./incidents");
    const record = (kind: string, at: number, enabled = true) => ({ kind, at, enabled, status: 9, count: 2, raw: "private" });
    const rows = [record("web-terminated", 1), record("mac-crash", 2, false), record("unknown", 3), { ...record("mac-launch-interrupted", 4), status: 2, version: "0.1.2" }];
    const file = path.join(process.env.DATA_DIR!, "mac-incidents.json");
    try {
      writeFileSync(file, JSON.stringify(rows));
      t.readMacIncidents();
      t.readMacIncidents();
      await t.sendEvents();
      expect(sent.filter((r) => r.url.endsWith("/crash")).map((r) => r.body.message)).toEqual(["web-terminated", "mac-launch-interrupted (server)"]);
      expect(sent.find(r => r.body.message === "mac-launch-interrupted (server)")?.body.version).toBe("0.1.2");
      expect(JSON.stringify(sent)).not.toMatch(/private|unknown|mac-crash/);
      expect(incidentsFor("ana", false)).toHaveLength(0);
      expect(incidentsFor("ana", true).map((e) => e.kind)).toEqual(["web-terminated", "mac-crash", "mac-launch-interrupted"]);
      sent.length = 0;
      await req("PUT", "/api/telemetry", { on: false });
      writeFileSync(file, JSON.stringify([...rows, record("server-signal", 4)]));
      t.readMacIncidents();
      await req("PUT", "/api/telemetry", { on: true });
      t.readMacIncidents();
      await t.sendEvents();
      expect(sent).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); }
  });

  it("migrates reordered rows, retries a blocked cursor write and emits distinct IDs only once", async () => {
    const folder = mkdtempSync(path.join(process.env.DATA_DIR!, "native-"));
    vi.stubEnv("CT_SERVER", "mac");
    vi.stubEnv("CT_APP_FOLDER", folder);
    try {
      const { consumeMacIncidents } = await import("./incidents");
      const cursor = path.join(folder, "mac-incidents-seen");
      const file = path.join(folder, "mac-incidents.json");
      const old = { at: 1, kind: "web-terminated", enabled: true };
      const item = { ...old, id: "first", at: 2 };
      writeFileSync(cursor, JSON.stringify(old));
      writeFileSync(file, JSON.stringify([{ kind: old.kind, enabled: true, at: 1 }, item]));
      mkdirSync(cursor + ".tmp");
      const emit = vi.fn();
      consumeMacIncidents(emit);
      consumeMacIncidents(emit);
      expect(emit).toHaveBeenCalledTimes(1);
      rmdirSync(cursor + ".tmp");
      consumeMacIncidents(emit);
      expect(readFileSync(cursor, "utf8")).toBe("first");
      writeFileSync(file, JSON.stringify([{ id: "first", ...old, at: 2 }, { ...item, id: "second" }]));
      consumeMacIncidents(emit);
      expect(emit).toHaveBeenCalledTimes(2);
      expect(readFileSync(cursor, "utf8")).toBe("second");
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps update outcomes scoped to the reporter, and sends only the program, duration and category", async () => {
    process.env.CT_CHANNEL = "release";
    const { incidentsFor } = await import("./incidents");
    const post = (outcome: string) => req("POST", "/api/telemetry/provider-update", { program: "claude", outcome, durationMs: 120, raw: "private" });
    expect((await post("unknown")).status).toBe(400);
    expect((await post("interrupted")).status).toBe(204);
    await t.sendEvents();
    expect(sent.at(-1)?.body.events).toMatchObject([{ name: "provider update", props: { program: "claude", outcome: "interrupted", durationMs: 120 } }]);
    expect(JSON.stringify(sent)).not.toContain("private");
    expect(incidentsFor("ana", false).at(-1)?.outcome).toBe("interrupted");
    expect(incidentsFor("someone", false)).toHaveLength(0);
  });

  it("send nothing outside a release build", async () => {
    t.notePage("workshop");
    await t.sendCheckin();
    t.reportCrash("server", new Error("boom"));
    expect(sent).toEqual([]);
    expect(await (await req("GET", "/api/telemetry")).json()).toEqual({ available: false, on: false });
  });

  it("a check-in carries page counts by known names only, then starts again from zero", async () => {
    process.env.CT_CHANNEL = "release";
    for (const p of ["workshop", "workshop", "home", "my-secret-plugin"]) expect((await req("POST", "/api/telemetry/view", { page: p })).status).toBe(204);
    await t.sendCheckin();
    expect(sent).toHaveLength(1);
    const b = sent[0].body;
    expect(b.id).toMatch(/^[a-f0-9]{32}$/);
    expect(b).toMatchObject({ opened: 4, connected: false, tools: { workshop: 2, home: 1, other: 1 } });
    expect(Array.isArray(b.ai)).toBe(true);
    await t.sendCheckin();
    expect(sent[1].body).toMatchObject({ opened: 0, tools: {} });
  });

  it("names the AI programs a person set up under their own account, not only the server's", async () => {
    process.env.CT_CHANNEL = "release";
    const { saveSettings } = await import("./providers");
    const { DEFAULT_SETTINGS } = await import("../../contracts/providers");
    await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "codex", driver: "codex", name: "Codex", enabled: true }] }, "ana");
    await t.sendCheckin();
    expect(sent[0].body.ai).toContain("codex");
  });

  it("a check-in carries what failed since the last one, with no account, id or file path", async () => {
    process.env.CT_CHANNEL = "release";
    const { noteFailure } = await import("./failures");
    const route = "POST /api/projects/:id/export";
    noteFailure("ana", "request", "POST /api/projects/k3x9q/export", { status: 500, error: `no file ${homedir()}/Movies/Tia.mov`, route });
    noteFailure("bo", "request", "POST /api/projects/zz81/export", { status: 500, error: `no file ${homedir()}/Movies/Tia.mov`, route });
    noteFailure("ana", "work", "Audio Enhancer", { error: "engine down" });
    await t.sendCheckin();
    expect(sent[0].body.failed).toEqual([
      { kind: "request", what: "POST /api/projects/:id/export", status: 500, count: 2 },
      { kind: "work", what: "Audio Enhancer", count: 1 },
    ]);
    expect(JSON.stringify(sent[0].body)).not.toMatch(/ana|Tia/);
    await t.sendCheckin();
    expect(sent[1].body.failed).toBeUndefined();
  });

  it("a check-in counts actions by their route, never the path asked for, and says how big the Media Library is", async () => {
    process.env.CT_CHANNEL = "release";
    await t.sendCheckin(); // what the tests before left
    await t.sendEvents();
    sent.length = 0;
    await req("PUT", "/api/telemetry/nothing-here"); // its own routes are never counted
    await req("DELETE", "/api/exports/Tia-wedding"); // a real request: counted by its route
    t.noteAction("POST", "/api/library/assets/:id/tags");
    t.noteAction("POST", "/api/library/assets/:id/tags");
    t.noteAction("GET", "/api/library/assets/:id"); // a read
    t.noteAction("GET", "/api/exports"); // a list read again and again, not an export
    t.noteAction("GET", "/api/drafts/:name/export");
    await t.sendCheckin();
    expect(sent[0].body.actions).toEqual({ "DELETE /api/exports/:id": 1, "POST /api/library/assets/:id/tags": 2, "GET /api/drafts/:name/export": 1 });
    expect(sent[0].body.library).toEqual({ clips: 0, hours: 0, gb: 0 });
  });

  it("events go in batches to /events with the time each happened, and wait for the next batch when the site is down", async () => {
    process.env.CT_CHANNEL = "release";
    await t.sendCheckin(); // what the tests before left
    await t.sendEvents();
    sent.length = 0;
    t.track("ai run", { job: "Caption Studio", model: "claude-sonnet-5-5", tokens: 1200 }, 1_000);
    t.track("export", { ok: false, seconds: 12 }, 2_000);
    fakeFetch.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    await t.sendEvents();
    await t.sendEvents();
    expect(sent).toHaveLength(1);
    await t.sendCheckin();
    expect(sent[1].body.used).toEqual({
      models: { "claude-sonnet-5-5": { runs: 1, tokens: 1200, costUsd: 0 } },
      jobs: { "Caption Studio": { runs: 1, tokens: 1200, costUsd: 0 } },
      exports: { done: 0, failed: 1, seconds: 12 },
    });
    sent.length = 1;
    expect(sent[0].url).toBe("https://ping.test/api/ping/events");
    expect(sent[0].body.events).toEqual([
      { name: "ai run", at: 1_000, props: { job: "Caption Studio", model: "claude-sonnet-5-5", tokens: 1200 } },
      { name: "export", at: 2_000, props: { ok: false, seconds: 12 } },
    ]);
    await t.sendEvents();
    expect(sent).toHaveLength(1);
    sent.length = 0;
    t.track("page", { page: "home" });
    fakeFetch.mockImplementationOnce(async () => new Response(null, { status: 400 }));
    await t.sendEvents(); // refused: dropped, so it never blocks what comes after
    await t.sendEvents();
    expect(sent).toEqual([]);
  });

  it("a crash goes at once with its file paths taken out, and its repeats within the hour fold into the next count", () => {
    process.env.CT_CHANNEL = "release";
    const e = new Error(`no file ${homedir()}/Movies/a.mov`);
    t.reportCrash("server", e, 1_000);
    t.reportCrash("server", e, 2_000);
    t.reportCrash("server", e, 3_000);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://ping.test/api/ping/crash");
    expect(sent[0].body).toMatchObject({ where: "server", message: "no file <path>", count: 1 });
    expect(String(sent[0].body.stack)).not.toContain(homedir());
    t.reportCrash("server", e, 3_700_000);
    expect(sent[1].body.count).toBe(3);
  });

  it("survives unreadable installation storage and retries the crash with its original version", async () => {
    process.env.CT_CHANNEL = "release";
    const id = path.join(process.env.DATA_DIR!, "install-id");
    const spool = path.join(process.env.DATA_DIR!, "crash-pending.json");
    await t.sendCheckin();
    sent.length = 0;
    renameSync(id, id + ".away");
    mkdirSync(id);
    try {
      vi.stubEnv("CT_VERSION", "0.1.0");
      t.reportCrash("server", new Error("offline at startup"));
      await t.sendCheckin();
      await t.sendEvents();
      expect(sent).toHaveLength(0);
      expect(existsSync(spool)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmdirSync(id);
      renameSync(id + ".away", id);
    }
    fakeFetch.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    await t.sendPendingCrashes();
    expect(existsSync(spool)).toBe(true);
    await t.sendPendingCrashes();
    expect(sent.at(-1)?.body).toMatchObject({ version: "0.1.0", message: "offline at startup" });
    expect(existsSync(spool)).toBe(false);
  });

  it("the page's errors come in through its own server", async () => {
    process.env.CT_CHANNEL = "release";
    expect((await req("POST", "/api/telemetry/error", { name: "TypeError", message: "x is undefined", stack: "at a.js:1" })).status).toBe(204);
    expect(sent[0].body).toMatchObject({ where: "web", message: "TypeError: x is undefined" });
    expect((await req("POST", "/api/telemetry/error", {})).status).toBe(400);
  });

  it("the switch turns it off and on, admins only", async () => {
    process.env.CT_CHANNEL = "release";
    expect(await (await req("PUT", "/api/telemetry", { on: false })).json()).toEqual({ available: true, on: false });
    expect(existsSync(path.join(process.env.DATA_DIR!, "no-ping"))).toBe(true);
    t.notePage("home");
    await t.sendCheckin();
    expect(sent).toEqual([]);
    expect(await (await req("PUT", "/api/telemetry", { on: true })).json()).toEqual({ available: true, on: true });
    const member = `Bearer ${newApiKey(createUser("bo", "password1"), "full")}`;
    const r = await app.request("/api/telemetry", { method: "PUT", headers: { authorization: member, "content-type": "application/json" }, body: '{"on":false}' });
    expect(r.status).toBe(403);
  });

  it("merges new usage recorded while a check-in is in flight when the check-in retries", async () => {
    process.env.CT_CHANNEL = "release";
    await t.sendCheckin();
    await t.sendEvents();
    sent.length = 0;

    t.track("ai run", { job: "Editor", model: "claude-sonnet-5-5", tokens: 1000, costUsd: 0.0125 }, 10_000);
    t.track("export", { ok: true, seconds: 15 }, 11_000);

    let finishRetry!: () => void;
    const retryDone = new Promise<Response>((resolve) => {
      finishRetry = () => resolve(new Response(null, { status: 503 }));
    });
    fakeFetch.mockImplementationOnce(() => retryDone);

    const inflight = t.sendCheckin();
    // New usage arrives while the first check-in request is still in flight
    t.track("ai run", { job: "Editor", model: "claude-sonnet-5-5", tokens: 500, costUsd: 0.0075 }, 12_000);
    t.track("ai run", { job: "Workshop", model: "gpt-5", tokens: 300, costUsd: 0.004 }, 13_000);
    t.track("export", { ok: false, seconds: 5 }, 14_000);
    finishRetry();
    await inflight;

    await t.sendCheckin();
    expect(sent).toHaveLength(1);
    expect(sent[0].body.used).toEqual({
      models: {
        "claude-sonnet-5-5": { runs: 2, tokens: 1500, costUsd: 0.02 },
        "gpt-5": { runs: 1, tokens: 300, costUsd: 0.004 },
      },
      jobs: {
        Editor: { runs: 2, tokens: 1500, costUsd: 0.02 },
        Workshop: { runs: 1, tokens: 300, costUsd: 0.004 },
      },
      exports: { done: 1, failed: 1, seconds: 20 },
    });
  });

  it("spools pending events in DATA_DIR so restarts do not lose them, and clears the spool on flush", async () => {
    process.env.CT_CHANNEL = "release";
    await t.sendEvents();
    sent.length = 0;

    const spool = path.join(process.env.DATA_DIR!, "events-pending.json");
    expect(existsSync(spool)).toBe(false);

    t.track("page", { page: "editor" }, 20_000);
    expect(existsSync(spool)).toBe(true);
    expect(JSON.parse(readFileSync(spool, "utf8"))).toEqual([{ name: "page", at: 20_000, props: { page: "editor" } }]);

    // Retry keeps spool intact
    fakeFetch.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    await t.sendEvents();
    expect(existsSync(spool)).toBe(true);

    // Successful flush clears spool
    await t.sendEvents();
    expect(existsSync(spool)).toBe(false);
    expect(sent).toHaveLength(1);

    // Simulated restart: spool file written by an earlier process is reloaded by loadPendingEvents()
    sent.length = 0;
    writeFileSync(spool, JSON.stringify([{ name: "export", at: 30_000, props: { ok: true, seconds: 9 } }, { bad: true }]));
    expect(t.loadPendingEvents()).toBe(1);
    await t.sendEvents();
    expect(sent).toHaveLength(1);
    expect(sent[0].body.events).toEqual([{ name: "export", at: 30_000, props: { ok: true, seconds: 9 } }]);
    expect(existsSync(spool)).toBe(false);

    // Corrupt spool file is safely discarded
    writeFileSync(spool, "{not-valid-json");
    expect(t.loadPendingEvents()).toBe(0);
    expect(existsSync(spool)).toBe(false);
  });
});
