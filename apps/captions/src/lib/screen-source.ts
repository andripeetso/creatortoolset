import { getScreenRecording, reviewApi, saveScreenLook, type ReviewVersion } from "./review";
import { postToApp, type LocalRecording } from "./mac-record";
import { localFileUrl, localFilesOverlap, readLocalFile } from "./local-files";
import type { FaceTrack, ScreenEvents, ScreenLook } from "./screen-recording";
import { readKeyBadges } from "./screen-keys";

/** Where the screen recorder editor gets its recording: a Review video version, or a local recording on this Mac. */
export type ScreenSource = {
  /** The screen video (`<video src>` and the export's input). Always used with crossOrigin "anonymous". */
  url: string;
  /** The camera video beside it, when the recording has one. */
  cameraUrl: string | null;
  /** The same two files as copies in the page, when they were read whole first: the export reads these. */
  file?: Blob;
  cameraFile?: Blob;
  name: string;
  workspace?: string | null;
  study?: (job: "words" | "covers", signal: AbortSignal, progress: (part: number) => void, track?: number) => Promise<Pick<ScreenEvents, "covers" | "words" | "wordsTrack">>;
  /** The pointer log and the saved look (null until the look is first saved). */
  load(): Promise<{ events: ScreenEvents | null; look: Partial<ScreenLook> | null; warning?: string; unreadable?: boolean }>;
  /** Keeps the look. The caller debounces. */
  saveLook(look: ScreenLook): void | Promise<void>;
  /** The address of the recording's cursor image `i` (events.cursors), where the recording keeps them (a local recording). */
  cursor?(i: number): string;
  /** Where the face is in the camera file, when it was found before (a local recording); null when not. */
  faces?(): Promise<FaceTrack | null>;
  /** Has the Mac app find the face in the camera file (a local recording, an app that reports `faces`); `part` hears 0–1. */
  findFaces?(part: (p: number) => void): Promise<FaceTrack | null>;
};

/** A Review video version: the play URL (local when already resolved), the pointer log and look kept on the server. */
export function reviewSource(assetId: string, version: ReviewVersion, playUrl?: string): ScreenSource {
  return {
    url: playUrl || reviewApi(`/api/review/assets/${assetId}`).media(version, "play"),
    cameraUrl: null,
    name: version.name,
    load: () => getScreenRecording(assetId, version.n),
    async saveLook(look) {
      try {
        await saveScreenLook(assetId, version.n, look);
      } catch {
        throw new Error("Could not save the edits in Review.");
      }
    },
  };
}

const supportsEditReceipts = () => typeof document !== "undefined" && document.documentElement.dataset.macRecordEdits === "1";

function saveLocalLook(id: string, look: ScreenLook) {
  const data = JSON.stringify(look);
  if (!supportsEditReceipts()) {
    if (new Blob([data]).size > 256 * 1024) throw new Error("Update the Mac app to save a large edit.");
    return postToApp(`record-look:${id}:${data}`);
  }
  const run = crypto.randomUUID();
  return new Promise<void>((resolve, reject) => {
    const finish = (saved: boolean) => {
      window.clearTimeout(timer);
      window.removeEventListener("mac-record-saved", receive);
      if (saved) resolve();
      else reject(new Error("Could not save the edits on this Mac."));
    };
    const receive = (event: Event) => {
      const result = (event as CustomEvent).detail;
      if (result?.run === run) finish(result.saved === true);
    };
    const timer = window.setTimeout(() => finish(false), 15000);
    window.addEventListener("mac-record-saved", receive);
    try {
      postToApp(`record-saveLook:${id}:${run}:${data}`);
    } catch {
      finish(false);
    }
  });
}

function unreadableEdit(events: ScreenEvents) {
  return {
    events,
    look: { keyboard: "off" as const },
    unreadable: true,
    warning: "Could not load the saved edits." + (events.keys?.length ? " Key presses are hidden." : ""),
  };
}

/** A local recording on this Mac, read from the app's ctlocal:// scheme; the look goes back to the app. */
export function localSource(rec: LocalRecording): ScreenSource {
  const file = (name: string) => `ctlocal://${rec.id}/${name}`;
  const analysis = async (job: "words" | "covers", signal?: AbortSignal) => {
    const r = await fetch(file(`screen-${job}.json`), { signal, cache: "no-store" });
    if (!r.ok) throw new Error("Could not open the analysis");
    const data = await r.json();
    if (!Array.isArray(data?.[job])) throw new Error("Could not read the analysis");
    return job === "words" ? { words: data.words, wordsTrack: data.wordsTrack ?? 0 } : { covers: data.covers };
  };
  const faces = () =>
    fetch(file("camera-faces.json"))
      .then((r) => (r.ok ? (r.json() as Promise<FaceTrack>) : null))
      .catch(() => null);
  return {
    url: file("screen.mp4"),
    cameraUrl: rec.camera ? file("camera.mp4") : null,
    name: rec.name,
    workspace: rec.workspace,
    study(job, signal, progress, track = 0) {
      if (track !== 0 && !supportsEditReceipts()) return Promise.reject(new Error("Update the Mac app to transcribe computer audio separately."));
      const run = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        const clean = () => {
          window.removeEventListener("mac-record-study", receive);
          signal.removeEventListener("abort", stop);
        };
        const stop = () => {
          clean();
          postToApp(`record-study:${rec.id}:stop:${run}`);
          reject(new DOMException("Stopped", "AbortError"));
        };
        const receive = (event: Event) => {
          const d = (event as CustomEvent).detail;
          if (d?.run !== run) return;
          if (d.state === "working") return progress(d.part);
          clean();
          if (d.state === "done") resolve(analysis(job, signal));
          else
            reject(
              new Error(
                d.state === "model"
                  ? "Download a speech model in Settings to transcribe on this Mac."
                  : job === "words"
                    ? "Could not transcribe this recording"
                    : "Could not scan this recording",
              ),
            );
        };
        if (signal.aborted) return stop();
        window.addEventListener("mac-record-study", receive);
        signal.addEventListener("abort", stop);
        postToApp(`record-study:${rec.id}:${job}:${run}${track ? ":" + track : ""}`);
      });
    },
    async load() {
      const events = await fetch(file("screen-events.json")).then((r) => {
        if (!r.ok) throw new Error("This recording's pointer log is missing");
        return r.json() as Promise<ScreenEvents>;
      });
      let warning: string | undefined;
      if (rec.keys) {
        try {
          const keys = await fetch(file("screen-keys.json"));
          if (!keys.ok) throw new Error();
          events.keys = readKeyBadges(await keys.json());
          if (!events.keys.length) throw new Error();
        } catch {
          events.keys = [];
          warning = "Could not load the recorded key presses. Reopen the recording to try again.";
        }
      }
      try {
        const response = await fetch(file("screen-look.json"), { cache: "no-store" });
        if (response.status === 404) return { events, look: null, warning };
        if (!response.ok) throw new Error();
        const look = (await response.json()) as Partial<ScreenLook> | null;
        if (
          !look ||
          typeof look !== "object" ||
          Array.isArray(look) ||
          (look.keyboard !== undefined && !["off", "shortcuts", "all"].includes(look.keyboard))
        )
          throw new Error();
        if (look.transcriptReady) {
          try {
            Object.assign(events, await analysis("words"));
          } catch {
            warning = "Could not load the transcript. Transcribe again to restore captions.";
          }
        }
        if (look.coverSensitive !== undefined) {
          try {
            Object.assign(events, await analysis("covers"));
          } catch {
            if (look.coverSensitive) warning = "Could not load the automatic covers. Scan again before sharing.";
          }
        }
        return { events, look, warning };
      } catch {
        return unreadableEdit(events);
      }
    },
    saveLook: (look) => saveLocalLook(rec.id, look),
    faces,
    cursor: (i) => file(`cursor-${i}.png`),
    findFaces(part) {
      // the app answers with 'mac-faces' events for this recording: "making" with how far, then "done" or "failed"
      return new Promise((resolve, reject) => {
        const on = (e: Event) => {
          const d = (e as CustomEvent<{ id: string; state: string; part: number }>).detail;
          if (d?.id !== rec.id) return;
          if (d.state === "making") return part(d.part);
          window.removeEventListener("mac-faces", on);
          if (d.state === "done") resolve(faces());
          else reject(new Error("The face could not be found in the camera"));
        };
        window.addEventListener("mac-faces", on);
        postToApp(`record-faces:${rec.id}`);
      });
    },
  };
}

/**
 * A local recording made ready for the editor. In an app whose scheme takes requests at once this is `localSource`.
 * In an older app (lib/local-files.ts) the video and the camera are read whole first, one after the other, and the
 * pointer log and the look are read in their turn in `load`. `close` lets the copies go.
 */
export async function openLocalRecording(rec: LocalRecording): Promise<ScreenSource & { close: () => void }> {
  const direct = localSource(rec);
  if (localFilesOverlap()) return { ...direct, close: () => {} };
  const file = (name: string) => `ctlocal://${rec.id}/${name}`;
  const screen = await localFileUrl(file("screen.mp4"));
  const camera = rec.camera ? await localFileUrl(file("camera.mp4")).catch(() => null) : null;
  return {
    ...direct,
    url: screen.url,
    cameraUrl: camera?.url ?? null,
    file: screen.blob ?? undefined,
    cameraFile: camera?.blob ?? undefined,
    async load() {
      const log = await readLocalFile(file("screen-events.json")).catch(() => {
        throw new Error("This recording's pointer log is missing");
      });
      const events = JSON.parse(await log.text()) as ScreenEvents;
      try {
        const blob = await readLocalFile(file("screen-look.json"));
        const look = JSON.parse(await blob.text());
        return look && typeof look === "object" && !Array.isArray(look) ? { events, look } : unreadableEdit(events);
      } catch (error) {
        return error instanceof Error && error.message.endsWith(": 404") ? { events, look: null } : unreadableEdit(events);
      }
    },
    close: () => {
      screen.release();
      camera?.release();
    },
  };
}
