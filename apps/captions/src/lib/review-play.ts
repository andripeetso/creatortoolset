import { useEffect, useRef, useState, type RefObject } from "react";
import { rateAt } from "@contracts/edit-timeline";
import { registerPlayer } from "./one-player";
import type { ReviewPlayPlan } from "./plugin";

// How the Review player follows a plug-in's play plan (ReviewPlayPlan, in frames at plan.fps). Pure: the page applies
// the result to its <video>. A skip is jumped over (the frames before its end are not shown); a hold stops on the frame
// it names, for `frames` frames, then plays on; the old cut plays as the render has it otherwise.

export type FollowAction =
  | { kind: "none" }
  | { kind: "seek"; to: number }
  | { kind: "hold"; to: number; frames: number };

/** `pos` and `was` are the playhead in seconds now and at the last check; the action's `to` is in seconds too. */
export function followPlan(plan: ReviewPlayPlan, pos: number, was: number): FollowAction {
  const fps = plan.fps || 25;
  const pf = pos * fps;
  const lastF = was * fps;
  const skip = plan.skips.find(([a, b]) => pf >= a - 1.01 && pf < b - 0.5);
  if (skip) return { kind: "seek", to: skip[1] / fps };
  const hold = plan.holds.find((h) => lastF < h.at - 0.01 && pf >= h.at - 0.01 && pf < h.at + Math.max(4, fps * 0.5));
  if (hold) return { kind: "hold", to: (hold.at + 0.5) / fps, frames: hold.frames };
  return { kind: "none" };
}

/** Whether the picture is muted at `pos` seconds (a voice taken out on the timeline). */
export function mutedAt(plan: ReviewPlayPlan | null, pos: number): boolean {
  if (!plan) return false;
  const f = pos * (plan.fps || 25);
  return plan.mutes.some(([a, b]) => f >= a && f < b);
}

/** True when moving from `was` to `pos` seconds crosses any skip, hold, mute, speed, reframe, grade, or overlay card boundary. */
export function planBoundaryCrossed(plan: ReviewPlayPlan | null, pos: number, was: number): boolean {
  if (!plan) return false;
  if (followPlan(plan, pos, was).kind !== "none") return true;
  const fps = plan.fps || 25;
  const pf = pos * fps;
  const wf = was * fps;
  const f = Math.floor(pf + 1e-3);
  const w = Math.floor(wf + 1e-3);
  if (mutedAt(plan, pos) !== mutedAt(plan, was)) return true;
  if (rateAt(plan, pf) !== rateAt(plan, wf)) return true;
  if (plan.frames.findIndex((r) => pf >= r.from && pf < r.to) !== plan.frames.findIndex((r) => wf >= r.from && wf < r.to)) return true;
  if (plan.looks?.length && plan.looks.findIndex((r) => pf >= r.from && pf < r.to) !== plan.looks.findIndex((r) => wf >= r.from && wf < r.to)) return true;
  if (f !== w) {
    for (const c of plan.cards) {
      if ((f >= c.from && f < c.to) !== (w >= c.from && w < c.to)) return true;
      if (c.src && (f >= c.from - 2 * fps && f < c.to) !== (w >= c.from - 2 * fps && w < c.to)) return true;
    }
  }
  return false;
}

/**
 * The page's follower: while it plays, the video skips, holds and follows `plan` as the playhead reaches each span, and
 * plays a sped-up or slowed shot (`plan.rates`) at `base` (the page's own speed) times its rate. A hold
 * pauses on its frame, shows `holding` frames to go on the chip, then plays on, but only while the viewer has not moved
 * (paused or sought away); `endHold` ends a hold at once and the page calls it on every control the viewer uses.
 */
export function usePlanFollow(
  video: RefObject<HTMLVideoElement | null>,
  plan: ReviewPlayPlan | null,
  time: number,
  playing: boolean,
  base = 1,
  opts?: { scrubbing?: RefObject<boolean>; onSeek?: (to: number) => void },
): { holding: number; endHold: () => void } {
  const [holding, setHolding] = useState(0);
  const holdTimer = useRef(0);
  const lastT = useRef(0);
  const endHold = () => {
    window.clearTimeout(holdTimer.current);
    setHolding(0);
  };
  useEffect(() => {
    const el = video.current;
    if (!el || !playing || el.seeking) return;
    // the page's speed times the shot's (a speed edit), and back to the page's own once no plan or no speed is there
    const want = base * (plan ? rateAt(plan, time * (plan.fps || 25)) : 1);
    if (Number.isFinite(want) && want > 0) {
      el.defaultPlaybackRate = want;
      if (Math.abs(el.playbackRate - want) > 1e-3) el.playbackRate = want;
    }
  }, [video, plan, time, playing, base]);
  useEffect(() => {
    const el = video.current;
    if (!plan || !playing || !el || opts?.scrubbing?.current) {
      lastT.current = time;
      return;
    }
    if (el.seeking) return;
    const was = lastT.current;
    lastT.current = time;
    const act = followPlan(plan, time, was);
    if (act.kind === "seek") {
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Infinity;
      if (act.to >= dur - 0.02) {
        const end = Math.max(0, dur - 0.001);
        el.pause();
        if (opts?.onSeek) opts.onSeek(end);
        else el.currentTime = end;
        lastT.current = end;
      } else {
        if (opts?.onSeek) opts.onSeek(act.to);
        else el.currentTime = act.to;
        lastT.current = Math.max(0, act.to - 0.02 / (plan.fps || 25));
      }
    } else if (act.kind === "hold") { // a longer shot: its frame stays up, silent, as the take would run on
      el.pause();
      el.currentTime = act.to;
      lastT.current = act.to;
      window.clearTimeout(holdTimer.current);
      setHolding(act.frames);
      const rate = Number.isFinite(base) && base > 0 ? base : 1;
      holdTimer.current = window.setTimeout(() => {
        setHolding(0);
        if (el.paused && Math.abs(el.currentTime - act.to) < 0.05) void el.play();
      }, (act.frames / (plan.fps || 25) / rate) * 1000);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the playhead and play transitions
  }, [time, playing, plan]);
  useEffect(() => () => window.clearTimeout(holdTimer.current), []);
  useEffect(() => registerPlayer({
    pause: () => {
      window.clearTimeout(holdTimer.current);
      setHolding(0);
    },
    group: () => video.current?.closest?.("[data-media-group]") ?? null,
  }), [video]);
  return { holding, endHold };
}
