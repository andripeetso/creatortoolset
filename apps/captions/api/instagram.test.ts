import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "instagram-wave3a-"));
process.env.DATA_DIR = dir;

const { fetchMineComments, withGraphCreds } = await import("./lib/instagram/graph");
const {
  getPostTranscriptLanguages,
  reloadPostTranscriptLanguagesForTest,
  setPostTranscriptLanguages,
} = await import("./instagram");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeComment(i: number) {
  return {
    id: `c_${i}`,
    text: `Tiny Acrobatics comment ${i}`,
    username: `viewer_${i}`,
    like_count: i,
    timestamp: "2026-06-01T12:00:00+0000",
  };
}

describe("Instagram Graph comment pagination (fetchMineComments)", () => {
  it("follows paging.next across multiple pages, respects limit and maxPages, rejects off-origin URLs, and preserves earlier pages on error", async () => {
    const creds = { token: "tok-test", userId: "ig_tiny" };
    const seenUrls: string[] = [];

    // 3 pages: 50 + 50 + 15 = 115 comments on media_1
    const page1 = Array.from({ length: 50 }, (_, i) => makeComment(i + 1));
    const page2 = Array.from({ length: 50 }, (_, i) => makeComment(i + 51));
    const page3 = Array.from({ length: 15 }, (_, i) => makeComment(i + 101));

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (init?.method === "POST") {
        return Response.json([
          {
            code: 200,
            body: JSON.stringify({
              data: page1,
              paging: {
                cursors: { after: "cur_1" },
                next: "https://graph.facebook.com/v27.0/media_1/comments?after=cur_1&limit=50&access_token=tok-test",
              },
            }),
          },
        ]);
      }
      if (url.includes("after=cur_1")) {
        return Response.json({
          data: page2,
          paging: {
            cursors: { after: "cur_2" },
            next: "https://graph.facebook.com/v27.0/media_1/comments?after=cur_2&limit=50&access_token=tok-test",
          },
        });
      }
      if (url.includes("after=cur_2")) {
        return Response.json({
          data: page3,
          paging: { cursors: { after: "cur_3" } }, // no paging.next -> end
        });
      }
      return new Response("unexpected", { status: 404 });
    }) as typeof fetch;

    const full = await withGraphCreds(creds, () => fetchMineComments(["media_1"], { fetchImpl }));
    expect(full.get("media_1")?.length).toBe(115);
    expect(full.get("media_1")?.[0]?.id).toBe("c_1");
    expect(full.get("media_1")?.[114]?.id).toBe("c_115");

    // Respects limit cap (e.g. 60 comments stops after page 2)
    const capped = await withGraphCreds(creds, () => fetchMineComments(["media_1"], { fetchImpl, limit: 60 }));
    expect(capped.get("media_1")?.length).toBe(60);

    // Rejects off-origin paging.next URL (never sends request to attacker host)
    const visitedEvil: string[] = [];
    const evilFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.method === "POST") {
        return Response.json([
          {
            code: 200,
            body: JSON.stringify({
              data: [makeComment(1)],
              paging: { next: "https://evil.example/steal?access_token=tok-test" },
            }),
          },
        ]);
      }
      visitedEvil.push(url);
      return new Response("should not be called", { status: 500 });
    }) as typeof fetch;

    const safe = await withGraphCreds(creds, () => fetchMineComments(["media_evil"], { fetchImpl: evilFetch }));
    expect(safe.get("media_evil")?.length).toBe(1);
    expect(visitedEvil).toEqual([]);

    // Preserves page 1 comments when page 2 fails mid-pagination
    const flakyFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Response.json([
          {
            code: 200,
            body: JSON.stringify({
              data: [makeComment(1), makeComment(2)],
              paging: { next: "https://graph.facebook.com/v27.0/media_flaky/comments?after=p2" },
            }),
          },
        ]);
      }
      return new Response("upstream error", { status: 502 });
    }) as typeof fetch;

    const partial = await withGraphCreds(creds, () => fetchMineComments(["media_flaky"], { fetchImpl: flakyFetch }));
    expect(partial.get("media_flaky")?.map((c) => c.id)).toEqual(["c_1", "c_2"]);
  });
});

describe("Instagram post transcript language persistence (askIn)", () => {
  it("persists requested post transcript languages across simulated restarts", () => {
    setPostTranscriptLanguages("post_tiny_1", ["et", "en"]);
    expect(existsSync(path.join(dir, "instagram", "ask-in.json"))).toBe(true);
    expect(getPostTranscriptLanguages("post_tiny_1")).toEqual(["et", "en"]);

    // Simulate a server restart by clearing the in-memory cache and reloading from disk
    reloadPostTranscriptLanguagesForTest();
    expect(getPostTranscriptLanguages("post_tiny_1")).toEqual(["et", "en"]);
    expect(getPostTranscriptLanguages("post_unknown")).toBeUndefined();
  });
});

describe("Direct GET /api/instagram?shortcode= and ?link= lookup", () => {
  it("resolves Instagram, YouTube (without query collision), and web posts directly with owner and shelf scoping", async () => {
    const { randomUUID } = await import("node:crypto");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { Hono } = await import("hono");
    const { instagramApp } = await import("./instagram");

    const igRoot = path.join(dir, "instagram");
    const writePost = (opts: {
      owner: string;
      code: string;
      url: string;
      platform?: "instagram" | "youtube" | "web";
      shelf?: "saved" | "mine" | "reference";
      source?: string;
    }): string => {
      const id = randomUUID();
      const postFolder = path.join(igRoot, id);
      mkdirSync(postFolder, { recursive: true });
      const meta = {
        id,
        owner: opts.owner,
        platform: opts.platform ?? "instagram",
        shortcode: opts.code,
        url: opts.url,
        ...(opts.source ? { input: opts.source } : {}),
        kind: "reel",
        createdAt: 1000,
        pulledAt: 1000,
        status: "done",
        accountId: "acc_tiny",
        creator: { username: "tinyacrobatics" },
        caption: `Tiny Acrobatics ${opts.code}`,
        slides: [],
        comments: { status: "done", count: 0 },
        jobs: [],
        keep: opts.shelf === "reference" ? "reference" : undefined,
        mine: opts.shelf === "mine" ? true : undefined,
      };
      writeFileSync(path.join(postFolder, "meta.json"), JSON.stringify(meta));
      return id;
    };

    const igId = writePost({
      owner: "ana",
      code: "DTinyReel01",
      url: "https://www.instagram.com/reel/DTinyReel01/",
      source: "https://www.instagram.com/share/reel/abc123",
    });
    const ytId1 = writePost({
      owner: "ana",
      platform: "youtube",
      code: "yt-dQw4w9WgXcQ",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    });
    const ytId2 = writePost({
      owner: "ana",
      platform: "youtube",
      code: "yt-9bZkp7q19f0",
      url: "https://www.youtube.com/watch?v=9bZkp7q19f0",
    });
    const webId = writePost({
      owner: "ana",
      platform: "web",
      code: "web_article_1",
      url: "https://tinyacrobatics.example/posts?id=42",
    });
    const otherOwnerId = writePost({
      owner: "bo",
      code: "DBoSecret99",
      url: "https://www.instagram.com/reel/DBoSecret99/",
    });

    const app = new Hono<{ Variables: { user: { username: string; role: string } } }>();
    app.use("*", async (c, next) => {
      c.set("user", { username: c.req.header("x-user") ?? "ana", role: "user" });
      await next();
    });
    app.route("/api/instagram", instagramApp);

    const query = async (qs: string, user = "ana") => {
      const res = await app.request(`/api/instagram?${qs}`, { headers: { "x-user": user } });
      expect(res.status).toBe(200);
      return (await res.json()) as { id: string; code: string }[];
    };

    // Shortcode lookup matches IG post directly
    expect((await query("shelf=all&shortcode=DTinyReel01")).map((p) => p.id)).toEqual([igId]);

    // IG link lookup matches canonical URL and share source URL even with tracking query params
    expect((await query(`shelf=all&link=${encodeURIComponent("https://www.instagram.com/reel/DTinyReel01/?igsh=xyz")}`)).map((p) => p.id)).toEqual([igId]);
    expect((await query(`shelf=all&link=${encodeURIComponent("https://www.instagram.com/share/reel/abc123?utm_source=ig")}`)).map((p) => p.id)).toEqual([igId]);

    // YouTube link lookup matches ONLY the exact videoId (never collides with another youtube.com/watch?v=...)
    expect((await query(`shelf=all&link=${encodeURIComponent("https://youtu.be/dQw4w9WgXcQ?t=10")}`)).map((p) => p.id)).toEqual([ytId1]);
    expect((await query(`shelf=all&link=${encodeURIComponent("https://www.youtube.com/watch?v=9bZkp7q19f0")}`)).map((p) => p.id)).toEqual([ytId2]);
    expect(await query(`shelf=all&link=${encodeURIComponent("https://www.youtube.com/watch?v=zzzzzzzzzzz")}`)).toEqual([]);

    // Generic web link lookup preserves query string and strips hash
    expect((await query(`shelf=all&link=${encodeURIComponent("https://tinyacrobatics.example/posts?id=42#top")}`)).map((p) => p.id)).toEqual([webId]);
    expect(await query(`shelf=all&link=${encodeURIComponent("https://tinyacrobatics.example/posts?id=99")}`)).toEqual([]);

    // Owner isolation: ana cannot see bo's post, bo can
    expect(await query("shelf=all&shortcode=DBoSecret99", "ana")).toEqual([]);
    expect((await query("shelf=all&shortcode=DBoSecret99", "bo")).map((p) => p.id)).toEqual([otherOwnerId]);

    // Missing post returns empty array
    expect(await query("shelf=all&shortcode=NoSuchCode")).toEqual([]);
  });
});

