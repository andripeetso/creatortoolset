import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthVars } from "../auth";
import { ffmpegCommand } from "../ffmpeg-runtime";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-similar-"));
process.env.DATA_DIR = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { libraryDb } = await import("./db");
const { phashPerSecond } = await import("./fingerprint");
const { similar, similarTo } = await import("./similar");
const { libraryApp } = await import("./routes");

const ff = (args: string[]) => execFileSync(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "pipe" });
const clip = path.join(dir, "clip.mp4");
const copy = path.join(dir, "copy.mp4");
const other = path.join(dir, "other.mp4");

/** A ready video in lib_a with its fingerprint (or none yet). */
function add(id: string, title: string, phash?: string[]) {
  const d = libraryDb();
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_a', 'video', ?, ?, 'owner-a', 0)").run(id, title, `v-${id}`);
  d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, ?, 'ready', 'owner-a', 0)").run(`v-${id}`, id, id);
  if (phash) d.prepare("INSERT INTO derivatives (version_id, kind, inline) VALUES (?, 'fingerprint', ?)").run(`v-${id}`, JSON.stringify({ phash }));
}

beforeAll(async () => {
  libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES ('lib_a', 'owner-a', 'A', 'local', 0)").run();
  // three seconds each, made here: nothing large is committed
  ff(["-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip]);
  ff(["-i", clip, "-vf", "scale=160:120", "-c:v", "libx264", "-crf", "38", "-pix_fmt", "yuv420p", copy]); // re-encoded, smaller
  ff(["-f", "lavfi", "-i", "mandelbrot=size=320x240:rate=10", "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", other]);
  add("clip", "Tiny Acrobatics roll", await phashPerSecond(clip));
  add("copy", "Roll, re-exported", await phashPerSecond(copy));
  add("other", "Something else", await phashPerSecond(other));
  add("fresh", "Not fingerprinted yet");
});

describe("similar", () => {
  it("finds a re-encoded copy and not another video", () => {
    const r = similar("owner-a", "v-clip")!;
    expect(r.matches.map((m) => m.assetId)).toEqual(["copy"]);
    expect(r.matches[0]!.overlap).toBe(1);
    expect(r.checked).toBe(2); // copy and other; not the clip itself
    // one without a fingerprint is skipped and never queued: a search starts no work
    expect(libraryDb().prepare("SELECT state FROM jobs WHERE version_id = 'v-fresh' AND kind = 'fingerprint'").get()).toBeUndefined();
  });

  it("answers nothing outside the caller's workspace", async () => {
    expect(similar("owner-b", "v-clip")).toBeNull();
    const app = new Hono<{ Variables: AuthVars }>();
    app.use("*", async (c, next) => {
      c.set("user", { username: c.req.header("x-user")!, role: "user", cloud: false, off: [] });
      await next();
    });
    app.route("/", libraryApp);
    expect((await app.request("/versions/v-clip/similar", { headers: { "x-user": "owner-b" } })).status).toBe(404);
    expect(((await (await app.request("/versions/v-clip/similar", { headers: { "x-user": "owner-a" } })).json()) as { matches: unknown[] }).matches).toHaveLength(1);
    expect(similarTo("owner-b", ["0000000000000000"]).matches).toEqual([]);
  });

  it("checks a file that is not in the library against it", async () => {
    const r = similarTo("owner-a", await phashPerSecond(copy));
    expect(r.matches.map((m) => m.assetId).sort()).toEqual(["clip", "copy"]);
  });

  it("PhashIndex matches brute-force overlapOf with 100% recall including boundary Hamming distances d=10 and d=11", async () => {
    const { PhashIndex, overlapOf } = await import("./similar");

    let s = 20260711;
    const rand = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 0x100000000;
    };
    const hex64 = (hi: number, lo: number) => `${(hi >>> 0).toString(16).padStart(8, "0")}${(lo >>> 0).toString(16).padStart(8, "0")}`;
    const randHash = () => hex64(Math.floor(rand() * 0x100000000), Math.floor(rand() * 0x100000000));
    const flipBits = (h: string, bitPositions: number[]) => {
      let hi = parseInt(h.slice(0, 8), 16) >>> 0;
      let lo = parseInt(h.slice(8, 16), 16) >>> 0;
      for (const pos of bitPositions) {
        if (pos < 32) lo = (lo ^ (1 << pos)) >>> 0;
        else hi = (hi ^ (1 << (pos - 32))) >>> 0;
      }
      return hex64(hi, lo);
    };

    const idx = new PhashIndex();
    const corpus: { versionId: string; assetId: string; phashes: string[] }[] = [];

    // Seed random clips + targeted boundary-distance clips (d=10 spread across all 6 bands vs d=11)
    const anchor = "a5a5a5a55a5a5a5a";
    // Spread 10 bit flips across the 6 bands (2,2,2,2,1,1 = 10 -> worst-case pigeonhole boundary!)
    const d10WorstCase = flipBits(anchor, [0, 1, 11, 12, 22, 23, 32, 33, 43, 54]);
    // Spread 11 bit flips (2,2,2,2,2,1 = 11 -> must NOT match since MAX_BITS = 10)
    const d11Miss = flipBits(anchor, [0, 1, 11, 12, 22, 23, 32, 33, 43, 44, 54]);

    corpus.push({ versionId: "v-d10", assetId: "a-d10", phashes: [d10WorstCase] });
    corpus.push({ versionId: "v-d11", assetId: "a-d11", phashes: [d11Miss] });

    for (let i = 0; i < 60; i++) {
      const phashes = Array.from({ length: 4 }, () => randHash());
      if (i % 10 === 0) {
        // Flip 6 random distinct bits from anchor so it matches
        const picked = new Set<number>();
        while (picked.size < 6) picked.add(Math.floor(rand() * 64));
        phashes[1] = flipBits(anchor, [...picked]);
      }
      corpus.push({ versionId: `v-r-${i}`, assetId: `a-r-${i}`, phashes });
    }

    for (let i = 0; i < corpus.length; i++) {
      const c = corpus[i]!;
      idx.upsert({ versionId: c.versionId, assetId: c.assetId, libraryId: "lib_a", title: c.assetId, fRowid: i + 1, inlineLen: 10 }, c.phashes);
    }

    const queries = [
      [anchor],
      [anchor, randHash(), randHash()],
      [d10WorstCase, d11Miss, randHash()],
    ];

    for (const q of queries) {
      const got = idx.query(q);
      const expected = corpus
        .map((c) => ({ versionId: c.versionId, assetId: c.assetId, overlap: overlapOf(q, c.phashes) }))
        .filter((r) => r.overlap >= 0.3)
        .sort((a, b) => b.overlap - a.overlap || a.versionId.localeCompare(b.versionId));

      expect(got.matches.map((m) => m.versionId).sort()).toEqual(expected.slice(0, 10).map((e) => e.versionId).sort());
      for (const m of got.matches) {
        const exp = expected.find((e) => e.versionId === m.versionId)!;
        expect(m.overlap).toBeCloseTo(exp.overlap, 4);
      }
    }

    // Explicitly assert d=10 hits and d=11 misses for [anchor]
    const anchorHits = idx.query([anchor]).matches.map((m) => m.versionId);
    expect(anchorHits).toContain("v-d10");
    expect(anchorHits).not.toContain("v-d11");

    // Incremental remove updates index immediately
    idx.remove("v-d10");
    expect(idx.query([anchor]).matches.map((m) => m.versionId)).not.toContain("v-d10");
  });

  it("picks up newly fingerprinted and deleted versions incrementally", () => {
    const hash = "0123456789abcdef";
    expect(similarTo("owner-a", [hash]).matches).toEqual([]);

    add("inc1", "Incremental Tiny Acrobatics clip", [hash]);
    expect(similarTo("owner-a", [hash]).matches.map((m) => m.assetId)).toEqual(["inc1"]);

    // Updating the derivative inline updates the cached workspace index
    const otherHash = "fedcba9876543210";
    libraryDb().prepare("INSERT OR REPLACE INTO derivatives (version_id, kind, inline) VALUES ('v-inc1', 'fingerprint', ?)").run(
      JSON.stringify({ phash: [otherHash] }),
    );
    expect(similarTo("owner-a", [hash]).matches).toEqual([]);
    expect(similarTo("owner-a", [otherHash]).matches.map((m) => m.assetId)).toEqual(["inc1"]);

    // Trashing removes it from results
    libraryDb().prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'inc1'").run();
    expect(similarTo("owner-a", [otherHash]).matches).toEqual([]);
  });

  it("refreshes PhashIndex on DELETE + INSERT reusing MAX(rowid) with identical JSON length and across SQLite connections", async () => {
    const { openLibraryDb } = await import("./db");
    const d = libraryDb();
    const h1 = "1234567890abcdef";
    const h2 = "fedcba0987654321";
    const h3 = "aaaa5555aaaa5555";
    add("rowid_tail", "Tiny Acrobatics balance hold", [h1]);

    const r1 = (d.prepare("SELECT rowid, length(inline) AS len FROM derivatives WHERE version_id = 'v-rowid_tail' AND kind = 'fingerprint'").get() as { rowid: number; len: number });
    expect(similarTo("owner-a", [h1]).matches.map((m) => m.assetId)).toEqual(["rowid_tail"]);

    // DELETE + INSERT on the newest row reuses exact MAX(rowid) and identical inline JSON byte length
    d.prepare("DELETE FROM derivatives WHERE version_id = 'v-rowid_tail' AND kind = 'fingerprint'").run();
    d.prepare("INSERT INTO derivatives (version_id, kind, inline) VALUES ('v-rowid_tail', 'fingerprint', ?)").run(JSON.stringify({ phash: [h2] }));
    const r2 = (d.prepare("SELECT rowid, length(inline) AS len FROM derivatives WHERE version_id = 'v-rowid_tail' AND kind = 'fingerprint'").get() as { rowid: number; len: number });
    expect(r2).toEqual(r1);

    expect(similarTo("owner-a", [h1]).matches).toEqual([]);
    expect(similarTo("owner-a", [h2]).matches.map((m) => m.assetId)).toEqual(["rowid_tail"]);

    // Separate SQLite connection modifying the fingerprint bumps PRAGMA data_version and refreshes cached index
    const external = openLibraryDb(path.join(dir, "library", "library.db"));
    try {
      external.prepare("UPDATE derivatives SET inline = ? WHERE version_id = 'v-rowid_tail' AND kind = 'fingerprint'").run(JSON.stringify({ phash: [h3] }));
    } finally {
      external.close();
    }
    expect(similarTo("owner-a", [h2]).matches).toEqual([]);
    expect(similarTo("owner-a", [h3]).matches.map((m) => m.assetId)).toEqual(["rowid_tail"]);
  });
});

