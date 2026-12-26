import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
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
    assert.equal(workspace, req.headers["x-ct-workspace"]);
    assert.equal(req.headers.authorization, "Bearer " + key);
    state.requests.push(url);
    if (req.method === "POST") {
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
  const run = (args, code = 0, workspace = "tiny", event) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, "--server", "http://127.0.0.1:" + server.address().port, "--workspace", workspace, ...args],
      (error, out, err) => {
        try {
          assert.equal(err.includes(key) || out.includes(key), false);
          assert.equal(error?.code || 0, code, err);
          resolve(out && JSON.parse(out));
        } catch (e) { reject(e); }
      });
    child.stdin.end(event ? JSON.stringify(event) : args.includes("--key-file") ? "" : key + "\n");
  });
  return { dir, run, key, state };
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
  const event = { prompt: `Compare [this](${source}) with ${source}.`, transcript_path: "private" };
  await run(args, 0, "tiny", { prompt: "Keep the gesture." });
  assert.equal(state.requests.length, 0);
  await run(args, 0, "tiny", event);
  assert.deepEqual(state.rows, [{ title: source, source, production: "Tiny Acrobatics", kind: "reference" }]);
  await run([...args, "--quote"], 0, "tiny", event);
  assert.equal(state.rows[0].quote, event.prompt);
  assert.equal(state.rows[0].transcript_path, undefined);
});
