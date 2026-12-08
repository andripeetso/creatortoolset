import { afterEach, describe, expect, it } from "vitest";
import {
  CHROMIUM_MAC_VIDEO_GAMMA,
  DEFAULT_VIDEO_GAMMA,
  WEBKIT_VIDEO_GAMMA,
  filterOf,
  probeVideoGamma,
  resolveVideoGamma,
  rgba,
  setVideoGammaOverride,
  toCodes,
  videoGammaFor,
} from "./gl-stage";

describe("what the graphics stage reads from 2D canvas state", () => {
  it("colours, premultiplied", () => {
    expect(rgba("#000")).toEqual([0, 0, 0, 1]);
    expect(rgba("#fff")).toEqual([1, 1, 1, 1]);
    expect(rgba("#8f1414").map((v) => Math.round(v * 255))).toEqual([143, 20, 20, 255]);
    expect(rgba("rgba(255,255,255,0.25)")).toEqual([0.25, 0.25, 0.25, 0.25]);
    expect(rgba("rgb(51, 102, 0)").map((v) => Math.round(v * 255))).toEqual([51, 102, 0, 255]);
  });
  it("the looks' filters: invert and blur", () => {
    expect(filterOf("invert(1) blur(3.5px)")).toEqual({ invert: true, blur: 3.5 });
    expect(filterOf("none")).toEqual({ invert: false, blur: 0 });
  });
});

describe("stills, text and fills through the display step", () => {
  // present()'s step for video codes on Apple's WebKit: gamma 1.961, then sRGB
  const shown = (v: number, g = 1.961) => {
    const l = v ** g;
    return l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055;
  };
  it("come out as a 2D canvas shows them: grey 0.5 stays 0.5, the offline red stays red, black and white stay", () => {
    for (const v of [0, 0.02, 0.18, 0.5, 0.9, 1]) expect(shown(toCodes([v, v, v, 1], 1.961)[0])).toBeCloseTo(v, 6);
    const red = rgba("#8f1414");
    expect(toCodes(red, 1.961).slice(0, 3).map((v) => Math.round(shown(v) * 255))).toEqual([143, 20, 20]);
    // premultiplied: a half-seen white is still white at half
    const [r, , , a] = toCodes([0.5, 0.5, 0.5, 0.5], 1.961);
    expect([shown(r / a), a]).toEqual([expect.closeTo(1, 6), 0.5]);
    expect(toCodes([0.5, 0.5, 0.5, 1], 0)).toEqual([0.5, 0.5, 0.5, 1]);
  });

  describe("browser-calibrated video transfer gamma", () => {
    afterEach(() => setVideoGammaOverride(null));

    it("selects calibrated transfer gamma for WebKit, macOS Chromium, and non-Apple engines", () => {
      const safariMac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
      const chromeMac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
      const edgeMac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
      const chromeWin = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
      const firefoxMac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0";

      expect(videoGammaFor(safariMac)).toBe(WEBKIT_VIDEO_GAMMA);
      expect(videoGammaFor(chromeMac)).toBe(CHROMIUM_MAC_VIDEO_GAMMA);
      expect(videoGammaFor(edgeMac)).toBe(CHROMIUM_MAC_VIDEO_GAMMA);
      expect(videoGammaFor(chromeWin)).toBe(DEFAULT_VIDEO_GAMMA);
      expect(videoGammaFor(firefoxMac)).toBe(DEFAULT_VIDEO_GAMMA);
      expect(videoGammaFor("")).toBe(DEFAULT_VIDEO_GAMMA);
    });

    it("probes transfer gamma from a paired code and 2D canvas sRGB sample", () => {
      expect(probeVideoGamma(0.5, shown(0.5, 1.961))).toBeCloseTo(1.961, 3);
      expect(probeVideoGamma(0.5, shown(0.5, 2.4))).toBeCloseTo(2.4, 3);
      expect(probeVideoGamma(0.5, shown(0.5, 2.2))).toBe(0); // ~2.2 matches sRGB within 1/255 pass-through tolerance
      expect(probeVideoGamma(0.5, 0.5)).toBe(0); // pass-through within tolerance
      expect(probeVideoGamma(0, 0.5)).toBe(0);
      expect(probeVideoGamma(0.5, 1)).toBe(0);
    });

    it("resolves explicit option > runtime override > user-agent table", () => {
      const chromeWin = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0";
      expect(resolveVideoGamma(undefined, chromeWin)).toBe(0);
      setVideoGammaOverride(2.15);
      expect(resolveVideoGamma(undefined, chromeWin)).toBe(2.15);
      expect(resolveVideoGamma(1.8, chromeWin)).toBe(1.8);
      expect(resolveVideoGamma(0, chromeWin)).toBe(0);
      setVideoGammaOverride(null);
      expect(resolveVideoGamma(undefined, chromeWin)).toBe(0);
    });
  });
});
