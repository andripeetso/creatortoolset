import { describe, expect, it } from "vitest";
import { ANALYSIS_LEVELS, applyS3Preset, failedWords, flagsOf, hostsOriginals, hostsProxies, levelOf, organizeOf, S3_PRESETS, uploadFrom, type LibraryUpload } from "./library";

describe("S3 presets", () => {
  const form = { endpoint: "", region: "", bucket: "tiny-acrobatics-footage", pathStyle: false, accessKey: "k", secretKey: "s" };

  it("Amazon S3 clears the endpoint (the SDK finds it by region) and uses virtual-hosted URLs", () => {
    expect(applyS3Preset({ ...form, endpoint: "https://s3.example.com", pathStyle: true }, "aws")).toMatchObject({ endpoint: "", region: "us-east-1", pathStyle: false });
  });

  it("R2 leaves the endpoint for the owner to type, with a placeholder hint, and keeps one already typed", () => {
    expect(applyS3Preset(form, "r2")).toMatchObject({ endpoint: "", region: "auto", pathStyle: true });
    expect(S3_PRESETS.find((p) => p.id === "r2")!.endpointHint).toMatch(/^https:\/\//);
    expect(applyS3Preset({ ...form, endpoint: "https://abc.r2.cloudflarestorage.com" }, "r2").endpoint).toBe("https://abc.r2.cloudflarestorage.com");
  });
});

describe("Analysis effort (UNIFIED-PRD §4.4)", () => {
  it("levelOf(flagsOf(l)) round-trips every level", () => {
    for (const { value } of ANALYSIS_LEVELS) expect(levelOf(flagsOf(value))).toBe(value);
  });
});

describe("Hosted media and Organization helpers", () => {
  it("hostsOriginals / hostsProxies / uploadFrom", () => {
    const all: LibraryUpload[] = ["none", "originals", "proxies", "all"];
    expect(all.map((u) => [hostsOriginals(u), hostsProxies(u)])).toEqual([[false, false], [true, false], [false, true], [true, true]]);
    for (const u of all) expect(uploadFrom(hostsOriginals(u), hostsProxies(u))).toBe(u);
  });
  it('organizeOf reads a stored "default" as own', () => {
    expect(organizeOf("default")).toBe("own");
    expect([organizeOf("ai"), organizeOf("own"), organizeOf(undefined)]).toEqual(["ai", "own", undefined]);
  });
});

describe("failedWords", () => {
  it("names the cause the tool's error gives, else what the step could not do", () => {
    expect(failedWords("send", "ENOENT: no such file or directory, rename '/w/thumb.jpg.part.jpg' -> '/w/thumb.jpg'")).toBe("Could not make the picture");
    expect(failedWords("send", "The server refused the proxy (413)")).toBe("Proxy too large for the server");
    expect(failedWords("send", "The server refused the wave (500)")).toBe("Could not send the wave");
    expect(failedWords("probe", "moov atom not found")).toBe("Could not read the file as video or sound");
    expect(failedWords("send", "")).toBe("Could not upload the file");
  });
});

describe("picture formats (.svg, .heic, .heif, .tiff)", () => {
  it("classifies svg, heic, heif, tif, tiff as images with matching MIME types", async () => {
    const { kindOf, PICTURE_FILE } = await import("./library");
    const { mimeOf } = await import("../api/library/helpers");
    for (const [name, mime] of [
      ["logo.svg", "image/svg+xml"],
      ["photo.heic", "image/heic"],
      ["shot.heif", "image/heif"],
      ["scan.tif", "image/tiff"],
      ["master.tiff", "image/tiff"],
    ] as const) {
      expect(PICTURE_FILE.test(name)).toBe(true);
      expect(kindOf(name)).toBe("image");
      expect(mimeOf(name)).toBe(mime);
    }
  });
});
