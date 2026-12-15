import { slideFiles, type Design } from "@contracts/design";
import { downloadBlob } from "@/lib/download";
import { saveExportOnMac } from "@/lib/mac-record";
import { slideSequence } from "@/lib/slide-sequence";
import { zipStored } from "@/lib/story-split";

export type SlideFormat = "slides" | "posters" | "timeline";
export type ExportProgress = { label: string; detail?: string; percent?: number };

export function slideTypes(frames: number, videos = 0): string {
  if (!frames) return "";
  const some = (n: number, one: string) => frames === 1 ? one : `${n} ${one}${n === 1 ? "" : "s"}`;
  if (!videos) return some(frames, "PNG");
  return videos >= frames ? some(frames, "MP4") : `${some(frames - videos, "PNG")} and ${some(videos, "MP4")}`;
}

export const exportLabel = (frames: number, videos: number) => frames ? `Export ${slideTypes(frames, videos)}` : "Export";

type Options = {
  only?: Set<number>;
  canRender?: boolean;
  format?: SlideFormat;
  folder?: string;
  zip?: boolean;
  signal?: AbortSignal;
  progress?: (step: ExportProgress) => void;
  saved?: (name: string) => void;
};

/** Write one slide at a time in document order. Only a ZIP needs to keep all the media in memory. */
export async function downloadFrames(d: Design, {
  only, canRender, format = "slides", folder, zip = !folder, signal = new AbortController().signal, progress, saved,
}: Options = {}) {
  const frames = (d.native?.frames ?? []).flatMap((frame, n) =>
    !only || (frame.id !== undefined && only.has(frame.id)) ? [{ frame, n }] : []);
  if (only && frames.length !== only.size) throw new Error("The selected frames changed. Select them again.");
  if (!d.native || frames.some(({ frame }) => !frame.w || !frame.h)) throw new Error("The latest slides are still being drawn. Try exporting again.");
  if (!frames.length) throw new Error("This design has no frames to export");
  if (format !== "posters" && canRender && frames.some(({ frame }) => frame.ms && !frame.video)) {
    throw new Error("A video could not be drawn. Try exporting again.");
  }

  const base = d.name.replace(/[^\p{L}\p{N} _-]+/gu, " ").trim().replace(/\s+/g, "-") || "design";
  const digits = Math.max(2, String(frames.length).length);
  const total = frames.length + Number(format === "timeline");
  const archive = zip && total > 1;
  let archiveBytes = 0;
  const files: { name: string; data: Uint8Array }[] = [];
  const names: string[] = [];

  async function write(name: string, blob: Blob, index: number, count: number) {
    signal.throwIfAborted();
    if (!folder) {
      downloadBlob(name, blob);
      return name;
    }
    const label = count > 1 ? `Saving file ${index + 1} of ${count}` : "Saving file";
    try {
      const path = await saveExportOnMac(blob, { name, folder }, signal, (part) =>
        progress?.({ label, detail: name, percent: Math.floor((index * 100 + part) / count) }));
      const actual = path.split("/").pop()!;
      saved?.(actual);
      return actual;
    } catch {
      throw new Error(`Could not save ${name}. Check the folder and available space.`);
    }
  }

  for (const [index, { n, frame }] of frames.entries()) {
    signal.throwIfAborted();
    const video = format !== "posters" && frame.video;
    const name = `${base}-${String(index + 1).padStart(digits, "0")}.${video ? "mp4" : "png"}`;
    const urls = slideFiles(d.id, d.native, n, !!only);
    progress?.({ label: `Downloading file ${index + 1} of ${frames.length}`, detail: name });
    const r = await fetch(video ? urls.mp4 : urls.png, { signal });
    if (!r.ok) throw new Error(`Could not download slide ${index + 1}. Try exporting again.`);
    if (archive) {
      const data = new Uint8Array(await r.arrayBuffer());
      archiveBytes += data.length + 30 + new TextEncoder().encode(name).length;
      if (archiveBytes > 0xffffffff) throw new Error("These slides exceed the 4 GB ZIP limit. Export them as separate files.");
      files.push({ name, data });
      names.push(name);
    } else {
      const blob = await r.blob();
      names.push(await write(name, folder ? blob : blob.slice(0, blob.size, video ? "video/mp4" : "image/png"), index, total));
    }
  }
  if (format === "timeline") {
    // The Mac may have added a suffix to avoid overwriting a file. Link the actual names.
    const clips = frames.map(({ frame }, i) => ({ ...frame, file: names[i] }));
    const edit = slideSequence(d.id, d.name, d.native.revision, clips);
    const name = base + ".otio";
    if (archive) files.push({ name, data: new TextEncoder().encode(edit) });
    else await write(name, new Blob([edit]), frames.length, total);
  }
  if (archive) {
    signal.throwIfAborted();
    progress?.({ label: "Creating ZIP", detail: base + ".zip" });
    await write(base + ".zip", zipStored(files), 0, 1);
  }
}
