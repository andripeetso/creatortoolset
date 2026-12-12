import { useEffect, useState } from "react";
import { ALL_FORMATS, BlobSource, Input, UrlSource } from "mediabunny";
import { addWaveBlock, WAVE_HZ } from "@/lib/screen-edit";
import { openTrackReader } from "@/lib/screen-sound-reader";
import type { ScreenSource } from "@/lib/screen-source";

/** Decode enabled tracks in short blocks. Only the combined 20 Hz envelope stays in memory. */
export function useWaveform(source: ScreenSource, duration: number, voice: number | null, sound: number | null) {
  const { url, file } = source;
  const key = JSON.stringify([url, duration, voice, sound]);
  const [state, set] = useState<{ key: string; wave: number[]; error?: boolean } | null>(null);
  const enabled = duration > 0 && (voice !== null || sound !== null);
  useEffect(() => {
    if (!enabled) return;
    let gone = false;
    const input = new Input({ source: file ? new BlobSource(file) : new UrlSource(url), formats: ALL_FORMATS });
    void (async () => {
      const tracks = await input.getAudioTracks();
      const wave: number[] = [];
      for (const index of [voice, sound]) {
        if (index === null || gone) continue;
        const track = tracks[index];
        const sink = track && await openTrackReader(track, 0);
        if (!sink) throw new Error("Missing audio track");
        try {
          const rate = 8000;
          for (let start = 0; start < duration && !gone; start += 5) {
            const planes = await sink.reader.read(start, Math.ceil(Math.min(5, duration - start) * rate), rate);
            addWaveBlock(wave, start * WAVE_HZ, planes, rate);
          }
        } finally {
          sink.close();
        }
      }
      if (!gone) set({ key, wave });
    })()
      .catch(() => {
        if (!gone) set({ key, wave: [], error: true });
      })
      .finally(() => input.dispose());
    return () => { gone = true; };
  }, [duration, voice, sound, url, file, key, enabled]);
  const ready = enabled && state?.key === key;
  return { wave: ready ? state.wave : [], busy: enabled && !ready, error: ready && state.error };
}
