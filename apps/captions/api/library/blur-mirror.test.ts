import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// A blurred copy is its original's footage (blur-mirror.ts): its analysis runs on the original, and the copy takes it.
const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "blur-mirror-"));
process.env.DATA_DIR = dir;
const { libraryDb } = await import("./db");
const { enqueueJob, finishJob, claimJob } = await import("./jobs");
const { mirrorBlurred } = await import("./blur-mirror");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const d = libraryDb();
d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_b', 'local', 'Blur', 'local', '{}', 0)").run();
// a clip with its original (v1, filmed) and Face Blur's render of it (v2, current)
d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('ast', 'lib_b', 'video', 'C0001', 'v2', 'local', 1)").run();
const version = d.prepare(
  "INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, full_sha256, blurred_of, state, created_by, created_at) VALUES (?, 'ast', ?, ?, 1000, ?, ?, ?, 'ready', 'local', 1)",
);
version.run("v1", 1, "mac:v1", "mac:q1", "sha-orig", null);
version.run("v2", 2, "mac:v2", "mac:q2", "sha-blur", "sha-orig");
const jobOf = (v: string, kind: string) => d.prepare("SELECT state FROM jobs WHERE version_id = ? AND kind = ?").get(v, kind) as { state: string } | undefined;

describe("a blurred copy and its original", () => {
  it("takes what the original has: nothing is queued for the copy, and its job reads done", () => {
    d.prepare("INSERT INTO transcripts (version_id, provider, language, text, segments, created_at) VALUES ('v1', 'deepgram', 'en', 'Hello there', '[]', 1)").run();
    d.prepare("INSERT INTO search_segments (version_id, seg, text) VALUES ('v1', 0, 'Hello there')").run();
    d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES ('v1', 'ai', 'A cartwheel on the lawn.', 'claude', 1)").run();
    enqueueJob(d, "lib_b", "v2", "transcribe", "local");
    enqueueJob(d, "lib_b", "v2", "describe", "local");
    // nothing runs for the copy: its job reads done with the original's result, so no sweep sees it missing
    expect(jobOf("v2", "transcribe")?.state).toBe("done");
    expect(jobOf("v1", "transcribe")?.state).toBe("done");
    expect(d.prepare("SELECT text FROM transcripts WHERE version_id = 'v2'").get()).toEqual({ text: "Hello there" });
    expect(d.prepare("SELECT text FROM search_segments WHERE version_id = 'v2'").get()).toEqual({ text: "Hello there" });
    expect(d.prepare("SELECT text FROM descriptions WHERE version_id = 'v2'").get()).toEqual({ text: "A cartwheel on the lawn." });
  });

  it("what the original has not made yet runs on the original once, and lands on the copy when done", () => {
    enqueueJob(d, "lib_b", "v2", "look", "local");
    expect(jobOf("v2", "look")).toBeUndefined();
    expect(jobOf("v1", "look")?.state).toBe("queued");
    const j = claimJob(d, 300, Date.now(), "jobs", ["look"])!;
    expect(j.version_id).toBe("v1");
    d.prepare("INSERT INTO stretches (version_id, seg, a, b, motion, text, source, created_at) VALUES ('v1', 0, 0, 2, 0.1, 'Spins', 'ai', 1)").run();
    finishJob(d, j.id, true, undefined, undefined, "jobs", j.claim_id);
    expect(d.prepare("SELECT text FROM stretches WHERE version_id = 'v2'").get()).toEqual({ text: "Spins" });
  });

  it("a result made again on the original replaces the copy's made one, never what the person wrote", () => {
    d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES ('v2', 'user', 'My words', NULL, 2)").run();
    d.prepare("UPDATE descriptions SET text = 'A cartwheel, then a bow.' WHERE version_id = 'v1' AND source = 'ai'").run();
    enqueueJob(d, "lib_b", "v2", "describe", "local", true);
    const j = claimJob(d, 300, Date.now(), "jobs", ["describe"])!;
    expect(j.version_id).toBe("v1");
    finishJob(d, j.id, true, undefined, undefined, "jobs", j.claim_id);
    expect(d.prepare("SELECT source, text FROM descriptions WHERE version_id = 'v2' ORDER BY source").all()).toEqual([
      { source: "ai", text: "A cartwheel, then a bow." },
      { source: "user", text: "My words" },
    ]);
  });

  it("a card picture still queued on the original ends once its copy plays: nothing may be cut of it, and nobody would see it", () => {
    // queued with no account (a backfill's failed row, tried again): no computer may take it, so it waited for good
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES ('lib_b', 'v1', 'thumb', 'queued', NULL)").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES ('lib_b', 'v2', 'thumb', 'queued', 'local')").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES ('lib_b', 'v1', 'fingerprint', 'queued', 'local')").run();
    mirrorBlurred(d);
    expect(jobOf("v1", "thumb")?.state).toBe("stopped");
    // the copy's own picture and the analysis that runs on the original are untouched
    expect(jobOf("v2", "thumb")?.state).toBe("queued");
    expect(jobOf("v1", "fingerprint")?.state).toBe("queued");
    d.prepare("DELETE FROM jobs WHERE kind IN ('thumb', 'fingerprint')").run();
  });

  it("the minute's pass brings what lands without a job (a timeline)", () => {
    d.prepare("INSERT INTO timelines (version_id, events, level, model, at) VALUES ('v1', '[]', 'standard', 'gemini', 1)").run();
    expect(mirrorBlurred(d)).toBe(1);
    expect(d.prepare("SELECT model FROM timelines WHERE version_id = 'v2'").get()).toEqual({ model: "gemini" });
  });

  it("re-mirroring embeddings, pictures, and fingerprints invalidates in-memory indexes and stamps monotonic timestamps", async () => {
    const { mirrorTo } = await import("./blur-mirror");
    const { vectorStore } = await import("./vector-store");
    const { similarTo } = await import("./similar");
    const bytes = (xs: number[]) => {
      const f = Float32Array.from(xs);
      return new Uint8Array(f.buffer);
    };

    // Initial analysis on v1 -> mirrored to v2
    d.prepare("DELETE FROM embeddings WHERE version_id IN ('v1', 'v2')").run();
    d.prepare("DELETE FROM pictures WHERE version_id IN ('v1', 'v2')").run();
    d.prepare("DELETE FROM derivatives WHERE version_id IN ('v1', 'v2') AND kind = 'fingerprint'").run();
    d.prepare("INSERT INTO embeddings (version_id, chunk, start_s, model, dims, vec) VALUES ('v1', 0, 0, 'm-emb', 4, ?)").run(bytes([1, 0, 0, 0]));
    d.prepare("INSERT INTO pictures (version_id, seg, start_s, model, vec) VALUES ('v1', 0, 0, 'm-pic', ?)").run(bytes([1, 0, 0, 0]));
    d.prepare("INSERT INTO derivatives (version_id, kind, inline, bytes) VALUES ('v1', 'fingerprint', ?, 30)").run(JSON.stringify({ phash: ["1111111111111111"] }));

    mirrorTo(d, "v1", "v2", true, 5000);
    const store = vectorStore(d);
    expect(store.searchTop(d, "embeddings", "lib_b", Float32Array.from([1, 0, 0, 0]), { model: "m-emb", top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v2"]);
    expect(store.searchTop(d, "pictures", "lib_b", Float32Array.from([1, 0, 0, 0]), { model: "m-pic", top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v2"]);
    expect(similarTo("local", ["1111111111111111"]).matches.map((m) => m.versionId)).toEqual(["v2"]);

    const firstDescAt = (d.prepare("SELECT created_at FROM descriptions WHERE version_id = 'v2' AND source = 'ai'").get() as { created_at: number }).created_at;
    const firstDoneAt = (d.prepare("SELECT done_at FROM jobs WHERE version_id = 'v2' AND kind = 'fingerprint'").get() as { done_at: number }).done_at;

    // Re-run analysis on v1 with same row counts/lengths and re-mirror with an equal timestamp (5000): monotonic bump + cache eviction
    d.prepare("UPDATE embeddings SET vec = ? WHERE version_id = 'v1'").run(bytes([0, 1, 0, 0]));
    d.prepare("UPDATE pictures SET vec = ? WHERE version_id = 'v1'").run(bytes([0, 1, 0, 0]));
    d.prepare("UPDATE derivatives SET inline = ? WHERE version_id = 'v1' AND kind = 'fingerprint'").run(JSON.stringify({ phash: ["eeeeeeeeeeeeeeee"] }));

    mirrorTo(d, "v1", "v2", true, 5000);

    expect(store.searchTop(d, "embeddings", "lib_b", Float32Array.from([1, 0, 0, 0]), { model: "m-emb", top: 5, floor: 0.5 })).toEqual([]);
    expect(store.searchTop(d, "embeddings", "lib_b", Float32Array.from([0, 1, 0, 0]), { model: "m-emb", top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v2"]);
    expect(store.searchTop(d, "pictures", "lib_b", Float32Array.from([0, 1, 0, 0]), { model: "m-pic", top: 5, floor: 0.5 }).map((r) => r.version_id)).toEqual(["v2"]);
    expect(similarTo("local", ["1111111111111111"]).matches).toEqual([]);
    expect(similarTo("local", ["eeeeeeeeeeeeeeee"]).matches.map((m) => m.versionId)).toEqual(["v2"]);

    const secondDescAt = (d.prepare("SELECT created_at FROM descriptions WHERE version_id = 'v2' AND source = 'ai'").get() as { created_at: number }).created_at;
    const secondDoneAt = (d.prepare("SELECT done_at FROM jobs WHERE version_id = 'v2' AND kind = 'fingerprint'").get() as { done_at: number }).done_at;
    expect(secondDescAt).toBeGreaterThan(firstDescAt);
    expect(secondDoneAt).toBeGreaterThan(firstDoneAt);
  });
});
