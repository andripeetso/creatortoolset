// Settings → Computers supplies the action, server and either a one-time code or the selected computer id.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";

const config = join(homedir(), ".config");
const units = join(config, "systemd/user");
const service = "ct-library-worker.service";
const watcher = "ct-library-worker-env.path";
const env = join(config, "ct-library-worker.env");
const pending = env + ".pending";
const machine = join(config, "ct-library-worker.id");
const releases = join(homedir(), ".local/share/creator-toolset-worker");
const read = (path) => readFileSync(path, "utf8");
const systemctl = (...args) => execFileSync("systemctl", ["--user", ...args], { stdio: "inherit" });

// Never expose a partial token to the service or its file watcher.
function save(path, text) {
  const temp = path + "." + process.pid;
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function serverOrigin(address) {
  const url = new URL(address);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw Error("Use HTTPS for a remote server.");
  if (url.username || url.password || url.pathname !== "/" || url.hash || url.search) throw Error("Use just the server address.");
  return url.origin;
}

const validRelease = (s) => /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(s);
const request = (url, init) => fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000), ...init });
async function redirect(url) {
  const res = await request(url, { redirect: "manual" });
  const location = res.headers.get("location");
  if (!location) throw Error("Could not locate the public Creator Toolset release.");
  return new URL(location, url);
}

async function repository() {
  const repo = await redirect("https://creatortoolset.com/api/landing/github");
  if (repo.origin !== "https://github.com" || !/^\/[\w-]+\/creatortoolset\/?$/i.test(repo.pathname)) throw Error("Unexpected release address.");
  return repo.origin + repo.pathname.replace(/\/$/, "");
}

// Build beside the running release. A failed download or build leaves the active service alone.
async function build(version) {
  const origin = version === "latest" ? await repository() : null;
  if (origin) {
    const latest = await redirect(origin + "/releases/latest");
    version = latest.pathname.split("/").pop().replace(/^v/, "");
  }
  if (!validRelease(version)) throw Error("Choose a public release in Settings → Computers.");
  const tag = "v" + version;
  mkdirSync(releases, { recursive: true });
  const folder = join(releases, tag);
  const app = join(folder, "apps/captions");
  const digest = (dir) => createHash("sha256").update(readFileSync(join(dir, "apps/captions/dist/boot.js"))).digest("hex");
  const checked = (dir) => {
    const git = (ref) => execFileSync("git", ["rev-parse", "--verify", ref], { cwd: dir, encoding: "utf8" }).trim();
    if (git("HEAD") !== git("refs/tags/" + tag + "^{commit}")) throw Error("The downloaded release does not match " + tag);
  };
  if (!existsSync(folder)) {
    const stage = mkdtempSync(join(releases, ".build-"));
    try {
      const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: stage, stdio: "inherit" });
      run("git", "clone", "--depth=1", "--branch", tag, (origin ?? await repository()) + ".git", ".");
      checked(stage);
      run("pnpm", "install", "--frozen-lockfile");
      run("pnpm", "--filter", "@creator-toolset/captions", "build");
      run(process.execPath, "--check", "apps/captions/dist/boot.js");
      save(join(stage, "apps/captions/dist/worker-release"), version);
      save(join(stage, "apps/captions/dist/worker-build"), digest(stage));
      renameSync(stage, folder);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  checked(folder);
  if (read(join(app, "dist/worker-release")) !== version || read(join(app, "dist/worker-build")) !== digest(folder)) {
    throw Error("The built worker has changed. Move " + folder + " aside and run setup again.");
  }
  return { app, version };
}

function credentials(path) {
  const { CT_WORKER, CT_DEVICE_TOKEN } = parseEnv(read(path));
  if (!CT_DEVICE_TOKEN) throw Error("Missing worker credentials.");
  return { server: serverOrigin(CT_WORKER), token: CT_DEVICE_TOKEN };
}

async function identity(server, connection) {
  if (connection.server !== server) throw Error("This Linux user is connected to a different server.");
  const res = await request(server + "/api/devices/relay/identity", { headers: { authorization: "Bearer " + connection.token } });
  if (res.status === 401) return null;
  if (!res.ok) throw Error("Could not verify the connected computer.");
  const { id } = await res.json();
  if (!id) throw Error("Missing computer identity.");
  return id;
}

async function pair(server, code, mode) {
  if (!existsSync(machine)) save(machine, crypto.randomUUID());
  const reply = await request(server + "/api/devices/pair", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name: hostname().slice(0, 52) + " (video)", machineId: read(machine).trim() }),
  });
  if (!reply.ok) throw Error("Could not pair. Get a fresh code in Settings → Computers → Add computer → Linux.");
  const { token, device } = await reply.json().catch(() => ({}));
  if (!device?.id || typeof token !== "string" || !/^ctd_[A-Za-z0-9_-]{43}$/.test(token)) throw Error("The server did not return a valid pairing.");
  save(pending, "CT_WORKER=" + server + "\nCT_DEVICE_TOKEN=" + token + "\n# resume " + device.id + " " + mode + "\n");
  return device.id;
}

function installUnits(app) {
  const template = (name) => read(join(app, "scripts", name));
  if (/[\r\n]/.test(app + process.execPath)) throw Error("Use a folder without line breaks.");
  const escape = (s) => s.replaceAll("%", "%%");
  const target = join(units, service);
  // Keep custom paths for working data on existing installations.
  const unit = (existsSync(target) ? read(target) : template(service))
    .replace(/^WorkingDirectory=.*$/m, () => "WorkingDirectory=" + escape(app))
    .replace(/^ExecStart=.*$/m, () => "ExecStart=" + JSON.stringify(escape(process.execPath)) + " dist/boot.js");
  save(target, unit);
  for (const name of [watcher, "ct-library-worker-env.service"]) save(join(units, name), template(name));
}

function activate(mode) {
  if (mode) {
    const dir = join(units, service + ".d");
    mkdirSync(dir, { recursive: true });
    save(join(dir, "30-editor.conf"), "[Service]\nEnvironment=CT_WORKER_KINDS=" + (mode === "editor" ? "library,editor" : "library") + "\n");
  }
  systemctl("daemon-reload");
  systemctl("enable", service, watcher);
  systemctl("restart", service);
  systemctl("start", watcher);
  for (const name of [service, watcher]) {
    systemctl("is-enabled", "--quiet", name);
    systemctl("is-active", "--quiet", name);
  }
}

async function setup([action, address, target, mode, version, ...extra]) {
  if (!target || extra.length || !["pair", "change", "update"].includes(action) ||
      (action === "update" ? mode !== "keep" : !["library", "editor"].includes(mode)) ||
      (action === "change" ? version !== undefined : version !== "latest" && !validRelease(version))) {
    throw Error("Copy the command from Settings → Computers.");
  }
  const server = serverOrigin(address);
  const adding = action === "pair";
  const saved = adding && existsSync(pending) ? pending : env;
  const current = existsSync(saved) ? await identity(server, credentials(saved)) : null;
  if (adding && current && saved !== pending) throw Error("Already connected. Use Set up to change work or update the computer.");
  if (adding && current && !read(pending).endsWith("# resume " + current + " " + mode + "\n")) {
    throw Error("Finish the previous setup with its original work choice before changing work.");
  }
  if (!adding && (!current || current !== target)) throw Error("Wrong computer or expired connection. Check Settings → Computers.");
  systemctl("show", "--property=Version");
  if (action !== "change") {
    for (const command of ["ffmpeg", "ffprobe"]) execFileSync(command, ["-version"], { stdio: "ignore" });
    mkdirSync(units, { recursive: true });
  }
  const release = action === "change" ? null : await build(version);
  // A slow build may outlive the code. A retry reuses the completed build and any unfinished pairing.
  const expected = current ?? await pair(server, target, mode);
  const connection = credentials(adding ? pending : env);
  if (await identity(server, connection) !== expected) throw Error("The connection changed during setup.");
  if (release) installUnits(release.app);
  if (adding) save(env, "CT_WORKER=" + server + "\nCT_DEVICE_TOKEN=" + connection.token + "\n");
  activate(mode === "keep" ? null : mode);
  if (release) {
    const res = await request(server + "/api/devices/relay/worker-release", {
      method: "PUT", headers: { authorization: "Bearer " + connection.token, "content-type": "application/json" },
      body: JSON.stringify({ release: release.version }),
    });
    if (!res.ok) throw Error("Could not report the installed release. Run the setup command again.");
  }
  if (adding) rmSync(pending);
  console.log("Running. Check the work shown in Settings → Computers.");
}

setup(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
