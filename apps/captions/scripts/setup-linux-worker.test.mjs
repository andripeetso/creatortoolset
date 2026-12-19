import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { changeLinuxWork, linuxCommand } from "../src/components/settings/linux-setup";

const server = "https://studio.example.com";
const token = "ctd_" + "x".repeat(43);

// Exercise the command from Settings in a clean home, with no real service manager or network.
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "linux-work-"));
  const cwd = join(home, "source 100%");
  const app = join(cwd, "apps/captions");
  const units = join(home, ".config/systemd/user");
  const unit = join(units, "ct-library-worker.service");
  const credentials = join(home, ".config/ct-library-worker.env");
  mkdirSync(join(app, "scripts"), { recursive: true });
  mkdirSync(join(app, "dist"));
  writeFileSync(join(app, "dist/boot.js"), "");
  for (const file of ["ct-library-worker.service", "ct-library-worker-env.service", "ct-library-worker-env.path"]) {
    copyFileSync(join(import.meta.dirname, file), join(app, "scripts", file));
  }
  copyFileSync(join(import.meta.dirname, "../public/helper/setup-linux-worker.mjs"), join(home, "setup-linux-worker.mjs"));
  writeFileSync(join(home, "curl"), '#!/bin/sh\n[ "$2" = "https://studio.example.com/helper/setup-linux-worker.mjs" ] && cat "$HOME/setup-linux-worker.mjs"\n', { mode: 0o755 });
  for (const program of ["ffmpeg", "ffprobe", "systemctl"]) {
    writeFileSync(join(home, program), '#!/bin/sh\necho "$@" >> "$HOME/actions"\n', { mode: 0o755 });
  }
  writeFileSync(join(home, "pair.mjs"), `
    import { appendFileSync } from "node:fs";
    globalThis.fetch = async (url, opts) => {
      appendFileSync(process.env.HOME + "/pair", JSON.stringify({ url, ...JSON.parse(opts.body) }));
      if (JSON.parse(opts.body).code === "expired") return new Response("", { status: 400 });
      return Response.json({token: "ctd_" + "x".repeat(43)});
    };
  `);
  function run(command, status = 0) {
    const result = spawnSync("/bin/sh", ["-c", command], {
      cwd, encoding: "utf8", env: { HOME: home, PATH: home + ":" + process.env.PATH, NODE_OPTIONS: '--import="' + join(home, "pair.mjs") + '"' },
    });
    expect(result.stdout + result.stderr).not.toContain(token);
    expect(result.status, result.stderr).toBe(status);
  }
  const read = (file) => readFileSync(file, "utf8");
  return { run, app, credentials, unit, read, pair: join(home, "pair"), settings: () => read(unit + ".d/30-editor.conf"), actions: () => read(join(home, "actions")) };
}

it("pairs once, enables both units and changes the reported work without replacing the service or credentials", () => {
  const f = fixture();
  f.run(linuxCommand(server, "one-time", "library"));
  expect(JSON.parse(f.read(f.pair))).toMatchObject({ code: "one-time", url: server + "/api/devices/pair", machineId: expect.any(String) });
  expect(statSync(f.credentials).mode & 0o777).toBe(0o600);
  const credentials = f.read(f.credentials);
  expect(credentials).toBe("CT_WORKER=" + server + "\nCT_DEVICE_TOKEN=" + token + "\n");
  const unit = f.read(f.unit);
  expect(unit).toContain("WorkingDirectory=" + f.app.replaceAll("%", "%%"));
  expect(unit).toContain(JSON.stringify(process.execPath) + " dist/boot.js");
  expect(f.actions()).toContain("--user enable --now ct-library-worker.service ct-library-worker-env.path");
  expect(f.settings()).toBe("[Service]\nEnvironment=CT_WORKER_KINDS=library\n");
  f.run(changeLinuxWork("editor", server));
  expect(f.settings()).toBe("[Service]\nEnvironment=CT_WORKER_KINDS=library,editor\n");
  expect(f.actions()).toContain("--user daemon-reload\n--user restart ct-library-worker.service");
  f.run(changeLinuxWork("library", server));
  expect(f.settings()).toBe("[Service]\nEnvironment=CT_WORKER_KINDS=library\n");
  f.run(linuxCommand(server, "another", "editor"), 1);
  expect(f.read(f.unit)).toBe(unit);
  expect(f.read(f.credentials)).toBe(credentials);
  expect(JSON.parse(f.read(f.pair)).code).toBe("one-time");
});

it("leaves a failed pairing ready to retry and never sends a code to an insecure remote URL", () => {
  const f = fixture();
  f.run(changeLinuxWork("editor", server), 1);
  f.run(changeLinuxWork("editor", server) + " http://studio.example.com code", 1);
  expect(existsSync(f.pair)).toBe(false);
  f.run(linuxCommand(server, "expired", "editor"), 1);
  expect(existsSync(f.credentials)).toBe(false);
  expect(existsSync(f.unit)).toBe(false);
  f.run(linuxCommand(server, "new", "editor"));
  expect(f.settings()).toContain("CT_WORKER_KINDS=library,editor");
});

it("keeps the default speech installer and quotes the shell arguments", () => {
  expect(linuxCommand(server + "/", "123")).toBe("curl -fsSL 'https://studio.example.com/helper/install.sh' | sh -s -- 'https://studio.example.com' '123'");
  expect(linuxCommand(server, "a'b", "library")).toContain("'a'\\''b'");
});
