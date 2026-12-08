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

  it("keep() marks worker ImageBitmap frames as sRGB while keeping raw VideoFrames in video codes", async () => {
    const { glStage } = await import("./gl-stage");
    const origWebGL2 = globalThis.WebGL2RenderingContext;
    const origImageBitmap = globalThis.ImageBitmap;
    const origDocument = globalThis.document;
    try {
      class FakeImageBitmap {
        width = 320;
        height = 180;
        close() {}
      }
      const unshownWrites: number[] = [];
      const unshownLoc = { name: "unshown" } as unknown as WebGLUniformLocation;
      class FakeWebGL2 {
        VERTEX_SHADER = 1;
        FRAGMENT_SHADER = 2;
        COMPILE_STATUS = 3;
        LINK_STATUS = 4;
        ARRAY_BUFFER = 5;
        STATIC_DRAW = 6;
        FLOAT = 7;
        UNPACK_PREMULTIPLY_ALPHA_WEBGL = 8;
        BLEND = 9;
        ONE = 10;
        ONE_MINUS_SRC_ALPHA = 11;
        TEXTURE_2D = 12;
        TEXTURE_WRAP_S = 13;
        TEXTURE_WRAP_T = 14;
        CLAMP_TO_EDGE = 15;
        TEXTURE_MIN_FILTER = 16;
        TEXTURE_MAG_FILTER = 17;
        LINEAR = 18;
        TEXTURE0 = 19;
        TEXTURE1 = 20;
        TEXTURE_3D = 21;
        RGBA = 22;
        RGBA8 = 23;
        UNSIGNED_BYTE = 24;
        FRAMEBUFFER = 25;
        COLOR_ATTACHMENT0 = 26;
        TRIANGLE_STRIP = 27;
        createProgram() { return {}; }
        createShader() { return {}; }
        shaderSource() {}
        compileShader() {}
        getShaderParameter() { return true; }
        attachShader() {}
        bindAttribLocation() {}
        linkProgram() {}
        getProgramParameter() { return true; }
        getUniformLocation(_p: unknown, name: string) {
          return name === "unshown" ? unshownLoc : ({ name } as unknown as WebGLUniformLocation);
        }
        getExtension() { return null; }
        createBuffer() { return {}; }
        bindBuffer() {}
        bufferData() {}
        enableVertexAttribArray() {}
        vertexAttribPointer() {}
        pixelStorei() {}
        enable() {}
        disable() {}
        blendFunc() {}
        createTexture() { return {}; }
        deleteTexture() {}
        activeTexture() {}
        bindTexture() {}
        texParameteri() {}
        texImage2D() {}
        createFramebuffer() { return {}; }
        bindFramebuffer() {}
        framebufferTexture2D() {}
        deleteFramebuffer() {}
        useProgram() {}
        viewport() {}
        uniform1i() {}
        uniform1f(loc: unknown, v: number) {
          if (loc === unshownLoc) unshownWrites.push(v);
        }
        uniform2f() {}
        uniform4f() {}
        uniformMatrix3fv() {}
        drawArrays() {}
        isContextLost() { return false; }
      }
      const gl = new FakeWebGL2();
      const canvas = {
        width: 320,
        height: 180,
        getContext: (kind: string) => (kind === "webgl2" ? gl : null),
        addEventListener: () => {},
      } as unknown as HTMLCanvasElement;
      globalThis.WebGL2RenderingContext = FakeWebGL2 as unknown as typeof WebGL2RenderingContext;
      globalThis.ImageBitmap = FakeImageBitmap as unknown as typeof ImageBitmap;
      let firstCanvas = true;
      globalThis.document = {
        createElement: () => {
          if (firstCanvas) {
            firstCanvas = false;
            return canvas;
          }
          return { width: 1, height: 1 };
        },
      } as unknown as Document;

      const stage = glStage({ shownGamma: 1.961 })!;
      expect(stage).not.toBeNull();

      // Worker-decoded ImageBitmap is already sRGB -> unshown receives shownGamma (1.961) to convert back to video codes
      stage.keep(new FakeImageBitmap() as unknown as ImageBitmap, 0, 320, 180);
      // Main-thread VideoFrame is raw video codes -> unshown receives 0 (no inverse display lift)
      stage.keep({ displayWidth: 320, displayHeight: 180 } as unknown as VideoFrame, 0, 320, 180);

      expect(unshownWrites).toEqual([1.961, 0]);
    } finally {
      globalThis.WebGL2RenderingContext = origWebGL2;
      globalThis.ImageBitmap = origImageBitmap;
      globalThis.document = origDocument;
    }
  });
});
