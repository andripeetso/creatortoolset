import { useEffect, useState } from "react";
import { ALL_FORMATS, BlobSource, Input, UrlSource } from "mediabunny";
import { WAVE_HZ } from "@/lib/screen-edit";
import { openTrackReader } from "@/lib/screen-sound-reader";
import type { ScreenSource } from "@/lib/screen-source";

/** Decode in short blocks so a long recording only retains its 20 Hz envelope. */
export function useWaveform(source: ScreenSource, duration: number, track: number | null) {
  const [state, set] = useState<{ wave: number[]; busy: boolean; error?: boolean }>({ wave: [], busy: false });
  const { url, file } = source;
  useEffect(() => {
    set({ wave: [], busy: false });
    if (track === null || !duration) return;
    let gone = false;
    const input = new Input({ source: file ? new BlobSource(file) : new UrlSource(url), formats: ALL_FORMATS });
    set({ wave: [], busy: true });
    void (async () => {
      const audio = (await input.getAudioTracks())[track];
      if (!audio) return [];
      const sink = await openTrackReader(audio, 0);
      if (!sink) throw new Error();
      const wave: number[] = [];
      try {
        const rate = 8000,
          step = rate / WAVE_HZ;
        for (let start = 0; start < duration && !gone; start += 5) {
          const planes = await sink.reader.read(start, Math.ceil(Math.min(5, duration - start) * rate), rate);
          for (let i = 0; i < planes[0].length; i += step) {
            let energy = 0;
            for (const channel of planes) for (let k = i; k < i + step && k < channel.length; k++) energy += channel[k] ** 2;
            wave.push(Math.sqrt(energy / (step * planes.length)));
          }
        }
        return wave;
      } finally {
        sink.close();
      }
    })()
      .then((wave) => {
        if (!gone) set({ wave, busy: false });
      })
      .catch(() => {
        if (!gone) set({ wave: [], busy: false, error: true });
      })
      .finally(() => input.dispose());
    return () => {
      gone = true;
    };
  }, [duration, track, url, file]);
  return state;
}
