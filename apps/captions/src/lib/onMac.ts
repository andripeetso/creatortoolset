import { hostsOriginals, hostsProxies, kindOf, RAW_FILE, SPRITE_FRAMES, SPRITE_SIDE, type LibraryUpload } from "@contracts/library";
import { importHash, importIndex, importThumb, macMediaUrl, pathOnMac, thisMacBridge } from "@/lib/thisMac";

/**
 * A file indexed where it is on this Mac, for a server that is not on it (api/library/on-mac.ts). The Mac app's window
 * reads the file itself (a dropped or picked file is a File the page may read): its length and size, a card picture,
 * the hover strip and four stills for the AI's description. Only those go to the server; the video never does.
 */

/** Frames for the AI's description (api/library/describe.ts FRAMES), each the middle of its quarter. */
const STILLS = 4;
const MIB = 1024 * 1024;

/** The duplicate check's fingerprint: SHA-256 over the size, the first MiB and the last MiB (no gigabytes read). */
export async function quickPrint(file: Blob): Promise<string> {
  const head = await file.slice(0, MIB).arrayBuffer();
  const tail = file.size > 2 * MIB ? await file.slice(file.size - MIB).arrayBuffer() : new ArrayBuffer(0);
  const parts = [new TextEncoder().encode(String(file.size)), new Uint8Array(head), new Uint8Array(tail)];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (all.set(p, at), at + p.length), 0);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", all))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The second frame `i` of a strip of `n` shows over `duration` (api/library/media/sprite.ts spriteTime). */
export const frameAt = (i: number, n: number, duration: number) => ((i + 0.5) * duration) / n;

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

const toB64 = (c: HTMLCanvasElement, q = 0.8) =>
  new Promise<string>((ok, no) =>
    c.toBlob((b) => {
      if (!b) return no(new Error("No picture"));
      const r = new FileReader();
      r.onload = () => ok(String(r.result).split(",")[1] ?? "");
      r.onerror = () => no(r.error);
      r.readAsDataURL(b);
    }, "image/jpeg", q),
  );

/** Draws `src` into a w×h canvas: `cover` crops to fill it (the strip's cells), else it is scaled to `w` wide. */
function draw(src: CanvasImageSource & { videoWidth?: number; naturalWidth?: number }, sw: number, sh: number, w: number, h?: number) {
  const c = document.createElement("canvas");
  const height = h ?? Math.max(2, Math.round((w * sh) / sw / 2) * 2);
  c.width = w;
  c.height = height;
  const g = c.getContext("2d")!;
  if (h) {
    const s = Math.max(w / sw, h / sh);
    g.drawImage(src, (w - sw * s) / 2, (h - sh * s) / 2, sw * s, sh * s);
  } else g.drawImage(src, 0, 0, w, height);
  return c;
}

const once = (el: HTMLElement, ok: string, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const off = () => {
      el.removeEventListener(ok, done);
      el.removeEventListener("error", fail);
      signal?.removeEventListener("abort", aborted);
    };
    const done = () => (off(), resolve());
    const fail = () => (off(), reject(new Error("Could not read the file")));
    const aborted = () => (off(), reject(signal!.reason));
    el.addEventListener(ok, done);
    el.addEventListener("error", fail);
    signal?.addEventListener("abort", aborted, { once: true });
  });

/** Seeks `el` to `t` (kept inside its `duration`) and waits until that frame is the one drawn. */
async function seek(el: HTMLVideoElement, t: number, duration: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const target = Math.min(Math.max(0, t), Math.max(0, duration - 0.05));
  if (Math.abs(el.currentTime - target) > 0.001) {
    el.currentTime = target;
    await once(el, "seeked", signal);
  }
  await new Promise<void>((done) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(finish, 400); // a frame that never shows (an odd file) still moves on
    const v = el as HTMLVideoElement & { requestVideoFrameCallback?: (f: () => void) => number };
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(finish);
    else finish();
  });
}

/**
 * A file's shape (width / height) from its metadata only, fast and before anything is sent: a picture as decoded, a video
 * as it plays (turned the way it was filmed). null for sound, or when it can't be read in `ms`.
 */
export async function shapeOf(file: File, ms = 5000): Promise<number | null> {
  const url = URL.createObjectURL(file);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new Error("timed out")), ms);
  try {
    const kind = kindOf(file.name);
    if (file.type.startsWith("image/") || kind === "image") {
      const img = new Image();
      img.src = url;
      await Promise.race([img.decode(), new Promise((_, no) => stop.signal.addEventListener("abort", no, { once: true }))]);
      return img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : null;
    }
    if (file.type.startsWith("audio/") || kind === "audio") return null;
    const el = document.createElement("video");
    el.muted = true;
    el.preload = "metadata";
    el.src = url;
    await once(el, "loadedmetadata", stop.signal);
    const shape = el.videoWidth && el.videoHeight ? el.videoWidth / el.videoHeight : null;
    el.removeAttribute("src");
    el.load();
    return shape;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    URL.revokeObjectURL(url);
  }
}

/** A drop's card picture is this wide: a Gallery cell on a 2x screen. */
const CARD_PICTURE = 320;

/**
 * A small picture of a file (a data: URL) for its card while it goes in, made in the page and never sent: a picture as
 * decoded (or via macOS for HEIC/RAW when `path` is known), a video's frame a tenth in (readIndex's own card picture).
 * null for sound/docs, or when it can't be read in `ms`.
 */
export async function thumbOf(file: File, path?: string, ms = 8000): Promise<string | null> {
  const kind = kindOf(file.name);
  const isImage = file.type.startsWith("image/") || kind === "image";
  const isVideo = file.type.startsWith("video/") || kind === "video";
  if (!isImage && !isVideo) return null;
  const url = URL.createObjectURL(file);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new Error("timed out")), ms);
  const jpeg = async (src: CanvasImageSource, w: number, h: number) =>
    w && h ? `data:image/jpeg;base64,${await toB64(draw(src, w, h, CARD_PICTURE), 0.72)}` : null;
  const raceAbort = <T,>(p: Promise<T>) =>
    Promise.race([p, new Promise<never>((_, no) => stop.signal.addEventListener("abort", () => no(stop.signal.reason), { once: true }))]);
  try {
    if (isImage) {
      try {
        const img = new Image();
        img.src = url;
        await raceAbort(img.decode());
        return await jpeg(img, img.naturalWidth, img.naturalHeight);
      } catch {
        if (stop.signal.aborted) return null;
      }
      if (typeof createImageBitmap === "function") {
        try {
          const bmp = await raceAbort(createImageBitmap(file));
          try {
            return await jpeg(bmp, bmp.width, bmp.height);
          } finally {
            bmp.close();
          }
        } catch {
          if (stop.signal.aborted) return null;
        }
      }
      const here = path ?? (await raceAbort(pathOnMac(file)));
      const made = here ? await raceAbort(importThumb(here, CARD_PICTURE)) : null;
      return made?.thumb ? `data:image/jpeg;base64,${made.thumb}` : null;
    }
    const el = document.createElement("video");
    el.muted = true;
    el.playsInline = true;
    el.preload = "auto";
    el.src = url;
    try {
      await once(el, "loadedmetadata", stop.signal);
      if (!el.videoWidth || !el.videoHeight) return null;
      // a frame decoded before the first seek, as readIndex waits (WebKit's black first picture)
      if (el.readyState < 2) await Promise.race([once(el, "loadeddata", stop.signal), pause(3000)]);
      const duration = Number.isFinite(el.duration) ? el.duration : 0;
      await seek(el, duration * 0.1, duration, stop.signal);
      return await jpeg(el, el.videoWidth, el.videoHeight);
    } finally {
      el.removeAttribute("src");
      el.load();
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    URL.revokeObjectURL(url);
  }
}

export interface MacIndex {
  duration?: number;
  width?: number;
  height?: number;
  thumb?: string;
  sprite?: string;
  frames: string[];
}

/** A file on this Mac read by its address (lib/thisMac.ts macMediaUrl) rather than dropped: a rescan's new file. */
export interface MacFile {
  url: string;
  name: string;
  size: number;
  /** its quickPrint, from the Mac (importPrint) */
  quick: string;
}

/**
 * A picture this window decodes: an <img> first, else createImageBitmap (some HEICs one takes and the other doesn't),
 * else, with its path on this Mac, a thumbnail macOS makes (importThumb: HEIC and RAW the window can't read). Null: none.
 */
async function pictureIndex(file: File | MacFile, url: string, path?: string): Promise<MacIndex | null> {
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return { width: img.naturalWidth, height: img.naturalHeight, thumb: await toB64(draw(img, img.naturalWidth, img.naturalHeight, 480)), frames: [] };
  } catch {
    /* tried below */
  }
  if (file instanceof File && typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file);
      const out = { width: bmp.width, height: bmp.height, thumb: await toB64(draw(bmp, bmp.width, bmp.height, 480)), frames: [] };
      bmp.close();
      return out;
    } catch {
      /* tried below */
    }
  }
  const made = path ? await importThumb(path) : null;
  return made ? { width: made.width, height: made.height, thumb: made.thumb, frames: [] } : null;
}

/**
 * What the server lists `file` by, read here. A file the app can't decode is indexed by its name and size only (a
 * picture with no thumbnail gets one later: repairPictures). `path`: where it is on this Mac, for the Mac's own decode.
 * `onProgress`: real step progress in (0, 1) as frames are extracted, plus the card thumbnail data URL once ready.
 */
export async function readIndex(
  file: File | MacFile,
  signal?: AbortSignal,
  path?: string,
  onProgress?: (fraction: number, thumbDataUrl?: string) => void,
): Promise<MacIndex> {
  const url = file instanceof File ? URL.createObjectURL(file) : file.url;
  const type = file instanceof File ? file.type : "";
  try {
    const kind = kindOf(file.name);
    // a picture: the window's own decode, else the Mac's (HEIC, RAW); none from either is listed with no picture, and its card says so
    if (type.startsWith("image/") || kind === "image") {
      const pic = (await pictureIndex(file, url, path)) ?? { frames: [] };
      onProgress?.(0.7, pic.thumb ? `data:image/jpeg;base64,${pic.thumb}` : undefined);
      return pic;
    }
    // the Mac app reads a file it knows the place of itself: the decode below stops while the window is behind other apps
    const own = path ? await importIndex(path) : null;
    signal?.throwIfAborted();
    if (own) {
      onProgress?.(0.7, own.thumb ? `data:image/jpeg;base64,${own.thumb}` : undefined);
      return own;
    }
    const audio = type.startsWith("audio/") || kind === "audio";
    const el = document.createElement(audio ? "audio" : "video") as HTMLVideoElement;
    el.muted = true;
    el.preload = "auto";
    el.src = url;
    try {
      await once(el, "loadedmetadata", signal);
      const duration = Number.isFinite(el.duration) ? el.duration : 0;
      if (audio || !el.videoWidth) {
        onProgress?.(0.7);
        return { ...(duration ? { duration } : {}), frames: [] };
      }
      // a frame decoded before the first seek, else WebKit hands over a black first picture (seen in the Mac's WebKit)
      if (el.readyState < 2) await Promise.race([once(el, "loadeddata", signal), pause(3000)]);
      const at = (t: number) => seek(el, t, duration, signal);
      const sw = el.videoWidth;
      const sh = el.videoHeight;
      const total = 1 + SPRITE_FRAMES + STILLS + 1;
      await at(duration * 0.1);
      const thumb = await toB64(draw(el, sw, sh, 480));
      onProgress?.(1 / total, `data:image/jpeg;base64,${thumb}`);
      // each frame in the clip's own shape, as the server makes them (api/library/media/sprite.ts)
      const k = SPRITE_SIDE / Math.max(sw, sh, 1);
      const [cw, ch] = [sw, sh].map((n) => Math.max(2, Math.round((n * k) / 2) * 2));
      const strip = document.createElement("canvas");
      strip.width = cw * SPRITE_FRAMES;
      strip.height = ch;
      for (let i = 0; i < SPRITE_FRAMES; i++) {
        await at(frameAt(i, SPRITE_FRAMES, duration));
        strip.getContext("2d")!.drawImage(draw(el, sw, sh, cw, ch), i * cw, 0);
        onProgress?.((2 + i) / total);
      }
      const frames: string[] = [];
      for (let i = 0; i < STILLS; i++) {
        await at(frameAt(i, STILLS, duration));
        frames.push(await toB64(draw(el, sw, sh, 512), 0.7));
        onProgress?.((2 + SPRITE_FRAMES + i) / total);
      }
      return { duration, width: sw, height: sh, thumb, sprite: await toB64(strip, 0.7), frames };
    } catch (e) {
      if (signal?.aborted) throw e;
      return { frames: [] }; // a format this window doesn't decode (MKV, some camera files): listed by name and size
    } finally {
      el.removeAttribute("src");
      el.load();
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    return { frames: [] };
  } finally {
    if (file instanceof File) URL.revokeObjectURL(url);
  }
}

/** The Mac app's own id on this server, when it is paired, so the server knows which Mac holds the file. */
export const deviceHere = async () => ((await thisMacBridge()?.postMessage("state").catch(() => null))?.device ?? undefined);

/**
 * Indexes `file` (at `path` on this Mac) into `libraryId`: { assetId } or { duplicateOf }. Nothing of the video is sent.
 * `blur`: the library has Blur faces on: the whole file's SHA-256 goes with it (the key its blurred render links on) and
 * no card picture or strip (the server keeps none of a clip not blurred). `asFilmed`: the person unticked Blur faces, so
 * the file's blur answer is no (contracts Blur). `askBlur`: Blur faces ticked for this import where the library doesn't blur:
 * its answer is yes.
 */
export async function indexOnMac(
  libraryId: string,
  file: File | MacFile,
  path: string,
  collectionId?: string,
  signal?: AbortSignal,
  blur = false,
  asFilmed = false,
  askBlur = false,
  proxy?: "yes" | "no",
  workspace?: string,
  upload?: "no",
  onProgress?: (fraction: number, thumbDataUrl?: string) => void,
): Promise<{ assetId?: string; duplicateOf?: string; filed?: true; duplicate?: true }> {
  const needsBlur = blur && kindOf(file.name) !== "audio";
  const [quick, read, device, sha256] = await Promise.all([
    file instanceof File ? quickPrint(file) : file.quick,
    readIndex(file, signal, path, onProgress),
    deviceHere(),
    needsBlur ? importHash([path]).then((h) => h[path]) : undefined,
  ]);
  signal?.throwIfAborted();
  const r = await fetch(`/api/library/${libraryId}/on-mac`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(workspace ? { "X-CT-Workspace": workspace } : {}) },
    body: JSON.stringify({ name: file.name, path, size: file.size, quick, device, collectionId, ...read, ...(file instanceof File ? { modified: file.lastModified } : {}), ...(sha256 ? { sha256 } : {}), ...(asFilmed ? { blur: false } : askBlur ? { blur: true } : {}), ...(proxy ? { proxy } : {}), ...(upload ? { upload } : {}) }),
    signal,
  });
  const body = (await r.json().catch(() => ({}))) as { assetId?: string; duplicateOf?: string; filed?: true; duplicate?: true; error?: string; code?: string };
  if (!r.ok) throw Object.assign(new Error(body.error ?? "Could not add the file"), { code: body.code });
  return body;
}

/**
 * A file on this Mac into `libraryId` as the upload setting `upload` says: read in place with nothing sent ("none"), or
 * this Mac sends its proxy, and the file too for "all" (the server's send job). { assetId } or { duplicateOf }.
 */
export async function addFromMac(libraryId: string, file: File | MacFile, path: string, collectionId: string | undefined, upload: LibraryUpload, blur = false, asFilmed = false, workspace?: string): Promise<{ assetId?: string; duplicateOf?: string }> {
  const skipSend = (!hostsOriginals(upload) && kindOf(file.name) === "image") || RAW_FILE.test(file.name);
  const fromDevice = !skipSend && (hostsOriginals(upload) || hostsProxies(upload)) ? await deviceHere() : undefined;
  if (fromDevice) {
    const r = await fetch(`/api/library/${libraryId}/uploads`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(workspace ? { "X-CT-Workspace": workspace } : {}) },
      body: JSON.stringify({ filename: file.name, size: file.size, collectionId, fromPath: path, fromDevice, quick: file instanceof File ? await quickPrint(file) : file.quick, send: true, ...(asFilmed ? { blur: false } : {}) }),
    });
    const body = (await r.json().catch(() => ({}))) as { id?: string; sent?: true; assetId?: string; duplicateOf?: string; error?: string };
    if (!r.ok) throw new Error(body.error ?? "Could not add the file");
    if (body.sent || body.duplicateOf) return body;
    // ponytail: this Mac can't send it (an older Mac app): read in place, nothing sent; the byte upload needs the File
    if (body.id) void fetch(`/api/library/uploads/${body.id}`, { method: "DELETE", ...(workspace ? { headers: { "X-CT-Workspace": workspace } } : {}) }).catch(() => {});
  }
  return indexOnMac(libraryId, file, path, collectionId, undefined, blur, asFilmed, false, undefined, workspace);
}

/**
 * Where each file of a Finder drop is on this Mac. `items` are the drop's own paths (the Mac app's, droppedOnMac); a file
 * read from inside a dropped folder has its place in the drop ("FOOTAGE/a.mp4"), joined to that folder's parent. A
 * loose file is the one dropped item of its name. A name dropped twice is left out (no guess). `known`: paths known already.
 */
export function pathsInDrop(files: File[], items: { path: string; folder: boolean }[], known = new Map<File, string>()): Map<File, string> {
  const nfc = (s: string) => s.normalize("NFC");
  const out = new Map(known);
  for (const f of files) {
    if (out.has(f)) continue;
    const rel = nfc(f.webkitRelativePath || "");
    const top = rel.split("/")[0];
    if (!rel.includes("/")) {
      // a loose file: the one dropped item of its name
      const same = items.filter((x) => !x.folder && nfc(x.path.split("/").pop() ?? "") === nfc(f.name));
      if (same.length === 1) out.set(f, same[0]!.path);
      continue;
    }
    const same = items.filter((x) => x.folder && nfc(x.path.replace(/\/+$/, "").split("/").pop() ?? "") === top);
    if (same.length !== 1) continue;
    const parent = same[0]!.path.replace(/\/+$/, "").split("/").slice(0, -1).join("/");
    out.set(f, `${parent}/${rel}`);
  }
  return out;
}

/**
 * This library's photos with no thumbnail whose file this Mac has get one now, made here (pictureIndex through the Mac's
 * own decode), with no re-import (11-19: photos indexed before the Mac could make HEIC pictures came in grey). Run by
 * Look for new files and once when the Library opens in the Mac app. Resolves to how many got a picture.
 */
export async function repairPictures(libraryId: string, signal?: AbortSignal): Promise<number> {
  const device = await deviceHere();
  if (!device) return 0;
  let filled = 0;
  // pages of 500, each after the last one asked (a picture that can't be made here is passed over), to the end of the list
  for (let after = ""; ; ) {
    const r = await fetch(`/api/library/${libraryId}/no-picture?device=${encodeURIComponent(device)}&after=${encodeURIComponent(after)}`).catch(() => null);
    if (!r?.ok) break;
    const { versions } = (await r.json()) as { versions: { versionId: string; path: string }[] };
    if (!versions.length) break;
    // a server that ignores `after` (older than this page) hands back the same page: stop, never loop on it
    const next = versions[versions.length - 1].versionId;
    if (next === after) break;
    after = next;
    let landed = 0;
    for (const v of versions) {
      signal?.throwIfAborted();
      // the window's own decode first (it reads any file the player can), the Mac's for HEIC and RAW
      const { thumb } = await readIndex({ url: macMediaUrl(v.path), name: v.path.split("/").pop() ?? "", size: 0, quick: "" }, signal, v.path);
      if (!thumb) continue;
      const put = await fetch(`/api/library/${libraryId}/versions/${v.versionId}/thumb`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ thumb }) }).catch(() => null);
      if (put?.ok) landed++;
    }
    filled += landed;
  }
  return filled;
}

/**
 * Videos whose old 16:9 strip isn't their shape (an upright clip's), made again here from the file on this Mac with the
 * same read as an index (readIndex) and handed in: the card shows the old strip until the new one lands. A video with no
 * strip or card picture at all (a blurred copy that became its clip's version) gets both. Asks again while a page lands
 * something, so hundreds settle in one pass. Returns how many.
 */
export async function repairStrips(libraryId: string, signal?: AbortSignal): Promise<number> {
  const device = await deviceHere();
  if (!device) return 0;
  const put = (versionId: string, kind: "sprite" | "thumb", b64: string) =>
    fetch(`/api/library/${libraryId}/versions/${versionId}/${kind}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ [kind]: b64 }) }).then((r) => r.ok, () => false);
  let made = 0;
  // pages of 50, each after the last one asked: a file not readable here (its disk not connected) never stops the rest
  for (let after = ""; ; ) {
    const r = await fetch(`/api/library/${libraryId}/stray-strips?device=${encodeURIComponent(device)}&after=${encodeURIComponent(after)}`).catch(() => null);
    if (!r?.ok) break;
    const { versions } = (await r.json()) as { versions: { versionId: string; path: string; thumb?: true }[] };
    if (!versions.length) break;
    // a server that ignores `after` (older than this page) hands back the same page: stop, never loop on it
    const next = versions[versions.length - 1].versionId;
    if (next === after) break;
    after = next;
    let landed = 0;
    for (const v of versions) {
      signal?.throwIfAborted();
      const { sprite, thumb } = await readIndex({ url: macMediaUrl(v.path), name: v.path.split("/").pop() ?? "", size: 0, quick: "" }, signal, v.path);
      const strip = !!sprite && (await put(v.versionId, "sprite", sprite));
      const card = !v.thumb || (!!thumb && (await put(v.versionId, "thumb", thumb)));
      // counted only when it leaves the list, so the next page is new work
      if (strip && card) landed++;
    }
    made += landed;
  }
  return made;
}
