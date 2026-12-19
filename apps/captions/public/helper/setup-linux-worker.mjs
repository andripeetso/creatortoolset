// Run from the public source folder. Settings → Computers supplies the arguments.
// With no pairing code, change only the work this computer takes. Keep its token and paths.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";

const config = join(homedir(), ".config");
const units = join(config, "systemd/user");
const service = "ct-library-worker.service";
const env = join(config, "ct-library-worker.env");
const override = join(units, service + ".d", "30-editor.conf");
const systemctl = (...args) => execFileSync("systemctl", ["--user", ...args], { stdio: "inherit" });

function serverOrigin(address) {
  const url = new URL(address);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw Error("Use HTTPS for a remote server.");
  if (url.username || url.password || url.pathname !== "/" || url.hash || url.search) throw Error("Use just the server address.");
  return url.origin;
}

async function install(address, code) {
  const server = serverOrigin(address);
  const app = resolve("apps/captions");
  if (existsSync(env) || existsSync(join(units, service))) {
    throw Error("Already installed. To change work, run the command from Set up without a server address or code.");
  }
  if (!existsSync(join(app, "dist/boot.js"))) throw Error("Build Creator Toolset first. See Settings → Computers → Add computer → Linux.");
  for (const command of ["ffmpeg", "ffprobe"]) execFileSync(command, ["-version"], { stdio: "ignore" });
  systemctl("show", "--property=Version");
  const template = (name) => readFileSync(join(app, "scripts", name), "utf8");
  const path = (s) => {
    if (/[\r\n]/.test(s)) throw Error("Use a folder without line breaks.");
    return s.replaceAll("%", "%%");
  };
  const unit = template(service)
    .replace(/^WorkingDirectory=.*$/m, () => "WorkingDirectory=" + path(app))
    .replace(/^ExecStart=.*$/m, () => "ExecStart=" + JSON.stringify(path(process.execPath)) + " dist/boot.js");
  const watcher = ["ct-library-worker-env.path", "ct-library-worker-env.service"].map((name) => [name, template(name)]);
  mkdirSync(units, { recursive: true });
  const reply = await fetch(server + "/api/devices/pair", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name: hostname().slice(0, 52) + " (video)", machineId: crypto.randomUUID() }),
  });
  if (!reply.ok) throw Error("Could not pair. Get a fresh code in Settings → Computers → Add computer → Linux.");
  const { token } = await reply.json().catch(() => ({}));
  if (typeof token !== "string" || !/^ctd_[A-Za-z0-9_-]{43}$/.test(token)) throw Error("The server did not return a valid pairing.");
  writeFileSync(env, "CT_WORKER=" + server + "\nCT_DEVICE_TOKEN=" + token + "\n", { mode: 0o600, flag: "wx" });
  writeFileSync(join(units, service), unit, { flag: "wx" });
  for (const [name, contents] of watcher) writeFileSync(join(units, name), contents);
}

async function setup([mode, address, code, ...extra]) {
  if (!["library", "editor"].includes(mode) || !!address !== !!code || extra.length) {
    throw Error("Usage: setup-linux-worker.mjs library|editor [server code]");
  }
  if (address) await install(address, code);
  else if (!existsSync(env) || !existsSync(join(units, service))) throw Error("First add this computer in Settings → Computers → Add computer → Linux.");
  const settings = "[Service]\nEnvironment=CT_WORKER_KINDS=" + (mode === "editor" ? "library,editor" : "library") + "\n";
  mkdirSync(join(units, service + ".d"), { recursive: true });
  writeFileSync(override, settings);
  systemctl("daemon-reload");
  if (address) systemctl("enable", "--now", service, "ct-library-worker-env.path");
  else systemctl("restart", service);
  console.log("Check the work shown in Settings → Computers once this computer comes online.");
}

setup(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
