// Private per-project launch profiles. Connections supplement the normal Headless setup
// without editing the host's global configuration, changing approval settings or requiring hooks.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rm } from "node:fs/promises";
import { join, resolve, relative, sep, isAbsolute } from "node:path";
import { text } from "node:stream/consumers";
import { referenceLinks } from "../apps/captions/contracts/reference-links.mjs";
import { skillName } from "../apps/captions/contracts/skill-markdown.mjs";

export const harnessCommands = ["connect", "launch", "doctor", "hook", "flush", "disconnect"];
export const harnessUsage = `Project connections (use a private directory outside the checkout per client and workspace)
  connect DIRECTORY --client claude|codex --root PROJECT --server URL --workspace ID --key-file FILE
      [--production NAME] [--production-id ID] [--capture off|links|prompts] [--mirror SKILLS_DIRECTORY]
  doctor DIRECTORY       Check live capabilities, last hook, pending captures and mirror
  launch DIRECTORY -- [client arguments]
  flush DIRECTORY        Retry pending captures and refresh skills
  disconnect DIRECTORY   Forget the connection, preserving unsent observations and local edits`;

const jsonFile = async file => JSON.parse(await readFile(file, "utf8"));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const inProject = (root, dir) => {
  const rel = relative(root, dir);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};
const now = () => new Date().toISOString();

export function keyOf(input) {
  const s = input.trim();
  return s.startsWith("{") ? (JSON.parse(s)?.Authorization?.match(/^Bearer (\S+)$/)?.[1] ?? "") : s;
}

function launch(profile, dir, key, args) {
  const hook = [process.execPath, resolve(process.argv[1]), "hook", dir].map(quote).join(" ");
  const events = profile.capture === "off" ? ["SessionStart"] : ["SessionStart", "UserPromptSubmit"];
  const headers = { "X-CT-Workspace": profile.workspace, ...(profile.mirror && { "X-CT-Skill-Source": "mirror" }) };
  const url = profile.url + "/api/mcp";
  const token = "CREATOR_TOOLSET_MCP_TOKEN";
  const server = "creator-toolset";
  const cmd = [];
  if (profile.client === "claude") {
    const hooks = Object.fromEntries(events.map(name => [name, [{ hooks: [{ type: "command", command: hook }] }]]));
    const settings = { type: "http", url, headers: { ...headers, Authorization: "Bearer ${" + token + "}" } };
    cmd.push("--mcp-config", JSON.stringify({ mcpServers: { [server]: settings } }), "--settings", JSON.stringify({ hooks }));
  } else {
    const config = (name, value) => cmd.push("-c", name + "=" + value);
    const prefix = "mcp_servers." + server + ".";
    config(prefix + "url", JSON.stringify(url));
    config(prefix + "bearer_token_env_var", JSON.stringify(token));
    config(prefix + "http_headers", "{ " + Object.entries(headers).map(([k, v]) => k + " = " + JSON.stringify(v)).join(", ") + " }");
    for (const event of events) config("hooks." + event, '[{hooks=[{type="command", command=' + JSON.stringify(hook) + '}]}]');
  }
  return new Promise((done, reject) => {
    const cli = spawn(profile.client, [...cmd, ...args], { cwd: profile.root, env: { ...process.env, [token]: key }, stdio: "inherit" });
    cli.on("error", reject);
    cli.on("exit", code => { process.exitCode = code ?? 1; done(); });
  });
}

export async function harness(command, dir, flags, args, { mirror, stat, replace, sha }) {
  const binding = join(dir, "profile.json");
  const outbox = join(dir, "outbox");
  const status = join(dir, "sync.json");
  const observed = join(dir, "hook.json");
  const print = data => console.log(JSON.stringify(data, null, 2));
  const save = (file, value) => replace(file, JSON.stringify(value) + "\n");
  // A detached upload may finish between reading the outbox and opening a job.
  const json = file => jsonFile(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const existing = await json(binding);
  const connecting = command === "connect";
  if (!connecting && !existing) throw Error("Connect this project first.");
  let profile = existing;
  if (connecting) {
    const { client, root, capture = "off", production, workspace } = flags;
    if (!["claude", "codex"].includes(client) || !root || !flags["key-file"] || !workspace ||
        !["off", "links", "prompts"].includes(capture)) throw Error(harnessUsage);
    const url = new URL(flags.server);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw Error("Supply a server URL without credentials, query or fragment.");
    profile = { url: url.href.replace(/\/$/, ""), client, root: await realpath(root), capture, workspace, production, productionId: flags["production-id"],
      keyFile: resolve(flags["key-file"]), mirror: flags.mirror ? resolve(flags.mirror) : undefined };
    if (!(await stat(profile.root))?.isDirectory()) throw Error("Choose a project directory.");
    if (inProject(profile.root, dir)) throw Error("Store this private connection outside the project.");
    if (existing && ["root", "workspace", "client", "mirror", "production", "productionId"].some(k => existing[k] !== profile[k]))
      throw Error("Use a separate directory for this project or disconnect the original first.");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await mkdir(outbox, { recursive: true, mode: 0o700 });
  }
  const pending = async () => (await readdir(outbox)).filter(f => /^[a-f0-9]{64}\.json$/.test(f)).sort();
  const scope = () => ({ server: profile.url, workspace: profile.workspace, instance: profile.instance, account: profile.account });
  if (command === "disconnect") {
    const report = profile.mirror ? await mirror(profile.mirror, scope(), []) : undefined;
    await rm(binding);
    await rm(status, { force: true });
    await rm(observed, { force: true });
    return print({ disconnected: true, pending: (await pending()).length, conflicts: report?.conflicts ?? [], keyFilePreserved: true });
  }
  if (command === "hook") {
    const event = JSON.parse(await text(process.stdin));
    if (!event.cwd || !inProject(profile.root, await realpath(event.cwd))) return;
    const id = event.hook_event_name;
    if (!["SessionStart", "UserPromptSubmit"].includes(id)) return;
    if (id === "UserPromptSubmit" && profile.capture !== "off" && typeof event.prompt === "string") {
      const prompt = event.prompt;
      const rows = referenceLinks(prompt).map(source => ({ kind: "reference", title: source, source, production: profile.production,
        ...(profile.capture === "prompts" && { quote: prompt }) }));
      if (profile.capture === "prompts" && !rows.length && prompt.trim())
        rows.push({ kind: "observation", title: "Creator prompt", quote: prompt, production: profile.production });
      if (rows.length) {
        const hostId = event.turn_id ?? event.event_id;
        const observed_at = Number.isSafeInteger(event.observed_at) ? event.observed_at : hostId ? undefined : Date.now();
        for (const row of rows) Object.assign(row, { production_id: profile.productionId, observed_at, actor: "user" });
        const key = sha(JSON.stringify([profile.instance, profile.account, profile.workspace, profile.client,
          event.session_id, hostId ?? randomUUID()]));
        // Two different payloads can arrive for one host event before the first
        // delivery finishes. Acknowledging one must never erase the other.
        const filename = sha(JSON.stringify([key, rows]));
        const path = join(outbox, filename + ".json");
        // Keep first observation time outside the payload hash. Offline deliveries can arrive in any order.
        if (!await json(path)) await save(path, { scope: scope(), key, rows, capturedAt: observed_at ?? Date.now() });
      }
    }
    await save(observed, { at: now(), event: id });
    if (id === "SessionStart") {
      const last = await json(status);
      const hint = [`Creator Toolset workspace ${profile.workspace}`, profile.production, "Optional tools: context_search, context_get, skill_search and reference_add.",
        profile.mirror && `Local skill copies at ${profile.mirror}. Last verified: ${last?.synced ?? "unknown"}. Check CT for current revisions.`];
      print({ hookSpecificOutput: { hookEventName: id, additionalContext: hint.filter(Boolean).join("\n") } });
    }
    // Do not wait for the server, and never put a supplied prompt on the command line.
    if (id === "SessionStart" || (await pending()).length) {
      spawn(process.execPath, [resolve(process.argv[1]), "flush", dir], { stdio: "ignore", detached: true }).unref();
    }
    return;
  }
  const info = await stat(profile.keyFile);
  if (!info?.isFile() || (process.platform !== "win32" && (info.mode & 0o077))) throw Error("Use a regular private key file (chmod 600).");
  const key = keyOf(await readFile(profile.keyFile, "utf8"));
  if (!key || /\s/.test(key)) throw Error("Expected one key.");
  if (!connecting && profile.keyDigest !== sha(key)) throw Error("Key changed. Reconnect this profile to verify its account.");
  if (command === "launch") return launch(profile, dir, key, args);

  const request = async (path, body, extra) => {
    const response = await fetch(profile.url + path, { method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { authorization: "Bearer " + key, "content-type": "application/json", "x-ct-workspace": profile.workspace, ...extra },
      body: body ? JSON.stringify(body) : undefined });
    if (response.status === 304) return null;
    if (!response.ok) throw Error("HTTP " + response.status);
    return response.json();
  };
  const context = "/api/context?workspace=" + encodeURIComponent(profile.workspace);
  const previous = await json(status);
  const state = { ...previous, checked: now(), online: false };
  let valid = false;
  try {
    const manifest = profile.mirror && await json(join(profile.mirror, ".ct-context.json"));
    valid = manifest && manifest.account === profile.account && manifest.instance === profile.instance && manifest.workspace === profile.workspace && manifest.revision === previous?.revision && !previous?.conflicts?.length &&
      (await Promise.all(manifest.files.map(async f => {
        const file = join(profile.mirror, skillName(f), "SKILL.md");
        return (await stat(file))?.isFile() && sha(await readFile(file)) === f.digest;
      }))).every(Boolean);
    const headers = !connecting && previous?.revision && (!profile.mirror || valid) ? { "if-none-match": '"' + previous.revision + '"' } : {};
    const catalog = await request("/api/context/catalog?workspace=" + encodeURIComponent(profile.workspace), undefined, headers);
    if (!catalog && !headers["if-none-match"]) throw Error("Missing skill snapshot.");
    if (catalog) {
      if (catalog.workspace !== profile.workspace || !catalog.server || !catalog.account || !catalog.revision ||
          !Array.isArray(catalog.skills) || catalog.skills.some(s => s.kind !== "skill" || s.digest !== sha(s.text)))
        throw Error("Invalid skill catalog.");
      if (existing && (existing.instance !== catalog.server || existing.account !== catalog.account))
        throw Error("Different account or server. Use a separate connection directory.");
      Object.assign(profile, { instance: catalog.server, account: catalog.account, keyDigest: sha(key) });
      state.revision = catalog.revision;
      state.skillCount = catalog.skills.length;
      if (profile.mirror && command !== "doctor") {
        const report = await mirror(profile.mirror, { ...scope(), revision: catalog.revision }, catalog.skills);
        state.conflicts = report.conflicts;
      }
    }
    if (connecting) await save(binding, profile);
    state.online = true;
    delete state.error;
    if (command !== "doctor") {
      state.synced = now();
      let conflicts = 0;
      for (const filename of await pending()) {
        const path = join(outbox, filename);
        const job = await json(path);
        if (!job) continue;
        if (["server", "instance", "account", "workspace"].some(k => job.scope[k] !== scope()[k]))
          throw Error("Unsent observations belong to another connection.");
        const result = await request(context, job.rows, {
          "idempotency-key": job.key ?? filename.slice(0, -5),
          ...(job.capturedAt != null && { "x-ct-captured-at": String(job.capturedAt) }),
        })
          .catch(e => { if (e.message === "HTTP 409") return null; throw e; });
        if (!result) { conflicts++; continue; }
        if (!Array.isArray(result.saved) || result.saved.length !== job.rows.length ||
            result.saved.some(s => !["existing", "created", "deleted"].includes(s.receipt))) throw Error("Unconfirmed observation. Check the pending capture.");
        await rm(path, { force: true });
      }
      if (conflicts) throw Error("Conflicting prompt deliveries kept in the outbox: " + conflicts);
      await save(status, state);
    }
  } catch (e) {
    state.error = e.message;
    if (connecting && !existing) throw e;
    if (command !== "doctor") await save(status, state);
    process.exitCode = 1;
  }
  if (command === "doctor") {
    const rpc = async (method, params = {}) => {
      const r = await request("/api/mcp", { jsonrpc: "2.0", method, id: 1, params });
      if (r.error) throw Error(r.error.message);
      return r.result;
    };
    const tools = await rpc("tools/list").catch(() => null);
    const discovery = await rpc("server/discover").catch(() => null);
    const names = new Set(tools?.tools?.map(t => t.name));
    state.tools = tools ? Object.fromEntries(["context_search", "context_get", "skill_search", "reference_add", "voice_check",
      "scene_inspect", "editor_render", "production_history", "feedback_trace"].map(k => [k, names.has(k)])) : null;
    state.nativeSkillsOffered = !!discovery?.capabilities?.extensions?.["io.modelcontextprotocol/skills"];
    state.captureWrite = state.online && await request(context + "&dry_run=true", [{ kind: "observation", title: "Connection test", text: "Test" }])
      .then(r => r.dry_run === true, () => false);
    state.mirrorCurrent = profile.mirror ? state.online && previous?.revision === state.revision && !!valid : undefined;
    state.mediaPlayback = "client support unverified";
    state.skillSource = profile.mirror ? "mirror" : state.nativeSkillsOffered ? "native if accepted, or tools" : "tools";
  }
  if (state.conflicts?.length && !process.exitCode) process.exitCode = 2;
  print({ ...state, workspace: profile.workspace, client: profile.client, capture: profile.capture,
    lastHook: await json(observed) ?? null, pending: (await pending()).length });
}
