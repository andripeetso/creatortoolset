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
      ] } };
    }));
  });
  const result = await trialRanking(ig, [page], [post, { ...post, state: "scheduled", mediaId: "later" }]);
  expect(result.rows.map((r) => [r.id, r.views, r.facebook])).toEqual([
    ["b", 120, "unmatched"], ["a", 0, "unmatched"], ["c", 0, "shared"], ["d", 0, "review"], ["e", undefined, "review"],
  ]);
  expect(result.rows[0]?.inferred).toBe(true);
  expect(result.rows[1]?.title).toBe("Cut A");
  expect(result.warnings.join()).toContain("no feed status");
  expect(result.warnings.join()).toContain("views are unavailable");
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
