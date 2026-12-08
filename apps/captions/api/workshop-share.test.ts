import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dataDir = mkdtempSync(path.join(tmpdir(), "ws-share-"));
process.env.DATA_DIR = dataDir;
const { Hono } = await import("hono");
const { workshopApp, workshopShareApp } = await import("./workshop");

const session = "aaaaaaaa-0000-4000-8000-000000000001";
const sdir = path.join(dataDir, "workshop", "sessions", session);
mkdirSync(path.join(sdir, "docs"), { recursive: true });
writeFileSync(path.join(sdir, "meta.json"), JSON.stringify({ id: session, owner: "alex", title: "Strength training", query: "", sources: [], drafts: [], createdAt: 1, updatedAt: 1 }));
const doc = (id: string, kind: string, title: string, blocks: string[], extra = {}) =>
  writeFileSync(
    path.join(sdir, "docs", `${id}.json`),
    JSON.stringify({ id, sessionId: session, kind, title, frameworkIds: [], versions: [], nextBlock: blocks.length + 1, nextVersion: 1, createdAt: 1, updatedAt: 2, blocks: blocks.map((text, i) => ({ id: `b${i + 1}`, text, author: "user", at: 1 })), ...extra }),
  );
doc("cccccccc-0000-4000-8000-000000000001", "carousel", "Carousel", ["This is why your sample needs a **clear plan**", "(BUT) Before…"], { caption: { text: "Saved for later.", author: "user", at: 1 } });
doc("cccccccc-0000-4000-8000-000000000002", "reel", "Reel script", ["So our sample has its own plan."]);
doc("cccccccc-0000-4000-8000-000000000003", "notes", "Notes", ["private scraps"]);

const app = new Hono<{ Variables: { user: unknown } }>();
app.use("*", async (c, next) => {
  c.set("user", { username: "alex", role: "admin", cloud: true, off: [] });
  await next();
});
app.route("/api/workshop", workshopApp as never);
app.route("/api/workshop-share", workshopShareApp as never);
const call = (method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });

describe("Workshop share links", () => {
  it("makes one link for a batch, shows the pieces live without notes, and stops", async () => {
    const made = await call("POST", `/api/workshop/sessions/${session}/shares`, {
      docIds: ["cccccccc-0000-4000-8000-000000000001", "cccccccc-0000-4000-8000-000000000002", "cccccccc-0000-4000-8000-000000000003", "not-mine"],
    });
    expect(made.status).toBe(200);
    const link = (await made.json()) as { token: string; docIds: string[]; title: string };
    expect(link.docIds).toEqual(["cccccccc-0000-4000-8000-000000000001", "cccccccc-0000-4000-8000-000000000002"]);
    expect(link.title).toBe("Strength training");

    const listed = (await (await call("GET", `/api/workshop/sessions/${session}/shares`)).json()) as { shares: Array<{ token: string }> };
    expect(listed.shares.map((s) => s.token)).toEqual([link.token]);

    const open = await call("GET", `/api/workshop-share/${link.token}`);
    const view = (await open.json()) as { title: string; pieces: Array<{ kind: string; blocks: Array<{ text: string }>; caption: string }> };
    expect(view.pieces.map((p) => p.kind)).toEqual(["carousel", "reel"]);
    expect(view.pieces[0]!.blocks[0]!.text).toContain("**clear plan**");
    expect(view.pieces[0]!.caption).toBe("Saved for later.");
    expect(JSON.stringify(view)).not.toContain("private scraps");

    expect((await call("DELETE", `/api/workshop/sessions/${session}/shares/${link.token}`)).status).toBe(200);
    expect((await call("GET", `/api/workshop-share/${link.token}`)).status).toBe(404);
  });

  it("refuses an empty batch", async () => {
    expect((await call("POST", `/api/workshop/sessions/${session}/shares`, { docIds: [] })).status).toBe(400);
  });
});

describe("the whole project, like Frame.io", () => {
  it("is one link with every piece, the freelancer marks it and uploads the final", async () => {
    const made = (await (await call("POST", `/api/workshop/sessions/${session}/shares`, { all: true })).json()) as { token: string; all: boolean };
    expect(made.all).toBe(true);
    const again = (await (await call("POST", `/api/workshop/sessions/${session}/shares`, { all: true })).json()) as { token: string };
    expect(again.token).toBe(made.token); // the same link every time

    const view = (await (await call("GET", `/api/workshop-share/${made.token}`)).json()) as { title: string; status: string; pieces: Array<{ kind: string }>; deliveries: unknown[] };
    expect(view.title).toBe("Strength training");
    expect(view.pieces.map((p) => p.kind)).toEqual(["carousel", "reel"]);
    expect(view.deliveries).toEqual([]);

    const producing = await call("POST", `/api/workshop-share/${made.token}/progress`, { state: "producing", by: "Ada" });
    expect(((await producing.json()) as { progress: { state: string; by: string } }).progress).toMatchObject({ state: "producing", by: "Ada" });
    expect(((await (await call("GET", `/api/workshop-share/${made.token}`)).json()) as { status: string }).status).toBe("editing");

    const file = new TextEncoder().encode("slide-1.png bytes");
    const up = await app.request(`/api/workshop-share/${made.token}/deliveries?name=slide-1.png&by=Ada&note=final`, { method: "POST", headers: { "Content-Type": "image/png", "Content-Length": String(file.length) }, body: file });
    expect(up.status).toBe(200);
    const item = (await up.json()) as { id: string; name: string; size: number; by: string };
    expect(item).toMatchObject({ name: "slide-1.png", size: file.length, by: "Ada" });
    const down = await call("GET", `/api/workshop-share/${made.token}/deliveries/${item.id}?download=1`);
    expect(await down.text()).toBe("slide-1.png bytes");
    expect(down.headers.get("content-disposition")).toContain("slide-1.png");

    await call("POST", `/api/workshop-share/${made.token}/progress`, { state: "done", by: "Ada" });
    const done = (await (await call("GET", `/api/workshop-share/${made.token}`)).json()) as { status: string; progress: { state: string }; deliveries: Array<{ name: string }> };
    expect(done.status).toBe("toPost");
    expect(done.progress.state).toBe("done");
    expect(done.deliveries.map((d) => d.name)).toEqual(["slide-1.png"]);

    expect((await call("POST", `/api/workshop-share/00000000-0000-4000-8000-000000000000/progress`, { state: "done" })).status).toBe(404);
  });
});

describe("answering comments on the share link", () => {
  it("is there for someone who can open the session, and nobody else", async () => {
    const { token } = (await (await call("POST", `/api/workshop/sessions/${session}/shares`, { all: true })).json()) as { token: string };
    const got = (await (await call("GET", `/api/workshop-share/${token}/answers`)).json()) as { post: unknown; comments: unknown[]; thread: unknown[] };
    expect(got).toMatchObject({ post: null, comments: [], thread: [] });

    const as = (user: unknown) => {
      const other = new Hono<{ Variables: { user: unknown } }>();
      other.use("*", async (c, next) => (c.set("user", user), next()));
      other.route("/api/workshop-share", workshopShareApp as never);
      return other;
    };
    const stranger = as({ username: "ada", role: "user", cloud: true, off: [] });
    expect((await stranger.request(`/api/workshop-share/${token}/answers`)).status).toBe(404);
    expect((await stranger.request(`/api/workshop-share/${token}/answers/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: "hi" }) })).status).toBe(404);
    expect((await as(undefined).request(`/api/workshop-share/${token}/answers`)).status).toBe(404);
    // the link itself stays public
    expect((await stranger.request(`/api/workshop-share/${token}`)).status).toBe(200);
  });
});

describe("comments on a session with several posts", () => {
  it("the share's answers name every post the session became, the first one as the Open post link", async () => {
    const { token } = (await (await call("POST", `/api/workshop/sessions/${session}/shares`, { all: true })).json()) as { token: string };
    const postings = [
      { shortcode: "DfdJozjPjT2", url: "https://www.instagram.com/p/DfdJozjPjT2/", by: "you", at: 1, version: "2294" },
      { shortcode: "DfdJu8-v6tq", url: "https://www.instagram.com/p/DfdJu8-v6tq/", by: "you", at: 2, version: "2296" },
    ];
    const meta = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(sdir, "meta.json"), "utf8"));
    writeFileSync(path.join(sdir, "meta.json"), JSON.stringify({ ...meta, postings, posted: postings[0] }));
    try {
      const got = (await (await call("GET", `/api/workshop-share/${token}/answers`)).json()) as { post: { shortcode: string }; posts: Array<{ shortcode: string }> };
      expect(got.posts.map((p) => p.shortcode)).toEqual(["DfdJozjPjT2", "DfdJu8-v6tq"]);
      expect(got.post.shortcode).toBe("DfdJozjPjT2");
    } finally {
      writeFileSync(path.join(sdir, "meta.json"), JSON.stringify(meta));
    }
  });
});

describe("Workshop share progress and uploads", () => {
  const sharesFile = path.join(dataDir, "workshop", "shares.json");
  const makeAll = async () => ((await (await call("POST", `/api/workshop/sessions/${session}/shares`, { all: true })).json()) as { token: string }).token;
  type Shares = Record<string, { deliveries?: Array<{ size: number }> }>;

  it("a share revoked while its progress is still being sent stays revoked", async () => {
    const token = await makeAll();
    let started!: () => void;
    const reading = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // highWaterMark 0: the body is read only when the route asks for it, after its first share read
    const body = new ReadableStream<Uint8Array>(
      { pull: async (ctrl) => { started(); await gate; ctrl.enqueue(new TextEncoder().encode('{"state":"done"}')); ctrl.close(); } },
      { highWaterMark: 0 },
    );
    const sent = app.request(`/api/workshop-share/${token}/progress`, { method: "POST", headers: { "Content-Type": "application/json" }, body, duplex: "half" } as RequestInit);
    await reading;
    expect((await call("DELETE", `/api/workshop/sessions/${session}/shares/${token}`)).status).toBe(200);
    release();
    expect((await sent).status).toBe(404);
    expect(JSON.parse(readFileSync(sharesFile, "utf8"))[token]).toBeUndefined();
  });

  it("caps a share's files by count and total bytes, and refuses uploads below the disk reserve", async () => {
    const token = await makeAll();
    const seed = (deliveries: Array<{ size: number }>) => {
      const shares = JSON.parse(readFileSync(sharesFile, "utf8")) as Shares;
      shares[token]!.deliveries = deliveries.map((d) => ({ id: "x", name: "f", type: "text/plain", at: 1, ...d }) as never);
      writeFileSync(sharesFile, JSON.stringify(shares));
    };
    const up = () => app.request(`/api/workshop-share/${token}/deliveries?name=a.txt`, { method: "POST", headers: { "Content-Type": "text/plain", "Content-Length": "1" }, body: "x" });
    process.env.LIBRARY_DISK_RESERVE_GB = "0";
    try {
      seed(Array.from({ length: 100 }, () => ({ size: 1 })));
      expect((await up()).status).toBe(413);
      seed([{ size: 20 * 1024 ** 3 }]);
      expect((await up()).status).toBe(413);
      seed([]);
      process.env.LIBRARY_DISK_RESERVE_GB = "1000000";
      expect((await up()).status).toBe(507);
      process.env.LIBRARY_DISK_RESERVE_GB = "0";
      expect((await up()).status).toBe(200);
    } finally {
      delete process.env.LIBRARY_DISK_RESERVE_GB;
    }
  });

  it("prevents concurrent delivery uploads from racing past the file-count or byte caps", async () => {
    const token = await makeAll();
    const seed = (deliveries: Array<{ size: number }>) => {
      const shares = JSON.parse(readFileSync(sharesFile, "utf8")) as Shares;
      shares[token]!.deliveries = deliveries.map((d, i) => ({ id: `x${i}`, name: `f${i}`, type: "text/plain", at: 1, ...d }) as never);
      writeFileSync(sharesFile, JSON.stringify(shares));
    };
    const gatedUpload = (name: string, length: number) => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let started!: () => void;
      const reading = new Promise<void>((r) => (started = r));
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(ctrl) {
            started();
            await gate;
            ctrl.enqueue(new TextEncoder().encode("x".repeat(length)));
            ctrl.close();
          },
        },
        { highWaterMark: 0 },
      );
      const req = app.request(`/api/workshop-share/${token}/deliveries?name=${name}`, {
        method: "POST",
        headers: { "Content-Type": "text/plain", "Content-Length": String(length) },
        body,
        duplex: "half",
      } as RequestInit);
      return { req, reading, release };
    };
    process.env.LIBRARY_DISK_RESERVE_GB = "0";
    try {
      // 99 existing files: first upload starts streaming, second concurrent upload must get 413
      seed(Array.from({ length: 99 }, () => ({ size: 1 })));
      const first = gatedUpload("last.txt", 1);
      await first.reading;
      const second = await app.request(`/api/workshop-share/${token}/deliveries?name=over.txt`, {
        method: "POST",
        headers: { "Content-Type": "text/plain", "Content-Length": "1" },
        body: "x",
      });
      expect(second.status).toBe(413);
      first.release();
      expect((await first.req).status).toBe(200);
      expect((JSON.parse(readFileSync(sharesFile, "utf8")) as Shares)[token]!.deliveries).toHaveLength(100);

      // Byte cap: 20 GB - 10 bytes used; two 8-byte uploads concurrently => second must get 413
      seed([{ size: 20 * 1024 ** 3 - 10 }]);
      const firstBytes = gatedUpload("fit.txt", 8);
      await firstBytes.reading;
      const overBytes = await app.request(`/api/workshop-share/${token}/deliveries?name=over-bytes.txt`, {
        method: "POST",
        headers: { "Content-Type": "text/plain", "Content-Length": "8" },
        body: "12345678",
      });
      expect(overBytes.status).toBe(413);
      firstBytes.release();
      expect((await firstBytes.req).status).toBe(200);
    } finally {
      delete process.env.LIBRARY_DISK_RESERVE_GB;
    }
  });

  it("rejects mismatched delivery Content-Length streams and subtracts pending multipart uploads from disk reserve", async () => {
    const { freeBytes, PART_SIZE, startUpload } = await import("./lib/uploads");
    const token = await makeAll();
    const shares = JSON.parse(readFileSync(sharesFile, "utf8")) as Shares;
    shares[token]!.deliveries = [];
    writeFileSync(sharesFile, JSON.stringify(shares));

    const pendingDir = path.join(dataDir, "clips", "clip-pending-share", "upload.parts");
    process.env.LIBRARY_DISK_RESERVE_GB = "0";
    try {
      const badNeg = await app.request(`/api/workshop-share/${token}/deliveries?name=neg.bin`, {
        method: "POST",
        headers: { "Content-Length": "-5" },
        body: "x",
      });
      expect(badNeg.status).toBe(400);

      const overBody = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new Uint8Array(20));
          ctrl.close();
        },
      });
      const overRes = await app.request(`/api/workshop-share/${token}/deliveries?name=over.bin`, {
        method: "POST",
        headers: { "Content-Length": "8" },
        body: overBody,
        duplex: "half",
      } as RequestInit);
      expect(overRes.status).toBe(413);

      const shortBody = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new Uint8Array(4));
          ctrl.close();
        },
      });
      const shortRes = await app.request(`/api/workshop-share/${token}/deliveries?name=short.bin`, {
        method: "POST",
        headers: { "Content-Length": "8" },
        body: shortBody,
        duplex: "half",
      } as RequestInit);
      expect(shortRes.status).toBe(400);

      const chunk = 8 * 1024 * 1024;
      await startUpload(pendingDir, { total: chunk, partSize: PART_SIZE, name: "tiny-pending.webm", mime: "video/webm", owner: "test" });
      const freeNow = await freeBytes(dataDir);
      // 10 MiB headroom: fits 4 MiB alone, but not once 8 MiB is pending in clips
      process.env.LIBRARY_DISK_RESERVE_GB = Math.max(0, (freeNow - 10 * 1024 * 1024) / 1024 ** 3).toFixed(6);
      const blocked = await app.request(`/api/workshop-share/${token}/deliveries?name=tiny-final.mp4`, {
        method: "POST",
        headers: { "Content-Length": String(4 * 1024 * 1024) },
        body: new Uint8Array(64),
      });
      expect(blocked.status).toBe(507);
    } finally {
      const { rmSync } = await import("node:fs");
      rmSync(path.dirname(pendingDir), { recursive: true, force: true });
      delete process.env.LIBRARY_DISK_RESERVE_GB;
    }
  });

  it("serializes parallel delivery uploads and progress updates without dropping entries", async () => {
    const token = await makeAll();
    const shares = JSON.parse(readFileSync(sharesFile, "utf8")) as Shares;
    shares[token]!.deliveries = [];
    writeFileSync(sharesFile, JSON.stringify(shares));

    process.env.LIBRARY_DISK_RESERVE_GB = "0";
    try {
      const names = Array.from({ length: 8 }, (_, i) => `slide-${i + 1}.png`);
      const uploads = names.map((name) =>
        app.request(`/api/workshop-share/${token}/deliveries?name=${name}`, {
          method: "POST",
          headers: { "Content-Type": "image/png", "Content-Length": "4" },
          body: "data",
        }),
      );
      const progress = call("POST", `/api/workshop-share/${token}/progress`, { state: "producing", by: "Ada" });
      const responses = await Promise.all([...uploads, progress]);
      for (const r of responses) expect(r.status).toBe(200);

      const saved = JSON.parse(readFileSync(sharesFile, "utf8"))[token] as {
        deliveries: Array<{ name: string }>;
        progress: { state: string; by: string };
      };
      expect(saved.deliveries.map((d) => d.name).sort()).toEqual([...names].sort());
      expect(saved.progress).toMatchObject({ state: "producing", by: "Ada" });
    } finally {
      delete process.env.LIBRARY_DISK_RESERVE_GB;
    }
  });

  it("sanitizes untrusted Content-Type and sets sandbox/nosniff headers on ?download=1", async () => {
    const token = await makeAll();
    const html = "<script>alert(1)</script>";
    process.env.LIBRARY_DISK_RESERVE_GB = "0";
    try {
      const up = await app.request(`/api/workshop-share/${token}/deliveries?name=evil.html`, {
        method: "POST",
        headers: { "Content-Type": "text/html", "Content-Length": String(html.length) },
        body: html,
      });
      expect(up.status).toBe(200);
      const { id } = (await up.json()) as { id: string };
      const down = await app.request(`/api/workshop-share/${token}/deliveries/${id}?download=1`);
      expect(down.status).toBe(200);
      expect(down.headers.get("content-type")).toBe("application/octet-stream");
      expect(down.headers.get("x-content-type-options")).toBe("nosniff");
      expect(down.headers.get("content-security-policy")).toBe("sandbox");
      expect(down.headers.get("content-disposition")).toContain("evil.html");
    } finally {
      delete process.env.LIBRARY_DISK_RESERVE_GB;
    }
  });

  it("rejects query-string passwords, enforces unlock rate limits with Retry-After, caps password length, and verifies legacy scrypt hashes (#9)", async () => {
    const { verifyWorkshopSharePassword } = await import("./workshop-share");
    const { resetShareUnlockRateLimitsForTests } = await import("./lib/share-auth");
    const { randomBytes, scryptSync } = await import("node:crypto");
    resetShareUnlockRateLimitsForTests();

    // Legacy scrypt:<salt>:<hex> hashes remain verifiable asynchronously
    const salt = randomBytes(16).toString("hex");
    const legacyHash = `scrypt:${salt}:${scryptSync("old-pass", salt, 32).toString("hex")}`;
    expect(await verifyWorkshopSharePassword("old-pass", legacyHash)).toBe(true);
    expect(await verifyWorkshopSharePassword("wrong-pass", legacyHash)).toBe(false);

    const token = await makeAll();
    // Over-long password rejected on PATCH
    const tooLong = await call("PATCH", `/api/workshop-share/${token}`, { password: "x".repeat(201) });
    expect(tooLong.status).toBe(400);

    // Set password via PATCH
    const setPw = await call("PATCH", `/api/workshop-share/${token}`, { password: "top-secret" });
    expect(setPw.status).toBe(200);

    // Query-string password must NOT be accepted
    const queryTry = await app.request(`/api/workshop-share/${token}?password=top-secret`);
    expect(queryTry.status).toBe(401);

    // Header password succeeds
    const headerTry = await app.request(`/api/workshop-share/${token}`, {
      headers: { "x-share-password": "top-secret" },
    });
    expect(headerTry.status).toBe(200);

    // Unlock endpoint rate-limits after 10 wrong attempts and returns Retry-After
    for (let i = 0; i < 10; i++) {
      const bad = await call("POST", `/api/workshop-share/${token}/unlock`, { password: `wrong-${i}` });
      expect(bad.status).toBe(401);
    }
    const limited = await call("POST", `/api/workshop-share/${token}/unlock`, { password: "top-secret" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

    // After rate-limit reset, unlock succeeds and sets a cookie scoped to /api/workshop-share/:token
    resetShareUnlockRateLimitsForTests();
    const ok = await call("POST", `/api/workshop-share/${token}/unlock`, { password: "top-secret" });
    expect(ok.status).toBe(200);
    const setCookie = ok.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`Path=/api/workshop-share/${token}`);
    const cookiePair = setCookie.split(";")[0]!;
    const withCookie = await app.request(`/api/workshop-share/${token}`, { headers: { cookie: cookiePair } });
    expect(withCookie.status).toBe(200);
  });
});

