import { afterAll, beforeAll, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The updater against a real git checkout and a stand-in `docker`: what runs "in the app" runs here, with the data
// folder in DATA_DIR, and every build or restart is written to a log.
const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.join(APP, "node_modules", ".tmp", `server-update-test-${process.pid}`);
const origin = path.join(root, "origin");
const site = path.join(root, "site");
const data = path.join(root, "data");
const log = path.join(root, "docker.log");
const script = path.join(site, "apps", "captions", "scripts", "server-update.sh");
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
const change = (name) => (writeFileSync(path.join(origin, name), name), git(origin, "add", "."), git(origin, "commit", "-qm", name), git(origin, "rev-parse", "HEAD"));
const hourNow = String(new Date().getHours());
const run = (env = {}) =>
  spawnSync("sh", [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
      DATA_DIR: data,
      FAKE: root,
      CT_UPDATE_WAIT: "0",
      CT_UPDATE_START_TRIES: "2",
      CT_UPDATE_START_SLEEP: "0",
      TMPDIR: root,
      ...env,
    },
  });
const status = () => JSON.parse(readFileSync(path.join(data, "server-update", "status.json"), "utf8"));
const request = path.join(data, "server-update", "request");
const built = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l === "compose build").length : 0);
const backups = () => (existsSync(path.join(data, "backups")) ? readdirSync(path.join(data, "backups")).sort() : []);

beforeAll(() => {
  mkdirSync(path.join(root, "bin"), { recursive: true });
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  change("a");
  git(root, "clone", "-q", origin, site);
  mkdirSync(path.dirname(script), { recursive: true });
  cpSync(path.join(APP, "scripts", "server-update.sh"), script);
  // `node` is the app's health check:
  // - `idle` (h.answering) fails while $FAKE/busy exists
  // - `up` (h.ok) fails while $FAKE/start-fails matches the checked-out commit in $FAKE/site
  writeFileSync(
    path.join(root, "bin", "docker"),
    `#!/bin/sh
case "$2" in
  build) echo "compose build" >> "$FAKE/docker.log"; [ ! -e "$FAKE/build-fails" ] ;;
  up) echo "compose up" >> "$FAKE/docker.log" ;;
  exec)
    shift 4
    case "$1" in
      node)
        case "$3" in
          *h.ok*)
            echo "health up" >> "$FAKE/docker.log"
            if [ -e "$FAKE/start-fails" ] && [ "$(cat "$FAKE/start-fails")" = "$(git -C "$FAKE/site" rev-parse HEAD)" ]; then
              exit 1
            fi
            exit 0
            ;;
          *) [ ! -e "$FAKE/busy" ] ;;
        esac
        ;;
      *) exec "$@" ;;
    esac
    ;;
esac
`,
  );
  chmodSync(path.join(root, "bin", "docker"), 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const drain = path.join(data, "server-update", "drain");
const busy = path.join(root, "busy");
const startFails = path.join(root, "start-fails");

it("says what is waiting, updates on the button and at night, waits for running work, and leaves a failed build alone", () => {
  run();
  expect(status()).toEqual({ behind: 0, nightly: null, failed: false, waiting: false });

  const b = change("b");
  run();
  expect(status()).toEqual({ behind: 1, nightly: null, failed: false, waiting: false });
  expect(built()).toBe(0); // nobody asked, and no night hour is set
  expect(existsSync(drain)).toBe(false);

  // asked while the server is working: no new job starts, nothing is built or restarted, and the request stays
  writeFileSync(request, "ada");
  writeFileSync(busy, "");
  expect(run().status).toBe(0);
  expect(status()).toEqual({ behind: 1, nightly: null, failed: false, waiting: true });
  expect(existsSync(drain)).toBe(true);
  expect(existsSync(request)).toBe(true);
  expect(built()).toBe(0);

  // the work is done: the next run updates
  rmSync(busy);
  expect(run().status).toBe(0);
  expect(built()).toBe(1);
  expect(readFileSync(log, "utf8")).toContain("compose up");
  expect(existsSync(request)).toBe(false);
  expect(existsSync(drain)).toBe(false);
  expect(status()).toEqual({ behind: 0, nightly: null, failed: false, waiting: false });
  expect(git(site, "config", "--get", "creatortoolset.running")).toBe(b);

  change("c");
  writeFileSync(path.join(root, "build-fails"), "");
  writeFileSync(request, "ada");
  expect(run().status).toBe(1);
  expect(existsSync(request)).toBe(false);
  expect(existsSync(drain)).toBe(false);
  expect(status()).toMatchObject({ behind: 1, failed: true });
  run({ CT_UPDATE_HOUR: hourNow }); // the night does not try the build that failed
  expect(built()).toBe(2);
  expect(existsSync(request)).toBe(false);
  const due = status().nightly - Date.now() / 1000; // the next start of this hour: tomorrow
  expect(due).toBeGreaterThan(22 * 3600);
  expect(due).toBeLessThanOrEqual(24 * 3600);

  rmSync(path.join(root, "build-fails"));
  const d = change("d");
  run({ CT_UPDATE_HOUR: String((Number(hourNow) + 1) % 24) }); // not the hour yet
  expect(built()).toBe(2);
  // the night's update waits for running work like the button's, and still happens once it is done
  writeFileSync(busy, "");
  run({ CT_UPDATE_HOUR: hourNow.padStart(2, "0") });
  expect(built()).toBe(2);
  expect(status()).toMatchObject({ waiting: true });
  rmSync(busy);
  run({ CT_UPDATE_HOUR: String((Number(hourNow) + 1) % 24) }); // past the hour: the night's request is kept
  expect(built()).toBe(3);
  expect(status()).toMatchObject({ behind: 0, failed: false, waiting: false });
  expect(git(site, "config", "--get", "creatortoolset.running")).toBe(d);
}, 15_000);

it("rolls back to the previous commit when the updated container fails its startup health check, keeping the backup", () => {
  const prev = git(site, "config", "--get", "creatortoolset.running");
  const bad = change("e-bad-start");
  writeFileSync(startFails, bad);
  writeFileSync(path.join(data, "server-work.json"), '{"enabled":true}');
  writeFileSync(request, "ada");
  const buildsBefore = built();
  const res = run();
  expect(res.status).toBe(1);
  // built once for the new commit and once for the rollback
  expect(built()).toBe(buildsBefore + 2);
  expect(git(site, "rev-parse", "HEAD")).toBe(prev);
  expect(git(site, "config", "--get", "creatortoolset.running")).toBe(prev);
  expect(git(site, "config", "--get", "creatortoolset.failed")).toBe(bad);
  expect(existsSync(request)).toBe(false);
  expect(existsSync(drain)).toBe(false);
  expect(status()).toMatchObject({ behind: 1, failed: true, waiting: false });
  // pre-update backup was kept intact
  const kept = backups();
  expect(kept.length).toBeGreaterThanOrEqual(1);
  expect(existsSync(path.join(data, "backups", kept.at(-1), "server-work.json"))).toBe(true);

  // a newer healthy commit can still fast-forward cleanly after rollback
  rmSync(startFails);
  const good = change("f-healthy");
  writeFileSync(request, "ada");
  expect(run().status).toBe(0);
  expect(git(site, "rev-parse", "HEAD")).toBe(good);
  expect(git(site, "config", "--get", "creatortoolset.running")).toBe(good);
  expect(status()).toMatchObject({ behind: 0, failed: false, waiting: false });
});

it("keeps at most 5 backups by count and trims oldest beyond BACKUP_MAX_BYTES while always keeping at least the newest 1 backup", () => {
  const backupRoot = path.join(data, "backups");
  rmSync(backupRoot, { recursive: true, force: true });
  mkdirSync(backupRoot, { recursive: true });
  // Seed 6 older backups with 64 KiB each, plus a 64 KiB payload in DATA_DIR for the new backup
  const payload = Buffer.alloc(64 * 1024, "x");
  writeFileSync(path.join(data, "server-work.json"), payload);
  for (const ts of [
    "20250101T000001Z",
    "20250101T000002Z",
    "20250101T000003Z",
    "20250101T000004Z",
    "20250101T000005Z",
    "20250101T000006Z",
  ]) {
    const dir = path.join(backupRoot, ts);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "server-work.json"), payload);
  }

  // Generous byte cap: count cap keeps only the newest 5 (4 seeded + 1 new)
  change("g-count-cap");
  writeFileSync(request, "ada");
  expect(run().status).toBe(0);
  const afterCountCap = backups();
  expect(afterCountCap).toHaveLength(5);
  expect(afterCountCap).not.toContain("20250101T000001Z");
  expect(afterCountCap).not.toContain("20250101T000002Z");
  expect(afterCountCap).toContain("20250101T000006Z");

  // Cap at ~160 KiB: fits the newest 2 backups (~128-144 KiB on disk), trims older ones
  change("h-size-cap");
  writeFileSync(request, "ada");
  expect(run({ BACKUP_MAX_BYTES: String(160 * 1024) }).status).toBe(0);
  const afterSizeCap = backups();
  expect(afterSizeCap).toHaveLength(2);
  expect(afterSizeCap).not.toContain("20250101T000003Z");
  expect(afterSizeCap).not.toContain("20250101T000004Z");
  expect(afterSizeCap).not.toContain("20250101T000005Z");

  // Cap smaller than a single backup (1 byte): must ALWAYS keep the newest 1 backup
  change("i-keep-newest-one");
  writeFileSync(request, "ada");
  expect(run({ BACKUP_MAX_BYTES: "1" }).status).toBe(0);
  const afterTinyCap = backups();
  expect(afterTinyCap).toHaveLength(1);
  expect(existsSync(path.join(backupRoot, afterTinyCap[0], "server-work.json"))).toBe(true);
}, 15_000);

it("persists creatortoolset.running before merging and resets HEAD on first-run build or backup failure", () => {
  // Simulate a fresh install that has never completed an update (creatortoolset.running unset)
  const prev = git(site, "rev-parse", "HEAD");
  git(site, "config", "--unset", "creatortoolset.running");

  // 1. First-run build failure: HEAD resets to prev, running is persisted as prev, behind stays 1
  const badBuild = change("j-first-run-build-fail");
  writeFileSync(path.join(root, "build-fails"), "");
  writeFileSync(request, "ada");
  expect(run().status).toBe(1);
  rmSync(path.join(root, "build-fails"));
  expect(git(site, "rev-parse", "HEAD")).toBe(prev);
  expect(git(site, "config", "--get", "creatortoolset.running")).toBe(prev);
  expect(git(site, "config", "--get", "creatortoolset.failed")).toBe(badBuild);
  expect(status()).toMatchObject({ behind: 1, failed: true, waiting: false });

  // 2. First-run backup failure: unset running again, break backup dir with a regular file so mkdir fails
  git(site, "config", "--unset", "creatortoolset.running");
  const badBackup = change("k-first-run-backup-fail");
  const backupRoot = path.join(data, "backups");
  rmSync(backupRoot, { recursive: true, force: true });
  writeFileSync(backupRoot, "not-a-directory");
  writeFileSync(request, "ada");
  expect(run().status).toBe(1);
  rmSync(backupRoot, { force: true });
  expect(git(site, "rev-parse", "HEAD")).toBe(prev);
  expect(git(site, "config", "--get", "creatortoolset.running")).toBe(prev);
  expect(git(site, "config", "--get", "creatortoolset.failed")).toBe(badBackup);
  expect(status()).toMatchObject({ behind: 2, failed: true, waiting: false });
});

it("reads BACKUP_MAX_BYTES, CT_UPDATE_START_TRIES, and CT_UPDATE_START_SLEEP from .env safely while host env overrides .env", () => {
  const envFile = path.join(site, "apps", "captions", ".env");
  const backupRoot = path.join(data, "backups");
  const pwnMarker = path.join(root, "env-executed");
  const healthChecks = () =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l === "health up").length : 0;
  const runUnset = (extraEnv = {}) => {
    const cleanEnv = {
      ...process.env,
      PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
      DATA_DIR: data,
      FAKE: root,
      CT_UPDATE_WAIT: "0",
      TMPDIR: root,
      ...extraEnv,
    };
    if (!("BACKUP_MAX_BYTES" in extraEnv)) delete cleanEnv.BACKUP_MAX_BYTES;
    if (!("CT_UPDATE_START_TRIES" in extraEnv)) delete cleanEnv.CT_UPDATE_START_TRIES;
    if (!("CT_UPDATE_START_SLEEP" in extraEnv)) delete cleanEnv.CT_UPDATE_START_SLEEP;
    return spawnSync("sh", [script], { encoding: "utf8", env: cleanEnv });
  };

  try {
    // Seed 3 backups (~64 KiB each) + 64 KiB payload in DATA_DIR
    rmSync(backupRoot, { recursive: true, force: true });
    mkdirSync(backupRoot, { recursive: true });
    const payload = Buffer.alloc(64 * 1024, "x");
    writeFileSync(path.join(data, "server-work.json"), payload);
    for (const ts of ["20250201T000001Z", "20250201T000002Z", "20250201T000003Z"]) {
      const dir = path.join(backupRoot, ts);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "server-work.json"), payload);
    }

    // Write .env with quoted/exported values plus a shell-command-substitution line that must NEVER execute
    writeFileSync(
      envFile,
      [
        "# comment line",
        `BACKUP_MAX_BYTES="${160 * 1024}"`,
        "export CT_UPDATE_START_TRIES = 4",
        "CT_UPDATE_START_SLEEP='0'",
        `UNRELATED=$(touch "${pwnMarker}")`,
      ].join("\n"),
    );

    // 1. With host env unset, .env controls BACKUP_MAX_BYTES (trims to 2 backups) and CT_UPDATE_START_TRIES (4 tries before rollback + 1 rollback ok)
    const badEnvStart = change("l-dotenv-values");
    writeFileSync(startFails, badEnvStart);
    writeFileSync(request, "ada");
    const checksBefore = healthChecks();
    expect(runUnset().status).toBe(1);
    expect(existsSync(pwnMarker)).toBe(false);
    // 4 failed tries for the new build + 1 passing check after rollback = 5 health checks
    expect(healthChecks() - checksBefore).toBe(5);
    expect(backups()).toHaveLength(2);

    // 2. Unquoted .env lines with inline # comments are stripped and parsed properly
    writeFileSync(
      envFile,
      [
        `BACKUP_MAX_BYTES=${160 * 1024} # 160 KiB`,
        "CT_UPDATE_START_TRIES=3 # three tries before rollback",
        "CT_UPDATE_START_SLEEP=0 # no delay",
      ].join("\n"),
    );
    // Re-seed 3 backups so trimming to 2 proves BACKUP_MAX_BYTES with inline comment took effect
    rmSync(backupRoot, { recursive: true, force: true });
    mkdirSync(backupRoot, { recursive: true });
    for (const ts of ["20250201T000001Z", "20250201T000002Z", "20250201T000003Z"]) {
      const dir = path.join(backupRoot, ts);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "server-work.json"), payload);
    }
    const badInlineComment = change("l2-dotenv-inline-comments");
    writeFileSync(startFails, badInlineComment);
    writeFileSync(request, "ada");
    const checksBeforeInline = healthChecks();
    expect(runUnset().status).toBe(1);
    // 3 failed tries for the new build + 1 passing check after rollback = 4 health checks
    expect(healthChecks() - checksBeforeInline).toBe(4);
    expect(backups()).toHaveLength(2);

    // 3. Double-quoted and single-quoted .env values with trailing inline # comments are parsed cleanly
    writeFileSync(
      envFile,
      [
        `BACKUP_MAX_BYTES="${160 * 1024}" # 160 KiB double-quoted`,
        `CT_UPDATE_START_TRIES='3' # three tries single-quoted`,
        `CT_UPDATE_START_SLEEP="0" # no delay`,
      ].join("\n"),
    );
    rmSync(backupRoot, { recursive: true, force: true });
    mkdirSync(backupRoot, { recursive: true });
    for (const ts of ["20250201T000001Z", "20250201T000002Z", "20250201T000003Z"]) {
      const dir = path.join(backupRoot, ts);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "server-work.json"), payload);
    }
    const badQuotedInline = change("l3-dotenv-quoted-inline-comments");
    writeFileSync(startFails, badQuotedInline);
    writeFileSync(request, "ada");
    const checksBeforeQuotedInline = healthChecks();
    expect(runUnset().status).toBe(1);
    // 3 failed tries for the new build + 1 passing check after rollback = 4 health checks
    expect(healthChecks() - checksBeforeQuotedInline).toBe(4);
    expect(backups()).toHaveLength(2);

    // 4. Explicit host env overrides .env (BACKUP_MAX_BYTES=1 keeps only 1 backup; CT_UPDATE_START_TRIES=2 runs only 2 failed tries + 1 rollback ok)
    const badOverride = change("m-env-overrides-dotenv");
    writeFileSync(startFails, badOverride);
    writeFileSync(request, "ada");
    const checksBeforeOverride = healthChecks();
    expect(runUnset({ BACKUP_MAX_BYTES: "1", CT_UPDATE_START_TRIES: "2", CT_UPDATE_START_SLEEP: "0" }).status).toBe(1);
    expect(healthChecks() - checksBeforeOverride).toBe(3);
    expect(backups()).toHaveLength(1);
  } finally {
    rmSync(envFile, { force: true });
    rmSync(startFails, { force: true });
    rmSync(pwnMarker, { force: true });
  }
}, 15_000);
