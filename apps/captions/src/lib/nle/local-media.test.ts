// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { canUseCtLocal, classifyLocalFile, isSupportedMediaFile, LocalClipRegistry, stripExtension } from "./local-media";
import type { NleTimeline } from "./model";

describe("local-media helpers", () => {
  it("classifies video, audio, and image files by MIME and extension", () => {
    expect(classifyLocalFile({ name: "clip.MOV", type: "" })).toBe("video");
    expect(classifyLocalFile({ name: "recording.mkv", type: "" })).toBe("video");
    expect(classifyLocalFile({ name: "voice.wav", type: "" })).toBe("audio");
    expect(classifyLocalFile({ name: "music.opus", type: "" })).toBe("audio");
    expect(classifyLocalFile({ name: "slide.png", type: "" })).toBe("image");
    expect(classifyLocalFile({ name: "photo.HEIC", type: "" })).toBe("image");
    expect(classifyLocalFile({ name: "blob", type: "image/webp" })).toBe("image");

    expect(isSupportedMediaFile({ name: "notes.txt", type: "text/plain" })).toBe(false);
    expect(isSupportedMediaFile({ name: ".DS_Store", type: "" })).toBe(false);
    expect(isSupportedMediaFile({ name: "take1.mp4", type: "video/mp4" })).toBe(true);
    expect(isSupportedMediaFile({ name: "broll.mxf", type: "" })).toBe(true);
  });

  it("only routes ctlocal-supported extensions through ctlocal://media/", () => {
    expect(canUseCtLocal("/Users/tiny/Movies/a.mov")).toBe(true);
    expect(canUseCtLocal("/Users/tiny/Movies/a.mp4")).toBe(true);
    expect(canUseCtLocal("/Users/tiny/Movies/a.png")).toBe(true);
    expect(canUseCtLocal("/Users/tiny/Movies/a.webm")).toBe(true);
    expect(canUseCtLocal("/Users/tiny/Movies/a.mkv")).toBe(true);
    expect(canUseCtLocal("/Users/tiny/Movies/a.avi")).toBe(true);
    expect(canUseCtLocal("/Users/tiny/Movies/a.aac")).toBe(true);
    expect(canUseCtLocal("/Users/tiny/Movies/a.ogg")).toBe(true);
    expect(canUseCtLocal("/Users/tiny/Movies/a.opus")).toBe(true);
    expect(canUseCtLocal("/Users/tiny/Movies/a.mts")).toBe(false);
    expect(canUseCtLocal("/Users/tiny/Movies/a.wmv")).toBe(false);
    expect(canUseCtLocal(undefined)).toBe(false);
    expect(stripExtension("/Users/tiny/clip 01.final.mov")).toBe("clip 01.final");
  });

  it("registers, deduplicates, serves ctlocal vs blob, and revokes on remove/dispose", async () => {
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation((() => {
      let n = 0;
      return () => `blob:test-${++n}`;
    })());
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const probe = vi.fn(async (f: Pick<File, "name" | "type">) =>
      f.name.endsWith(".mts")
        ? { seconds: 5, w: 1920, h: 1080, sound: true, playable: false }
        : f.name.endsWith(".png")
          ? { seconds: 5, w: 1080, h: 1920, sound: false, playable: true }
          : { seconds: 12.5, w: 1920, h: 1080, sound: true, playable: true },
    );

    const reg = new LocalClipRegistry({ probe, hasMac: () => true });
    const f1 = new File(["a"], "take1.mp4", { type: "video/mp4", lastModified: 100 });
    const e1 = await reg.register(f1, "/Users/tiny/take1.mp4", 30);
    // Uses ctlocal://media/... on Mac for .mp4, so no blob URL created
    expect(e1.blobUrl).toBeUndefined();
    expect(reg.urlFor(e1.key)?.url).toMatch(/^ctlocal:\/\/media\//);
    expect(reg.toDrop(e1)).toMatchObject({
      src: e1.key,
      name: "take1",
      seconds: 12.5,
      fps: 30,
      w: 1920,
      h: 1080,
      sound: true,
      source: { local: true, localPath: "/Users/tiny/take1.mp4", dur: 375, mediaKind: "video" },
    });

    // Re-dropping the same Mac path reuses the same key
    const e1Again = await reg.register(f1, "/Users/tiny/take1.mp4", 30);
    expect(e1Again.key).toBe(e1.key);

    // .mts is not in Mac ctlocal allowlist -> falls back to blob:, and unplayable codec gets calm why message
    const f2 = new File(["b"], "camera.mts", { type: "video/mp2t", lastModified: 200 });
    const e2 = await reg.register(f2, "/Users/tiny/camera.mts", 30);
    expect(e2.blobUrl).toBe("blob:test-1");
    expect(reg.urlFor(e2.key)).toEqual({
      url: "",
      still: false,
      why: "Needs a proxy to play here — open Process & ingest when ready",
    });

    // Still image sets still: true and dur: 0
    const f3 = new File(["c"], "card.png", { type: "image/png", lastModified: 300 });
    const e3 = await reg.register(f3, undefined, 30);
    expect(reg.urlFor(e3.key)).toEqual({ url: "blob:test-2", still: true });
    expect(reg.toDrop(e3).source).toMatchObject({ dur: 0, mediaKind: "image", local: true });
    expect(reg.toDrop(e3).sound).toBe(false);

    reg.remove(e2.key);
    expect(revokeSpy).toHaveBeenCalledWith("blob:test-1");
    reg.dispose();
    expect(revokeSpy).toHaveBeenCalledWith("blob:test-2");

    createSpy.mockRestore();
    revokeSpy.mockRestore();
  });

  it("hydrates local sources from a restored timeline and resolves ctlocal on Mac vs missing hint in plain browser", () => {
    const tl: NleTimeline = {
      timeline: { fps: 30, width: 1920, height: 1080 },
      sources: {
        local_saved: { versionId: "local_saved", name: "Intro", path: "Intro.mov", fps: 30, dur: 300, w: 1920, h: 1080, local: true, localPath: "/Users/tiny/Intro.mov", localSize: 1024, mediaKind: "video" },
        local_web: { versionId: "local_web", name: "Slide", path: "Slide.png", fps: 30, dur: 0, w: 1080, h: 1920, local: true, localSize: 512, mediaKind: "image" },
      },
      tracks: { V1: { items: [] } },
    };

    const macReg = new LocalClipRegistry({ hasMac: () => true });
    macReg.hydrateFromTimeline(tl);
    expect(macReg.urlFor("local_saved", tl.sources.local_saved)?.url).toMatch(/^ctlocal:\/\/media\//);
    expect(macReg.urlFor("local_web", tl.sources.local_web)?.why).toContain("attach");

    const webReg = new LocalClipRegistry({ hasMac: () => false });
    webReg.hydrateFromTimeline(tl);
    expect(webReg.urlFor("local_saved", tl.sources.local_saved)?.why).toContain("attach");
  });

  it("deduplicates concurrent register() calls and revokes blob URL if disposed mid-probe", async () => {
    let n = 0;
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:race-${++n}`);
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let releaseProbe!: () => void;
    const probe = vi.fn(async () => {
      await new Promise<void>((r) => { releaseProbe = r; });
      return { seconds: 8, w: 1920, h: 1080, sound: true, playable: true };
    });

    const reg = new LocalClipRegistry({ probe, hasMac: () => false });
    const f = new File(["hello"], "race.mp4", { type: "video/mp4", lastModified: 123 });
    const p1 = reg.register(f, undefined, 30);
    const p2 = reg.register(f, undefined, 30);
    releaseProbe();
    const [e1, e2] = await Promise.all([p1, p2]);
    expect(e1.key).toBe(e2.key);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Mid-probe dispose must revoke the blob URL as soon as the probe finishes
    let releaseLate!: () => void;
    const lateProbe = vi.fn(async () => {
      await new Promise<void>((r) => { releaseLate = r; });
      return { seconds: 5, w: 1920, h: 1080, sound: true, playable: true };
    });
    const reg2 = new LocalClipRegistry({ probe: lateProbe, hasMac: () => false });
    const f2 = new File(["late"], "late.mp4", { type: "video/mp4", lastModified: 456 });
    const pending = reg2.register(f2, undefined, 30);
    reg2.dispose();
    releaseLate();
    await pending;
    expect(revokeSpy).toHaveBeenCalledWith("blob:race-2");

    createSpy.mockRestore();
    revokeSpy.mockRestore();
  });

  it("keeps still images (dur: 0, mediaKind: image) unbounded in model roomOf, longestOf, and setSpeed", async () => {
    const { longestOf, roomOf, setSpeed, withKeys } = await import("./model");
    const tl = withKeys({
      timeline: { fps: 30, width: 1920, height: 1080 },
      sources: {
        img1: { versionId: "img1", name: "Slide", path: "Slide.png", fps: 30, dur: 0, w: 1920, h: 1080, mediaKind: "image" },
      },
      tracks: {
        V1: { items: [{ src: "img1", in: 0, len: 150, rec: 0 }] },
      },
    });
    const item = tl.tracks.V1.items[0]!;
    expect(roomOf(tl, item).after).toBe(Infinity);
    expect(longestOf(tl, item)).toBe(Infinity);
    const faster = setSpeed(tl, [item._k!], 2);
    expect(faster.tracks.V1.items[0]!.len).toBeGreaterThan(1);
  });
});
