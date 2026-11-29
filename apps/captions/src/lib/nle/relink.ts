import type { Key, KeyProp, TimelineSource } from "@contracts/editor";
import { isLocalKey, stripExtension, type LocalMediaKind } from "./local-media";
import { fixTrans, type NleItem, type NleSource, type NleTimeline } from "./model";

export interface LocalUsage {
  key: string;
  name: string;
  fileName: string;
  localPath?: string;
  size: number;
  mediaKind: LocalMediaKind;
  uses: number;
  tracks: string[];
  seconds: number;
}

/** Collects every source key currently referenced by any track item (including shot under/split) or caption move. */
export function referencedSources(tl: NleTimeline): Map<string, { uses: number; tracks: Set<string> }> {
  const map = new Map<string, { uses: number; tracks: Set<string> }>();
  const bump = (src: string, track: string) => {
    let row = map.get(src);
    if (!row) {
      row = { uses: 0, tracks: new Set() };
      map.set(src, row);
    }
    row.uses++;
    row.tracks.add(track);
  };
  for (const [trackId, track] of Object.entries(tl.tracks)) {
    for (const it of track.items) {
      bump(it.src, trackId);
      const under = it.under as { src?: string } | undefined;
      if (under?.src) bump(under.src, trackId);
      const split = it.split as Array<{ src?: string }> | undefined;
      if (Array.isArray(split)) {
        for (const s of split) if (s?.src) bump(s.src, trackId);
      }
    }
  }
  return map;
}

/** Summarizes all local (unprocessed) sources in the timeline, separated into used vs unused. */
export function localSourcesSummary(tl: NleTimeline): { used: LocalUsage[]; unused: LocalUsage[]; all: LocalUsage[] } {
  const refs = referencedSources(tl);
  const used: LocalUsage[] = [];
  const unused: LocalUsage[] = [];
  for (const [key, src] of Object.entries(tl.sources)) {
    if (!isLocalKey(key, src)) continue;
    const ref = refs.get(key);
    const fileName = String(src.path ?? src.name ?? key);
    const fps = Number(src.fps) || tl.timeline.fps || 30;
    const dur = Number(src.dur) || 0;
    const mediaKind: LocalMediaKind =
      src.mediaKind === "image" || src.mediaKind === "audio" || src.mediaKind === "video"
        ? src.mediaKind
        : dur === 0 && Number(src.w) > 0
          ? "image"
          : Number(src.w) === 0
            ? "audio"
            : "video";
    const usage: LocalUsage = {
      key,
      name: typeof src.name === "string" && src.name ? src.name : stripExtension(fileName),
      fileName,
      localPath: typeof src.localPath === "string" && src.localPath ? src.localPath : undefined,
      size: typeof src.localSize === "number" ? src.localSize : 0,
      mediaKind,
      uses: ref?.uses ?? 0,
      tracks: ref ? [...ref.tracks].sort() : [],
      seconds: dur > 0 ? dur / fps : 0,
    };
    if (usage.uses > 0) used.push(usage);
    else unused.push(usage);
  }
  return { used, unused, all: [...used, ...unused] };
}

/**
 * Pure immutable timeline relink: replaces a local source `oldKey` with its ingested Media Library
 * `newKey` (`versionId`) and server-probed `TimelineSource` metadata, keeping every cut, trim,
 * transition, audio level, keyframe, and link intact.
 *
 * When the server's exact `ffprobe` frame rate differs from the initial client estimate, source-frame
 * `in` points and keyframe frame indices are rescaled in seconds and safely clamped against `serverSource.dur`.
 */
export function relinkTimelineSource(
  tl: NleTimeline,
  oldKey: string,
  newKey: string,
  serverSource: TimelineSource,
): NleTimeline {
  const oldSrc = tl.sources[oldKey];
  if (!oldSrc) return tl;

  const tlFps = tl.timeline.fps || 30;
  const oldFps = Number(oldSrc.fps) || tlFps;
  const newFps = Number(serverSource.fps) || oldFps;
  const sameFps = Math.abs(oldFps - newFps) < 1e-3;
  const isStill = serverSource.mediaKind === "image" || serverSource.dur === 0;
  const maxDur = !isStill && Number(serverSource.dur) > 0 ? Math.round(serverSource.dur) : 0;

  const scaleFrame = (f: number) => (sameFps ? f : Math.max(0, Math.round((f / oldFps) * newFps)));

  const rescaleKeys = (keys: NleItem["keys"]): NleItem["keys"] => {
    if (!keys || sameFps) return keys;
    const out: Partial<Record<KeyProp, Key[]>> = {};
    for (const [prop, list] of Object.entries(keys) as [KeyProp, Key[] | undefined][]) {
      if (!list) continue;
      const seen = new Map<number, Key>();
      for (const [kf, val, ease] of list) {
        const nextF = scaleFrame(kf);
        seen.set(nextF, [nextF, val, ease]);
      }
      out[prop] = [...seen.values()].sort((a, b) => a[0] - b[0]);
    }
    return out;
  };

  const rewriteItem = (it: NleItem): NleItem => {
    let changed = false;
    let next: NleItem = it;

    if (it.src === oldKey) {
      changed = true;
      let nextIn = scaleFrame(it.in);
      let nextLen = it.len;
      if (maxDur > 0 && !it.freeze) {
        const speed = it.speed ?? 1;
        const needOne = Math.max(1, Math.ceil((newFps * speed) / tlFps - 1e-6));
        if (nextIn > maxDur - needOne) nextIn = Math.max(0, maxDur - needOne);
        const availSrc = Math.max(1, maxDur - nextIn);
        const maxTlLen = Math.max(1, Math.floor((availSrc * tlFps) / (newFps * speed) + 1e-6));
        if (nextLen > maxTlLen) nextLen = maxTlLen;
      }
      const nextFadeIn = it.fade_in !== undefined ? Math.min(it.fade_in, nextLen) : undefined;
      const nextFadeOut =
        it.fade_out !== undefined ? Math.min(it.fade_out, Math.max(0, nextLen - (nextFadeIn ?? 0))) : undefined;
      next = {
        ...next,
        src: newKey,
        in: nextIn,
        len: nextLen,
        ...(it.fade_in !== undefined ? { fade_in: nextFadeIn } : {}),
        ...(it.fade_out !== undefined ? { fade_out: nextFadeOut } : {}),
        ...(it.keys ? { keys: rescaleKeys(it.keys) } : {}),
      };
    }

    const under = next.under as { src?: string; in?: number; [k: string]: unknown } | undefined;
    if (under?.src === oldKey) {
      changed = true;
      next = {
        ...next,
        under: {
          ...under,
          src: newKey,
          ...(typeof under.in === "number" ? { in: scaleFrame(under.in) } : {}),
        },
      };
    }

    const split = next.split as Array<{ src?: string; in?: number; [k: string]: unknown }> | undefined;
    if (Array.isArray(split) && split.some((s) => s?.src === oldKey)) {
      changed = true;
      next = {
        ...next,
        split: split.map((s) =>
          s?.src === oldKey
            ? { ...s, src: newKey, ...(typeof s.in === "number" ? { in: scaleFrame(s.in) } : {}) }
            : s,
        ),
      };
    }

    return changed ? next : it;
  };

  const nextTracks: NleTimeline["tracks"] = {};
  for (const [id, tr] of Object.entries(tl.tracks)) {
    nextTracks[id] = { ...tr, items: tr.items.map(rewriteItem) };
  }

  // Strip local-only and client-guessed metadata, merge cleanly if newKey already exists.
  const { local: _l, localPath: _lp, localSize: _ls, mediaKind: _mk, file: _f, ...keptOld } = oldSrc;
  const existingTarget = tl.sources[newKey];
  const mergedSource: NleSource = {
    ...keptOld,
    ...existingTarget,
    ...serverSource,
    versionId: serverSource.versionId ?? newKey,
    path: serverSource.name,
  };
  delete mergedSource.local;
  delete mergedSource.localPath;
  delete mergedSource.localSize;
  delete mergedSource.file;
  if (!serverSource.mediaKind) delete mergedSource.mediaKind;

  const nextSources: Record<string, NleSource> = { ...tl.sources };
  delete nextSources[oldKey];
  nextSources[newKey] = mergedSource;

  let nextCaptions = tl.captions;
  if (tl.captions?.from?.some((f) => f[2] === oldKey)) {
    nextCaptions = {
      ...tl.captions,
      from: tl.captions.from.map(([rec, len, src, inF]) =>
        src === oldKey ? [rec, len, newKey, scaleFrame(inF)] : [rec, len, src, inF],
      ),
    };
  }

  return fixTrans({
    ...tl,
    sources: nextSources,
    tracks: nextTracks,
    ...(nextCaptions !== tl.captions ? { captions: nextCaptions } : {}),
  });
}

/** Removes any specified source keys that are NOT referenced on any track. */
export function removeUnusedSources(tl: NleTimeline, keys: string[]): NleTimeline {
  if (!keys.length) return tl;
  const refs = referencedSources(tl);
  const toDrop = keys.filter((k) => k in tl.sources && !refs.has(k));
  if (!toDrop.length) return tl;
  const nextSources = { ...tl.sources };
  for (const k of toDrop) delete nextSources[k];
  return { ...tl, sources: nextSources };
}
