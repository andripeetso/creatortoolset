import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "library-worker-"));
process.env.DATA_DIR = dir;
const { libraryDb } = await import("./db");
const { claimJob, enqueueJob, finishJob, prepareFirst, takingClips } = await import("./jobs");
const { LANES, nextJob, tick } = await import("./worker");
const { blobs } = await import("./db");
const { ffmpegSlot } = await import("./media/run");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const d = libraryDb();
for (const lib of ["lib_a", "lib_b"]) d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES (?, 'local', 'L', 'local', '{"proxy":true}', 1)`).run(lib);
const lane = (name: string) => LANES.find((l) => l.name === name)!.kinds;
/** What a lane runs next, as "version kind", and runs it (done at once). */
const next = (name: string, now = Date.now()) => {
  const id = nextJob(d, now, lane(name));
  if (id === null) return null;
  const job = claimJob(d, 300, now, "jobs", lane(name), id)!;
  finishJob(d, job.id, true, undefined, undefined, "jobs", job.claim_id);
  return `${job.version_id} ${job.kind}`;
};

const { writeVoicePrefs } = await import("../lib/speech");
beforeEach(() => {
  d.prepare("DELETE FROM jobs").run();
  takingClips.clear();
});

// a transcript whose speech model is not downloaded yet: the stand-in for transcribeVersion says so (lib/device-transcribe.ts)
import { vi } from "vitest";
const stuck = vi.hoisted(() => ({ model: false }));
// a strip's JPEG, set by a test (the files here are not media): null = the real makeSprite
const madeSprite = vi.hoisted(() => ({ jpeg: null as Buffer | null, calls: 0 }));
vi.mock("./media/sprite", async (real) => {
  const m = await real<typeof import("./media/sprite")>();
  return {
    ...m,
    makeSprite: (src: string, out: string, duration: number, turn?: number) => {
      madeSprite.calls++;
      return madeSprite.jpeg ? import("node:fs/promises").then((f) => f.writeFile(out, madeSprite.jpeg!)) : m.makeSprite(src, out, duration, turn);
    },
  };
});
const madeThumb = vi.hoisted(() => ({ jpeg: null as Buffer | null, calls: 0 }));
vi.mock("./media/thumb", async (real) => {
  const m = await real<typeof import("./media/thumb")>();
  return {
    ...m,
    makeThumb: (...args: Parameters<typeof m.makeThumb>) => {
      madeThumb.calls++;
      return madeThumb.jpeg ? import("node:fs/promises").then((f) => f.writeFile(args[1], madeThumb.jpeg!)) : m.makeThumb(...args);
    },
  };
});
/** The smallest JPEG header with a size (pictures.ts jpegSize reads its frame marker). */
const jpegOf = (w: number, h: number) => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);

// a probe's answer, set by a test (the files here are not media): null = the real ffprobe
const probed = vi.hoisted(() => ({ value: null as import("./media/probe").ProbeSummary | null }));
vi.mock("./media/probe", async (real) => {
  const m = await real<typeof import("./media/probe")>();
  return { ...m, probe: (f: string) => (probed.value ? Promise.resolve(probed.value) : m.probe(f)) };
});
// the files a transcript was made from, when a test asks (`heard.on`): then nothing is transcribed
const heard = vi.hoisted(() => ({ on: false, files: [] as string[] }));
vi.mock("./transcribe", async (real) => {
  const m = await real<typeof import("./transcribe")>();
  const { ModelNotReady } = await import("../lib/device-transcribe");
  return {
    ...m,
    transcribeVersion: (...a: Parameters<typeof m.transcribeVersion>) =>
      heard.on ? (async () => void heard.files.push(typeof a[2] === "string" ? a[2] : await a[2]()))() : stuck.model ? Promise.reject(new ModelNotReady("not downloaded")) : m.transcribeVersion(...a),
  };
});
const aiHooks = vi.hoisted(() => ({
  describe: null as ((versionId: string) => Promise<void>) | null,
  look: null as ((versionId: string) => Promise<void>) | null,
}));
vi.mock("./describe", async (real) => {
  const m = await real<typeof import("./describe")>();
  return {
    ...m,
    describeVersion: (...a: Parameters<typeof m.describeVersion>) => (aiHooks.describe ? aiHooks.describe(a[1]) : m.describeVersion(...a)),
    describeSlot: (...a: Parameters<typeof m.describeSlot>) => (aiHooks.describe ? () => {} : m.describeSlot(...a)),
  };
});
vi.mock("./shots", async (real) => {
  const m = await real<typeof import("./shots")>();
  return {
    ...m,
    lookVersion: (...a: Parameters<typeof m.lookVersion>) => (aiHooks.look ? aiHooks.look(a[1]) : m.lookVersion(...a)),
    needLookRoute: (...a: Parameters<typeof m.needLookRoute>) => {
      if (!aiHooks.look) (m.needLookRoute as (actor: string | null) => void)(...a);
    },
    lookAllowed: (...a: Parameters<typeof m.lookAllowed>) => (aiHooks.look ? Promise.resolve(true) : m.lookAllowed(...a)),
  };
});

describe("a transcript of a clip with a proxy", () => {
  it("is made from its proxy's sound, as every reader that only measures a clip, also when the original is here", async () => {
    const { tick: run } = await import("./worker");
    const { blobs: store } = await import("./db");
    const { readFileSync, writeFileSync: write } = await import("node:fs");
    const put = async (key: string, text: string) => {
      const f = path.join(dir, `${text}.bin`);
      write(f, text);
      await store.put(key, f);
    };
    for (const id of ["v_px", "v_or"]) {
      d.prepare(`INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_a', 'video', ?, ?, 'local', 1)`).run(`a_${id}`, id, id);
      d.prepare(
        `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
         VALUES (?, ?, 1, ?, 1, ?, '{"duration":5,"vcodec":"h264","acodec":"aac"}', 'ready', 'local', 1)`,
      ).run(id, `a_${id}`, `k/${id}`, id);
      await put(`k/${id}-proxy.mp4`, `${id} proxy`);
      d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, 'proxy', ?, 1)").run(id, `k/${id}-proxy.mp4`);
    }
    await put("k/v_or", "v_or original"); // v_px's original was never put here: it stays on the user's computer
    heard.on = true;
    try {
      for (const id of ["v_px", "v_or"]) {
        enqueueJob(d, "lib_a", id, "transcribe", "local");
        expect(await run(Date.now(), LANES.find((l) => l.name === "transcripts")!.kinds)).toBe(true);
      }
      expect(heard.files.map((f) => readFileSync(f, "utf-8"))).toEqual(["v_px proxy", "v_or proxy"]);
      expect(d.prepare("SELECT version_id, state FROM jobs WHERE kind = 'transcribe' ORDER BY version_id").all()).toEqual([
        { version_id: "v_or", state: "done" },
        { version_id: "v_px", state: "done" },
      ]);
    } finally {
      heard.on = false;
    }
  });
});

describe("a transcript whose speech model did not download", () => {
  it("waits a minute and tries again, saying why, without spending an attempt or failing its clip", async () => {
    // its own imports: it is picked onto other branches by itself
    const { MODEL_WAITS, tick: run } = await import("./worker");
    const { blobs: store } = await import("./db");
    const { writeFileSync: write } = await import("node:fs");
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_m', 'lib_a', 'video', 'm', 'v_m', 'local', 1)").run();
    d.prepare(
      `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
       VALUES ('v_m', 'a_m', 1, 'k/v_m', 1, 'v_m', '{"duration":5,"vcodec":"h264","acodec":"aac"}', 'processing', 'local', 1)`,
    ).run();
    const f = path.join(dir, "v_m.bin");
    write(f, "sound");
    await store.put("k/v_m", f);
    enqueueJob(d, "lib_a", "v_m", "transcribe", "local");
    stuck.model = true;
    try {
      const before = Date.now();
      expect(await run(before, LANES.find((l) => l.name === "transcripts")!.kinds)).toBe(true);
      const j = d.prepare("SELECT state, attempts, run_after, error FROM jobs WHERE version_id = 'v_m'").get() as { state: string; attempts: number; run_after: number; error: string };
      expect(j).toMatchObject({ state: "queued", attempts: 0, error: MODEL_WAITS });
      expect(j.run_after).toBeGreaterThanOrEqual(before + 60_000);
      expect(d.prepare("SELECT state FROM asset_versions WHERE id = 'v_m'").get()).toEqual({ state: "processing" });
    } finally {
      stuck.model = false;
    }
  });
});

describe("the order clips are prepared in", () => {
  it("skips a trashed clip's jobs, which hold nothing back, and runs them once it is restored", () => {
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at) VALUES ('a_t', 'lib_a', 'video', 't', 'v_t', 'local', 1, 1)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('v_t', 'a_t', 1, 'k/v_t', 1, 'v_t', 'processing', 'local', 1)").run();
    for (const k of ["thumb", "transcribe"]) enqueueJob(d, "lib_a", "v_t", k, "local");
    enqueueJob(d, "lib_a", "v_live", "transcribe", "local");
    expect(next("pictures")).toBeNull();
    expect(next("transcripts")).toBe("v_live transcribe"); // the trashed clip's picture does not hold the library back
    expect(next("transcripts")).toBeNull();
    d.prepare("UPDATE assets SET trashed_at = NULL WHERE id = 'a_t'").run();
    expect([next("pictures"), next("transcripts")]).toEqual(["v_t thumb", "v_t transcribe"]);
  });

  it("every clip's picture first, then the slow steps; in a lane, all lighter copies before the duplicate checks", () => {
    // v1 came in and was probed, v2 and v3 came in after: their probes and v1's picture are still to do
    for (const k of ["proxy", "fingerprint", "transcribe", "thumb"]) enqueueJob(d, "lib_a", "v1", k, "local");
    enqueueJob(d, "lib_a", "v2", "probe", "local");
    enqueueJob(d, "lib_a", "v3", "probe", "local");
    expect(nextJob(d, Date.now(), lane("transcripts"))).toBeNull(); // no transcript while a picture can run
    expect([next("pictures"), next("pictures"), next("pictures")]).toEqual(["v2 probe", "v3 probe", "v1 thumb"]);
    for (const v of ["v2", "v3"]) for (const k of ["proxy", "fingerprint"]) enqueueJob(d, "lib_a", v, k, "local");
    expect(next("transcripts")).toBe("v1 transcribe");
    expect([1, 2, 3, 4, 5, 6].map(() => next("files"))).toEqual(["v1 proxy", "v2 proxy", "v3 proxy", "v1 fingerprint", "v2 fingerprint", "v3 fingerprint"]);
  });

  it("a video's strip of frames after every picture and lighter copy, before the duplicate checks", () => {
    for (const v of ["v1", "v2"]) for (const k of ["fingerprint", "sprite", "proxy"]) enqueueJob(d, "lib_a", v, k, "local");
    enqueueJob(d, "lib_a", "v3", "thumb", "local");
    expect(next("files")).toBeNull(); // the library's picture first
    expect(next("pictures")).toBe("v3 thumb");
    expect([1, 2, 3, 4, 5].map(() => next("files"))).toEqual(["v1 proxy", "v2 proxy", "v1 sprite", "v2 sprite", "v1 fingerprint"]);
  });

  it("slow steps wait while the library's folders hand clips over, and a picture waiting for its retry holds nothing back", () => {
    enqueueJob(d, "lib_a", "v1", "proxy", "local");
    takingClips.add("lib_a");
    expect(next("files")).toBeNull();
    takingClips.delete("lib_a");
    enqueueJob(d, "lib_a", "v2", "thumb", "local");
    d.prepare("UPDATE jobs SET run_after = ? WHERE kind = 'thumb'").run(Date.now() + 60_000); // failed once, tries again in a minute
    expect(next("files")).toBe("v1 proxy");
  });

  it("one library's pictures hold back only its own slow steps", () => {
    enqueueJob(d, "lib_a", "a1", "thumb", "local");
    enqueueJob(d, "lib_b", "b1", "transcribe", "local");
    enqueueJob(d, "lib_a", "a2", "transcribe", "local");
    expect(next("transcripts")).toBe("b1 transcribe");
    expect(next("transcripts")).toBeNull();
  });

  it("a clip the person opens: its picture before the other pictures, its slow steps only after every picture", () => {
    for (const v of ["v1", "v2"]) enqueueJob(d, "lib_a", v, "proxy", "local");
    for (const v of ["v3", "v4"]) enqueueJob(d, "lib_a", v, "thumb", "local");
    enqueueJob(d, "lib_a", "v2", "wave", "local");
    enqueueJob(d, "lib_a", "v2", "transcribe", "local");
    prepareFirst("v2");
    expect(next("transcripts")).toBeNull(); // its transcript waits for the pictures like any other
    expect([1, 2, 3].map(() => next("pictures"))).toEqual(["v2 wave", "v3 thumb", "v4 thumb"]);
    expect([1, 2].map(() => next("files"))).toEqual(["v2 proxy", "v1 proxy"]);
    expect(next("transcripts")).toBe("v2 transcribe");
  });

  it("a description waits, unclaimed, while its clip's transcript is to come", () => {
    enqueueJob(d, "lib_a", "v1", "transcribe", "local");
    enqueueJob(d, "lib_a", "v1", "describe", "local");
    expect(next("ai")).toBeNull();
    next("transcripts");
    expect(next("ai")).toBe("v1 describe");
  });
});

describe("a step is running only while it really runs", () => {
  /** A clip with a sound track whose source blob is there (its bytes are not a real video: ffmpeg fails on them). */
  const clip = async (v: string) => {
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_a', 'video', ?, ?, 'local', 1)").run(`a_${v}`, v, v);
    d.prepare(
      `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
       VALUES (?, ?, 1, ?, 1, ?, '{"duration":5,"vcodec":"h264","acodec":"aac"}', 'processing', 'local', 1)`,
    ).run(v, `a_${v}`, `k/${v}`, v);
    const f = path.join(dir, `${v}.bin`);
    writeFileSync(f, "not a video");
    await blobs.put(`k/${v}`, f);
    enqueueJob(d, "lib_a", v, "transcribe", "local");
  };
  const running = () => (d.prepare("SELECT version_id AS v FROM jobs WHERE state = 'running' ORDER BY version_id").all() as { v: string }[]).map((r) => r.v);

  it("this computer claims one search entry at a time too", async () => {
    const prevConc = process.env.FFMPEG_CONCURRENCY;
    process.env.FFMPEG_CONCURRENCY = "1";
    process.env.CT_LOCAL = "1";
    delete process.env.OPENAI_API_KEY;
    const net = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new TypeError("no network in tests"))) as typeof fetch; // the search model is never fetched here
    let free!: () => void;
    const held = ffmpegSlot(() => new Promise<void>((r) => (free = r))); // the line every heavy job runs in is busy
    try {
      for (const v of ["e1", "e2"]) {
        d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_a', 'video', ?, ?, 'local', 1)").run(
          `a_${v}`,
          `Tiny Acrobatics handstand on the beach at sunset ${v}`,
          v,
        );
        d.prepare(
          `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
           VALUES (?, ?, 1, ?, 1, ?, '{"duration":5,"vcodec":"h264"}', 'ready', 'local', 1)`,
        ).run(v, `a_${v}`, `k/${v}`, v);
        enqueueJob(d, "lib_a", v, "embed", "local");
      }
      const lane = LANES.find((l) => l.name === "ai")!.kinds;
      const ticks = [tick(Date.now(), lane), tick(Date.now(), lane)];
      expect(await Promise.race([ticks[1], new Promise((r) => setTimeout(() => r("waiting"), 300))])).toBe(false);
      expect(running()).toEqual(["e1"]);
      free();
      await Promise.all([...ticks, held]);
    } finally {
      free?.();
      globalThis.fetch = net;
      delete process.env.CT_LOCAL;
      if (prevConc === undefined) delete process.env.FFMPEG_CONCURRENCY;
      else process.env.FFMPEG_CONCURRENCY = prevConc;
    }
  });

  it("this computer claims one transcript at a time; a key's service takes several at once", async () => {
    const prevConc = process.env.FFMPEG_CONCURRENCY;
    process.env.FFMPEG_CONCURRENCY = "1";
    process.env.CT_LOCAL = "1";
    let free!: () => void;
    const held = ffmpegSlot(() => new Promise<void>((r) => (free = r))); // a picture holds ffmpeg: the transcripts wait inside their run
    try {
      for (const v of ["t1", "t2", "t3"]) await clip(v);
      const lane = LANES.find((l) => l.name === "transcripts")!.kinds;
      const onDevice = [tick(Date.now(), lane), tick(Date.now(), lane), tick(Date.now(), lane)];
      expect(await Promise.race([Promise.all(onDevice.slice(1)), new Promise((r) => setTimeout(() => r("waiting"), 500))])).toEqual([false, false]);
      expect(running()).toEqual(["t1"]); // the other two wait, queued: their cards say nothing yet
      // a key, picked for transcripts (until then this computer writes them: lib/speech.ts)
      process.env.DEEPGRAM_API_KEY = "test-key";
      writeVoicePrefs("local", { stt: { per: { transcripts: { engine: "deepgram" } } } });
      const onKey = [tick(Date.now(), lane), tick(Date.now(), lane)];
      await new Promise((r) => setTimeout(r, 50));
      expect(running()).toEqual(["t1", "t2", "t3"]);
      free();
      await Promise.all([...onDevice, ...onKey, held]);
    } finally {
      free?.();
      writeVoicePrefs("local", { stt: { per: { transcripts: null } } });
      delete process.env.CT_LOCAL;
      delete process.env.DEEPGRAM_API_KEY;
      if (prevConc === undefined) delete process.env.FFMPEG_CONCURRENCY;
      else process.env.FFMPEG_CONCURRENCY = prevConc;
    }
  });

  it("an on-device job at the head of its lane does not block another account's key-based job behind it", async () => {
    const { saveMyKey } = await import("../my-keys");
    const { createUser } = await import("../users");
    const prevConc = process.env.FFMPEG_CONCURRENCY;
    let free!: () => void;
    let held: Promise<void> | undefined;
    try {
      process.env.FFMPEG_CONCURRENCY = "1";
      process.env.CT_LOCAL = "1";
      delete process.env.DEEPGRAM_API_KEY;
      createUser("keyed-acct", "secret-pw");
      saveMyKey("keyed-acct", "DEEPGRAM_API_KEY", "dg-user-key");
      writeVoicePrefs("keyed-acct", { stt: { per: { transcripts: { engine: "deepgram" } } } }); // their key, picked
      held = ffmpegSlot(() => new Promise<void>((r) => (free = r)));
      await clip("q1"); // local (on-device)
      await clip("q2"); // local (on-device, head of lane while q1 runs)
      // third job belongs to another account with its own key
      d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('a_q3', 'lib_a', 'video', 'q3', 'q3', 'keyed-acct', 1)").run();
      d.prepare(
        `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
         VALUES ('q3', 'a_q3', 1, 'k/q3', 1, 'q3', '{"duration":5,"vcodec":"h264","acodec":"aac"}', 'processing', 'keyed-acct', 1)`,
      ).run();
      const f = path.join(dir, "q3.bin");
      writeFileSync(f, "not a video");
      await blobs.put("k/q3", f);
      enqueueJob(d, "lib_a", "q3", "transcribe", "keyed-acct");

      const lane = LANES.find((l) => l.name === "transcripts")!.kinds;
      const t1 = tick(Date.now(), lane); // claims q1 (on-device)
      const t2 = tick(Date.now(), lane); // skips q2 (on-device) and claims q3 (keyed-acct)
      const t3 = tick(Date.now(), lane); // only q2 left (on-device): returns false
      expect(await Promise.race([t3, new Promise((r) => setTimeout(() => r("waiting"), 500))])).toBe(false);
      await new Promise((r) => setTimeout(r, 30));
      expect(running()).toEqual(["q1", "q3"]);
      free();
      await Promise.all([t1, t2, t3, held]);
    } finally {
      free?.();
      delete process.env.CT_LOCAL;
      if (prevConc === undefined) delete process.env.FFMPEG_CONCURRENCY;
      else process.env.FFMPEG_CONCURRENCY = prevConc;
    }
  });
});

describe("strips of frames", () => {
  const add = (id: string, kind: string, opts: { state?: string; trashed?: boolean; created?: number } = {}) => {
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at) VALUES (?, 'lib_a', ?, ?, ?, 'local', ?, ?)").run(
      `a_${id}`, kind, id, id, opts.created ?? 1, opts.trashed ? 2 : null,
    );
    d.prepare(
      `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
       VALUES (?, ?, 1, ?, 1, ?, '{"duration":5,"vcodec":"h264","acodec":"aac"}', ?, 'local', 1)`,
    ).run(id, `a_${id}`, `k/${id}`, id, opts.state ?? "ready");
  };

  it("a probe queues one for a video, never for a photo (probed as a one-frame video)", async () => {
    probed.value = { duration: 5, width: 320, height: 240, fps: 25, rotation: 0, format: "mov,mp4", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" };
    try {
      for (const [id, kind] of [["pv", "video"], ["pi", "image"]] as const) {
        add(id, kind, { state: "processing" });
        const f = path.join(dir, `${id}.bin`);
        writeFileSync(f, id);
        await blobs.put(`k/${id}`, f);
        enqueueJob(d, "lib_a", id, "probe", "local");
        expect(await tick(Date.now(), ["probe"])).toBe(true);
      }
      const kinds = (v: string) => (d.prepare("SELECT kind FROM jobs WHERE version_id = ? ORDER BY kind").all(v) as { kind: string }[]).map((r) => r.kind);
      expect(kinds("pv")).toContain("sprite");
      expect(kinds("pi")).not.toContain("sprite");
    } finally {
      probed.value = null;
    }
  });

  it("a photo gets no proxy or fingerprint, though its probe reads as a video the browser can't play", async () => {
    probed.value = { duration: 0.04, width: 3000, height: 4000, fps: 25, rotation: 0, format: "image2", vcodec: "mjpeg", pixFmt: "yuvj420p", acodec: "" };
    try {
      for (const [id, kind] of [["xv", "video"], ["xi", "image"]] as const) {
        add(id, kind, { state: "processing" });
        const f = path.join(dir, `${id}.bin`);
        writeFileSync(f, id);
        await blobs.put(`k/${id}`, f);
        enqueueJob(d, "lib_a", id, "probe", "local");
        expect(await tick(Date.now(), ["probe"])).toBe(true);
      }
      const kinds = (v: string) => (d.prepare("SELECT kind FROM jobs WHERE version_id = ? ORDER BY kind").all(v) as { kind: string }[]).map((r) => r.kind);
      expect(kinds("xv")).toContain("proxy");
      expect(kinds("xi")).not.toContain("proxy");
      expect(kinds("xv")).toContain("fingerprint");
      expect(kinds("xi")).not.toContain("fingerprint");
    } finally {
      probed.value = null;
    }
  });

  it("Generate proxies makes a proxy for a file added since it went on; a file from before, probed again, gets none", async () => {
    // a clip the browser can't play as it is (over 1080p): the switch alone decides, no hosting
    probed.value = { duration: 5, width: 3840, height: 2160, fps: 25, rotation: 0, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" };
    const since = 1_000_000;
    d.prepare("UPDATE libraries SET settings = json_set(settings, '$.proxySince', ?) WHERE id = 'lib_a'").run(since);
    try {
      for (const [id, created] of [["p_old", since - 1], ["p_new", since + 1]] as const) {
        add(id, "video", { state: "processing", created });
        d.prepare("UPDATE asset_versions SET created_at = ? WHERE id = ?").run(created, id); // the file's own date is what counts
        const f = path.join(dir, `${id}.bin`);
        writeFileSync(f, id);
        await blobs.put(`k/${id}`, f);
        // a disk back after being away: the file is probed again (watch.ts), which is all this is
        enqueueJob(d, "lib_a", id, "probe", "local");
        expect(await tick(Date.now(), ["probe"])).toBe(true);
      }
      const kinds = (v: string) => (d.prepare("SELECT kind FROM jobs WHERE version_id = ? ORDER BY kind").all(v) as { kind: string }[]).map((r) => r.kind);
      expect(kinds("p_new")).toContain("proxy");
      expect(kinds("p_old")).not.toContain("proxy");
    } finally {
      probed.value = null;
      d.prepare("UPDATE libraries SET settings = json_remove(settings, '$.proxySince') WHERE id = 'lib_a'").run();
    }
  });

  it("an older video gets one once, newest first, outside the queue; photos, music, trash and failed clips are left alone", async () => {
    const { backfillSprite } = await import("./worker");
    // only these have a duplicate check (the jobs are cleared before each test): the other tests' clips are not candidates
    add("old", "video", { created: 1 });
    add("new", "video", { created: 5 });
    add("photo", "image");
    add("song", "video"); // from a music folder: never checked for duplicates
    add("binned", "video", { trashed: true });
    add("broken", "video", { state: "failed" });
    for (const v of ["old", "new", "photo", "binned", "broken"]) d.prepare("INSERT INTO jobs (library_id, version_id, kind, state) VALUES ('lib_a', ?, 'fingerprint', 'done')").run(v);
    const sprite = () => d.prepare("SELECT version_id, state, error FROM jobs WHERE kind = 'sprite' ORDER BY id").all() as { version_id: string; state: string; error: string }[];
    // their files are not video here: each try fails, and is kept so it is not tried again
    expect(await backfillSprite()).toBe(true);
    expect(sprite().map((j) => [j.version_id, j.state])).toEqual([["new", "failed"]]);
    expect(nextJob(d, Date.now(), lane("files"))).toBeNull(); // nothing queued: nothing counts as preparing
    expect(await backfillSprite()).toBe(true);
    expect(await backfillSprite()).toBe(false);
    expect(sprite().map((j) => j.version_id)).toEqual(["new", "old"]);
    expect(sprite()[0]!.error).toBeTruthy();
    expect(d.prepare("SELECT state FROM asset_versions WHERE id = 'old'").get()).toEqual({ state: "ready" }); // an extra: the clip stays ready
  });

  it("a clip on this disk whose card picture was deleted gets one once; a failure is not tried again", async () => {
    const { backfillThumb } = await import("./worker");
    add("lost", "video", { created: 9e12 }); // newest: picked first
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state) VALUES ('lib_a', 'lost', 'thumb', 'done')").run(); // made, then deleted (NULL actor)
    expect(await backfillThumb()).toBe(true);
    // its file is not video here: the try fails and is kept, and actor is filled from the version's uploader
    expect(d.prepare("SELECT state, actor FROM jobs WHERE version_id = 'lost' AND kind = 'thumb'").get()).toEqual({ state: "failed", actor: "local" });
    while (await backfillThumb()) {
      /* the other tests' clips with no picture */
    }
    expect(await backfillThumb()).toBe(false);
  });

  it("an old 16:9 strip on an upright clip is made again once from this server's copy; one of the clip's shape, or a computer's clip, is never touched", async () => {
    const { backfillSprite } = await import("./worker");
    const shaped = (id: string, w: number, h: number, source = `k/${id}`) => {
      add(id, "video", { created: 10 });
      d.prepare("UPDATE asset_versions SET probe = ?, source_key = ? WHERE id = ?").run(JSON.stringify({ duration: 5, width: w, height: h, rotation: 0, vcodec: "h264", acodec: "aac" }), source, id);
      d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, 'sprite', ?, 7)").run(id, `old/${id}.jpg`); // an old strip: no size noted
    };
    const strip = (id: string) => d.prepare("SELECT storage_key, bytes, cell_w, cell_h FROM derivatives WHERE version_id = ? AND kind = 'sprite'").get(id);
    shaped("tall", 1080, 1920);
    shaped("wide", 1920, 1080);
    shaped("onmac", 1080, 1920, "mac:onmac"); // its only copy is on a computer: that computer's to make (stray-strips.test.ts)
    const f = path.join(dir, "tall.bin");
    writeFileSync(f, "tall");
    await blobs.put("k/tall", f);
    madeSprite.jpeg = jpegOf(144 * 20, 256);
    try {
      // one a turn, newest first; the old strip stays the served one until the new one is kept
      expect(await backfillSprite()).toBe(true);
      expect(await backfillSprite()).toBe(true);
      expect(await backfillSprite()).toBe(false);
    } finally {
      madeSprite.jpeg = null;
    }
    expect(strip("tall")).toEqual({ storage_key: "libraries/lib_a/v/tall/sprite.jpg", bytes: jpegOf(1, 1).length, cell_w: 144, cell_h: 256 });
    expect(strip("wide")).toEqual({ storage_key: "old/wide.jpg", bytes: 7, cell_w: 160, cell_h: 90 }); // its shape: noted, not made again
    expect(strip("onmac")).toEqual({ storage_key: "old/onmac.jpg", bytes: 7, cell_w: null, cell_h: null });
  });

  it("an old strip that can't be made again keeps the old one and is not tried again", async () => {
    const { backfillSprite } = await import("./worker");
    add("tall2", "video", { created: 11 });
    d.prepare("UPDATE asset_versions SET probe = ? WHERE id = 'tall2'").run(JSON.stringify({ duration: 5, width: 720, height: 1280, rotation: 0, vcodec: "h264" }));
    d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('tall2', 'sprite', 'old/tall2.jpg', 7)").run();
    expect(await backfillSprite()).toBe(true); // its source is not here: the remake fails
    expect(d.prepare("SELECT storage_key, cell_w, cell_h FROM derivatives WHERE version_id = 'tall2' AND kind = 'sprite'").get()).toEqual({ storage_key: "old/tall2.jpg", cell_w: 160, cell_h: 90 });
    expect(await backfillSprite()).toBe(false);
  });

  it("backfillSprite skips finished Review videos", async () => {
    const { backfillSprite } = await import("./worker");
    add("rev_spr", "video", { created: 12 });
    d.prepare("UPDATE assets SET filed_roll = 'none', roll = NULL WHERE id = 'a_rev_spr'").run();
    d.prepare("INSERT INTO jobs (library_id, version_id, kind, state) VALUES ('lib_a', 'rev_spr', 'fingerprint', 'done')").run();
    try {
      expect(await backfillSprite()).toBe(false);
    } finally {
      d.prepare("DELETE FROM jobs WHERE version_id = 'rev_spr'").run();
      d.prepare("UPDATE assets SET trashed_at = 1 WHERE id = 'a_rev_spr'").run();
    }
  });

  it("backfillSprite, backfillThumb, and backfillStrayStrip do zero work when server video work is off, and skip disabled workspaces without blocking enabled ones", async () => {
    const { backfillSprite, backfillThumb } = await import("./worker");
    const { readServerWork, writeServerWork } = await import("../work/server-work");
    const was = readServerWork();
    const put = async (key: string) => {
      const f = path.join(dir, `${key.replace(/\W+/g, "_")}.bin`);
      writeFileSync(f, key);
      await blobs.put(key, f);
    };
    d.prepare(`INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_off', 'local', 'Off', 'local', '{"projectId":"ws_off"}', 1), ('lib_on', 'local', 'On', 'local', '{"projectId":"ws_on"}', 1)`).run();
    const seed = async (lib: string, id: string, created: number, opts: { fingerprint?: boolean; stray?: boolean } = {}) => {
      d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, 'video', ?, ?, 'local', ?)").run(`a_${id}`, lib, id, id, created);
      d.prepare(
        `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
         VALUES (?, ?, 1, ?, 1, ?, '{"duration":5,"width":1080,"height":1920,"rotation":0,"vcodec":"h264","acodec":"aac"}', 'ready', 'local', ?)`,
      ).run(id, `a_${id}`, `k/${id}`, id, created);
      await put(`k/${id}`);
      if (opts.fingerprint) d.prepare("INSERT INTO jobs (library_id, version_id, kind, state) VALUES (?, ?, 'fingerprint', 'done')").run(lib, id);
      if (opts.stray) d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, 'sprite', ?, 7)").run(id, `old/${id}.jpg`);
    };
    // newer rows in the disabled workspace, older rows in the enabled workspace
    await seed("lib_off", "off_spr", 9e12 + 20, { fingerprint: true });
    await seed("lib_on", "on_spr", 9e12 + 10, { fingerprint: true });
    await seed("lib_off", "off_stray", 9e12 + 21, { stray: true });
    await seed("lib_on", "on_stray", 9e12 + 11, { stray: true });
    await seed("lib_off", "off_thm", 9e12 + 22);
    await seed("lib_on", "on_thm", 9e12 + 12);
    for (const id of ["off_spr", "on_spr", "off_stray", "on_stray"]) d.prepare("INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, 'thumb', ?, 1)").run(id, `t/${id}.jpg`);

    madeSprite.jpeg = jpegOf(144 * 20, 256);
    madeThumb.jpeg = jpegOf(320, 180);
    madeSprite.calls = 0;
    madeThumb.calls = 0;
    try {
      writeServerWork({ on: false });
      expect(await backfillSprite()).toBe(false);
      expect(await backfillThumb()).toBe(false);
      expect(madeSprite.calls).toBe(0);
      expect(madeThumb.calls).toBe(0);
      expect(d.prepare("SELECT cell_w FROM derivatives WHERE version_id = 'off_stray' AND kind = 'sprite'").get()).toEqual({ cell_w: null });

      writeServerWork({ on: true, projectIds: ["ws_on"] });
      expect(await backfillSprite()).toBe(true); // runs on_spr, skipping newer off_spr
      expect(await backfillSprite()).toBe(true); // runs on_stray, skipping newer off_stray
      expect(await backfillSprite()).toBe(false); // off_spr and off_stray never run or spin
      expect(madeSprite.calls).toBe(2);
      expect(d.prepare("SELECT storage_key FROM derivatives WHERE version_id = 'on_spr' AND kind = 'sprite'").get()).toBeTruthy();
      expect(d.prepare("SELECT storage_key FROM derivatives WHERE version_id = 'off_spr' AND kind = 'sprite'").get()).toBeUndefined();
      expect(d.prepare("SELECT cell_w FROM derivatives WHERE version_id = 'on_stray' AND kind = 'sprite'").get()).toEqual({ cell_w: 144 });
      expect(d.prepare("SELECT cell_w FROM derivatives WHERE version_id = 'off_stray' AND kind = 'sprite'").get()).toEqual({ cell_w: null });

      expect(await backfillThumb()).toBe(true); // runs on_thm, skipping newer off_thm
      expect(await backfillThumb()).toBe(false);
      expect(madeThumb.calls).toBe(1);
      expect(d.prepare("SELECT storage_key FROM derivatives WHERE version_id = 'on_thm' AND kind = 'thumb'").get()).toBeTruthy();
      expect(d.prepare("SELECT storage_key FROM derivatives WHERE version_id = 'off_thm' AND kind = 'thumb'").get()).toBeUndefined();
    } finally {
      madeSprite.jpeg = null;
      madeThumb.jpeg = null;
      writeServerWork(was ?? { on: true });
    }
  });
});

describe("a clip hidden while it waits on Folders left out (report.ts)", () => {
  it("has no queued job picked until it is shown again", () => {
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, left_hidden_at) VALUES ('ast_hid', 'lib_a', 'video', 'H', 'ver_hid', 'local', 1, 1)").run();
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('ver_hid', 'ast_hid', 1, 'k_hid', 1, 's_hid', 'ready', 'local', 1)").run();
    enqueueJob(d, "lib_a", "ver_hid", "describe", "local");
    expect(nextJob(d, Date.now() + 1000, ["describe"])).toBeNull();
    d.prepare("UPDATE assets SET left_hidden_at = NULL WHERE id = 'ast_hid'").run();
    expect(nextJob(d, Date.now() + 1000, ["describe"])).not.toBeNull();
  });
});

it("works out where a waiting job goes once per PLACE_MS, not on every tick of every lane", async () => {
  const { PLACE_MS, leaveToComputers } = await import("./worker");
  const db = libraryDb();
  const before = { kinds: leaveToComputers.kinds, test: leaveToComputers.test };
  let asked = 0;
  leaveToComputers.kinds = ["proxy"];
  leaveToComputers.test = () => (asked++, true); // a computer takes it
  try {
    enqueueJob(db, "lib_place", "ver_place", "proxy", null);
    const t = Date.now();
    await tick(t, ["proxy"]);
    await tick(t + 1000, ["proxy"]);
    expect(asked).toBe(1);
    await tick(t + PLACE_MS, ["proxy"]);
    expect(asked).toBe(2);
    // Server's video work changed: every job is placed again at once
    const { readServerWork, writeServerWork } = await import("../work/server-work");
    const was = readServerWork();
    writeServerWork({ on: !(was?.on ?? false) });
    try {
      await tick(t + PLACE_MS + 1000, ["proxy"]);
      expect(asked).toBe(3);
    } finally {
      writeServerWork(was ?? { on: false });
    }
  } finally {
    Object.assign(leaveToComputers, before);
    db.exec("DELETE FROM jobs WHERE version_id = 'ver_place'");
  }
});

describe("the lanes' pick", () => {
  it("reads the jobs index for its queue and its held check, never a scan of every job", () => {
    const orig = d.prepare.bind(d);
    const plans: string[] = [];
    (d as unknown as { prepare: unknown }).prepare = (sql: string) => {
      if (/FROM jobs j/.test(sql)) plans.push((orig(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(" | "));
      return orig(sql);
    };
    try {
      for (const l of LANES) nextJob(d, Date.now(), l.kinds);
    } finally {
      delete (d as unknown as { prepare?: unknown }).prepare;
    }
    expect(plans.length).toBeGreaterThan(0);
    for (const p of plans) expect(p).not.toMatch(/SCAN j(?! USING)/);
  });

  it("paginates leftToComputers beyond 500 queued jobs so job #501+ never runs on the server", async () => {
    const { leaveToComputers } = await import("./worker");
    const before = { kinds: leaveToComputers.kinds, test: leaveToComputers.test };
    leaveToComputers.kinds = ["proxy"];
    leaveToComputers.test = () => true;
    try {
      for (let i = 0; i < 510; i++) enqueueJob(d, "lib_a", `ver_bulk_${i}`, "proxy", null);
      expect(await tick(Date.now(), ["proxy"])).toBe(false);
      expect((d.prepare("SELECT COUNT(*) AS n FROM jobs WHERE version_id LIKE 'ver_bulk_%' AND state = 'queued'").get() as { n: number }).n).toBe(510);
    } finally {
      Object.assign(leaveToComputers, before);
      d.prepare("DELETE FROM jobs WHERE version_id LIKE 'ver_bulk_%'").run();
    }
  });

  it("persists learned pace samples to estimate-state.json when worker jobs finish", async () => {
    const { readFileSync } = await import("node:fs");
    const { clearEstimateState, flushEstimateState } = await import("./estimate");
    clearEstimateState();
    madeThumb.jpeg = jpegOf(16, 9);
    const srcFile = path.join(dir, "sample-thumb-src.mp4");
    writeFileSync(srcFile, "fake");
    await blobs.put("libraries/lib_a/v/ver_est/src.mp4", srcFile);
    d.prepare("INSERT OR REPLACE INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('ast_est', 'lib_a', 'video', 'clip', 'ver_est', 'local', 1)").run();
    d.prepare(
      `INSERT OR REPLACE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
       VALUES ('ver_est', 'ast_est', 1, 'libraries/lib_a/v/ver_est/src.mp4', 4, 'sha_est', '{"duration":10,"vcodec":"h264"}', 'processing', 'local', 1)`,
    ).run();
    try {
      enqueueJob(d, "lib_a", "ver_est", "thumb", "local");
      const started = Date.now() - 2000;
      expect(await tick(started, ["thumb"])).toBe(true);
      flushEstimateState();
      const state = JSON.parse(readFileSync(path.join(dir, "library", "estimate-state.json"), "utf8")) as {
        learned: { pace: Record<string, { samples: number[] }> };
      };
      expect(state.learned.pace.thumb?.samples.length).toBe(1);
      expect(state.learned.pace.thumb!.samples[0]!).toBeGreaterThanOrEqual(1.9);
    } finally {
      madeThumb.jpeg = null;
      d.prepare("DELETE FROM derivatives WHERE version_id = 'ver_est'").run();
      d.prepare("DELETE FROM jobs WHERE version_id = 'ver_est'").run();
      d.prepare("DELETE FROM asset_versions WHERE id = 'ver_est'").run();
      d.prepare("DELETE FROM assets WHERE id = 'ast_est'").run();
      clearEstimateState();
    }
  });

  it("isolates per-job AI cost samples when Mac-provider and API-key describe/look ticks overlap concurrently", async () => {
    const { readFileSync } = await import("node:fs");
    const { clearEstimateState, flushEstimateState } = await import("./estimate");
    const { DESCRIBE_LABEL } = await import("./describe");
    const { LOOK_LABEL } = await import("./shots");
    const { recordUsage } = await import("../lib/mac-claude");
    clearEstimateState();
    const ids = ["conc_dm", "conc_da", "conc_lm", "conc_la"] as const;
    for (const v of ids) {
      const f = path.join(dir, `${v}.mp4`);
      writeFileSync(f, v);
      await blobs.put(`libraries/lib_a/v/${v}/src.mp4`, f);
      d.prepare("INSERT OR REPLACE INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, 'lib_a', 'video', ?, ?, 'local', 1)").run(`ast_${v}`, v, v);
      d.prepare(
        `INSERT OR REPLACE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, probe, state, created_by, created_at)
         VALUES (?, ?, 1, ?, 4, ?, '{"duration":30,"vcodec":"h264"}', 'ready', 'local', 1)`,
      ).run(v, `ast_${v}`, `libraries/lib_a/v/${v}/src.mp4`, `sha_${v}`);
    }
    enqueueJob(d, "lib_a", "conc_dm", "describe", "local");
    enqueueJob(d, "lib_a", "conc_da", "describe", "local");
    enqueueJob(d, "lib_a", "conc_lm", "look", "local");
    enqueueJob(d, "lib_a", "conc_la", "look", "local");

    // Synchronize all 4 ticks so they are all in-flight simultaneously before recording usage
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => (releaseBarrier = r));
    const waitTogether = async () => {
      if (++arrived === 4) releaseBarrier();
      await barrier;
    };

    aiHooks.describe = async (versionId) => {
      await waitTogether();
      if (versionId === "conc_dm") {
        d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES (?, 'ai', 'mac', 'mac-instance', 1)").run(versionId);
        await recordUsage(DESCRIBE_LABEL, { tokens: 120, costUsd: 0.09 });
      } else {
        d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES (?, 'ai', 'api', 'anthropic', 1)").run(versionId);
        await recordUsage(`${DESCRIBE_LABEL} (API)`, { tokens: 90, costUsd: 0.02 });
      }
    };
    aiHooks.look = async (versionId) => {
      await waitTogether();
      if (versionId === "conc_lm") {
        await recordUsage(LOOK_LABEL, { tokens: 300, costUsd: 0.30 });
        await recordUsage(LOOK_LABEL, { tokens: 300, costUsd: 0.50 });
      } else {
        await recordUsage(`${LOOK_LABEL} (API)`, { tokens: 250, costUsd: 0.18 });
      }
    };

    try {
      const now = Date.now();
      const results = await Promise.all([
        tick(now, ["describe"]),
        tick(now, ["describe"]),
        tick(now, ["look"]),
        tick(now, ["look"]),
      ]);
      expect(results).toEqual([true, true, true, true]);
      flushEstimateState();
      const state = JSON.parse(readFileSync(path.join(dir, "library", "estimate-state.json"), "utf8")) as {
        learned: { cost: Record<string, { samples: number[] }> };
      };
      expect(state.learned.cost[DESCRIBE_LABEL]?.samples).toEqual([0.09]);
      expect(state.learned.cost[`${DESCRIBE_LABEL} (API)`]?.samples).toEqual([0.02]);
      expect(state.learned.cost[LOOK_LABEL]?.samples).toEqual([0.4]);
      expect(state.learned.cost[`${LOOK_LABEL} (API)`]?.samples).toEqual([0.18]);
    } finally {
      aiHooks.describe = null;
      aiHooks.look = null;
      for (const v of ids) {
        d.prepare("DELETE FROM descriptions WHERE version_id = ?").run(v);
        d.prepare("DELETE FROM jobs WHERE version_id = ?").run(v);
        d.prepare("DELETE FROM asset_versions WHERE id = ?").run(v);
        d.prepare("DELETE FROM assets WHERE id = ?").run(`ast_${v}`);
      }
      clearEstimateState();
    }
  });

  it("ignores mirrored blurred copies when computing serial transcribe pace and never persists learned.pace.send", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { clearEstimateState, flushEstimateState, paceMetricKey } = await import("./estimate");
    const { recordJobEstimateSamples } = await import("./worker");
    clearEstimateState();
    try {
      const origSha = "a".repeat(64);
      const blurSha = "b".repeat(64);
      d.prepare("INSERT OR REPLACE INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('ast_blur_pace', 'lib_a', 'video', 'Tiny Acrobatics Vault', 'ver_blur_orig', 'local', 1)").run();
      d.prepare(
        `INSERT OR REPLACE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, full_sha256, probe, state, created_by, created_at)
         VALUES ('ver_blur_orig', 'ast_blur_pace', 1, 'k/orig', 100, ?, ?, '{"duration":20,"vcodec":"h264"}', 'ready', 'local', 1)`,
      ).run(origSha, origSha);
      d.prepare(
        `INSERT OR REPLACE INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, blurred_of, probe, state, created_by, created_at)
         VALUES ('ver_blur_copy', 'ast_blur_pace', 2, 'k/blur', 100, ?, ?, '{"duration":20,"vcodec":"h264"}', 'ready', 'local', 2)`,
      ).run(blurSha, origSha);

      // Enqueue and claim transcribe on original, then write transcript and finishJob (which mirrors onto ver_blur_copy at Date.now() <= doneAt)
      const doneAt = Date.now() + 50;
      const startedAt = doneAt - 12_000;
      enqueueJob(d, "lib_a", "ver_blur_orig", "transcribe", "local");
      const claimed = claimJob(d, 300, startedAt, "jobs", ["transcribe"])!;
      expect(claimed).not.toBeNull();
      d.prepare("INSERT OR REPLACE INTO transcripts (version_id, provider, language, text, segments, created_at) VALUES ('ver_blur_orig', 'device', 'en', 'ready', '[]', 1)").run();
      finishJob(d, claimed.id, true, undefined, doneAt, "jobs", claimed.claim_id);

      // Verify the blurred copy really got a mirrored done transcribe job + transcript with done_at <= doneAt
      const mirrored = d
        .prepare("SELECT state, done_at FROM jobs WHERE version_id = 'ver_blur_copy' AND kind = 'transcribe'")
        .get() as { state: string; done_at: number } | undefined;
      expect(mirrored?.state).toBe("done");
      expect(mirrored!.done_at).toBeGreaterThan(startedAt);
      expect(mirrored!.done_at).toBeLessThanOrEqual(doneAt);
      expect(d.prepare("SELECT provider FROM transcripts WHERE version_id = 'ver_blur_copy'").get()).toEqual({ provider: "device" });

      recordJobEstimateSamples(d, claimed);

      // A completed "send" job must not write learned.pace.send
      const sendRes = d
        .prepare(
          `INSERT INTO jobs (library_id, version_id, kind, state, actor, started_at, done_at, claim_id)
           VALUES ('lib_a', 'ver_blur_orig', 'send', 'done', 'local', 200000, 205000, 'c-send')`,
        )
        .run();
      recordJobEstimateSamples(d, {
        id: Number(sendRes.lastInsertRowid),
        kind: "send",
        version_id: "ver_blur_orig",
        claim_id: "c-send",
      });

      flushEstimateState();
      const statePath = path.join(dir, "library", "estimate-state.json");
      expect(existsSync(statePath)).toBe(true);
      const state = JSON.parse(readFileSync(statePath, "utf8")) as {
        learned: { pace: Record<string, { samples: number[] }> };
      };
      const key = paceMetricKey("transcribe", { table: "transcripts", provider: "device" }, true);
      expect(state.learned.pace[key]?.samples).toEqual([12]);
      expect(state.learned.pace.send).toBeUndefined();
    } finally {
      d.prepare("DELETE FROM transcripts WHERE version_id IN ('ver_blur_orig', 'ver_blur_copy')").run();
      d.prepare("DELETE FROM jobs WHERE version_id IN ('ver_blur_orig', 'ver_blur_copy')").run();
      d.prepare("DELETE FROM asset_versions WHERE id IN ('ver_blur_orig', 'ver_blur_copy')").run();
      d.prepare("DELETE FROM assets WHERE id = 'ast_blur_pace'").run();
      clearEstimateState();
    }
  });
});


