// @vitest-environment happy-dom
import { StrictMode, act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SocialVideo } from "@contracts/social";
import { FinalsReviewPlayer } from "./FinalsReviewPlayer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const video = (pieceId: string, versionId: string): SocialVideo => ({
  pieceId,
  versionId,
  libraryId: "library",
  itemId: "item-" + versionId,
  label: versionId,
  caption: "",
  title: pieceId,
  winner: 0,
});
const a = video("first", "a");
const b = video("first", "b");
const next = video("second", "c");
const onNote = vi.fn();
const onCut = vi.fn();
const onPosition = vi.fn();
let host: HTMLDivElement;
let root: Root;
const show = (props: Partial<ComponentProps<typeof FinalsReviewPlayer>> = {}) =>
  act(async () =>
    root.render(
      <StrictMode>
        <FinalsReviewPlayer video={a} cuts={[a, b]} active next={next} onCut={onCut} onNote={onNote} onPosition={onPosition} {...props} />
      </StrictMode>,
    ),
  );
const current = () => host.querySelector<HTMLVideoElement>("video:not([hidden])")!;
const key = (k: string, target: EventTarget = document.body, extra?: KeyboardEventInit) =>
  act(() => void target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: k, ...extra })));
const emit = (v: HTMLVideoElement, name: string) => act(() => void v.dispatchEvent(new Event(name)));
const load = (v: HTMLVideoElement, duration = 20) => {
  Object.defineProperties(v, {
    duration: { value: duration, configurable: true },
    readyState: { value: 4, configurable: true },
  });
  emit(v, "loadedmetadata");
};

beforeEach(() => {
  vi.clearAllMocks();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLVideoElement) {
    Object.defineProperty(this, "paused", { value: false, configurable: true });
    this.dispatchEvent(new Event("play"));
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLVideoElement) {
    Object.defineProperty(this, "paused", { value: true, configurable: true });
    this.dispatchEvent(new Event("pause"));
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.macPlaces;
  delete (window as { webkit?: unknown }).webkit;
});

describe("Finals review player", () => {
  it("honors play, pause and a seek before metadata arrives", async () => {
    await show({ next: undefined, card: { durationS: 20 } as NonNullable<ComponentProps<typeof FinalsReviewPlayer>["card"]> });
    key(" ");
    key(" ");
    const slider = host.querySelector<HTMLInputElement>('input[aria-label="Video position"]')!;
    expect(slider.disabled).toBe(false);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "9");
    act(() => void slider.dispatchEvent(new Event("input", { bubbles: true })));
    load(current());
    expect(current().currentTime).toBe(9);
    expect(current().paused).toBe(true);
  });

  it("keeps the current time, speed and paused state across cuts, then promotes the next preloaded element", async () => {
    await show({ resumeAt: 4 });
    expect(host.querySelectorAll("video")).toHaveLength(2);
    const first = current();
    const warm = host.querySelector<HTMLVideoElement>("video[hidden]")!;
    expect(warm.getAttribute("src")).toBe("/api/library/media/c/play");
    expect(warm.preload).toBe("auto");
    load(warm);
    expect(warm.paused).toBe(true);
    load(first);
    expect(first.currentTime).toBe(4);
    key("3");
    expect(first.playbackRate).toBe(1.5);
    first.currentTime = 8.6;
    key(" ");
    expect(first.paused).toBe(true);
    key("ArrowRight");
    expect(onCut).toHaveBeenCalledWith(b);
    await show({ video: b, resumeAt: 1 });
    const second = current();
    load(second);
    expect(second.currentTime).toBe(8.6);
    expect(second.playbackRate).toBe(1.5);
    expect(second.paused).toBe(true);
    key(" ");
    second.currentTime = 12;
    const order = [...host.querySelectorAll("video")];
    key("ArrowLeft");
    await show();
    order.forEach((v, i) => expect(host.querySelectorAll("video")[i]).toBe(v));
    expect(current()).toBe(first);
    expect(first.currentTime).toBe(12);
    expect(first.paused).toBe(false);
    expect(second.paused).toBe(true);
    await show({ video: next, cuts: [next], next: undefined });
    expect(current()).toBe(warm);
    expect(current().currentTime).toBe(0);
    expect(current().paused).toBe(false);
    expect(current().playbackRate).toBe(1.5);
    expect(first.hasAttribute("src")).toBe(false);
    expect(second.hasAttribute("src")).toBe(false);
  });

  it("reports each second once, pauses at a timestamped note and replays only the opening", async () => {
    await show();
    const v = current();
    load(v);
    v.currentTime = 7.25;
    emit(v, "timeupdate");
    v.currentTime = 7.8;
    emit(v, "timeupdate");
    expect(onPosition.mock.calls).toEqual([[7]]);
    key("c");
    expect(onNote).toHaveBeenCalledWith(7.8);
    expect(v.paused).toBe(true);
    key("h");
    expect(v.currentTime).toBe(0);
    expect(v.paused).toBe(false);
    v.currentTime = 3.1;
    emit(v, "timeupdate");
    expect(v.paused).toBe(true);
    expect(v.currentTime).toBe(3);
    key(" ");
    v.currentTime = 4;
    emit(v, "timeupdate");
    expect(v.paused).toBe(false);
  });

  it("ignores typing, modified keys and inactive panels", async () => {
    await show();
    const v = current();
    load(v);
    const textarea = host.appendChild(document.createElement("textarea"));
    key("c", textarea);
    key("ArrowRight", textarea);
    key("ArrowRight", document.body, { altKey: true });
    key(" ", host.querySelector("button")!);
    expect(v.paused).toBe(false);
    await show({ active: false });
    expect(v.paused).toBe(true);
    key("ArrowRight");
    key("c");
    key(" ");
    expect(v.paused).toBe(true);
    expect(onCut).not.toHaveBeenCalled();
    expect(onNote).not.toHaveBeenCalled();
  });

  it("drops late media events and disables notes after submission", async () => {
    await show();
    const old = current();
    await show({ video: next, cuts: [next], next: undefined, canNote: false });
    const v = current();
    load(v);
    load(old);
    emit(old, "timeupdate");
    key("c");
    expect(old.paused).toBe(true);
    expect(v.paused).toBe(false);
    expect(onNote).not.toHaveBeenCalled();
    expect(onPosition).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Note");
  });

  it("uses this Mac's original, then a cached proxy and the server, preserving the playhead on failure and retry", async () => {
    document.documentElement.dataset.macPlaces = "1";
    (window as { webkit?: unknown }).webkit = {
      messageHandlers: {
        thisMac: {
          postMessage: async () => ({ versions: { a: { state: "here", url: "ctlocal://media/original", cached: "ctlocal://media/proxy" } } }),
        },
      },
    };
    await show({ next: undefined });
    expect(current().getAttribute("src")).toBe("ctlocal://media/original");
    load(current());
    current().currentTime = 6;
    emit(current(), "error");
    expect(current().getAttribute("src")).toBe("ctlocal://media/proxy");
    load(current());
    expect(current().currentTime).toBe(6);
    emit(current(), "error");
    expect(current().getAttribute("src")).toBe("/api/library/media/a/play");
    load(current());
    expect(current().currentTime).toBe(6);
    emit(current(), "error");
    expect(host.textContent).toContain("Could not play video");
    await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(current().getAttribute("src")).toBe("ctlocal://media/original");
    load(current());
    expect(current().currentTime).toBe(6);
  });
});
