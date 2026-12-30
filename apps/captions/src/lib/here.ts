// What plays a clip whose original is on a computer (contracts/places.ts): the original from this computer when the Mac
// app finds it here, else a proxy (this computer's cached one, else the server's). A page without the Mac app's mark
// (`data-mac-places`) asks nothing and plays the server's proxy, as before.

import { useCallback, useEffect, useRef, useState } from "react";
import type { AssetCard } from "@contracts/library";
import { PLACES_MAX, type PlaceCheck, type RootLabel } from "@contracts/places";
import { allowOwnFolders, localMediaUrl, placesState } from "@/lib/local-files";
import { useMediaPlayback } from "./media-playback";
import { uploadedPath } from "./review-original";
import { importHash, macPlaces, placesCheck } from "@/lib/thisMac";

/** Each version's answer from this computer; a version it said nothing about is left out. */
export type Here = Record<string, PlaceCheck>;

export type Source = { src: string; badge: "Original" | "Proxy" };

/**
 * What plays a version, from this computer's answer (none: nothing found here, the server's proxy). `serverPlays` false
 * (the library's Upload is none and no team shares it): the server plays nothing, so a version this computer lacks has no src.
 */
export function pickSource(check: PlaceCheck | undefined, versionId: string, serverPlays = true): Source {
  if (check?.state === "here" && check.url) return { src: check.url, badge: "Original" };
  return proxySource(check, versionId, serverPlays);
}

/** The proxy that plays a version: this computer's cached one (Available offline, plays without internet), else the server's. */
export function proxySource(check: PlaceCheck | undefined, versionId: string, serverPlays = true): Source {
  const cached = check?.state === "cached" ? check.url : check?.cached;
  return { src: cached ?? (serverPlays ? `/api/library/media/${versionId}/play` : ""), badge: "Proxy" };
}

/**
 * What the editor plays in place of a clip's original (AssetCard.proxy, api/library/query.ts markHere): this computer's
 * cached proxy (ctlocal, from the Mac's answer), else the server's when the server plays (`serverPlays`, as pickSource).
 * null: no proxy plays here, and the original does. Export always cuts the original.
 */
export function editorProxy(card: Pick<AssetCard, "versionId" | "proxy">, check: PlaceCheck | undefined, serverPlays = true): { url: string; w: number; h: number } | null {
  const p = card.proxy;
  if (!p) return null;
  const url = (check?.state === "cached" ? check.url : check?.cached) ?? (p.server && serverPlays ? `/api/library/media/${card.versionId}/play` : null);
  return url ? { url, w: p.w, h: p.h } : null;
}

/**
 * The file the editor plays for a clip (`play`: the server's, its proxy or its original): this computer's copy of its
 * proxy, else its own original where no proxy plays in its place (`proxied` false), else the server's. Disk is as fast
 * as the Mac app's own server for a small file and about twice as fast to seek in a file of gigabytes; from another
 * server it saves the network.
 */
export function editorSource(check: PlaceCheck | undefined, proxied: boolean, play: string): string {
  const cached = check?.state === "cached" ? check.url : check?.cached;
  return cached ?? (!proxied && check?.state === "here" && check.url ? check.url : play);
}

/** "footage (office-nas)": a root as the lines under a player name it. */
export const rootName = (r: RootLabel) => (r.server ? `${r.name} (${r.server})` : r.name);

/** Why the original doesn't play here, in one line (none when it does, or nothing was said). */
export function awayLine(check: PlaceCheck | undefined): string | null {
  if (check?.state === "away") return check.root ? `The original is on ${rootName(check.root)}, which isn't connected` : "The original's disk isn't connected";
  if (check?.state === "gone") return "The original is missing on this computer";
  return null;
}

/** The longest the page waits for the Mac's answer before it plays the server's proxy. */
const WAIT_MS = 5000;

/** Review and Finals share version IDs. Reuse the upload only after this library's
 * access check and a full match, retaining any downloaded copy as a fallback. */
async function filesHere(library: string, versions: string[]): Promise<Here> {
  const answer = await placesCheck({ library, versions });
  const out = answer.versions ?? {};
  const paths = Object.entries(answer.originals ?? {}).flatMap(([id, hash]) => {
    const path = uploadedPath(id);
    return path && hash ? [{ id, path, hash }] : [];
  });
  for (let i = 0; i < paths.length; i += 100) {
    const group = paths.slice(i, i + 100);
    const hashes = await importHash(group.map((v) => v.path), true);
    for (const { id, path, hash } of group) {
      if (hashes[path] !== hash) continue;
      const copy = out[id];
      out[id] = { state: "here", path, url: localMediaUrl(path),
        cached: copy?.state === "cached" ? copy.url : copy?.cached, proxyPath: copy?.proxyPath };
    }
  }
  return out;
}

/** Every version's answer, from each library in turn (the first that knows it), PLACES_MAX at a time. */
async function check(libraries: string[], ids: string[], waitForMac = false): Promise<Here> {
  const askAll = async (libs: string[], versions: string[]): Promise<Here> => {
    const asks: Promise<Here>[] = [];
    for (const library of libs)
      for (let i = 0; i < versions.length; i += PLACES_MAX) {
        const ask = filesHere(library, versions.slice(i, i + PLACES_MAX)).catch(() => ({}));
        asks.push(waitForMac ? ask : Promise.race([ask, new Promise<Here>((r) => setTimeout(() => r({}), WAIT_MS))]));
      }
    const out: Here = {};
    for (const got of await Promise.all(asks)) for (const [id, c] of Object.entries(got)) out[id] ??= c;
    return out;
  };
  const out = await askAll(libraries, ids);
  const blocked = Object.entries(out).flatMap(([id, c]) => c.state === "here" && c.needs === "access" ? [{ id, path: c.path }] : []);
  if (blocked.length) {
    // A location check can still have the answer from before the person chose a file.
    // Ask the Mac about those exact paths, including copies outside the configured folders.
    const paths = blocked.map((b) => b.path);
    const live = await placesState(paths);
    if (live) {
      for (const { id, path } of blocked) {
        if (live.states[path] === "here") out[id] = { state: "here", path, url: localMediaUrl(path), cached: out[id]?.cached, proxyPath: out[id]?.proxyPath };
      }
    } else if (await allowOwnFolders(paths)) {
      const retried = await askAll(libraries, blocked.map((b) => b.id));
      for (const [id, c] of Object.entries(retried)) out[id] = c;
    }
  }
  return out;
}

/** A version's file on this computer for a player (lib/play-here.ts): its original or cached proxy, as pickSource picks it;
 *  `originalOnly`: only the original (never a 720p cached proxy, e.g. for Story Splitter exports). undefined: none here. */
export async function localOf(library: string | string[], versionId: string, originalOnly = false): Promise<string | undefined> {
  const libs = Array.isArray(library) ? library : [library];
  if (!libs.length) return undefined;
  const { src, badge } = pickSource((await check(libs, [versionId]))[versionId], versionId);
  if (originalOnly && badge !== "Original") return undefined;
  return src.startsWith("ctlocal:") ? src : undefined;
}

/**
 * This computer's answer for each of `ids` in `library` (or in each of several: Review's edit may use clips of more than
 * one), asked again on the Mac app's `mac-places` event (a disk came or went), when the window comes back to the front,
 * and by `again()` (after a button pressed). null until the first answer, and always without the Mac app's mark. An
 * answer for ids or a library asked before is dropped.
 * ponytail: the clip window and Review only; the grid keeps the server's mark (a live check per card would be one ask per 200 cards)
 */
export function useHere(library: string | string[] | null, ids: string[], keepLateAnswer = false): [Here | null, () => Promise<Here>] {
  const libraries = library === null ? [] : [library].flat();
  const key = macPlaces() && libraries.length && ids.length ? JSON.stringify([libraries, ids]) : "";
  const [got, setGot] = useState<{ key: string; here: Here } | null>(null);
  const turn = useRef(0);
  const again = useCallback(async () => {
    if (!key) return {};
    const n = ++turn.current;
    const [libs, versions] = JSON.parse(key) as [string[], string[]];
    const show = (here: Here) => {
      if (n === turn.current) setGot({ key, here });
      return here;
    };
    const answer = check(libs, versions, keepLateAnswer).then(show);
    // Photos can upgrade a preview in place. Let the server copy start after the usual wait,
    // but still use the Mac's answer when a drive or the server takes longer to respond.
    if (!keepLateAnswer) return answer;
    let timer: ReturnType<typeof setTimeout>;
    const fallback = new Promise<Here>((resolve) => {
      timer = setTimeout(() => {
        // A timeout says nothing about a file we already confirmed. Only the initial
        // lookup needs an empty answer to let the server copy start.
        if (n === turn.current) setGot((old) => old?.key === key ? old : { key, here: {} });
        resolve({});
      }, WAIT_MS);
    });
    return Promise.race([answer, fallback]).finally(() => clearTimeout(timer));
  }, [key, keepLateAnswer]);
  useEffect(() => {
    if (!key) return;
    const ask = () => void again();
    ask();
    window.addEventListener("mac-places", ask);
    window.addEventListener("focus", ask);
    return () => {
      turn.current++;
      window.removeEventListener("mac-places", ask);
      window.removeEventListener("focus", ask);
    };
  }, [key, again]);
  return [got?.key === key && key ? got.here : null, again];
}

/** Files in playback order for one version. The server URL can be a project's own editing copy. */
export function libraryCopies(check: PlaceCheck | undefined, server?: string) {
  return [check?.state === "here" ? check.url : undefined, check?.state === "cached" ? check.url : check?.cached, server];
}

export function useLibraryPlayback(library: string | undefined, version: string | null | undefined,
  server = version ? `/api/library/media/${encodeURIComponent(version)}/play` : undefined) {
  const [here] = useHere(library ?? null, version ? [version] : []);
  const waiting = library && version && macPlaces() && !here;
  return useMediaPlayback(...(waiting ? [] : libraryCopies(version ? here?.[version] : undefined, server)));
}

export async function localCopies(library: string, version: string) {
  return libraryCopies((await check([library], [version]))[version]);
}
