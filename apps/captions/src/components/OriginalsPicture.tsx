import { fastLocalUrl } from "@/lib/local-files";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { ReviewPlayPlan } from "@/lib/plugin";
import { editedClock } from "@/lib/synced-sound";

// The talent shots of an edit played from their camera originals (the plan's `picture`), over the render: two players,
// the shot on now and the next one waiting on its first frame, on the edited timeline's clock (the sound's clock), so a
// shot made longer shows the take past the cut instead of a held frame. Where no piece is (B-roll, cards, a removed
// shot) or a piece's file isn't ready, the render shows through.

type Piece = NonNullable<ReviewPlayPlan["picture"]>[number];
const DRIFT_S = 0.12;

export function OriginalsPicture({ video, plan, holding, filter }: {
  video: RefObject<HTMLVideoElement | null>;
  plan: ReviewPlayPlan | null;
  holding: number;
  filter?: string;
}) {
  const a = useRef<HTMLVideoElement>(null);
  const b = useRef<HTMLVideoElement>(null);
  const hold = useRef(holding);
  hold.current = holding;
  const [shown, setShown] = useState<{ el: 0 | 1; piece: Piece } | null>(null);
  const pieces = plan?.picture;
  const key = pieces?.length ? JSON.stringify([plan!.fps, plan!.skips, plan!.holds, plan!.rates, pieces]) : "";

  useEffect(() => {
    const el = video.current;
    const players = [a.current, b.current];
    if (!key || !el || !plan?.picture || !players[0] || !players[1]) return void setShown(null);
    const list = plan.picture;
    const fps = plan.fps || 25;
    const clock = editedClock(el, plan, hold);
    const loaded: (Piece | null)[] = [null, null];
    const queued: (number | null)[] = [null, null];
    const starting = [false, false];
    // a file that won't play (missing, not allowed, a decode error) is left to the render from then on; a player whose
    // picture stops moving while the clock runs (a stall) shows the render until it moves again
    const bad = new Set<string>();
    const failed = (k: 0 | 1) => () => {
      const src = loaded[k]?.src;
      const v = players[k]!;
      if (!src) return;
      if (fastLocalUrl(src) !== src && v.src === fastLocalUrl(src)) v.src = src;
      else bad.add(src);
    };
    const flushSeek = (k: 0 | 1) => {
      const v = players[k]!;
      const next = queued[k];
      if (next === null || v.readyState < 1 || v.seeking) return;
      queued[k] = null;
      if (Math.abs(v.currentTime - next) > 0.005) v.currentTime = next;
    };
    const onError = [failed(0), failed(1)];
    const onReady = [() => flushSeek(0), () => flushSeek(1)];
    players.forEach((v, k) => {
      v!.addEventListener("error", onError[k]);
      v!.addEventListener("loadedmetadata", onReady[k]);
      v!.addEventListener("seeked", onReady[k]);
    });
    let moved = { el: -1, t: -1, at: 0 };
    const seekTo = (k: 0 | 1, at: number) => {
      const v = players[k]!;
      if (v.readyState < 1 || v.seeking) {
        queued[k] = at;
        return;
      }
      queued[k] = null;
      if (Math.abs(v.currentTime - at) > 0.005) v.currentTime = at;
    };
    const load = (k: 0 | 1, p: Piece, at: number) => {
      const v = players[k]!;
      if (loaded[k]?.src !== p.src) {
        queued[k] = null;
        if (p.src.startsWith("ctlocal:")) v.crossOrigin = "anonymous";
        else v.removeAttribute("crossorigin");
        v.src = fastLocalUrl(p.src);
      }
      loaded[k] = p;
      seekTo(k, at);
    };
    let last: { el: 0 | 1; piece: Piece } | null = null;
    let frame = 0;
    const tick = () => {
      frame = requestAnimationFrame(tick);
      const c = clock();
      const f = c.t * fps;
      const now = list.find((p) => f >= p.at && f < p.at + p.frames && !bad.has(p.src));
      const next = list.find((p) => p.at > f && !bad.has(p.src));
      let on: 0 | 1 | null = null;
      if (now) {
        const want = now.offset + (c.t - now.at / fps) * (now.rate ?? 1);
        on = loaded[0] === now ? 0 : loaded[1] === now ? 1 : last?.el === 0 ? 1 : 0;
        const v = players[on]!;
        if (loaded[on] !== now) load(on, now, want);
        else {
          flushSeek(on);
          if (Math.abs(v.currentTime - want) > (c.run ? DRIFT_S : 0.5 / fps)) seekTo(on, want);
        }
        const wantRate = c.rate * (now.rate ?? 1);
        if (Number.isFinite(wantRate) && wantRate > 0) {
          v.defaultPlaybackRate = wantRate;
          if (!v.seeking && Math.abs(v.playbackRate - wantRate) > 1e-3) v.playbackRate = wantRate;
        }
        if (c.run && v.paused && !v.seeking && v.readyState >= 1 && !starting[on]) {
          const slot = on;
          starting[slot] = true;
          void v.play().catch(() => {}).finally(() => {
            starting[slot] = false;
          });
        }
        if (!c.run && !v.paused) v.pause();
      }
      // the other player waits on the next shot's first frame
      const spare = on === 0 ? 1 : 0; // between shots (B-roll on screen) player 0 waits
      if (spare !== null && next && loaded[spare] !== next) {
        load(spare, next, next.offset);
        players[spare]!.pause();
      } else if (spare !== null) {
        flushSeek(spare);
      }
      let ready = on !== null && players[on]!.readyState >= 2 && !players[on]!.seeking;
      if (on !== null) { // stalled: running, yet its picture hasn't moved for half a second
        const v = players[on]!;
        const ms = performance.now();
        if (moved.el !== on || Math.abs(v.currentTime - moved.t) > 1e-3 || !c.run) moved = { el: on, t: v.currentTime, at: ms };
        else if (ms - moved.at > 500) ready = false;
      }
      const show = now && ready && on !== null ? { el: on, piece: now } : null;
      if (show?.el !== last?.el || show?.piece !== last?.piece) setShown(show);
      last = show;
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      players.forEach((v, k) => {
        v!.removeEventListener("error", onError[k]);
        v!.removeEventListener("loadedmetadata", onReady[k]);
        v!.removeEventListener("seeked", onReady[k]);
      });
      for (const v of players) {
        v!.pause();
        v!.removeAttribute("src");
        v!.load();
      }
      setShown(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on what plays, not on the plan object
  }, [key]);

  if (!key) return null;
  const box = (k: 0 | 1) => {
    const p = shown?.el === k ? shown.piece : null;
    return {
      left: `${(p?.x ?? 0) * 100}%`, top: `${(p?.y ?? 0) * 100}%`, width: `${(p?.s ?? 1) * 100}%`, height: `${(p?.s ?? 1) * 100}%`,
      visibility: p ? ("visible" as const) : ("hidden" as const), filter,
    };
  };
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" style={{ background: shown ? "black" : "transparent" }}>
      <video ref={a} muted playsInline preload="auto" className="absolute max-w-none object-cover" style={box(0)} />
      <video ref={b} muted playsInline preload="auto" className="absolute max-w-none object-cover" style={box(1)} />
    </div>
  );
}
