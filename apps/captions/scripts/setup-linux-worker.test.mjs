import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { changeLinuxWork, linuxCommand, updateLinuxWorker } from "../src/components/settings/linux-setup";

const server = "https://studio.example.com";
const id = "dev_video";
const pair = (code = "one", role = "library") => linuxCommand(server, code, role, "1.2.3");
const change = (role) => changeLinuxWork(role, server, id);
const update = updateLinuxWorker(server, id, "1.3.0");

// Run the exact copied command. Only the release source, network and service manager are simulated.
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "worker 100%-"));
  const file = (name) => join(home, name);
  const read = (name) => readFileSync(file(name), "utf8");
  const write = (name, text = "") => writeFileSync(file(name), text);
  const bin = (name, body) => writeFileSync(file(name), "#!/bin/sh\nset -e\n" + body, { mode: 0o755 });
  mkdirSync(file("templates"));
  for (const name of ["ct-library-worker.service", "ct-library-worker-env.service", "ct-library-worker-env.path"]) {
    copyFileSync(join(import.meta.dirname, name), file("templates/" + name));
  }
  copyFileSync(join(import.meta.dirname, "../public/helper/setup-linux-worker.mjs"), file("setup-linux-worker.mjs"));
  bin("curl", `
    [ ! -e "$HOME/down" ] || exit 22
    [ "$2" = "https://studio.example.com/helper/setup-linux-worker.mjs" ]
    cp "$HOME/setup-linux-worker.mjs" "$4"`);
  bin("git", `
    if [ "$1" = clone ]; then
      echo "$4" >> "$HOME/tags"
      mkdir -p apps/captions/scripts
      cp "$HOME/templates/"* apps/captions/scripts/
    elif [ "$1" = rev-parse ]; then
      if [ "$3" = HEAD ] && [ -e "$HOME/bad-tag" ]; then echo other; else echo match; fi
    else exit 1; fi`);
  bin("pnpm", 'mkdir -p apps/captions/dist; echo "console.log(1)" > apps/captions/dist/boot.js');
  for (const program of ["ffmpeg", "ffprobe"]) bin(program, "exit 0");
  bin("systemctl", `
    echo "$@" >> "$HOME/actions"
    [ ! -e "$HOME/fail-$2" ] || exit 1`);
  write("network.mjs", `
    import { appendFileSync, existsSync } from "node:fs";
    const base = process.env.HOME + "/";
    globalThis.fetch = async (url, opts) => {
      if (url.endsWith("/landing/github")) return Response.redirect("https://github.com/tinyacrobatics/creatortoolset");
      if (url.endsWith("/releases/latest")) return Response.redirect("https://github.com/tinyacrobatics/creatortoolset/releases/tag/v1.2.3");
      if (!url.startsWith("https://studio.example.com/api/devices/")) throw Error("Wrong origin");
      if (url.endsWith("/pair")) {
        const body = JSON.parse(opts.body);
        appendFileSync(base + "pairs", body.machineId + "\\n");
        if (body.code === "expired") return new Response("", { status: 400 });
        return Response.json({ token: "ctd_" + body.code[0].repeat(43), device: { id: "dev_video" } });
      }
      if (!opts.headers.authorization.startsWith("Bearer ctd_")) throw Error("Missing token");
      if (url.endsWith("/identity")) {
        if (existsSync(base + "revoked") && opts.headers.authorization.endsWith("o")) return new Response("", {status: 401});
        return Response.json({id: "dev_video"});
      }
      if (url.endsWith("/worker-release")) {
        appendFileSync(base + "versions", JSON.parse(opts.body).release + "\\n");
        return Response.json({ok:true});
      }
      throw Error("Unexpected request");
    };
  `);
  function run(command, success = true) {
    const r = spawnSync("/bin/sh", ["-c", command], {
      cwd: home, encoding: "utf8", env: {
        HOME: home, TMPDIR: home, PATH: home + ":" + process.env.PATH,
        NODE_OPTIONS: '--import="' + pathToFileURL(file("network.mjs")).href + '"',
      },
    });
    expect(r.stdout + r.stderr).not.toContain("ctd_");
    expect(r.status === 0, r.stderr).toBe(success);
    return r;
  }
  const unit = ".config/systemd/user/ct-library-worker.service";
  const env = ".config/ct-library-worker.env";
  return {
    read, write, run, file, env, unit,
    remove: (name) => rmSync(file(name)),
    mode: () => read(unit + ".d/30-editor.conf"),
  };
}

it("builds the selected release, checks both services and preserves work and credentials across upgrades", () => {
  const f = fixture();
  f.run(pair());
  expect(f.read("tags")).toBe("v1.2.3\n");
  expect(f.read(f.unit)).toContain("v1.2.3/apps/captions");
  expect(f.read(f.unit)).toContain("100%%");
  expect(f.read("actions")).toContain("--user is-enabled --quiet ct-library-worker.service");
  expect(f.read("actions")).toContain("--user is-active --quiet ct-library-worker-env.path");
  expect(statSync(f.file(f.env)).mode & 0o777).toBe(0o600);
  const credentials = f.read(f.env);
  expect(f.mode()).toContain("=library\n");
  f.run(change("editor"));
  expect(f.mode()).toContain("=library,editor\n");
  f.run(update);
  expect(f.read(f.unit)).toContain("v1.3.0/apps/captions");
  expect(f.read("versions")).toBe("1.2.3\n1.3.0\n");
  expect(f.mode()).toContain("=library,editor\n");
  expect(f.read(f.env)).toBe(credentials);
  f.run(change("library"));
  expect(f.mode()).toContain("=library\n");
});

it("refuses the wrong computer or server before changing the service or installing a release", () => {
  const f = fixture();
  f.run(pair());
  const actions = f.read("actions");
  f.run(changeLinuxWork("editor", server, "dev_other"), false);
  f.run(updateLinuxWorker(server, "dev_other", "1.3.0"), false);
  f.write(f.env, f.read(f.env).replace("studio.example.com", "other.example.com"));
  f.run(change("editor"), false);
  expect(f.read("actions")).toBe(actions);
  expect(f.mode()).toContain("=library\n");
  expect(f.read("tags")).toBe("v1.2.3\n");
});

it("keeps the active build and pairing when the release does not match", () => {
  const f = fixture();
  f.run(pair());
  const service = f.read(f.unit);
  f.write("bad-tag");
  f.run(update, false);
  expect(f.read(f.unit)).toBe(service);
  expect(f.read("versions")).toBe("1.2.3\n");
});

it("never activates an edited copy of a cached public build", () => {
  const f = fixture();
  f.run(pair());
  f.write(".local/share/creator-toolset-worker/v1.2.3/apps/captions/dist/boot.js", "changed");
  const actions = f.read("actions");
  f.run(updateLinuxWorker(server, id, "1.2.3"), false);
  expect(f.read("actions").slice(actions.length)).not.toContain("restart");
});

it("reconnects after removal using the same machine id and replaces a refused token only on success", () => {
  const f = fixture();
  f.run(pair());
  const first = f.read(f.env);
  f.run(pair("second"), false);
  f.write("revoked");
  f.run(pair("expired"), false);
  expect(f.read(f.env)).toBe(first);
  f.run(pair("second"));
  expect(f.read(f.env)).not.toBe(first);
  const ids = f.read("pairs").trim().split("\n");
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(1);
  expect(f.read("tags")).toBe("v1.2.3\n");
});

it.each(["enable", "is-active"])("resumes after %s fails without consuming another code", (step) => {
  const f = fixture();
  f.write("fail-" + step);
  f.run(pair(), false);
  expect(existsSync(f.file("versions"))).toBe(false);
  f.remove("fail-" + step);
  f.run(pair("new", "editor"), false);
  f.run(pair());
  expect(f.read("pairs").trim().split("\n")).toHaveLength(1);
  expect(f.read("actions").match(/--user enable /g)).toHaveLength(2);
  expect(f.read("versions")).toBe("1.2.3\n");
});

it("propagates failed downloads for both installers and quotes shell arguments", () => {
  const f = fixture();
  f.write("down");
  for (const cmd of [pair(), change("editor"), linuxCommand(server, "speech")]) expect(f.run(cmd, false).status).toBe(22);
  expect(existsSync(f.file("actions"))).toBe(false);
  expect(linuxCommand(server, "a'b")).toContain("'a'\\''b'");
});
