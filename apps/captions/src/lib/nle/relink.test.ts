import { describe, expect, it } from "vitest";
import type { TimelineSource } from "@contracts/editor";
import type { NleTimeline } from "./model";
import { localSourcesSummary, relinkTimelineSource, removeUnusedSources } from "./relink";

const baseTimeline = (): NleTimeline => ({
  timeline: { name: "Rough v1", fps: 30, width: 1920, height: 1080 },
  sources: {
    local_1: {
      versionId: "local_1",
      name: "CamA",
      path: "CamA.mov",
      fps: 30,
      dur: 600,
      w: 1920,
      h: 1080,
      local: true,
      localPath: "/Users/tiny/CamA.mov",
      localSize: 50_000,
      mediaKind: "video",
      camera: { curve: "apple_log" },
    },
    local_unused: {
      versionId: "local_unused",
      name: "Broll",
      path: "Broll.mp4",
      fps: 30,
      dur: 150,
      w: 1920,
      h: 1080,
      local: true,
      localPath: "/Users/tiny/Broll.mp4",
      localSize: 12_000,
      mediaKind: "video",
    },
    ver_existing: {
      versionId: "ver_existing",
      name: "Existing",
      path: "Existing",
      fps: 30,
      dur: 300,
      w: 1920,
      h: 1080,
    },
  },
  tracks: {
    V1: {
      items: [
        {
          src: "local_1",
          rec: 0,
          len: 90,
          in: 60,
          link: "l1",
          keys: { zoom: [[60, 1, "linear"], [120, 1.2, "ease"]] },
        },
        {
          src: "ver_existing",
          rec: 90,
          len: 60,
          in: 0,
          split: [{ src: "local_1", in: 30 }],
        },
      ],
    },
    A1: {
      items: [{ src: "local_1", rec: 0, len: 90, in: 60, link: "l1", gain_db: -3 }],
    },
  },
  captions: {
    project: "p1",
    clip: "c1",
    burn: false,
    from: [[0, 90, "local_1", 60]],
  },
});

describe("relink & localSourcesSummary", () => {
  it("separates used vs unused local sources with accurate cut counts and ignores library sources", () => {
    const summary = localSourcesSummary(baseTimeline());
    expect(summary.used).toHaveLength(1);
    expect(summary.used[0]).toMatchObject({
      key: "local_1",
      name: "CamA",
      uses: 3, // V1 item + V1 split + A1 item
      tracks: ["A1", "V1"],
      size: 50_000,
      mediaKind: "video",
    });
    expect(summary.unused).toHaveLength(1);
    expect(summary.unused[0]).toMatchObject({ key: "local_unused", uses: 0, tracks: [] });
  });

  it("relinks all references, rescales frames when ffprobe FPS differs, clamps past-end clips, and preserves camera", () => {
    const serverSrc: TimelineSource = {
      versionId: "ver_ingested",
      name: "CamA",
      fps: 24, // differed from initial 30 fps estimate
      tc: 86400,
      dur: 110, // shorter than 2s + 3s (in=48, avail=62 src frames @ 24fps => max 77.5 => 77 tl frames @ 30fps)
      w: 3840,
      h: 2160,
    };

    const next = relinkTimelineSource(baseTimeline(), "local_1", "ver_ingested", serverSrc);
    expect(next.sources.local_1).toBeUndefined();
    expect(next.sources.ver_ingested).toMatchObject({
      versionId: "ver_ingested",
      name: "CamA",
      path: "CamA",
      fps: 24,
      tc: 86400,
      dur: 110,
      w: 3840,
      h: 2160,
      camera: { curve: "apple_log" },
    });
    expect(next.sources.ver_ingested.local).toBeUndefined();
    expect(next.sources.ver_ingested.localPath).toBeUndefined();

    // V1 item: in=60 @ 30fps (2.0s) -> 48 @ 24fps; len clamped from 90 to 77 so it stays within dur=110
    const v1 = next.tracks.V1.items[0]!;
    expect(v1.src).toBe("ver_ingested");
    expect(v1.in).toBe(48);
    expect(v1.len).toBe(77);
    expect(v1.keys?.zoom).toEqual([[48, 1, "linear"], [96, 1.2, "ease"]]);

    // Split item & A1 & captions.from all rewritten and rescaled
    expect((next.tracks.V1.items[1]!.split as Array<{ src: string; in: number }>)[0]).toEqual({ src: "ver_ingested", in: 24 });
    expect(next.tracks.A1.items[0]).toMatchObject({ src: "ver_ingested", in: 48, len: 77, gain_db: -3 });
    expect(next.captions?.from).toEqual([[0, 90, "ver_ingested", 48]]);
  });

  it("removeUnusedSources only drops unreferenced keys", () => {
    const next = removeUnusedSources(baseTimeline(), ["local_1", "local_unused"]);
    expect(next.sources.local_1).toBeDefined();
    expect(next.sources.local_unused).toBeUndefined();
    expect(next.sources.ver_existing).toBeDefined();
  });

  it("clamps high-fps sped-up clips within handCheck bounds, fixes transitions, and strips stale mediaKind/file", () => {
    const tl: NleTimeline = {
      timeline: { name: "Fast v1", fps: 30, width: 1920, height: 1080 },
      sources: {
        local_fast: {
          versionId: "local_fast",
          name: "Fast",
          path: "Fast.mov",
          fps: 30,
          dur: 600,
          w: 1920,
          h: 1080,
          local: true,
          mediaKind: "video",
          file: "stale-file.mov",
        },
      },
      tracks: {
        V1: {
          items: [
            { src: "local_fast", rec: 0, len: 30, in: 299, speed: 2 },
            { src: "local_fast", rec: 30, len: 30, in: 10, trans: { type: "dissolve", len: 20, at: "center" } },
          ],
        },
      },
    };
    const serverSrc: TimelineSource = {
      versionId: "ver_fast",
      name: "Fast",
      fps: 60,
      tc: 0,
      dur: 600,
      w: 1920,
      h: 1080,
    };

    const next = relinkTimelineSource(tl, "local_fast", "ver_fast", serverSrc);
    const first = next.tracks.V1.items[0]!;
    // At 60fps and 2x speed on a 30fps timeline, 1 tl frame needs 4 source frames: in=596, len=1 stays <= dur=600
    expect(first.in + first.len * (first.speed ?? 1) * (60 / 30)).toBeLessThanOrEqual(600);
    expect(first.len).toBeGreaterThanOrEqual(1);
    // Adjacent transition is reconciled after the first clip shrinks
    expect(next.tracks.V1.items[1]!.trans).toBeUndefined();
    // Stale mediaKind and file from local source are not carried onto the server source
    expect(next.sources.ver_fast.mediaKind).toBeUndefined();
    expect(next.sources.ver_fast.file).toBeUndefined();
  });
});
