import { useLibraryPlayback } from "./here";
import { useEffect, type RefObject } from "react";
import { playerRef, useStudio } from "./store";

/** A freshly dropped file already plays from a blob. When reopening, resolve its
 * Library version for playback without changing the project's export or transcription input. */
export function useCaptionPlayback(enabled = true) {
  const url = useStudio((s) => s.videoUrl);
  const clip = useStudio((s) => s.clips.find((c) => c.id === s.activeClipId));
  // A ready retry follows an error on the original. Go straight to the editing copy.
  const linked = enabled && url?.startsWith("/api/projects/") && !url.includes("?ready=") ? clip?.media : undefined;
  const backup = enabled && url?.startsWith("blob:") ? clip?.playbackProxy : undefined;
  return useLibraryPlayback(linked?.libraryId, linked?.versionId, enabled ? url ?? undefined : undefined, backup);
}

/** Before the player mounts, the active clip's playing flag holds the request.
 * Switching clips resets that flag, just as it resets the playhead. */
export function toggleCaptionPlayback() {
  const v = playerRef.video;
  const s = useStudio.getState();
  if (!v) {
    if (s.videoUrl) s.setPlaying(!s.playing);
  } else if (v.paused) {
    void v.play().catch(() => {});
  } else v.pause();
}

export function useCaptionPlayer(ref: RefObject<HTMLVideoElement | null>) {
  const play = useCaptionPlayback();
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    playerRef.video = v;
    const { currentTime, playing } = useStudio.getState();
    if (currentTime > 0 && !v.currentTime) v.currentTime = currentTime;
    if (playing && v.paused) void v.play().catch(() => {
      if (playerRef.video === v && v.paused) useStudio.getState().setPlaying(false);
    });
    return () => {
      if (playerRef.video === v) playerRef.video = null;
    };
  }, [ref, play.src]);
  return play;
}
