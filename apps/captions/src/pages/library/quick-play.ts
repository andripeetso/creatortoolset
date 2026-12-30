// A sound's tile plays it in place (Gallery, grid): one sound at a time, a second click stops it, no clip window.

import { useEffect, useSyncExternalStore } from "react";
import type { AssetCard } from "@contracts/library";
import { localCopies } from "@/lib/here";
import { playbackUrls } from "@/lib/media-playback";

let audio: HTMLAudioElement | null = null;
let playing: string | null = null;
let share = 0;
let turn = 0;
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((l) => l());

/** Stops whatever plays. */
export function stopQuickPlay() {
  turn++;
  audio?.pause();
  playing = null;
  share = 0;
  tell();
}

/** Plays `a` from the start, or stops it when it is the one playing. `serverPlays` false: only this computer's copy plays. */
export async function toggleQuickPlay(a: Pick<AssetCard, "id" | "libraryId" | "versionId">, serverPlays = true) {
  if (playing === a.id) return stopQuickPlay();
  stopQuickPlay();
  const n = turn;
  playing = a.id;
  tell();
  const local = await localCopies(a.libraryId, a.versionId).catch(() => []);
  if (n !== turn) return; // another click came first
  const urls = playbackUrls(...local, serverPlays ? `/api/library/media/${a.versionId}/play` : undefined);
  audio ??= new Audio();
  audio.ontimeupdate = () => {
    share = audio?.duration ? audio.currentTime / audio.duration : 0;
    tell();
  };
  const el = audio;
  el.onended = () => n === turn && stopQuickPlay();
  const next = (at = 0) => {
    const src = urls.shift();
    if (!src) return stopQuickPlay();
    const failed = () => {
      if (n === turn && el.onerror === failed) next(el.currentTime || at);
    };
    el.onerror = failed;
    el.src = src;
    if (at) el.currentTime = at;
    void el.play().catch(failed);
  };
  next();
}

const NOOP_SUBSCRIBE = () => () => {};
const NOOP_SNAPSHOT = () => null;
const subscribeQuickPlay = (l: () => void) => (listeners.add(l), () => { listeners.delete(l); });

/** How far `id` has played (0 to 1) while it plays, else null; stops it when its tile goes. */
export function useQuickPlay(id: string, enabled = true): number | null {
  const at = useSyncExternalStore(
    enabled ? subscribeQuickPlay : NOOP_SUBSCRIBE,
    enabled ? () => (playing === id ? share : null) : NOOP_SNAPSHOT,
    NOOP_SNAPSHOT,
  );
  useEffect(() => {
    if (!enabled) return;
    return () => void (playing === id && stopQuickPlay());
  }, [id, enabled]);
  return at;
}
