import { afterEach, describe, expect, it, vi } from "vitest";
import { localThumb } from "./local-thumbs";

const inMacApp = (mark: string) => vi.stubGlobal("document", { documentElement: { dataset: { macLocalThumbs: mark } } });
afterEach(() => vi.unstubAllGlobals());

describe("localThumb", () => {

  it("returns the URL unchanged outside the Mac app, in an older one, or for nothing", () => {
    expect(localThumb("/api/library/media/v1/thumb")).toBe("/api/library/media/v1/thumb");
    inMacApp("0");
    expect(localThumb("/api/library/media/v1/thumb")).toBe("/api/library/media/v1/thumb");
    expect(localThumb(undefined)).toBeUndefined();
  });

  it("turns a Review scrub sprite from mark 3 on only", () => {
    const url = "/api/review/assets/a1/v/2/sprite?c=1";
    inMacApp("2");
    expect(localThumb(url)).toBe(url);
    inMacApp("3");
    expect(localThumb(url)).toMatch(/^ctlocal:\/\/thumb\//);
  });
});
