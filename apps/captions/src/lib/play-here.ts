// Every player's one rule for where a file plays: from this computer when the Mac app has it here, else from the server.
// `local` is either the file's absolute path on the computer that made it (a Review version's `local`, an AI Editor
// draft's render), which the Mac app is asked about, or a ctlocal:// URL the Mac app already found here by its own rules
// (a library version's places answer, lib/here.ts). A path plays here only when the server would serve this person the
// same file (one byte is asked for), so nothing plays locally that the server keeps from them (Blur faces, say).

import { useEffect, useRef, useState } from "react";
import { localMediaFiles, localMediaUrl, macReviewCache, placesState, requestReviewCache } from "@/lib/local-files";
import { onDisk, type Exists } from "@/lib/relink";
import { macPlaces } from "@/lib/thisMac";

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
export type Local = string | { path: string; bytes: number };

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
export type PlayFallbackReason = "not_granted" | "needs_ok" | "disk_away" | "not_here" | "size_mismatch" | "server_probe_failed";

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
export function usePlayFrom(server: string, local: Local | undefined | (() => Promise<Local | undefined>)) {
  const ask = !!local && (localMediaFiles() || macPlaces());
  const named = typeof local === "function" ? "lookup" : typeof local === "object" ? `${local.path}\n${local.bytes}` : (local ?? "");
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
      .then((src) => live && setGot({ key, src }));
    return () => {
      live = false;
    };
    // `local` as a lookup is a new function each render: `key` stands for it and `server`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const src = !ask ? server : got?.key === key ? got.src : undefined;
  return { src, onError: () => src && src !== server && setGot({ key, src: server }) };
}

export type ReviewCacheStatus = { state: "local" } | { state: "caching"; pct: number | null } | null;

/**
 * Review playback on Mac: uses `usePlayFrom` for a version rendered on this Mac, and otherwise asks the Mac app's
 * on-demand ReviewCache (`ReviewCache.swift`) to cache the video under the account's `.reviews/` folder. Plays
 * immediately off disk (`ctlocal://media/...`) when cached, or streams from `server` while caching in the background
 * and calls `onBeforeUpgrade` right before swapping to `ctlocal://` so the player preserves position and play state.
 */
export function useReviewPlay(
  server: string,
  local: Local | undefined,
  opts: { bytes: number; enabled?: boolean; checkOnly?: boolean; onBeforeUpgrade?: () => void; serves?: typeof servedTo },
): { src: string | undefined; onError: () => void; cacheStatus: ReviewCacheStatus } {
  const base = usePlayFrom(server, local);
  const canCache = (opts.enabled ?? true) && macReviewCache() && localMediaFiles() && server.startsWith("/api/review/assets/");
  const needCache = canCache && base.src === server;
  const cacheKey = `${server}\n${opts.bytes}\n${opts.checkOnly ? "1" : "0"}`;
  const [cached, setCached] = useState<{ key: string; src: string; status: ReviewCacheStatus; failed?: boolean }>();
  const upgradeRef = useRef(opts.onBeforeUpgrade);
  upgradeRef.current = opts.onBeforeUpgrade;
  const servesRef = useRef(opts.serves ?? servedTo);
  servesRef.current = opts.serves ?? servedTo;

  useEffect(() => {
    if (!needCache) return;
    let live = true;
    let timer = 0;
    let wasStreaming = false;
    const ctl = new AbortController();
    const poll = async () => {
      const ans = await requestReviewCache(server, opts.bytes, opts.checkOnly === true);
      if (!live) return;
      if (ans?.state === "ready") {
        // Confirm the server still serves this version to this account before playing the local copy (same rule as playFrom).
        const allowed = await Promise.resolve(servesRef.current(server, ctl.signal)).catch(() => false);
        if (!live) return;
        if (!allowed) {
          setCached((prev) => (prev?.key === cacheKey && prev.failed ? prev : { key: cacheKey, src: server, status: null }));
          return;
        }
        if (wasStreaming) upgradeRef.current?.();
        setCached((prev) => (prev?.key === cacheKey && prev.failed ? prev : { key: cacheKey, src: localMediaUrl(ans.path), status: { state: "local" } }));
        return;
      }
      if (ans?.state === "downloading") {
        wasStreaming = true;
        const pct = ans.total > 0 ? Math.min(99, Math.round((ans.received / ans.total) * 100)) : null;
        setCached((prev) => (prev?.key === cacheKey && prev.failed ? prev : { key: cacheKey, src: server, status: { state: "caching", pct } }));
        timer = window.setTimeout(() => void poll(), 1000);
        return;
      }
      const status: ReviewCacheStatus = ans?.state === "local_server" ? { state: "local" } : null;
      setCached((prev) => (prev?.key === cacheKey && prev.failed ? prev : { key: cacheKey, src: server, status }));
    };
    void poll();
    return () => {
      live = false;
      ctl.abort();
      window.clearTimeout(timer);
    };
  }, [needCache, cacheKey, server, opts.bytes, opts.checkOnly]);

  if (base.src?.startsWith("ctlocal:")) {
    return { src: base.src, onError: base.onError, cacheStatus: { state: "local" } };
  }
  if (!needCache) {
    return { src: base.src, onError: base.onError, cacheStatus: null };
  }
  const active = cached?.key === cacheKey ? cached : undefined;
  return {
    src: active?.src,
    onError: () => {
      if (active && active.src !== server) {
        setCached({ key: cacheKey, src: server, status: null, failed: true });
      } else {
        base.onError();
      }
    },
    cacheStatus: active?.status ?? null,
  };
}
