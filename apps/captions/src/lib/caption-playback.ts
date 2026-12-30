import { useLibraryPlayback } from "./here";
import { useStudio } from "./store";

/** A freshly dropped file already plays from a blob. When reopening, resolve its
 * Library version for playback without changing the project's export or transcription input. */
export function useCaptionPlayback(enabled = true) {
  const url = useStudio((s) => s.videoUrl);
  const media = useStudio((s) => s.clips.find((clip) => clip.id === s.activeClipId)?.media);
  const linked = enabled && url?.startsWith("/api/projects/") ? media : undefined;
  return useLibraryPlayback(linked?.libraryId, linked?.versionId, enabled ? url ?? undefined : undefined);
}
