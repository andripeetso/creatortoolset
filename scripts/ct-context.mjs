#!/usr/bin/env node
import { skillName as nameFor, skillMarkdown } from "../apps/captions/contracts/skill-markdown.mjs";
import { harness, harnessCommands, harnessUsage, keyOf } from "./ct-context-harness.mjs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { text } from "node:stream/consumers";
import { referenceLinks } from "../apps/captions/contracts/reference-links.mjs";
import { parseArgs } from "node:util";

const usage = `node scripts/ct-context.mjs --server URL --workspace ID [--key-file FILE] COMMAND
  list [--kind KIND] [--query TEXT] [--production NAME] [--related ID] [--source LOCATOR] [--from SECONDS] [--to SECONDS]
       [--production-id ID] [--relation TYPE] [--all-revisions] [--tag TEXT] [--mode ranked|lexical|literal] [--order relevance|oldest|newest]
  get ID [--revision N] [--history] [--history-offset N] [--history-limit N]
  import FILE.json [--dry-run] [--event-id ID]
  sync DIRECTORY
  capture --key-file FILE [--production NAME] [--quote] < prompt-event.json
Read a full key from standard input or a private key file. Results are JSON.
${harnessUsage}`;
const sha = s => createHash("sha256").update(s).digest("hex");
const stat = path => lstat(path).catch(error => {
  if (error.code !== "ENOENT") throw error;
});
async function replace(path, contents) {
  const tmp = path + "." + randomUUID();
  await writeFile(tmp, contents, { mode: 0o600, flag: "wx" });
  try { await rename(tmp, path); }
  finally { await rm(tmp, { force: true }); }
}

// Store only ownership and revision metadata. Keep edits and unrelated files in place.
async function mirror(directory, scope, skills) {
  const dir = resolve(directory);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const manifest = join(dir, ".ct-context.json");
  const info = await stat(manifest);
  if (info && !info.isFile()) throw Error("Expected a regular skill manifest.");
  const old = info ? JSON.parse(await readFile(manifest, "utf8")) : { ...scope, files: [] };
  if (old.server !== scope.server || old.workspace !== scope.workspace || (old.account && old.account !== scope.account) || (old.instance && old.instance !== scope.instance))
    throw Error("This mirror belongs to a different server or workspace. Choose a separate directory.");
  const previous = new Map(old.files.map(f => [nameFor(f), f]));
  const desired = new Map(skills.map(s => [nameFor(s), s]));
  const report = { written: [], removed: [], unchanged: [], conflicts: [] };
  const files = [];
  for (const name of new Set([...desired.keys(), ...previous.keys()])) {
    const before = previous.get(name), skill = desired.get(name);
    const folder = join(dir, name), path = join(folder, "SKILL.md");
    const existing = await stat(folder);
    const file = existing?.isDirectory() && await stat(path);
    if ((existing && !existing.isDirectory()) ||
        (file && (!file.isFile() || !before || sha(await readFile(path)) !== before.digest))) {
      if (before) files.push(before);
      report.conflicts.push(path);
      continue;
    }
    if (!skill) {
      if (file) {
        await rm(path);
        await rmdir(folder).catch(e => { if (e.code !== "ENOTEMPTY" && e.code !== "EEXIST") throw e; });
        report.removed.push(path);
      }
      continue;
    }
    const { text: contents } = skillMarkdown(skill);
    const digest = sha(contents);
    if (file && before.digest === digest) report.unchanged.push(path);
    else {
      if (!existing) await mkdir(folder, { mode: 0o700 });
      if (file) await replace(path, contents);
      else await writeFile(path, contents, { flag: "wx", mode: 0o600 });
      report.written.push(path);
    }
    files.push({ id: skill.id, revision: skill.revision, title: skill.title, digest });
  }
  await replace(manifest, JSON.stringify({ ...scope, files }, null, 2) + "\n");
  return report;
}

async function main() {
  const argv = process.argv.slice(2);
  const separator = argv.indexOf("--");
  const forwarded = separator < 0 ? [] : argv.splice(separator).slice(1);
  const options = Object.fromEntries(["server", "workspace", "key-file", "query", "kind", "production", "related", "source", "from", "to", "revision", "event-id", "root", "client", "capture", "mirror", "production-id", "mode", "order", "relation", "history-offset", "history-limit", "edit-id", "review-id", "version-id", "workshop-id", "sha256", "tag"].map(k => [k, { type: "string" }]));
  const { values: flags, positionals: [command, arg, ...extra] } = parseArgs({
    args: argv, allowPositionals: true, options: { ...options, "all-revisions": { type: "boolean" }, history: { type: "boolean" }, "dry-run": { type: "boolean" }, quote: { type: "boolean" }, help: { type: "boolean" } },
  });
  if (flags.help) return console.log(usage);
  if (harnessCommands.includes(command)) {
    if (!arg || extra.length) throw Error(usage);
    return harness(command, resolve(arg), flags, forwarded, { mirror, stat, replace, sha });
  }
  const { workspace } = flags;
  if (!flags.server || !workspace || !["list", "get", "import", "sync", "capture"].includes(command) ||
      (command === "list" || command === "capture" ? arg !== undefined : !arg) || extra.length) throw Error(usage);
  const base = new URL(flags.server);
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw Error("Supply the server URL without credentials, query or fragment.");
  const server = base.href.replace(/\/$/, "");
  const file = flags["key-file"];
  if (command === "capture" && !file) throw Error("Capture reads the prompt event from stdin. Use --key-file for the key.");
  if (!file && process.stdin.isTTY) throw Error("Pipe a full key on stdin or supply --key-file.");
  if (file && process.platform !== "win32" && ((await lstat(file)).mode & 0o077))
    throw Error("Make the key file private (chmod 600).");
  const key = keyOf(file ? await readFile(file, "utf8") : await text(process.stdin));
  if (!key || /\s/.test(key)) throw Error("Expected one key.");
  async function request(id, params, body, event) {
    if (id === "." || id === "..") throw Error("Invalid item ID.");
    const url = new URL(server + "/api/context" + (id ? "/" + encodeURIComponent(id) : ""));
    url.searchParams.set("workspace", workspace);
    for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
    const result = await fetch(url, {
      method: body ? "POST" : "GET", redirect: "error",
      headers: { ...(event && { "idempotency-key": event }), authorization: "Bearer " + key, "x-ct-workspace": workspace, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (id === "catalog" && result.status === 404) return null;
    if (!result.ok) throw Error(`Context request failed (HTTP ${result.status}).`);
    const data = await result.json();
    if (!body && data.workspace !== workspace) throw Error("Context response came from a different workspace.");
    return data;
  }
  async function list(query) {
    const hits = [];
    let offset = 0;
    for (;;) {
      const page = await request(null, { ...query, offset, limit: 250 });
      hits.push(...page.hits);
      if (page.next_offset == null) {
        if (hits.length !== page.total || new Set(hits.map(h => query.all_revisions ? JSON.stringify([h.id, h.revision]) : h.id)).size !== page.total)
          throw Error("Context changed during pagination. Retry.");
        return hits;
      }
      if (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset) throw Error("Invalid next offset.");
      offset = page.next_offset;
    }
  }
  const print = data => console.log(JSON.stringify(data, null, 2));
  if (command === "capture") {
    // Prompt hooks also carry working directories, histories and client metadata. Only extract what the user pointed to.
    const event = JSON.parse(await text(process.stdin));
    if (typeof event?.prompt !== "string") throw Error("Expected a prompt event with a prompt string.");
    const id = flags["event-id"] || event.turn_id || event.event_id;
    const observed_at = Number.isSafeInteger(event.observed_at) ? event.observed_at : id ? undefined : Date.now();
    const rows = referenceLinks(event.prompt).map(source => ({
      kind: "reference", title: source, source, observed_at, production: flags.production, production_id: flags["production-id"],
      ...(flags.quote && { quote: event.prompt }),
    }));
    if (rows.length) await request(null, {}, rows, id || randomUUID());
    return;
  }
  if (command === "get") return print(await request(arg, { revision: flags.revision, history: flags.history, history_offset: flags["history-offset"], history_limit: flags["history-limit"] }));
  if (command === "list") return print(await list({ q: flags.query, kind: flags.kind, production: flags.production, related: flags.related,
    production_id: flags["production-id"], tag: flags.tag, all_revisions: flags["all-revisions"], relation: flags.relation, mode: flags.mode, order: flags.order,
    edit_id: flags["edit-id"], review_id: flags["review-id"], version_id: flags["version-id"], workshop_id: flags["workshop-id"], sha256: flags.sha256,
    source: flags.source, from_s: flags.from, to_s: flags.to }));
  if (command === "import") {
    const rows = JSON.parse(await readFile(arg, "utf8"));
    if (flags["dry-run"] && !(await request("catalog", {}))) throw Error("This server does not support import previews.");
    if (!Array.isArray(rows) || !rows.length) throw Error("Supply a nonempty JSON array of references.");
    return print(await request(null, { dry_run: flags["dry-run"] }, rows, flags["event-id"]));
  }
  // Finish every download before modifying the mirror. Pin reads to the listed revision.
  const catalog = await request("catalog", {});
  const skills = catalog?.skills ?? [];
  if (catalog && (!catalog.account || !catalog.server || !Array.isArray(catalog.skills) ||
      skills.some(s => s.kind !== "skill" || sha(s.text) !== s.digest))) throw Error("Invalid skill catalog.");
  // Older servers do not offer the snapshot endpoint.
  if (!catalog) for (const hit of await list({ kind: "skill" })) {
    const s = await request(hit.id, { revision: hit.revision });
    if (s.kind !== "skill" || s.id !== hit.id || s.revision !== hit.revision || typeof s.text !== "string")
      throw Error("Skill changed during sync. Retry.");
    skills.push(s);
  }
  const report = await mirror(arg, { server, workspace, account: catalog?.account, instance: catalog?.server, revision: catalog?.revision }, skills);
  print(report);
  if (report.conflicts.length) process.exitCode = 2;
}
main().catch(e => {
  console.error(e instanceof SyntaxError ? "Invalid JSON." : e.message);
  process.exitCode = process.argv[2] === "hook" ? 0 : 1;
});
