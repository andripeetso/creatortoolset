import { afterEach, describe, expect, it, vi } from "vitest";
import { readKeyBadges, visibleKeys } from "./screen-keys";
import { defaultLook, drawFrame, normalizeLook, type ScreenEvents, type ScreenLook } from "./screen-recording";
import { localSource } from "./screen-source";

const shortcut = { t: 1, label: "⇧⌘K", typing: false };
const letter = { t: 1.25, label: "A", typing: true };
const arrow = { t: 2, label: "→", typing: false };
const keys = [shortcut, letter, arrow];
const events: ScreenEvents = { v: 1, width: 1280, height: 720, moves: [], clicks: [], keys };

describe("key badges", () => {
  it("reads ordered badges and skips malformed entries", () => {
    expect(readKeyBadges([arrow, null, {}, letter, { ...letter, t: -1 }, shortcut, { ...arrow, label: "" }])).toEqual(keys);
    expect(readKeyBadges({})).toEqual([]);
  });

  it("groups rapid presses, starts afresh after a pause and supports seeking backwards", () => {
    expect(visibleKeys(keys, {}, 0.95)).toEqual([]);
    expect(visibleKeys(keys, {}, 1.25)).toEqual([shortcut, letter]);
    expect(visibleKeys(keys, {}, 2.1)).toEqual([arrow]);
    expect(visibleKeys(keys, {}, 3.5)).toEqual([]);
    expect(visibleKeys(keys, {}, 1.1)).toEqual([shortcut]);
  });

  it("keeps typing out of shortcut-only edits and can hide everything", () => {
    expect(visibleKeys(keys, { keyboard: "shortcuts" }, 1.5)).toEqual([shortcut]);
    expect(visibleKeys(keys, { keyboard: "off" }, 1.5)).toEqual([]);
    expect(visibleKeys(keys, { keyDuration: 0.5 }, 1.9)).toEqual([]);
  });

  it("never carries badges through a cut or across the trim", () => {
    const edit = { trim: { start: 1.2, end: 2.5 }, cuts: [{ start: 1.4, end: 1.55 }] };
    expect(visibleKeys(keys, edit, 1.3)).toEqual([letter]);
    expect(visibleKeys(keys, edit, 1.45)).toEqual([]);
    expect(visibleKeys(keys, edit, 1.55)).toEqual([]);
    expect(visibleKeys(keys, edit, 2.5)).toEqual([]);
    expect(visibleKeys(keys, { cuts: [{ start: 1, end: 1.25 }] }, 1.25)).toEqual([letter]);
  });

  it("restores display choices and keeps the size and duration in range", () => {
    const saved = { keyboard: "shortcuts", keyPosition: "top", keySize: 5, keyDuration: -1 } as const;
    expect(normalizeLook(saved, events, 4)).toMatchObject({ ...saved, keySize: 2, keyDuration: 0.5 });
  });

  it("paints on the finished frame even with the pointer hidden", () => {
    const fillText = vi.fn();
    const ctx = new Proxy({ canvas: { width: 1280, height: 720 }, measureText: () => ({ width: 48 }), fillText }, {
      get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
    }) as unknown as CanvasRenderingContext2D;
    function frame(style: Partial<ScreenLook>) {
      fillText.mockClear();
      const look: ScreenLook = { ...defaultLook(events, 4), background: "none", shadow: false, pointerHidden: true, ...style };
      drawFrame(ctx, {} as CanvasImageSource, 1280, 720, 1.5, look, [], [], null, { pointer: { events } });
      return fillText.mock.calls;
    }
    expect(frame({}).map(([label]) => label)).toEqual(["⇧⌘K", "A"]);
    expect(frame({ keyboard: "shortcuts" })[0][2]).toBeGreaterThan(600);
    expect(frame({ keyPosition: "top" })[0][2]).toBeLessThan(100);
    expect(frame({ keyboard: "off" })).toHaveLength(0);
  });
});

describe("opening a local take", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("loads the separate key file only for recordings with badges", async () => {
    const rec = { id: "demo", name: "Demo", createdAt: 1, durationMs: 4000, width: 1280, height: 720, camera: false };
    const fetch = vi.fn(async (url: string) => Response.json(
      url.endsWith("screen-keys.json") ? keys : url.endsWith("screen-events.json") ? { ...events, keys: undefined } : null,
    ));
    vi.stubGlobal("fetch", fetch);
    expect((await localSource(rec).load()).events?.keys).toBeUndefined();
    expect(fetch).not.toHaveBeenCalledWith("ctlocal://demo/screen-keys.json");
    expect((await localSource({ ...rec, keys: true }).load()).events?.keys).toEqual(keys);
  });
});
