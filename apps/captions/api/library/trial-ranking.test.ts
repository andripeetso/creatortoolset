import { afterEach, expect, it, vi } from "vitest";
import type { CalendarPost } from "../../contracts/social";
import type { StoredAccount } from "../lib/connectors/store";
import { trialRanking } from "./trial-ranking";

const ig: StoredAccount = { key: "ig", platform: "instagram", platformId: "profile", handle: "tiny", connectedAt: 1, via: "login", token: "test" };
const page = { ...ig, platform: "facebook" as const, key: "fb", platformId: "page" };
const post: CalendarPost = {
  account: "ig", platform: "instagram", trial: "manual", state: "done", handle: "tiny", id: "local",
  mediaId: "a", at: 1, title: "A", label: "Cut A", caption: "Original", itemId: "item", versionId: "version",
};
const reel = (id: string) => ({ id, caption: "Caption " + id, media_product_type: "REELS", is_shared_to_feed: false });
afterEach(() => vi.unstubAllGlobals());

it("imports the complete account, merges local trials and checks older Page videos before ranking", async () => {
  const more = { next: "ignored", cursors: { after: "older" } };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const older = u.searchParams.get("after") === "older";
    if (u.pathname.endsWith("/media")) return Response.json(older
      ? { data: [reel("b"), reel("c"), reel("d"), reel("e")] }
      : { data: [reel("a"), { ...reel("public"), is_shared_to_feed: true }, { ...reel("missing"), is_shared_to_feed: undefined }], paging: more });
    if (u.pathname.endsWith("/videos")) return Response.json(older
      ? { data: [{ description: " CAPTION  d " }] } : { data: [], paging: more });
    const batch = JSON.parse((init.body as URLSearchParams).get("batch")!) as { relative_url: string }[];
    return Response.json(batch.map(({ relative_url }) => {
      const id = relative_url.split("/")[0]!;
      if (id === "e") return { body: { error: {} } };
      return { body: { data: [
        { name: "views", values: [{ value: id === "b" ? 120 : 0 }] },
        { name: "facebook_views", values: [{ value: id === "c" ? 50 : 0 }] },
        ...(id === "c" ? [{ name: "crossposted_views", values: [{ value: 50 }] }] : []),
      ] } };
    }));
  });
  const result = await trialRanking(ig, [page], [post, { ...post, state: "scheduled", mediaId: "later" }]);
  expect(result.rows.map((r) => [r.id, r.views, r.facebook])).toEqual([
    ["b", 120, "unmatched"], ["a", 0, "unmatched"], ["c", 0, "shared"], ["d", 0, "review"], ["e", undefined, "review"],
  ]);
  expect(result.rows[2]).toMatchObject({ crossposted: true, reason: "Shared through Instagram" });
  expect(result.rows[0]?.inferred).toBe(true);
  expect(result.rows[1]?.title).toBe("Cut A");
  expect(result.warnings.join()).toContain("no feed status");
  expect(result.warnings.join()).toContain("without a trial snapshot");
});

it("distinguishes Facebook recommendations and separate uploads from a crosspost through Instagram", async () => {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/media?")) return Response.json({ data: [reel("a"), reel("b")] });
    if (url.includes("/videos?")) return Response.json({ data: [] });
    const batch = JSON.parse((init.body as URLSearchParams).get("batch")!) as { relative_url: string }[];
    return Response.json(batch.map(() => ({ body: { data: [
      { name: "views", values: [{ value: 100 }] },
      { name: "facebook_views", values: [{ value: 12 }] },
    ] } })));
  });
  const result = await trialRanking(ig, [page], [post, { ...post, account: "fb", platform: "facebook", trial: undefined }]);
  expect(result.rows.find(r => r.id === "a")).toMatchObject({ facebook: "shared", reason: "Published on Facebook" });
  expect(result.rows.find(r => r.id === "b")).toMatchObject({ facebook: "review", reason: "Facebook views may include recommendations" });
  expect(result.rows.every(r => r.crossposted === undefined)).toBe(true);
  const scheduled = await trialRanking(ig, [page], [post, {
    ...post, account: "fb", platform: "facebook", trial: undefined, state: "scheduled",
  }]);
  expect(scheduled.rows.find(r => r.id === "a")).toMatchObject({
    facebook: "review", reason: "Scheduled on Facebook", facebookViews: 12,
  });
});

it("keeps confirmed shares separate from failed, pending and unverified Facebook delivery", async () => {
  vi.stubGlobal("fetch", async (url: string) => new URL(url).pathname.endsWith("/videos") ? Response.json({}, { status: 403 }) : Response.json({ data: [] }));
  const states = ["done", "failed", "scheduled", "cancelled"] as const;
  const posts = states.flatMap((state): CalendarPost[] => [
    { ...post, mediaId: state, versionId: state },
    { ...post, account: "fb", platform: "facebook", versionId: state, state, trial: undefined },
  ]);
  const result = await trialRanking(ig, [page], posts);
  expect(result.rows.map((r) => r.facebook)).toEqual(["shared", "review", "review", "review"]);
  expect(result.rows[2]?.reason).toContain("Scheduled");
  expect(result.warnings.join()).toContain("incomplete");
});

it("stops on repeated cursors instead of reporting a truncated import as complete", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ data: [], paging: { next: "ignored", cursors: { after: "same" } } }));
  await expect(trialRanking(ig, [], [])).rejects.toThrow("older posts");
});

it("retries unsupported Facebook metrics without losing Instagram views or implying zero Facebook views", async () => {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/media?")) return Response.json({ data: [reel("external")] });
    if (url.includes("/videos?")) return Response.json({ data: [] });
    const batch = (init.body as URLSearchParams).get("batch")!;
    return Response.json([{ body: batch.includes("facebook_views") ? { error: {} } : { data: [{ name: "views", values: [{ value: 47 }] }] } }]);
  });
  const result = await trialRanking(ig, [page], []);
  expect(result.rows).toMatchObject([{ views: 47, facebook: "review", reason: "Facebook views unavailable" }]);
});

it("keeps external trials after release and ranks the last trial sample ahead of lifetime-only results", async () => {
  let released = false;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/media?")) return Response.json({ data: [
      { ...reel("old"), is_shared_to_feed: released }, reel("new"), reel("grid"),
      { ...reel("catalog"), is_shared_to_feed: true },
    ] });
    const batch = JSON.parse((init.body as URLSearchParams).get("batch")!);
    return Response.json(batch.map(({relative_url}: {relative_url:string}) => ({ body: { data: [
      { name: "views", values: [{ value: relative_url.startsWith("new/") ? 500 : released ? 50000 : 50 }] },
    ] } })));
  });
  const catalog = ["grid","catalog"].map(id => ({
    graphId: id, shortcode: id, counts: {}, url: "", takenAt: 1, kind: "reel" as const,
    visibility: id === "grid" ? "public" as const : "trial" as const, visibilityBasis: "grid" as const,
  }));
  const first = await trialRanking(ig, [], [], undefined, undefined, catalog);
  released = true;
  const next = await trialRanking(ig, [], [], undefined, first, catalog);
  expect(next.rows.map(r => [r.id, r.views, r.lifetime])).toEqual([
    ["new", 500, 500], ["old", 50, 50000], ["catalog", undefined, 50000],
  ]);
  expect(next.rows[1]?.released).toBe(true);
});

it("checks recent history incrementally and freezes the sample when a recent trial leaves the feed query", async () => {
  const now = Date.now();
  const previous = { syncedAt: now, fullAt: now, warnings: [], rows: [
    { id: "recent", title: "Recent", at: now - 2 * 86400000, views: 42, observedAt: now, facebook: "review" as const },
    { id: "archive", title: "Archive", at: now - 8 * 86400000, views: 17, observedAt: now, facebook: "review" as const },
  ] };
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/media?") || url.includes("/videos?")) {
      requests.push(new URL(url).searchParams.get("since") ?? "missing");
      return Response.json({ data: [] });
    }
    const batch = (init.body as URLSearchParams).get("batch")!;
    requests.push(batch);
    return Response.json([{ body: batch.includes("insights") ?
      { data: [{ name: "views", values: [{ value: 100 }] }] } : { id: "recent", is_shared_to_feed: true } }]);
  });
  const result = await trialRanking(ig, [page], [], undefined, previous, [], true);
  expect(requests.filter(r => r === String(Math.floor((now - 86400000) / 1000)))).toHaveLength(2);
  expect(requests.join()).not.toContain("archive");
  expect(result.rows).toMatchObject([{ id: "recent", views: 42, lifetime: 100, released: true }, { id: "archive", views: 17 }]);
});
