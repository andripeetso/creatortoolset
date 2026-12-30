import type { VideoHTMLAttributes } from "react";
import { useLibraryPlayback } from "@/lib/here";

/** A library preview, including any time fragment, follows the same file choices as Finals. */
export function LibraryVideo({ libraryId, versionId, fragment = "", onError, onLoadedMetadata, ...props }:
  Omit<VideoHTMLAttributes<HTMLVideoElement>, "src"> & { libraryId?: string; versionId: string; fragment?: string }) {
  const play = useLibraryPlayback(libraryId, versionId);
  return <video {...props} src={play.src && play.src + fragment}
    onLoadedMetadata={(e) => { play.onLoadedMetadata(e); onLoadedMetadata?.(e); }} onError={(e) => { if (!play.onError(e)) onError?.(e); }} />;
}
