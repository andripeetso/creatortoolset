// @vitest-environment happy-dom
import { act, createElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewPlayPlan } from "./plugin";
import { usePlanFollow } from "./review-play";

// The player's own follower (the page's hook), mounted in a DOM with a stand-in <video>: a plan's skip, hold and the
// viewer's controls, which is what the page does while a plug-in's preview plays.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type FakeVideo = {
  currentTime: number;
  paused: boolean;
  seeking: boolean;
  playbackRate: number;
  defaultPlaybackRate: number;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
};

function fakeVideo(): FakeVideo {
  const v: FakeVideo = { currentTime: 0, paused: true, seeking: false, playbackRate: 1, defaultPlaybackRate: 1, play: vi.fn(), pause: vi.fn() };
  v.play.mockImplementation(() => {
    v.paused = false;
    return Promise.resolve();
  });
  v.pause.mockImplementation(() => {
    v.paused = true;
  });
  return v;
}

const plan: ReviewPlayPlan = {
  fps: 25,
  skips: [[50, 75]],
  mutes: [],
  holds: [{ at: 200, frames: 10 }],
  cards: [],
  frames: [],
};

let root: Root;
let host: HTMLDivElement;
let video: FakeVideo;
let ref: RefObject<HTMLVideoElement | null>;
let follow: { holding: number; endHold: () => void };

function Player(props: { plan: ReviewPlayPlan | null; time: number; playing: boolean; base?: number }) {
  follow = usePlanFollow(ref, props.plan, props.time, props.playing, props.base);
  return null;
}

const show = (props: { plan: ReviewPlayPlan | null; time: number; playing: boolean; base?: number }) =>
  act(() => root.render(createElement(Player, props)));

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  video = fakeVideo();
  ref = { current: video as unknown as HTMLVideoElement };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("the page's player follows a plan", () => {
  it("jumps the playhead over a skipped span as it reaches it", () => {
    show({ plan, time: 10 / 25, playing: true });
    expect(video.currentTime).toBe(0);
    show({ plan, time: 51 / 25, playing: true });
    expect(video.currentTime).toBe(75 / 25);
  });

  it("does nothing when the plan is cleared or the video is paused", () => {
    show({ plan: null, time: 10 / 25, playing: true });
    show({ plan: null, time: 51 / 25, playing: true });
    expect(video.currentTime).toBe(0);
    show({ plan, time: 10 / 25, playing: false });
    show({ plan, time: 51 / 25, playing: false });
    expect(video.currentTime).toBe(0);
  });

  it("holds on the named frame, shows the frames to go, then plays on", () => {
    show({ plan, time: 199 / 25, playing: true });
    show({ plan, time: 200 / 25, playing: true });
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBeCloseTo(200.5 / 25);
    expect(follow.holding).toBe(10);
    act(() => vi.advanceTimersByTime(400));
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(follow.holding).toBe(0);
  });

  it("does not resume a hold after the viewer ends it (a pause or seek during the hold)", () => {
    show({ plan, time: 199 / 25, playing: true });
    show({ plan, time: 200 / 25, playing: true });
    act(() => follow.endHold());
    act(() => vi.advanceTimersByTime(1000));
    expect(video.play).not.toHaveBeenCalled();
    expect(follow.holding).toBe(0);
  });

  it("does not resume a hold after the viewer has moved the picture, even if the hold was not ended", () => {
    show({ plan, time: 199 / 25, playing: true });
    show({ plan, time: 200 / 25, playing: true });
    video.currentTime = 3; // a seek the page did not register as a control
    act(() => vi.advanceTimersByTime(1000));
    expect(video.play).not.toHaveBeenCalled();
  });

  it("cancels a pending hold when another video starts playing", () => {
    show({ plan, time: 199 / 25, playing: true });
    show({ plan, time: 200 / 25, playing: true });
    expect(follow.holding).toBe(10);
    const other = document.body.appendChild(document.createElement("video"));
    try {
      act(() => {
        other.dispatchEvent(new Event("play"));
      });
      act(() => vi.advanceTimersByTime(1000));
      expect(video.play).not.toHaveBeenCalled();
      expect(follow.holding).toBe(0);
    } finally {
      other.remove();
    }
  });

  it("syncs playbackRate on base and plan.rates changes without writing mid-seek", () => {
    const rated: ReviewPlayPlan = { ...plan, rates: [{ from: 0, to: 100, rate: 2 }] };
    show({ plan: rated, time: 1, playing: true, base: 1 });
    expect(video.playbackRate).toBe(2);
    expect(video.defaultPlaybackRate).toBe(2);

    // Base speed change applies immediately even when time does not change
    show({ plan: rated, time: 1, playing: true, base: 1.5 });
    expect(video.playbackRate).toBe(3);

    // Mid-seek: does not write playbackRate while seeking is true
    video.seeking = true;
    show({ plan: rated, time: 1, playing: true, base: 0.5 });
    expect(video.playbackRate).toBe(3);
  });

  it("scales hold duration with playback speed and pauses cleanly when a skip reaches the end of the video", () => {
    show({ plan, time: 199 / 25, playing: true, base: 2 });
    show({ plan, time: 200 / 25, playing: true, base: 2 });
    expect(video.paused).toBe(true);
    // 10 frames at 25fps at 2x speed = 200ms instead of 400ms
    act(() => vi.advanceTimersByTime(200));
    expect(video.play).toHaveBeenCalledTimes(1);

    (video as FakeVideo & { duration?: number }).duration = 3;
    show({ plan, time: 51 / 25, playing: true, base: 1 });
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBeCloseTo(2.999);
  });

  it("triggers a hold placed immediately at the landing frame of a preceding skip", () => {
    const adjacent: ReviewPlayPlan = { ...plan, skips: [[100, 200]], holds: [{ at: 200, frames: 10 }] };
    show({ plan: adjacent, time: 99 / 25, playing: true });
    show({ plan: adjacent, time: 100 / 25, playing: true });
    expect(video.currentTime).toBe(200 / 25);

    // While the skip seek is still in flight, lastT is preserved until seeking settles
    video.seeking = true;
    show({ plan: adjacent, time: 200 / 25, playing: true });
    expect(follow.holding).toBe(0);

    video.seeking = false;
    show({ plan: adjacent, time: 200.1 / 25, playing: true });
    expect(follow.holding).toBe(10);
    expect(video.paused).toBe(true);
  });
});
