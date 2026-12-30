// Every player's one rule for where a file plays: from this computer when the Mac app has it here, else from the server.
// `local` is either the file's absolute path on the computer that made it (a Review version's `local`, an AI Editor
// draft's render), which the Mac app is asked about, or a ctlocal:// URL the Mac app already found here by its own rules
// (a library version's places answer, lib/here.ts). A path plays here only when the server would serve this person the
// same file (one byte is asked for), so nothing plays locally that the server keeps from them (Blur faces, say).

import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { localMediaFiles, localMediaUrl, macReviewCache, placesState, releaseReviewCache, requestReviewCache } from "@/lib/local-files";
import { useMediaPlayback } from "./media-playback";
import { onDisk, type Exists } from "@/lib/relink";
import { importHash, macPlaces } from "@/lib/thisMac";

/** Whether the server serves `url` to this person: a one-byte read answered (following redirects, rejecting HTML/login bounces and opaque redirects). */
export async function servedTo(url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const r = await fetch(url, { headers: { Range: "bytes=0-0" }, redirect: "follow", signal });
    void r.body?.cancel();
    if (!r.ok || r.type === "opaqueredirect") return false;
    const ct = (r.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("text/html")) return false;
    return true;
  } catch {
    return false;
  }
}

/** A local file as a player names it: its path, and with a Review version its size, since a later render can take that path. */
export type Local = string | { path: string; bytes: number; sha256?: string; selection?: string };

/** The size of the file at a ctlocal:// URL, from the Mac app's answer to a one-byte read (Content-Range); null when it doesn't play. */
export async function localBytes(url: string): Promise<number | null> {
  try {
    const r = await fetch(url, { headers: { Range: "bytes=0-0" } });
    void r.body?.cancel();
    const total = /\/(\d+)$/.exec(r.headers.get("content-range") ?? "")?.[1];
    return r.status === 206 && total ? Number(total) : null;
  } catch {
    return null;
  }
}

/** Why playFrom fell back from a local Mac path to the server HTTP copy. */
export type PlayFallbackReason = "not_granted" | "needs_ok" | "disk_away" | "not_here" | "size_mismatch" | "file_changed" | "server_probe_failed";

export interface PlayFallbackInfo {
  reason: PlayFallbackReason;
  path: string;
  server: string;
  disk?: string;
  expectedBytes?: number;
  actualBytes?: number | null;
}

const warnFallback = (info: PlayFallbackInfo) => {
  console.warn("[play-here] local playback fell back to HTTP", info);
};

/** The src to play: the Mac app's own URL, or the local path's when the Mac app says it is here (an older app: it answers a
 *  one-byte read; a path with its size: the file there is that size) and the server serves it to this person; else `server`. */
export async function playFrom(
  server: string,
  local: Local | undefined,
  {
    said = placesState,
    exists = onDisk as Exists,
    serves = servedTo,
    size = localBytes,
    onFallback = warnFallback,
  }: {
    said?: typeof placesState;
    exists?: Exists;
    serves?: typeof servedTo;
    size?: typeof localBytes;
    onFallback?: (info: PlayFallbackInfo) => void;
  } = {},
): Promise<string> {
  if (!local) return server;
  if (typeof local === "string" && local.startsWith("ctlocal:")) return local;
  if (!localMediaFiles()) return server;
  const path = typeof local === "string" ? local : local.path;
  const url = localMediaUrl(path);
  const ctl = new AbortController();
  type CheckOutcome = { ok: true } | { ok: false; info: PlayFallbackInfo };
  // Run local availability (placesState -> optional byte-size match) in parallel with server access check,
  // short-circuiting and aborting the server probe as soon as either side fails.
  const localCheck: Promise<CheckOutcome> = checkHere(path, said, exists).then(async (r) => {
    if (!r.ok) return { ok: false, info: { reason: r.reason, path, server, ...(r.disk ? { disk: r.disk } : {}) } };
    if (typeof local === "string") return { ok: true };
    if (local.sha256) {
      const hash = (await importHash([path], true))[path];
      return hash && hash === local.sha256 ? { ok: true } : { ok: false, info: { reason: "file_changed", path, server } };
    }
    const n = await size(url).catch(() => null);
    if (n === local.bytes) return { ok: true };
    return { ok: false, info: { reason: "size_mismatch", path, server, expectedBytes: local.bytes, actualBytes: n } };
  });
  const serverCheck: Promise<CheckOutcome> = Promise.resolve(serves(server, ctl.signal))
    .catch(() => false)
    .then((ok): CheckOutcome => (ok ? { ok: true } : { ok: false, info: { reason: "server_probe_failed", path, server } }));

  const outcome = await new Promise<CheckOutcome>((resolve) => {
    let left = 2;
    let settled = false;
    const done = (res: CheckOutcome) => {
      if (settled) return;
      if (!res.ok) {
        settled = true;
        ctl.abort();
        resolve(res);
      } else if (--left === 0) {
        settled = true;
        resolve({ ok: true });
      }
    };
    void localCheck.then(done, () => done({ ok: false, info: { reason: "not_here", path, server } }));
    void serverCheck.then(done, () => done({ ok: false, info: { reason: "server_probe_failed", path, server } }));
  });
  if (outcome.ok) return url;
  onFallback(outcome.info);
  return server;
}

async function checkHere(
  path: string,
  said: typeof placesState,
  exists: Exists,
): Promise<{ ok: true } | { ok: false; reason: "not_granted" | "needs_ok" | "disk_away" | "not_here"; disk?: string }> {
  const s = await said([path]);
  if (!s) return (await exists(path)) ? { ok: true } : { ok: false, reason: "not_here" };
  const state = s.states[path];
  if (state === "here") return { ok: true };
  const reason = state === "not_granted" || state === "needs_ok" || state === "disk_away" ? state : "not_here";
  return { ok: false, reason, ...(s.disks[path] ? { disk: s.disks[path] } : {}) };
}

/**
 * A <video>'s src (undefined while the Mac app is asked) and its onError: a local file that fails to load falls back to
 * the server copy. `local` may be looked up first (a chat card asks Review for it). Outside the Mac app: `server` at once.
 */
function useOriginal(
  server: string,
  local: Local | undefined | (() => Promise<Local | undefined>),
  beforeLocal?: () => void,
) {
  const before = useRef(beforeLocal);
  before.current = beforeLocal;
  const ask = !!local && (localMediaFiles() || macPlaces());
  const named = typeof local === "function" ? "lookup" : typeof local === "object" ? `${local.path}\n${local.bytes}\n${local.sha256 ?? local.selection ?? ""}` : (local ?? "");
  const key = `${server}\n${named}\n${ask}`;
  // the src kept with the inputs it was picked for, so a new file never starts loading the last one's
  const [got, setGot] = useState<{ key: string; src: string }>();
  useEffect(() => {
    if (!ask) return;
    let live = true;
    const path = typeof local === "function" ? local().catch(() => undefined) : Promise.resolve(local);
    void path
      .then((p) => playFrom(server, p))
      .catch(() => server)
      .then((src) => {
        if (!live) return;
        if (src !== server) before.current?.();
        setGot({ key, src });
      });
    return () => {
      live = false;
    };
    // `local` as a lookup is a new function each render: `key` stands for it and `server`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const src = !ask ? server : got?.key === key ? got.src : undefined;
  return { src, onError: () => src && src !== server && setGot({ key, src: server }) };
}

export function usePlayFrom(server: string, local: Parameters<typeof useOriginal>[1]) {
  const original = useOriginal(server, local);
  return useMediaPlayback(original.src, original.src ? server : undefined);
}

export type ReviewCacheStatus =
  | { state: "local" }
  | { state: "ready" }
  | { state: "caching"; pct: number | null }
  | { state: "disk_away" }
  | { state: "no_space" }
  | null;

/** A src this Mac serves (ctlocal:// or the window's loopback media server), not the server's. */
export function isLocalSrc(src: string | undefined): boolean {
  const base = typeof document === "undefined" ? undefined : document.documentElement.dataset.macLocalHttp;
  return !!src && (src.startsWith("ctlocal:") || (!!base && src.startsWith(`${base}/`)));
}

// A cache request can still be fetching cookies when playback moves on. Release
// after its reply so a late request cannot leave a player attached to the download.
function cachePlayer(server: string) {
  const id = crypto.randomUUID();
  let latest: ReturnType<typeof requestReviewCache> | undefined;
  return {
    request(bytes: number, checkOnly: boolean) {
      latest = requestReviewCache(server, bytes, checkOnly, id);
      return latest;
    },
    async release(local: boolean) {
      const request = latest;
      if ((await request)?.state === "downloading" && request === latest) {
        latest = undefined;
        releaseReviewCache(server, id, local);
      }
    },
  };
}

/**
 * Review playback on Mac: uses `usePlayFrom` for a version rendered on this Mac, and otherwise asks the Mac app's
 * on-demand ReviewCache (`ReviewCache.swift`) to cache the video under the account's `.reviews/` folder. A cached video
 * plays off disk at once (checked with the server alongside, as playFrom does, and moved back to `server` if refused).
 * One that finishes caching while it streams switches when the player pauses, stalls or ends (`video`), never mid-play:
 * `onBeforeUpgrade` runs right before so the player keeps its place.
 */
export function useReviewPlay(
  server: string,
  local: Local | undefined,
  opts: {
    bytes: number;
    enabled?: boolean;
    checkOnly?: boolean;
    onBeforeUpgrade?: () => void;
    serves?: typeof servedTo;
    video?: RefObject<HTMLVideoElement | null>;
  },
): { src: string | undefined; onError: () => void; cacheStatus: ReviewCacheStatus } {
  const canCache = (opts.enabled ?? true) && macReviewCache() && localMediaFiles() && server.startsWith("/api/review/assets/");
  const cacheKey = `${server}\n${opts.bytes}\n${opts.checkOnly ? "1" : "0"}`;
  const [cached, setCached] = useState<{ key: string; src: string; status: ReviewCacheStatus; failed?: boolean }>();
  // The library can finish verifying a new upload after streaming has started.
  // Keep that stream attached during the check and save its position at the actual switch.
  const active = cached?.key === cacheKey ? cached : undefined;
  const picked = typeof local === "object" && local.selection;
  const usingCache = !picked && active?.src.startsWith("ctlocal:");
  const base = useOriginal(server, local, (active && !usingCache) || picked ? opts.onBeforeUpgrade : undefined);
  const needCache = canCache && base.src === server;
  // A multi-GB upload can take seconds to verify. Look for a completed copy
  // in parallel, without starting another download.
  const checkingUpload = canCache && !base.src && typeof local === "object" && !!local.sha256;
  const upgradeRef = useRef(opts.onBeforeUpgrade);
  upgradeRef.current = opts.onBeforeUpgrade;
  const servesRef = useRef(opts.serves ?? servedTo);
  servesRef.current = opts.serves ?? servedTo;
  const videoRef = useRef(opts.video);
  videoRef.current = opts.video;

  const player = useMemo(() => canCache ? cachePlayer(server) : undefined, [canCache, server]);
  useEffect(() => {
    if (!player) return;
    const release = () => void player.release(false);
    window.addEventListener("pagehide", release);
    return () => {
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [player]);

  // Keep downloading until the decoder accepts the selected file. An unreadable file
  // must still be able to fall back to the stream.
  const file = !usingCache && base.src?.startsWith("ctlocal:") ? base.src : undefined;
  const reader = useMediaPlayback(file ?? (canCache ? active?.src : undefined));
  const original = file ? reader.src : undefined;
  useEffect(() => {
    const el = videoRef.current?.current;
    if (!original || !player || !el) return;
    const loaded = () => {
      if (el.currentSrc === original) void player.release(true);
    };
    if (el.readyState >= 2) loaded();
    el.addEventListener("loadeddata", loaded);
    return () => el.removeEventListener("loadeddata", loaded);
  }, [original, player]);

  useEffect(() => {
    if ((!needCache && !checkingUpload) || !player) return;
    let live = true;
    let timer = 0;
    let wasStreaming = false;
    let errorRetries = 0;
    let unwait = () => {};
    const ctl = new AbortController();
    const keep = (next: { src: string; status: ReviewCacheStatus }) =>
      setCached((prev) => (prev?.key === cacheKey && prev.failed ? prev : { key: cacheKey, ...next }));
    const poll = async () => {
      const ans = await player.request(opts.bytes, checkingUpload || opts.checkOnly === true);
      if (!live || (checkingUpload && ans?.state !== "ready")) return;
      if (ans?.state === "ready") {
        errorRetries = 0;
        const here = localMediaUrl(ans.path);
        if (!wasStreaming) {
          // it was cached for this account: it plays at once, and goes back to the server's copy if the server now refuses it
          keep({ src: here, status: { state: "local" } });
          const allowed = await Promise.resolve(servesRef.current(server, ctl.signal)).catch(() => false);
          if (live && !allowed) {
            upgradeRef.current?.();
            keep({ src: server, status: null });
          }
          return;
        }
        // streaming now: keep smooth playback uninterrupted, but do not wait out a stalled stream
        const swap = () => {
          unwait();
          if (!live) return;
          upgradeRef.current?.();
          keep({ src: here, status: { state: "local" } });
        };
        const el = videoRef.current?.current;
        if (!el || el.paused || el.ended) return swap();
        if (upgradeRef.current) {
          if (el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA && el.networkState === HTMLMediaElement.NETWORK_LOADING) return swap();
          el.addEventListener("waiting", swap);
        }
        keep({ src: server, status: { state: "ready" } });
        el.addEventListener("pause", swap);
        el.addEventListener("ended", swap);
        unwait = () => {
          el.removeEventListener("waiting", swap);
          el.removeEventListener("pause", swap);
          el.removeEventListener("ended", swap);
        };
        return;
      }
      if (ans?.state === "downloading") {
        errorRetries = 0;
        wasStreaming = true;
        const pct = ans.total > 0 ? Math.min(99, Math.round((ans.received / ans.total) * 100)) : null;
        keep({ src: server, status: { state: "caching", pct } });
        timer = window.setTimeout(() => void poll(), 1000);
        return;
      }
      if (ans?.state === "idle") {
        // checkOnly: another download or the background queue may cache it yet; asked again until then
        wasStreaming = true;
        timer = window.setTimeout(() => void poll(), 2000);
        keep({ src: server, status: null });
        return;
      }
      if (ans?.state === "disk_away") {
        wasStreaming = true;
        keep({ src: server, status: { state: "disk_away" } });
        timer = window.setTimeout(() => void poll(), 10_000);
        return;
      }
      if (ans?.state === "no_space") {
        wasStreaming = true;
        keep({ src: server, status: { state: "no_space" } });
        return;
      }
      if (ans?.state === "error" && !opts.checkOnly && errorRetries < 3) {
        wasStreaming = true;
        errorRetries++;
        keep({ src: server, status: null });
        // ReviewCache keeps recentErrors for 30 s; retry once that cooldown expires instead of streaming forever
        timer = window.setTimeout(() => void poll(), 31_000);
        return;
      }
      keep({ src: server, status: ans?.state === "local_server" ? { state: "local" } : null });
    };
    void poll();
    return () => {
      live = false;
      unwait();
      ctl.abort();
      window.clearTimeout(timer);
    };
  }, [needCache, checkingUpload, cacheKey, server, opts.bytes, opts.checkOnly, player]);

  const onError = () => {
    if (original || (active && active.src !== server)) upgradeRef.current?.();
    const code = videoRef.current?.current?.error?.code;
    if (code !== 3 && code !== 4 && reader.onError()) return;
    if (!original && active && active.src !== server) {
      setCached({ key: cacheKey, src: server, status: null, failed: true });
    } else {
      base.onError();
    }
  };
  if (original) return { src: original, onError, cacheStatus: { state: "local" } };
  if (!canCache) return { src: picked ? server : base.src, onError: base.onError, cacheStatus: null };
  return { src: reader.src, onError, cacheStatus: active?.status ?? null };
}
