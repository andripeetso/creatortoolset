import { expect, it } from "vitest";
import type { SocialHome, SocialVideo } from "@contracts/social";
import { cutKey, draftOf, loadReview, nextIn, plansFor, readTime, reviewRows, spread, withDraft } from "./review";

const video = (pieceId: string, cut = "a"): SocialVideo => ({
  libraryId: "lib",
  pieceId,
  itemId: pieceId + cut,
  versionId: "v" + pieceId + cut,
  label: cut,
  title: pieceId,
  winner: Number(cut === "a"),
  caption: pieceId + " caption",
});
const home: SocialHome = {
  accounts: [{ key: "ig", platform: "instagram", handle: "tinyacrobatics", here: true }],
  videos: [video("one"), video("two"), video("one", "b"), video("three")],
  posts: [],
  rules: [],
};
const batch = () => loadReview(home, ["two", "one", "three"]).review;

it("keeps the filtered order, resumes the exact cut and withdraws readiness on file replacement", () => {
  const saved = batch();
  const one = saved.entries[1];
  one.cut = cutKey(video("one", "b"));
  one.decision = "ready";
  draftOf(one).note = "0:04 replace ending";
  saved.current = "one";
  const reopened = loadReview(
    home,
    saved.entries.map((e) => e.id),
    saved,
  );
  expect(reopened.review).toEqual(saved);
  const changed = loadReview(
    { ...home, videos: home.videos.map((v) => (v.itemId === "oneb" ? { ...v, versionId: "new" } : v)) },
    ["one", "two", "three"],
    saved,
  );
  expect(changed.changed).toBe(1);
  expect(changed.review.entries[0].decision).toBeUndefined();
  expect(plansFor(reviewRows(changed.review.entries, home, 0))).toEqual([]);
  expect(withDraft(one, { ...draftOf(one), caption: "change" }).decision).toBeUndefined();
});

it("takes AI suggestions as drafts, leaves out unavailable cuts and never substitutes a winner", () => {
  const { review, unavailable } = loadReview(home, [], undefined, {
    videos: [
      { ...video("one", "b"), note: "Check last frame", destinations: [{ account: "ig", trial: "manual", caption: "Shorter" }] },
      { ...video("three"), versionId: "old" },
    ],
  });
  expect(unavailable).toBe(1);
  const rows = reviewRows(review.entries, home, 0);
  expect(rows[0].video.itemId).toBe("oneb");
  expect(plansFor(rows)).toEqual([]);
  review.entries[0].decision = "ready";
  expect(plansFor(rows)).toEqual([
    { pieceId: "one", itemId: "oneb", versionId: "voneb", account: "ig", handle: "tinyacrobatics", trial: "manual", caption: "Shorter", at: 0 },
  ]);
});

it("advances past later and flagged videos, wraps to the first unchecked and keeps each cut's own caption", () => {
  const { entries } = batch();
  entries[1].decision = "flag";
  expect(nextIn(entries, "two")?.id).toBe("three");
  expect(nextIn(entries, "three")?.id).toBe("two");
  entries[0].decision = "later";
  expect(nextIn(entries, "three")).toBeUndefined();
  const at = readTime("2030-05-02T12:30")!;
  expect(readTime("")).toBeNull();
  expect(readTime("2030-02-30T04:00")).toBeNull();
  Object.assign(draftOf(entries[0]).destinations[0], { at, trial: "auto", caption: "Only for this one" });
  const copied = spread(entries, entries[0], 2);
  expect(draftOf(copied[1]).destinations[0].at).toBe(0);
  expect(draftOf(copied[2])).toMatchObject({
    caption: "three caption",
    destinations: [{ at: readTime("2030-05-04T12:30"), trial: "auto", caption: undefined }],
  });
});

it("separates account conflicts, missing text and expired times and finds collisions regardless of review order", () => {
  const { entries } = batch();
  entries[2].decision = "ready";
  draftOf(entries[2]).destinations[0].at = 200;
  draftOf(entries[1]).destinations[0].at = 200;
  draftOf(entries[0]).caption = " ";
  const rows = reviewRows(
    entries,
    {
      ...home,
      posts: [
        {
          id: "q",
          platform: "instagram",
          account: "ig",
          handle: "tinyacrobatics",
          itemId: "twoa",
          versionId: "vtwoa",
          state: "scheduled",
          caption: "",
          title: "two",
          label: "cut",
          at: 300,
        },
      ],
    },
    100,
  );
  expect(rows[0].problems[0]).toContain("already scheduled");
  expect(rows[0].warnings).toContain("No post description");
  expect(rows[1].problems[0]).toContain("time already taken");
  expect(rows[2].problems).toEqual([]);
  expect(reviewRows(entries, home, 201)[2].problems[0]).toContain("future time");
  expect(reviewRows(entries, { ...home, accounts: [] }, 0)[2].problems[0]).toContain("reconnecting");
});
