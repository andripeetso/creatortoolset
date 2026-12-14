import { promisify } from "node:util";
import { crc32, inflateRaw } from "node:zlib";
import { DESIGN_LIMITS, type DesignNative } from "../../contracts/design";
import { indexZip } from "../../contracts/zip-index";

const inflate = promisify(inflateRaw);
type Node = { id: number; type: string; name?: string; children?: number[]; transform?: number[] };

/** Check the archive before replacing a good copy. Read the slide order from the actual saved page,
 * independent of the tab, selection or edits made on the Mac while the upload was travelling. */
export async function designerSlides(bytes: Buffer): Promise<DesignNative["frames"]> {
  const entries = indexZip(bytes);
  let document: Buffer | undefined;
  for (const [name, entry] of entries) {
    const { localOff, compSize, uncompSize, method, crc } = entry;
    if (bytes.readUInt32LE(localOff) !== 0x04034b50 || bytes.readUInt16LE(localOff + 8) !== method) throw Error("Damaged entry");
    const nameEnd = localOff + 30 + bytes.readUInt16LE(localOff + 26);
    const start = nameEnd + bytes.readUInt16LE(localOff + 28);
    if (bytes.toString("utf8", localOff + 30, nameEnd) !== name || start + compSize > bytes.length) throw Error("Missing entry");
    const data = bytes.subarray(start, start + compSize);
    const body = method === 0 ? data : method === 8 ? await inflate(data, { maxOutputLength: Math.max(1, Math.min(uncompSize, DESIGN_LIMITS.nativeBytes)) }) : null;
    if (!body || body.length !== uncompSize || crc32(body) !== crc) throw Error("Damaged contents");
    if (name === "document.json") document = body;
  }
  if (!document) throw Error("Missing document");
  const doc = JSON.parse(document.toString("utf8")) as {
    format: string; version: number; pages: number[]; current_page?: number; nodes: Record<number, Node>; imageIndex?: { hash: string }[];
  };
  if (doc.format !== "figcraft" || doc.version !== 1 || !Array.isArray(doc.pages) || !doc.pages.length) throw Error("Missing pages");
  for (const image of doc.imageIndex ?? []) if (!entries.has(`images/${image.hash}`)) throw Error("Missing picture");
  const current = doc.current_page ?? doc.pages[0]!;
  if (!doc.pages.includes(current)) throw Error("Missing current page");
  for (const id of doc.pages) if (doc.nodes[id]?.type !== "page") throw Error("Missing page");
  for (const node of Object.values(doc.nodes)) {
    if (!Number.isSafeInteger(node.id) || !node.type || doc.nodes[node.id] !== node) throw Error("Damaged layer");
    for (const child of node.children ?? []) if (!doc.nodes[child]) throw Error("Missing layer");
  }
  return (doc.nodes[current]!.children ?? [])
    .map((id) => doc.nodes[id]!)
    .filter((node) => node.type === "frame")
    .sort((a, b) => (a.transform?.[4] ?? 0) - (b.transform?.[4] ?? 0) || (a.transform?.[5] ?? 0) - (b.transform?.[5] ?? 0))
    .map(({ id, name }, i) => ({ id, name: name || `Frame ${i + 1}`, w: 0, h: 0 }));
}

/** The dimensions alone are already present in a truncated upload. Validate the chunks
 * before marking a slide ready, since published frames are immutable. */
export function completeFrame(bytes: Buffer): boolean {
  let data = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(at);
    const end = at + 8 + size;
    if (end + 4 > bytes.length || crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const chunk = bytes.toString("latin1", at + 4, at + 8);
    if (at === 8 && (chunk !== "IHDR" || size !== 13)) return false;
    if (chunk === "IDAT" && size > 0) data = true;
    if (chunk === "IEND") return data && size === 0 && end + 4 === bytes.length;
    at = end + 4;
  }
  return false;
}

/** A whole MP4: its boxes run one after another to the last byte, the movie's description among them. An upload cut
 * short has neither, and a frame's published video is never replaced. */
export function completeMp4(bytes: Buffer): boolean {
  let described = false;
  let at = 0;
  while (at + 8 <= bytes.length) {
    const kind = bytes.toString("latin1", at + 4, at + 8);
    if (at === 0 && kind !== "ftyp") return false;
    let size = bytes.readUInt32BE(at);
    if (size === 1) size = at + 16 <= bytes.length ? Number(bytes.readBigUInt64BE(at + 8)) : 0;
    else if (size === 0) size = bytes.length - at;
    if (size < 8 || at + size > bytes.length) return false;
    described ||= kind === "moov";
    at += size;
  }
  return described && at === bytes.length;
}
