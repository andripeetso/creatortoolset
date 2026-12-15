import type { DesignNative } from "@contracts/design";

type Slide = DesignNative["frames"][number] & { file: string };

// A portable edit keeps adjacent media paths relative. Millisecond time values
// preserve slide boundaries independently of the clips' different frame rates.
export function slideSequence(id: string, name: string, revision: string | undefined, slides: Slide[], hold = 3000) {
  const time = (value: number) => ({ OTIO_SCHEMA: "RationalTime.1", value, rate: 1000 });
  const range = (ms: number) => ({ OTIO_SCHEMA: "TimeRange.1", start_time: time(0), duration: time(ms) });
  const track = (kind: "Video" | "Audio") => ({
    OTIO_SCHEMA: "Track.1", kind, name: kind === "Video" ? "V1" : "A1",
    children: slides.map((s) => {
      const duration = range(s.ms || s.holdMs || hold);
      if (kind === "Audio" && !s.video) return { OTIO_SCHEMA: "Gap.1", source_range: duration };
      return {
        OTIO_SCHEMA: "Clip.2", name: s.name, source_range: duration,
        media_references: { DEFAULT_MEDIA: { OTIO_SCHEMA: "ExternalReference.1", target_url: s.file, available_range: duration } },
        active_media_reference_key: "DEFAULT_MEDIA",
        metadata: { designer: { id, revision, frame: s.id, width: s.w, height: s.h } },
      };
    }),
  });
  const children = [track("Video")];
  if (slides.some((s) => s.video)) children.push(track("Audio"));
  return JSON.stringify({ OTIO_SCHEMA: "Timeline.1", name, global_start_time: { ...time(0), rate: 30 }, tracks: { OTIO_SCHEMA: "Stack.1", children } }, null, 2);
}
