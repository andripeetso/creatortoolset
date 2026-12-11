import { kindOf, RAW_FILE } from "@contracts/library";
import type { NleDrop, NleFile } from "@/components/nle/NleEditor";
import { macMediaUrl, thisMacBridge } from "@/lib/thisMac";
import type { NleSource, NleTimeline } from "./model";

export type LocalMediaKind = "video" | "audio" | "image";

export const LOCAL_PREFIX = "local_";

// both lists are the Mac app's too (NativeEditorMedia.swift editorKinds): a kind added here and not there is MEDIA NOT FOUND in its editor
const EXTRA_IMAGE_EXT = /\.(avif|bmp)$/i;
const EXTRA_VIDEO_EXT = /\.(mts|m2ts|ts|mpe?g|wmv|flv|3gp)$/i;

export const isLocalKey = (key: string, source?: NleSource | Record<string, unknown> | null): boolean =>
  !!source?.local || key.startsWith(LOCAL_PREFIX);

export const stripExtension = (name: string): string => {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.replace(/\.[^.]+$/, "") || base;
};

export function isSupportedMediaFile(file: Pick<File, "name" | "type">): boolean {
  const t = (file.type || "").toLowerCase();
  if (t.startsWith("video/") || t.startsWith("audio/") || t.startsWith("image/")) return true;
  return (kindOf(file.name) !== "doc" && !RAW_FILE.test(file.name)) || EXTRA_VIDEO_EXT.test(file.name) || EXTRA_IMAGE_EXT.test(file.name);
}

export function classifyLocalFile(file: Pick<File, "name" | "type">): LocalMediaKind {
  const t = (file.type || "").toLowerCase();
  const k = kindOf(file.name);
  if (t.startsWith("image/") || k === "image" || EXTRA_IMAGE_EXT.test(file.name)) return "image";
  if (t.startsWith("audio/") || k === "audio") return "audio";
  return "video";
}

/** Exact extensions served by the Mac app's `ctlocal://media/` handler (MediaFiles.types / contracts/library.ts kindOf). Other formats fall back to blob:. */
export function canUseCtLocal(localPath?: string): boolean {
  return !!localPath && kindOf(localPath) !== "doc";
}

export interface LocalProbe {
  seconds: number;
  w: number;
  h: number;
  sound: boolean;
  playable: boolean;
}

const DEFAULT_STILL_SECONDS = 5;
const DEFAULT_FALLBACK_SECONDS = 5;

/** Fast client-side metadata probe (~10–50 ms). Never rejects: unplayable codecs return playable: false with safe defaults. */
export function probeLocalFile(
  file: Pick<File, "name" | "type">,
  url: string,
  opts?: { timeoutMs?: number },
): Promise<LocalProbe> {
  const kind = classifyLocalFile(file);
  const timeoutMs = opts?.timeoutMs ?? 3000;
  if (typeof document === "undefined" || !url) {
    return Promise.resolve({
      seconds: kind === "image" ? DEFAULT_STILL_SECONDS : DEFAULT_FALLBACK_SECONDS,
      w: kind === "audio" ? 0 : 1920,
      h: kind === "audio" ? 0 : 1080,
      sound: kind !== "image",
      playable: true,
    });
  }
  if (kind === "image") {
    return new Promise((resolve) => {
      const img = new Image();
      let done = false;
      const finish = (p: LocalProbe) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
        resolve(p);
      };
      const timer = setTimeout(
        () => finish({ seconds: DEFAULT_STILL_SECONDS, w: 1920, h: 1080, sound: false, playable: false }),
        timeoutMs,
      );
      img.onload = () => finish({
        seconds: DEFAULT_STILL_SECONDS,
        w: img.naturalWidth || 1920,
        h: img.naturalHeight || 1080,
        sound: false,
        playable: true,
      });
      img.onerror = () => finish({ seconds: DEFAULT_STILL_SECONDS, w: 1920, h: 1080, sound: false, playable: false });
      img.src = url;
    });
  }

  return new Promise((resolve) => {
    const el = document.createElement(kind === "audio" ? "audio" : "video");
    el.preload = "metadata";
    if (el instanceof HTMLVideoElement) {
      el.muted = true;
      el.playsInline = true;
    }
    let done = false;
    const finish = (p: LocalProbe) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      el.onloadedmetadata = null;
      el.onerror = null;
      el.removeAttribute("src");
      try { el.load(); } catch { /* happy-dom / webkit cleanup */ }
      resolve(p);
    };
    const timer = setTimeout(
      () => finish({
        seconds: DEFAULT_FALLBACK_SECONDS,
        w: kind === "audio" ? 0 : 1920,
        h: kind === "audio" ? 0 : 1080,
        sound: true,
        playable: false,
      }),
      timeoutMs,
    );
    el.onloadedmetadata = () => {
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : DEFAULT_FALLBACK_SECONDS;
      if (kind === "audio") {
        finish({ seconds: dur, w: 0, h: 0, sound: true, playable: true });
        return;
      }
      const v = el as HTMLVideoElement & { audioTracks?: { length: number }; mozHasAudio?: boolean; webkitAudioDecodedByteCount?: number };
      const w = v.videoWidth || 0;
      const h = v.videoHeight || 0;
      // Video containers whose audio decodes but video codec does not (e.g. ProRes .mov, 10-bit HEVC .mp4)
      // report 0x0 dimensions; keep them as video clips needing a proxy instead of misrouting to audio-only.
      if (w === 0 && h === 0) {
        finish({ seconds: dur, w: 1920, h: 1080, sound: true, playable: false });
        return;
      }
      const hasAudio = v.audioTracks !== undefined ? v.audioTracks.length > 0 : v.mozHasAudio !== undefined ? v.mozHasAudio : true;
      finish({ seconds: dur, w, h, sound: hasAudio, playable: true });
    };
    el.onerror = () => finish({
      seconds: DEFAULT_FALLBACK_SECONDS,
      w: kind === "audio" ? 0 : 1920,
      h: kind === "audio" ? 0 : 1080,
      sound: true,
      playable: false,
    });
    el.src = url;
  });
}

export interface LocalEntry {
  key: string;
  file?: File;
  localPath?: string;
  blobUrl?: string;
  name: string;
  fileName: string;
  size: number;
  mediaKind: LocalMediaKind;
  playable: boolean;
  seconds: number;
  fps: number;
  w: number;
  h: number;
  sound: boolean;
  fingerprint: string;
}

const fingerprintOf = (file: Pick<File, "name" | "size" | "lastModified">, localPath?: string) =>
  localPath ? `path:${localPath}` : `file:${file.name}:${file.size}:${file.lastModified}`;

let localSeq = 0;
const nextLocalKey = () => `${LOCAL_PREFIX}${Date.now().toString(36)}_${(++localSeq).toString(36)}`;

/**
 * Per-edit registry of local files being edited directly before Media Library ingest.
 * Resolves instant playback URLs (`ctlocal://media/...` on Mac when granted & supported, else `blob:`),
 * deduplicates repeated drops of the same file, and cleanly revokes object URLs on unmount.
 */
export class LocalClipRegistry {
  private entries = new Map<string, LocalEntry>();
  private byFingerprint = new Map<string, string>();
  private inflight = new Map<string, Promise<LocalEntry>>();
  private disposed = false;
  private probeFn: typeof probeLocalFile;
  private hasMac: () => boolean;

  constructor(opts?: { probe?: typeof probeLocalFile; hasMac?: () => boolean }) {
    this.probeFn = opts?.probe ?? probeLocalFile;
    this.hasMac = opts?.hasMac ?? (() => !!thisMacBridge());
  }

  get(key: string): LocalEntry | undefined {
    return this.entries.get(key);
  }

  all(): LocalEntry[] {
    return [...this.entries.values()];
  }

  /** Hydrates stubs for `local: true` sources restored from a saved draft or autosave. */
  hydrateFromTimeline(tl: NleTimeline): void {
    if (this.disposed) return;
    for (const [key, src] of Object.entries(tl.sources)) {
      if (!isLocalKey(key, src) || this.entries.has(key)) continue;
      const localPath = typeof src.localPath === "string" && src.localPath ? src.localPath : undefined;
      const fileName = String(src.path ?? src.name ?? key);
      const mediaKind: LocalMediaKind =
        src.mediaKind === "image" || src.mediaKind === "audio" || src.mediaKind === "video"
          ? src.mediaKind
          : classifyLocalFile({ name: fileName, type: "" });
      const fps = Number(src.fps) || tl.timeline.fps || 30;
      const seconds = mediaKind === "image" ? DEFAULT_STILL_SECONDS : Number(src.dur) > 0 ? Number(src.dur) / fps : DEFAULT_FALLBACK_SECONDS;
      const entry: LocalEntry = {
        key,
        localPath,
        name: typeof src.name === "string" && src.name ? src.name : stripExtension(fileName),
        fileName,
        size: typeof src.localSize === "number" ? src.localSize : 0,
        mediaKind,
        playable: true,
        seconds,
        fps,
        w: Number(src.w) || (mediaKind === "audio" ? 0 : 1920),
        h: Number(src.h) || (mediaKind === "audio" ? 0 : 1080),
        sound: mediaKind !== "image",
        fingerprint: localPath ? `path:${localPath}` : `restored:${key}`,
      };
      this.entries.set(key, entry);
      if (localPath) this.byFingerprint.set(entry.fingerprint, key);
    }
  }

  /** Registers (or reuses) a dropped/picked File, probes its metadata immediately, and returns the entry. */
  async register(file: File, localPath: string | undefined, fallbackFps: number): Promise<LocalEntry> {
    const fp = fingerprintOf(file, localPath);
    const existingKey = this.byFingerprint.get(fp);
    if (existingKey) {
      const existing = this.entries.get(existingKey);
      if (existing) {
        existing.file = file;
        if (localPath) existing.localPath = localPath;
        if (!existing.blobUrl && (!this.hasMac() || !canUseCtLocal(existing.localPath))) {
          existing.blobUrl = URL.createObjectURL(file);
        }
        return existing;
      }
    }
    const pending = this.inflight.get(fp);
    if (pending) return pending;

    const job = (async (): Promise<LocalEntry> => {
      const useCt = this.hasMac() && canUseCtLocal(localPath);
      const blobUrl = useCt ? undefined : URL.createObjectURL(file);
      const playUrl = useCt ? macMediaUrl(localPath!) : blobUrl!;
      const mediaKind = classifyLocalFile(file);
      const probed = await this.probeFn(file, playUrl);
      const key = nextLocalKey();
      const entry: LocalEntry = {
        key,
        file,
        localPath,
        blobUrl: this.disposed ? undefined : blobUrl,
        name: stripExtension(file.name),
        fileName: file.name,
        size: file.size,
        mediaKind,
        playable: probed.playable,
        seconds: probed.seconds,
        fps: fallbackFps || 30,
        w: probed.w,
        h: probed.h,
        sound: probed.sound,
        fingerprint: fp,
      };
      if (this.disposed) {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        return entry;
      }
      this.entries.set(key, entry);
      this.byFingerprint.set(fp, key);
      return entry;
    })();

    this.inflight.set(fp, job);
    try {
      return await job;
    } finally {
      if (this.inflight.get(fp) === job) this.inflight.delete(fp);
    }
  }

  /** Re-attaches a File (e.g. after a plain-browser reload cleared blob handles). */
  async reattach(key: string, file: File, localPath?: string): Promise<LocalEntry | null> {
    if (this.disposed) return null;
    const prev = this.entries.get(key);
    if (!prev) return null;
    if (prev.blobUrl) URL.revokeObjectURL(prev.blobUrl);
    const nextPath = localPath ?? prev.localPath;
    const useCt = this.hasMac() && canUseCtLocal(nextPath);
    const blobUrl = useCt ? undefined : URL.createObjectURL(file);
    const playUrl = useCt ? macMediaUrl(nextPath!) : blobUrl!;
    const probed = await this.probeFn(file, playUrl);
    if (this.disposed || !this.entries.has(key)) {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      return null;
    }
    const nextFp = fingerprintOf(file, nextPath);
    if (this.byFingerprint.get(prev.fingerprint) === key) this.byFingerprint.delete(prev.fingerprint);
    const updated: LocalEntry = {
      ...prev,
      file,
      localPath: nextPath,
      blobUrl,
      size: file.size,
      playable: probed.playable,
      seconds: probed.seconds,
      w: probed.w,
      h: probed.h,
      sound: probed.sound,
      fingerprint: nextFp,
    };
    this.entries.set(key, updated);
    this.byFingerprint.set(nextFp, key);
    return updated;
  }

  /** Resolves an NleFile for NlePlayer / NleTracks / NleMediaPool. */
  urlFor(key: string, source?: NleSource): NleFile | null {
    const e = this.entries.get(key);
    const localPath = e?.localPath ?? (typeof source?.localPath === "string" ? source.localPath : undefined);
    const kind = e?.mediaKind ?? (source?.mediaKind as LocalMediaKind | undefined);
    const still = kind === "image";
    const url = this.hasMac() && canUseCtLocal(localPath) ? macMediaUrl(localPath!) : e?.blobUrl ?? "";
    if (!url) {
      return { url: "", still, why: "Local file not attached here — open Process & ingest to attach it" };
    }
    if (e && !e.playable) {
      return { url: "", still, why: "Needs a proxy to play here — open Process & ingest when ready" };
    }
    return { url, ...(still ? { still: true } : {}) };
  }

  /** Converts a registered local entry into an NleDrop ready for immediate placement on timeline or pool. */
  toDrop(e: LocalEntry): NleDrop {
    const dur = e.mediaKind === "image" ? 0 : Math.max(1, Math.round(e.seconds * e.fps));
    return {
      path: e.fileName,
      name: e.name,
      seconds: e.seconds,
      fps: e.fps,
      w: e.w,
      h: e.h,
      sound: e.sound,
      src: e.key,
      source: {
        versionId: e.key,
        name: e.name,
        path: e.fileName,
        fps: e.fps,
        tc: 0,
        dur,
        w: e.w,
        h: e.h,
        local: true,
        ...(e.localPath ? { localPath: e.localPath } : {}),
        localSize: e.size,
        mediaKind: e.mediaKind,
      },
    };
  }

  remove(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    if (e.blobUrl) URL.revokeObjectURL(e.blobUrl);
    this.entries.delete(key);
    if (this.byFingerprint.get(e.fingerprint) === key) this.byFingerprint.delete(e.fingerprint);
  }

  dispose(): void {
    this.disposed = true;
    for (const e of this.entries.values()) {
      if (e.blobUrl) URL.revokeObjectURL(e.blobUrl);
    }
    this.entries.clear();
    this.byFingerprint.clear();
    this.inflight.clear();
  }
}
