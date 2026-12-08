import { describe, expect, it, vi } from "vitest";
import type { DesignPage } from "@contracts/design";
import { PictureObjectUrls, referencedPictures } from "./object-urls";

const page = (overrides: Partial<DesignPage> = {}): DesignPage => ({
  id: "p1",
  x: 0,
  y: 0,
  w: 1080,
  h: 1080,
  background: "#ffffff",
  layers: [],
  ...overrides,
});

describe("referencedPictures", () => {
  it("collects pictures from image layers, uncut backups, hidden/grouped layers, and image fills", () => {
    const pages: DesignPage[] = [
      page({
        fills: [{ type: "image", picture: "bg-fill.jpg", mode: "fill" }],
        layers: [
          { id: "l1", type: "image", picture: "cut.png", uncut: "orig.png", fit: "cover", x: 0, y: 0, w: 100, h: 100 },
          {
            id: "g1",
            type: "group",
            x: 0,
            y: 0,
            w: 100,
            h: 100,
            hidden: true,
            layers: [
              { id: "l2", type: "image", picture: "nested.webp", fit: "cover", x: 0, y: 0, w: 50, h: 50, hidden: true },
              {
                id: "s1",
                type: "shape",
                shape: "rect",
                fill: "#000000",
                fills: [{ type: "image", picture: "shape-fill.png", mode: "fill", hidden: true }],
                x: 0,
                y: 0,
                w: 50,
                h: 50,
              },
            ],
          },
        ],
      }),
    ];
    expect([...referencedPictures(pages)].sort()).toEqual(["bg-fill.jpg", "cut.png", "nested.webp", "orig.png", "shape-fill.png"]);
  });
});

describe("PictureObjectUrls", () => {
  it("revokes unreferenced pictures while keeping active and undo-history pictures", () => {
    const revoked: string[] = [];
    const tracker = new PictureObjectUrls((u) => revoked.push(u));
    const loaded = new Map<string, { src: string }>();

    tracker.track("keep-active.png", "blob:active");
    tracker.track("keep-history.png", "blob:history");
    tracker.track("drop-me.png", "blob:drop");
    loaded.set("keep-active.png", { src: "blob:active" });
    loaded.set("keep-history.png", { src: "blob:history" });
    loaded.set("drop-me.png", { src: "blob:drop" });

    const active = page({ layers: [{ id: "l1", type: "image", picture: "keep-active.png", fit: "cover", x: 0, y: 0, w: 10, h: 10 }] });
    const undoSnap = page({ layers: [{ id: "l2", type: "image", picture: "keep-history.png", fit: "cover", x: 0, y: 0, w: 10, h: 10 }] });

    const pruned = tracker.prune(referencedPictures([active, undoSnap]), loaded);
    expect(pruned).toEqual(["drop-me.png"]);
    expect(revoked).toEqual(["blob:drop"]);
    expect(loaded.has("drop-me.png")).toBe(false);
    expect(loaded.has("keep-active.png")).toBe(true);
    expect(loaded.has("keep-history.png")).toBe(true);
    expect(tracker.size).toBe(2);
  });

  it("revokes the previous URL when a picture ID is replaced", () => {
    const revoke = vi.fn();
    const tracker = new PictureObjectUrls(revoke);

    tracker.track("pic.png", "blob:first");
    tracker.track("pic.png", "blob:second");

    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("blob:first");
    expect(tracker.size).toBe(1);
  });

  it("protects pinned in-flight uploads until unpinned", () => {
    const revoke = vi.fn();
    const tracker = new PictureObjectUrls(revoke);

    tracker.track("uploading.png", "blob:up", { pin: true });
    expect(tracker.prune(new Set())).toEqual([]);
    expect(revoke).not.toHaveBeenCalled();

    tracker.unpin("uploading.png");
    expect(tracker.prune(new Set())).toEqual(["uploading.png"]);
    expect(revoke).toHaveBeenCalledWith("blob:up");
  });

  it("revokes all URLs on dispose and immediately revokes late track calls after unmount", () => {
    const revoked: string[] = [];
    const tracker = new PictureObjectUrls((u) => revoked.push(u));
    const loaded = new Map<string, string>([
      ["a.png", "img-a"],
      ["b.png", "img-b"],
      ["server.png", "img-server"],
    ]);

    tracker.track("a.png", "blob:a");
    tracker.track("b.png", "blob:b");
    tracker.dispose(loaded);

    expect(revoked).toEqual(["blob:a", "blob:b"]);
    expect(tracker.size).toBe(0);
    expect(loaded.has("a.png")).toBe(false);
    expect(loaded.has("b.png")).toBe(false);
    expect(loaded.has("server.png")).toBe(true);

    expect(tracker.track("late.png", "blob:late")).toBe(false);
    expect(revoked).toEqual(["blob:a", "blob:b", "blob:late"]);
    expect(tracker.size).toBe(0);
  });
});
