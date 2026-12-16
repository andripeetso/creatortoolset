import { listenForMotion, motionReply, motionRequest } from "./lib/designer-motion";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Hono, type Context } from "hono";
import { completeFrame, designerDocument, mp4Length } from "./lib/designer-document";
import { changedItems, editHistory, editNote, nativeItems, pageItems } from "./lib/designer-edits";
import { mayChange, mayUse, type SessionUser } from "./users";
import { PIECE_KINDS, type PieceKind } from "../contracts/library";
import { DESIGN_SOURCES, DESIGN_VIEWING, inDesignWorkspace, LOOK_LISTED } from "./lib/design-guidance";
import { sendFile } from "./lib/send-file";
import { designName, framesReady, DESIGN_ADJUST, DESIGN_BLENDS, DESIGN_HEADS, DESIGN_FORMATS, DESIGN_GAP, DESIGN_PINS_X, DESIGN_PINS_Y, DESIGN_LIMITS, DESIGN_SAFE, DESIGN_SHAPES, DESIGN_TEXT_ROLES, formatOf, NB3_ASPECT_RATIOS, PICTURE_SIDE_MAX, type Design, type DesignAnswer, type DesignFont, type DesignListed, type DesignPage, type DesignSummary, type DesignTextRole, type Layer, type LayeredSvgParts, type Nb3AspectRatio, type Nb3GenSize, type Nb3UpscaleSize, type PictureEditAnswer, type PictureGenerateAnswer, type PictureUpscaleAnswer, type SplitAnswer, type TextLayer } from "../contracts/design";
import { CUTOUT_KIND, SPLIT_KIND } from "../contracts/devices";
import { DESIGN_FONTS, weightsOf } from "../src/lib/design/fonts";
import { fillRow, fitContents, placeLayers, sizedCopy, type Placed } from "../src/lib/design/resize";
import { carrySettled, flows, settleAt, settledBoxes } from "../src/lib/design/layout";
import { retext } from "../src/lib/design/runs";
import { everyLayer, idsBefore, layerIn, layerOut, takeId, unwrap, type IdsBefore } from "../src/lib/design/tree";
import { asInstances, componentCheck, overridesAsKept, syncInstances, usesComponents } from "../src/lib/design/components";
import type { AuthVars } from "./auth";
import type { AnimationStyle } from "../contracts/editor-styles";
import { animationStyles, carouselApp, carouselStyles } from "./editor/animation-styles";
import { stylePictures } from "./editor/cards/step";
import { sourcesWorkspace } from "./editor/store";
import { frameAt, FRAME_SOON, pictureInto, whenFramed } from "./lib/clip-frame";
import { canTakeTask, dropQueuedTasks, localInput, taskFor, taskWaitLine } from "./work/tasks";
import { cutOut, cutoutMissing, NoMac, splitPicture } from "./lib/cutouts";
import { cleanPages, cleanStyles, coverPage, inWords, isDecorativeChrome, plainPages, slideWords, withFrames } from "./lib/design-check";
import { STYLE_KINDS, styled } from "../src/lib/design/styles";
import { pagePictures, viewingCopy, type DesignPagesInput, type Look as PageLook } from "./lib/design-picture";
import { cutOutWithGemini, decomposeWithGemini, editPicture, GeminiKeyError, generateLayeredSvgPicture, generatePicture, hasGeminiKey, imageMime, NanoBananaError, upscaleWithGemini, type RawImage } from "./lib/nano-banana";
import { smallJpeg } from "./lib/small-jpeg";
import { FontError, fontFaces } from "./lib/font-file";
import { env, serverKind } from "./lib/env";
import { devicesForActor, isOnline } from "./lib/devices";
import { pathOn, type PlaceRow } from "./library/mac-look";
import { pluginLooks } from "./lib/plugin";
import { PICTURE_EXT, parsePictureUpload } from "./lib/workshop/pictures";
import { ensureLibrary } from "./library/access";
import { blobs, libraryDb } from "./library/db";
import { addToFinals, belowHd, checkFinalsPiece, createFinalsPiece, linkFinalsPiece, notifyFinalsChanged } from "./library/finals";
import { KEEP_PRIVATE } from "./lib/workshop/prompt";
import { ownedProjects, resolveProjectId } from "./lib/workshop/workspace";
import { currentWorkspaceId, inCurrentWorkspace } from "./lib/workspace-scope";
import { ownedSession, readDoc, withWorkshopSession } from "./workshop";

/**
 * Designs (contracts/design.ts): a canvas of frames, each a picture made of layers, that the person's AI designs and
 * the person changes by hand. One JSON file a design, $DATA_DIR/designs/<owner>/<id>.json, with its pictures beside
 * it in <id>/. The app itself asks no AI anything here: the person's AI designs through the assistant's tools
 * (api/mcp-tools/designs.ts), which read a design as an AI needs it and write frames and single layers back. Every
 * value it writes is checked (api/lib/design-check.ts), and a frame that draws a Workshop carousel slide keeps that
 * slide's words: a text layer that says anything else is left out.
 */

const USER = /^[a-zA-Z0-9._-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PICTURE = /^[a-z0-9]{8}\.(jpg|png|webp)$/;
const TYPE: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
/** How many frames an AI is shown at once. */
const LOOK_FRAMES = 6;
/** A look's pictures handed to an AI that asks for it: the ones the person made and liked first. And how many it gets of the person's one look when it asked for none. */
const LOOK_PICTURES = 8;
const LOOK_UNASKED = 4;
/** The longest side of a look's picture as an AI is shown it, when it is not already a small still. */
const LOOK_SIDE = 768;
/** How much of a look's own words an AI is given: in the list of looks a start; of the look it designs in, all of them (a studio's guide runs to a few pages: what they like and hate is rarely in its first lines). */
const LOOK_BRIEF = 6000;

const dirOf = (owner: string) => path.join(env.dataDir, "designs", owner);
const fileOf = (owner: string, id: string) => path.join(dirOf(owner), `${id}.json`);
const picturesOf = (owner: string, id: string) => path.join(dirOf(owner), id);

/* ---- the person's own fonts: $DATA_DIR/designs/<owner>/.fonts/<id>.ttf|otf, and index.json beside them ---- */

interface KeptFont extends DesignFont {
  ext: "ttf" | "otf";
  at: number;
}
const FONT_ID = /^[0-9a-f]{16}$/;
/** A layer's id as design-check keeps it. */
const LAYER_ID = /^[a-z0-9-]{1,24}$/;
const fontsDir = (owner: string) => path.join(dirOf(owner), ".fonts");
const fontFile = (owner: string, f: Pick<KeptFont, "id" | "ext">) => path.join(fontsDir(owner), `${f.id}.${f.ext}`);

/**
 * The person's own fonts, oldest first. None added yet: none. A list that is there and cannot be read is an error,
 * never "none": a caller that took it for none would offer an AI no font of theirs and tell the page they are gone.
 */
async function fontsOf(owner: string): Promise<KeptFont[]> {
  let text: string;
  try {
    text = await readFile(path.join(fontsDir(owner), "index.json"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const list: unknown = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error(`The fonts list of ${owner} is not a list`);
  return (list as KeptFont[]).filter((f) => f && FONT_ID.test(f.id) && typeof f.family === "string" && (f.ext === "ttf" || f.ext === "otf"));
}

const keepFonts = (owner: string, list: KeptFont[]): Promise<void> => whole(path.join(fontsDir(owner), "index.json"), JSON.stringify(list));

// one change to a person's fonts at a time: two files added at once would each write the list without the other's
const fontTurn = new Map<string, Promise<unknown>>();
function inTurn<T>(owner: string, run: () => Promise<T>): Promise<T> {
  const mine = (fontTurn.get(owner) ?? Promise.resolve()).then(run, run);
  const tail = mine.catch(() => {});
  fontTurn.set(owner, tail);
  // nothing waiting after it: its key goes (one a design id, made up or not, never stays)
  void tail.then(() => fontTurn.get(owner) === tail && fontTurn.delete(owner));
  return mine;
}
/** How many keys have something running or waiting (none once all is done). */
export const designTurnsWaiting = () => fontTurn.size;

/**
 * The fonts a design's words may be set in beside the app's own: the person's own, and the ones its words are set in
 * already. So a font that was taken away stays named in the layers that use it (and is drawn again once it is back),
 * while a name an AI makes up is still turned into a face that is there.
 */
async function fontsFor(d: Design): Promise<string[]> {
  return [...new Set([...(await fontsOf(d.owner)).map((f) => f.family), ...d.pages.flatMap((p) => everyLayer(p.layers).flatMap((l) => (l.type === "text" ? [l.font] : [])))])];
}

/** A design as it is kept, every frame with its place and size (one saved before frames had them gets them in a row). */
async function read(owner: string, id: string): Promise<Design | null> {
  if (!USER.test(owner) || !UUID.test(id)) return null;
  try {
    const d = JSON.parse(await readFile(fileOf(owner, id), "utf8")) as Design;
    return { ...d, pages: withFrames(d.pages, d.width, d.height) };
  } catch {
    return null;
  }
}

/** A design kept. `by`: the window whose save this is (its PUT): kept as its writer; any other write has none. */
async function save(given: Design, by?: { by: string; n?: number }): Promise<Design> {
  const { writer: _w, writerFrom, writerN: _n, ...rest } = given;
  const d: Design = by ? { ...rest, writer: by.by, ...(writerFrom !== undefined ? { writerFrom } : {}), ...(by.n !== undefined ? { writerN: by.n } : {}) } : rest;
  await whole(fileOf(d.owner, d.id), JSON.stringify(d));
  return d;
}

/** Only the count and first metadata write need to wait for other creations on this account. */
function saveNew(d: Design) {
  return inTurn(`designs:${d.owner}`, async () => {
    const files = await readdir(dirOf(d.owner)).catch((e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    if (files.filter((name) => name.endsWith(".json")).length >= DESIGN_LIMITS.designs)
      throw new DesignError(`An account holds up to ${DESIGN_LIMITS.designs} designs: delete one first`);
    return save(d);
  });
}

/**
 * A design's instances made from their mains as a write leaves them (src/lib/design/components.ts): what the write
 * changed on an instance's own layers kept as its overrides, a loop or an instance of no main mended and said (`notes`),
 * and each frame whose instances were made again checked as any frame is, so an override is held to what a layer may be.
 * `ai`: an AI's write, its words laid out by their guessed widths (a window's are laid out by the browser).
 */
async function settle(d: Design, was: readonly DesignPage[], notes?: string[], ai = false, renamed = notes, guess = ai): Promise<Design> {
  // every frame with its styles' values: a style this write changed reaches the frames it did not touch (and a style
  // taken away leaves its values on them)
  const restyled = styled(d.pages, d.styles);
  if (!usesComponents(restyled) && restyled === d.pages) return d;
  let synced = restyled;
  if (usesComponents(restyled)) {
    const checked = componentCheck(restyled, DESIGN_LIMITS.components);
    notes?.push(...checked.notes);
    // a second main of a key given one of its own: nothing is lost, so said apart from what was left out (`renamed`)
    synced = syncInstances(checked.pages, was, (n) => renamed?.push(n));
  }
  const changed = synced.filter((p, i) => p !== d.pages[i]);
  if (!changed.length) return d;
  // (checked again: an AI's words laid out again with a text style's size)
  const again = cleanPages(changed, { w: d.width, h: d.height, pictures: d.pictures, fonts: await fontsFor(d), styles: d.styles, before: beforeIn(was), ...(guess ? {} : { measure: null }), ...(ai ? {} : { own: true }) });
  notes?.push(...again.notes);
  const kept = new Map(overridesAsKept(again.pages).map((p) => [p.id, p]));
  // a frame the check took away (a loose piece left empty) is gone, never kept unchecked
  return { ...d, pages: synced.flatMap((p) => (!changed.includes(p) ? [p] : kept.has(p.id) ? [kept.get(p.id)!] : [])) };
}

/** A design with these styles (none: the field goes). */
const withStyles = (d: Design, styles: Design["styles"]): Design => {
  const { styles: _s, ...rest } = d;
  return styles && STYLE_KINDS.some((k) => styles[k]) ? { ...rest, styles } : rest;
};

/**
 * An AI's change of a design's styles (`styles` of POST /pages): of each kind, each style by its id given whole or in
 * part (the fields it gives over the ones it has), or null to take it away (what names it keeps its values). Checked
 * as a window's are (cleanStyles).
 */
function stylesFor(had: Design["styles"], given: unknown, fonts: readonly string[]): { styles: Design["styles"]; notes: string[]; changed: boolean; before?: Design["styles"] } {
  const g = raw(given);
  if (!g) return { styles: had, notes: ['"styles" is an object of colors, text and effects, each by a style\'s id: left out'], changed: false };
  const next: Record<string, Record<string, unknown>> = {};
  for (const kind of STYLE_KINDS) {
    const list: Record<string, unknown> = { ...(had?.[kind] ?? {}) };
    for (const [id, v] of Object.entries(raw(g[kind]) ?? {})) {
      if (v === null) delete list[id];
      else list[id] = raw(v) && raw(list[id]) ? { ...raw(list[id]), ...raw(v) } : v;
    }
    next[kind] = list;
  }
  const out = cleanStyles(next, fonts);
  // a style it had that a patch made into one that cannot be (a colour that is none, a name taken away) stays as it was
  for (const kind of STYLE_KINDS)
    for (const [id, was] of Object.entries(had?.[kind] ?? {}))
      if (!Object.hasOwn(out.styles[kind] ?? {}, id) && raw(g[kind])?.[id] !== null) {
        out.styles[kind] = { ...(out.styles[kind] ?? {}), [id]: was } as never;
        out.notes.push(`styles.${kind}.${id}: kept as it was`);
      }
  const styles = STYLE_KINDS.some((k) => out.styles[k]) ? out.styles : undefined;
  return { styles, notes: out.notes, changed: JSON.stringify(styles ?? {}) !== JSON.stringify(had ?? {}), before: had };
}

/** The styles a new design of a brand project starts with: the project's design (of this account) changed last that has any. */
async function projectStyles(owner: string, project: string): Promise<Design["styles"]> {
  const names = (await readdir(dirOf(owner)).catch(() => [] as string[])).filter((n) => n.endsWith(".json"));
  const all = (await Promise.all(names.map((n) => read(owner, n.slice(0, -5))))).filter((x): x is Design => !!x && x.project === project && !!x.styles);
  return all.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.styles;
}

/** What each frame of a design had (tree.ts IdsBefore), by its id: what a write may not give again. */
const beforeIn = (pages: readonly DesignPage[]) => {
  const of = new Map(pages.map((p) => [p.id, p]));
  const memo = new Map<string, IdsBefore | undefined>();
  return (id: string) => (memo.has(id) ? memo.get(id) : memo.set(id, idsBefore(of.get(id))).get(id));
};

/** When a design is changed now: always after its last change, so a window can tell that it has not seen this one (`since`, on a save). */
const stamp = (d: Design): number => Math.max(Date.now(), d.updatedAt + 1);

const summaryOf = (d: Design): DesignSummary => ({ id: d.id, name: d.name, kind: d.kind, format: d.format, width: d.width, height: d.height, pages: d.native ? d.native.frames.length : d.pages.filter((p) => !p.loose).length, ...(d.from ? { from: d.from } : {}), ...(d.project ? { project: d.project } : {}), ...(d.native ? { native: d.native } : {}), updatedAt: d.updatedAt });

/**
 * The designs as the lists show them: each with what it was made from (the Workshop piece's title, the library
 * video's) and its brand project's name, as they are now. A piece's design is in the project its script is in now.
 * The list never fails over a connection: a session that was deleted, a piece that cannot be read and a video that
 * is no longer the person's to read are left out, and the design is listed without them.
 * ponytail: one piece file read for every design made from a piece, at every list; kept by the file's change time
 * when someone has hundreds of them.
 */
async function listed(user: AuthVars["user"], all: readonly Design[]): Promise<DesignListed[]> {
  const projects = new Map((await ownedProjects(user.username).catch(() => [])).map((p) => [p.id, p.name]));
  // a session is read once, however many of its pieces have a design
  const sessions = new Map<string, ReturnType<typeof ownedSession>>();
  const sessionOf = (id: string) => sessions.get(id) ?? sessions.set(id, ownedSession(id, user).catch(() => null)).get(id)!;
  return Promise.all(
    all.map(async (d): Promise<DesignListed> => {
      let madeFrom: string | undefined;
      let project = d.project;
      if (d.from && "session" in d.from) {
        const meta = await sessionOf(d.from.session);
        const piece = meta ? await readDoc(meta.id, d.from.doc).catch(() => null) : null;
        madeFrom = piece?.title || undefined;
        project = meta?.projectId ?? project;
      } else if (d.from) {
        try {
          if (sourcesWorkspace(d.owner, [d.from.version])) madeFrom = (libraryDb().prepare("SELECT a.title FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(d.from.version) as { title?: string } | undefined)?.title || undefined;
        } catch {
          // the library cannot be read right now: the design is listed without its video's name
        }
      }
      const projectName = project ? projects.get(project) : undefined;
      return { ...summaryOf(d), ...(project && projectName ? { project } : {}), ...(madeFrom ? { madeFrom } : {}), ...(projectName ? { projectName } : {}) };
    }),
  );
}

type PictureOrigin = NonNullable<Design["pictureOrigins"]>[string];
const editedOrigin = (d: Design, id: string) => d.pictureOrigins?.[id] === "generated" ? "generated" : "ai-edited";
const originWords: Record<PictureOrigin, string> = {
  generated: "AI-generated artwork",
  "ai-edited": "AI-edited picture",
  library: "a picture from the Media Library",
  video: "the video's own frame",
};

async function addPicture(d: Design, bytes: Buffer, ext: string, origin?: PictureOrigin, given?: unknown): Promise<string> {
  // the id the window gave it (it shows the picture before it is here), when it is one and not taken
  const id = typeof given === "string" && PICTURE.test(given) && given.endsWith(`.${ext}`) && !d.pictures.includes(given) ? given : `${randomBytes(4).toString("hex")}.${ext}`;
  if (given !== undefined && id !== given) throw new DesignError("That picture id cannot be used");
  await mkdir(picturesOf(d.owner, d.id), { recursive: true });
  await writeFile(path.join(picturesOf(d.owner, d.id), id), bytes);
  d.pictures.push(id);
  if (origin) (d.pictureOrigins ??= {})[id] = origin;
  return id;
}

/** How long an AI's call waits for the computer that cuts a video's moment: with the look after it, under the minute a tool call has. */
const FRAME_WAIT_MS = 15_000;

/** Persisted with the frame job, so a result can be filed even after the original call or server has gone. */
type PictureTarget = { owner: string; design: string; version: string; request: string; revision: string };
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
// Concurrent picture additions are compatible. Changing the canvas while the computer draws invalidates late results.
function canvasRevision(d: Design): string {
  const { updatedAt, pictures, pictureRequests, pictureOrigins, writer, writerFrom, writerN, ...canvas } = d;
  return digest(canvas);
}
const pictureRef = (design: string, request: string) => `design-picture:${design}:${request}`;
const changedPicture = "The design changed before the picture arrived. Read the design and request the picture again if it is still needed.";
const failedPicture = "The computer could not make the picture. Check that the original is connected and readable, then request it again.";

async function attachPicture(target: PictureTarget, bytes: Buffer, ext: string) {
  return inTurn(`design:${target.design}`, async () => {
    const d = await read(target.owner, target.design);
    if (!d || !sourcesWorkspace(target.owner, [target.version])) return;
    const id = d.pictureRequests?.[target.request];
    if (id) return { id, was: d.updatedAt, updatedAt: d.updatedAt };
    if (canvasRevision(d) !== target.revision) return;
    if (d.pictures.length >= DESIGN_LIMITS.pictures) throw new DesignError(`A design holds up to ${DESIGN_LIMITS.pictures} pictures: remove one first`);
    const picture = await addPicture(d, bytes, ext, "library");
    const updatedAt = stamp(d);
    await save({ ...d, pictureRequests: { ...d.pictureRequests, [target.request]: picture }, updatedAt });
    return { id: picture, was: d.updatedAt, updatedAt };
  });
}

whenFramed("design-picture", async (input) => {
  await attachPicture(input.data as PictureTarget, await readFile(input.to), "jpg");
});

type FrameSource = PlaceRow & { title: string };

/** Prefer a connected computer with this original, including a copy it found on a shared drive. */
async function localFrameSource(owner: string, ws: string, row: FrameSource) {
  const { foldersForDevice } = await import("./editor/reach");
  const computers = devicesForActor(owner, ws);
  const available = (d: typeof computers[number]) => Number(isOnline(d.id) && canTakeTask(d, "frame"));
  for (const d of computers.sort((a, b) => available(b) - available(a))) {
    const src = pathOn(d.id, row, foldersForDevice(owner, d));
    if (src) return { paths: { src }, device: d.id };
  }
  return undefined;
}

/** Always use the task's own source checks. A computer-only photo contributes a rendered JPEG, never its original. */
async function libraryFrame(owner: string, ws: string, version: string, row: FrameSource, ms: number | null, waitMs: number, target?: PictureTarget) {
  const local = serverKind() === "mac" ? localInput({ paths: { src: row.source_path ?? row.mac_path } }, "src", owner) : undefined;
  const src = local ?? await blobs.localCopy(row.source_key).catch(() => undefined);
  const computer = src ? undefined : await localFrameSource(owner, ws, row);
  if (!src && !computer) throw new DesignError("The original is missing. Connect its drive or use Find missing files, then request the picture again.", 409);
  const frames = path.join(dirOf(owner), ".frames");
  const key = digest([version, ms]);
  const ref = target ? pictureRef(target.design, target.request) : `design:${owner}:${key}`;
  let got: Awaited<ReturnType<typeof frameAt>>;
  try {
    got = await frameAt(ref, owner, ws, {
      files: { src },
      ...computer,
      atMs: ms ?? 0,
      ...(ms === null ? { still: true, vf: "scale='min(2560,iw)':-2", q: 2 } : {}),
      to: path.join(frames, `${key}.jpg`),
      prune: frames,
      ...(target ? { then: "design-picture", data: target } : {}),
    }, true, waitMs);
  } catch (e) {
    if (e instanceof DesignError) throw e;
    throw new DesignError(failedPicture, 502);
  }
  if ("wait" in got) {
    const message = waitMs && !target
      ? `${got.wait}. No design was created. Continue other work, then retry design_make with the same source. The prepared picture will be reused.`
      : got.wait;
    throw new DesignError(message, 409, { code: "waiting" });
  }
  return got.jpeg;
}

/** A moment of a library video this account may read, copied into the design as a JPEG. */
export async function videoFrame(owner: string, version: string, t: number, waitMs = 0, target?: PictureTarget): Promise<{ frame: Buffer; title: string }> {
  const ws = sourcesWorkspace(owner, [version]);
  if (!ws) throw new DesignError("Not found", 404);
  const row = libraryDb().prepare("SELECT v.id AS version_id, v.source_key, v.source_path, v.mac_path, v.mac_device, v.from_path, v.from_device, a.title FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(version) as FrameSource | undefined;
  if (!row) throw new DesignError("Not found", 404);
  return { frame: await libraryFrame(owner, ws, version, row, Math.round(t * 1000), waitMs, target), title: row.title };
}

function photoExt(mime: string | null, bytes: Buffer): "jpg" | "png" | "webp" | null {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/jpeg" || mime === "image/jpg") return "jpg";
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

/** A library photo this account may read, copied directly into the design without video frame extraction. */
export async function libraryPhoto(owner: string, version: string, waitMs = 0, target?: PictureTarget): Promise<{ bytes: Buffer; ext: "jpg" | "png" | "webp"; title: string }> {
  const ws = sourcesWorkspace(owner, [version]);
  if (!ws) throw new DesignError("Not found", 404);
  const row = libraryDb()
    .prepare("SELECT v.id AS version_id, v.source_key, v.source_path, v.mac_path, v.mac_device, v.from_path, v.from_device, v.mime, a.kind, a.title FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?")
    .get(version) as (FrameSource & { mime: string | null; kind: string }) | undefined;
  if (!row) throw new DesignError("Not found", 404);
  if (row.kind !== "image") throw new DesignError("That library item is not a photo: give t (seconds) to cut a frame from a video");
  let bytes: Buffer;
  try {
    const src = await blobs.localCopy(row.source_key);
    bytes = await readFile(src);
  } catch {
    return { bytes: await libraryFrame(owner, ws, version, row, null, waitMs, target), ext: "jpg", title: row.title };
  }
  if (bytes.length > DESIGN_LIMITS.pictureBytes) throw new DesignError(`That photo is larger than ${Math.round(DESIGN_LIMITS.pictureBytes / 1_000_000)} MB`);
  const ext = photoExt(row.mime, bytes);
  if (!ext) throw new DesignError("Only JPEG, PNG, or WebP library photos can be added to a design");
  return { bytes, ext, title: row.title };
}

/** What cannot be done, as the person (or their AI) reads it; `status` is the answer's. */
export class DesignError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 502 = 400,
    /** more the answer carries beside `error` */
    readonly more?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** A save by a window that had not seen the design's last change: nothing is written, and it is told the design as it is now. */
class Changed extends Error {
  constructor(readonly design: Design) {
    super("The design was changed somewhere else");
  }
}

interface Slide {
  /** the Workshop block's id */
  id: string;
  words: string;
}

/** The blocks of a Workshop piece the caller may see, as words (picture tokens out), with the piece's title. */
async function slidesOf(user: AuthVars["user"], session: string, doc: string): Promise<{ title: string; slides: Slide[]; project?: string }> {
  const meta = await ownedSession(session, user);
  const piece = meta ? await readDoc(meta.id, doc) : null;
  if (!piece) throw new DesignError("Not found", 404);
  if (piece.kind === "notes") throw new DesignError("Notes cannot be turned directly into design frames");
  const slides = piece.blocks.map((b) => ({ id: b.id, words: slideWords(b.text) })).filter((s) => s.words);
  if (!slides.length) throw new DesignError("This piece has no words yet: write its blocks first");
  return { title: piece.title, slides, project: meta!.projectId };
}

// Only the original page editor has a frame limit. The native Designer needs the entire
// piece in Workshop order, including slides that have no matching page yet.
function workshopVersion(slides: Slide[]) {
  return createHash("sha256").update(JSON.stringify(slides)).digest("hex");
}

function workshopSource(slides: Slide[], pages: DesignPage[]) {
  const byBlock = new Map(pages.map((page) => [page.block, page.id]));
  return {
    workshop_version: workshopVersion(slides),
    slides: slides.map(({ id, words }) => ({ id: byBlock.get(id) ?? `s-${id}`, words })),
  };
}

/**
 * The frames with each slide's frame naming its slide. A design made before frames knew their slides is matched by
 * order, once: the save that follows keeps it, and from then on a frame is its slide's wherever it is moved to.
 */
const matched = (pages: DesignPage[], slides: readonly Slide[]): DesignPage[] => (pages.some((p) => p.block) ? pages : pages.map((p, k) => (slides[k] && !p.loose ? { ...p, block: slides[k]!.id } : p)));

/**
 * The layers lying on the canvas outside every frame, as an AI sees them: one list, in the canvas's own pixels, each
 * with an id of its own among them (the same at every read). `home`: the loose piece it lies in, `real`: its id there.
 */
export function canvasLayers(pages: readonly DesignPage[]): { home: string; real: string; layer: Layer }[] {
  const taken = new Set<string>();
  return pages
    .filter((p) => p.loose)
    .flatMap((p) =>
      p.layers.map((l) => {
        let id = l.id;
        for (let n = 1; taken.has(id); n++) id = `c${n}`;
        taken.add(id);
        return { home: p.id, real: l.id, layer: { ...l, id, x: l.x + (p.x ?? 0), y: l.y + (p.y ?? 0) } };
      }),
    );
}

const pieceOf = (d: Design): { session: string; doc: string } | null => (d.from && "session" in d.from ? d.from : null);

/* ---- an AI that designs (the assistant, a connected AI) ---- */

/** How layers are written: what an AI that reads a design is told (GET /:id/pages). */
export const DESIGN_LAYERS = `Every layer has "x", "y", "w", "h" in pixels from its frame's top left corner, and may have "rotate" (degrees about its middle), "flipX" and "flipY" (mirrored), "opacity" (0 to 1), "effects" (a list, bottom first; "hidden":true keeps one without drawing it): {"type":"shadow","color":"#rrggbb","opacity":0.35,"blur":24,"x":0,"y":8,"spread":0} falls under it ("spread" in pixels grows it, below 0 shrinks it; several make depth: a long soft one at low opacity over a tight dark one; "blur":0 with a "spread" and an offset is a hard sticker shadow), {"type":"inner-shadow",…the same} lies inside its edges (a pressed button, an inset), {"type":"blur","blur":24} draws it soft (pixels, up to 200: a glow, a haze, a cloud, something out of focus), {"type":"progressive-blur","blur":40,"from":0.5,"to":1,"angle":90} leaves it sharp up to "from" and fully blurred from "to" (parts of its box along the angle: 90 is top to bottom), its edges kept (a photo going soft where words sit), {"type":"background-blur","blur":30} blurs what lies under it, inside its shape (frosted glass: a light or dark shape at opacity 0.2 to 0.5 over a photo, words on it), {"type":"noise","amount":12,"size":2} grain on the layer itself (1 to 100, grains "size" pixels across). With "effects" given, the old "shadow" ({"color":"#rrggbb","opacity":0.35,"blur":24,"x":0,"y":8}) and "blur" (pixels, up to 200) of a layer are not read: they still work alone. "name" (what it is, in a word or two, like "Sun" or "Left palm": the user reads it in their list of layers, so name every layer), "group" (an older way to tie layers together by a shared name, still read; put what belongs together in a group layer instead, below) "blend" (how it mixes with what is under it: ${DESIGN_BLENDS.join(", ")}) and "pin" (how it follows the frame's edges when the frame changes size: {"x":"${DESIGN_PINS_X.join("|")}","y":"${DESIGN_PINS_Y.join("|")}"}; "both" keeps it at both edges, so it stretches; "scale" keeps its share of the frame; a layer without a pin stays where it is when the frame grows, and keeps its share of the frame in a copy of another size: pin a handle in a corner, a footer to the bottom, a background to both). A layer with "reference":true is something to design over (a video's frame under its titles): the user sees it on their canvas, and it is in no PNG, no picture you are shown and no video; design the other layers over it, leave it as it is, and set it only on what is there to design over. Layers are drawn in order, a later one over an earlier one, and are cut at the frame's edges. A "gradient" ({"to":"#rrggbb","angle":90}) on a text, a shape or a frame runs from its own colour to "to": angle 0 is left to right, 90 top to bottom; with "kind":"radial" it runs from the middle out to the corners (a spotlight), and "via":"#rrggbb" is a colour it passes through half-way. Colours are "#rrggbb", or "#rrggbbaa" where the last two digits say how solid it is ("#00000099" is a 60 % black scrim). For more than one fill or line, a text, a shape, a path or a frame takes "fills" in place of its colour and "gradient", and a text, a shape, a path, a picture or a frame takes "strokes" in place of "stroke" (a text's in place of "outline"), each a list drawn bottom first: a fill is {"type":"solid","color":"#rrggbbaa"}, {"type":"gradient","kind":"linear|radial|angular|diamond","angle":90,"stops":[{"at":0,"color":"#rrggbb"},{"at":0.6,"color":"#rrggbb"},{"at":1,"color":"#rrggbb00"}]} (any number of stops, "at" 0 to 1; angular turns round the middle from "angle", diamond and radial run from the middle out to the corners) or {"type":"image","picture":"<id>","mode":"fill|fit|crop|tile","crop":{"x":0.1,"y":0,"w":0.5,"h":0.5},"scale":0.25} (a picture under "pictures" inside a shape or the letters of a text; "crop" is the part of the picture shown, in parts of it; "scale" is one tile's width as a part of the layer's); a stroke is a "stroke" as below, also with "cap":"butt|round|square", "join":"miter|round|bevel", "sides":[top,right,bottom,left] (widths a side, on a rect, a picture or a frame: [0,0,6,0] is a bar under it), and on an open path "start"/"end":"${DESIGN_HEADS.join("|")}" (an arrow line). Every fill and stroke may have "opacity" (0 to 1), "blend" and "hidden":true. A frame with "fills":[] is see-through: its PNG keeps only its layers (a title laid over a video; a JPG of it is white there). A double outline (sticker letters) is two strokes, the wider under the narrower. A rect or a picture may have "smooth" (0 to 1): its rounded corners run softly into the sides. The kinds:
- {"type":"text","text":"…","font":"…","size":64,"color":"#rrggbb","align":"left|center|right","valign":"top|middle|bottom","lineHeight":1.15,"spacing":0,"upper":false,"outline":{"color":"#rrggbb","width":8},"gradient":{…}}: "spacing" is pixels between the letters; "fit":"shrink" makes "size" the most, and sets the words at the largest size up to it at which they fit the box (use it whenever you cannot be sure they fit; with a size larger than the box could hold, the words fill the box); "lines":2 does the same and also keeps them to at most that many lines, with no word left alone on a last line (for headlines, titles and any short text that must not end on one word); "balance":true breaks each paragraph's lines about as long as each other (for headlines); "marks":[{"words":"the floor","color":"#f2b63c"}] lays a highlighter stroke behind those words of the layer, wherever they wrap (leave "words" out for a stroke behind every line), so never place a box behind words yourself. A stroke is flat ink with square ends and no shadow; with "low":true it sits low, over the small letters and a little under the line with the tall letters standing out of it, the way a marker is drawn through a line; the words wrap inside w, and "\\n" starts a new line (which still wraps when it is too long for w); size is the font size in pixels. "font" is one of "fonts": each is a bold or display face for headlines, except "Poppins Regular" (longer text), "DM Serif Display" (a serif) and "Caveat" (handwriting). "weight" (100–900) sets it in another weight of its family: the ones it has are in "weights" (a font not there has only its own). "italic":true slants it, "underline":true and "strike":true draw a line under or through it, "case":"upper|lower|title|small" sets the letters' case (small: small capitals). "runs" sets part of the words apart without another layer: [{"words":"€49","strike":true,"color":"#888888"},{"start":0,"end":4,"weight":800,"size":120}], each with "words" (every place that phrase is in the text) or "start"/"end" (letters of "text", the end not included), and any of "font", "weight", "italic", "size", "color", "underline", "strike", "spacing"; what a run leaves out is the layer's. A highlighter's "marks" work across runs.
- {"type":"shape","shape":"${DESIGN_SHAPES.join("|")}","fill":"#rrggbb","gradient":{…},"radius":0,"stroke":{"color":"#rrggbb","width":4,"dash":[12,8],"round":false,"side":"inside|outside"}}: a shape fills its box; "radius" rounds a rect's corners, all by one number or each by [top left, top right, bottom right, bottom left] (a picture's too); a stroke's "dash" is [dash, gap] in pixels ([0, gap] with "round" makes dots), and "side" keeps the line inside or outside the shape's edge (left out: half on each side); a triangle points up and an arrow to the right (turn them with "rotate"; "flipX" points the arrow left); a thin rect is a line.
- {"type":"path","points":[{"x":0,"y":1},{"x":0.5,"y":0,"in":[-0.2,0],"out":[0.2,0]},{"x":1,"y":1}],"closed":false,"fill":"#rrggbb","gradient":{…},"stroke":{…}}: a line from point to point, which the user can reshape point by point. "x" and "y" are parts of the layer's box, from 0 to 1, not pixels (0,0 is the box's top left, 1,1 its bottom right); "in" and "out" are the ends of a point's two curve handles, as offsets from it in the same parts (left out: a corner, straight lines). "closed" joins the last point to the first; leave "fill" out for a line alone. A curve between two points: an "out" on the first and an "in" on the second. A marker arrow: one curved path for its shaft and a short V of three points for its head, with the same "group". For a whole illustration a "drawing" is easier.
- {"type":"image","picture":"<id>","fit":"cover|contain","zoom":1,"focus":{"x":0.5,"y":0.5},"radius":0}: only a picture listed under "pictures" (how one gets there is below). "cover" fills the box and cuts the rest off: "focus" says which part stays (0 = the picture's left or top edge, 1 = its right or bottom), "zoom" (1 to 8) goes closer. Its colours: "adjust":{${DESIGN_ADJUST.map((k) => `"${k}":0`).join(",")}} (each -100 to 100), "duotone":{"dark":"#rrggbb","light":"#rrggbb"} (two colours in place of its own; black and white for a black and white picture), "vignette" (1 to 100 darkens the corners, -1 to -100 lightens them), "grain" (0 to 100), "blur" (pixels; a blurred photo behind words keeps them readable). They are settings of the layer, not a changed picture: 0 or null puts one back.
- {"type":"drawing","svg":"<svg viewBox=\\"0 0 100 100\\">…</svg>"}: an illustration of your own, as SVG shapes only: path, rect, circle, ellipse, line, polyline, polygon and g, and defs with linearGradient, radialGradient, stop, clipPath and mask, with plain attributes. No text, image, link, script, style element or filter.
- {"type":"group","name":"Badge","x":80,"y":1180,"w":360,"h":96,"layers":[…layers…]}: a layer that holds layers, so a badge, a card, a button or a chip is one thing the user picks, moves and resizes whole. Its layers' "x" and "y" are counted from the group's own top left corner (not the frame's), and they turn, mirror and fade with it. A plain group is only what holds them: its box is always the box round its layers, whatever "x", "y", "w", "h" you give. With "box":true it is a box of its own: its own "w" and "h", "fills" (under its layers), "strokes" (over them), "radius", "smooth", "effects" (a shadow falls from the whole box) and "clip":true (its layers cut at its edges and corners); a layer in a box follows its edges by its "pin" when the box changes size. A pill badge: {"type":"group","box":true,"name":"Badge","x":80,"y":80,"w":300,"h":88,"radius":44,"fills":[{"type":"solid","color":"#111111"}],"layers":[{"type":"text","text":"NEW","x":0,"y":0,"w":300,"h":88,"align":"center","valign":"middle",…}]}. A box with "layout" places its layers itself, one after another (their "x" and "y" are worked out: leave them out; the order of "layers" is the order): {"dir":"row|column","gap":16,"pad":24 or [top,right,bottom,left],"align":"start|center|end" (along the flow),"cross":"start|center|end" (across it),"between":true (the room left spread between them, none at the ends),"wrap":true (a row of a fixed width starts a new line when it is full, "lineGap" pixels apart)}; a layer of it with "absolute":true stays where it is, out of the flow (its "x" and "y" are in the box as it is laid out, and with a "pin" it follows the box's edges whenever the box changes size: give it a pin only when it must keep to an edge). Any layer may have "sizing":{"w":"hug|fill","h":"hug|fill"} (absent: the "w" and "h" given are its size; a side that hugs or fills is worked out, so any number given for it, like the 10s below, is only a start): "hug" on a text is the size of its words (hugging its width it never wraps, however long: give a text that may grow long "max":{"w":600} and it wraps there), on a box with a layout the size of its layers and padding; "fill" on a layer of a box with a layout takes the room the others leave along the flow (shared among those that fill) or the whole line across it. "min" and "max" ({"w":…,"h":…}) hold any size. A box that hugs follows its words: to change a button's or a badge's word, change only the text, never the sizes. A pill badge that grows with its word: {"type":"group","box":true,"name":"Badge","x":80,"y":80,"w":10,"h":10,"radius":999,"fills":[{"type":"solid","color":"#111111"}],"layout":{"dir":"row","pad":[14,32,14,32]},"sizing":{"w":"hug","h":"hug"},"layers":[{"type":"text","text":"NEW","sizing":{"w":"hug","h":"hug"},…}]}. A list evenly spaced: {"type":"group","box":true,"name":"Points","x":80,"y":400,"w":920,"h":10,"layout":{"dir":"column","gap":32},"sizing":{"h":"hug"},"layers":[three texts, each "sizing":{"w":"fill","h":"hug"}]}. A plain group with "boolean" makes its layers one shape, drawn in the group's own "fills" and "strokes" (its layers' own colours are not drawn; without fills it takes its bottom layer's): "union" (all of them), "subtract" (the bottom layer less those above it), "intersect" (only where all overlap), "exclude" (only where they do not); its box is the shape's. A ring: {"type":"group","boolean":"subtract","name":"Ring","x":340,"y":300,"w":400,"h":400,"fills":[{"type":"solid","color":"#ff5a36"}],"layers":[{"type":"shape","shape":"ellipse","x":0,"y":0,"w":400,"h":400,"fill":"#000000"},{"type":"shape","shape":"ellipse","x":100,"y":100,"w":200,"h":200,"fill":"#000000"}]}. Any layer with "mask" is a mask: it is not drawn, and the layers above it in its group (or frame), up to the next mask, show only where it is: "alpha" as solid as it is drawn, "vector" its shape whatever its fills, "luminance" where it is light (white shows them whole, black hides them); a blend among them mixes only with what it cuts. Put a mask and what it cuts in a group of their own, the mask first, so it cuts nothing else (in a box with "layout" always: there each layer takes a place in the flow). A photo shown only inside the headline's letters: {"type":"group","name":"Photo in words","layers":[{"type":"text","text":"SUMMER","mask":"alpha","x":60,"y":200,"w":960,"h":260,"size":240,"weight":900,"font":"Anton","color":"#000000","align":"center"},{"type":"image","picture":"<a picture id>","fit":"cover","x":60,"y":200,"w":960,"h":260}]}. Groups go at most ${DESIGN_LIMITS.depth} deep, and a frame holds at most ${DESIGN_LIMITS.layers} layers counting every layer inside its groups. Every layer of a frame, however deep, has an id of its own in that frame.
- Components: a part that repeats on several frames (a handle pill, a slide number, a logo badge, a call to action) is made once as a main component and placed on the other frames as instances, never as copies of its layers: a change to the main (its colour, font, size, words) then reaches every frame at once. A main is a group with "component":"<key>" (letters, digits, "-" and "_", unique in the design), lying on a frame like any layer (on the first slide, say). An instance is {"type":"group","instance":{"of":"<key>"},"x":80,"y":1240} with no "layers": its layers are made from the main (their ids "<instance id>.<main layer id>"), and it is the main's size. What differs from copy to copy is a property: in the main, a text with "bind":{"text":"Number"} (its words), any layer with "bind":{"visible":"Arrow"} (shown or not), an instance inside it with "bind":{"swap":"Icon"} (which main it shows); each instance gives its values in "instance":{"of":"<key>","props":{"Number":"2/5","Arrow":false}} (one left out is as the main has it). A slide-number chip: the main {"type":"group","box":true,"component":"chip","name":"Slide number",…,"layers":[{"type":"text","text":"1/3","bind":{"text":"Number"},…}]} on slide 1, and on slide 2 {"type":"group","instance":{"of":"chip","props":{"Number":"2/3"}},"x":…,"y":…}. To change every copy, change the main or its layers; to change one copy's look, change a layer inside it by its id (changes: {"frame":…,"layer":"<instance id>.<main layer id>","set":{"color":"#ff3366"}}): that is kept as that instance's override while the main changes. A layer inside an instance never moves, resizes or goes away on its own (that follows the main). On an instance, {"set":{"instance":{"props":{"Number":"3/3"}}}} gives it values, {"set":{"instance":{"overrides":null,"props":null}}} takes back its overrides and values, and {"set":{"instance":null}} makes it plain layers that no longer follow. Variants (a Light and a Dark pill, a 4:5 and a 9:16 badge) are mains with the same "set" name and each its own "variant" ({"Theme":"Dark"}): an instance switches with {"set":{"instance":{"of":"<the other main's key>"}}}, keeping its property values and the overrides of layers named alike.`;

const HOW = `A design is a canvas of frames. A frame is one still picture (a carousel slide, a cover, a thumbnail, a post; nothing in it moves, and animation and video are not made here): it has an id, a size (w, h) and layers. The user sees every frame side by side, moves and edits any layer by hand, and exports each frame as a PNG of exactly its size.

${DESIGN_LAYERS}

"looks" are the user's preferences and reference pictures. A "carousel style" describes their slides. An "animation style" describes their video cards. Use the brief and references that fit the request. With one carousel style its brief and examples come with this answer. Get another with design_get and "look" set to its name.

A frame that has "words" draws a slide of the user's carousel: those words are the author's. Place every one of them on that frame, as written: you choose where they go, how big they are and how they are split across text layers, and you never add, drop or change one (to change them, change the piece's slide first). A frame without "words" may say whatever the user asked for or agreed to. ${KEEP_PRIVATE}

STYLES: "styles" are this design's brand colours, type and effects, each by its id: {"colors":{"accent":{"name":"Accent","color":"#ff5500"}},"text":{"headline":{"name":"Headline","font":"Anton","size":120,"weight":700,"lineHeight":1,"spacing":0,"case":"upper"}},"effects":{"card":{"name":"Card shadow","effects":[…effects…]}}}. Use them for every brand colour and every heading, body and caption text: a layer names a colour style where it gives a colour ("colorStyle":"accent" beside "color" on a text, "fill" on a shape or path, "background" on a frame, or inside a solid fill or a stroke: {"type":"solid","color":"#ff5500","colorStyle":"accent"}), a text or a part of one names a text style ("textStyle":"headline": its ${["font", "size", "weight", "italic", "lineHeight", "spacing", "case"].join(", ")} are the style's), and any layer an effect style ("effectStyle":"card"). The style's value is put on the layer, so the colour or font you give beside it does not count; give the layer a value of its own by leaving the style out (a "set" of a colour or effects alone on a layer naming a style does that: it gives the layer that value and takes the style off). A field you set on a styled text stays its own on top of its style ("styleOwn" lists them). Make or change styles with "styles" in a change (each style by its id, given whole or in part; null takes it away and its layers keep its value), in the same call as the layers that name it: {"styles":{"colors":{"accent":{"name":"Accent","color":"#ff5500"},"ink":{"name":"Ink","color":"#111111"}},"text":{"body":{"name":"Body","font":"Inter","size":40}}},"changes":[{"frame":"p1","layer":"l2","set":{"textStyle":"body","colorStyle":"ink"}}]}. To recolour the whole design, change the style once: {"styles":{"colors":{"accent":{"color":"#2255ff"}}}}. Without styles yet, make them first from the brand (its colours and type), then design with them.

To change a design, give either or both of:
- "frames": [{"id":"<frame id>","background":"#rrggbb","gradient":{…},"layers":[…]}]: that frame's layers are replaced whole (leave "layers" out to change only its background, "gradient", "grain", "vignette", "name", "w" or "h"; "grain" (0 to 100) lays a film grain over the whole frame and "vignette" darkens its edges (1 to 100) or lightens them (-1 to -100): a little of both, with soft shadows and a blurred shape or two, is what gives a flat picture depth; light falling across it from one side is a big blurred ellipse of a warm light colour off that side). Without an "id" it is a new frame of any size: give its "w", "h" and "name" (usual sizes: ${DESIGN_FORMATS.map((f) => `${f.name} ${f.w} × ${f.h}`).join(", ")}). It is laid beside the others (the user moves frames, you do not), and the answer names it with its new id; give it "as":"<a name of yours>" and the changes in the same call use that name as its "frame".
- A frame's aids, set like its background (shown to the user on the canvas, never in the PNG): "guides":[{"axis":"x|y","at":<pixels from the frame's left (x: an up-and-down line) or top (y)>}], "grids":[{"kind":"columns|rows","count":4,"gutter":24,"margin":80,"color":"#ff0000"} or {"kind":"grid","size":8,"color":"#ff0000"}] (layout grids) and "safe":[${DESIGN_SAFE.map((z) => `"${z.id}"`).join(",")}] (where platforms cut or cover the frame: ${DESIGN_SAFE.map((z) => `${z.id} = ${z.name.toLowerCase()}`).join(", ")}). Layers the user moves catch on guides and grids. Keep words and faces out of a frame's covered parts; [] takes a list off.
- "changes": for one layer at a time, without sending the rest: {"frame":"<id>","layer":"<layer id>","set":{…the fields to change…}}, {"frame":"<id>","layer":"<layer id>","remove":true}, {"frame":"<id>","layer":"<layer id>","order":"front|back"}, or {"frame":"<id>","add":{…a new layer…},"as":"<a name of yours>"} (on top; with "at":"back", under the others; a later change in the same call names it by "as" as its "layer", and "named" in the answer gives the id a name became when it is another). A layer inside a group is named by its id as any other ("layer" finds it however deep). An "add" with "in":"<group id>" goes into that group, its "x" and "y" then counted from the group's top left corner. {"frame":"<id>","layer":"<layer id>","in":"<group id>"} moves a layer into a group and "in":"frame" out to the frame's own layers, staying where it is on the frame (a "set" in the same change then places it in its new home's pixels). {"frame":"<id>","layer":"<group id>","ungroup":true} takes a group apart: its layers stay where they are on the frame. A plain group left with no layer is gone. The layers already there keep their ids whatever is added, removed or reordered. Whatever a change does not name stays as it is, inside "adjust", "shadow" and the like too: {"set":{"adjust":{"warmth":20}}} leaves the other adjustments, and null takes a field off. A list ("effects", "marks", "points") is replaced whole.
- "canvas" (in this answer when there is any): layers lying on the canvas outside every frame, where the user keeps things aside. Their "x" and "y" are in the canvas's own pixels, as each frame's "x" and "y" are; they are in no PNG and in no picture of a frame you are shown. A change with "frame":"canvas" sets, adds (give "x", "y", "w" and "h"), removes or reorders one of them as on a frame. {"frame":"<a frame's id or canvas>","layer":"<layer id>","to":"<another frame's id or canvas>"} moves that layer there, staying where it is on the canvas (it leaves its group); a "set" in the same change then places it, its "x" and "y" counted from that frame's top left corner (on the canvas: in the canvas's pixels). A frame with "clip":false shows the parts of its layers past its edges on the canvas (never in its PNG); without it they are hidden.
- A change {"frame":"<id>","layer":"<a picture layer's id>","cutout":true} (or {"cutout":{"subject":"the coffee cup"}} to isolate one object) takes the picture's background away. {"set":{"picture":"<its 'uncut' id>","uncut":null}} puts the background back.
- A change {"frame":"<id>","layer":"<a picture layer's id>","edit":{"prompt":"…","hexColors":["#ff5500"],"transparent":false,"references":["<picture id>"]}} edits that picture in place with Nano Banana 3, and {"upscale":"2K|4K|8K"} upscales it.
- "sizes": {"frames":["<frame id>",…],"to":["square","cover",{"name":"Feed","w":1080,"h":1350}]}: a copy of each frame (all of them without "frames") in each size, its layers placed by their pins and words set again to fit (a text with "fit":"shrink" fits itself). "to" takes ${DESIGN_FORMATS.map((f) => `"${f.id}" (${f.w} × ${f.h})`).join(", ")} or any {"w","h"}. The copies go under the frames, a row a size. One call turns a carousel into its feed, story and square sizes.
- "fill": {"frame":"<frame id>","rows":[{"name":"02 Proof","Headline":"…","Badge":{"visible":false}},…],"sizes":[…as in "sizes"…]}: one copy of that frame a row, in a row to its right (with "sizes": one a size, under each other). Each key of a row names layers by their "name" and gives a text's words, or {"text":"…","visible":true|false,"color":"#rrggbb"}; "name" names the copy. Name the layers to fill first.
- "picture": {"version":"<a library asset's version id, as media_search gives it>"} for a library photo, {"version":"<id>","t":<seconds>} for a video moment, {"path":"<a JPEG, PNG or WebP file on the computer you run on>"} (include "generated":true for generated artwork) for a picture you made, cut or cropped yourself there (a frame at its full size, a crop, a composite, a library photo by its local_path), or {"generate":{"prompt":"…","transparent":true,"aspectRatio":"4:5","size":"2K","references":["<picture id>"],"hexColors":["#ff5500"],"svg":false}} to generate a new picture (or transparent cutout / layered graphic) with Nano Banana 3: saved into the design's pictures, and the answer gives its id for an image layer in your next change. The user can also add pictures of their own in the designer.

Changes are made in the order given: "frames", then "changes", then "sizes" and "fill" (which may name a frame made in the same call by its "as"). One that cannot be made is left out and the rest are made: "notes" names each by where it was given ("changes[3]", "frames[0].layers[2]", "sizes.to[1]", "fill.rows"), its frame and layer, and why, so send that one again fixed, never the whole call.

After a read or a change you are shown the frames as they are drawn, and told when words do not fit their box or are cut off at the frame's edge (nothing said: they fit), and the size a text that shrinks is drawn at ("as_drawn"): its own "size" stays the most it may be, so leave it.

${DESIGN_VIEWING} Compare with the user's brief and any references. Watch for clipping, unintended overlaps, weak contrast and awkward crops. ${DESIGN_SOURCES} When the user asks for one change to a frame (a colour, a word, a size, a place), make that change alone with "changes" and keep everything they placed by hand.`;

/**
 * The frames as an AI works on them, and each frame's own words (undefined: it is no slide, and may say anything).
 * A carousel piece's design: its frames, a plain frame for each slide written since (so that slide can be designed
 * too), and for each slide's frame the slide's words as the piece has them now.
 */
async function framesForAi(user: AuthVars["user"], d: Design): Promise<{ pages: DesignPage[]; words: (string | undefined)[]; source?: Slide[]; project?: string }> {
  const piece = pieceOf(d);
  if (!piece) return { pages: d.pages, words: d.pages.map(() => undefined), project: d.project };
  const { slides: source, project } = await slidesOf(user, piece.session, piece.doc);
  const slides = source.slice(0, DESIGN_LIMITS.pages);
  const mine = matched(d.pages, slides);
  const drawn = new Set(mine.map((p) => p.block));
  const fresh = slides.filter((s) => !drawn.has(s.id));
  // a slide written since goes beside the rightmost frame, under an id that is its slide's (the same at every read, so
  // the frame an AI read is the frame it then writes)
  const more = plainPages(fresh.map((s) => s.words), d.width, d.height, fresh.map((s) => s.id)).map((p, k) => ({ ...p, x: undefined, y: undefined, id: `s-${fresh[k]!.id}`.slice(0, 24) }));
  // the layers lying loose beside the frames come after them, and are never cut off by the frames' limit
  const pages = [...withFrames([...mine.filter((p) => !p.loose), ...more], d.width, d.height).slice(0, DESIGN_LIMITS.pages), ...mine.filter((p) => p.loose)];
  const bySlide = new Map(slides.map((s) => [s.id, s.words]));
  return { pages, words: pages.map((p) => (p.block ? bySlide.get(p.block) : undefined)), source, project: project ?? d.project };
}

/** A look as an AI that designs meets it: its name, its brief, how many pictures it has, and those pictures as small JPEGs, the ones made and liked first. */
interface Look {
  id?: string;
  name: string;
  /** a carousel style is made for the Designer; an animation style is how a video's cards look (a plug-in's collections are those too) */
  kind: "carousel style" | "animation style";
  brief: string;
  pictures: number;
  show: (max: number) => Promise<{ jpeg: string; made: boolean }[]>;
}

/**
 * The looks an AI may design in: the account's own carousel styles, its animation styles, then the ones a plug-in
 * keeps (a studio's own collections). A plug-in's look named like one of the account's own is left out.
 * ponytail: a plug-in's pictures are made small at every read that shows them (a few a call); kept by file and
 * change time when that is felt.
 */
async function looksOf(user: AuthVars["user"], owner: string): Promise<Look[]> {
  const ownOf = (list: AnimationStyle[], kind: Look["kind"]) => list.map((s): Look => ({
    id: s.id,
    name: s.name,
    kind,
    brief: s.brief,
    pictures: s.pictures.length,
    show: async (max) => {
      const p = await stylePictures(owner, s, max);
      return p.images.map((i, n) => ({ jpeg: i.jpegBase64, made: n < p.made }));
    },
  }));
  // the carousel styles of the workspace the request works in; animation styles are the account's
  const keep = await inCurrentWorkspace(user);
  const own = [...ownOf(carouselStyles(owner).filter((s) => !keep || keep(s.projectId)), "carousel style"), ...ownOf(animationStyles(owner), "animation style")];
  const theirs = (await pluginLooks(user)).filter((l) => l.name.trim() && !own.some((o) => o.name.toLowerCase() === l.name.toLowerCase()));
  return [
    ...own,
    ...theirs.map((l): Look => ({
      name: l.name,
      kind: "animation style",
      brief: l.brief,
      pictures: l.pictures.length,
      show: async (max) => {
        const out: { jpeg: string; made: boolean }[] = [];
        for (const p of [...l.pictures.filter((x) => x.made), ...l.pictures.filter((x) => !x.made)]) {
          if (out.length >= max) break;
          const jpeg = await smallJpeg(p.file, LOOK_SIDE, owner);
          if (jpeg) out.push({ jpeg, made: p.made });
        }
        return out;
      },
    })),
  ];
}

/** Where an AI finds pictures to design from when the person's carousel styles give none, in order. */
const toAnalyzer = (animated: string[]) =>
  `For visual references, instagram_search with "kind":"carousel" finds saved posts and instagram_post with "pictures":true shows them.${animated.length ? ` Their animation styles (${animated.slice(0, 12).map((n) => `"${n}"`).join(", ")}) are also available via design_get with "look" set to a name.` : ""} The user keeps carousel styles in the Designer (Carousel styles).`;

async function looksForAi(user: AuthVars["user"], owner: string, lookNamed: string | undefined) {
  const looks = await looksOf(user, owner);
  // a carousel style counts with pictures or with words of the person's: its words are read whole
  const carousels = looks.filter((l) => l.kind === "carousel style" && (l.pictures > 0 || l.brief.trim()));
  const animated = looks.filter((l) => l.kind === "animation style" && l.pictures > 0);
  const style = lookNamed ? looks.find((s) => s.id === lookNamed || s.name.toLowerCase() === lookNamed.toLowerCase()) : carousels.length === 1 ? carousels[0] : undefined;
  const shown = style ? await style.show(lookNamed ? LOOK_PICTURES : LOOK_UNASKED) : null;
  return {
    // a look is its pictures first: its name and brief are what words carry, and its pictures come when it is asked for
    looks: looks.slice(0, 12).map((s) => ({ name: s.name, kind: s.kind, ...(s.brief.trim() ? { brief: s.brief.trim().slice(0, LOOK_LISTED) } : {}), pictures: s.pictures })),
    ...(lookNamed && !style ? { look: `There is no look called ${lookNamed}` } : {}),
    ...(!lookNamed && carousels.length > 1 ? { look: `Carousel styles available via design_get with "look" set to a name: ${carousels.slice(0, 12).map((l) => `"${l.name}"`).join(", ")}.` } : {}),
    ...(!lookNamed && !carousels.length ? { look: `The user has no carousel style yet. ${toAnalyzer(animated.map((l) => l.name))}` } : {}),
    ...(style && shown ? { look: { name: style.name, ...(style.brief.trim() ? { brief: style.brief.trim().slice(0, LOOK_BRIEF) } : {}), pictures: shown.map((i) => ({ what: i.made ? "a picture the user made and liked in this look" : "an inspiration for this look", jpeg: i.jpeg })), ...(shown.length ? {} : { more: `It has no pictures yet. ${toAnalyzer([])}` }) } } : {}),
  };
}

/**
 * What an AI is given to design from: each frame with its size, its words and its layers, the fonts, the pictures,
 * the person's looks in their own words, one look's pictures, and how a design is changed. The look whose pictures it
 * gets: the one it asked for by name; unasked, the person's one carousel style when they have exactly one with
 * pictures or words (an AI that never asks still designs from it; one with words alone is sent for pictures too). With several, it can read each by name.
 * With none, it is sent to the carousels they saved in the Content Analyzer, and then to an animation style: a look
 * made for a video's cards is what it designed in before carousel styles were there, and better than none.
 */
async function forAi(user: AuthVars["user"], d: Design, lookNamed: string | undefined) {
  const { pages, words, source, project } = await framesForAi(user, d);
  const guidance = await inDesignWorkspace(user, project, () => looksForAi(user, d.owner, lookNamed));
  return {
    id: d.id,
    name: d.name,
    updatedAt: d.updatedAt,
    ...(source ? workshopSource(source, pages) : {}),
    // the app's own, then the person's own; and the weights of each that has more than one
    ...(await (async () => {
      const fonts = [...DESIGN_FONTS.map((f) => f.family), ...(await fontsOf(d.owner)).map((f) => f.family)];
      const weights = Object.fromEntries(fonts.flatMap((f) => (weightsOf(f, fonts).length > 1 ? [[f, weightsOf(f, fonts)]] : [])));
      return { fonts, weights };
    })()),
    // the brand's colours, type and effects, named once: a layer naming one has its value
    styles: d.styles ?? {},
    pictures: d.pictures.map((id) => {
      const origin = d.pictureOrigins?.[id];
      return { id, what: origin ? originWords[origin] : "a picture added to this design" };
    }),
    ...(guidance ?? { looks: [] }),
    // layers lying loose beside the frames are no frame: they are the canvas's, in its own pixels
    frames: pages.flatMap((p, k) => (p.loose ? [] : [{ id: p.id, n: k + 1, ...(p.name ? { name: p.name } : {}), x: p.x, y: p.y, w: p.w, h: p.h, ...(p.clip === false ? { clip: false } : {}), ...(words[k] !== undefined ? { words: words[k] } : {}), background: p.background, ...(p.colorStyle ? { colorStyle: p.colorStyle } : {}), ...(p.gradient ? { gradient: p.gradient } : {}), ...(p.fills ? { fills: p.fills } : {}), ...(p.strokes ? { strokes: p.strokes } : {}), ...(p.grain ? { grain: p.grain } : {}), ...(p.vignette ? { vignette: p.vignette } : {}), ...(p.guides ? { guides: p.guides } : {}), ...(p.grids ? { grids: p.grids } : {}), ...(p.safe ? { safe: p.safe } : {}), layers: p.layers }])),
    ...(pages.some((p) => p.loose) ? { canvas: canvasLayers(pages).map((c) => c.layer) } : {}),
    how: HOW,
  };
}

type Raw = Record<string, unknown>;
const raw = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);

/**
 * An AI's changes onto the design: whole frames (`frames`) and single layers (`changes`). Every frame they touch
 * goes through the same check as anything else that is saved, with its slide's words held. The answer names what
 * was left out and why, each note led by where it was given ("changes[3]", "frames[0].layers[2]") and the frame and
 * layer it is about, and the frames that changed. A new frame or layer may be given a name ("as") that the changes
 * after it use for its frame or layer: `named` says the id each name became, when it is another.
 */
async function writeForAi(user: AuthVars["user"], d: Design, body: Raw): Promise<DesignAnswer & { touched: string[]; wrote: { frame: string; isNew: boolean; layers: string[] }[]; named: Record<string, string> }> {
  const frames = Array.isArray(body.frames) ? body.frames.map(raw) : [];
  const changes = Array.isArray(body.changes) ? body.changes.map(raw) : [];
  if (!frames.length && !changes.length && body.styles === undefined) throw new DesignError('Give "frames" (whole frames), "changes" (single layers) or "styles": design_get says how each is written');
  // its styles first, so its layers may name a style it makes in the same call
  const restyle = body.styles === undefined ? null : stylesFor(d.styles, body.styles, await fontsFor(d));
  if (restyle) d = { ...d, styles: restyle.styles };
  const start = await framesForAi(user, d);
  // the auto layout boxes as saved, each at the size it was laid out at (layout.ts settledBoxes)
  const settled = settledBoxes(d.pages);
  // what each frame had: an id another layer had is never given again (tree.ts takeId)
  const pastIds = beforeIn(d.pages);
  const next = [...start.pages];
  const words = [...start.words];
  const notes: string[] = [...(restyle?.notes ?? [])];
  /** each touched frame as it will be checked: its raw layers, and what else of it was given */
  const todo = new Map<string, { layers: unknown[]; more: Raw; isNew: boolean; gave: boolean; whole: boolean; set: string[] }>();
  // a copy of its own, containers too: a layer inside one is changed in place
  const open = (p: DesignPage) => todo.get(p.id) ?? todo.set(p.id, { layers: structuredClone(p.layers), more: {}, isNew: false, gave: false, whole: false, set: [] }).get(p.id)!;
  /** where each layer of this call was given ("changes[2]"), and the last place that touched each frame */
  const givenAt = new Map<unknown, string>();
  const frameAt = new Map<string, string>();
  /** the layers this call adds: a note about one is named by where it was given alone (the id it was to have is no layer's) */
  const added = new Set<unknown>();
  /** a name a new frame or layer was given → its id (a layer's under "<frame id>\0<name>") */
  const named = new Map<string, string>();
  const where = (at: string | undefined, page: DesignPage, layer?: unknown) =>
    [at, `frame ${page.id} (Frame ${next.indexOf(page) + 1})`, typeof layer === "string" && layer ? `layer ${layer}` : ""].filter(Boolean).join(", ");

  // pictures lying loose beside the frames are the person's: no frame of an AI's to write
  const frameIds = () => next.filter((p) => !p.loose).map((p) => p.id);
  for (const [i, f] of frames.slice(0, DESIGN_LIMITS.pages).entries()) {
    const at = `frames[${i}]`;
    if (!f) {
      notes.push(`${at}: not a frame (an object with "id", or "w", "h" and "name" for a new one): left out`);
      continue;
    }
    let page = typeof f.id === "string" ? next.find((p) => p.id === (named.get(f.id as string) ?? f.id) && !p.loose) : undefined;
    if (typeof f.id === "string" && !page) {
      notes.push(`${at}: there is no frame ${f.id}: this design's are ${frameIds().join(", ")} (a new frame has no "id": name it with "as")`);
      continue;
    }
    if (!page) {
      if (frameIds().length >= DESIGN_LIMITS.pages) {
        notes.push(`${at}: a design holds at most ${DESIGN_LIMITS.pages} frames: the new one was not added`);
        continue;
      }
      page = { id: `f${Date.now().toString(36)}${next.length}`, background: "#ffffff", layers: [] };
      // a name that is already a frame's id keeps naming that frame: the new one is found by its own id (in "named")
      if (typeof f.as === "string" && f.as) {
        if (next.some((p) => p.id === f.as)) notes.push(`${at}: "as" ${f.as} is already a frame's id: the new frame is ${page.id}`);
        else named.set(f.as, page.id);
      }
      // after the frames, before the loose pictures: its place among frames is its number
      const k = frameIds().length;
      next.splice(k, 0, page);
      words.splice(k, 0, undefined);
      open(page).isNew = true;
    }
    const t = open(page);
    frameAt.set(page.id, at);
    if (Array.isArray(f.layers)) {
      t.layers = f.layers;
      t.gave = f.layers.length > 0;
      t.whole = true;
      f.layers.forEach((l, j) => l && typeof l === "object" && givenAt.set(l, `${at}.layers[${j}]`));
    }
    t.more = { ...t.more, ...f };
    delete t.more.as;
  }

  // the layers lying on the canvas outside every frame, in its pixels (canvasLayers); each goes back into its loose
  // piece, and a piece none of whose layers changed (`dirty`) stays as it is
  const canvas: { home: string; real?: string; layer: Raw; set?: true }[] = canvasLayers(next).map((c) => ({ ...c, layer: c.layer as unknown as Raw }));
  const dirty = new Set<string>();
  let homes = 0;
  const newHome = () => `c${Date.now().toString(36)}${homes++}`;
  const room = () => new Set(canvas.map((x) => x.home)).size < DESIGN_LIMITS.loose;
  const full = `The canvas holds at most ${DESIGN_LIMITS.loose} pieces outside its frames`;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  /** A layer from one place on the canvas to another (a frame's top left corner, or the canvas's 0, 0), where it stays on the canvas; it leaves its group. */
  const rehomed = (l: Raw, from: DesignPage | null, to: DesignPage | null): Raw => ({ ...l, x: num(l.x) + (from?.x ?? 0) - (to?.x ?? 0), y: num(l.y) + (from?.y ?? 0) - (to?.y ?? 0), group: undefined });
  // a field that is itself a set of fields ("adjust", "shadow", "gradient") takes the ones given and keeps the rest; null takes it off whole
  const setOn = (was: Raw, set: unknown): Raw => {
    const s = raw(set);
    if (!s) return was;
    const changed: Raw = { ...was, ...Object.fromEntries(Object.entries(s).map(([k, v]) => [k, raw(v) && raw(was[k]) ? { ...raw(was[k]), ...raw(v) } : v])), id: was.id };
    // new words for a text with runs and no runs of their own: its runs move with the words, as when they are typed
    // a picture's fit, zoom or focus changed: they show again (its crop, a part stretched to the box, would win over them)
    if (was.type === "image" && ["fit", "zoom", "focus"].some((k) => k in s) && !("crop" in s)) delete changed.crop;
    if (typeof s.text === "string" && !("runs" in s) && was.type === "text" && typeof was.text === "string" && Array.isArray(was.runs)) changed.runs = retext(was as unknown as TextLayer, s.text).runs;
    return changed;
  };
  /** Every layer of a list, however deep in its containers. */
  // what an AI sends may nest without end: these walks stop a level past the deepest a group may go (the check then
  // leaves the deeper ones out with a note), so a deep answer is a note, never a crash
  const DEEP = DESIGN_LIMITS.depth + 1;
  const allRaw = (list: readonly unknown[], d = 0): Raw[] => (d > DEEP ? [] : list.flatMap((l) => (raw(l) ? [raw(l)!, ...(Array.isArray(raw(l)!.layers) ? allRaw(raw(l)!.layers as unknown[], d + 1) : [])] : [])));
  /** Where layer `id` lies in a frame's layers: the list holding it, its place there, and the containers round it, outermost first. */
  const findRaw = (list: unknown[], id: unknown, path: Raw[] = []): { list: unknown[]; k: number; path: Raw[] } | null => {
    const k = list.findIndex((l) => raw(l)?.id === id);
    if (k >= 0) return { list, k, path };
    if (path.length > DEEP) return null;
    for (const l of list) {
      const g = raw(l);
      const hit = g?.type === "group" && Array.isArray(g.layers) ? findRaw(g.layers as unknown[], id, [...path, g]) : null;
      if (hit) return hit;
    }
    return null;
  };
  /** A layer's place as numbers, for the sums that carry it into and out of containers. */
  const placed = (l: Raw): Raw & { x: number; y: number; w: number; h: number } => ({ ...l, x: num(l.x), y: num(l.y), w: num(l.w), h: num(l.h), rotate: num(l.rotate) || undefined, flipX: l.flipX === true || undefined, flipY: l.flipY === true || undefined });
  /** A layer inside the containers `path` as it lies in the frame, and back. */
  const outOfPath = (l: Raw, path: readonly Raw[]): Raw => [...path].reverse().reduce((m, g) => layerOut(placed(g), placed(m)), l);
  const intoPath = (l: Raw, path: readonly Raw[]): Raw => path.reduce((m, g) => layerIn(placed(g), placed(m)), l);
  /** An id no layer in `list` has, however deep: the one asked for, else l1, l2… */
  const freeId = (list: readonly unknown[], asked: unknown, frame?: string) => {
    const all = allRaw(list);
    return takeId(asked, new Set(all.map((l) => String(l.id))), (id) => LAYER_ID.test(id), frame ? pastIds(frame) : undefined, all.length + 1, true);
  };
  /**
   * Layers coming into a frame inside a group (added, or a group's layers given whole), each with an id of its own in
   * the frame (the one asked for when `taken` does not have it): an id given out here never takes one a layer of the
   * frame has, so the layers there keep theirs.
   */
  const ownIds = (list: unknown, taken: Set<string>, frame?: string, d = 0): unknown[] =>
    (Array.isArray(list) ? list : []).map((x) => {
      const r = raw(x);
      if (!r || d > DEEP) return x;
      const id = takeId(r.id, taken, (i) => LAYER_ID.test(i), frame ? pastIds(frame) : undefined, taken.size + 1);
      taken.add(id);
      return { ...r, id, ...(Array.isArray(r.layers) ? { layers: ownIds(r.layers, taken, frame, d + 1) } : {}) };
    });
  /** A layer into a frame (or into its container `inside`), on top (or at the back), under an id of its own there: the layer as it is placed. */
  const into = (page: DesignPage, layer: Raw, back: boolean, inside?: Raw): Raw => {
    const t = open(page);
    const done: Raw & { id: string } = { ...layer, id: freeId(t.layers, layer.id, page.id) };
    // every layer inside it an id of its own in the frame too
    if (Array.isArray(done.layers)) done.layers = ownIds(done.layers, new Set([...allRaw(t.layers).map((l) => String(l.id)), done.id]), page.id);
    const list = inside ? (inside.layers as unknown[]) : t.layers;
    if (back) list.unshift(done);
    else list.push(done);
    t.set.push(done.id);
    return done;
  };
  /** A layer onto the canvas, a loose piece of its own, on top (or at the back). */
  const ontoCanvas = (layer: Raw, back: boolean): Raw => {
    const entry = { home: newHome(), layer: { ...layer, id: freeId(canvas.map((x) => x.layer), layer.id) }, set: true as const };
    if (back) canvas.unshift(entry);
    else canvas.push(entry);
    dirty.add(entry.home);
    return entry.layer;
  };

  for (const [n, c] of changes.slice(0, 200).entries()) {
    const at = `changes[${n}]`;
    const ref = (v: unknown) => (typeof v === "string" ? (named.get(v) ?? v) : v);
    const onCanvas = c?.frame === "canvas";
    const page = c && !onCanvas ? next.find((p) => p.id === ref(c.frame) && !p.loose) : undefined;
    if (!c || (!onCanvas && !page)) {
      notes.push(`${at}: names no frame of this design (${String(c?.frame)}): its frames are ${frameIds().join(", ")}, and "canvas" holds what lies outside them`);
      continue;
    }
    if (page) frameAt.set(page.id, at);
    const home = page ? page.id : "canvas";
    const here = page ? where(at, page) : `${at}, the canvas`;
    // "to": the layer moves to another frame or onto the canvas
    const dest = c.to === undefined || c.to === null ? null : c.to === "canvas" ? ("canvas" as const) : next.find((p) => p.id === ref(c.to) && !p.loose);
    if (dest === undefined) {
      notes.push(`${here}: "to" names no frame of this design (${String(c.to)}): give a frame's id or "canvas"`);
      continue;
    }
    const back = c.at === "back" || c.order === "back";
    const add = raw(c.add);
    /** "in": a group of the frame the layer goes into ("frame" or null: the frame's own layers); undefined when not given */
    const inId = !("in" in c) ? undefined : c.in === null || c.in === "frame" ? null : typeof c.in === "string" ? (page && !findRaw(open(page).layers, c.in) ? (named.get(`${home}\0${c.in}`) ?? c.in) : c.in) : c.in;
    const inHit = page && typeof inId === "string" ? findRaw(open(page).layers, inId) : null;
    const box = inHit ? raw(inHit.list[inHit.k]) : null;
    if (inId !== undefined && (onCanvas || (inId !== null && (box?.type !== "group" || !Array.isArray(box.layers))))) {
      notes.push(`${here}: "in" names no group of this frame (${String(c.in)}): give a group layer's id, or "frame" for the frame's own layers`);
      continue;
    }
    if (add) {
      // a name given to it ("as", or an id that is taken or cannot be one) is what later changes call it
      const name = typeof c.as === "string" && c.as ? c.as : typeof add.id === "string" ? add.id : "";
      const asked = { ...add, id: name || add.id };
      let placed: Raw | null = null;
      // counting every layer it holds: a group added at the back must not push the frame's frontmost layers past the limit
      if (!onCanvas && allRaw(open(page!).layers).length + allRaw([add]).length > DESIGN_LIMITS.layers) notes.push(`${here}: a frame holds at most ${DESIGN_LIMITS.layers} layers, counting those inside groups: a layer was not added`);
      else if (!onCanvas) placed = into(page!, asked, c.at === "back", box ?? undefined);
      else if (room()) placed = ontoCanvas(asked, c.at === "back");
      else notes.push(`${here}: ${full}: a layer was not added`);
      if (placed) {
        givenAt.set(placed, at);
        added.add(placed);
        if (name) named.set(`${home}\0${name}`, String(placed.id));
      }
      continue;
    }
    // a frame's layer is found however deep in its groups (ids are unique in a frame); the canvas's lie loose, none in a group
    const top = page ? open(page).layers : canvas.map((x) => x.layer);
    const has = (id: unknown) => (page ? !!findRaw(top, id) : top.some((l) => raw(l)?.id === id));
    // a layer that has that id is the one meant: a name given in this call never stands for another layer
    const lid = typeof c.layer === "string" && !has(c.layer) ? (named.get(`${home}\0${c.layer}`) ?? c.layer) : c.layer;
    const found = page ? findRaw(top, lid) : top.some((l) => raw(l)?.id === lid) ? { list: top, k: top.findIndex((l) => raw(l)?.id === lid), path: [] as Raw[] } : null;
    if (!found) {
      notes.push(`${here}: there is no layer ${String(c.layer)}: its layers are ${(page ? allRaw(top) : top.map(raw)).map((l) => String(l?.id)).join(", ") || "none"}`);
      continue;
    }
    const { list, k, path } = found;
    // a group taken apart: its layers lie where it was, where they are, in its place among its neighbours
    if (c.ungroup === true && page) {
      const g = raw(list[k]);
      if (g?.type !== "group" || !Array.isArray(g.layers)) {
        notes.push(`${here}, layer ${String(lid)}: "ungroup" takes apart a group, and this is no group`);
        continue;
      }
      // taken apart as by hand (tree.ts unwrap): its layers where they are, its fade, hiding, lock and blend kept by them
      const shell = { ...placed(g), layers: (g.layers as unknown[]).flatMap((l) => (raw(l) ? [placed(raw(l)!)] : [])) } as unknown as Layer;
      const inner = unwrap([shell], [String(g.id)]) as unknown as Raw[];
      list.splice(k, 1, ...inner);
      open(page).set.push(...inner.map((l) => String(l.id)));
      continue;
    }
    // "in": into one of the frame's groups or out to its own layers, staying where it is on the frame; "set" then in its new home's pixels
    if (inId !== undefined && page && c.remove !== true) {
      const target = inId === null ? null : findRaw(top, inId);
      const g = target ? raw(target.list[target.k])! : null;
      const moving = raw(list[k])!;
      if (g && (g === moving || allRaw([moving]).includes(g))) {
        notes.push(`${here}, layer ${String(lid)}: a group cannot go into itself`);
        continue;
      }
      const depthOf = (l: Raw, d = 0): number => (d > DEEP ? d : Array.isArray(l.layers) ? 1 + Math.max(0, ...(l.layers as unknown[]).map((x) => (raw(x) ? depthOf(raw(x)!, d + 1) : 0))) : 0);
      const into_ = target ? [...target.path, g!] : [];
      if (into_.length + depthOf(moving) > DESIGN_LIMITS.depth) {
        notes.push(`${here}, layer ${String(lid)}: groups go at most ${DESIGN_LIMITS.depth} deep: it stays where it is`);
        continue;
      }
      list.splice(k, 1);
      const moved = setOn(intoPath(outOfPath(moving, path), into_), c.set);
      const dest = g ? (g.layers as unknown[]) : top;
      if (back) dest.unshift(moved);
      else dest.push(moved);
      open(page).set.push(String(lid));
      givenAt.set(moved, at);
      continue;
    }
    const goes = dest && dest !== page && !(dest === "canvas" && onCanvas) ? dest : null;
    if (goes === "canvas" && !room()) {
      notes.push(`${here}, layer ${String(lid)}: ${full}: it stays where it is`);
      continue;
    }
    if (goes && goes !== "canvas" && allRaw(open(goes).layers).length + allRaw([list[k]]).length > DESIGN_LIMITS.layers) {
      notes.push(`${here}, layer ${String(lid)}: a frame holds at most ${DESIGN_LIMITS.layers} layers: it stays where it is`);
      continue;
    }
    const own = goes && goes !== "canvas" ? words[next.indexOf(goes)] : undefined;
    const moving = own !== undefined && c.remove !== true ? setOn(raw(list[k])!, c.set) : null;
    const movingRole =
      typeof moving?.role === "string" && (DESIGN_TEXT_ROLES as readonly string[]).includes(moving.role)
        ? (moving.role as DesignTextRole)
        : undefined;
    if (moving?.type === "text" && typeof moving.text === "string" && !isDecorativeChrome(movingRole, moving.text) && !inWords(own!, moving.text)) {
      notes.push(`${here}, layer ${String(lid)}: “${moving.text.replace(/\s+/g, " ").slice(0, 60)}” is not in frame ${(goes as DesignPage).id}'s own words: it stays where it is`);
      continue;
    }
    let layer: Raw;
    let was: (typeof canvas)[number] | undefined;
    // from inside a group: as it lies on the frame
    if (page) layer = outOfPath(list.splice(k, 1)[0] as Raw, goes ? path : []);
    else {
      was = canvas.splice(k, 1)[0]!;
      dirty.add(was.home);
      layer = was.layer;
    }
    if (c.remove === true) continue;
    // moved: its place on the canvas kept, and "set" then in its new home's pixels; a later change finds it there by the same name
    if (goes) {
      const moved = setOn(rehomed(layer, page ?? null, goes === "canvas" ? null : goes), c.set);
      const placed = goes === "canvas" ? ontoCanvas(moved, back) : into(goes, moved, back);
      givenAt.set(placed, at);
      if (goes !== "canvas") frameAt.set(goes.id, at);
      named.set(`${goes === "canvas" ? "canvas" : goes.id}\0${String(c.layer)}`, String(placed.id));
      continue;
    }
    let changed = setOn(layer, c.set);
    // a group's layers given whole: ids of their own in the frame (one it uses already would rename that layer), and
    // no more of them than the frame has room for
    const given = raw(c.set)?.layers;
    if (page && changed.type === "group" && Array.isArray(given)) {
      changed = { ...changed, layers: ownIds(given, new Set([...allRaw(top).map((l) => String(l.id)), String(layer.id)]), page.id) };
      if (allRaw(top).length + allRaw([changed]).length > DESIGN_LIMITS.layers) {
        notes.push(`${here}, layer ${String(lid)}: a frame holds at most ${DESIGN_LIMITS.layers} layers, counting those inside groups: its layers were not changed`);
        list.splice(k, 0, layer);
        continue;
      }
    }
    // a group given a new size (its layers not given whole): they follow it, as when it is resized by hand
    if (changed.type === "group" && Array.isArray(changed.layers) && !raw(c.set)?.layers) {
      const before = changed;
      changed = fitContents(placed(layer), placed(changed)) as unknown as Raw;
      // its layers out of the flow now lie for that size: from it they follow its edges again (a box that hugs takes
      // the size of its layers back, and they go back with it); and so do those of a box in it it resized
      const home = page?.id ?? was!.home;
      const mine = settled.get(home) ?? settled.set(home, new Map()).get(home)!;
      // on the canvas it goes back under its own id in its piece (canvasLayers may have named it apart from another's)
      const own = (x: Raw): Raw => (page || !was?.real ? x : { ...x, id: was.real });
      carrySettled(mine, [own(before)], [own(changed)]);
      if (flows(changed as unknown as Layer)) settleAt(mine, own(changed) as unknown as Layer);
    }
    givenAt.set(changed, at);
    if (page) {
      open(page).set.push(String(lid));
      if (c.order === "front") list.push(changed);
      else if (c.order === "back") list.unshift(changed);
      else list.splice(k, 0, changed);
      continue;
    }
    // on the canvas, to the front or the back is a piece of its own there
    if (c.order === "front" || c.order === "back") givenAt.set(ontoCanvas(changed, back), at);
    else canvas.splice(k, 0, { ...was!, layer: changed, set: true });
  }

  const touched: string[] = [];
  const wrote: { frame: string; isNew: boolean; layers: string[] }[] = [];
  const fonts = await fontsFor(d);
  for (const [id, t] of todo) {
    const k = next.findIndex((p) => p.id === id);
    const was = next[k]!;
    // a note about a layer: where that layer was given in this call (a layer that was there already: none), else the frame's last place
    const say = (_: number, why: string, layer?: unknown) => notes.push(`${where(layer === undefined ? frameAt.get(id) : givenAt.get(layer), was, added.has(layer) ? "" : raw(layer)?.id)}: ${why}`);
    const size = (v: unknown, or: number | undefined) => (typeof v === "number" && Number.isFinite(v) ? Math.min(DESIGN_LIMITS.frameMax, Math.max(DESIGN_LIMITS.frameMin, Math.round(v))) : or);
    const [w, h] = [size(t.more.w, was.w), size(t.more.h, was.h)];
    // a new size without the layers given whole: they follow the frame's edges as their pins say
    if (!t.whole && was.w && was.h && w && h && (w !== was.w || h !== was.h)) {
      const before = t.layers;
      t.layers = placeLayers(t.layers.filter(raw) as Placed[], { w: was.w, h: was.h }, { w, h }, "stay");
      // a saved box it stretched is laid out at its new size: its pinned layers follow its edges from there
      carrySettled(settled.get(id) ?? settled.set(id, new Map()).get(id)!, before, t.layers);
    }
    // layers given whole never drop a reference (the video's frame designed over): one sent again stays a reference, one
    // left out is kept under the rest. Otherwise it would show in every picture made of the frame, or the backdrop be gone
    const refs = t.whole && !t.isNew ? was.layers.filter((l) => l.reference) : [];
    if (refs.length) t.layers = [...refs.filter((r) => !t.layers.some((l) => raw(l)?.id === r.id)), ...t.layers.map((l) => (refs.some((r) => r.id === raw(l)?.id) ? { ...raw(l), reference: true } : l))];
    const made = cleanPages([{ id, layers: t.layers, w, h, background: t.more.background ?? was.background, colorStyle: "colorStyle" in t.more ? t.more.colorStyle : "background" in t.more ? undefined : was.colorStyle, gradient: "gradient" in t.more ? t.more.gradient : was.gradient, fills: "fills" in t.more ? t.more.fills : was.fills, strokes: "strokes" in t.more ? t.more.strokes : was.strokes, grain: "grain" in t.more ? t.more.grain : was.grain, vignette: "vignette" in t.more ? t.more.vignette : was.vignette, clip: "clip" in t.more ? t.more.clip : was.clip, ...Object.fromEntries((["guides", "grids", "safe"] as const).map((f) => [f, f in t.more ? t.more[f] : was[f]])), name: t.more.name ?? was.name }], {
      w: d.width,
      h: d.height,
      pictures: d.pictures,
      fonts,
      words: [words[k]],
      say,
      before: pastIds,
      styles: d.styles,
      // a colour it set on a layer naming a style leaves the style; a frame given whole is as it says (a layer naming a
      // style has the style's value, whatever colour it gives beside it)
      ...(t.whole ? {} : { was: (f: string) => d.pages.find((p) => p.id === f) }),
      // a box it gives that was not laid out at that size before is new: its layers out of the flow keep their place
      settled,
    });
    const page = made.pages[0]!;
    // layers were given and none of them could be drawn: the frame is as it was (a new one stays, empty)
    if (t.gave && !page.layers.length && !t.isNew) {
      notes.push(`${where(frameAt.get(id), was)}: nothing given could be drawn, so it is as it was`);
      continue;
    }
    // its place on the canvas and its slide are not the AI's to move
    next[k] = { ...page, ...(was.x !== undefined ? { x: was.x, y: was.y } : {}), ...(was.block ? { block: was.block } : {}) };
    touched.push(id);
    // the layers this wrote: all of a frame given whole, else the ones set and the ones added
    const had = new Set(everyLayer(was.layers).map((l) => l.id));
    wrote.push({ frame: id, isNew: t.isNew, layers: everyLayer(page.layers).filter((l) => t.whole || t.isNew || t.set.includes(l.id) || !had.has(l.id)).map((l) => l.id) });
  }
  // the canvas: each loose piece that changed written again round its layers and checked like a frame; one left empty is gone
  if (dirty.size) {
    const pieces: DesignPage[] = [];
    for (const home of new Set(canvas.map((x) => x.home))) {
      const entries = canvas.filter((x) => x.home === home);
      const kept = next.find((p) => p.id === home);
      if (!dirty.has(home) && kept) {
        pieces.push(kept);
        continue;
      }
      // a size left out is what a layer gets anyway (design-check), so the piece is drawn round it
      const sized = entries.map((e) => ({ ...e.layer, x: num(e.layer.x), y: num(e.layer.y), w: num(e.layer.w) || Math.round(d.width / 2), h: num(e.layer.h) || Math.round(d.height / 4) }));
      const x0 = Math.floor(Math.min(...sized.map((l) => l.x)));
      const y0 = Math.floor(Math.min(...sized.map((l) => l.y)));
      const x1 = Math.ceil(Math.max(...sized.map((l) => l.x + l.w)));
      const y1 = Math.ceil(Math.max(...sized.map((l) => l.y + l.h)));
      // each layer back under its id in its piece (a new one: an id of its own there)
      const used = new Set<string>();
      const layers = sized.map((l, n) => {
        const want = entries[n]!.real ?? String(entries[n]!.layer.id);
        const id = takeId(want, used, (i) => LAYER_ID.test(i), pastIds(home));
        used.add(id);
        entries[n]!.real = id;
        const out = { ...l, id, x: l.x - x0, y: l.y - y0 };
        if (givenAt.has(entries[n]!.layer)) givenAt.set(out, givenAt.get(entries[n]!.layer)!);
        return out;
      });
      const say = (_: number, why: string, layer?: unknown) => notes.push(`${[givenAt.get(layer), "the canvas"].filter(Boolean).join(", ")}: ${why}`);
      const made = cleanPages([{ id: home, loose: true, x: x0, y: y0, w: x1 - x0, h: y1 - y0, background: "#ffffff", layers }], { w: d.width, h: d.height, pictures: d.pictures, fonts, words: [undefined], say, settled, before: pastIds, styles: d.styles, was: (f) => d.pages.find((p) => p.id === f) });
      if (made.pages[0]) pieces.push(made.pages[0]);
      for (const e of entries) if (!made.pages[0]?.layers.some((l) => l.id === e.real)) e.real = undefined;
    }
    next.splice(0, next.length, ...next.filter((p) => !p.loose), ...pieces);
    // the layers this wrote, by the ids the canvas gives them now
    const now = canvasLayers(next);
    const set = canvas.filter((e) => e.set && e.real).map((e) => now.find((x) => x.home === e.home && x.real === e.real)?.layer.id);
    wrote.push({ frame: "canvas", isNew: false, layers: set.filter((id): id is string => !!id) });
  }
  if (!touched.length && !dirty.size && !restyle?.changed) throw new DesignError(`Nothing was changed${notes.length ? `: ${notes.slice(0, 4).join("; ")}` : ""}`);
  // onto the design as it is now on disk: a frame this did not touch is as the person has it, and one they moved
  // meanwhile keeps the place they gave it
  const now = (await read(d.owner, d.id)) ?? d;
  const pages = withFrames(
    next.map((p) => {
      const there = now.pages.find((x) => x.id === p.id);
      // a loose piece this wrote is where this put it
      if (!there || (p.loose && dirty.has(p.id))) return p;
      return touched.includes(p.id) ? { ...p, x: there.x, y: there.y } : there;
    }),
    d.width,
    d.height,
  );
  // the names that became another id: a new frame's, and a layer's that was taken or could not be an id
  const renamed = Object.fromEntries([...named].map(([name, id]) => [name.slice(name.indexOf("\0") + 1), id] as const).filter(([name, id]) => name !== id));
  // (a frame a colour style reached keeps its layout; a text style changed lays out its words again)
  const saved = await save(await settle({ ...withStyles(now, d.styles), pages, updatedAt: stamp(now) }, now.pages, notes, true, notes, !restyle || JSON.stringify(restyle.before?.text ?? {}) !== JSON.stringify(d.styles?.text ?? {})));
  // a style changed: the frames whose layers took its new value were written too (and are shown)
  if (restyle?.changed)
    for (const p of saved.pages) {
      const was = new Map(everyLayer(now.pages.find((x) => x.id === p.id)?.layers ?? []).map((l) => [l.id, JSON.stringify(l)]));
      const layers = everyLayer(p.layers).filter((l) => was.has(l.id) && was.get(l.id) !== JSON.stringify(l)).map((l) => l.id);
      if (!layers.length || p.loose) continue;
      const w = wrote.find((x) => x.frame === p.id);
      if (w) w.layers = [...new Set([...w.layers, ...layers])];
      else wrote.push({ frame: p.id, isNew: false, layers });
      if (!touched.includes(p.id)) touched.push(p.id);
    }
  return { design: saved, notes, touched, wrote, named: renamed };
}

/** The sizes an AI asks copies in: a format's id ("cover") or {name?, w, h}; anything else is named in a note. */
function sizesOf(v: unknown, notes: string[], at: string): { name: string; w: number; h: number }[] {
  const out: { name: string; w: number; h: number }[] = [];
  for (const [i, s] of (Array.isArray(v) ? v : []).slice(0, DESIGN_LIMITS.pages).entries()) {
    const f = formatOf(s) ?? (typeof s === "string" ? DESIGN_FORMATS.find((x) => x.name.toLowerCase() === s.toLowerCase()) : null);
    const r = raw(s);
    const fits = (n: unknown) => typeof n === "number" && n >= DESIGN_LIMITS.frameMin && n <= DESIGN_LIMITS.frameMax;
    if (f) out.push({ name: f.name, w: f.w, h: f.h });
    else if (r && fits(r.w) && fits(r.h)) out.push({ name: typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 40) : `${Math.round(r.w as number)} × ${Math.round(r.h as number)}`, w: Math.round(r.w as number), h: Math.round(r.h as number) });
    else notes.push(`${at}[${i}]: a size that is neither a format (${DESIGN_FORMATS.map((x) => x.id).join(", ")}) nor {"w","h"} from ${DESIGN_LIMITS.frameMin} to ${DESIGN_LIMITS.frameMax}: ${JSON.stringify(s).slice(0, 60)}`);
  }
  return out;
}

/**
 * An AI's copies (`sizes`: frames copied into other sizes; `fill`: one frame copied a row of data each, in sizes or its
 * own), made in one save. Each copy goes through the same check as any frame; it draws no slide of its own, so its
 * words are its own. `sizes` places each size's copies in the first non-overlapping band under their source frames;
 * `fill` places each row's copies in the first non-overlapping free slot to the right of the source frame on its row.
 */
async function copiesForAi(user: AuthVars["user"], d: Design, body: Raw, named: Record<string, string> = {}): Promise<DesignAnswer & { touched: string[]; wrote: { frame: string; isNew: boolean; layers: string[] }[] }> {
  // a frame named with "as" by the frames and changes of the same call
  const ref = (v: unknown) => (typeof v === "string" && Object.hasOwn(named, v) ? named[v] : v);
  /** where each copy was asked for ("fill.rows[2]"), for its notes */
  const madeAt = new Map<string, string>();
  const notes: string[] = [];
  const { pages } = await framesForAi(user, d);
  const frames = pages.filter((p) => !p.loose);
  const now = (await read(d.owner, d.id)) ?? d;
  const there = now.pages.filter((p) => !p.loose);
  const label = (p: DesignPage) => p.name ?? `Frame ${frames.indexOf(p) + 1}`;
  type Box = { x: number; y: number; w: number; h: number };
  const placed: Box[] = there.map((p) => ({ x: p.x ?? 0, y: p.y ?? 0, w: p.w ?? d.width, h: p.h ?? d.height }));
  const overlaps = (a: Box, b: Box, gapX: number, gapY: number) =>
    a.x < b.x + b.w + gapX && b.x < a.x + a.w + gapX && a.y < b.y + b.h + gapY && b.y < a.y + a.h + gapY;
  const fitsAll = (boxes: Box[], gapX: number, gapY: number) =>
    boxes.every((box) => placed.every((occ) => !overlaps(box, occ, gapX, gapY)));
  const made: DesignPage[] = [];
  let room = DESIGN_LIMITS.pages - there.length;
  // copies under each other are twice as far apart as side by side: each frame's name sits above it
  const below = 2 * DESIGN_GAP;
  const ids = new Set(now.pages.map((p) => p.id));
  const fresh = () => {
    let id = "";
    for (let n = made.length; !id || ids.has(id); n++) id = `c${Date.now().toString(36)}${n}`;
    ids.add(id);
    return id;
  };
  const add = (p: DesignPage) => {
    if (room <= 0) return false;
    room--;
    made.push(p);
    return true;
  };
  let full = false;

  const sizes = raw(body.sizes);
  if (sizes) {
    const asked = Array.isArray(sizes.frames) ? sizes.frames.slice(0, DESIGN_LIMITS.pages).map(String) : null;
    const from = asked ? asked.flatMap((id, i) => frames.find((p) => p.id === ref(id)) ?? (notes.push(`sizes.frames[${i}]: there is no frame ${id}: this design's are ${frames.map((p) => p.id).join(", ")}`), [])) : frames;
    const minY = from.length ? Math.max(...from.map((p) => (p.y ?? 0) + (p.h ?? d.height))) + below : below;
    for (const size of sizesOf(sizes.to, notes, "sizes.to")) {
      if (full) break;
      const candidates = [...new Set([minY, ...placed.map((b) => b.y + b.h + below).filter((cy) => cy >= minY)])].sort((a, b) => a - b);
      const y = candidates.find((cy) => fitsAll(from.map((p) => ({ x: p.x ?? 0, y: cy, w: size.w, h: size.h })), DESIGN_GAP, below)) ?? (Math.max(0, ...placed.map((b) => b.y + b.h)) + below);
      const rowBoxes: Box[] = [];
      for (const p of from)
        if (!full) {
          const id = fresh();
          madeAt.set(id, `sizes.to ${size.name}`);
          const copy = { ...sizedCopy(p, size, id, `${label(p)} ${size.name}`.slice(0, DESIGN_LIMITS.layerName)), x: p.x, y };
          full = !add(copy);
          if (!full) rowBoxes.push({ x: copy.x ?? 0, y, w: size.w, h: size.h });
        }
      placed.push(...rowBoxes);
    }
    if (!from.length || !sizes.to) notes.push('sizes: "sizes" takes "to": the sizes, and "frames": the frames to copy (all without it)');
  }

  const fill = raw(body.fill);
  if (fill) {
    const p = frames.find((x) => x.id === ref(fill.frame));
    const rows = (Array.isArray(fill.rows) ? fill.rows.slice(0, DESIGN_LIMITS.pages).map(raw) : []).filter((r): r is Raw => !!r);
    if (!p) notes.push(`fill.frame: "fill" names no frame of this design (${String(fill.frame)}): its frames are ${frames.map((x) => x.id).join(", ")}`);
    else if (!rows.length) notes.push('fill.rows: "fill" takes "rows": one object a copy');
    else {
      const gap = typeof fill.gap === "number" && fill.gap >= 0 ? Math.min(fill.gap, 2000) : DESIGN_GAP;
      const asked = fill.sizes === undefined ? [{ name: "", w: p.w ?? d.width, h: p.h ?? d.height }] : sizesOf(fill.sizes, notes, "fill.sizes");
      const missing = new Set<string>();
      const minX = (p.x ?? 0) + (p.w ?? d.width) + gap;
      const startY = p.y ?? 0;
      const stackAt = (cx: number): Box[] => {
        const boxes: Box[] = [];
        let sy = startY;
        for (const size of asked) {
          boxes.push({ x: cx, y: sy, w: size.w, h: size.h });
          sy += size.h + 2 * gap;
        }
        return boxes;
      };
      for (const [n, row] of rows.entries()) {
        if (full) break;
        // its mains are instances in the copies (the main stays where it is), and what the row fills in an instance is
        // its property values and overrides
        const from = { ...asInstances(p, pages), id: "fill-template" };
        const { page: given, missing: none } = fillRow(from, row);
        const filled = syncInstances([...pages, given], [...pages, from]).at(-1)!;
        none.forEach((k) => missing.add(k));
        const name = filled.name && filled.name !== p.name ? filled.name : `${label(p)} ${n + 1}`;
        const candidates = [...new Set([minX, ...placed.map((b) => b.x + b.w + gap).filter((cx) => cx >= minX)])].sort((a, b) => a - b);
        const x = candidates.find((cx) => fitsAll(stackAt(cx), gap, below)) ?? (Math.max(0, ...placed.map((b) => b.x + b.w)) + gap);
        let y = startY;
        for (const size of asked) {
          if (full) break;
          const id = fresh();
          madeAt.set(id, `fill.rows[${n}]`);
          full = !add({ ...sizedCopy(filled, size, id, `${name}${size.name ? ` ${size.name}` : ""}`.slice(0, DESIGN_LIMITS.layerName)), x, y });
          if (!full) placed.push({ x, y, w: size.w, h: size.h });
          y += size.h + 2 * gap;
        }
      }
      if (missing.size) notes.push(`fill.rows: ${label(p)} has no layer named ${[...missing].map((k) => `"${k}"`).join(", ")}: give the layers to fill a "name"`);
    }
  }
  if (full) notes.push(`A design holds at most ${DESIGN_LIMITS.pages} frames: the copies after the first ${made.length} were not made`);
  if (!sizes && !fill) throw new DesignError('Give "sizes" or "fill": design_get says how each is written');

  // each copy checked as any frame is, its notes under its own name
  const fonts = await fontsFor(d);
  const kept: DesignPage[] = [];
  for (const c of made) {
    const out = cleanPages([c], { w: d.width, h: d.height, pictures: d.pictures, fonts, styles: d.styles });
    notes.push(...out.notes.map((note) => note.replace(/^Page 1:/, `${madeAt.get(c.id)}, frame ${c.id} (${c.name}):`)));
    if (out.pages[0]) kept.push({ ...out.pages[0], id: c.id });
  }
  if (!kept.length) throw new DesignError(`No copy was made${notes.length ? `: ${notes.slice(0, 4).join("; ")}` : ""}`);
  const all = withFrames([...now.pages.filter((p) => !p.loose), ...kept, ...now.pages.filter((p) => p.loose)], d.width, d.height);
  return { design: await save(await settle({ ...now, pages: all, updatedAt: stamp(now) }, now.pages, notes, true)), notes, touched: kept.map((p) => p.id), wrote: kept.map((p) => ({ frame: p.id, isNew: true, layers: p.layers.map((l) => l.id) })) };
}

/* ---- routes ---- */

export const designsApp = new Hono<{ Variables: AuthVars }>();
type C = Context<{ Variables: AuthVars }>;

designsApp.use("*", async (c, next) => (c.get("user").role === "visitor" || !USER.test(c.get("user").username) ? c.json({ error: "Sign in with an account to make designs" }, 403) : next()));

const answer = async (c: C, run: () => Promise<object>) => {
  try {
    return c.json(await run());
  } catch (e) {
    if (e instanceof DesignError) return c.json({ error: e.message, ...e.more }, e.status);
    if (e instanceof Changed) return c.json({ error: e.message, design: e.design }, 409);
    throw e;
  }
};
const body = async (c: C) => ((await c.req.json().catch(() => null)) ?? {}) as Raw;
const mine = async (c: C): Promise<Design> => {
  const d = await read(c.get("user").username, c.req.param("id") ?? "");
  if (!d) throw new DesignError("Not found", 404);
  return d;
};

// Same owner and write permissions as other design operations. Keep native control local.
designsApp.post("/:id/motion/:action", (c) => answer(c, async () => {
  const d = await mine(c);
  const b = await body(c);
  const action = c.req.param("action");
  if (action === "request") return motionRequest(d.owner, d.id, b);
  if (typeof b.view !== "string" || !b.view) throw new DesignError("Missing design view");
  if (action === "listen") return listenForMotion(d.owner, d.id, b.view, c.req.raw.signal);
  if (action === "reply" && b.data && typeof b.data === "object") {
    return { ok: motionReply(d.owner, d.id, b.view, String(b.id), b.data as Record<string, unknown>) };
  }
  throw new DesignError("Unknown motion request");
}));

// The person's carousel styles, kept as their animation styles are (before the routes of one design, as the fonts).
// Legacy styles without projectId belong only to the oldest brand workspace (inCurrentWorkspace), never leaking into newer ones.
designsApp.get("/styles", async (c) => {
  const user = c.get("user");
  const ws = await currentWorkspaceId(user);
  const keep = await inCurrentWorkspace(user);
  return c.json({ styles: carouselStyles(user.username, ws).filter((s) => !keep || keep(s.projectId)) });
});
designsApp.route("/styles", carouselApp);

// The person's own fonts (before the routes of one design: "fonts" is no design's id).
const shown = (list: KeptFont[]): DesignFont[] => list.map((f) => ({ id: f.id, family: f.family }));

designsApp.get("/fonts", (c) => answer(c, async () => ({ fonts: shown(await fontsOf(c.get("user").username)) })));

// A font file added: every face in it becomes a font of the person's (a collection holds a whole family). `notes`
// says in words which faces were not added and why; a file that is no font is refused whole.
designsApp.post("/fonts", (c) =>
  answer(c, async () => {
    const owner = c.get("user").username;
    const b = await body(c);
    if (typeof b.data !== "string" || !b.data) throw new DesignError("Send the font file");
    // its size is known before it is unpacked
    if (b.data.length > Math.ceil(DESIGN_LIMITS.fontBytes / 3) * 4 + 4) throw new DesignError(`A font file can be up to ${DESIGN_LIMITS.fontBytes / 1_000_000} MB`);
    let faces: ReturnType<typeof fontFaces>;
    try {
      faces = fontFaces(Buffer.from(b.data, "base64"));
    } catch (e) {
      if (e instanceof FontError) throw new DesignError(e.message);
      throw e;
    }
    return inTurn(owner, async () => {
      const list = await fontsOf(owner);
      const taken = new Set(DESIGN_FONTS.map((f) => f.family.toLowerCase()));
      const added: KeptFont[] = [];
      const notes: string[] = [];
      for (const face of faces) {
        const key = face.family.toLowerCase();
        if (taken.has(key)) notes.push(`${face.family} is one of the app's own fonts`);
        else if (list.some((f) => f.family.toLowerCase() === key)) notes.push(`${face.family} is among your fonts already`);
        else if (list.length >= DESIGN_LIMITS.fonts) notes.push(`${face.family} was not added: ${DESIGN_LIMITS.fonts} fonts is the most (remove one first)`);
        else {
          const kept: KeptFont = { id: randomBytes(8).toString("hex"), family: face.family, ext: face.ext, at: Date.now() };
          await mkdir(fontsDir(owner), { recursive: true });
          await writeFile(fontFile(owner, kept), face.bytes);
          list.push(kept);
          added.push(kept);
        }
      }
      if (added.length) await keepFonts(owner, list);
      return { added: shown(added), notes, fonts: shown(list) };
    });
  }),
);

designsApp.get("/fonts/:fid", async (c) => {
  const owner = c.get("user").username;
  const f = FONT_ID.test(c.req.param("fid")) ? (await fontsOf(owner)).find((x) => x.id === c.req.param("fid")) : undefined;
  const bytes = f ? await readFile(fontFile(owner, f)).catch(() => null) : null;
  if (!f || !bytes) return c.json({ error: "Not found" }, 404);
  return c.body(new Uint8Array(bytes), 200, { "Content-Type": f.ext === "otf" ? "font/otf" : "font/ttf", "Cache-Control": "private, max-age=31536000, immutable" });
});

// A font taken away. The texts set in it keep its name: they are drawn in the app's fallback face until it is added again.
designsApp.delete("/fonts/:fid", (c) =>
  answer(c, async () => {
    const owner = c.get("user").username;
    return inTurn(owner, async () => {
      const list = await fontsOf(owner);
      const f = list.find((x) => x.id === c.req.param("fid"));
      if (!f) throw new DesignError("Not found", 404);
      const left = list.filter((x) => x !== f);
      await keepFonts(owner, left);
      await rm(fontFile(owner, f), { force: true });
      return { fonts: shown(left) };
    });
  }),
);

designsApp.get("/", (c) =>
  answer(c, async () => {
    const owner = c.get("user").username;
    const names = await readdir(dirOf(owner)).catch(() => [] as string[]);
    const all = (await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => read(owner, n.slice(0, -5))))).filter((d): d is Design => !!d);
    const { session, doc } = c.req.query();
    const out = await listed(
      c.get("user"),
      all.filter((d) => !session || !doc || (pieceOf(d)?.session === session && pieceOf(d)?.doc === doc)).sort((a, b) => b.updatedAt - a.updatedAt),
    );
    // the workspace the window is in keeps its own designs (a piece's by its script's workspace now); one piece's
    // design, asked for by the piece, is found wherever it is
    const keep = session && doc ? null : await inCurrentWorkspace(c.get("user"));
    return keep ? out.filter((d) => keep(d.project)) : out;
  }),
);

designsApp.post("/", (c) =>
  answer(c, async () => {
    const user = c.get("user");
    const b = await body(c);
    const customW = typeof b.w === "number" && Number.isFinite(b.w) ? Math.round(Math.min(DESIGN_LIMITS.frameMax, Math.max(DESIGN_LIMITS.frameMin, b.w))) : null;
    const customH = typeof b.h === "number" && Number.isFinite(b.h) ? Math.round(Math.min(DESIGN_LIMITS.frameMax, Math.max(DESIGN_LIMITS.frameMin, b.h))) : null;
    const hasCustomSize = customW !== null && customH !== null;
    const format = b.format !== undefined ? formatOf(b.format) : hasCustomSize ? formatOf("custom") : null;
    if (!format) throw new DesignError("Pick one of the picture sizes or give custom w and h");
    const width = customW ?? format.w;
    const height = customH ?? format.h;
    const now = Date.now();
    const d: Design = { id: randomUUID(), owner: user.username, name: "Untitled design", kind: format.kind, format: format.id, width, height, pages: [], pictures: [], createdAt: now, updatedAt: now };
    const named = typeof b.name === "string" ? designName(b.name) : "";
    let sourceSlides: Slide[] | undefined;
    if (typeof b.session === "string" && typeof b.doc === "string") {
      const { title, slides, project } = await slidesOf(user, b.session, b.doc);
      if (b.withSlideWords === true) sourceSlides = slides;
      d.name = named || designName(title) || d.name;
      d.from = { session: b.session, doc: b.doc };
      // its script's project
      if (project) d.project = project;
      const initial = slides.slice(0, DESIGN_LIMITS.pages);
      d.pages = plainPages(initial.map((s) => s.words), d.width, d.height, initial.map((s) => s.id));
    } else if (typeof b.version === "string" && typeof b.t === "number" && Number.isFinite(b.t) && b.t >= 0) {
      const { frame, title: videoTitle } = await videoFrame(user.username, b.version, b.t, b.wait === true ? FRAME_WAIT_MS : 0);
      const title = typeof b.title === "string" ? b.title : "";
      d.name = named || designName(title.trim() || videoTitle);
      d.from = { version: b.version, t: b.t };
      d.pages = [coverPage(await addPicture(d, frame, "jpg", "video"), title, d.width, d.height)];
    } else if (typeof b.version === "string" && b.t === undefined) {
      const photo = await libraryPhoto(user.username, b.version, b.wait === true ? FRAME_WAIT_MS : 0);
      const title = typeof b.title === "string" ? b.title : "";
      d.name = named || designName(title.trim() || photo.title);
      d.from = { version: b.version };
      d.pages = [coverPage(await addPicture(d, photo.bytes, photo.ext, "library"), title, d.width, d.height)];
    } else if (b.blank === true) {
      // a design of its own: empty frames to draw on (one when it does not say; `pages: 0` is an empty canvas, its frames made on it)
      const count = Number.isInteger(b.pages) ? Math.min(DESIGN_LIMITS.pages, Math.max(0, b.pages as number)) : 1;
      d.name = named || d.name;
      d.pages = withFrames(Array.from({ length: count }, (_, k) => ({ id: `p${k + 1}`, background: "#ffffff", layers: [] })), d.width, d.height);
    } else throw new DesignError("Say what the design is of: a Workshop piece (session and doc), a library video moment (version and t), a library photo (version), or blank: true");
    // made on its own, or from a video/photo: in the brand project the window is in when that is the person's own, else the
    // account's current one (the way a Workshop session gets its project)
    if (!pieceOf(d)) {
      const project = await resolveProjectId(user, typeof b.project === "string" ? b.project : null).catch(() => undefined);
      if (project) d.project = project;
    }
    // the brand's styles: those of the project's design changed last
    const brand = d.project ? await projectStyles(user.username, d.project) : undefined;
    const saved = await saveNew(brand ? { ...d, pages: styled(d.pages, brand), styles: brand } : d).catch(async (error) => {
      if (d.pictures.length) await rm(picturesOf(d.owner, d.id), { recursive: true, force: true }).catch(() => {});
      throw error;
    });
    // A title and its body become separate layers, and the body may be shortened to fit.
    // Return the piece's actual words from the same read that created the frames.
    return sourceSlides ? { ...saved, ...workshopSource(sourceSlides, saved.pages) } : saved;
  }),
);

designsApp.get("/:id", (c) => answer(c, () => mine(c)));

/** Frames written here to a design the Mac app's Designer keeps would change nothing anyone sees: its document is the design. */
const KEPT_BY_DESIGNER = "This design is edited in the Designer of the Creator Toolset Mac app, which keeps its own document. Its frames are changed there (an AI: in that document, as design_get says).";

// one write to a design at a time (a window's save, an AI's): each reads what the one before it wrote, so a check
// against `since` and the write after it are never split by another write
const designTurn = (c: Context) => <T>(run: () => Promise<T>) => inTurn(`design:${c.req.param("id")}`, run);

const editsOf = (d: Design) => path.join(picturesOf(d.owner, d.id), "edits");

/** Write the edit log under the same design lock and commit timestamp as the document.
 * An assistant handoff, a conversion and a preview upload never enter this path. */
async function saveManual(previous: Design, d: Design, changes: ReturnType<typeof changedItems>, by?: { by: string; n?: number }) {
  if (previous.name !== d.name) changes.push({ id: d.id, type: "design", before: { name: previous.name }, after: { name: d.name } });
  if (!changes.length) return save(d, by);
  const file = path.join(editsOf(d), d.updatedAt + ".json");
  await whole(file, JSON.stringify(changes));
  try {
    return await save(d, by);
  } catch (error) {
    await rm(file, { force: true });
    throw error;
  }
}

designsApp.get("/:id/edits", (c) => answer(c, () => designTurn(c)(async () => {
  const d = await mine(c);
  const at = c.req.query("at");
  return editHistory(editsOf(d), d.updatedAt, Number(c.req.query("after") ?? 0), Number(c.req.query("before") ?? Infinity), at === undefined ? undefined : Number(at));
})));

export async function designerNote(user: SessionUser, workspace: string | undefined, page: string, since: number) {
  const id = /^\/design\/([^/?#]+)(?:[?#]|$)/.exec(page)?.[1];
  if (!id || !UUID.test(id) || !mayUse(user, "design")) return;
  return inTurn(`design:${id}`, async () => {
    const d = await read(user.username, id);
    if (!d || (d.project && d.project !== workspace)) return;
    return { note: editNote(d, await editHistory(editsOf(d), d.updatedAt, since), since), through: d.updatedAt, id };
  });
}

designsApp.put("/:id", (c) =>
  answer(c, async () => {
    // the body first: a slow sender never holds the other writes to the design
    const b = await body(c);
    return designTurn(c)(async () => {
      const d = await mine(c);
      const name = typeof b.name === "string" ? designName(b.name) || d.name : d.name;
      if (!Array.isArray(b.pages)) return saveManual(d, { ...d, name, updatedAt: stamp(d) }, []);
      if (d.native) throw new DesignError(KEPT_BY_DESIGNER, 409);
      // `since`: the design's last change this window knows of. One made after it (an AI's frames, written while this
      // save was on its way) would be written over by frames that never saw it: the window puts its own changes onto
      // the design as it is now, and saves again
      // (but not by this window's own saves alone: one sent as the window closed, after one still on its way)
      const by = typeof b.by === "string" && /^[\w-]{8,64}$/.test(b.by) ? b.by : undefined;
      const n = typeof b.n === "number" && Number.isInteger(b.n) && b.n > 0 ? b.n : undefined;
      // (a later one of its own: an earlier save arriving after a later one, a page brought back, is written over nothing)
      const own = by && n !== undefined && d.writer === by && n > (d.writerN ?? 0) && (d.writerFrom ?? Infinity) <= (b.since as number);
      if (typeof b.since === "number" && d.updatedAt > b.since && !own) throw new Changed(d);
      // the person's own changes: checked for what a frame can hold, never for whose words they are. A frame sent
      // without its place (a window opened before frames had one) keeps the place and the slide it has
      const piece = pieceOf(d);
      // a design made before frames knew their slides: each frame is its slide's by the order the design was in
      const was = piece && !d.pages.some((p) => p.block) ? matched(d.pages, await slidesOf(c.get("user"), piece.session, piece.doc).then((s) => s.slides, () => [])) : d.pages;
      // laid out by the browser with the real widths of its words: a text keeps the size it was saved at
      // the styles as the window has them (its own merged onto the server's: mergeStyles), checked; none sent, as they are
      const sentStyles = b.styles === undefined ? null : cleanStyles(b.styles, await fontsFor(d));
      const styles = sentStyles ? sentStyles.styles : d.styles;
      const checked = cleanPages(b.pages, { w: d.width, h: d.height, pictures: d.pictures, fonts: await fontsFor(d), styles, was: (f) => d.pages.find((p) => p.id === f), measure: null, before: beforeIn(d.pages), own: true });
      checked.notes.unshift(...(sentStyles?.notes ?? []));
      const pages = withFrames(checked.pages, d.width, d.height, was);
      // no frames sent is the person's own doing (the last frame deleted: an empty canvas); frames sent of which none
      // could be kept is not, and nothing is saved over what is there
      if (!pages.length && !(Array.isArray(b.pages) && !b.pages.length)) throw new DesignError("None of the frames sent could be kept");
      const changed: string[] = [];
      const next = await settle({ ...withStyles(d, styles), name, pages, updatedAt: stamp(d), writerFrom: by && d.writer === by ? d.writerFrom : d.updatedAt }, d.pages, checked.notes, false, changed);
      const saved = await saveManual(d, next, changedItems(pageItems(d), pageItems(next)), by ? { by, n } : undefined);
      // what the check left out (past a limit, a picture the design does not have) is said, never dropped in silence
      // `changes`: what the save changed of what was sent that loses nothing (a second main given a key of its own)
      return { ...saved, ...(checked.notes.length ? { notes: checked.notes } : {}), ...(changed.length ? { changes: changed } : {}) };
    });
  }),
);

/** A design and its pictures taken away, in its turn: a cut-out or a split finishing meanwhile never brings it back. */
export const dropDesign = (owner: string, id: string): Promise<void> =>
  inTurn(`design:${id}`, async () => {
    dropQueuedTasks("frame", pictureRef(id, ""));
    dropQueuedTasks("design-pages", `${id}:`);
    await rm(fileOf(owner, id), { force: true });
    await rm(picturesOf(owner, id), { recursive: true, force: true });
  });

designsApp.delete("/:id", (c) =>
  answer(c, async () => {
    const d = await mine(c);
    await dropDesign(d.owner, d.id);
    return { ok: true };
  }),
);

// an AI that designs: what it reads (?look=<a look's name> adds that look's pictures), and what it writes
designsApp.get("/:id/pages", (c) => answer(c, async () => forAi(c.get("user"), await mine(c), c.req.query("look")?.trim() || undefined)));
designsApp.post("/:id/pages", (c) =>
  answer(c, async () => {
    // the body first: a slow sender never holds the other writes to the design
    const b = await body(c);
    return designTurn(c)(async () => {
    if ((await mine(c)).native) throw new DesignError(KEPT_BY_DESIGNER, 409);
    if (b.sizes === undefined && b.fill === undefined) return writeForAi(c.get("user"), await mine(c), b);
    // copies: after the frames and changes of the same call, so a frame designed in it is copied as it now is
    const first = b.frames !== undefined || b.changes !== undefined ? await writeForAi(c.get("user"), await mine(c), b) : null;
    if (!first) return copiesForAi(c.get("user"), await mine(c), b);
    // the frames and changes are saved already: copies that cannot be made are a note, so the AI does not send them again
    const more = await copiesForAi(c.get("user"), first.design, b, first.named).catch((e: unknown) => {
      if (e instanceof DesignError) return { ...first, notes: [e.message], touched: [], wrote: [] };
      throw e;
    });
    return { ...more, notes: [...first.notes, ...more.notes], touched: [...first.touched, ...more.touched], wrote: [...first.wrote, ...more.wrote], named: first.named };
    });
  }),
);
// what it made, to look at: the frames named in ?frames=<id>,<id> (else the first ones) as small pictures, with the words that do not fit.
designsApp.get("/:id/look", (c) =>
  answer(c, async () => {
    const d = await mine(c);
    const since = c.req.query("since");
    if (since && Number(since) !== d.updatedAt) return { pictures: [], why: "The design changed. Read it again for the current frames." };
    const width = c.req.query("width") === undefined ? undefined : Number(c.req.query("width"));
    if (width !== undefined && (!Number.isSafeInteger(width) || width < 1)) throw new DesignError("Invalid preview width");
    const ids = new Set((c.req.query("frames") ?? "").split(",").filter(Boolean));
    let result: PageLook;
    if (d.native && width) {
      if (!framesReady(d.native)) return { pictures: [], why: "The Designer is still saving the frames." };
      result = { pictures: [] };
      // Keep one full-size PNG in memory at a time. Use the saved revision, including its custom fonts.
      for (const [i, frame] of d.native.frames.entries()) {
        if (ids.size && !ids.has(String(frame.id ?? i + 1))) continue;
        const preview = await viewingCopy(await readFile(nativeFrame(d, i)), width);
        result.pictures.push({ page: i + 1, spills: [], ...preview });
        if (result.pictures.length === LOOK_FRAMES) break;
      }
    } else {
      const { pages } = await framesForAi(c.get("user"), d);
      const requested = [...ids].map((id) => pages.findIndex((p) => !p.loose && p.id === id) + 1).filter(Boolean);
      const which = (ids.size ? requested : pages.flatMap((p, k) => p.loose ? [] : [k + 1])).slice(0, LOOK_FRAMES);
      if (!which.length) return { pictures: [], why: "No matching frames." };
      const fonts = Object.fromEntries((await fontsOf(d.owner)).map((f) => [f.family, fontFile(d.owner, f)]));
      result = await pagePictures(d, pages, which, picturesOf(d.owner, d.id), fonts);
      if (width) {
        const pictures: PageLook["pictures"] = [];
        for (const p of result.pictures) {
          if (p.jpeg) pictures.push({ ...p, ...await viewingCopy(Buffer.from(p.jpeg, "base64"), width) });
        }
        result = { ...result, pictures };
      }
    }
    if ((await mine(c)).updatedAt !== d.updatedAt) return { pictures: [], why: "The design changed during drawing. Read it again for the current frames." };
    return result;
  }),
);

/** The task and the window serialize on the same design. A late drawing can never replace a newer preview. */
export function keepDesignLook(owner: string, input: DesignPagesInput, look: PageLook): Promise<void> {
  const dir = path.dirname(input.to);
  const id = path.basename(dir);
  return inTurn(`design:${id}`, async () => {
    const d = await read(owner, id);
    if (!d || d.updatedAt !== input.revision) return;
    await mkdir(dir, { recursive: true });
    const tmp = `${input.to}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify({ key: input.key, look }));
      await rename(tmp, input.to);
    } finally {
      await rm(tmp, { force: true });
    }
  });
}

designsApp.get("/:id/pictures/requests/:request", (c) =>
  answer(c, async () => {
    const d = await mine(c);
    const request = c.req.param("request");
    if (!/^[a-f0-9]{64}$/.test(request)) throw new DesignError("Not found", 404);
    const id = d.pictureRequests?.[request];
    if (id) return { id, request };
    const task = taskFor("frame", pictureRef(d.id, request));
    if (!task || task.actor !== d.owner) throw new DesignError("Picture request not found. Request it again.", 404);
    if (task.state === "failed") throw new DesignError(failedPicture, 502);
    const target = (task.input as { data: PictureTarget }).data;
    if (task.state === "done" || target.revision !== canvasRevision(d)) throw new DesignError(changedPicture, 409);
    return { request, wait: taskWaitLine(task) ?? FRAME_SOON };
  }),
);

designsApp.post("/:id/pictures", (c) =>
  answer(c, async () => {
    const first = await mine(c);
    const b = await body(c);
    let picture: { bytes: Buffer; ext: string; asked?: unknown };
    if (typeof b.version === "string") {
      if (b.t !== undefined && !(typeof b.t === "number" && Number.isFinite(b.t) && b.t >= 0)) throw new DesignError("Give a time in seconds");
      const request = digest([first.id, b.version, b.t === undefined ? null : Math.round(b.t * 1000)]);
      const existing = first.pictureRequests?.[request];
      if (existing) return { id: existing, request, updatedAt: first.updatedAt, was: first.updatedAt };
      if (first.pictures.length >= DESIGN_LIMITS.pictures) throw new DesignError(`A design holds up to ${DESIGN_LIMITS.pictures} pictures: remove one first`);
      const target = { owner: first.owner, design: first.id, version: b.version, request, revision: canvasRevision(first) };
      const waitMs = b.wait === true ? FRAME_WAIT_MS : 0;
      try {
        if (b.t !== undefined) await videoFrame(first.owner, b.version, b.t, waitMs, target);
        else {
          const photo = await libraryPhoto(first.owner, b.version, waitMs, target);
          if (photo.bytes.length) {
            const saved = await attachPicture(target, photo.bytes, photo.ext);
            if (saved) return { ...saved, request };
          }
        }
      } catch (e) {
        if (waitMs && e instanceof DesignError && e.more?.code === "waiting") return { request, wait: e.message };
        throw e;
      }
      const now = await mine(c);
      const id = now.pictureRequests?.[request];
      if (!id) throw new DesignError(changedPicture, 409);
      return { id, request, updatedAt: now.updatedAt, was: first.updatedAt };
    } else {
      let sent: ReturnType<typeof parsePictureUpload>;
      try {
        sent = parsePictureUpload(b);
      } catch (e) {
        throw new DesignError(e instanceof Error ? e.message : String(e));
      }
      picture = { bytes: sent.bytes, ext: PICTURE_EXT[sent.type], asked: b.id };
    }
    return designTurn(c)(async () => {
      const d = await mine(c);
      if (d.pictures.length >= DESIGN_LIMITS.pictures) throw new DesignError(`A design holds up to ${DESIGN_LIMITS.pictures} pictures: remove one first`);
      const id = await addPicture(d, picture.bytes, picture.ext, b.generated === true ? "generated" : undefined, picture.asked);
      // `was`: the window that sent it knows the design is newer only by this picture when it knew `was`
      const was = d.updatedAt;
      const updatedAt = stamp(d);
      await save({ ...d, updatedAt });
      return { id, updatedAt, was };
    });
  }),
);

/** The longest side a cut-out is kept at when it comes back too heavy to keep whole: more than any frame shows. */
const CUT_SIDE = 2560;

/** The picture `pid` of the design as bytes a Mac takes (a WebP goes as a PNG), with `tmp` free for the work. */
async function forMac(d: Design, pid: string, tmp: string): Promise<Buffer> {
  if (!PICTURE.test(pid) || !d.pictures.includes(pid)) throw new DesignError("Not found", 404);
  const dir = picturesOf(d.owner, d.id);
  if (!pid.endsWith(".webp")) return readFile(path.join(dir, pid));
  if (!(await pictureInto(d.owner, { files: { src: path.join(dir, pid) }, out: ["-f", "image2", "-c:v", "png"], ext: "png", to: tmp }))) throw new DesignError("That picture could not be read");
  return readFile(tmp);
}

/** A PNG a Mac or Gemini made, kept smaller when it is over a picture's cap (a cut-out is often several times its photo's weight). */
async function keepable(png: Buffer, tmp: string, what: string): Promise<Buffer> {
  if (png.length <= DESIGN_LIMITS.pictureBytes) return png;
  await mkdir(path.dirname(tmp), { recursive: true });
  const whole = `${tmp}.whole.png`;
  await writeFile(whole, png);
  const made = await pictureInto("", { files: { src: whole }, vf: `scale=w='min(${CUT_SIDE},iw)':h='min(${CUT_SIDE},ih)':force_original_aspect_ratio=decrease`, out: ["-f", "image2", "-c:v", "png"], ext: "png", to: tmp }).finally(() => rm(whole, { force: true }));
  if (!made) throw new DesignError(`${what} could not be made smaller`);
  const out = await readFile(tmp);
  if (out.length > 2 * DESIGN_LIMITS.pictureBytes) throw new DesignError(`${what} is too large to keep in a design`);
  return out;
}

/** What a Mac was asked for, or why not: no Mac of theirs on comes with `code: "no_mac"` and the Mac that is not reachable, so a page can say so and do it on the Mac it is open on. */
const fromMac = async <T>(ask: Promise<T>): Promise<T> => {
  try {
    return await ask;
  } catch (e) {
    if (e instanceof NoMac) throw new DesignError(e.message, 400, { code: "no_mac", ...(e.device ? { device: e.device } : {}) });
    throw new DesignError(e instanceof Error ? e.message : String(e));
  }
};

/** What Gemini Nano Banana 3 was asked for, translated into a clean DesignError. */
const fromGemini = async <T>(ask: Promise<T>): Promise<T> => {
  try {
    return await ask;
  } catch (e) {
    if (e instanceof GeminiKeyError) throw new DesignError(e.message, 400, { code: "needs_key" });
    if (e instanceof NanoBananaError) throw new DesignError(e.message, e.status === 502 ? 502 : 400);
    throw new DesignError(e instanceof Error ? e.message : String(e));
  }
};

/** File extension matching the real magic bytes of an image buffer. */
const extOf = (bytes: Buffer): "png" | "jpg" | "webp" => {
  const mime = imageMime(bytes);
  return mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
};

/** Read an existing picture of `d` as raw bytes + MIME type. */
async function readDesignPicture(d: Design, pid: string): Promise<RawImage> {
  if (!PICTURE.test(pid) || !d.pictures.includes(pid)) throw new DesignError("Not found", 404);
  const bytes = await readFile(path.join(picturesOf(d.owner, d.id), pid));
  return { bytes, mime: imageMime(bytes) };
}

/** Read up to `max` reference pictures that exist on `d`. */
async function readReferences(d: Design, ids: unknown, max = 14): Promise<RawImage[]> {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const out: RawImage[] = [];
  for (const raw of ids) {
    if (out.length >= max) break;
    if (typeof raw !== "string" || !PICTURE.test(raw) || seen.has(raw) || !d.pictures.includes(raw)) continue;
    seen.add(raw);
    const bytes = await readFile(path.join(picturesOf(d.owner, d.id), raw)).catch(() => null);
    if (bytes) out.push({ bytes, mime: imageMime(bytes) });
  }
  return out;
}

const genSizeOf = (v: unknown): Nb3GenSize => (v === "1K" || v === "2K" || v === "4K" ? v : "2K");
const upscaleSizeOf = (v: unknown): Nb3UpscaleSize => (v === "2K" || v === "4K" || v === "8K" ? v : "4K");
const aspectRatioOf = (v: unknown): Nb3AspectRatio | undefined =>
  typeof v === "string" && (NB3_ASPECT_RATIOS as readonly string[]).includes(v) ? (v as Nb3AspectRatio) : undefined;
const hexListOf = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && /^#[0-9a-f]{6}$/i.test(x.trim())).slice(0, 8) : [];

/** Commit one or more new pictures inside the design's write turn, rolling back files on error. */
async function commitPictures<T>(
  c: C,
  d: Pick<Design, "owner" | "id">,
  origin: PictureOrigin | undefined,
  write: (now: Design, add: (bytes: Buffer, ext?: "png" | "jpg" | "webp") => Promise<string>) => Promise<T>,
): Promise<{ value: T; updatedAt: number; was: number }> {
  return designTurn(c)(async () => {
    const now = await read(d.owner, d.id);
    // deleted while the picture was being made: it stays deleted
    if (!now) throw new DesignError("Not found", 404);
    if (now.pictures.length >= DESIGN_LIMITS.pictures) throw new DesignError(`A design holds up to ${DESIGN_LIMITS.pictures} pictures: remove one first`);
    const had = now.pictures.length;
    try {
      const value = await write(now, (bytes, ext) => addPicture(now, bytes, ext ?? extOf(bytes), origin));
      const was = now.updatedAt;
      const updatedAt = stamp(now);
      await save({ ...now, updatedAt });
      return { value, updatedAt, was };
    } catch (e) {
      await Promise.all(now.pictures.slice(had).map((pid) => rm(path.join(picturesOf(now.owner, now.id), pid), { force: true })));
      throw e;
    }
  });
}

// Generate a new picture, transparent cutout, or layered SVG inside the design via Gemini Nano Banana 3.
designsApp.post("/:id/pictures/generate", (c) =>
  answer(c, async (): Promise<PictureGenerateAnswer> => {
    const d = await mine(c);
    if (d.pictures.length >= DESIGN_LIMITS.pictures) throw new DesignError(`A design holds up to ${DESIGN_LIMITS.pictures} pictures: remove one first`);
    const b = await body(c);
    const prompt = typeof b.prompt === "string" ? b.prompt.trim().slice(0, 4000) : "";
    if (!prompt) throw new DesignError("Describe the picture to generate");
    const size = genSizeOf(b.size);
    const aspectRatio = aspectRatioOf(b.aspectRatio);
    const hexColors = hexListOf(b.hexColors);
    const previousInteractionId = typeof b.previousInteractionId === "string" && b.previousInteractionId.trim() ? b.previousInteractionId.trim().slice(0, 200) : undefined;
    const tmp = path.join(picturesOf(d.owner, d.id), `.gen-${randomBytes(6).toString("hex")}.png`);
    try {
      if (b.svg === true) {
        const made = await fromGemini(
          generateLayeredSvgPicture(d.owner, { prompt, aspectRatio, size, hexColors, signal: c.req.raw.signal }),
        );
        const preview = await keepable(made.previewPng, tmp, "The generated graphic");
        const bgBytes = made.background ? await keepable(made.background, tmp, "The background") : undefined;
        const pieceBufs: Buffer[] = [];
        for (const p of made.pieces) pieceBufs.push(await keepable(p.png, tmp, "A layer"));
        const { value, updatedAt, was } = await commitPictures(c, d, "generated", async (now, add) => {
          const id = await add(preview);
          const background = bgBytes && now.pictures.length < DESIGN_LIMITS.pictures ? await add(bgBytes) : undefined;
          const pieces: LayeredSvgParts["pieces"] = [];
          for (let i = 0; i < made.pieces.length && now.pictures.length < DESIGN_LIMITS.pictures; i++) {
            const p = made.pieces[i]!;
            pieces.push({ ...p.box, picture: await add(pieceBufs[i]!), ...(p.name ? { name: p.name } : {}) });
          }
          return { id, svg: { background, pieces, lines: made.lines, ...(made.drawing ? { drawing: made.drawing } : {}), rawSvg: made.rawSvg } };
        });
        return { ...value, width: made.width, height: made.height, interactionId: made.interactionId, updatedAt, was };
      }

      const references = await readReferences(d, b.references, 14);
      const made = await fromGemini(
        generatePicture(d.owner, {
          prompt,
          transparent: b.transparent === true,
          aspectRatio,
          size,
          references,
          hexColors,
          previousInteractionId,
          signal: c.req.raw.signal,
        }),
      );
      const kept = await keepable(made.png, tmp, "The generated picture");
      const { value: id, updatedAt, was } = await commitPictures(c, d, "generated", (_now, add) => add(kept));
      return { id, width: made.width, height: made.height, interactionId: made.interactionId, updatedAt, was };
    } finally {
      await rm(tmp, { force: true });
    }
  }),
);

// Edit an existing design picture with a prompt, optional binary mask PNG, HEX colours, or reference pictures.
designsApp.post("/:id/pictures/:pid/edit", (c) =>
  answer(c, async (): Promise<PictureEditAnswer> => {
    const d = await mine(c);
    if (d.pictures.length >= DESIGN_LIMITS.pictures) throw new DesignError(`A design holds up to ${DESIGN_LIMITS.pictures} pictures: remove one first`);
    const pid = c.req.param("pid");
    const base = await readDesignPicture(d, pid);
    const b = await body(c);
    const prompt = typeof b.prompt === "string" ? b.prompt.trim().slice(0, 4000) : "";
    if (!prompt) throw new DesignError("Describe the edit to make");
    let maskPng: Buffer | undefined;
    if (typeof b.mask === "string" && b.mask.trim()) {
      const stripped = b.mask.replace(/^data:image\/png;base64,/i, "").trim();
      if (stripped.length > 34_000_000) throw new DesignError("The mask is too large");
      maskPng = Buffer.from(stripped, "base64");
    }
    const references = await readReferences(d, b.references, 12);
    const hexColors = hexListOf(b.hexColors);
    const size = genSizeOf(b.size);
    const previousInteractionId = typeof b.previousInteractionId === "string" && b.previousInteractionId.trim() ? b.previousInteractionId.trim().slice(0, 200) : undefined;
    const tmp = path.join(picturesOf(d.owner, d.id), `.edit-${randomBytes(6).toString("hex")}.png`);
    try {
      const made = await fromGemini(
        editPicture(d.owner, base, {
          prompt,
          maskPng,
          transparent: b.transparent === true,
          size,
          references,
          hexColors,
          previousInteractionId,
          signal: c.req.raw.signal,
        }),
      );
      const kept = await keepable(made.png, tmp, "The edited picture");
      const { value: id } = await commitPictures(c, d, editedOrigin(d, pid), (_now, add) => add(kept));
      return { id, width: made.width, height: made.height, interactionId: made.interactionId };
    } finally {
      await rm(tmp, { force: true });
    }
  }),
);

// Direct upsampling (2K / 4K / 8K) via Gemini Nano Banana 3 (`task: "upscale"`).
designsApp.post("/:id/pictures/:pid/upscale", (c) =>
  answer(c, async (): Promise<PictureUpscaleAnswer> => {
    const d = await mine(c);
    if (d.pictures.length >= DESIGN_LIMITS.pictures) throw new DesignError(`A design holds up to ${DESIGN_LIMITS.pictures} pictures: remove one first`);
    const pid = c.req.param("pid");
    const base = await readDesignPicture(d, pid);
    const b = await body(c);
    const size = upscaleSizeOf(b.size);
    const made = await fromGemini(upscaleWithGemini(d.owner, base, size, c.req.raw.signal));
    // Preserve full upscaled detail up to 4x pictureBytes; only reject truly enormous files
    if (made.png.length > 4 * DESIGN_LIMITS.pictureBytes) throw new DesignError("The upscaled picture is too large to keep in a design");
    const { value: id } = await commitPictures(c, d, editedOrigin(d, pid), (_now, add) => add(made.png));
    return { id, width: made.width, height: made.height };
  }),
);

// A picture of the design with its background taken away (or a named object extracted), as a new picture of the design.
// Uses a paired Mac when available (`engine: "mac"` or `"auto"`), or Gemini Nano Banana 3 (`engine: "gemini"`, when
// `subject` is specified, or automatically when no Mac is online and a Gemini key is configured).
designsApp.post("/:id/pictures/:pid/cutout", (c) =>
  answer(c, async () => {
    const d = await mine(c);
    if (d.pictures.length >= DESIGN_LIMITS.pictures) throw new DesignError(`A design holds up to ${DESIGN_LIMITS.pictures} pictures: remove one first`);
    const b = await body(c);
    const engine = b.engine === "mac" || b.engine === "gemini" ? b.engine : "auto";
    const subject = typeof b.subject === "string" ? b.subject.trim().slice(0, 300) : "";
    const keepPosition = b.keepPosition !== false;
    const pid = c.req.param("pid");
    const useGemini = engine === "gemini" || !!subject || (engine === "auto" && !!cutoutMissing(d.owner, CUTOUT_KIND) && hasGeminiKey(d.owner));
    const tmp = path.join(picturesOf(d.owner, d.id), `.cut-${randomBytes(6).toString("hex")}.png`);
    try {
      const raw = useGemini
        ? (await fromGemini(cutOutWithGemini(d.owner, await readDesignPicture(d, pid), { subject: subject || undefined, keepPosition, signal: c.req.raw.signal }))).png
        : await fromMac(cutOut(d.owner, await forMac(d, pid, tmp)));
      const cut = await keepable(raw, tmp, "The cut-out");
      const { value: id } = await commitPictures(c, d, useGemini ? editedOrigin(d, pid) : d.pictureOrigins?.[pid], (_now, add) => add(cut));
      return { id };
    } finally {
      await rm(tmp, { force: true });
    }
  }),
);

/**
 * A picture split into editable layers: either by a Mac of the person's own (lib/cutouts.ts) or by Gemini Nano Banana 3
 * layer decomposition (lib/nano-banana.ts) with inpainted background, named transparent layers, and editable text.
 */
designsApp.post("/:id/pictures/:pid/split", (c) =>
  answer(c, async (): Promise<SplitAnswer> => {
    const d = await mine(c);
    if (d.pictures.length >= DESIGN_LIMITS.pictures) throw new DesignError(`A design holds up to ${DESIGN_LIMITS.pictures} pictures: remove one first`);
    const b = await body(c);
    const engine = b.engine === "mac" || b.engine === "gemini" ? b.engine : "auto";
    const layers = Array.isArray(b.layers) ? b.layers.filter((x): x is string => typeof x === "string" && !!x.trim()).slice(0, 5) : [];
    const extractText = b.extractText !== false;
    const size = genSizeOf(b.size);
    const pid = c.req.param("pid");
    const useGemini = engine === "gemini" || layers.length > 0 || (engine === "auto" && !!cutoutMissing(d.owner, SPLIT_KIND) && hasGeminiKey(d.owner));
    const tmp = path.join(picturesOf(d.owner, d.id), `.split-${randomBytes(6).toString("hex")}.png`);
    try {
      const made: { layout: { lines: SplitAnswer["lines"]; pieces: { x: number; y: number; w: number; h: number }[] }; background: Buffer; pieces: Buffer[]; names?: string[] } = useGemini
        ? await fromGemini(decomposeWithGemini(d.owner, await readDesignPicture(d, pid), { layers, extractText, size, signal: c.req.raw.signal }))
        : await fromMac(splitPicture(d.owner, await forMac(d, pid, tmp)));
      // made small enough to keep outside the turn (making a picture smaller takes a while): the biggest pieces there may be room for
      const bySize = made.layout.pieces.map((box, n) => ({ ...box, n })).sort((a, b2) => b2.w * b2.h - a.w * a.h);
      const behind = await keepable(made.background, tmp, "The picture behind");
      const kept: Buffer[] = [];
      for (const { n } of bySize.slice(0, Math.max(0, DESIGN_LIMITS.pictures - 1 - d.pictures.length))) kept[n] = await keepable(made.pieces[n]!, tmp, "A piece");
      const { value } = await commitPictures(c, d, useGemini ? editedOrigin(d, pid) : d.pictureOrigins?.[pid], async (now, add) => {
        const background = await add(behind);
        const room = DESIGN_LIMITS.pictures - now.pictures.length;
        const biggest = bySize.slice(0, room).sort((a, b2) => a.n - b2.n);
        const pieces: SplitAnswer["pieces"] = [];
        for (const { n, ...box } of biggest) {
          const name = made.names?.[n];
          pieces.push({ ...box, picture: await add((kept[n] ??= await keepable(made.pieces[n]!, tmp, "A piece"))), ...(name ? { name } : {}) });
        }
        return { background, pieces, lines: made.layout.lines };
      });
      return value;
    } finally {
      await rm(tmp, { force: true });
    }
  }),
);

// Remove an unused picture (e.g. a discarded Picture Studio draft) if no page layer, fill, or override references it.
designsApp.delete("/:id/pictures/:pid", (c) =>
  answer(c, async () => {
    const pid = c.req.param("pid");
    if (!PICTURE.test(pid)) throw new DesignError("Not found", 404);
    return designTurn(c)(async () => {
      const now = await mine(c);
      if (!now.pictures.includes(pid) || JSON.stringify(now.pages).includes(pid)) return { removed: false };
      if (now.pictureOrigins) delete now.pictureOrigins[pid];
      if (now.pictureRequests)
        for (const [key, id] of Object.entries(now.pictureRequests)) if (id === pid) delete now.pictureRequests[key];
      await save({ ...now, pictures: now.pictures.filter((p) => p !== pid), updatedAt: stamp(now) });
      await rm(path.join(picturesOf(now.owner, now.id), pid), { force: true });
      return { removed: true };
    });
  }),
);

/**
 * A frame drawn as a PNG for the video editor (a text clip, contracts/editor.ts EdjDesignSource): kept by its content
 * in $DATA_DIR/designs/<owner>/<id>/renders/, so a new drawing is a new file and a draft that uses an older one stays
 * right. The editor's worker fetches it from inside the owner's designs folder; a deleted design takes them with it.
 */
const RENDER = /^[0-9a-f]{20}\.png$/;
const rendersOf = (d: Design) => path.join(picturesOf(d.owner, d.id), "renders");
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A PNG's size from its header, or null when it is not a PNG. */
export const pngSize = (b: Buffer): { w: number; h: number } | null =>
  b.length > 24 && b.subarray(0, 8).equals(PNG_MAGIC) && b.toString("latin1", 12, 16) === "IHDR" ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } : null;

designsApp.post("/:id/renders", (c) =>
  answer(c, async () => {
    const d = await mine(c);
    // drawn for a timeline of the workspace the window is in: a design kept in another one is not there
    const keep = await inCurrentWorkspace(c.get("user"));
    if (keep && !keep(d.project)) throw new DesignError("Not found", 404);
    const b = await body(c);
    let bytes: Buffer | null;
    if (d.native) {
      const n = b.nativeFrame;
      if (b.at !== d.native.at || typeof n !== "number" || !Number.isInteger(n) || !d.native.frames[n] || !framesReady(d.native))
        throw new DesignError("Open the design again to finish drawing the title.", 409);
      bytes = await readFile(nativeFrame(d, n)).catch(() => null);
      if (!bytes || (await mine(c)).native?.at !== d.native.at) throw new Changed(d);
    } else bytes = typeof b.png === "string" ? Buffer.from(b.png, "base64") : null;
    const size = bytes && pngSize(bytes);
    if (!bytes || !size) throw new DesignError("Send the frame as a PNG");
    if (size.w > PICTURE_SIDE_MAX || size.h > PICTURE_SIDE_MAX) throw new DesignError(`A frame's picture is at most ${PICTURE_SIDE_MAX} pixels a side`);
    const file = path.join(rendersOf(d), `${createHash("sha256").update(bytes).digest("hex").slice(0, 20)}.png`);
    await mkdir(rendersOf(d), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, file);
    return { path: file, ...size };
  }),
);

designsApp.get("/:id/renders/:name", async (c) => {
  const d = await read(c.get("user").username, c.req.param("id"));
  const name = c.req.param("name");
  const bytes = d && RENDER.test(name) ? await readFile(path.join(rendersOf(d), name)).catch(() => null) : null;
  return bytes ? c.body(new Uint8Array(bytes), 200, { "Content-Type": "image/png" }) : c.json({ error: "Not found" }, 404);
});

// A revision directory is populated before the metadata pointer changes. Pre-revision designs
// still read from the original folder. Only a complete set for the requested save is served.
const nativeDir = (d: Design) => path.join(picturesOf(d.owner, d.id), "native", d.native?.revision ?? "");
const nativeDoc = (d: Design) => path.join(nativeDir(d), "document.figcraft");
const nativeNodes = (d: Design) => path.join(nativeDir(d), "nodes.json");
const nativeFrame = (d: Design, n: number) => path.join(nativeDir(d), `frame-${n}.png`);
const nativeVideo = (d: Design, n: number) =>
  path.join(nativeDir(d), `frame-${n}${d.native?.frames[n]?.videoVersion === 1 ? "-v1" : ""}.mp4`);

async function whole(file: string, bytes: Buffer | string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, bytes);
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

designsApp.get("/:id/native", (c) => designTurn(c)(async () => {
  const d = await read(c.get("user").username, c.req.param("id"));
  if (c.req.query("v") && Number(c.req.query("v")) !== d?.native?.at) return c.json({ error: "The design changed. Open it again." }, 409);
  const bytes = d?.native ? await readFile(nativeDoc(d)).catch(() => null) : null;
  return bytes ? c.body(new Uint8Array(bytes), 200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" }) : c.json({ error: "Not found" }, 404);
}));

designsApp.put("/:id/native", (c) =>
  answer(c, async () => {
    const bytes = Buffer.from(await c.req.arrayBuffer());
    if (bytes.length > DESIGN_LIMITS.nativeBytes) throw new DesignError(`A design's document can be up to ${DESIGN_LIMITS.nativeBytes / 1_000_000} MB`);
    const query = c.req.query();
    const page = query.page === undefined ? undefined : Number(query.page);
    const { frames, nodes } = await designerDocument(bytes, page).catch(() => {
      throw new DesignError("The Designer document is incomplete or damaged. Export it again and retry.");
    });
    const revision = query.revision ?? randomUUID();
    if (!UUID.test(revision)) throw new DesignError("Invalid save");
    if (query.frames !== undefined && Number(query.frames) !== frames.length)
      throw new DesignError(`The document has ${frames.length} frames. Send one PNG for each frame in reading order.`);
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID.test(id)) throw new DesignError("Invalid design");
    return designTurn(c)(async () => {
      let d = await read(user.username, id);
      if (d?.native?.revision === revision) {
        // A retry may resume an interrupted handoff, never change the bytes under an existing revision.
        if (page !== d.native.page || !(await readFile(nativeDoc(d))).equals(bytes)) throw new Changed(d);
        return d;
      }
      const creating = !d;
      if (!d) {
        if (query.create !== "1") throw new DesignError("Not found", 404);
        const format = formatOf("portrait")!;
        const project = await currentWorkspaceId(user);
        const now = Date.now();
        d = { id, owner: user.username, name: "Untitled design", kind: format.kind, format: format.id, width: format.w, height: format.h,
          pages: [], pictures: [], createdAt: now, updatedAt: now, ...(project ? { project } : {}) };
      } else {
        if (query.create === "1" || (d.native ? Number(query.since) !== d.native.at : Number(query.since ?? 0) !== 0 || Number(query.source) !== d.updatedAt))
          throw new Changed(d);
      }
      const at = stamp(d);
      const next: Design = { ...d, name: designName(query.name ?? "") || d.name,
        native: { revision, at, size: bytes.length, page, frames }, updatedAt: at };
      try {
        await whole(nativeDoc(next), bytes);
        // Keep just the last scene graph for comparison. Reopening an older design
        // needs one read of its archive, subsequent edits never reread the videos.
        await whole(nativeNodes(next), JSON.stringify(nodes));
        const piece = pieceOf(next);
        if (creating) await saveNew(next);
        else if (piece && query.workshopVersion !== undefined) {
          // The signed command can be run much later. Check the words under the
          // same lock as Workshop edits, right through publishing this revision.
          await withWorkshopSession(piece.session, async () => {
            const source = await slidesOf(user, piece.session, piece.doc).catch((error) => {
              if (error instanceof DesignError) return null;
              throw error;
            });
            const version = source ? workshopVersion(source.slides) : "unavailable";
            if (query.workshopVersion !== version) throw new Changed(d);
            await save(next);
          });
        } else if (d.native && query.revision === undefined) {
          // Signed assistant uploads always supply their own retryable revision (picture-link).
          const old = await readFile(nativeNodes(d), "utf8").catch(() => null);
          const prior = old ? JSON.parse(old) as typeof nodes : (await designerDocument(await readFile(nativeDoc(d)))).nodes;
          await saveManual(d, next, changedItems(nativeItems(prior), nativeItems(nodes)));
        } else await save(next);
      } catch (e) {
        await rm(nativeDir(next), { recursive: true, force: true }).catch(() => {});
        if (creating) {
          // The caller chose the id. Only remove empty parent folders.
          await rmdir(path.dirname(nativeDir(next))).catch(() => {});
          await rmdir(picturesOf(next.owner, next.id)).catch(() => {});
        }
        throw e;
      }
      if (d.native?.revision) await rm(nativeDir(d), { recursive: true, force: true }).catch(() => {});
      else if (d.native) await Promise.all([nativeDoc(d), ...d.native.frames.map((_, i) => nativeFrame(d!, i))].map((file) => rm(file, { force: true }).catch(() => {})));
      return next;
    });
  }),
);

designsApp.put("/:id/native/frames/:n", (c) =>
  answer(c, async () => {
    const n = Number(c.req.param("n"));
    const bytes = Buffer.from(await c.req.arrayBuffer());
    const size = pngSize(bytes);
    if (!size?.w || !size.h || !completeFrame(bytes)) throw new DesignError("Send the complete frame as a PNG");
    if (size.w > PICTURE_SIDE_MAX || size.h > PICTURE_SIDE_MAX) throw new DesignError(`A frame's picture is at most ${PICTURE_SIDE_MAX} pixels a side`);
    return designTurn(c)(async () => {
      const d = await mine(c);
      if (!d.native?.revision || c.req.query("revision") !== d.native.revision) throw new Changed(d);
      const frame = d.native.frames[n];
      if (!Number.isInteger(n) || !frame) throw new DesignError("Choose a frame in this design");
      if (frame.w) {
        if (!(await readFile(nativeFrame(d, n))).equals(bytes)) throw new Changed(d);
        return d;
      }
      await whole(nativeFrame(d, n), bytes);
      const frames = d.native.frames.slice();
      // a frame that moves says how long with its picture, so the export names it a video before one is drawn
      const ms = Number(c.req.query("ms"));
      frames[n] = { ...frame, ...size, ...(Number.isSafeInteger(ms) && ms > 0 ? { ms } : {}) };
      return save({ ...d, native: { ...d.native, frames }, updatedAt: stamp(d) });
    });
  }),
);

// A frame that moves, as the MP4 the Designer drew of it (the Mac app at an export, or the account's AI with the
// document it hands in): kept beside its picture, for the same save.
designsApp.put("/:id/native/frames/:n/video", (c) =>
  answer(c, async () => {
    const n = Number(c.req.param("n"));
    const bytes = Buffer.from(await c.req.arrayBuffer());
    if (bytes.length > DESIGN_LIMITS.nativeBytes) throw new DesignError(`A frame's video can be up to ${DESIGN_LIMITS.nativeBytes / 1_000_000} MB`);
    // how long it plays is read from the file, never taken on the sender's word
    const ms = mp4Length(bytes);
    if (!ms) throw new DesignError("Send the complete frame as an MP4");
    return designTurn(c)(async () => {
      const d = await mine(c);
      if (!d.native?.revision || c.req.query("revision") !== d.native.revision) throw new Changed(d);
      const frame = d.native.frames[n];
      if (!Number.isInteger(n) || !frame) throw new DesignError("Choose a frame in this design");
      // Only an audio-aware render may replace a legacy MP4. Once published, that version is immutable too.
      const upgrade = c.req.query("videoVersion") === "1" && !frame.videoVersion;
      if (frame.video && !upgrade) {
        if (!(await readFile(nativeVideo(d, n))).equals(bytes)) throw new Changed(d);
        return d;
      }
      // with what its other frames keep: one design holds so much video and no more, however many frames it has
      const kept = await Promise.all(d.native.frames.map((f, i) => (i !== n && f.video ? stat(nativeVideo(d, i)).then((file) => file.size, () => 0) : 0)));
      if (kept.reduce((sum, size) => sum + size, bytes.length) > DESIGN_LIMITS.videoBytes) {
        throw new DesignError(`A design's videos can be up to ${DESIGN_LIMITS.videoBytes / 1_000_000} MB together`);
      }
      const frames = d.native.frames.slice();
      frames[n] = { ...frame, ms, video: true, ...(upgrade ? { videoVersion: 1 as const } : {}) };
      const next = { ...d, native: { ...d.native, frames }, updatedAt: stamp(d) };
      // Publish the new path only after the file is complete. A failed save leaves the old video readable.
      await whole(nativeVideo(next, n), bytes);
      const saved = await save(next);
      if (frame.video) await rm(nativeVideo(d, n), { force: true }).catch(() => {});
      return saved;
    });
  }),
);

designsApp.get("/:id/native/frames/:n/video", async (c) => {
  const d = await read(c.get("user").username, c.req.param("id"));
  const n = Number(c.req.param("n"));
  if (c.req.query("v") && Number(c.req.query("v")) !== d?.native?.at) return c.json({ error: "The design changed. Try exporting again." }, 409);
  if (!d?.native || !Number.isInteger(n) || !d.native.frames[n]?.video) return c.json({ error: "This frame has no video yet" }, 404);
  return sendFile(c, nativeVideo(d, n), "video/mp4", undefined, "private, no-cache");
});

designsApp.get("/:id/native/frames/:n", (c) => designTurn(c)(async () => {
  const d = await read(c.get("user").username, c.req.param("id"));
  const n = Number(c.req.param("n"));
  if (c.req.query("v") && Number(c.req.query("v")) !== d?.native?.at) return c.json({ error: "The design changed. Try exporting again." }, 409);
  // Only an explicit export of a specific save may read an individual finished
  // slide early. Galleries still switch to the complete set together.
  const selected = c.req.query("selected") === "1" && Number(c.req.query("v")) === d?.native?.at;
  const bytes = d?.native && Number.isInteger(n) && d.native.frames[n]?.w && (selected || framesReady(d.native)) ? await readFile(nativeFrame(d, n)).catch(() => null) : null;
  return bytes ? c.body(new Uint8Array(bytes), 200, { "Content-Type": "image/png", "Cache-Control": "private, no-cache" }) : c.json({ error: "The pictures are not ready yet" }, 404);
}));

designsApp.get("/:id/pictures/:pid", async (c) => {
  const d = await read(c.get("user").username, c.req.param("id"));
  const pid = c.req.param("pid");
  if (!d || !PICTURE.test(pid) || !d.pictures.includes(pid)) return c.json({ error: "Not found" }, 404);
  const bytes = await readFile(path.join(picturesOf(d.owner, d.id), pid)).catch(() => null);
  if (!bytes) return c.json({ error: "Not found" }, 404);
  return c.body(new Uint8Array(bytes), 200, { "Content-Type": TYPE[pid.split(".")[1]!]!, "Cache-Control": "private, max-age=31536000, immutable" });
});

async function attachOutputThumb(libraryId: string, versionId: string, pngPath: string): Promise<void> {
  const db = libraryDb();
  if (!db.prepare("SELECT 1 FROM output_versions WHERE id = ?").get(versionId)) return;
  if (db.prepare("SELECT 1 FROM output_files WHERE version_id = ? AND kind = 'thumb'").get(versionId)) return;
  const st = await stat(pngPath).catch(() => null);
  if (!st?.isFile() || !st.size) return;
  const key = `libraries/${libraryId}/outputs/${versionId}/thumb.png`;
  await blobs.put(key, pngPath);
  db.prepare("INSERT OR IGNORE INTO output_files (version_id, kind, storage_key, bytes) VALUES (?, 'thumb', ?, ?)").run(versionId, key, st.size);
}

/**
 * Send a saved Designer design (all frames on the page, one named/id section, or chosen frame IDs) directly into
 * Finals as one piece, preserving mixed still PNG and video MP4 slides in document order and linking its Workshop
 * project and piece when present.
 */
designsApp.post("/:id/finals", async (c) => {
  const user = c.get("user");
  if (!mayChange(user, "media")) return c.json({ error: "You don't have permission to add to Finals" }, 403);
  return answer(c, async () => {
    const b = ((await c.req.json().catch(() => null)) ?? {}) as {
      frames?: unknown;
      section?: unknown;
      name?: unknown;
      pieceId?: unknown;
      posters?: unknown;
      kind?: unknown;
      session?: unknown;
      doc?: unknown;
      at?: unknown;
    };
    const d = await mine(c);
    if (!d.native) throw new DesignError("Open and save this design in Designer first so its slides are rendered.", 409);
    if (b.at !== undefined && Number(b.at) !== d.native.at) throw new DesignError("The design changed. Try sending to Finals again.", 409);

    const all = d.native.frames.map((frame, index) => ({ frame, index }));
    if (!all.length) throw new DesignError("This design has no slides to send to Finals.", 400);

    let chosen = all;
    if (b.frames !== undefined && b.section !== undefined) {
      throw new DesignError("Pass either frames or section, not both.", 400);
    }
    if (b.frames !== undefined) {
      if (!Array.isArray(b.frames) || !b.frames.length || !b.frames.every((x) => typeof x === "number" && Number.isInteger(x) && x >= 0)) {
        throw new DesignError("frames must be a non-empty list of frame IDs.", 400);
      }
      const want = new Set(b.frames as number[]);
      chosen = all.filter(({ frame }) => frame.id !== undefined && want.has(frame.id));
      if (chosen.length !== want.size) throw new DesignError("A requested frame is not on this page.", 400);
    } else if (b.section !== undefined && b.section !== null && String(b.section).trim() !== "") {
      const raw = String(b.section).trim();
      const num = /^\d+$/.test(raw) ? Number(raw) : null;
      const needle = raw.toLowerCase();
      chosen = all.filter(({ frame }) => {
        const s = frame.section;
        if (!s) return false;
        if (num !== null && (s.id === num || s.ancestors?.includes(num))) return true;
        return s.name.trim().toLowerCase() === needle;
      });
      if (!chosen.length) {
        const names = [...new Set(all.map(({ frame }) => frame.section?.name).filter((n): n is string => !!n))];
        throw new DesignError(
          names.length ? `No section named "${raw}" on this page. Available sections: ${names.join(", ")}.` : "This page has no named sections.",
          400,
        );
      }
    }

    const posters = b.posters === true;
    const prepared: Array<{ index: number; frame: NonNullable<Design["native"]>["frames"][number]; useVideo: boolean; file: string; png: string }> = [];
    for (const [i, { index, frame }] of chosen.entries()) {
      if (!frame.w || !frame.h) throw new DesignError(`Slide ${i + 1} (${frame.name}) is still being drawn. Save or export again.`, 409);
      const png = nativeFrame(d, index);
      if (!(await stat(png).then((s) => s.isFile() && s.size > 0, () => false))) {
        throw new DesignError(`Slide ${i + 1} (${frame.name}) has no rendered image yet. Save or export the design first.`, 409);
      }
      if (!posters && frame.ms && !frame.video) {
        throw new DesignError(`Slide ${i + 1} (${frame.name}) has video or motion that has not been exported yet. Export the design first, or send still images with posters: true.`, 409);
      }
      const useVideo = !posters && !!frame.video;
      const file = useVideo ? nativeVideo(d, index) : png;
      if (useVideo) {
        if (!(await stat(file).then((s) => s.isFile() && s.size > 0, () => false))) {
          throw new DesignError(`Slide ${i + 1} (${frame.name}) video file is missing. Export the design again.`, 409);
        }
        const small = belowHd(frame.w, frame.h);
        if (small) throw new DesignError(small, 409);
      }
      prepared.push({ index, frame, useVideo, file, png });
    }

    let pieceKind: PieceKind | null;
    if (b.kind === undefined) {
      pieceKind = prepared.length > 1 || d.kind === "carousel" ? "carousel" : null;
    } else if (b.kind === null || b.kind === "auto") {
      pieceKind = null;
    } else if (typeof b.kind === "string" && (PIECE_KINDS as readonly string[]).includes(b.kind)) {
      pieceKind = b.kind as PieceKind;
    } else {
      throw new DesignError(`kind must be one of ${PIECE_KINDS.join(", ")}.`, 400);
    }

    // Resolve Workshop link: explicit session/doc wins, else the Workshop piece this design was made from.
    let sessionId: string | undefined;
    let docId: string | undefined;
    let sessionProject: string | undefined;
    const requestedSession = typeof b.session === "string" && b.session.trim() ? b.session.trim() : undefined;
    const requestedDoc = typeof b.doc === "string" && b.doc.trim() ? b.doc.trim() : undefined;
    if (requestedSession) {
      const meta = await ownedSession(requestedSession, user);
      if (!meta) throw new DesignError("Workshop project not found.", 404);
      sessionId = meta.id;
      sessionProject = meta.projectId;
      if (requestedDoc) {
        const doc = await readDoc(meta.id, requestedDoc);
        if (!doc || doc.kind === "notes") throw new DesignError("No such piece in that Workshop project.", 404);
        docId = doc.id;
      }
    } else if (d.from && "session" in d.from) {
      const meta = await ownedSession(d.from.session, user);
      if (meta) {
        sessionId = meta.id;
        sessionProject = meta.projectId;
        const doc = await readDoc(meta.id, d.from.doc);
        if (doc && doc.kind !== "notes") docId = doc.id;
      }
    }

    const libraryId = await ensureLibrary(user.username, sessionProject ?? d.project ?? "");
    if (!libraryId) throw new DesignError("The Media Library is not set up for this workspace.", 409);

    const sectionNames = new Set(prepared.map((s) => s.frame.section?.name?.trim() || ""));
    const sharedSection = sectionNames.size === 1 ? [...sectionNames][0]! : "";
    const label = (typeof b.name === "string" && b.name.trim()) ? b.name.trim().slice(0, 120) : (sharedSection || d.name).slice(0, 120);
    const base = label.replace(/[^\p{L}\p{N} _-]+/gu, " ").trim().replace(/\s+/g, "-") || "design";
    const digits = Math.max(2, String(prepared.length).length);

    const requestedPieceId = typeof b.pieceId === "string" && b.pieceId.trim() ? b.pieceId.trim() : undefined;
    let pieceId: string;
    let createdNewPiece = false;
    if (requestedPieceId) {
      const checked = await checkFinalsPiece(user.username, libraryId, requestedPieceId);
      if (!checked.ok) throw new DesignError(checked.error, checked.code === "read_only" ? 409 : 404);
      pieceId = requestedPieceId;
    } else {
      const created = await createFinalsPiece(user.username, libraryId, label, pieceKind);
      if (!created.ok) throw new DesignError(created.error, 404);
      pieceId = created.pieceId;
      createdNewPiece = true;
    }

    let landed = 0;
    let waiting = 0;
    let waitingMessage: string | undefined;
    const items: Array<{ id?: string; index: number; frameId?: number; name: string; kind: "image" | "video"; versionId?: string | null; waiting?: true }> = [];

    try {
      for (const [i, slide] of prepared.entries()) {
        const filename = `${base}-${String(i + 1).padStart(digits, "0")}.${slide.useVideo ? "mp4" : "png"}`;
        const itemLabel = slide.frame.name?.trim() || `Slide ${i + 1}`;
        const out = await addToFinals(
          {
            owner: user.username,
            libraryId,
            label,
            pieceId,
            item: itemLabel,
            kind: "export",
            isImage: !slide.useVideo,
            pieceKind,
            quiet: true,
            width: slide.frame.w,
            height: slide.frame.h,
          },
          {
            file: slide.file,
            filename,
            ...(sessionId ? { session: sessionId } : {}),
            ...(docId ? { doc: docId } : {}),
          },
        );
        if (!out.ok) {
          if (out.code === "waiting") {
            waiting++;
            waitingMessage ??= out.error;
            items.push({ index: i + 1, ...(slide.frame.id !== undefined ? { frameId: slide.frame.id } : {}), name: itemLabel, kind: slide.useVideo ? "video" : "image", waiting: true });
            continue;
          }
          throw new DesignError(out.error, out.code === "no_access" || out.code === "not_found" ? 404 : 409);
        }
        landed++;
        if (slide.useVideo && out.versionId) {
          await attachOutputThumb(libraryId, out.versionId, slide.png).catch(() => {});
        }
        items.push({
          ...(out.itemId ? { id: out.itemId } : {}),
          index: i + 1,
          ...(slide.frame.id !== undefined ? { frameId: slide.frame.id } : {}),
          name: itemLabel,
          kind: slide.useVideo ? "video" : "image",
          versionId: out.versionId,
        });
      }
    } catch (err) {
      if (createdNewPiece && landed === 0 && waiting === 0) {
        libraryDb().prepare("DELETE FROM pieces WHERE id = ?").run(pieceId);
      }
      throw err;
    }

    let linked = false;
    if (sessionId) {
      linked = await linkFinalsPiece(pieceId, sessionId, docId, user.username, pieceKind);
    }
    if (!linked && (landed > 0 || createdNewPiece)) {
      await notifyFinalsChanged(user.username, libraryId);
    }

    return {
      ok: true,
      pieceId,
      label,
      kind: pieceKind,
      libraryId,
      slides: landed,
      waiting,
      linked,
      href: `/finals/${pieceId}`,
      ...(waitingMessage ? { message: waitingMessage } : {}),
      items,
    };
  });
});
