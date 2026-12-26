import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./ct-context.mjs", import.meta.url));
async function fixture(t) {
  const key = randomUUID();
  const dir = await mkdtemp(join(process.env.CT_SCRATCH_DIR || tmpdir(), "ct-context-"));
  const state = { items: ["a", "b"].map(id => ({
    id: "skill:" + id, kind: "skill", revision: 1, title: "../../Same title", reason: "Quote: \"x\"", text: id,
  })), requests: [] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const params = url.searchParams, workspace = params.get("workspace");
    assert.equal(url.pathname === "/api/mcp" ? "tiny" : workspace, req.headers["x-ct-workspace"]);
    assert.equal(req.headers.authorization, "Bearer " + key);
    state.requests.push(url);
    if (state.offline) { res.writeHead(503); return res.end(); }
    if (url.pathname === "/api/context/catalog" && state.account) {
      const revision = String(state.version ?? 1);
      if (req.headers["if-none-match"] === '"' + revision + '"') {
        state.conditional = true;
        res.writeHead(304);
        return res.end();
      }
      return res.end(JSON.stringify({ server: "local", account: state.account, workspace, revision,
        skills: state.items.map(s => ({ ...s, digest: createHash("sha256").update(s.text).digest("hex") })) }));
    }
    if (url.pathname === "/api/mcp") {
      const { method } = JSON.parse(await text(req));
      const result = method === "tools/list" ? { tools: [{ name: "context_get" }] } : { capabilities: {} };
      return res.end(JSON.stringify({ result }));
    }
    if (req.method === "POST") {
      if (params.get("dry_run")) return res.end(JSON.stringify({ dry_run: true }));
      if (state.account) {
        const id = req.headers["idempotency-key"];
        assert.ok(id);
        const rows = JSON.parse(await text(req));
        if (state.receipts.has(id) && JSON.stringify(state.receipts.get(id)) !== JSON.stringify(rows)) {
          res.writeHead(409);
          return res.end();
        }
        state.times?.set(rows[0].quote, Number(req.headers["x-ct-captured-at"]));
        const receipt = state.deleted?.has(id) ? "deleted" : state.receipts.has(id) ? "existing" : "created";
        state.receipts.set(id, rows);
        return res.end(JSON.stringify({ saved: rows.map(() => ({ receipt })) }));
      }
      state.rows = JSON.parse(await text(req));
      return res.end(JSON.stringify({ saved: state.rows }));
    }
    if (url.pathname === "/api/context") {
      const offset = Number(params.get("offset"));
      return res.end(JSON.stringify({ workspace, hits: state.items.slice(offset, offset + 1), total: state.items.length,
        next_offset: offset + 1 < state.items.length ? offset + 1 : undefined }));
    }
    const item = state.items.find(s => s.id === decodeURIComponent(url.pathname.split("/").at(-1)));
    if (!item || Number(params.get("revision")) !== item.revision || state.fail) {
      res.writeHead(404);
      return res.end(key);
    }
    res.end(JSON.stringify({ ...item, workspace }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const run = (args, code = 0, workspace = "tiny", event, env) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, "--server", "http://127.0.0.1:" + server.address().port, "--workspace", workspace, ...args], { env },
      (error, out, err) => {
        try {
          assert.equal(err.includes(key) || out.includes(key), false);
          assert.equal(error?.code || 0, code, [args[0], err, out].join(" "));
          resolve(out && JSON.parse(out));
        } catch (e) { reject(e); }
      });
    child.stdin.end(event ? JSON.stringify(event) : args.includes("--key-file") ? "" : key + "\n");
  });
  return { dir, run, key, state, url: "http://127.0.0.1:" + server.address().port };
}

test("list, get and batch import use the named workspace and both forms of key input", async t => {
  const { dir, run, key, state } = await fixture(t);
  const keyfile = join(dir, "key");
  await writeFile(keyfile, key, { mode: 0o600 });
  const list = await run(["list", "--query", "sound & vision", "--kind", "skill", "--key-file", keyfile]);
  assert.equal(list.length, 2);
  assert.equal(state.requests.at(-1).searchParams.get("q"), "sound & vision");
  await run(["list", "--source", "media:clip", "--from", "12.2", "--to", "13"]);
  const params = state.requests.at(-1).searchParams;
  assert.deepEqual([params.get("source"), params.get("from_s"), params.get("to_s")], ["media:clip", "12.2", "13"]);
  assert.equal((await run(["get", list[0].id, "--revision", "1"])).text, "a");
  state.items.push({ ...list[0], revision: 2 });
  assert.equal((await run(["list", "--all-revisions", "--tag", "moves"])).length, 3);
  assert.equal(state.requests.at(-1).searchParams.get("tag"), "moves");
  assert.equal(state.requests.at(-1).searchParams.get("all_revisions"), "true");
  state.items.push(list[0]);
  await run(["list", "--all-revisions"], 1);
  const file = join(dir, "refs.json");
  const rows = [{ title: "Opening", kind: "reference", text: "One" }, { title: "Ending", text: "Two" }];
  await writeFile(file, JSON.stringify(rows));
  assert.deepEqual((await run(["import", file])).saved, rows);
  assert.deepEqual(state.rows, rows);
});

test("sync preserves local edits and unrelated files and only removes unmodified disabled skills", async t => {
  const { dir, run, key, state } = await fixture(t);
  const sync = ["sync", dir];
  const [first, second] = (await run(sync)).written;
  assert.notEqual(first, second);
  assert.ok(first.startsWith(join(dir, "ct-same-title-")));
  assert.equal((await readFile(join(dir, ".ct-context.json"), "utf8")).includes(key), false);
  assert.equal((await run(sync)).unchanged.length, 2);
  state.items[0].text = "changed";
  state.items[0].revision++;
  state.fail = true;
  await run(sync, 1);
  assert.doesNotMatch(await readFile(first, "utf8"), /changed/);
  state.fail = false;
  assert.deepEqual((await run(sync)).written, [first]);
  assert.match(await readFile(first, "utf8"), /changed/);
  await run(sync, 1, "other");
  await writeFile(first, "customized");
  const extra = join(second, "..", "notes.txt");
  await writeFile(extra, "mine");
  state.items = [];
  const report = await run(sync, 2);
  assert.deepEqual(report.conflicts, [first]);
  assert.deepEqual(report.removed, [second]);
  await assert.rejects(readFile(second), { code: "ENOENT" });
  assert.equal(await readFile(first, "utf8"), "customized");
  assert.equal(await readFile(extra, "utf8"), "mine");
});

test("an unowned copy and a redirected folder are skipped", { skip: process.platform === "win32" }, async t => {
  const { dir, run } = await fixture(t);
  const [a, b] = (await run(["sync", dir])).written;
  await rm(join(dir, ".ct-context.json"));
  const target = join(dir, "local");
  await mkdir(target);
  await rm(join(b, ".."), { recursive: true });
  await symlink(target, join(b, ".."));
  assert.deepEqual((await run(["sync", dir], 2)).conflicts, [a, b]);
  await assert.rejects(readFile(join(target, "SKILL.md")), { code: "ENOENT" });
});

test("capture only sends prompt links, once per prompt, and quotes the user only when requested", async t => {
  const { dir, run, key, state } = await fixture(t);
  const keyfile = join(dir, "key");
  await writeFile(keyfile, key, { mode: 0o600 });
  const args = ["capture", "--key-file", keyfile, "--production", "Tiny Acrobatics"];
  const source = "https://example.org/article_(figure)?t=10";
  const event = { observed_at: 555, prompt: `Compare [this](${source}) with ${source}.`, transcript_path: "private" };
  await run(args, 0, "tiny", { prompt: "Keep the gesture." });
  assert.equal(state.requests.length, 0);
  await run(args, 0, "tiny", event);
  assert.deepEqual(state.rows, [{ title: source, source, production: "Tiny Acrobatics", kind: "reference", observed_at: 555 }]);
  await run([...args, "--quote"], 0, "tiny", event);
  assert.equal(state.rows[0].quote, event.prompt);
  assert.equal(state.rows[0].transcript_path, undefined);
});

test("a private profile pins identity, retains offline prompts and only replays each observation once", async t => {
  const { dir, run, key, state } = await fixture(t);
  const keyfile = join(dir, "key");
  const root = join(dir, "project");
  const profile = join(dir, "profile");
  const mirror = join(root, ".agents", "skills");
  await writeFile(keyfile, JSON.stringify({ Authorization: "Bearer " + key }), { mode: 0o600 });
  await mkdir(root);
  state.account = "first";
  state.receipts = new Map();
  const connect = ["connect", profile, "--client", "codex", "--root", root, "--capture", "prompts", "--key-file", keyfile, "--mirror", mirror];
  assert.equal((await run(connect)).skillCount, 2);
  const doctor = await run(["doctor", profile]);
  assert.equal(doctor.tools.context_get, true);
  assert.equal(doctor.tools.reference_add, false);
  assert.equal(doctor.lastHook, null);
  assert.equal(doctor.mirrorCurrent, true);
  assert.equal(state.conditional, true);
  assert.ok(!(await readFile(join(profile, "profile.json"), "utf8")).includes(key));
  state.account = "second";
  await run(connect, 1);
  state.account = "first";
  const prompt = { cwd: root, hook_event_name: "UserPromptSubmit", prompt: "Keep the cut.", turn_id: "one", session_id: "test" };
  state.offline = true;
  await run(["hook", profile], 0, "tiny", { ...prompt, cwd: dir });
  assert.equal((await run(["doctor", profile], 1)).pending, 0);
  await run(["hook", profile], 0, "tiny", prompt);
  assert.equal((await run(["doctor", profile], 1)).pending, 1);
  state.offline = false;
  assert.equal((await run(["flush", profile])).pending, 0);
  await run(["hook", profile], 0, "tiny", prompt);
  await run(["flush", profile]);
  assert.equal(state.receipts.size, 1);
  assert.equal([...state.receipts.values()][0][0].quote, prompt.prompt);
  await run(["hook", profile], 0, "tiny", { ...prompt, turn_id: "two" });
  await run(["flush", profile]);
  assert.equal(state.receipts.size, 2);
  const [original] = (await run(["sync", mirror])).unchanged;
  await writeFile(original, "local version");
  state.items = [];
  state.version = 2;
  assert.deepEqual((await run(["flush", profile], 2)).conflicts, [original]);
  await run(["disconnect", profile]);
  assert.equal(await readFile(original, "utf8"), "local version");
  await assert.rejects(readFile(join(profile, "profile.json")), { code: "ENOENT" });
});

test("launch supplies scoped configuration without exposing credentials or requiring a live server", { skip: process.platform === "win32" }, async t => {
  const { dir, run, key, state } = await fixture(t);
  const root = join(dir, "project");
  const keyfile = join(dir, "key");
  await writeFile(keyfile, JSON.stringify({ Authorization: "Bearer " + key }), { mode: 0o600 });
  await mkdir(root);
  state.account = "tiny";
  for (const client of ["claude", "codex"]) {
    state.offline = false;
    const profile = join(dir, "private " + client);
    await writeFile(join(dir, client), `#!/usr/bin/env node
      const args = process.argv.slice(2);
      const key = process.env.CREATOR_TOOLSET_MCP_TOKEN;
      console.log(JSON.stringify({ args, cwd: process.cwd(), privateKey: !!key && !args.join(" ").includes(key) }));
    `, { mode: 0o700 });
    await run(["connect", profile, "--client", client, "--root", root, "--key-file", keyfile, "--capture", "links"]);
    state.offline = true;
    const result = await run(["launch", profile, "--", "--resume", "test"], 0, "tiny", undefined, { PATH: dir + ":" + process.env.PATH, HOME: dir });
    assert.equal(result.cwd, root);
    assert.deepEqual(result.args.slice(-2), ["--resume", "test"]);
    assert.equal(result.privateKey, true);
    for (const flag of ["X-CT-Workspace", "tiny", "SessionStart", "UserPromptSubmit", "CREATOR_TOOLSET_MCP_TOKEN"])
      assert.ok(result.args.some(a => a.includes(flag)), flag);
  }
});

test("offline edits to a host event stay recoverable and do not block unrelated prompts", async t => {
  const { dir, run, key, state } = await fixture(t);
  const root = join(dir, "project"), profile = join(dir, "profile"), keyfile = join(dir, "key");
  await mkdir(root);
  await writeFile(keyfile, key, { mode: 0o600 });
  state.account = "tiny";
  state.receipts = new Map();
  await run(["connect", profile, "--client", "claude", "--root", root, "--key-file", keyfile, "--capture", "prompts"]);
  state.offline = true;
  for (const [turn_id, prompt] of [["one", "Keep"], ["one", "Keep"], ["one", "Trim"], ["two", "Listen"]]) {
    await run(["hook", profile], 0, "tiny", { cwd: root, hook_event_name: "UserPromptSubmit", turn_id, prompt });
  }
  assert.equal((await run(["doctor", profile], 1)).pending, 3);
  state.offline = false;
  const report = await run(["flush", profile], 1);
  assert.equal(report.pending, 1);
  assert.match(report.error, /Conflicting/);
  assert.equal(state.receipts.size, 2);
});

test("a deleted delivery does not stall later prompts and offline timestamps survive retries", async t => {
  const { dir, run, key, state } = await fixture(t);
  const root = join(dir, "project"), profile = join(dir, "profile"), keyfile = join(dir, "key");
  await mkdir(root);
  await writeFile(keyfile, key, { mode: 0o600 });
  state.account = "tiny";
  state.receipts = new Map();
  state.times = new Map();
  await run(["connect", profile, "--client", "codex", "--root", root, "--key-file", keyfile, "--capture", "prompts"]);
  const queue = (turn_id, prompt) => run(["hook", profile], 0, "tiny",
    { cwd: root, hook_event_name: "UserPromptSubmit", session_id: "edit", turn_id, prompt });
  state.offline = true;
  await queue("first", "Keep the shot.");
  const between = Date.now();
  await queue("second", "Cut away.");
  await queue("first", "Keep the shot.");
  assert.equal((await run(["doctor", profile], 1)).pending, 2);
  state.offline = false;
  assert.equal((await run(["flush", profile])).pending, 0);
  assert.ok(state.times.get("Keep the shot.") <= between);
  assert.ok(state.times.get("Cut away.") >= between);
  state.deleted = new Set(state.receipts.keys());
  state.offline = true;
  await queue("first", "Keep the shot.");
  await queue("third", "Use a wide shot.");
  await run(["doctor", profile], 1);
  state.offline = false;
  assert.equal((await run(["flush", profile])).pending, 0);
  assert.equal(state.receipts.size, 3);
});
