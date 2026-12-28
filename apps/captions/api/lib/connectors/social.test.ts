import { afterEach, expect, it, vi } from "vitest";
import { matchesComment, questionIdeas } from "../../../contracts/social";
import { adReport, audience, comments, instagramGrid, replySender, trialStats } from "./social";
import { publicAccount, type StoredAccount } from "./store";

const a: StoredAccount = {
  key: "instagram:ig",
  platformId: "ig",
  platform: "instagram",
  via: "login",
  handle: "tinyacrobatics",
  connectedAt: 1,
  token: "page",
  adsToken: "ad-grant",
};
afterEach(() => vi.unstubAllGlobals());

it("matches Unicode phrases at word boundaries and ranks recurring questions", () => {
  expect(matchesComment("méthode, my guide", "MÉTHODE!")).toBe(true);
  expect(matchesComment("my guide", "send MY   guide!")).toBe(true);
  expect(matchesComment("guide", "guidelines")).toBe(false);
  expect(matchesComment(",", "anything")).toBe(false);
  expect(
    questionIdeas([
      { source: "message", text: "How much?" },
      { source: "comment", text: "When can we start rolling?" },
      { source: "message", text: "Can I start rolling?" },
    ])[0],
  ).toMatchObject({ comments: 1, messages: 1, question: "When can we start rolling?" });
});

it("reads the latest comments by cursor, filters timestamps locally and excludes the account's messages", async () => {
  const at = Date.parse("2026-11-02T12:00:00Z");
  const requests: URL[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const u = new URL(url);
    requests.push(u);
    const question = { id: "new", text: "How do we start rolling?", timestamp: new Date(at).toISOString() };
    const paging = { next: "ignored", cursors: { after: "next" } };
    if (u.pathname.endsWith("/media")) return Response.json({ data: [{ id: "p", comments: { data: [question], paging } }] });
    if (u.pathname.endsWith("/comments"))
      return Response.json({ data: [{ ...question, id: "old", timestamp: new Date(at - 5000).toISOString() }], paging });
    if (u.pathname.endsWith("/me")) return Response.json({ id: "page" });
    return Response.json({
      data: [
        {
          messages: {
            data: [
              { id: "m", from: { id: "viewer" }, message: "How do I start rolling?" },
              { id: "own", from: { id: "ig" }, message: "Where are you?" },
            ],
          },
        },
      ],
    });
  });
  expect(await comments(a, [], at - 1000)).toMatchObject([{ id: "new" }]);
  expect(requests.map((r) => r.toString()).join(" ")).not.toContain("since");
  expect(requests[1]?.searchParams.get("after")).toBe("next");
  expect(await audience(a)).toMatchObject({ messages: 1, comments: 1, warnings: [], topics: [{ messages: 1, comments: 1 }] });
});

it("keeps the comments when messages fail and sends Facebook replies by comment ID", async () => {
  const fb: StoredAccount = { ...a, platform: "facebook", platformId: "pg" };
  const send = vi.fn();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/pg/messages")) {
      send(JSON.parse(String(init.body)));
      return Response.json({ message_id: "m" });
    }
    if (url.includes("/posts")) return Response.json({ data: [{ id: "p", comments: { data: [{ id: "c", message: "Where do I start?" }] } }] });
    return Response.json({ error: { code: 10, message: "secret value" } }, { status: 403 });
  });
  const result = await audience(fb);
  expect(result.comments).toBe(1);
  expect(result.messages).toBeNull();
  expect(result.warnings).toHaveLength(1);
  expect(result.warnings[0]).not.toContain("secret");
  await (
    await replySender(fb)
  )("c", "Start here");
  expect(send).toHaveBeenCalledWith({ recipient: { comment_id: "c" }, message: { text: "Start here" } });
});

it("distinguishes a failed audience read from an empty sample", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: { code: 10 } }, { status: 403 }));
  expect(await audience(a)).toMatchObject({ messages: null, comments: null, topics: [] });
  vi.stubGlobal("fetch", async (url: string) => Response.json(url.includes("/me?") ? { id: "pg" } : { data: [] }));
  expect(await audience(a)).toMatchObject({ messages: 0, comments: 0, warnings: [], topics: [] });
});

it("reads trial metrics by media ID and distinguishes missing data from zero", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      data: [
        { name: "views", values: [{ value: 180 }] },
        { name: "saved", values: [{ value: 0 }] },
        { name: "ig_reels_avg_watch_time", values: [{ value: 3600 }] },
      ],
    }),
  );
  expect(await trialStats(a, "media")).toMatchObject({ checkedAt: expect.any(Number), id: "media", views: 180, saved: 0, watchMs: 3600 });
  const fail = vi.fn().mockRejectedValue(new Error("Disconnected"));
  vi.stubGlobal("fetch", fail);
  expect(await trialStats(a, "media")).toMatchObject({ views: 180 });
  expect(fail).not.toHaveBeenCalled();
  expect(await trialStats(a, "media", true)).toMatchObject({ views: 180, error: expect.any(String) });
});

it("uses the private ads grant, filters other Pages and counts each purchase only once", async () => {
  expect(JSON.stringify(publicAccount(a))).not.toContain("ad-grant");
  const headers: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("/me?")) return Response.json({ id: "pg" });
    headers.push(new Headers(init.headers).get("authorization")!);
    if (url.includes("/adaccounts")) return Response.json({ data: [{ id: "act", name: "Tiny" }] });
    if (url.includes("/insights"))
      return Response.json({
        data: ["one", "two"].map((id) => ({
          ad_id: id,
          ad_name: "Hook",
          spend: "50.50",
          impressions: "1000",
          account_currency: "USD",
          actions: [
            { action_type: "omni_purchase", value: "5" },
            { action_type: "purchase", value: "5" },
          ],
          action_values: [{ action_type: "purchase", value: "120" }],
        })),
      });
    return Response.json({ one: { id: "one", creative: { video_id: "video", actor_id: "pg" } }, two: { id: "two", creative: { actor_id: "other" } } });
  });
  expect(await adReport(a)).toMatchObject({ warnings: [], rows: [{ id: "one", video: "video", purchases: 5, value: 120, spend: 50.5 }] });
  expect(new Set(headers)).toEqual(new Set(["Bearer ad-grant"]));
  await expect(adReport({ ...a, adsToken: undefined })).rejects.toThrow("Ad reporting needs");
});

it("reads grid covers and visibility without returning Reel download URLs", async () => {
  const post = { permalink: "https://example.invalid/post", timestamp: "2026-11-02T12:00:00Z", media_url: "https://example.invalid/file" };
  vi.stubGlobal("fetch", async () => Response.json({ data: [
    { ...post, id: "still", media_type: "IMAGE" },
    { ...post, id: "reel", media_type: "VIDEO", media_product_type: "REELS", is_shared_to_feed: false },
    { ...post, id: "story", media_product_type: "STORY" },
  ] }));
  const items = await instagramGrid(a);
  expect(items.map(p => [p.id, p.shared, p.cover])).toEqual([["still", true, post.media_url], ["reel", false, undefined]]);
  expect(JSON.stringify(items[1])).not.toContain(post.media_url);
});
