import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STYLE, type CaptionRenderSpec } from "../src/lib/types";

const launch = vi.fn();
const spawn = vi.fn();
vi.mock("playwright-chromium", () => ({ chromium: { launch } }));
vi.mock("node:child_process", () => ({ spawn }));

const missing = new Error("browserType.launch: Executable doesn't exist at /x/chrome-headless-shell");
const fakeBrowser = { close: vi.fn(async () => {}), newPage: vi.fn() };
const spec = { width: 0, height: 0 } as unknown as CaptionRenderSpec;

/** A child process that exits with `code` on the next tick. */
function child(code: number) {
  const p = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
  setImmediate(() => {
    if (code) p.stderr.emit("data", "network down");
    p.emit("close", code);
  });
  return p;
}

beforeEach(() => {
  vi.resetModules();
  launch.mockReset();
  spawn.mockReset();
  vi.stubEnv("EXPORT_RENDER_PAGES", "1");
});

describe("Chromium on the first caption export", () => {
  it("downloads the headless shell once when it is missing, then launches", async () => {
    launch.mockRejectedValueOnce(missing).mockResolvedValue(fakeBrowser);
    spawn.mockImplementation(() => child(0));
    fakeBrowser.newPage.mockRejectedValueOnce(new Error("stop after launch"));
    const { createCaptionFrameRenderer } = await import("./caption-frames");
    const onDownload = vi.fn();
    await expect(createCaptionFrameRenderer(spec, onDownload)).rejects.toThrow("stop after launch");
    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd, args] = spawn.mock.calls[0];
    expect(cmd).toBe(process.execPath);
    expect(args[0]).toMatch(/playwright-chromium[/\\]cli\.js$/);
    expect(args.slice(1)).toEqual(["install", "chromium-headless-shell"]);
  });

  it("shares one download between exports and tries again after a failure", async () => {
    spawn.mockImplementationOnce(() => child(1)).mockImplementation(() => child(0));
    const { installExportBrowser } = await import("./caption-frames");
    const first = installExportBrowser();
    expect(installExportBrowser()).toBe(first);
    await expect(first).rejects.toThrow(/export browser failed: network down/);
    await installExportBrowser();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("passes any other launch error through without downloading", async () => {
    launch.mockRejectedValue(new Error("out of memory"));
    const { createCaptionFrameRenderer } = await import("./caption-frames");
    await expect(createCaptionFrameRenderer(spec)).rejects.toThrow("out of memory");
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("Exact caption frames", () => {
  const classic: CaptionRenderSpec = {
    width: 720, height: 1280, style: DEFAULT_STYLE, posSegments: [], texts: [],
    // The first cue takes precedence inside the longer cue despite their shared id.
    cues: [
      { id: 1, start: 2, end: 3, words: [] },
      { id: 1, start: 1, end: 4, words: [] },
    ],
  };

  async function open(next = classic) {
    vi.stubEnv("EXPORT_RENDER_PAGES", "4");
    const screenshot = vi.fn(async (at: number) => Buffer.from(String(at)));
    launch.mockResolvedValue(fakeBrowser);
    fakeBrowser.newPage.mockImplementation(async () => {
      let time: number;
      return {
        goto: vi.fn(),
        waitForFunction: vi.fn(),
        evaluate: (_fn: unknown, value: number) => { time = value; },
        screenshot: () => screenshot(time),
      };
    });
    const { createCaptionFrameRenderer } = await import("./caption-frames");
    const renderer = await createCaptionFrameRenderer(next);
    const draw = async (...times: number[]) => (await renderer.render(times)).map(String);
    return { renderer, draw, screenshot };
  }

  it("keeps frame order across gaps, overlapping cues, exact boundaries and batches", async () => {
    const { renderer, draw, screenshot } = await open();
    expect(await draw(0, 0.5, 1, 1.5)).toEqual(["0", "0", "1", "1"]);
    expect(await draw(1.9, 2, 2.5, 3)).toEqual(["1", "2", "2", "3"]);
    expect(await draw(3.5, 4, 4.5)).toEqual(["3", "4", "4"]);
    expect(screenshot).toHaveBeenCalledTimes(5);
    await renderer.close();
    await expect(draw(5)).rejects.toThrow("already closed");
  });

  it("does not reuse a failed capture", async () => {
    const { renderer, draw, screenshot } = await open();
    screenshot.mockRejectedValueOnce(new Error("capture failed"));
    await expect(draw(1, 1.1)).rejects.toThrow("capture failed");
    expect(await draw(1.2, 1.3)).toEqual(["1.2", "1.2"]);
    await renderer.close();
  });

  it("keeps the last frame local to each export, including custom fonts and backgrounds", async () => {
    const a = await open();
    const b = await open({ ...classic, style: { ...DEFAULT_STYLE, fontFamily: "Anton", boxEnabled: false } });
    expect(await a.draw(1)).toEqual(["1"]);
    expect(await b.draw(1.1, 1.2)).toEqual(["1.1", "1.1"]);
    expect(await a.draw(1.3)).toEqual(["1"]);
    await Promise.all([a.renderer.close(), b.renderer.close()]);
  });

  it.each(["pop", "fade", "karaoke", "position", "text"] as const)(
    "captures every timestamp for %s", async (layer) => {
      const next = structuredClone(classic);
      if (layer === "position") next.posSegments.push({ id: 1, start: 1, end: 1.1, x: 20, y: 30 });
      else if (layer === "text") next.texts.push({ id: 1, start: 1, end: 1.1 } as CaptionRenderSpec["texts"][number]);
      else next.style.animation = layer;
      const { renderer, draw } = await open(next);
      expect(await draw(1, 1.05, 1.1)).toEqual(["1", "1.05", "1.1"]);
      expect(await draw(1.15)).toEqual(["1.15"]);
      await renderer.close();
    }
  );
});
