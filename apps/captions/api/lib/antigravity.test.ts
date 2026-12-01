import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGY_RELEASES, agyEnv, agyInstalled, agyModelIdsFromSession, agyModels, agyModelsCached, agySignedIn, clearAgyModelsCache, installAgy, removeAgy, type AgyRelease } from "./antigravity";
import { plainError } from "./local-ai";

const zip = Buffer.from("pretend zip");
const release: AgyRelease = {
  version: "9.9.9",
  url: "https://example.invalid/agy.zip",
  sha256: createHash("sha256").update(zip).digest("hex"),
  bytes: zip.length,
  files: [
    { name: "agy_acp_server.par", bytes: 3 },
    { name: "localharness_external", bytes: 2 },
  ],
};
const root = () => mkdtempSync(path.join(os.tmpdir(), "agy-"));
const answer = (body: Buffer, headers: Record<string, string> = {}) =>
  (async () => new Response(new Uint8Array(body), { headers: { "content-length": String(body.length), ...headers } })) as unknown as typeof fetch;
/** what Google's zip holds, or what `files` says */
const unpack = (files: Record<string, string> = { "agy_acp_server.par": "abc", localharness_external: "de" }) => async (_zip: string, into: string) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(into, name), text);
};
const deps = { release, fetch: answer(zip), extract: unpack(), check: async () => null, freeBytes: () => 1e12 };

describe("Antigravity install", () => {
  it("pins Google's release for each platform it publishes", () => {
    expect(Object.keys(AGY_RELEASES).sort()).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);
    for (const r of Object.values(AGY_RELEASES)) {
      expect(r.url).toMatch(/^https:\/\/dl\.google\.com\/agy-extensions\/releases\/.+\.zip$/);
      expect(r.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(r.files).toHaveLength(2);
    }
  });

  it("downloads, checks, unpacks and puts the release in place, replacing the one before", async () => {
    const dir = root();
    expect(agyInstalled(dir)).toBeNull();
    expect(await installAgy(dir, deps)).toBeNull();
    expect(agyInstalled(dir)).toEqual({ exe: path.join(dir, "runtime", "agy_acp_server.par"), harness: path.join(dir, "runtime", "localharness_external"), version: "9.9.9" });
    // an update is the same install; nothing is left beside it
    expect(await installAgy(dir, { ...deps, release: { ...release, version: "9.9.10" } })).toBeNull();
    expect(agyInstalled(dir)?.version).toBe("9.9.10");
    expect(readdirSync(dir)).toEqual(["runtime"]);
    removeAgy(dir);
    expect(agyInstalled(dir)).toBeNull();
  });

  it("installs nothing from a download that isn't Google's release", async () => {
    const dir = root();
    const other = Buffer.from("something else");
    expect((await installAgy(dir, { ...deps, fetch: answer(other) }))?.message).toBe("Could not download Antigravity. Check the internet connection, then try again.");
    expect((await installAgy(dir, { ...deps, fetch: answer(Buffer.from("pretend zap")) }))?.message).toBe("The Antigravity download didn't match Google's release, so nothing was installed. Try again.");
    expect((await installAgy(dir, { ...deps, extract: unpack({ "agy_acp_server.par": "abc", localharness_external: "de", "extra.sh": "x" }) }))?.message).toMatch(/other files than Google's release/);
    expect((await installAgy(dir, { ...deps, extract: unpack({ "agy_acp_server.par": "abcd", localharness_external: "de" }) }))?.message).toMatch(/other files than Google's release/);
    expect((await installAgy(dir, { ...deps, check: async () => "it named itself zed" }))?.message).toBe("Antigravity was downloaded but didn't start on this computer. Try again.");
    expect(agyInstalled(dir)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("says how much space it needs before it downloads", async () => {
    let asked = false;
    const fetch = (async () => ((asked = true), new Response(""))) as unknown as typeof globalThis.fetch;
    expect((await installAgy(root(), { ...deps, fetch, freeBytes: () => 10 }))?.message).toMatch(/^Antigravity needs 25\d MB free/);
    expect(asked).toBe(false);
  });
});

describe("Antigravity sign-in and launch", () => {
  it("is signed in once the profile holds its token", () => {
    const dir = root();
    expect(agySignedIn(dir)).toBe(false);
    mkdirSync(path.join(dir, "profile", "antigravity-acp"), { recursive: true });
    writeFileSync(path.join(dir, "profile", "antigravity-acp", "acp_token.json"), "{}");
    expect(agySignedIn(dir)).toBe(true);
  });

  it("runs with its own profile and harness, no API keys, and a browser only when asked", () => {
    process.env.GEMINI_API_KEY = "x";
    const env = agyEnv({ harness: "/h/localharness_external" }, "/p", "true");
    delete process.env.GEMINI_API_KEY;
    expect(env).toMatchObject({ GEMINI_HOME: "/p", ANTIGRAVITY_HARNESS_PATH: "/h/localharness_external", AGY_ACP_FORCE_FILE_STORAGE: "1", BROWSER: "true" });
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(agyEnv({ harness: "/h" }, "/p").BROWSER).toBeUndefined();
  });

  it("says its errors plainly", () => {
    expect(plainError("session/new: Authentication required")).toEqual({ state: "signin", message: "Not signed in yet." });
    expect(plainError("Antigravity is not installed on this Mac. Install it in Settings → Providers")).toEqual({ state: "missing", message: "Antigravity isn't installed on this computer yet." });
    expect(plainError("Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED").message).toBe("Your Google account's Antigravity quota is used up for now. Try again later.");
  });
});

// release.json is what the Mac app reads (Antigravity.swift): its shape is kept
it("writes release.json as the Mac app reads it", async () => {
  const dir = root();
  await installAgy(dir, deps);
  expect(JSON.parse(readFileSync(path.join(dir, "runtime", "release.json"), "utf8"))).toEqual({ version: "9.9.9", files: release.files });
  expect(existsSync(path.join(dir, "runtime", "agy_acp_server.par"))).toBe(true);
});

describe("Antigravity live model discovery", () => {
  it("extracts model ids from flat configOptions, grouped configOptions, and legacy availableModels", () => {
    expect(
      agyModelIdsFromSession({
        configOptions: [
          {
            id: "model",
            category: "model",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
              { value: "gemini-4-neon", name: "Duplicate" },
            ],
          },
        ],
      }),
    ).toEqual(["gemini-4-neon", "gemini-4-carbon"]);

    expect(
      agyModelIdsFromSession({
        configOptions: [
          {
            id: "model",
            options: [{ group: "Latest", options: [{ value: "gemini-4-hydrogen" }, { value: "gemini-4-neon" }] }],
          },
        ],
      }),
    ).toEqual(["gemini-4-hydrogen", "gemini-4-neon"]);

    expect(agyModelIdsFromSession({ models: { availableModels: [{ modelId: "legacy-1" }, { modelId: "legacy-2" }] } })).toEqual(["legacy-1", "legacy-2"]);
  });

  it("probes ACP session/new for live models, caches on disk, and invalidates when acp_token.json changes", async () => {
    const dir = root();
    const rtDir = path.join(dir, "runtime");
    const profDir = path.join(dir, "profile", "antigravity-acp");
    mkdirSync(rtDir, { recursive: true });
    mkdirSync(profDir, { recursive: true });

    const countFile = path.join(dir, "calls.txt");
    const script = `#!/usr/bin/env node
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n");
const tok = JSON.parse(fs.readFileSync(process.env.GEMINI_HOME + "/antigravity-acp/acp_token.json", "utf8"));
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }) + "\\n");
  else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1", configOptions: [{ id: "model", category: "model", options: tok.models.map((v) => ({ value: v })) }] } }) + "\\n");
});
`;
    const exe = path.join(rtDir, "agy_acp_server.par");
    const harness = path.join(rtDir, "localharness_external");
    writeFileSync(exe, script);
    chmodSync(exe, 0o755);
    writeFileSync(harness, "ok");
    chmodSync(harness, 0o755);
    writeFileSync(
      path.join(rtDir, "release.json"),
      JSON.stringify({ version: "1.4.5", files: [{ name: "agy_acp_server.par", bytes: Buffer.byteLength(script) }, { name: "localharness_external", bytes: 2 }] }),
    );

    // signed out -> empty
    expect(await agyModels(dir)).toEqual([]);

    // sign in with account A -> probes once and caches
    const tokFile = path.join(profDir, "acp_token.json");
    writeFileSync(tokFile, JSON.stringify({ models: ["gemini-4-neon", "gemini-4-carbon"] }));
    expect(await agyModels(dir)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(agyModelsCached(dir)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(await agyModels(dir)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);

    // new sign-in token (different mtime) -> invalidates cache and re-probes
    writeFileSync(tokFile, JSON.stringify({ models: ["gemini-4-hydrogen"] }));
    const later = new Date(Date.now() + 5000);
    utimesSync(tokFile, later, later);
    expect(agyModelsCached(dir)).toEqual([]);
    expect(await agyModels(dir)).toEqual(["gemini-4-hydrogen"]);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);

    // another process updates acp_token.json and models.json on disk -> memory cache refreshes from disk without probing
    writeFileSync(tokFile, JSON.stringify({ models: ["gemini-4-from-mac"] }));
    const evenLater = new Date(Date.now() + 10_000);
    utimesSync(tokFile, evenLater, evenLater);
    const newMtime = statSync(tokFile).mtimeMs;
    writeFileSync(path.join(dir, "models.json"), JSON.stringify({ version: "1.4.5", tokenMtime: newMtime, at: Date.now(), models: ["gemini-4-from-mac"] }));
    expect(agyModelsCached(dir)).toEqual(["gemini-4-from-mac"]);
    expect(await agyModels(dir)).toEqual(["gemini-4-from-mac"]);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);

    clearAgyModelsCache(dir);
    expect(existsSync(path.join(dir, "models.json"))).toBe(false);
  });

  it("fails fast on a broken custom binary and backs off repeated probes", async () => {
    const dir = root();
    const rtDir = path.join(dir, "runtime");
    const profDir = path.join(dir, "profile", "antigravity-acp");
    mkdirSync(rtDir, { recursive: true });
    mkdirSync(profDir, { recursive: true });
    writeFileSync(path.join(profDir, "acp_token.json"), "{}");

    const countFile = path.join(dir, "fail-calls.txt");
    const failing = path.join(rtDir, "bad-agy");
    writeFileSync(failing, `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(countFile)}, "1\\n"); process.exit(1);\n`);
    chmodSync(failing, 0o755);
    writeFileSync(path.join(rtDir, "localharness_external"), "ok");

    const started = Date.now();
    expect(await agyModels(dir, failing, { timeoutMs: 5_000 })).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_000);
    // second call hits backoff without respawning
    expect(await agyModels(dir, failing, { timeoutMs: 5_000 })).toEqual([]);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);

    // non-executable custom binary fails fast on spawn error instead of waiting for timeout
    const nonExec = path.join(rtDir, "no-exec");
    writeFileSync(nonExec, "not-a-program");
    chmodSync(nonExec, 0o644);
    const t0 = Date.now();
    expect(await agyModels(dir, nonExec, { timeoutMs: 10_000 })).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});
