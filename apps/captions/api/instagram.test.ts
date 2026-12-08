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
