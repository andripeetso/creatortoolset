import {
  ALL_FORMATS,
  AppendOnlyStreamTarget,
  AudioSample,
  AudioSampleSource,
  BlobSource,
  BufferTarget,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  UrlSource,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
  canEncodeAudio,
  canEncodeVideo,
  type StreamTargetChunk,
  type Target,
} from "mediabunny";
import { cameraFor, rateAt, timing } from "./screen-edit";
import { VoiceMono, polishVoice, heardTracks, stereoMix, type TrackReader } from "./screen-sound";
import { openTrackReader } from "./screen-sound-reader";
import { alphaPacking, drawFrame, pointerPath, type CameraImage, type Span, type CursorImages, type FaceAim, type ScreenEvents, type ScreenLook } from "./screen-recording";
import { allowHighH264 } from "./h264-level";
import { frameReader } from "./frame-reader";

/**
 * The recording with its look (zooms, pointer, background), made in this browser from the file as uploaded, at
 * `width`×`height`. `cameraUrl` is the camera file (same clock: its
 * t=0 is the screen's t=0); its frames are drawn over the picture. `parts` keeps only those parts of the recording
 * (seconds, in order), one after the other; the look's times stay the recording's own. Only those parts are read:
 * what was taken out between them is not decoded, so the video of half a recording takes half as long. Returns the MP4.
 * The sound is the editor's mix (lib/screen-sound.ts): the voice in both ears and the sound the Mac or the device
 * played, each as the look's switches say; none at all when both are off or none was recorded.
 * `alpha` (a look with no background) makes the file the Mac app turns into a see-through video instead: each frame
 * twice in one picture, its colours over black and its matte (`alphaPacking`). It is not a video to watch.
 */
/** Export's automatic quality: a share of the High rate (exportBitrate). `custom`: a bit rate set by hand. */
export const QUALITY = { best: 2, high: 1, medium: 0.5, low: 0.25 } as const;
export type ExportQuality = keyof typeof QUALITY | "custom";

/** Both the dialog and the encoder use the same ordered list of supported audio formats. */
export async function screenAudioCodec(supported = canEncodeAudio) {
  for (const codec of ["aac", "opus"] as const) {
    if (await supported(codec, { numberOfChannels: 2, sampleRate: 48_000 })) return codec;
  }
  return null;
}

/** Chunk size for StreamTarget writes (4 MiB keeps peak JS heap usage small even on long recordings). */
export const EXPORT_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const OPFS_DIR = "ct-screen-export";
const OPFS_STALE_MS = 60 * 60 * 1000;
const OPFS_FILE_RE = /^export-(\d+)-/;
const blobCleanups = new WeakMap<Blob, () => Promise<void>>();
/** OPFS files this page still holds: a sweep skips them (a screen video waits there while the camera renders). */
const liveOpfs = new Set<string>();

type OpfsWritable =
  | WritableStream<StreamTargetChunk>
  | {
      write: (chunk: StreamTargetChunk) => Promise<void> | void;
      close: () => Promise<void> | void;
      abort?: (reason?: unknown) => Promise<void> | void;
    };
type OpfsFileHandle = {
  createWritable?: () => Promise<OpfsWritable>;
  getFile: () => Promise<File>;
};
type OpfsDirHandle = {
  getDirectoryHandle: (name: string, opts?: { create?: boolean }) => Promise<OpfsDirHandle>;
  getFileHandle: (name: string, opts?: { create?: boolean }) => Promise<OpfsFileHandle>;
  removeEntry: (name: string) => Promise<void>;
  keys?: () => AsyncIterable<string>;
};
export type ExportStorage = {
  getDirectory?: () => Promise<OpfsDirHandle>;
};

export type ExportTargetMode = "stream" | "writable" | "opfs" | "buffer";
export type ExportTargetHandle = {
  target: Target;
  format: Mp4OutputFormat;
  mode: ExportTargetMode;
  result: () => Promise<Blob>;
  cleanup: () => Promise<void>;
};

/** Releases temporary disk storage associated with an OPFS-backed export Blob once the caller is done reading it. */
export async function releaseExportBlob(blob: Blob): Promise<void> {
  const fn = blobCleanups.get(blob);
  if (!fn) return;
  blobCleanups.delete(blob);
  await fn();
}

async function sweepStaleOpfs(dir: OpfsDirHandle, now: number): Promise<void> {
  if (typeof dir.keys !== "function") return;
  try {
    for await (const name of dir.keys()) {
      const m = OPFS_FILE_RE.exec(name);
      if (!m || liveOpfs.has(name)) continue;
      const ts = Number(m[1]);
      if (Number.isFinite(ts) && now - ts > OPFS_STALE_MS) {
        await dir.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // ignore sweep errors; active exports should never fail because of cleanup
  }
}

/**
 * Copies subarray views (`byteOffset !== 0` or shorter than their backing `ArrayBuffer`) into a tight buffer before
 * writing. WebKit's `FileSystemWritableFileStream.write({ type: "write", position, data })` ignores `byteOffset` and
 * `byteLength` and writes the whole backing `ArrayBuffer`, corrupting chunk 0 on the final `mdat` header patch and
 * padding the file tail to a 4 MiB multiple. Full chunks pass through without copying.
 */
function tightBytes(data: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice();
}

function safeSeekableWritable(raw: OpfsWritable): { stream: WritableStream<StreamTargetChunk>; abort: (reason?: unknown) => Promise<void> } {
  if (raw instanceof WritableStream) {
    const writer = raw.getWriter();
    return {
      stream: new WritableStream<StreamTargetChunk>({
        write: (chunk) => writer.write({ type: "write", position: chunk.position, data: tightBytes(chunk.data) }),
        close: () => writer.close(),
        abort: (reason) => writer.abort(reason),
      }),
      abort: (reason) => writer.abort(reason),
    };
  }
  return {
    stream: new WritableStream<StreamTargetChunk>({
      write: (chunk) => raw.write({ type: "write", position: chunk.position, data: tightBytes(chunk.data) }),
      close: () => raw.close(),
      abort: (reason) => raw.abort?.(reason),
    }),
    abort: async (reason) => {
      await raw.abort?.(reason);
    },
  };
}

/**
 * Picks the lowest-memory output target available for an MP4 export:
 * 1. Caller-supplied append-only `stream` (`AppendOnlyStreamTarget` + fragmented MP4).
 * 2. Caller-supplied seekable `writable` (`StreamTarget`, chunked).
 * 3. OPFS temporary file via `StreamTarget` returning a disk-backed `Blob` without holding the full MP4 in JS RAM.
 * 4. In-memory `BufferTarget` fallback when streaming / OPFS is unavailable.
 */
export async function createExportTarget(opts: {
  stream?: WritableStream<Uint8Array>;
  writable?: WritableStream<StreamTargetChunk>;
  storage?: ExportStorage | null;
  now?: () => number;
} = {}): Promise<ExportTargetHandle> {
  if (opts.stream) {
    return {
      target: new AppendOnlyStreamTarget(opts.stream),
      format: new Mp4OutputFormat({ fastStart: "fragmented" }),
      mode: "stream",
      result: async () => new Blob([], { type: "video/mp4" }),
      cleanup: async () => {},
    };
  }
  if (opts.writable) {
    const wrapped = safeSeekableWritable(opts.writable);
    return {
      target: new StreamTarget(wrapped.stream, { chunked: true, chunkSize: EXPORT_STREAM_CHUNK_BYTES }),
      format: new Mp4OutputFormat({ fastStart: false }),
      mode: "writable",
      result: async () => new Blob([], { type: "video/mp4" }),
      cleanup: async () => {
        try {
          await wrapped.abort();
        } catch {
          // already closed or aborted
        }
      },
    };
  }
  const storage = opts.storage !== undefined ? opts.storage : typeof navigator !== "undefined" ? (navigator.storage as ExportStorage | undefined) : undefined;
  if (typeof storage?.getDirectory === "function") {
    let dir: OpfsDirHandle | null = null;
    let fileName: string | null = null;
    try {
      const now = (opts.now ?? Date.now)();
      const root = await storage.getDirectory();
      dir = await root.getDirectoryHandle(OPFS_DIR, { create: true });
      await sweepStaleOpfs(dir, now);
      fileName = `export-${now}-${Math.random().toString(36).slice(2, 10)}.mp4`;
      const fileHandle = await dir.getFileHandle(fileName, { create: true });
      if (typeof fileHandle.createWritable === "function") {
        const rawWritable = await fileHandle.createWritable();
        const wrapped = safeSeekableWritable(rawWritable);
        const capturedDir = dir;
        const capturedName = fileName;
        const removeFile = async () => {
          liveOpfs.delete(capturedName);
          await capturedDir.removeEntry(capturedName).catch(() => {});
        };
        liveOpfs.add(capturedName);
        return {
          target: new StreamTarget(wrapped.stream, { chunked: true, chunkSize: EXPORT_STREAM_CHUNK_BYTES }),
          format: new Mp4OutputFormat({ fastStart: false }),
          mode: "opfs",
          result: async () => {
            const file = await fileHandle.getFile();
            if (!file.size) throw new Error("The video came out empty");
            const blob = file.type === "video/mp4" ? file : file.slice(0, file.size, "video/mp4");
            blobCleanups.set(blob, removeFile);
            return blob;
          },
          cleanup: async () => {
            try {
              await wrapped.abort();
            } catch {
              // already closed or aborted
            }
            await removeFile();
          },
        };
      }
      await dir.removeEntry(fileName).catch(() => {});
    } catch {
      if (dir && fileName) await dir.removeEntry(fileName).catch(() => {});
    }
  }
  const target = new BufferTarget();
  return {
    target,
    format: new Mp4OutputFormat({ fastStart: "in-memory" }),
    mode: "buffer",
    result: async () => {
      if (!target.buffer) throw new Error("The video came out empty");
      return new Blob([target.buffer], { type: "video/mp4" });
    },
    cleanup: async () => {},
  };
}

/**
 * The video's bit rate (variable: a screen that stands still uses less), for a frame of this size: about 15 Mbit/s at
 * 1080p, 60 at 4K, at 60 frames a second and High quality. Small text at 60 frames a second needs it; at the 5
 * bits a pixel it had, a 1080p export came out at 6 Mbit/s and its text smeared. 30 frames a second need half as
 * many bits for the same frames. `custom` takes `mbps` as it is. Export's dialog guesses the file size with it.
 */
export function exportBitrate(width: number, height: number, fps = 60, quality: ExportQuality = "high", mbps = 0): number {
  if (quality === "custom") return Math.round(Math.max(0.5, mbps) * 1e6);
  return Math.round(Math.max(12_000_000, width * height * 8) * (fps / 60) * QUALITY[quality]);
}

export async function renderScreenVideo(opts: {
  url: string;
  cameraUrl?: string;
  /** The same files already in the page (an older Mac app's recordings are read whole first): read instead of the URLs. */
  file?: Blob;
  cameraFile?: Blob;
  /** Where the camera's cut follows the face (faceFollower), for a look whose camera has `follow`. */
  faces?: FaceAim | null;
  /** The recording's cursors as images (events.cursors' order): the pointer as it really looked. */
  cursors?: CursorImages;
  events: ScreenEvents;
  look: ScreenLook;
  /** For separate files, the sound mix changes while caption visibility still follows the editor. */
  audio?: Pick<ScreenLook, "voice" | "sound">;
  width: number;
  height: number;
  parts?: Span[];
  /** Frames a second (60 without) and bits a second (exportBitrate's High without); the see-through video keeps its own. */
  fps?: number;
  bitrate?: number;
  alpha?: boolean;
  /** Optional append-only byte stream (e.g. direct chunked upload); outputs fragmented MP4 without buffering in RAM. */
  stream?: WritableStream<Uint8Array>;
  /** Optional seekable chunk stream (e.g. FileSystemWritableFileStream); streams MP4 directly to the sink. */
  writable?: WritableStream<StreamTargetChunk>;
  onProgress: (p: number) => void;
  signal?: AbortSignal;
}): Promise<Blob> {
  const { events, look, width, height } = opts;
  const packing = opts.alpha ? alphaPacking(width, height) : null;
  const canvas = document.createElement("canvas");
  canvas.width = packing?.width ?? width;
  canvas.height = packing?.height ?? height;
  const ctx = canvas.getContext("2d", { alpha: false });
  // a see-through frame is drawn on a canvas of its own (clear where nothing is), then packed; `matte` is its shape in white
  const layer = () => {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    return c.getContext("2d");
  };
  const clear = packing ? layer() : null;
  const matte = packing ? layer() : null;
  if (!ctx || (packing && (!clear || !matte))) throw new Error("This browser can't draw the video");
  const path = pointerPath(events);
  await allowHighH264(); // a large window's recording is H.264 level 6.0, which the Mac app's web view takes only this way
  const exportTarget = await createExportTarget({ stream: opts.stream, writable: opts.writable });
  const input = new Input({ source: opts.file ? new BlobSource(opts.file) : new UrlSource(opts.url), formats: ALL_FORMATS });
  const output = new Output({ format: exportTarget.format, target: exportTarget.target });
  const cameraInput = opts.cameraFile
    ? new Input({ source: new BlobSource(opts.cameraFile), formats: ALL_FORMATS })
    : opts.cameraUrl
      ? new Input({ source: new UrlSource(opts.cameraUrl), formats: ALL_FORMATS })
      : null;
  let camera: Awaited<ReturnType<typeof cameraSource>> = null;
  let reader: ReturnType<typeof frameReader> = null;
  try {
    reader = frameReader();
  } catch {
    reader = null;
  }
  const parts = opts.parts?.length ? opts.parts : null;
  const trim = parts ? { start: parts[0].start, end: parts[parts.length - 1].end } : undefined;
  const cut = trim?.start ?? 0;
  /** Where the recording's time `t` lands in the video: the cuts between the parts close up. */
  const { slices: kept, outAt } = timing(parts ?? [{ start: 0, end: Infinity }], look.speeds);
  const isKept = (t: number) => !parts || parts.some((p) => t >= p.start && t < p.end);
  const fps = packing ? 60 : (opts.fps ?? 60);
  let lastMark = -1;
  const readers: { reader: TrackReader; close: () => void }[] = [];
  let completed = false;
  let started = false;
  try {
    camera = cameraInput ? await cameraSource(cameraInput) : null;
    // the sound: what is heard is read from its own track and mixed
    const heard = heardTracks(opts.audio ?? look, events);
    const audioTracks = await input.getAudioTracks();
    const open = async (n: number | null) => {
      const track = n === null ? undefined : audioTracks[n];
      const made = track ? await openTrackReader(track, cut) : null;
      if (track && !made) throw new Error("Could not decode the recording’s audio on this computer.");
      if (made) readers.push(made);
      return made?.reader ?? null;
    };
    const voiceReader = await open(heard.voice);
    const soundReader = await open(heard.sound);
    const voice = new VoiceMono();
    const RATE = 48_000;
    const track = await input.getPrimaryVideoTrack();
    // the packed picture is read once more by the app and thrown away: more bits, so its matte comes through clean
    const quality = new Quality({
      bitrate: packing ? packing.width * packing.height * 8 : opts.bitrate ?? exportBitrate(width, height, opts.fps),
      bitrateMode: "variable",
    });
    const reason = !track || !(await track.canDecode())
      ? "undecodable_source_codec"
      : (await canEncodeVideo("avc", { width: canvas.width, height: canvas.height, quality })) ? null : "no H.264 encoder";
    if (!track || reason) throw new Error(`This browser can't make the video (${reason})`);
    // The frames go to the encoder on the frame rate's own marks: between two that are read (a screen that stood
    // still, a part taken out) the one before is handed over again, so `process` sees every mark of the video.
    const video = new VideoSampleSource({
      codec: "avc",
      quality,
      sizeChangeBehavior: "passThrough",
      transform: {
        frameRate: fps,
        process: async (sample) => {
          stopped();
          // the browser may close a frame image in the next microtask, so both images are taken right before drawing
          // the frames come timed from the first part's start; the look and the camera go by the recording's time
          const t = sample.timestamp + cut;
          if (!isKept(t)) return null;
          // The file counts the video's time in frames (60 marks a second at 60): a frame stands on the mark nearest
          // its moment. The first frame after a cut can land on the mark the last one before it took (a frame of no
          // length in the file): it is left out.
          const mark = Math.round(outAt(t) * fps);
          if (mark <= lastMark) return null;
          lastMark = mark;
          const cam = camera ? await camera.at(t) : null;
          const frame = sample.toCanvasImageSource();
          const W = sample.displayWidth;
          const H = sample.displayHeight;
          // A decoded frame is never drawn on the 2D canvas with a part of it asked for: the Mac's WebKit draws the
          // whole frame then (no zoom, a squeezed camera). The reader cuts the part; without one, and for the camera
          // (small), a bitmap of the frame is cut instead.
          // the camera alone draws no screen: its frame is not read or copied
          const alone = cameraFor(look, t)?.layout === "only";
          if (alone && !cam) throw new Error("Could not read the camera for a camera-only section.");
          const read = !alone && reader !== null && frame instanceof VideoFrame && reader.take(frame);
          const whole = alone || read || !(frame instanceof VideoFrame) ? null : await createImageBitmap(frame);
          const camFrame = cam?.toCanvasImageSource();
          const camWhole = camFrame instanceof VideoFrame ? await createImageBitmap(camFrame) : null;
          const camImage: CameraImage | null =
            cam && camFrame ? { image: camWhole ?? camFrame, width: cam.displayWidth, height: cam.displayHeight, aim: opts.faces?.(t) } : null;
          clear?.clearRect(0, 0, width, height);
          drawFrame(clear ?? ctx, whole ?? frame, W, H, t, look, path, events.clicks, camImage, {
            pointer: { events, images: opts.cursors },
            picture: read ? (src, w, h) => reader?.part(src, W, H, w, h) ?? null : undefined,
          });
          whole?.close();
          camWhole?.close();
          if (packing && clear && matte) {
            // the colours over black, and beside or under them white kept only as far as the frame is opaque
            matte.globalCompositeOperation = "copy";
            matte.fillStyle = "#fff";
            matte.fillRect(0, 0, width, height);
            matte.globalCompositeOperation = "destination-in";
            matte.drawImage(clear.canvas, 0, 0);
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(clear.canvas, 0, 0);
            ctx.drawImage(matte.canvas, packing.layout === "beside" ? width : 0, packing.layout === "stacked" ? height : 0);
          }
          return new VideoSample(canvas, { timestamp: mark / fps, duration: sample.duration / rateAt(look.speeds,t) });
        },
      },
    });
    output.addVideoTrack(video, { frameRate: fps });
    // Some computers decode AAC but cannot encode it. Keep the mix in the MP4 on those computers too.
    let audio: AudioSampleSource | null = null;
    if (voiceReader || soundReader) {
      const codec = await screenAudioCodec();
      if (!codec) throw new Error("Could not encode the recording’s audio on this computer.");
      audio = new AudioSampleSource({ codec, quality: new Quality("high") });
    }
    if (audio) output.addAudioTrack(audio);
    const stopped = () => {
      if (opts.signal?.aborted) throw new Error("The export was cancelled");
    };
    stopped();
    await output.start();
    started = true;
    const frames = new VideoSampleSink(track);
    const end = trim?.end ?? await input.computeDuration();
    const length = outAt(end);
    // The sound is handed to the encoder in blocks of one AAC frame, filled across the parts: the Mac's WebKit times
    // each packet of the file by the samples it was handed, so blocks of any other size made packets of uneven length.
    const BLOCK = 1024;
    const block = new Float32Array(BLOCK * 2); // the left ear's samples, then the right's
    let filled = 0;
    let handed = 0; // the video's sound so far, in its frames
    const hand = async () => {
      if (!audio || !filled) return;
      const data = new Float32Array(filled * 2);
      data.set(block.subarray(0, filled), 0);
      data.set(block.subarray(BLOCK, BLOCK + filled), filled);
      const mixed = new AudioSample({ data, format: "f32-planar", numberOfChannels: 2, sampleRate: RATE, timestamp: handed / RATE });
      handed += filled;
      filled = 0;
      await audio.add(mixed);
      mixed.close();
    };
    let sounding = 0; // the part whose sound is being written, and how many of its frames are
    let heardHere = 0;
    /** The kept parts' sound up to the recording's `until`, mixed, each part's placed where it lands in the video. */
    const soundTo = async (until: number) => {
      for (; audio && sounding < kept.length; sounding++, heardHere = 0) {
        const part = kept[sounding];
        const rate = RATE / part.rate;
        const want = Math.round((part.at + (Math.min(until, part.end)-part.start)/part.rate)*RATE) - Math.round(part.at*RATE);
        for (let n; (n = Math.min(BLOCK - filled, want - heardHere)) > 0; heardHere += n) {
          const at = part.start + heardHere / rate;
          const said = voiceReader ? polishVoice(voice.mix(await voiceReader.read(at, n, rate)), look.voicePolish) : null;
          const played = soundReader ? await soundReader.read(at, n, rate) : null;
          const [left, right] = stereoMix(said, played, n);
          block.set(left, filled);
          block.set(right, BLOCK + filled);
          filled += n;
          if (filled === BLOCK) await hand();
        }
        if (until < part.end) break; // more of this part is to come
      }
    };
    // The frames are read part by part, but read on through what was taken out where that is short: a reader starts
    // at a key frame (READ_ON apart in the Mac app's recordings), so after a short cut starting one again decodes
    // more than reading on does (measured: eight cuts of 0.3 s made the export a tenth to a fifth slower).
    for (let first = 0, last = 0; first < kept.length; first = last + 1) {
      for (last = first; last + 1 < kept.length && kept[last + 1].start - kept[last].end < READ_ON; ) last++;
      const from = kept[first].start, to = Math.min(end, kept[last].end);
      await writeScreenRange(frames.samples(from, to), from, to, cut, async (sample, seen) => {
        stopped();
        await video.add(sample);
        // the sound keeps up with the picture, so neither waits in memory for the other
        await soundTo(seen);
        opts.onProgress(Math.min(1, outAt(seen) / length));
      });
    }
    await hand(); // what is left of the last block
    stopped();
    await output.finalize();
    const blob = await exportTarget.result();
    completed = true;
    return blob;
  } finally {
    if (!completed && started) await output.cancel().catch(() => {});
    if (!completed) await exportTarget.cleanup();
    readers.forEach((r) => r.close());
    reader?.dispose();
    await camera?.close();
    cameraInput?.dispose();
    input.dispose();
  }
}

/** Seconds between key frames in the Mac app's recordings: a reader that starts again decodes up to this much first. */
const READ_ON = 2;

/** A still screen can stop producing frames while the mic, camera and pointer keep recording.
 * Hold the last picture to the edit boundary, advancing in short steps so audio and progress keep up.
 * The encoder fills the intervening frames, drawing the overlays at each frame's own time. */
export async function writeScreenRange(
  samples: AsyncIterable<VideoSample>, start: number, end: number, cut: number,
  write: (sample: VideoSample, until: number) => Promise<void>,
) {
  let picture: VideoSample | undefined;
  let seen = start;
  try {
    for await (const sample of samples) {
      picture?.close();
      picture = sample;
      const from = Math.max(start, sample.timestamp);
      seen = Math.min(end, Math.max(from, sample.timestamp + sample.duration));
      sample.setTimestamp(from - cut);
      sample.setDuration(seen - from);
      await write(sample, seen);
    }
    while (picture && end - seen > 1e-6) {
      const until = Math.min(end, seen + 1);
      picture.setTimestamp(seen - cut);
      picture.setDuration(until - seen);
      await write(picture, until);
      seen = until;
    }
  } finally {
    picture?.close();
  }
}

/**
 * The camera's frames by time, read forward: each call advances the decoder only as far as the requested time, and
 * starts it again there when that is far on. Holds the current and the next frame; each frame is closed when passed. Returns null when the file
 * has no video track or the browser can't decode it.
 */
async function cameraSource(input: Input) {
  const track = await input.getPrimaryVideoTrack();
  if (!track || !(await track.canDecode())) return null;
  const sink = new VideoSampleSink(track);
  let it = sink.samples();
  let current: VideoSample | null = null;
  let next: VideoSample | null = (await it.next()).value ?? null;
  return {
    /** The camera frame at t (or the last one before it); the caller takes its image right away. */
    async at(t: number): Promise<VideoSample | null> {
      // far on (a part taken out was passed): read from there, not through all that lies between
      if (next && t - next.timestamp > READ_ON) {
        await it.return(undefined);
        current?.close();
        next.close();
        current = null;
        it = sink.samples(t);
        next = (await it.next()).value ?? null;
      }
      while (next && next.timestamp <= t) {
        current?.close();
        current = next;
        next = (await it.next()).value ?? null;
      }
      // Camera capture can begin a fraction of a frame after the screen. Hold the first picture until then.
      return current ?? next;
    },
    async close() {
      current?.close();
      next?.close();
      current = next = null;
      await it.return(undefined);
    },
  };
}
