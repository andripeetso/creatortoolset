import type { DraggedClip } from "@/lib/chat-clips";
import type { AssistantImage, AssistantPaste, AssistantRef, InlineAttachment } from "@contracts/assistant";
import { PASTE_AS_FILE, fileBase64, shrinkImage } from "@/lib/workshop";
import { chunkedUpload } from "@/lib/uploads";
// What goes with an assistant message (Composer.tsx, AssistantDock.tsx): pictures and long pastes.

/** At most this many pictures go with one message. */
export const MAX_PICTURES = 6;
/** Longest side of a picture sent, and the size above which a screenshot goes as JPEG instead of PNG. */
const MAX_SIDE = 2000;
const MAX_PNG_BYTES = 4 * 1024 * 1024;

/** At most this many videos go with one message (MAX_FILES in api/assistant.ts). */
export const MAX_FILES = 5;

/** At most this many folders go with one message (MAX_PATHS in api/assistant.ts). */
export const MAX_FOLDERS = 5;

/** At most this many text/document files and total characters go with one message (MAX_PASTES, MAX_PASTED in api/assistant.ts). */
export const MAX_PASTES = 5;
export const MAX_PASTED = 200_000;

/**
 * A drop's files, with each dropped folder opened (and its folders) into the files inside it. In the Mac app a folder
 * comes as its path instead (`dropped` gives the drop's Finder items, nothing uploads), and each loose file has its path
 * too (`paths`); a browser sees neither, so there a folder's files upload like files dropped one by one. The entries are
 * taken before the first await: the drop's list is gone after the event.
 */
export async function droppedFiles(
  dt: DataTransfer,
  dropped?: () => Promise<Array<{ path: string; folder: boolean }> | undefined>,
): Promise<{ files: File[]; folder: boolean; folders: string[]; paths: Map<File, string> }> {
  const entries = Array.from(dt.items, (it) => it.webkitGetAsEntry?.() ?? null);
  const top = Array.from(dt.files);
  const items = (await dropped?.()) ?? [];
  const folders = items.filter((x) => x.folder).map((x) => x.path);
  // a loose file's path, by its name: only when one dropped item has it (two of the same name upload as they are);
  // one form of accented letters on both sides
  const paths = new Map<File, string>();
  const nfc = (n: string) => n.normalize("NFC");
  const pathOf = (f: File) => {
    const same = items.filter((x) => !x.folder && nfc(x.path.split("/").pop() ?? "") === nfc(f.name));
    if (same.length === 1) paths.set(f, same[0]!.path);
  };
  if (!entries.some((e) => e?.isDirectory)) {
    top.forEach(pathOf);
    return { files: top, folder: false, folders: [], paths };
  }
  const walk = async (e: FileSystemEntry): Promise<File[]> => {
    if (e.isFile) {
      const f = await new Promise<File>((ok, no) => (e as FileSystemFileEntry).file(ok, no));
      // its path in the drop ("folder/notes/a.md"): the standard field a folder pick fills, empty for a dropped entry
      if (!f.webkitRelativePath && e.fullPath) Object.defineProperty(f, "webkitRelativePath", { value: e.fullPath.replace(/^\/+/, "") });
      return [f];
    }
    const reader = (e as FileSystemDirectoryEntry).createReader();
    const out: File[] = [];
    // readEntries hands them over in batches (about 100) until an empty one
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((ok, no) => reader.readEntries(ok, no));
      if (!batch.length) return out;
      for (const b of batch) if (!b.name.startsWith(".")) out.push(...(await walk(b)));
    }
  };
  // with the folders' paths, only the loose files beside them are read
  const read = entries.filter((e): e is FileSystemEntry => !!e && !(folders.length && e.isDirectory));
  const all = (await Promise.all(read.map(async (e) => {
    const got = await walk(e);
    if (e.isFile) got.forEach(pathOf);
    return got;
  }))).flat();
  return { files: all.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })), folder: !folders.length, folders, paths };
}

/**
 * A video or recording in the box. In a browser it is kept here (`file`, in memory) and nothing is sent until Send: then
 * it uploads, `id` comes once the upload is made and the message goes (the server waits for the rest, api/assistant.ts);
 * `done` once it's all in. Dropped in the Mac app it has its `path` there instead and nothing uploads: the message names
 * the path.
 */
export type DraftFile = { key: string; name: string; size: number; pct: number; id?: string; done?: boolean; error?: string; path?: string; file?: File };
/** The draft keeps uploads and local files together until Send. A pending drop
 * holds its spot while the computer reads the files, even as typing continues. */
export type DraftItem = { key: string } & (
  | { kind: Exclude<InlineAttachment["kind"], "localFiles">; index: number }
  | { kind: "pending"; name: string }
);
export type DraftAttachment = DraftItem & { at: number };
export const readingFiles = (d: Draft) => d.inline?.some((m) => m.kind === "pending");
/** What's in the box: the words, pictures, long pastes (sent as files beside the words), videos, library clips, and tagged workspace items (`@` / `/`). */
export type Draft = { text: string; inline?: DraftAttachment[]; images: AssistantImage[]; pasted: AssistantPaste[]; files: DraftFile[]; folders: string[]; clips: DraggedClip[]; refs: AssistantRef[] };
export const EMPTY_DRAFT: Draft = { text: "", images: [], pasted: [], files: [], folders: [], clips: [], refs: [] };
export const draftEmpty = (d: Draft) => !d.text.trim() && !readingFiles(d) && !d.images.length && !d.pasted.length && !d.files.length && !d.folders.length && !d.clips.length && !d.refs.length;
/** A folder's last name, for its chip. */
export const folderName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
/** An upload started on Send but not made yet, or one failed: the message can't go yet (one not sent yet, or still uploading, can). */
export const filesPending = (d: Draft) => d.files.some((f) => (!f.id && !f.path && !f.file) || f.error);

/**
 * The videos dropped in the Mac app, by their path, while this page lives. One is sent to the server only when a tool
 * needs it there (a reply's `send`, api/assistant.ts askSend); after a reload it is gone and has to be dropped again.
 */
export const droppedByPath = new Map<string, File>();

/** An upload the dock started. Its X aborts it and deletes what reached the server. */
export type Upload = { ctl: AbortController; id?: string };
export function cancelUpload(u: Upload): void {
  u.ctl.abort();
  if (u.id) void fetch(`/api/assistant/files/${encodeURIComponent(u.id)}`, { method: "DELETE" }).catch(() => {});
}

/** One file up to the server in parts. Stopped before the server named it, it is deleted the moment it is named. */
export function uploadVideo(f: File, on: { pct: (n: number) => void; id: (id: string) => void; done: (id: string) => void; error: (why: string) => void }): Upload {
  const u: Upload = { ctl: new AbortController() };
  chunkedUpload<{ id: string }>("/api/assistant/files", "/api/assistant/files", f, { name: f.name || "Recording", mime: f.type }, on.pct, (id) => {
    u.id = id;
    if (u.ctl.signal.aborted) cancelUpload(u);
    else on.id(id);
  }, u.ctl.signal)
    .then((r) => on.done(r.id))
    .catch((e) => !u.ctl.signal.aborted && on.error(e instanceof Error ? e.message : String(e)));
  return u;
}

/**
 * A video or recording added to the box: kept by its path when dropped in the Mac app, else kept in memory. Nothing is
 * sent either way (in a browser it uploads on Send, startUploads).
 */
export function addVideo(f: File, where: string | undefined, patch: (p: Partial<DraftFile>) => void): void {
  if (!where) return patch({ file: f });
  droppedByPath.set(where, f);
  patch({ path: where, pct: 100, done: true });
}

/** Send: each video still in memory starts uploading (once: `uploads` holds the started ones, by chip key). */
export function startUploads(d: Draft, uploads: Map<string, Upload>, patch: (key: string) => (p: Partial<DraftFile>) => void): void {
  for (const f of d.files) {
    if (!f.file || uploads.has(f.key)) continue;
    const at = patch(f.key);
    at({ file: undefined });
    uploads.set(f.key, uploadVideo(f.file, {
      pct: (pct) => at({ pct }),
      id: (id) => at({ id }),
      done: (id) => at({ id, pct: 100, done: true }),
      error: (error) => at({ error }),
    }));
  }
}

/** A chip's X: its upload stops and what reached the server is deleted; one not sent yet sends nothing. */
export function removeUpload(f: DraftFile, uploads: Map<string, Upload>): void {
  const u = uploads.get(f.key);
  uploads.delete(f.key);
  if (u) cancelUpload(u);
  // put back from a message that didn't go: its upload ended earlier, its server copy is still there
  else if (f.id) cancelUpload({ ctl: new AbortController(), id: f.id });
}

/** A video or a recording's sound (by type, or by name when the type is missing). */
export const isMediaFile = (f: File) => /^(video|audio)\//.test(f.type) || /\.(mp4|mov|m4v|webm|mkv|avi|mp3|m4a|wav|aac|ogg)$/i.test(f.name);

/** A screenshot dragged from the corner preview can arrive without a type: the name says it's a picture. SVG goes as text. */
export const isPicture = (f: File) => f.type !== "image/svg+xml" && !/\.svg$/i.test(f.name) && (f.type.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(f.name));

/** A paste this long or with this many lines becomes a file chip instead of filling the box. */
export const isLongPaste = (t: string) => t.length >= PASTE_AS_FILE || t.split("\n").length > 25;

export const lineCount = (t: string) => t.split("\n").length;

const TEXT_EXT = /\.(md|markdown|mdx|txt|text|csv|tsv|json|jsonl|ndjson|srt|vtt|ass|ssa|sbv|html?|xml|svg|fcpxml|edl|otio|ya?ml|toml|ini|cfg|conf|env|log|rtf|tex|rst|org|css|scss|less|m?c?[jt]sx?|py|rb|sh|bash|zsh|fish|sql|swift|rs|go|java|kt|c|h|cpp|hpp|cs|php|lua|r|pl|exs?|hs|clj|scala|vue|svelte|astro|gql|graphql|proto|diff|patch)$/i;
const TEXT_MIMES = new Set(["image/svg+xml", "application/json", "application/ld+json", "application/xml", "application/xhtml+xml", "application/yaml", "application/x-yaml", "application/toml", "application/javascript", "application/typescript", "application/x-sh", "application/sql", "application/graphql", "application/x-subrip", "application/rtf"]);
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_DOC_BYTES = 20 * 1024 * 1024;

const isKnownText = (f: File) => f.type.startsWith("text/") || TEXT_MIMES.has(f.type) || TEXT_EXT.test(f.name);
export const isPdf = (f: File) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
const isOfficeDoc = (f: File) => /\.(docx|odt|epub)$/i.test(f.name);

function hasBinaryBytes(bytes: Uint8Array, strict: boolean): boolean {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0) return true;
    if (strict && (b < 0x09 || (b > 0x0d && b < 0x20))) return true;
  }
  return false;
}

/** Drop a trailing incomplete UTF-8 sequence when sniffing a fixed-size slice. */
function trimUtf8Tail(bytes: Uint8Array): Uint8Array {
  let i = bytes.length - 1;
  while (i >= 0 && i >= bytes.length - 4 && (bytes[i]! & 0xc0) === 0x80) i--;
  if (i < 0) return bytes;
  const lead = bytes[i]!;
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return i + need > bytes.length ? bytes.subarray(0, i) : bytes;
}

function decodeTextBytes(bytes: Uint8Array, known: boolean): string | null {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    return new TextDecoder(bytes[0] === 0xff ? "utf-16le" : "utf-16be").decode(bytes);
  }
  if (hasBinaryBytes(bytes, !known)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return known ? new TextDecoder("utf-8").decode(bytes) : null;
  }
}

export type ContextFileResult = { kind: "text"; name: string; text: string } | { kind: "images"; images: AssistantImage[] } | { kind: "unsupported" };

/**
 * Any non-picture, non-media file the AI can read as context: PDFs (text, or scanned pages as images), Word/ODT/EPUB
 * documents, and any plain text / Markdown / code / structured text file (sniffed as UTF-8 when the extension is unknown).
 */
export async function readContextFile(file: File, imageRoom: number): Promise<ContextFileResult> {
  const name = file.name || "File";
  if (isPdf(file)) {
    if (file.size > MAX_PDF_BYTES) throw new Error(`"${name}" is too big to read here (over 50 MB)`);
    const { pdfText, onlyPageMarks, pdfPages } = await import("@/lib/pdf-text");
    const text = await pdfText(file);
    if (!onlyPageMarks(text)) return { kind: "text", name, text };
    if (imageRoom <= 0) throw new Error(`Send up to ${MAX_PICTURES} pictures at a time`);
    const pages = await pdfPages(file, imageRoom);
    const base = name.replace(/\.pdf$/i, "") || "Document";
    return { kind: "images", images: pages.map((data, i) => ({ name: `${base} p${i + 1}.jpg`, type: "image/jpeg", data })) };
  }
  if (isOfficeDoc(file)) {
    if (file.size > MAX_DOC_BYTES) throw new Error(`"${name}" is too big to read here (over 20 MB)`);
    const { docText } = await import("@/lib/doc-text");
    return { kind: "text", name, text: await docText(file, MAX_PASTED) };
  }
  const known = isKnownText(file);
  if (file.size === 0) {
    if (known) throw new Error(`"${name}" is empty`);
    return { kind: "unsupported" };
  }
  if (file.size > MAX_PASTED * 4) {
    if (known) throw new Error(`"${name}" is too long: up to ${MAX_PASTED.toLocaleString("en-US")} characters in all`);
    const head = trimUtf8Tail(new Uint8Array(await file.slice(0, 8192).arrayBuffer()));
    if (decodeTextBytes(head, false) !== null) throw new Error(`"${name}" is too long: up to ${MAX_PASTED.toLocaleString("en-US")} characters in all`);
    return { kind: "unsupported" };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const text = decodeTextBytes(bytes, known);
  if (text === null) return { kind: "unsupported" };
  if (!text.trim()) throw new Error(`"${name}" is empty`);
  return { kind: "text", name, text };
}

/** A picture ready to send: at most 2000 px on the long side; a screenshot stays PNG unless that's over 4 MB, a photo goes as JPEG. */
export async function toPicture(file: File): Promise<AssistantImage> {
  const name = file.name || "Screenshot.png";
  const jpeg = async () => {
    const pic = await shrinkImage(file, MAX_SIDE);
    URL.revokeObjectURL(pic.url);
    return { name: name.replace(/\.\w+$/, "") + ".jpg", type: "image/jpeg" as const, data: pic.data };
  };
  if (/jpe?g/i.test(file.type || file.name)) return jpeg();
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(`Could not read ${name}: use a PNG, JPEG, WebP or GIF`);
  });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const png = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/png"));
  if (!png || png.size > MAX_PNG_BYTES) return jpeg();
  return { name: name.replace(/\.\w+$/, "") + ".png", type: "image/png", data: await fileBase64(new File([png], name)) };
}
