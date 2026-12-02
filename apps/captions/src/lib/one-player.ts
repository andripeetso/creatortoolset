/**
 * One player at a time across the window (chat on the left, page on the right, and between cards on either side).
 * Starting any <video> or <audio> pauses every other playing media element and any registered custom transport
 * (such as the NLE). Elements that intentionally play together as one player share an ancestor with `data-media-group`,
 * and live capture previews (`srcObject`) are left alone.
 */

export interface ExternalPlayer {
  pause: () => void;
  /** Container whose own <video>/<audio> elements belong to this player and must not pause it. */
  group?: () => Element | null;
}

const externals = new Set<ExternalPlayer>();

/** Registers a player whose playback isn't solely driven by a DOM media element (e.g. NLE clock, screen-editor timer). */
export function registerPlayer(player: ExternalPlayer): () => void {
  externals.add(player);
  return () => {
    externals.delete(player);
  };
}

/** Pauses every playing <video>/<audio> and registered player except `active` and anything in its media group. */
export function pauseOtherPlayers(active: Element | ExternalPlayer | null = null): void {
  const activeEl = active instanceof Element ? active : null;
  const activeExt = activeEl ? null : (active as ExternalPlayer | null);
  const group = activeEl?.closest("[data-media-group]") ?? activeExt?.group?.() ?? null;

  for (const m of document.querySelectorAll<HTMLMediaElement>("video, audio")) {
    if (m === activeEl || m.paused || m.srcObject) continue;
    if (group && m.closest("[data-media-group]") === group) continue;
    m.pause();
  }
  for (const ext of externals) {
    if (ext === activeExt) continue;
    const extGroup = ext.group?.();
    if (group && extGroup && group === extGroup) continue;
    ext.pause();
  }
}

if (typeof document !== "undefined") {
  // Capture phase: HTMLMediaElement `play` does not bubble.
  document.addEventListener(
    "play",
    (e) => {
      const t = e.target;
      if (!(t instanceof HTMLMediaElement) || t.srcObject) return;
      pauseOtherPlayers(t);
    },
    true,
  );
}
