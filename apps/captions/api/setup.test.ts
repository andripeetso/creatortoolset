import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

process.env.DATA_DIR = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "setup-"));
process.env.APP_SECRET = "test-secret";
const { setupApp } = await import("./setup");
const { claimFirstCreation, recordFirstCreation } = await import("./lib/setup-store");
const { claudeMcpAdd, codexMcpAdd, codexWithKey } = await import("./lib/local-ai");
const { saveMyKey } = await import("./my-keys");
const { pairDevice, saveReport } = await import("./lib/devices");
const { definePlugin, mountPlugins } = await import("./lib/plugin");
const { needsLine, readiness, TOOL_NEEDS } = await import("../contracts/tools");
import type { Have, SetupView } from "../contracts/tools";
import type { AuthVars } from "./auth";
import type { SessionUser } from "./users";

let who: SessionUser = { username: "sam", role: "user", cloud: true, off: [] };
const app = new Hono<{ Variables: AuthVars }>();
app.use("*", async (c, next) => {
  c.set("user", who);
  await next();
});
app.route("/api/setup", setupApp);
const get = async () => (await (await app.request("/api/setup")).json()) as { have: string[]; detected: string | null };
const put = (body: unknown) => app.request("/api/setup", { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

describe("setup: my tools, my plan, what is set up", () => {
  it("starts unasked, keeps the tools in home order and the plan, refuses junk", async () => {
    // the default library is made the first time setup reads it, but it counts as "library" only once it is set up (setupAt)
    // a person's own server searches by meaning by itself: the one thing set up before anything is added
    expect(await get()).toMatchObject({ tools: null, plan: null, detected: null, done: false, have: ["deviceSearch"] });
    expect((await put({ tools: ["editor", "workshop"] })).status).toBe(200);
    expect((await put({ tools: ["nope"] })).status).toBe(400);
    expect((await put({ plan: "claude_ultra" })).status).toBe(400);
    expect((await put({ plan: "claude_pro", done: true })).status).toBe(200);
    expect(await get()).toMatchObject({ tools: ["workshop", "editor"], plan: "claude_pro", done: true });
  });

  it("hides only the Home tools the person switched off: none to start, junk refused, kept in home order", async () => {
    expect(await get()).toMatchObject({ hidden: [] });
    expect((await put({ hidden: ["notes", "nope"] })).status).toBe(400);
    expect((await put({ hidden: ["notes", "enhance"] })).status).toBe(200);
    expect(await get()).toMatchObject({ hidden: ["enhance", "notes"], tools: ["workshop", "editor"] });
    // the Screen Recorder is a Home tile too (no tool of its own): it is kept, after the tools
    expect((await put({ hidden: ["record", "notes"] })).status).toBe(200);
    expect(await get()).toMatchObject({ hidden: ["notes", "record"] });
    expect((await put({ hidden: [] })).status).toBe(200);
    expect(await get()).toMatchObject({ hidden: [] });
  });

  it("an id saved by an earlier build that had another tool is left out, so the next save is not refused for it", async () => {
    const was = who;
    who = { username: "early", role: "user", cloud: true, off: [] };
    mkdirSync(path.join(process.env.DATA_DIR!, "setup"), { recursive: true });
    writeFileSync(path.join(process.env.DATA_DIR!, "setup", "early.json"), JSON.stringify({ tools: ["workshop", "left-the-app"], hidden: ["left-the-app", "notes"], done: true }));
    const seen = (await get()) as unknown as { tools: string[]; hidden: string[] };
    expect(seen).toMatchObject({ tools: ["workshop"], hidden: ["notes"], done: true });
    // Settings → Tools sends the list it was given back with one change
    expect((await put({ hidden: [...seen.hidden, "enhance"] })).status).toBe(200);
    expect((await put({ tools: seen.tools })).status).toBe(200);
    expect(await get()).toMatchObject({ tools: ["workshop"], hidden: ["enhance", "notes"] });
    // the file keeps what the page can't show: a choice made for a tile that may come back (as a plug-in's) is not thrown away
    const kept = JSON.parse(readFileSync(path.join(process.env.DATA_DIR!, "setup", "early.json"), "utf8")) as { tools: string[]; hidden: string[] };
    expect(kept).toMatchObject({ tools: ["workshop", "left-the-app"], hidden: ["enhance", "notes", "left-the-app"] });
    who = was;
  });

  it("says transcripts work without a key on a server once one of the person's computers has a speech model", async () => {
    const { setDeviceKinds, deviceOf } = await import("./lib/devices");
    const { declareModels } = await import("./lib/computer-transcribe");
    const { TRANSCRIBE_KIND } = await import("../contracts/devices");
    const was = who;
    who = { username: "kit", role: "user", cloud: true, off: [] };
    try {
      const { device } = pairDevice("kit", "Kit's PC");
      setDeviceKinds(device.id, [TRANSCRIBE_KIND]);
      expect((await get()).have).not.toContain("deviceTranscripts"); // a computer with no model yet
      declareModels(deviceOf(device.id)!, ["whisper-base"], []);
      expect((await get()).have).toContain("deviceTranscripts");
    } finally {
      who = was;
    }
  });

  it("says search by meaning works without a key on a person's own server, and not on Creator Toolset Cloud", async () => {
    const { rowState } = await import("../contracts/tools");
    const search = TOOL_NEEDS.media.find((n) => n.what.includes("search by meaning"))!;
    const was = process.env.CT_SERVER;
    try {
      process.env.CT_SERVER = "server";
      expect(rowState(search, (await get()).have as Have[])).toBe("free");
      process.env.CT_SERVER = "cloud";
      expect(rowState(search, (await get()).have as Have[])).toBe("open");
    } finally {
      if (was === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = was;
    }
  });

  it("says transcripts work without a key only when the server is on the person's own computer", async () => {
    expect((await get()).have).not.toContain("deviceTranscripts");
    process.env.CT_LOCAL = "1";
    try {
      expect((await get()).have).toContain("deviceTranscripts");
      process.env.CT_MODE = "hosted";
      expect((await get()).have).not.toContain("deviceTranscripts");
    } finally {
      delete process.env.CT_LOCAL;
      delete process.env.CT_MODE;
    }
  });

  it("sees a key the person added, and the plan their Mac's CLI reports", async () => {
    saveMyKey("sam", "NVIDIA_API_KEY", "nv-test-1234");
    const { device } = pairDevice("sam", "Studio Mac");
    saveReport(device.id, { at: Date.now(), drivers: [{ driver: "claude", installed: true, signedIn: true, plan: "max default_claude_max_20x" }], homes: [] });
    const v = await get();
    expect(v.have).toContain("NVIDIA_API_KEY");
    expect(v.detected).toBe("claude_max20");
  });

  it("lists this account's other computers with what each reports, never another account's", async () => {
    who = { username: "sam", role: "user", cloud: true, off: [] };
    const pc = pairDevice("sam", "Workshop PC").device;
    saveReport(pc.id, { at: Date.now(), drivers: [{ driver: "codex", installed: false }], homes: [] });
    const foreign = pairDevice("mina", "Mina's Mac").device;
    saveReport(foreign.id, { at: Date.now(), drivers: [{ driver: "claude", installed: true }], homes: [] });
    const r = (await (await app.request("/api/setup/computers")).json()) as { others: Array<{ name: string; drivers: unknown[] }> };
    expect(r.others.find((o) => o.name === "Workshop PC")?.drivers).toEqual([{ driver: "codex", installed: false }]);
    expect(r.others.map((o) => o.name)).not.toContain("Mina's Mac");
  });

  it("names a plug-in's other way to set up a tool and counts it once this account has it; without one the view is as before", async () => {
    who = { username: "ways", role: "user", cloud: true, off: [] };
    const shipped = JSON.stringify(TOOL_NEEDS);
    const plain = (await (await app.request("/api/setup")).json()) as object;
    expect("ways" in plain).toBe(false);
    let signedIn = false;
    mountPlugins(new Hono(), [definePlugin({ id: "tiny-way", needs: [{ tool: "enhance", what: "A Tiny sign-in", met: () => signedIn }] })]);
    try {
      const out = (await get()) as unknown as SetupView;
      expect(out.ways).toEqual([{ tool: "enhance", what: "A Tiny sign-in", have: "plugin:tiny-way/enhance" }]);
      expect(needsLine(readiness("enhance", out.have).missing)).toBe("Needs an audio cleanup key or a Tiny sign-in");
      signedIn = true;
      const inn = (await get()) as unknown as SetupView;
      expect(inn.have).toContain("plugin:tiny-way/enhance");
      expect(readiness("enhance", inn.have).ready).toBe(true);
    } finally {
      mountPlugins(new Hono(), []);
    }
    // the plug-in gone: the rows and the view are the ones the app ships
    expect(JSON.stringify(TOOL_NEEDS)).toBe(shipped);
    expect(await (await app.request("/api/setup")).json()).toEqual(plain);
  });

  it("is for accounts only", async () => {
    who = { username: "visitor", role: "visitor", cloud: false, off: [] };
    expect((await app.request("/api/setup")).status).toBe(403);
    expect((await put({ done: true })).status).toBe(403);
  });
});

it("adds Claude Code with a private header helper", () => {
  const args = claudeMcpAdd(4123);
  expect(args.slice(0, 5)).toEqual(["mcp", "add-json", "--scope", "user", "creator-toolset"]);
  expect(JSON.parse(args.at(-1)!)).toMatchObject({ type: "http", url: "http://127.0.0.1:4123/api/mcp", headersHelper: expect.stringContaining("creator-toolset-claude.json") });
});

it("rotates only this connection's address and credential, keeping other headers", () => {
  const other = '[mcp_servers.other]\nhttp_headers = { Authorization = "Bearer ctk_other" }\n';
  const old = '[mcp_servers.creator-toolset]\nurl = "old"\nhttp_headers = { Authorization = "Bearer ctk_old", Extra = "mine" }\n';
  const result = codexWithKey(other + old, "ctk_new", 5199);
  expect(result).toBe(other + old.replace('"old"', '"http://127.0.0.1:5199/api/mcp"').replace("ctk_old", "ctk_new"));
});

it("adds this Mac's own server to Codex by address, the key as a header on its entry only", () => {
  expect(codexMcpAdd(4123)).toEqual(["mcp", "add", "creator-toolset", "--url", "http://127.0.0.1:4123/api/mcp"]);
  const toml = 'model = "o3"\n\n[mcp_servers.creator-toolset]\nurl = "http://127.0.0.1:4123/api/mcp"\n\n[mcp_servers.other]\nurl = "x"\n';
  const once = codexWithKey(toml, "ctk_one");
  const twice = codexWithKey(once, "ctk_two");
  expect(twice).toBe('model = "o3"\n\n[mcp_servers.creator-toolset]\nhttp_headers = { Authorization = "Bearer ctk_two" }\nurl = "http://127.0.0.1:4123/api/mcp"\n\n[mcp_servers.other]\nurl = "x"\n');
  expect(() => codexWithKey("", "ctk_x")).toThrow();
});

describe("your AI on this computer: only the owner's account, on a server that runs on a computer", () => {
  const post = (url: string, body: unknown) => app.request(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

  it("shows no CLIs and refuses the actions to an account that is not the owner's", async () => {
    delete process.env.CT_MODE;
    who = { username: "sam", role: "user", cloud: true, off: [] };
    expect(await (await app.request("/api/setup/ai")).json()).toEqual({ local: false, rows: [] });
    expect((await post("/api/setup/ai/mcp", { id: "claude" })).status).toBe(403);
    expect((await post("/api/setup/ai/signin", { id: "claude" })).status).toBe(403);
    expect(await (await post("/api/setup/ai/connect", { id: "claude" })).json()).toMatchObject({ state: "mac" });
  });

  it("refuses an unknown CLI name before anything runs", async () => {
    who = { username: "owner", role: "admin", cloud: true, off: [] };
    process.env.CT_SERVER = "mac";
    expect((await post("/api/setup/ai/connect", { id: "rm -rf" })).status).toBe(400);
    for (const id of ["acp", "constructor", "codex:extra", null]) {
      expect((await post("/api/setup/ai/update", { id })).status).toBe(400);
    }
    // install and sign-in take only the AIs setup installs: never a name the list's object only inherits
    for (const id of ["toString", "constructor", "opencode"]) {
      expect((await post("/api/setup/ai/install", { id })).status).toBe(400);
      expect((await post("/api/setup/ai/signin", { id })).status).toBe(400);
    }
    delete process.env.CT_SERVER;
  });

  it("installs nothing on a Server, even for its admin: the box is not the person's computer", async () => {
    who = { username: "owner", role: "admin", cloud: true, off: [] };
    process.env.CT_SERVER = "server";
    try {
      expect(await (await app.request("/api/setup/ai")).json()).toEqual({ local: false, rows: [] });
      expect((await post("/api/setup/ai/install", { id: "antigravity" })).status).toBe(403);
      expect((await post("/api/setup/ai/update", { id: "opencode" })).status).toBe(403);
    } finally {
      delete process.env.CT_SERVER;
    }
  });

  it("the setup view carries the CLIs Creator Toolset is in (empty to start)", async () => {
    expect(await get()).toMatchObject({ mcpTo: [] });
  });
});

it("refuses to join a server through a tunnel, for a member, and a link that is not a sign-in link, before anything is fetched", async () => {
  who = { username: "sam", role: "user", cloud: true, off: [] };
  const link = `https://studio.example.com/api/auth/link/${"a".repeat(30)}`;
  const json = { "content-type": "application/json" };
  const tunnel = await app.request("/api/setup/join", { method: "POST", headers: { ...json, "cf-ray": "1-SIN" }, body: JSON.stringify({ link }) });
  expect(tunnel.status).toBe(403);
  // a member never makes the server fetch an address: it would read what an inside address answers
  expect((await app.request("/api/setup/join", { method: "POST", headers: json, body: JSON.stringify({ link }) })).status).toBe(403);
  who = { username: "admin", role: "admin", cloud: true, off: [] };
  process.env.CT_SERVER = "mac";
  try {
    const junk = await app.request("/api/setup/join", { method: "POST", headers: json, body: JSON.stringify({ link: "ftp://studio.example.com/api/auth/link/x" }) });
    expect(junk.status).toBe(400);
  } finally {
    delete process.env.CT_SERVER;
  }
});

describe("haveFor distinguishes general deviceTranscripts from AI Editor Parakeet-only editorDeviceTranscripts", () => {
  it("gives deviceTranscripts for a Mac speech worker without ticking AI Editor, and gives editorDeviceTranscripts for a non-Mac Parakeet computer", async () => {
    const { noteMachine, pairDevice, revokeDevice, setDeviceKinds, setDeviceStt } = await import("./lib/devices");
    const { TRANSCRIBE_KIND } = await import("../contracts/devices");
    const { EDITOR_COMPUTER_MODEL } = await import("../contracts/voice");
    const { haveFor } = await import("./setup");
    const { readiness } = await import("../contracts/tools");
    const u = { username: "speech_user", role: "user" as const, cloud: false, off: [] };

    // A Mac computer with Parakeet still gives deviceTranscripts for general use, NOT editorDeviceTranscripts
    const mac = pairDevice(u.username, "Studio Mac").device;
    noteMachine(mac.id, { host: "studio-mac", os: "mac", cpus: 8, memGb: 16 });
    setDeviceKinds(mac.id, [TRANSCRIBE_KIND]);
    setDeviceStt(mac.id, { want: [EDITOR_COMPUTER_MODEL], held: [EDITOR_COMPUTER_MODEL], getting: [], claimed: true });
    try {
      const macHave = await haveFor(u);
      expect(macHave).toContain("deviceTranscripts");
      expect(macHave).not.toContain("editorDeviceTranscripts");
      // the AI Editor is ready all the same: an edit's takes are heard by the library's engine, which that Mac serves
      expect(readiness("editor", ["editorAi", "library", ...macHave]).ready).toBe(true);
    } finally {
      await revokeDevice(mac.id);
    }

    // A Linux computer with Whisper (not Parakeet) gives deviceTranscripts, NOT editorDeviceTranscripts
    const whisperBox = pairDevice(u.username, "Whisper Box").device;
    noteMachine(whisperBox.id, { host: "whisper-box", os: "linux", cpus: 8, memGb: 32 });
    setDeviceKinds(whisperBox.id, [TRANSCRIBE_KIND]);
    setDeviceStt(whisperBox.id, { want: ["whisper-large-v3-turbo"], held: ["whisper-large-v3-turbo"], getting: [], claimed: true });
    try {
      const whisperHave = await haveFor(u);
      expect(whisperHave).toContain("deviceTranscripts");
      expect(whisperHave).not.toContain("editorDeviceTranscripts");
    } finally {
      await revokeDevice(whisperBox.id);
    }

    // A Linux computer with Parakeet gives BOTH deviceTranscripts and editorDeviceTranscripts
    const parakeetBox = pairDevice(u.username, "Parakeet Box").device;
    noteMachine(parakeetBox.id, { host: "parakeet-box", os: "linux", cpus: 8, memGb: 32 });
    setDeviceKinds(parakeetBox.id, [TRANSCRIBE_KIND]);
    setDeviceStt(parakeetBox.id, { want: [EDITOR_COMPUTER_MODEL], held: [EDITOR_COMPUTER_MODEL], getting: [], claimed: true });
    try {
      const parakeetHave = await haveFor(u);
      expect(parakeetHave).toContain("deviceTranscripts");
      expect(parakeetHave).toContain("editorDeviceTranscripts");
      expect(readiness("editor", ["editorAi", "library", ...parakeetHave]).ready).toBe(true);
    } finally {
      await revokeDevice(parakeetBox.id);
    }
  });
});

it("scopes first-task saves to the account and workspace and rejects stale or malformed writes", async () => {
  const original = who;
  try {
    who = { ...who, username: "tinyacrobatics", role: "user" };
    const first = { workspace: null, revision: 0, task: { kind: "captions", id: "project-1", sample: false } };
    expect((await put({ first: { ...first, workspace: "elsewhere" } })).status).toBe(409);
    expect((await put({ first: { ...first, task: { kind: "unsafe" } } })).status).toBe(400);
    expect((await put({ first })).status).toBe(200);
    expect((await put({ first: { ...first, task: null } })).status).toBe(409);
    expect(await get()).toMatchObject({ first: { ...first, revision: 1 } });
    const attempt = "first-try";
    expect((await put({ first: { ...first, revision: 1, attempt, pending: true } })).ok).toBe(true);
    const created = { kind: "edit" as const, id: "edit-1", draft: "v1" };
    recordFirstCreation(who.username, null, "different", created);
    recordFirstCreation(who.username, "elsewhere", attempt, created);
    expect(await get()).toMatchObject({ first: { revision: 2, task: first.task, pending: true } });
    const claim = claimFirstCreation(who.username, null, attempt);
    expect(claim.kind).toBe("reserved");
    expect(claimFirstCreation(who.username, null, attempt).kind).toBe("busy");
    expect(claimFirstCreation(who.username, "elsewhere", attempt).kind).toBe("stale");
    if (claim.kind === "reserved") claim.release();
    recordFirstCreation(who.username, null, attempt, created);
    recordFirstCreation(who.username, null, attempt, { ...created, id: "late" });
    expect(await get()).toMatchObject({ first: { revision: 3, task: created, pending: false } });
    expect(claimFirstCreation(who.username, null, attempt)).toEqual({ kind: "saved", task: created });
    who = { ...who, username: "another" };
    expect(await get()).toMatchObject({ first: { revision: 0, task: null } });
  } finally { who = original; }
});
