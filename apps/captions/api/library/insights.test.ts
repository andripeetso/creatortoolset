import { afterEach, expect, it, vi } from "vitest";
import type { CalendarPost } from "../../contracts/social";
import type { StoredAccount } from "../lib/connectors/store";
import { schedulerInsights } from "./insights";

const day = 86400000;
const now = Date.parse("2026-09-23T01:30:00Z");
const account: StoredAccount = { key: "ig", platform: "instagram", platformId: "tiny", handle: "tiny", via: "login", connectedAt: 1, token: "test" };
const planned: CalendarPost = {
  account: "ig",
  platform: "instagram",
  handle: "tiny",
  state: "scheduled",
  title: "New roll",
  label: "A",
  id: "next",
  itemId: "cut",
  versionId: "file",
  at: now + day,
  caption: "How to start a roll",
};
function reel(age: number, views: number) {
  return {
    id: "r" + age,
    permalink: "https://www.instagram.com/reel/roll" + age + "/",
    media_type: "VIDEO",
    media_product_type: "REELS",
    timestamp: new Date(now - age * day).toISOString(),
    is_shared_to_feed: true,
    insights: { data: [{ name: "views", values: [{ value: views }] }] },
  };
}
function history(data: unknown[]) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ data })),
  );
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("ranks repeated hours by median in local time, separating trials and skipping missing or immature observations", async () => {
  const posts = [reel(7, 110), reel(14, 130), reel(21, 120), ...[3, 4, 5, 6, 8, 9, 10].map((age) => reel(age, 20))];
  history([
    ...posts,
    reel(7, 110),
    reel(1, 5000),
    reel(91, 5000),
    { ...reel(28, 7000), insights: undefined },
    reel(35, 5000),
    { ...reel(42, 0), is_shared_to_feed: false },
  ]);
  const result = await schedulerInsights(
    account,
    [{ ...planned, state: "done", at: now - 35 * day, mediaId: "r35", trial: "manual" }],
    "America/Denver",
  );
  expect(result.regular).toMatchObject({ samples: 10, medianViews: 20 });
  expect(result.trials).toMatchObject({ samples: 2, medianViews: 2500 });
  expect(result.recommendations).toEqual([{ weekday: 2, time: "19:00", medianViews: 120, samples: 3 }]);
  expect(result.trialRecommendations).toEqual([]);
  expect(JSON.stringify(result)).not.toContain("token");
});

it("finds upcoming repeats across cuts and captions without counting tests, failed jobs or other accounts", async () => {
  history([{ ...reel(3, 100), caption: "How to START a roll? Try this" }]);
  const result = await schedulerInsights(account, [
    { ...planned, id: "older", account: "elsewhere", at: now },
    { ...planned, id: "trial", trial: "manual", at: now },
    { ...planned, id: "failed", state: "failed", at: now },
    planned,
    { ...planned, id: "same", at: now + 2 * day, caption: "Different" },
    { ...planned, id: "later", at: now + 20 * day },
  ]);
  expect(result.repeats.map((r) => [r.id, r.reason, r.previous])).toEqual([
    ["next", "opening", now - 3 * day],
    ["same", "video", planned.at],
  ]);
});

it("suggests a strong older Reel, excluding a file that is already scheduled and all recent work", async () => {
  history([reel(40, 300), reel(41, 250), reel(42, 100), reel(43, 50), reel(44, 5), reel(3, 999)]);
  const result = await schedulerInsights(account, [{ ...planned, state: "done", at: now - 40 * day, mediaId: "r40" }, planned]);
  expect(result.recycleBaseline).toBe(100);
  expect(result.recycle.map((r) => r.id)).toEqual(["r41"]);
  expect(result.recommendations).toEqual([]);
});

it("fills missing metrics by media ID, keeps live zeroes, and checks the age of each saved reading", async () => {
  const pulledAt = now - 5 * day;
  history([{ ...reel(8, 1), insights: undefined }, reel(9, 0), { ...reel(6, 1), insights: undefined }]);
  const posts = [6, 9, 8].map((age) => ({ id: "r" + age, kind: "reel", text: "", at: now - age * day, views: age }));
  const result = await schedulerInsights({ ...account, posts, pulledAt }, []);
  expect(result.savedAt).toBe(pulledAt);
  expect(result.regular).toMatchObject({ samples: 2, medianViews: 4 });
});

it("uses the age at the saved reading when disconnected, never guesses the type of an external Reel", async () => {
  history([]);
  const posts = [8, 6, 10].map((age) => ({ id: "r" + age, at: now - age * day, text: "", kind: "reel", views: age }));
  const saved = { ...account, posts, pulledAt: now - 5 * day, token: undefined };
  const result = await schedulerInsights(
    saved,
    posts.slice(0, 2).map((p) => ({ ...planned, state: "done", mediaId: p.id, at: p.at })),
  );
  expect(result.warnings.length).toBeGreaterThan(0);
  expect(result.regular).toMatchObject({ samples: 1, medianViews: 8 });
  expect(fetch).not.toHaveBeenCalled();
});
