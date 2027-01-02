import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AssetCard } from "../../contracts/library";
import type { AssistantView } from "../../contracts/assistant";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "mcp-library-"));
process.env.APP_SECRET = "mcp-library-secret";

/**
 * A made-up plug-in, built into this server as scripts/plugins.mjs would build one in: it adds a second source to the
 * Media Library ("Tiny archive": three clips, hidden from nico) and answers the library's own path for one of them.
 * `seen` keeps what its list was handed, `late` makes it slow.
 */
const tiny = vi.hoisted(() => ({ seen: [] as Array<{ user: string; q: string | null; authorization: string; cookie: string | null }>, late: 0, main: false }));
vi.mock("../plugins.gen", async () => {
  const { Hono } = await import("hono");
  const clips = [
    { n: "1", kind: "video" as const, title: "Beach cartwheel from the archive", durationS: 12 },
    { n: "2", kind: "image" as const, title: "Beach photo from the archive" },
    { n: "3", kind: "video" as const, title: "Offline reel" },
  ];
  const refOf = async (c: (typeof clips)[number]) => (await import("../library/refs")).externalRefFor("tiny-archive", "clip", c.n, c.title)!;
  const cardOf = async (c: (typeof clips)[number]): Promise<AssetCard> => ({
    id: (await refOf(c)).id, libraryId: "", kind: c.kind, title: c.title, versionId: "", versionN: 0, tags: [], aiTags: [], state: "ready", ...(c.durationS ? { durationS: c.durationS } : {}),
  });
  const libraryRoutes = new Hono<{ Variables: { user: { username: string } } }>();
  // one clip in full, on the path the library's own clips have: the plug-in checks its own rule here
  libraryRoutes.get("/:lib/assets/:id", async (c, next) => {
    const id = c.req.param("id");
    if (!id.startsWith("ext_")) return next();
    const first = await cardOf(clips[0]!);
    if (id === (await refOf(clips[2]!)).id) return c.json({ error: "The tiny archive can't be reached." }, 502);
    if (id !== first.id || c.get("user").username === "nico") return next();
    return c.json({ ...first, libraryId: c.req.param("lib"), description: { text: "A cartwheel on wet sand.", source: "ai" }, versions: [], collections: [], jobs: [], link: "/x/tiny/clips/1" });
  });
  return {
    serverPlugins: [
      {
        id: "tiny",
        library: {
          source: {
            id: "tiny-archive",
            label: "Tiny archive",
            // a test can make this source the install's Media Library (LibrarySource.main)
            get main() {
              return tiny.main;
            },
            list: async (viewer: { username: string }, req: Request) => {
              const q = new URL(req.url).searchParams.get("q");
              tiny.seen.push({ user: viewer.username, q, authorization: req.headers.get("authorization") ?? "", cookie: req.headers.get("cookie") });
              if (tiny.late) await new Promise((done) => setTimeout(done, tiny.late));
              return Promise.all(clips.filter((c) => !q || c.title.toLowerCase().includes(q.toLowerCase())).map(cardOf));
            },
          },
          policies: [{ sourceId: "tiny-archive", canSee: (viewer: { username: string }) => viewer.username !== "nico" }],
        },
        libraryRoutes,
      },
    ],
  };
});

const { createUser, newApiKey } = await import("../users");
const app = (await import("../boot")).default;
const { libraryDb } = await import("../library/db");
const { indexAsset } = await import("../library/query");
const { saveTranscript } = await import("../library/transcribe");
const { pairDevice } = await import("../lib/devices");
const { saveSettings } = await import("../lib/providers");
const { DEFAULT_SETTINGS } = await import("../../contracts/providers");

const ana = createUser("ana", "password1");
const nico = createUser("nico", "password1");
const key = `Bearer ${newApiKey(ana, "full")}`;
const nicoKey = `Bearer ${newApiKey(nico, "full")}`;
const mac = pairDevice("ana", "Ana's Mac");
await saveSettings({ ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] }, "ana");

const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
/** One tool call through POST /api/mcp, against the app's real routes. */
const tool = async (authorization: string, name: string, args: Record<string, unknown> = {}, computer?: string) => {
  const r = ((await (await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization, ...(computer ? { "X-CT-Computer": computer } : {}) }) })).json()) as { result: { content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>; isError?: boolean } }).result;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { error: !!r.isError, text: r.content[0]!.text ?? "", content: r.content, get value(): any { return JSON.parse(r.content[0]!.text!); } };
};
const get = async <T>(url: string, authorization = key) => (await (await app.request(url, { headers: { authorization } })).json()) as T;
const cookieOf = async (username: string) => (await app.request("/api/auth/login", { method: "POST", ...json({ username, password: "password1" }) })).headers.get("set-cookie")!.split(";")[0]!;

// ana's own library, as GET /api/library makes it, and three made-up clips in it
const LIB = (await get<{ libraries: Array<{ id: string }> }>("/api/library")).libraries[0]!.id;
const SHOT = Date.parse("2026-11-09T15:30:00Z");
const LONG = `Two children practise on a blue mat in a bright gym. ${"The camera stays wide and still. ".repeat(20)}`.trim();
function seed(id: string, title: string, o: { roll?: "a" | "b"; filed?: "none"; at?: number; kind?: string; tags?: string[]; ai?: string; said?: string[] } = {}) {
  const d = libraryDb();
  const at = o.at ?? Date.parse("2026-11-01T10:00:00Z");
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, roll, filed_roll) VALUES (?, ?, ?, ?, ?, 'ana', ?, ?, ?)").run(id, LIB, o.kind ?? "video", title, `${id}-v1`, at, o.roll ?? null, o.filed ?? null);
  d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, probe, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, ?, 'video/mp4', ?, 'ready', 'ana', ?)").run(
    `${id}-v1`, id, `h-${id}`, JSON.stringify({ duration: 42, vcodec: "h264", acodec: "aac", width: 1920, height: 1080, capturedAt: SHOT }), at,
  );
  for (const t of o.tags ?? []) d.prepare("INSERT INTO asset_tags (asset_id, tag, source) VALUES (?, ?, 'ai')").run(id, t);
  if (o.ai) d.prepare("INSERT INTO descriptions (version_id, source, text, provider, created_at) VALUES (?, 'ai', ?, 'test', ?)").run(`${id}-v1`, o.ai, at);
  if (o.said) saveTranscript(d, `${id}-v1`, "test", "en", o.said.map((text, i) => ({ start: i * 4, end: i * 4 + 4, text })));
  indexAsset(d, id);
}
seed("clip-talk", "Beach talk to the camera", { roll: "a", tags: ["beach", "talk"], ai: LONG, said: ["Today we practise the forward roll.", "Tuck the chin before the mat."], at: Date.parse("2026-11-10T10:00:00Z") });
seed("clip-broll", "Beach waves", { roll: "b" });
seed("clip-done", "Tiny Acrobatics reel, finished", { filed: "none" });
seed("clip-long", "A long talk", { roll: "a", said: Array.from({ length: 700 }, () => "we tumble and we tumble again") });
// someone else's clip, in their own library
const NICO_LIB = (await get<{ libraries: Array<{ id: string }> }>("/api/library", nicoKey)).libraries[0]!.id;
libraryDb().prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('clip-nico', ?, 'video', 'Not yours', 'clip-nico-v1', 'nico', 1)").run(NICO_LIB);
libraryDb().prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, state, created_by, created_at) VALUES ('clip-nico-v1', 'clip-nico', 1, 'k', 1, 'h-nico', 'video/mp4', 'ready', 'nico', 1)").run();

const folders = async () => (await get<{ collections: Array<{ id: string; name: string; kind: string; count?: number }> }>(`/api/library/${LIB}/collections`)).collections;
const shares = async () => (await get<{ shares: Array<{ target: { kind: string; id: string }; scope: string }> }>(`/api/library/${LIB}/shares`)).shares;
const rollOf = (id: string) => (libraryDb().prepare("SELECT roll, filed_roll FROM assets WHERE id = ?").get(id) as { roll: string | null; filed_roll: string | null });

describe("the media tools follow the install's library", () => {

  it("a typed search finds a word that is only said in a clip, and says at which second", async () => {
    const out = (await tool(key, "media_search", { q: "chin" })).value;
    expect(out.files.map((f: { id: string }) => f.id)).toEqual(["clip-talk"]);
    expect(out.files[0].said).toEqual([{ at: "0:04", text: expect.stringContaining("chin") }]);
    // the list's own filters still narrow it
    expect((await tool(key, "media_search", { q: "chin", roll: "b" })).value.files).toEqual([]);
  });

  it("where the plug-in's source IS the install's Media Library, only it is searched and nothing names a source", async () => {
    tiny.main = true;
    try {
      const out = (await tool(key, "media_search", { q: "beach" })).value;
      expect(out.sources).toBeUndefined();
      expect(out.files.map((f: { title: string; source?: string }) => [f.title, f.source])).toEqual([
        ["Beach cartwheel from the archive", undefined],
        ["Beach photo from the archive", undefined],
      ]);
    } finally {
      tiny.main = false;
    }
  });

  it("kind is applied to a source's hits; roll, since, a folder and version ids are not its own, and the answer says so", async () => {
    const videos = (await tool(key, "media_search", { q: "beach", kind: "video" })).value;
    expect(videos.files.map((f: { title: string }) => f.title)).toEqual(["Beach waves", "Beach talk to the camera", "Beach cartwheel from the archive"]);
    expect(videos.note).toBeUndefined();

    const aRoll = (await tool(key, "media_search", { q: "beach", roll: "a", since: "2026-11-09T00:00:00Z" })).value;
    expect(aRoll.files.filter((f: { source: string }) => f.source === "Library").map((f: { id: string }) => f.id)).toEqual(["clip-talk"]);
    expect(aRoll.files.filter((f: { source: string }) => f.source === "Tiny archive")).toHaveLength(2);
    expect(aRoll.note).toBe(
      "Tiny archive does not sort A-roll and B-roll: roll was not applied to it. Tiny archive does not say when a clip was added: since was not applied to it (captured is when a clip was shot).",
    );

    const made = (await tool(key, "media_add_to_folder", { name: "Beach days", clips: ["clip-broll"] })).value;
    tiny.seen.length = 0;
    const inFolder = (await tool(key, "media_search", { folder: made.folder })).value;
    expect(inFolder).toMatchObject({ sources: ["Library"], note: "A folder and version ids are the Library's own: Tiny archive not searched." });
    expect(inFolder.files.map((f: { id: string }) => f.id)).toEqual(["clip-broll"]);
    const byVersion = (await tool(key, "media_search", { versions: ["clip-talk-v1"] })).value;
    expect(byVersion).toMatchObject({ said: "1 clip added: 1 A-roll", sources: ["Library"], files: [{ id: "clip-talk", source: "Library" }] });
    expect(tiny.seen).toEqual([]);
  });

  it("a source that takes too long is named, and the library's own hits still come", async () => {
    const seenBefore = tiny.seen.length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    tiny.late = 120_000;
    try {
      const call = tool(key, "media_search", { q: "beach" });
      // a second at a time until it answers, letting real file reads finish in between: the search reads the workspace and
      // the libraries from disk before it starts the source's clock, and under a busy full run that takes a while
      let done = false;
      void call.finally(() => (done = true));
      for (let s = 0; s < 2_000 && !done; s++) {
        await new Promise((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      const out = (await call).value;
      expect(out.files.map((f: { source: string }) => f.source)).toEqual(["Library", "Library"]);
      expect(out.note).toBe("Tiny archive did not answer.");
    } finally {
      tiny.late = 0;
      await vi.runAllTimersAsync();
      vi.useRealTimers();
      // Wait for the timed-out in-flight request to reach tiny.list so it cannot land in the next test's tiny.seen.
      for (let i = 0; i < 40 && tiny.seen.length === seenBefore; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setImmediate(r));
    }
  });

  it("an account the source is hidden from gets the library alone, in the answer an install with no plug-in gets", async () => {
    tiny.seen.length = 0;
    expect((await tool(nicoKey, "media_search", { q: "beach" })).value).toEqual({ library: NICO_LIB, files: [] });
    expect((await tool(nicoKey, "media_folders")).value).toEqual({ library: NICO_LIB, folders: [] });
    expect(tiny.seen).toEqual([]);
  });

  it("media_folders says which sources have no folders here", async () => {
    const out = (await tool(key, "media_folders")).value;
    expect(out.folders.map((f: { name: string }) => f.name)).toContain("Beach days");
    expect(out.note).toBe("These are the Library's own folders. media_search also searches, with no folders here: Tiny archive.");
  });
});

describe("media_get", () => {
  it("reads one clip in full: probe metadata, roll, whole description, timestamped transcript, folders and link", async () => {
    await tool(key, "media_add_to_folder", { name: "Talks", clips: ["clip-talk"] });
    const talks = (await folders()).find((f) => f.name === "Talks")!;
    const expected = {
      id: "clip-talk",
      versionId: "clip-talk-v1",
      title: "Beach talk to the camera",
      kind: "video",
      state: "ready",
      durationS: 42,
      roll: "a",
      tags: ["beach", "talk"],
      probe: {
        width: 1920,
        height: 1080,
        orientation: "landscape",
        durationS: 42,
        hasVideo: true,
        hasAudio: true,
        vcodec: "h264",
        acodec: "aac",
        fileSizeBytes: 1,
      },
      captured: "2026-11-09 15:30",
      description: LONG,
      description_by: "AI",
      transcript: "[00:00-00:04] Today we practise the forward roll.\n[00:04-00:08] Tuck the chin before the mat.",
      has_more: false,
      folders: [{ id: talks.id, name: "Talks" }],
      link: `/library?library=${LIB}&asset=clip-talk`,
    };
    expect((await tool(key, "media_get", { id: "clip-talk" })).value).toEqual(expected);
    // accepts explicit asset_id, explicit version_id, or a version_id passed as id
    expect((await tool(key, "media_get", { asset_id: "clip-talk" })).value).toEqual(expected);
    expect((await tool(key, "media_get", { version_id: "clip-talk-v1" })).value).toEqual(expected);
    expect((await tool(key, "media_get", { id: "clip-talk-v1" })).value).toEqual(expected);
    expect(LONG.length).toBeGreaterThan(300); // media_search cuts a description there; this one is whole
  });

  it("finished work says finished and has no roll; a long recording paginates timestamped transcripts with has_more and next_offset_s", async () => {
    const done = (await tool(key, "media_get", { id: "clip-done" })).value;
    expect(done).toMatchObject({ id: "clip-done", finished: true });
    expect(done.roll).toBeUndefined();
    expect(done.transcript).toBeUndefined();

    const first = (await tool(key, "media_get", { id: "clip-long" })).value;
    expect(first.transcript.length).toBeLessThanOrEqual(12_000);
    expect(first.transcript.startsWith("[00:00-00:04] we tumble and we tumble again")).toBe(true);
    expect(first.has_more).toBe(true);
    expect(typeof first.next_offset_s).toBe("number");
    expect(first.next_offset_s).toBeGreaterThan(0);

    // paginate forward using next_offset_s and a larger limit (up to 40_000) to finish the recording cleanly
    const second = (await tool(key, "media_get", { version_id: "clip-long-v1", transcript_offset_s: first.next_offset_s, transcript_limit_chars: 40_000 })).value;
    expect(second.has_more).toBe(false);
    expect(second.next_offset_s).toBeUndefined();
    expect(second.transcript).not.toContain("[00:00-00:04]");
    expect(second.transcript).toContain("[46:36-46:40]");
  });

  it("someone else's clip (by asset_id or version_id) is not found, and a missing id is asked for", async () => {
    expect(await tool(key, "media_get", { id: "clip-nico" })).toMatchObject({ error: true, text: "Not found, or not this account's." });
    expect(await tool(key, "media_get", { version_id: "clip-nico-v1" })).toMatchObject({ error: true, text: "Not found, or not this account's." });
    expect(await tool(key, "media_get")).toMatchObject({ error: true, text: "Give the clip's id (media_search lists them)." });
  });

  it("on a server, a clip on the user's own computer comes with its path there and that computer's name, so the AI never needs a link to it", async () => {
    const was = process.env.CT_SERVER;
    process.env.CT_SERVER = "server";
    const other = pairDevice("nico", "Nico's Mac");
    const place = libraryDb().prepare("INSERT INTO version_places (version_id, device, path, confirmed_at, state) VALUES (?, ?, ?, 1, 'verified')");
    try {
      // only someone else's computer holds it: no path
      place.run("clip-broll-v1", other.device.id, "/Users/nico/Beach waves.mp4");
      expect((await tool(key, "media_get", { id: "clip-broll" })).value.local_path).toBeUndefined();
      place.run("clip-broll-v1", mac.device.id, "/Users/ana/Source media/Beach waves.mp4");
      expect((await tool(key, "media_get", { id: "clip-broll" })).value).toMatchObject({ local_path: "/Users/ana/Source media/Beach waves.mp4", on_computer: "Ana's Mac" });
      expect((await tool(key, "media_inspect", { version_ids: ["clip-broll-v1"] })).value.clips[0]).toMatchObject({ local_path: "/Users/ana/Source media/Beach waves.mp4", on_computer: "Ana's Mac" });
      const second = pairDevice("ana", "Studio");
      const read = async (computer: string) => (await tool(key, "media_get", { id: "clip-broll" }, computer)).value;
      const away = await read(second.device.id);
      expect(away.local_path).toBeUndefined();
      expect(away.originals).toEqual([{ device: mac.device.id, state: "verified", computer: "Ana's Mac", path: "/Users/ana/Source media/Beach waves.mp4" }]);
      place.run("clip-broll-v1", second.device.id, "/media/waves.mp4");
      expect(await read(second.device.id)).toMatchObject({ local_path: "/media/waves.mp4", on_computer: "Studio" });
      expect((await read(mac.device.id)).on_computer).toBe("Ana's Mac");
      const update = libraryDb().prepare("UPDATE version_places SET state = ? WHERE version_id = 'clip-broll-v1' AND device = ?");
      update.run("unchecked", second.device.id);
      const unchecked = await read(second.device.id);
      expect(unchecked.local_path).toBeUndefined();
      expect(unchecked.originals).toContainEqual(expect.objectContaining({ device: second.device.id, state: "unchecked" }));
    } finally {
      libraryDb().prepare("DELETE FROM version_places WHERE version_id = 'clip-broll-v1'").run();
      if (was === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = was;
    }
  });

  it("inspects on the active computer, then reads the other original if the drive disconnects", async () => {
    const { execFileSync } = await import("node:child_process");
    const { statSync } = await import("node:fs");
    const { ffmpegCommand } = await import("../ffmpeg-runtime");
    const { client } = await import("../work/computer");
    const file = path.join(process.env.DATA_DIR!, "Beach waves.mp4");
    execFileSync(ffmpegCommand(), ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=160x90:rate=25", "-pix_fmt", "yuv420p", file]);
    const second = pairDevice("ana", "Studio");
    const read = async (computer: string) => (await tool(key, "media_get", { id: "clip-broll" }, computer)).value;
    const place = libraryDb().prepare("INSERT INTO version_places (version_id, device, path, confirmed_at, state) VALUES ('clip-broll-v1', ?, ?, 1, 'verified')");
    const was = process.env.CT_SERVER;
    process.env.CT_SERVER = "server";
    try {
      place.run(mac.device.id, file);
      place.run(second.device.id, "/media/waves.mp4");
      libraryDb().prepare("UPDATE asset_versions SET bytes = ? WHERE id = 'clip-broll-v1'").run(statSync(file).size);
      expect((await read(second.device.id)).local_path).toBe("/media/waves.mp4");
      const { deviceOf, touchDevice, setDeviceWork, saveReport } = await import("../lib/devices");
      const { WORK_V } = await import("../../contracts/work");
      const { REVIEW_FRAME } = await import("../work/tasks/review");
      const { claimTask, runTaskJob } = await import("../work/tasks");
      for (const { device } of [mac, second]) {
        touchDevice(device.id);
        setDeviceWork(device.id, { v: WORK_V, steps: [], tasks: [REVIEW_FRAME], at: Date.now() });
      }
      const next = (computer: typeof mac) => vi.waitFor(() => {
        const pkg = claimTask(deviceOf(computer.device.id)!);
        expect(pkg?.task.kind).toBe(REVIEW_FRAME);
        return pkg!;
      }, { timeout: 3000 });
      const worker = (computer: typeof mac) => client({
        server: "http://server.test", token: computer.token,
        fetch: (u, init) => Promise.resolve(app.request(u, init)),
      });
      const result = tool(key, "media_look", { version_id: "clip-broll-v1", times_s: [1] }, second.device.id);
      const first = await next(second);
      expect(first.input).toMatchObject({ src: "", paths: { src: "/media/waves.mp4" } });
      saveReport(second.device.id, {
        at: Date.now(), drivers: [], homes: [],
        machine: { cpus: 8, memGb: 16, disks: [{ name: "Footage", path: "/media", network: true, freeGb: 1, away: true }] },
      });
      expect((await read(second.device.id)).local_path).toBeUndefined();
      expect((await read(mac.device.id)).on_computer).toBe("Ana's Mac");
      expect(await runTaskJob(first, worker(second), {})).toBe("failed");
      const retry = await next(mac);
      expect(retry.input).toMatchObject({ paths: { src: file } });
      expect(await runTaskJob(retry, worker(mac), {})).toBe("done");
      const inspected = await result;
      expect(inspected.value.local_path).toBeUndefined();
      expect(inspected.value).toMatchObject({ complete: true, frames: [{ requested_s: 1, atS: 1, on_computer: "Ana's Mac" }] });
      expect(inspected.content.some(c => c.type === "image" && c.mimeType === "image/jpeg")).toBe(true);
    } finally {
      libraryDb().prepare("UPDATE asset_versions SET bytes = 1 WHERE id = 'clip-broll-v1'").run();
      libraryDb().prepare("DELETE FROM version_places WHERE version_id = 'clip-broll-v1'").run();
      if (was === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = was;
    }
  });

  it("a source's clip comes with what its plug-in answers, and no more; one it does not answer for is said plainly", async () => {
    const [first, second] = (await tool(key, "media_search", { q: "archive" })).value.files as Array<{ id: string }>;
    expect((await tool(key, "media_get", { id: first!.id })).value).toEqual({
      id: first!.id,
      title: "Beach cartwheel from the archive",
      kind: "video",
      state: "ready",
      durationS: 12,
      description: "A cartwheel on wet sand.",
      description_by: "AI",
      link: "/x/tiny/clips/1",
    });
    const plain = "This clip is from a source a plug-in adds, and that source has no more to read than media_search shows.";
    expect(await tool(key, "media_get", { id: second!.id })).toMatchObject({ error: true, text: plain });
    // the plug-in's own rule holds on that path: the account its source is hidden from reads nothing
    expect(await tool(nicoKey, "media_get", { id: first!.id })).toMatchObject({ error: true, text: plain });
    // what the plug-in refuses with for another reason comes through in its own words
    const offline = ((await tool(key, "media_search", { q: "offline" })).value.files as Array<{ id: string }>)[0]!.id;
    expect(await tool(key, "media_get", { id: offline })).toMatchObject({ error: true, text: "The tiny archive can't be reached." });
  });
});

describe("media_update", () => {
  it("changes the title, the whole tag list and the description; an empty description gives the AI's back", async () => {
    const out = (await tool(key, "media_update", { id: "clip-broll", title: "Beach waves at dusk", tags: ["dusk", "sea"], description: "Waves, low sun." })).value;
    expect(out).toEqual({ id: "clip-broll", title: "Beach waves at dusk", tags: ["dusk", "sea"], description: "Waves, low sun.", description_by: "the user", link: `/library?library=${LIB}&asset=clip-broll` });
    expect((await tool(key, "media_search", { q: "dusk" })).value.files.map((f: { id: string }) => f.id)).toEqual(["clip-broll"]);

    // clip-talk has the AI's description: the person's own goes over it, and "" takes theirs away again
    expect((await tool(key, "media_update", { id: "clip-talk", description: "Mine." })).value).toMatchObject({ description: "Mine.", description_by: "the user" });
    expect((await tool(key, "media_update", { id: "clip-talk", description: "", tags: [] })).value).toMatchObject({ description: LONG, description_by: "AI", tags: [] });
  });

  it("has no roll to set, refuses a call with nothing to change, and leaves a source's clip alone", async () => {
    const listed = ((await (await app.request("/api/mcp", { method: "POST", ...json({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: key }) })).json()) as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } }).result.tools;
    expect(Object.keys(listed.find((t) => t.name === "media_update")!.inputSchema.properties)).toEqual(["id", "title", "tags", "description", "blur_faces"]);
    expect(await tool(key, "media_update", { id: "clip-broll", roll: "a" })).toMatchObject({ error: true, text: "Nothing to change: give a title, tags, a description or blur_faces." });
    // blur_faces alone marks the clip for Face Blur
    expect((await tool(key, "media_update", { id: "clip-broll", blur_faces: "yes" })).value).toMatchObject({ id: "clip-broll", blur_faces: "yes" });
    expect((libraryDb().prepare("SELECT blur FROM assets WHERE id = 'clip-broll'").get() as { blur: string }).blur).toBe("yes");
    expect(rollOf("clip-broll").roll).toBe("b");
    expect(await tool(key, "media_update", { id: "clip-nico", title: "Mine now" })).toMatchObject({ error: true, text: "Not found, or not this account's." });
    const ext = ((await tool(key, "media_search", { q: "archive" })).value.files as Array<{ id: string }>)[0]!.id;
    expect(await tool(key, "media_update", { id: ext, title: "Renamed" })).toMatchObject({ error: true, text: "This clip is from a source a plug-in adds: it is changed where that source keeps it, not here." });
  });
});

describe("media_add_to_folder", () => {
  it("makes a plain folder by name and files the clips; a folder by its id takes more, and says what was already there", async () => {
    const made = (await tool(key, "media_add_to_folder", { name: "Tiny tumbles", clips: ["clip-talk", "clip-broll"] })).value;
    expect(made).toEqual({ folder: expect.stringMatching(/^col_/), name: "Tiny tumbles", made: true, added: 2 });
    expect((await folders()).find((f) => f.id === made.folder)).toMatchObject({ name: "Tiny tumbles", kind: "manual", count: 2 });
    const more = (await tool(key, "media_add_to_folder", { folder: made.folder, clips: ["clip-broll", "clip-long", "clip-nico"] })).value;
    expect(more).toEqual({ folder: made.folder, name: "Tiny tumbles", added: 1, note: "2 of the 3 were in it already, or are not clips of this library." });
    expect((await tool(key, "media_search", { folder: made.folder })).value.files.map((f: { id: string }) => f.id).sort()).toEqual(["clip-broll", "clip-long", "clip-talk"]);
  });

  it("makes a folder inside another; a parent that is no plain folder makes none, and parent never moves a folder there is", async () => {
    const outer = (await tool(key, "media_add_to_folder", { name: "Horizontal" })).value;
    const inner = (await tool(key, "media_add_to_folder", { name: "Long form", parent: outer.folder, clips: ["clip-long"] })).value;
    expect(inner).toEqual({ folder: expect.stringMatching(/^col_/), name: "Long form", made: true, inside: "Horizontal", added: 1 });
    const rows = await folders();
    expect(rows.find((f) => f.id === inner.folder)).toMatchObject({ parentId: outer.folder });
    expect(rows.find((f) => f.id === outer.folder)).toMatchObject({ parentId: null, count: 1 }); // its folders' clips count
    expect(await tool(key, "media_add_to_folder", { name: "Nowhere", parent: "col_nope" })).toMatchObject({ error: true, text: "parent is the id of a plain folder there is (media_folders, kind manual)." });
    expect((await tool(key, "media_add_to_folder", { folder: inner.folder, parent: outer.folder, clips: ["clip-talk"] })).error).toBe(true);
    expect((await folders()).length).toBe(rows.length);
  });

  it("media_folder_change renames a folder, moves it into another and back to the top, and deletes it: its clips stay in the library", async () => {
    const outer = (await tool(key, "media_add_to_folder", { name: "Vertical" })).value;
    const loose = (await tool(key, "media_add_to_folder", { name: "Vertical · Short form", clips: ["clip-broll"] })).value;
    expect((await tool(key, "media_folder_change", { folder: loose.folder, name: "Short form", parent: outer.folder })).value).toEqual({ folder: loose.folder, name: "Short form", inside: "Vertical" });
    expect((await folders()).find((f) => f.id === loose.folder)).toMatchObject({ name: "Short form", parentId: outer.folder });
    expect((await tool(key, "media_folder_change", { folder: outer.folder, parent: loose.folder })).error).toBe(true); // inside its own folder
    expect((await tool(key, "media_folder_change", { folder: loose.folder, parent: "top" })).value).toMatchObject({ inside: "the top level" });
    expect((await tool(key, "media_folder_change", { folder: loose.folder })).error).toBe(true);
    expect((await tool(key, "media_folder_change", { folder: loose.folder, delete: true })).value).toMatchObject({ deleted: true, name: "Short form" });
    expect((await folders()).some((f) => f.id === loose.folder)).toBe(false);
    expect((await tool(key, "media_search", { q: "" })).value.files.map((f: { id: string }) => f.id)).toContain("clip-broll");
    // a wrong delete is taken back: the folder with its clip in it again, once
    expect((await tool(key, "media_folder_change", { folder: loose.folder, restore: true })).value).toEqual({ folder: loose.folder, name: "Short form", restored: true });
    expect((await folders()).find((f) => f.id === loose.folder)).toMatchObject({ name: "Short form", count: 1 });
    expect((await tool(key, "media_folder_change", { folder: loose.folder, restore: true })).error).toBe(true);
    const { finalsCollectionId } = await import("../library/finals");
    expect((await tool(key, "media_folder_change", { folder: finalsCollectionId(LIB), delete: true })).error).toBe(true);
    expect((await tool(key, "media_folder_change", { folder: "col_nope", name: "X" })).error).toBe(true);
  });

  it("makes an empty plain folder by name with no clips, with no rule attached", async () => {
    const empty = (await tool(key, "media_add_to_folder", { name: "Waiting for footage" })).value;
    expect(empty).toEqual({ folder: expect.stringMatching(/^col_/), name: "Waiting for footage", made: true, added: 0 });
    const row = (await folders()).find((f) => f.id === empty.folder);
    expect(row).toMatchObject({ name: "Waiting for footage", kind: "manual", count: 0 });
    expect(row).not.toHaveProperty("rule");
  });

  it("never files into Finals, by id or by name, nor into a folder that fills itself, and a refusal makes no folder", async () => {
    const { finalsCollectionId } = await import("../library/finals");
    const finals = finalsCollectionId(LIB);
    const smart = await (await app.request(`/api/library/${LIB}/collections`, { method: "POST", ...json({ name: "A-roll", kind: "smart", query: { roll: "a" } }, { authorization: key }) })).json() as { id: string };
    const plain = (await folders()).find((f) => f.name === "Tiny tumbles")!;
    const before = (await folders()).length;
    const notFinals = "Finals is not a Media Library folder: a finished video goes there from Review or the Editor.";
    expect(await tool(key, "media_add_to_folder", { folder: finals, clips: ["clip-broll"] })).toMatchObject({ error: true, text: notFinals });
    expect(await tool(key, "media_add_to_folder", { name: "finals", clips: ["clip-broll"] })).toMatchObject({ error: true, text: notFinals });
    // the A-roll folder would file the clip as A-roll: the app sorts that, nobody switches it by hand
    expect(await tool(key, "media_add_to_folder", { folder: smart.id, clips: ["clip-broll"] })).toMatchObject({ error: true, text: '"A-roll" fills itself from a search: pick a plain folder (kind manual), or give name to make one.' });
    expect(rollOf("clip-broll")).toEqual({ roll: "b", filed_roll: null });
    const ext = ((await tool(key, "media_search", { q: "archive" })).value.files as Array<{ id: string }>)[0]!.id;
    expect(await tool(key, "media_add_to_folder", { name: "From the archive", clips: [ext] })).toMatchObject({ error: true, text: "A clip from a source a plug-in adds is not the Library's to file: leave those out." });
    expect((await tool(key, "media_add_to_folder", { name: "Both", folder: finals, clips: ["clip-broll"] })).error).toBe(true);
    expect((await tool(key, "media_add_to_folder", { folder: plain.id, clips: [] })).error).toBe(true);
    expect((await tool(key, "media_add_to_folder", { name: "Not a list", clips: "clip-broll" })).error).toBe(true);
    expect((await tool(key, "media_add_to_folder", { name: "Blank ids", clips: ["  "] })).error).toBe(true);
    expect(await tool(key, "media_add_to_folder", { folder: "col_nope", clips: ["clip-broll"] })).toMatchObject({ error: true, text: "No folder has that id: media_folders lists them." });
    expect((await folders()).length).toBe(before);
    expect((await get<{ items: unknown[] }>(`/api/library/${LIB}/assets?collectionId=${finals}`)).items).toEqual([]);
  });
});

describe("media_share", () => {
  const token = (link: string) => link.split("/library/s/")[1]!;
  const opened = async (link: string) => (await (await app.request(`/api/library/s/${token(link)}`)).json()) as { name: string; scope: string; items: Array<{ id: string; sourceUrl?: string }> };

  it("an AI key from outside gets the link at once: a clip to watch, a folder to watch and download", async () => {
    const one = (await tool(key, "media_share", { clip: "clip-talk" })).value;
    expect(one).toEqual({
      share_link: expect.stringMatching(/^http:\/\/localhost\/library\/s\/[A-Za-z0-9_-]{22}$/),
      shared: 'the clip "Beach talk to the camera"',
      viewers: "Anyone with the link can watch, no account needed, for 7 days",
      expires: expect.stringMatching(/^2\d{3}-\d\d-\d\d \d\d:\d\d UTC$/),
    });
    expect(await opened(one.share_link)).toMatchObject({ name: "Beach talk to the camera", scope: "view", items: [{ id: "clip-talk" }] });

    const tumbles = (await folders()).find((f) => f.name === "Tiny tumbles")!;
    const all = (await tool(key, "media_share", { folder: tumbles.id, download: true, days: 30 })).value;
    expect(all).toMatchObject({ shared: 'the folder "Tiny tumbles" (3 files)', viewers: "Anyone with the link can watch and download the files, no account needed, for 30 days" });
    const view = await opened(all.share_link);
    expect(view.scope).toBe("download");
    expect(view.items.map((i) => i.id).sort()).toEqual(["clip-broll", "clip-long", "clip-talk"]);
    // A download link alone cannot make a library's originals available.
    for (const item of view.items) expect(item.sourceUrl).toBeUndefined();
    const db = libraryDb();
    const { settings } = db.prepare("SELECT settings FROM libraries WHERE id = ?").get(LIB) as { settings: string | null };
    try {
      db.prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all') WHERE id = ?").run(LIB);
      const ready = await opened(all.share_link);
      expect(ready.items).toHaveLength(3);
      for (const item of ready.items) expect(item.sourceUrl).toBe(`/api/library/s/${token(all.share_link)}/media/${item.id}-v1/source`);
    } finally {
      db.prepare("UPDATE libraries SET settings = ? WHERE id = ?").run(settings, LIB);
    }
  });

  it("refuses what it cannot share, before anything is asked or made", async () => {
    const before = (await shares()).length;
    const { finalsCollectionId } = await import("../library/finals");
    const ext = ((await tool(key, "media_search", { q: "archive" })).value.files as Array<{ id: string }>)[0]!.id;
    expect(await tool(key, "media_share", {})).toMatchObject({ error: true, text: "Give clip (a clip's id) or folder (a folder's id), one of the two." });
    expect((await tool(key, "media_share", { clip: "clip-talk", folder: "x" })).error).toBe(true);
    expect(await tool(key, "media_share", { clip: "clip-talk", days: 400 })).toMatchObject({ error: true, text: "days is a whole number from 1 to 90." });
    expect(await tool(key, "media_share", { clip: "clip-nico" })).toMatchObject({ error: true, text: "Not found, or not this account's." });
    expect(await tool(key, "media_share", { folder: finalsCollectionId(LIB) })).toMatchObject({ error: true, text: "Finals is not a Media Library folder: share a clip, or one of the library's own folders." });
    expect(await tool(key, "media_share", { clip: ext })).toMatchObject({ error: true, text: "A clip from a source a plug-in adds is shared where that source keeps it, not here." });
    expect((await shares()).length).toBe(before);
  });

  /** The Mac takes the reply's job: its token is the assistant's own, for that reply only. */
  const claim = async () => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, { authorization: `Bearer ${mac.token}` }) })).json()) as { id: string; user: string; mcp: { token: string } };
  const viewOf = async (cookie: string) => (await (await app.request("/api/assistant", { headers: { cookie } })).json()) as AssistantView;
  const turn = async (cookie: string, text: string) => {
    expect((await app.request("/api/assistant/turn", { method: "POST", ...json({ text }, { cookie }) })).status).toBe(202);
    const job = await claim();
    return { job, token: `Bearer ${job.mcp.token}`, end: () => app.request(`/api/devices/relay/${job.id}/done`, { method: "POST", ...json({ text: "Done." }, { authorization: `Bearer ${mac.token}` }) }) };
  };
  const answer = (cookie: string, id: string, yes: boolean) => app.request(`/api/assistant/confirms/${id}`, { method: "POST", ...json({ yes }, { cookie }) });

  it("attaches authorized opening ranges to answers and rejects inaccessible replacements", async () => {
    const cookie = await cookieOf("ana");
    const t = await turn(cookie, "Show three possible openings");
    const choices = ["Jump", "Turn", "Roll", "Choose for me"];
    const openings = [0, 5, 10].map(in_s => ({ version_id: "clip-talk-v1", in_s, out_s: in_s + 3 }));
    expect((await tool(t.token, "offer_choices", { choices, openings })).error).toBe(false);
    expect((await tool(t.token, "offer_choices", { choices: ["Jump", "  ", "Roll"], openings: openings.slice(0, 2) })).error).toBe(true);
    for (const bad of [{ version_id: "clip-nico-v1" }, { out_s: 99 }]) {
      expect((await tool(t.token, "offer_choices", { choices, openings: [{ ...openings[0], ...bad }] })).error).toBe(true);
    }
    await t.end();
    const reply = (await viewOf(cookie)).messages.at(-1)!;
    expect(reply.choices).toEqual(choices);
    expect(reply.media?.map(m => [m.title, m.opening?.start, m.opening?.end])).toEqual([["Jump", 0, 3], ["Turn", 5, 8], ["Roll", 10, 13]]);
    const choice = await turn(cookie, "Turn");
    await choice.end();
    expect((await viewOf(cookie)).messages.at(-2)?.openingChoice?.opening).toMatchObject({ versionId: "clip-talk-v1", start: 5, end: 8 });
    const after = await turn(cookie, "Recall that selection");
    const history = await tool(after.token, "chat_history");
    expect(history.text).toContain("selected opening clip-talk-v1, 5–8s");
    await after.end();
  });

  it("retains the requested timeline, actual coverage and revision separately from playback time", async () => {
    const { mkdirSync } = await import("node:fs");
    const { rangeFile } = await import("../editor/range-preview");
    const { randomUUID } = await import("node:crypto");
    const { id: edit } = (await tool(key, "timeline_compose", { short: { version_id: "clip-talk-v1" }, render: false })).value;
    const artifact = randomUUID(), file = rangeFile(edit, artifact);
    const requested = { in_s: 32, out_s: 35, handles_s: 1 };
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "");
    writeFileSync(file + ".json", JSON.stringify({ id: edit, draft: "v1", artifact, revision: 7, requested,
      coverage: { frames: 150, fps: 30, in_s: 31, out_s: 36 } }));
    const cookie = await cookieOf("ana");
    const offer = await turn(cookie, "Show the ending");
    const result = await tool(offer.token, "offer_choices", { choices: ["Ending", "Another"], openings: [{ edit, version: "v1", artifact }] });
    expect(result.error, result.text).toBe(false);
    await offer.end();
    const selection = await turn(cookie, "Ending");
    await selection.end();
    expect((await viewOf(cookie)).messages.at(-2)?.openingChoice?.opening).toEqual({ start: 0, end: 5,
      timeline: { edit, version: "v1", artifact, revision: 7, requested, in_s: 31, out_s: 36 } });
  });

  it("in the assistant it asks first, naming the clip: no link until Yes, the link on the card after it, none on No", async () => {
    const cookie = await cookieOf("ana");
    const before = (await shares()).length;
    const t = await turn(cookie, "Send my editor a link to the beach talk");
    // the assistant's own search reaches the plug-in's source too, as the account the reply is for
    tiny.seen.length = 0;
    expect((await tool(t.token, "media_search", { q: "archive" })).value.sources).toEqual(["Library", "Tiny archive"]);
    expect(tiny.seen).toEqual([{ user: "ana", q: "archive", authorization: t.token, cookie: null }]);

    const asked = await tool(t.token, "media_share", { clip: "clip-talk" });
    expect(asked.error).toBe(false);
    expect(asked.text).toContain('Asked the user: "Make a public link to the clip "Beach talk to the camera"? Anyone with the link can watch, no account needed, for 7 days." Nothing has been changed.');
    await tool(t.token, "media_share", { folder: (await folders()).find((f) => f.name === "Tiny tumbles")!.id, download: true });
    // what it checks before it asks still answers at once
    expect(await tool(t.token, "media_share", { clip: "clip-nico" })).toMatchObject({ error: true, text: "Not found, or not this account's." });
    await t.end();
    expect((await shares()).length).toBe(before);

    const reply = (await viewOf(cookie)).messages.at(-1)!;
    expect(reply.steps).toEqual(["Searching the Media Library", "Making a share link"]);
    expect(reply.confirms!.map((q) => [q.question, q.status])).toEqual([
      ['Make a public link to the clip "Beach talk to the camera"? Anyone with the link can watch, no account needed, for 7 days.', "waiting"],
      ['Make a public link to the folder "Tiny tumbles" (3 files)? Anyone with the link can watch and download the files, no account needed, for 7 days.', "waiting"],
    ]);

    expect((await answer(cookie, reply.confirms![1]!.id, false)).status).toBe(200);
    expect((await shares()).length).toBe(before);
    expect((await answer(cookie, reply.confirms![0]!.id, true)).status).toBe(200);
    const card = (await viewOf(cookie)).messages.at(-1)!.confirms![0]!;
    expect(card.status).toBe("done");
    // the card keeps the start of the answer: the whole link is in it
    const link = /http:\/\/localhost\/library\/s\/[A-Za-z0-9_-]{22}(?=")/.exec(card.result!)![0];
    expect(await opened(link)).toMatchObject({ scope: "view", items: [{ id: "clip-talk" }] });
    expect((await shares()).length).toBe(before + 1);

    const next = await turn(cookie, "And?");
    expect(next.job.user).toContain(`yes, done: { "share_link": "${link}"`);
    expect(next.job.user).toContain('"Make a public link to the folder "Tiny tumbles" (3 files)? Anyone with the link can watch and download the files, no account needed, for 7 days." → the user said no]');
    await next.end();
  });

  it("on a server on the person's own computer with no address on the internet, the question and the answer say the link opens here only", async () => {
    const cookie = await cookieOf("ana");
    process.env.CT_LOCAL = "1";
    try {
      const t = await turn(cookie, "A link to the waves");
      await tool(t.token, "media_share", { clip: "clip-broll" });
      await t.end();
      const card = (await viewOf(cookie)).messages.at(-1)!.confirms![0]!;
      expect(card.question).toBe('Make a public link to the clip "Beach waves at dusk"? Anyone with the link can watch, no account needed, for 7 days. The link opens only on this computer and its network.');
      expect((await answer(cookie, card.id, true)).status).toBe(200);
      const done = (await viewOf(cookie)).messages.at(-1)!.confirms![0]!;
      expect(done.status).toBe("done");
      expect(done.result).toMatch(/^\{ "share_link": "http:\/\/localhost\/library\/s\/[A-Za-z0-9_-]{22}", "note": "This link opens only on this computer and its network\./);
      // with an address on the internet the note goes, and the link starts with that address
      process.env.PUBLIC_ORIGIN = "https://tools.example.com";
      const out = (await tool(key, "media_share", { clip: "clip-broll" })).value;
      expect(out.note).toBeUndefined();
      expect(out.share_link).toMatch(/^https:\/\/tools\.example\.com\/library\/s\//);
    } finally {
      delete process.env.CT_LOCAL;
      delete process.env.PUBLIC_ORIGIN;
    }
  });
});

describe("narration timing", () => {
  it("auditions selected source audio in order with pagination and no access to another library", async () => {
    const { execFileSync } = await import("node:child_process");
    const { ffmpegCommand } = await import("../ffmpeg-runtime");
    const { blobs } = await import("../library/db");
    const db = libraryDb();
    const file = path.join(process.env.DATA_DIR!, "audition.wav");
    const src = `libraries/${LIB}/assets/audition/v1/source.wav`;
    execFileSync(ffmpegCommand(), ["-v", "error", "-f", "lavfi", "-i", "sine=duration=32", file]);
    await blobs.put(src, file);
    const old = process.env.CT_LOCAL;
    const settings = db.prepare("SELECT settings FROM libraries WHERE id=?").get(LIB) as { settings: string | null };
    try {
      process.env.CT_LOCAL = "1";
      db.prepare("UPDATE libraries SET settings=json_set(COALESCE(settings,'{}'), '$.upload', 'all') WHERE id=?").run(LIB);
      db.prepare("INSERT INTO assets (id,library_id,kind,title,current_version_id,created_by,created_at) VALUES ('audition',?,'audio','Take','audition-v1','ana',100)").run(LIB);
      db.prepare("INSERT INTO asset_versions (id,asset_id,n,source_key,bytes,sha256,mime,probe,state,created_by,created_at) VALUES ('audition-v1','audition',1,?,1000,'audition-h','audio/wav',?,'ready','ana',100)").run(src, JSON.stringify({ duration: 32, hasAudio: true }));
      const args = { version_ids: ["audition-v1", "audition-v1"], audition: true, ranges: [{in_s: 1, out_s: 2}, {in_s: 0, out_s: 31}] };
      const first = await tool(key, "voice_check", args);
      expect(first.value.clips).toMatchObject([{take: 1, in_s: 1, out_s: 2}, {take: 2, in_s: 0, out_s: 29}]);
      const audio = first.content.filter(b => b.type === "audio");
      expect(audio).toHaveLength(2);
      expect(audio[0]?.mimeType).toBe("audio/mpeg");
      expect(Buffer.from(audio[0]!.data!, "base64").length).toBeGreaterThan(10000);
      expect(first.value.next_audition_offset_s).toBe(30);
      const second = await tool(key, "voice_check", { ...args, audition_offset_s: 30 });
      expect(second.value.clips).toMatchObject([{take: 2, in_s: 29, out_s: 31}]);
      expect(second.value.next_audition_offset_s).toBeUndefined();
      const other = await tool(nicoKey, "voice_check", args);
      expect(other.content.some(c => c.type === "audio")).toBe(false);
      expect(other.value.clips[0]).toMatchObject({ unavailable: true });
      expect((await tool(key, "voice_check", { ...args, ranges: undefined })).error).toBe(true);
    } finally {
      if (old === undefined) delete process.env.CT_LOCAL;
      else process.env.CT_LOCAL = old;
      db.prepare("UPDATE libraries SET settings=? WHERE id=?").run(settings.settings, LIB);
      db.prepare("DELETE FROM asset_versions WHERE id='audition-v1'").run();
      db.prepare("DELETE FROM assets WHERE id='audition'").run();
    }
  });

  it("prepares a missing waveform only on request, in the current library, without queuing a transcript", async () => {
    const id = "clip-broll-v1";
    const jobs = () => libraryDb().prepare("SELECT kind, state FROM jobs WHERE version_id = ?").all(id);
    const before = jobs();
    const args = { version_ids: [id, id] };
    try {
      await tool(key, "voice_check", args);
      expect(jobs()).toEqual(before);
      expect((await tool(nicoKey, "voice_prepare", args)).value).toMatchObject({ pending: [], unavailable: [id] });
      expect(jobs()).toEqual(before);
      expect((await tool(key, "voice_prepare", args)).value).toMatchObject({ pending: [id], unavailable: [] });
      await tool(key, "voice_prepare", args);
      expect(jobs()).toEqual([...before, { kind: "wave", state: "queued" }]);
    } finally {
      libraryDb().prepare("DELETE FROM jobs WHERE version_id = ? AND kind = 'wave'").run(id);
    }
  });

  it("repairs a completed wave with no samples but keeps an actual quiet recording", async () => {
    const { blobs } = await import("../library/db");
    const id = "clip-broll-v1";
    const db = libraryDb();
    const args = { version_ids: [id] };
    const save = async (key: string, peaks: number[]) => {
      const file = path.join(process.env.DATA_DIR!, "wave.json");
      writeFileSync(file, JSON.stringify({ perSecond: 10, peaks }));
      await blobs.put(key, file);
      db.prepare("INSERT OR REPLACE INTO derivatives (version_id, kind, storage_key) VALUES (?, 'wave', ?)").run(id, key);
    };
    try {
      await save("fixtures/absent.json", []);
      db.prepare("INSERT INTO jobs (library_id, version_id, kind, state, actor) VALUES (?, ?, 'wave', 'done', 'ana')").run(LIB, id);
      expect((await tool(key, "voice_prepare", args)).value).toMatchObject({ pending: [id] });
      expect(db.prepare("SELECT state FROM jobs WHERE version_id = ? AND kind = 'wave'").get(id)).toEqual({ state: "queued" });
      await save("fixtures/quiet.json", [0, 0, 0]);
      expect((await tool(key, "voice_prepare", args)).value).toMatchObject({ ready: [id], pending: [] });
    } finally {
      db.prepare("DELETE FROM jobs WHERE version_id = ? AND kind = 'wave'").run(id);
      db.prepare("DELETE FROM derivatives WHERE version_id = ? AND kind = 'wave'").run(id);
    }
  });

  it("uses word precision when available, and never joins across a missing take", async () => {
    const words = [{ w: "Today", s: 0.21, e: 0.54 }, { w: "we", s: 1.67, e: 1.95 }];
    const set = libraryDb().prepare("UPDATE transcripts SET words = ? WHERE version_id = 'clip-talk-v1'");
    set.run(JSON.stringify(words));
    try {
      const timed = (await tool(key, "media_get", { version_id: "clip-talk-v1", timing: "words" })).value;
      expect(timed).toMatchObject({ timing: "words", timestamps: [[0.21, 0.54, "Today"], [1.67, 1.95, "we"]] });
      const args = { version_ids: ["clip-talk-v1", "missing", "clip-talk-v1"] };
      const check = (await tool(key, "voice_check", args)).value;
      expect(check.takes[0]).toMatchObject({ basis: "words", leading_s: 0.21, pauses: [{ duration_s: 1.13 }] });
      expect(check.takes[1]).toMatchObject({ unavailable: true });
      expect(check.joins.map((j: { total_s: number | null }) => j.total_s)).toEqual([null, null]);
      expect((await tool(key, "voice_check", { ...args, padding_s: [0.1] })).error).toBe(true);
      const pair = { version_ids: ["clip-talk-v1", "clip-talk-v1"], ranges: [{ in_s: 0, out_s: 0.7 }, { in_s: 1.5, out_s: 2 }] };
      const cut = (await tool(key, "voice_check", { ...pair, target_s: 0.25, padding_s: [-0.03] })).value;
      expect(cut.joins).toMatchObject([{ total_s: 0.3, over_target_s: 0.05 }]);
      expect((await tool(key, "voice_check", { ...pair, ranges: [] })).error).toBe(true);
    } finally {
      set.run(null);
    }
    const fallback = (await tool(key, "media_get", { id: "clip-talk", timing: "words", timing_offset: 1 })).value;
    expect(fallback).toMatchObject({ timing: "segments", timestamps: [[4, 8, "Tuck the chin before the mat."]] });
  });
});

describe("media_inspect", () => {
  it("batch-inspects mixed orientations, speechShare, shots, transcripts, and shootSummary while enforcing workspace access", async () => {
    const db = libraryDb();
    const at = Date.parse("2026-11-11T12:00:00Z");
    const addExtra = (id: string, kind: string, title: string, probe: object, opts: { roll?: "a" | "b"; bytes?: number } = {}) => {
      db.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, roll) VALUES (?, ?, ?, ?, ?, 'ana', ?, ?)").run(
        id,
        LIB,
        kind,
        title,
        `${id}-v1`,
        at,
        opts.roll ?? null,
      );
      db.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, probe, state, created_by, created_at) VALUES (?, ?, 1, 'k', ?, ?, 'video/mp4', ?, 'ready', 'ana', ?)").run(
        `${id}-v1`,
        id,
        opts.bytes ?? 1000,
        `h-${id}`,
        JSON.stringify(probe),
        at,
      );
    };
    addExtra("clip-portrait", "video", "Phone vertical", { width: 1920, height: 1080, rotation: 90, duration: 10, fps: 30, vcodec: "hevc", hasAudio: false, colorTransfer: "arib-std-b67" }, { roll: "b", bytes: 5000 });
    addExtra("clip-photo", "image", "Mat photo", { width: 1200, height: 1200 }, { bytes: 2000 });
    addExtra("clip-audio", "audio", "Voiceover", { duration: 20, acodec: "aac", hasAudio: true, audioChannels: 1 }, { bytes: 3000 });
    // Seed a stretch (shot) on clip-portrait-v1
    db.prepare(
      "INSERT INTO stretches (version_id, seg, a, b, motion, tags, text, quality, flaws, camera, source, created_at) VALUES ('clip-portrait-v1', 0, 0, 4.5, 0.2, '[]', 'Wide shot of the mat', 0.9, '[]', 'static', 'ai', 100), ('clip-portrait-v1', 1, 4.5, 10, 0.8, '[]', 'Shaky pan', 0.3, '[\"shaky\"]', 'pan-left', 'ai', 100)",
    ).run();

    const out = (
      await tool(key, "media_inspect", {
        version_ids: ["clip-talk-v1", "clip-portrait-v1", "clip-photo-v1", "clip-audio-v1", "clip-nico-v1"],
        include_shots: true,
        reference_profile: true,
        transcript_chars_per_clip: 200,
      })
    ).value;

    // clip-nico-v1 belongs to another user's workspace and must be treated as missing
    expect(out.missing).toEqual(["clip-nico-v1"]);
    expect(out.clips.map((c: { versionId: string }) => c.versionId)).toEqual(["clip-talk-v1", "clip-portrait-v1", "clip-photo-v1", "clip-audio-v1"]);

    const talk = out.clips[0];
    expect(talk.speechShare).toBeCloseTo(8 / 42, 3);
    expect(talk.transcript).toBe("[00:00-00:04] Today we practise the forward roll.\n[00:04-00:08] Tuck the chin before the mat.");
    expect(talk.probe).toMatchObject({ width: 1920, height: 1080, orientation: "landscape", hasVideo: true, hasAudio: true });

    const portrait = out.clips[1];
    expect(portrait.reference_profile).toMatchObject({ stretch_seconds: { median: 5 }, cameras: { static: 1, "pan-left": 1 } });
    expect(portrait.probe).toMatchObject({ width: 1080, height: 1920, orientation: "portrait", isHdr: true, hasAudio: false });
    expect(portrait.speechShare).toBe(0);
    expect(portrait.shots).toEqual([
      { seg: 0, startS: 0, endS: 4.5, clean: true, description: "Wide shot of the mat", quality: 0.9, camera: "static" },
      { seg: 1, startS: 4.5, endS: 10, clean: false, flaws: ["shaky"], description: "Shaky pan", quality: 0.3, camera: "pan-left" },
    ]);

    expect(out.shootSummary).toEqual({
      clipCount: 4,
      totalDurationS: 72,
      orientations: { portrait: 1, landscape: 1, square: 1 },
      mixedOrientation: true,
      hasSpeech: true,
      speechClipCount: 1,
      silentClipCount: 2,
      stillCount: 1,
      audioOnlyCount: 1,
      dominantResolution: "1920x1080",
    });

    // include_transcripts: false omits transcripts; invalid counts rejected
    const small = (await tool(key, "media_inspect", { version_ids: ["clip-talk-v1"], reference_profile: true, transcript_chars_per_clip: 1 })).value.clips[0];
    expect(small.transcript).toHaveLength(1);
    expect(small.reference_profile.first_speech_s).toBe(0);
    expect(JSON.stringify(small.reference_profile)).not.toContain("forward roll");
    const noText = (await tool(key, "media_inspect", { version_ids: ["clip-talk-v1"], include_transcripts: false })).value;
    expect(noText.clips[0].transcript).toBeUndefined();
    expect(noText.clips[0].shots).toBeUndefined();
    expect((await tool(key, "media_inspect", { version_ids: [] })).error).toBe(true);
    expect((await tool(key, "media_inspect", { version_ids: Array.from({ length: 101 }, (_, i) => `v_${i}`) })).error).toBe(true);
  });
});

describe("media_look", () => {
  it("extracts bounded JPEG frames for videos and still images, and enforces access and kind checks", async () => {
    const { execFileSync } = await import("node:child_process");
    const { ffmpegCommand } = await import("../ffmpeg-runtime");
    const { blobs } = await import("../library/db");
    const ff = ffmpegCommand();
    const dir = mkdtempSync(path.join(tmpdir(), "media-look-"));
    const vidFile = path.join(dir, "sample.mp4");
    const imgFile = path.join(dir, "sample.png");
    execFileSync(ff, ["-y", "-f", "lavfi", "-i", "testsrc=duration=2:size=1280x720:rate=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", vidFile], { stdio: "pipe" });
    execFileSync(ff, ["-y", "-f", "lavfi", "-i", "color=c=blue:s=1200x800", "-frames:v", "1", imgFile], { stdio: "pipe" });

    const vidKey = `libraries/${LIB}/assets/clip-look-vid/v1/source.mp4`;
    const imgKey = `libraries/${LIB}/assets/clip-look-img/v1/source.png`;
    await blobs.put(vidKey, vidFile);
    await blobs.put(imgKey, imgFile);

    const db = libraryDb();
    db.prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.upload', 'all') WHERE id = ?").run(LIB);
    db.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('clip-look-vid', ?, 'video', 'Test Bars', 'clip-look-vid-v1', 'ana', 100)").run(LIB);
    db.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, probe, state, created_by, created_at) VALUES ('clip-look-vid-v1', 'clip-look-vid', 1, ?, 1000, 'h-lv', 'video/mp4', ?, 'ready', 'ana', 100)").run(
      vidKey,
      JSON.stringify({ width: 1280, height: 720, duration: 2, fps: 10, vcodec: "h264", hasAudio: false }),
    );
    db.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES ('clip-look-img', ?, 'image', 'Blue Frame', 'clip-look-img-v1', 'ana', 100)").run(LIB);
    db.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, probe, state, created_by, created_at) VALUES ('clip-look-img-v1', 'clip-look-img', 1, ?, 500, 'h-li', 'image/png', ?, 'ready', 'ana', 100)").run(
      imgKey,
      JSON.stringify({ width: 1200, height: 800 }),
    );

    // Default video sampling (2s clip -> 2 evenly spaced frames)
    const defaultLook = await tool(key, "media_look", { version_id: "clip-look-vid-v1" });
    expect(defaultLook.error).toBe(false);
    expect(defaultLook.value.frames).toHaveLength(2);
    const defaultImgs = defaultLook.content.filter((c) => c.type === "image");
    expect(defaultImgs).toHaveLength(2);
    for (const img of defaultImgs) {
      expect(img.mimeType).toBe("image/jpeg");
      const raw = Buffer.from(img.data!, "base64");
      expect(raw[0]).toBe(0xff);
      expect(raw[1]).toBe(0xd8);
    }

    // Explicit timestamps
    const explicitLook = await tool(key, "media_look", { version_id: "clip-look-vid-v1", times_s: [0.25, 1.5] });
    expect(explicitLook.error).toBe(false);
    expect(explicitLook.value.frames.map((f: { requested_s: number }) => f.requested_s)).toEqual([0.25, 1.5]);
    for (const f of explicitLook.value.frames) {
      expect(f.atS).toBeGreaterThanOrEqual(f.requested_s - 0.000001);
      expect(f.atS).toBeLessThan(f.requested_s + 0.1);
    }
    expect(explicitLook.content.filter((c) => c.type === "image")).toHaveLength(2);

    // Still image returns a single JPEG frame directly
    const imgLook = await tool(key, "media_look", { version_id: "clip-look-img-v1" });
    expect(imgLook.error).toBe(false);
    const stillImgs = imgLook.content.filter((c) => c.type === "image");
    expect(stillImgs).toHaveLength(1);
    expect(stillImgs[0]!.mimeType).toBe("image/jpeg");
    const stillBuf = Buffer.from(stillImgs[0]!.data!, "base64");
    expect(stillBuf[0]).toBe(0xff);
    expect(stillBuf[1]).toBe(0xd8);

    // A thumbnail cannot stand in for the requested frames on a remote computer.
    db.prepare("UPDATE asset_versions SET mac_path='/footage/scene.mp4' WHERE id='clip-look-vid-v1'").run();
    db.prepare("INSERT OR REPLACE INTO derivatives (version_id, kind, storage_key) VALUES ('clip-look-vid-v1', 'thumb', ?)").run(imgKey);
    const fallback = await tool(key, "media_look", { version_id: "clip-look-vid-v1", times_s: [0.25, 1.5] });
    expect(fallback.value).toMatchObject({ thumbnail_only: true, requested_s: [0.25, 1.5], note: expect.stringContaining("original") });
    expect(fallback.value.frames).toHaveLength(1);
    expect(fallback.value.frames[0].atS).toBeUndefined();

    // Access isolation, audio rejection, and >12 timestamp cap
    expect(await tool(key, "media_look", { version_id: "clip-nico-v1" })).toMatchObject({ error: true, text: "Not found, or not this account's." });
    expect(await tool(nicoKey, "media_look", { version_id: "clip-look-vid-v1" })).toMatchObject({ error: true, text: "Not found, or not this account's." });
    expect(await tool(key, "media_look", { version_id: "clip-audio-v1" })).toMatchObject({ error: true, text: "media_look only works on video and image clips." });
    expect((await tool(key, "media_look", { version_id: "clip-look-vid-v1", times_s: Array.from({ length: 13 }, (_, i) => i * 0.1) })).error).toBe(true);
  });
});


it("plans a short without writing, stages it in one call, then restores just one quiet join", async () => {
  seed("lesson", "Three steps");
  const id = "lesson-v1";
  const words = [0, 2, 4, 6].map((s, i) => ({ s, e: s + 0.5, w: "step" + i }));
  saveTranscript(libraryDb(), id, "test", "en", [{ start: 0, end: 7, text: "Three steps" }], words);
  const { storeStretches } = await import("../library/stretches");
  storeStretches(libraryDb(), id, [{ a: 0, b: 2, motion: 0.1 }, { a: 2, b: 4, motion: 0.8 }, { a: 4, b: 7, motion: 0.1 }]);
  const short = { version_id: id, out_s: 7, pauses: "still" };
  const compose = (args: object) => tool(key, "timeline_compose", { ...args, render: false });
  expect((await compose({ short: { version_id: "clip-nico-v1" } })).error).toBe(true);
  const plan = await compose({ short: { ...short, plan_only: true } });
  expect(plan.error, plan.text).toBe(false);
  expect(plan.value).toMatchObject({ saved: false, basis: "words", caption_words: 4, pauses: [{ reason: "cut" }, { reason: "motion" }, { reason: "cut" }] });
  const done = await compose({ short });
  expect(done.error, done.text).toBe(false);
  expect(done.value).toMatchObject({ staged: true, width: 1080, height: 1920, tracks: ["V1:3", "A1:3"] });
  const edit = done.value.id;
  const restore_pause = done.value.short.pauses[0].restore_pause;
  const restored = await compose({ edit, restore_pause });
  expect(restored.error, restored.text).toBe(false);
  expect(restored.value.duration_s).toBeCloseTo(5.7, 1);
  expect((await compose({ edit, restore_pause })).error).toBe(true);
  const draft = await get<import("../../contracts/editor").Draft>(`/api/editor/${edit}/drafts/v1`);
  const tracks = draft.timeline.tracks;
  expect(tracks.A1.items.map(i => [i.rec, i.len])).toEqual(tracks.V1.items.map(i => [i.rec, i.len]));
  expect(tracks.A1.items.flatMap(i => i.captionWords ?? [])).toHaveLength(4);
});

it("omits voice and links on a measured silent video", async () => {
  seed("silent-shot", "Silent");
  libraryDb().prepare("UPDATE asset_versions SET probe=? WHERE id=?").run(
    JSON.stringify({ width: 320, height: 180, fps: 30, duration: 4, vcodec: "h264", hasAudio: false }), "silent-shot-v1");
  const result = await tool(key, "timeline_compose", { short: { version_id: "silent-shot-v1", plan_only: true } });
  expect(result.value).toMatchObject({ audio_track: false, tracks: { A1: [] } });
  expect(result.value.tracks.V1[0]).not.toHaveProperty("link");
});

it("reports the exact kept word boundary and restores it across frame rates", async () => {
  seed("mixed", "Mixed rates");
  const id = "mixed-v1";
  saveTranscript(libraryDb(), id, "test", "en", [], [{ w: "One", s: 0.3, e: 0.7 }, { w: "Two", s: 2, e: 2.6 }]);
  const edges = await tool(key, "timeline_compose", { fps: 25,
    short: { version_id: id, in_s: 0.012, out_s: 0.7, plan_only: true } });
  expect(edges.value).toMatchObject({ requested_s: [0.012, 0.7], source_s: [0, 0.72], edge_words: [], caption_words: 1 });
  const done = await tool(key, "timeline_compose", { fps: 25, render: false,
    short: { version_id: id, out_s: 3, pauses: "quiet", padding_s: 0 } });
  expect(done.error, done.text).toBe(false);
  const pause = done.value.short.pauses[0];
  expect(pause.join_frame).toBe(18);
  expect(pause.removed_s[0]).toBeCloseTo(18 / 25);
  expect(pause.restore_pause.prev_out).toBeCloseTo(21.6);
  const restored = await tool(key, "timeline_compose", { edit: done.value.id, render: false, restore_pause: pause.restore_pause });
  expect(restored.value.duration_s).toBe(3);
});

it("compares individual quiet spans inside the same shot and exposes missing evidence", async () => {
  seed("demo", "Quiet demonstration");
  const id = "demo-v1";
  const words = [0, 2, 4].map(s => ({ s, e: s + 0.5, w: "Here" }));
  const db = libraryDb();
  saveTranscript(db, id, "test", "en", [], words);
  const inspect = async (short = {}) => (await tool(key, "timeline_compose", {
    short: { version_id: id, out_s: 5, pauses: "still", plan_only: true, ...short },
  })).value;
  expect((await inspect()).pauses.map((p: { reason: string }) => p.reason)).toEqual(["unknown_motion", "unknown_motion"]);
  const { takeSignal } = await import("../library/stretches");
  const step = Array(50).fill(0);
  step[10] = 0.2;
  takeSignal(db, id, 5, { fps: 10, step, cut: Array(50).fill(0), lag: Array(50).fill(0) });
  const check = await tool(key, "voice_check", { version_ids: [id], motion: true });
  expect(check.value.takes[0].pauses).toMatchObject([{ peak_delta: 51, motion_fps: 10 }, { peak_delta: 0 }]);
  expect(await inspect()).toMatchObject({ pauses: [{ peak_delta: 51, reason: "motion" }, { peak_delta: 0, reason: "cut" }] });
  expect(await inspect({ keep_at_s: [3], pauses: "quiet", captions: false })).toMatchObject({
    captions: "off", pauses: [{ reason: "cut" }, { reason: "selected" }],
  });
  const sample = async (in_s: number, out_s: number) => (await tool(key, "voice_check", {
    version_ids: [id], ranges: [{ in_s, out_s }], motion_samples: true,
  })).value.takes[0].range_motion;
  expect(await sample(0.8, 1.2)).toMatchObject({ motion_basis: "sampled_frames",
    samples: { first_frame: 8, fps: 10, grey_deltas: [0, 0, 51, 0] } });
  const partial = Array(20).fill(0);
  takeSignal(db, id, 5, { fps: 10, step: partial, cut: partial, lag: partial });
  expect(await sample(3, 4)).toMatchObject({ motion_basis: "unknown", samples: null });
  expect(await inspect()).toMatchObject({ pauses: [
    { peak_delta: 0, reason: "cut" }, { peak_delta: null, motion: null, reason: "unknown_motion" },
  ] });
});

it("queues a captioned short from one call and reads back the rendered picture and sound", async () => {
  const { execFileSync } = await import("node:child_process");
  const { ffmpegCommand } = await import("../ffmpeg-runtime");
  const { blobs } = await import("../library/db");
  const { tick } = await import("../editor/worker");
  const { readStep } = await import("../editor/store");
  const file = path.join(process.env.DATA_DIR!, "take.mp4");
  execFileSync(ffmpegCommand(), ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=320x180:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
  seed("quick-take", "Take");
  const id = "quick-take-v1", db = libraryDb();
  const source = `libraries/${LIB}/v/${id}/source.mp4`;
  const { bytes } = await blobs.put(source, file);
  db.prepare("UPDATE asset_versions SET source_key=?, bytes=?, probe=? WHERE id=?").run(source, bytes,
    JSON.stringify({ width: 320, height: 180, duration: 3, fps: 30, vcodec: "h264", acodec: "aac" }), id);
  saveTranscript(db, id, "test", "en", [], [{ w: "Turn", s: 0.1, e: 0.5 }, { w: "Jump", s: 2, e: 2.5 }]);
  const done = await tool(key, "timeline_compose", { short: { version_id: id, pauses: "quiet" }, width: 180, height: 320,
    caption_style: { font: "Inter-Bold.ttf", emphasis: ["Jump"], emphasis_color: "#ffae00", y: 0.72 } });
  expect(done.error, done.text).toBe(false);
  expect(done.value).toMatchObject({ queued: true, short: { caption_words: 2 } });
  const edit = done.value.id;
  let now = 10 ** 13;
  await vi.waitFor(async () => {
    await tick(now += 60_000);
    expect(readStep(edit, "review")?.v1?.measured).toMatchObject({ width: 180, height: 320, audio: true, fps: 30, lufs: expect.any(Number) });
  }, { timeout: 20_000, interval: 100 });
  expect(readStep(edit, "review")!.v1!.measured!.duration_s).toBeCloseTo(1.7, 1);
  const pair = await tool(key, "scene_inspect", { samples: 3, audition: true, ranges: [
    { version_id: id, start_s: 0.1, end_s: 0.7 }, { edit, version: "v1", start_s: 0.3, end_s: 0.9 },
  ] });
  expect(pair.error, pair.text).toBe(false);
  expect(pair.content.filter(b => b.type === "audio")).toHaveLength(2);
  expect(pair.content.filter(b => b.type === "image")).toHaveLength(2);
  const { jobsOf, readDraft } = await import("../editor/store");
  const { BACKGROUND_KINDS } = await import("../editor/ended");
  await vi.waitFor(async () => {
    await tick(now += 60_000);
    expect(jobsOf(edit).filter(j => !BACKGROUND_KINDS.has(j.kind) && ["queued", "running"].includes(j.state))).toEqual([]);
  }, { timeout: 5000 });
  const { exportGaps, handoverReadme } = await import("../editor/carry");
  const timeline = readDraft(edit, "v1")!.timeline;
  const gaps = exportGaps(timeline);
  expect(gaps.resolve).toContain("words on screen");
  expect(handoverReadme("Cut", timeline, gaps)).toContain("Cut.srt");
  const style = (caption_style: object) => tool(key, "timeline_compose", { edit, caption_style, render: false });
  expect((await style({ font: "../bad.ttf" })).error).toBe(true);
  const styled = await style({ offset_s: 0.15 });
  expect(styled.error, styled.text).toBe(false);
  expect(readDraft(edit, "v1")!.timeline.tracks.A1.items[0]?.captionStyle).toMatchObject({ y: 0.72, offset_s: 0.15 });
  const srt = async () => (await app.request(`/api/editor/${edit}/drafts/v1/export?format=srt`, { headers: { authorization: key } })).text();
  expect(await srt()).toContain("00:00:00,250 --> 00:00:00,650\nTurn");
  expect(await srt()).toContain("Jump");
  expect((await style({ visible: false })).error).toBe(false);
  expect(await srt()).toBe("");
}, 30_000);
