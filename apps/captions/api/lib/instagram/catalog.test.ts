import { describe, expect, it } from "vitest";
import { mergeCatalog, parseCatalogCount, updateRows, catalogNewestAt, catalogCrossedSince, insightIdsToRead, INSIGHT_REREAD_MS } from "./catalog";
import type { CatalogItem } from "./types";

const row = (shortcode: string, extra: Partial<CatalogItem> = {}): CatalogItem => ({
  shortcode,
  url: `https://www.instagram.com/reel/${shortcode}/`,
  kind: "reel",
  takenAt: extra.takenAt ?? 1,
  counts: extra.counts ?? { plays: 10 },
  ...extra,
});

describe("parseCatalogCount", () => {
  it("defaults to 12 and clamps 1–200", () => {
    expect(parseCatalogCount(undefined)).toBe(12);
    expect(parseCatalogCount("")).toBe(12);
    expect(parseCatalogCount("25")).toBe(25);
    expect(parseCatalogCount(0)).toBe(1);
    expect(parseCatalogCount(400)).toBe(200);
    expect(parseCatalogCount("nope")).toBe(12);
  });
});

describe("catalogNewestAt", () => {
  it("is the latest takenAt so the next pull can stop there", () => {
    expect(catalogNewestAt([])).toBeUndefined();
    expect(
      catalogNewestAt([
        row("old", { takenAt: 10 }),
        row("new", { takenAt: 40 }),
        row("mid", { takenAt: 20 }),
      ]),
    ).toBe(40);
  });

  it("crosses a since watermark on older rows", () => {
    expect(catalogCrossedSince([row("new", { takenAt: 50 })], 40)).toBe(false);
    expect(catalogCrossedSince([row("old", { takenAt: 10 })], 40)).toBe(true);
    expect(catalogCrossedSince([row("new", { takenAt: 50 })], undefined)).toBe(false);
  });
});

describe("updateRows", () => {
  it("an Update keeps the listed posts and the newer ones, never an older saved or pinned post", () => {
    const existing = [row("listed", { takenAt: 100 }), row("saved", { takenAt: 10 })];
    const read = [row("new", { takenAt: 200 }), row("pinned", { takenAt: 5 }), row("listed", { takenAt: 100 }), row("between", { takenAt: 50 })];
    expect(updateRows(existing, read).map((r) => r.shortcode)).toEqual(["new", "listed"]);
  });
});

describe("mergeCatalog marks", () => {
  it("an Update's read refreshes the listed posts, adds the new ones and keeps marks", () => {
    const prev = [
      row("keep", { ideaStatus: "done", rank: 3, counts: { plays: 10 } }),
      row("stale", { counts: { plays: 4 } }),
    ];
    const next = [
      row("keep", { counts: { plays: 22, likes: 1 } }),
      row("brandnew", { counts: { plays: 999 } }),
    ];
    const merged = mergeCatalog(prev, next);
    const by = (code: string) => merged.find((r) => r.shortcode === code);
    expect(merged.map((r) => r.shortcode).sort()).toEqual(["brandnew", "keep", "stale"]);
    expect(by("keep")).toMatchObject({
      ideaStatus: "done",
      rank: 3,
      counts: { plays: 22, likes: 1 },
      prevCounts: { plays: 10 },
    });
    expect(by("stale")?.counts.plays).toBe(4);
  });

  it("keeps Graph visibility and insights when a newer row has them", () => {
    const prev = [row("aaa", { graphId: "1", visibility: "trial", counts: { plays: 1 } })];
    const next = [
      row("aaa", {
        graphId: "1",
        visibility: "public",
        insights: { reach: 9, saved: 2 },
        counts: { plays: 4 },
      }),
    ];
    expect(mergeCatalog(prev, next)[0]).toMatchObject({
      visibility: "public",
      insights: { reach: 9, saved: 2 },
      graphId: "1",
    });
  });
});

describe("reel insights across pulls", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = 100 * DAY;

  it("keeps the stored reel-only metrics when a listing row carries only feed metrics", () => {
    const prev = [
      row("reel", {
        graphId: "g1",
        graph: { permalink: "https://www.instagram.com/reel/reel/", seenAt: 1, insightsAt: NOW - DAY },
        insights: { views: 10, reach: 8, avgWatchMs: 4200, follows: 2, profileVisits: 5 },
      }),
    ];
    const listing = [
      row("reel", {
        graphId: "g1",
        graph: { permalink: "https://www.instagram.com/reel/reel/", seenAt: NOW },
        insights: { views: 12, reach: 9 },
      }),
    ];
    expect(mergeCatalog(prev, listing)[0]?.insights).toEqual({
      views: 12,
      reach: 9,
      avgWatchMs: 4200,
      follows: 2,
      profileVisits: 5,
    });
  });

  it("re-reads only new reels and reels whose insights are over seven days old", () => {
    const items = [
      row("new", { graphId: "g-new", graph: { permalink: "x", seenAt: NOW } }),
      row("fresh", { graphId: "g-fresh", graph: { permalink: "x", seenAt: NOW, insightsAt: NOW - DAY } }),
      row("stale", { graphId: "g-stale", graph: { permalink: "x", seenAt: NOW, insightsAt: NOW - 8 * DAY } }),
      row("nograph", { graphId: "g-nograph" }),
    ];
    expect(insightIdsToRead(items, NOW)).toEqual(["g-new", "g-stale"]);
    expect(INSIGHT_REREAD_MS).toBe(7 * DAY);
  });
});
