import { promisify } from "node:util";
import { crc32, inflateRaw } from "node:zlib";
import { DESIGN_LIMITS, type DesignNative } from "../../contracts/design";
import { indexZip } from "../../contracts/zip-index";

const inflate = promisify(inflateRaw);
export type DesignerNode = { id: number; type: string; name?: string; parent?: number; children?: number[]; transform?: number[]; [key: string]: unknown };

/** Read the slides from the chosen page in the archive. The file's opening page can be different. */
export async function designerSlides(bytes: Buffer, page?: number): Promise<DesignNative["frames"]> {
  return (await designerDocument(bytes, page)).frames;
}

export async function designerDocument(bytes: Buffer, page?: number) {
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
    format: string; version: number; pages: number[]; current_page?: number; nodes: Record<number, DesignerNode>; imageIndex?: { hash: string }[];
  };
  if (doc.format !== "figcraft" || doc.version !== 1 || !Array.isArray(doc.pages) || !doc.pages.length) throw Error("Missing pages");
  for (const image of doc.imageIndex ?? []) if (!entries.has(`images/${image.hash}`)) throw Error("Missing picture");
  const opening = doc.current_page ?? doc.pages[0]!;
  const current = page ?? opening;
  if (!doc.pages.includes(opening) || !Number.isSafeInteger(current) || !doc.pages.includes(current)) throw Error("Missing page");
  for (const id of doc.pages) if (doc.nodes[id]?.type !== "page") throw Error("Missing page");
  for (const node of Object.values(doc.nodes)) {
    if (!Number.isSafeInteger(node.id) || !node.type || doc.nodes[node.id] !== node) throw Error("Damaged layer");
    for (const child of node.children ?? []) if (!doc.nodes[child]) throw Error("Missing layer");
  }
  // A section organizes slides, including nested sections. Stop at each slide so
  // frames used as artwork inside a slide never become extra exports.
  type Position = { id: number; x: number; y: number };
  type Section = DesignNative["frames"][number]["section"];
  const slides: (Position & { name?: string; section?: Section; row?: Position })[] = [];
  const containers: (Position & { ancestors?: number[] })[] = [{ id: current, x: 0, y: 0 }];
  const visited = new Set<number>();
  for (const parent of containers) {
    if (visited.has(parent.id)) throw Error("Repeated section");
    visited.add(parent.id);
    const container = doc.nodes[parent.id]!;
    const section = container.type === "section" ? { id: parent.id, name: container.name || "Section", ancestors: parent.ancestors } : undefined;
    for (const id of container.children ?? []) {
      const node = doc.nodes[id]!;
      const x = parent.x + (node.transform?.[4] ?? 0);
      const y = parent.y + (node.transform?.[5] ?? 0);
      if (node.type === "section") containers.push({ id, x, y, ancestors: section ? [...(parent.ancestors ?? []), parent.id] : undefined });
      if (node.type === "frame") slides.push({ id, name: node.name, x, y, section, row: section ? parent : undefined });
    }
  }
  // Each Section is one row. Use its origin for every slide so adjacent versions
  // never interleave. Preserve the original x-first order on unsectioned pages.
  const byRow = slides.some((slide) => slide.row);
  const frames = slides.sort((a, b) => {
    if (byRow) {
      const left = a.row ?? a, right = b.row ?? b;
      const order = left.y - right.y || left.x - right.x || left.id - right.id;
      if (order) return order;
    }
    return a.x - b.x || a.y - b.y;
  })
    .map(({ id, name, section }, i) => {
      // Credits in layer names survive document downloads, layer moves and hand edits.
      // A file without these annotations has unknown provenance.
      const sources = new Set<string>();
      const seen = new Set<number>();
      const pending = [id];
      while (pending.length) {
        const child = pending.pop()!;
        if (seen.has(child)) continue;
        seen.add(child);
        const node = doc.nodes[child]!;
        if (typeof node.name === "string" && /^\[(Generated|AI-edited|Source)\]/i.test(node.name)) sources.add(node.name);
        for (const inner of node.children ?? []) pending.push(inner);
      }
      const data = doc.nodes[id]?.plugin_data as Record<string, unknown> | undefined;
      const motion = data?.["ct.motion.v1"];
      let holdMs: number | undefined;
      if (typeof motion === "string") {
        try {
          const ms = JSON.parse(motion)?.duration;
          if (Number.isSafeInteger(ms) && ms > 0) holdMs = ms;
        } catch { /* An unreadable extension does not prevent opening the artwork. */ }
      }
      return { id, ...(holdMs ? { holdMs } : {}), name: name || `Frame ${i + 1}`, w: 0, h: 0, ...(section ? { section } : {}), ...(sources.size ? { pictureSources: [...sources] } : {}) };
    });
  return { frames, nodes: doc.nodes };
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

/** The boxes laid one after another from `from` to `to`, each with where its contents start and end; null when they do not fill it exactly. */
function boxes(bytes: Buffer, from: number, to: number): { kind: string; start: number; end: number }[] | null {
  const found = [];
  let at = from;
  while (at + 8 <= to) {
    let size = bytes.readUInt32BE(at);
    let start = at + 8;
    if (size === 1) {
      if (at + 16 > to) return null;
      size = Number(bytes.readBigUInt64BE(at + 8));
      start = at + 16;
    } else if (size === 0) size = to - at;
    if (size < start - at || at + size > to) return null;
    found.push({ kind: bytes.toString("latin1", at + 4, at + 8), start, end: at + size });
    at += size;
  }
  return at === to ? found : null;
}

/** How many milliseconds a whole MP4 plays, as its own header says; null for a file that is not one or was cut short
 * (its boxes do not run to its last byte, or the movie's description is missing). A frame's published video is never
 * replaced, so only a whole one is kept. */
export function mp4Length(bytes: Buffer): number | null {
  const top = boxes(bytes, 0, bytes.length);
  const movie = top?.[0]?.kind === "ftyp" ? top.find((box) => box.kind === "moov") : undefined;
  const header = movie && boxes(bytes, movie.start, movie.end)?.find((box) => box.kind === "mvhd");
  if (!header) return null;
  // version 1 keeps its two dates and the length in 64 bits
  const wide = bytes[header.start] === 1;
  const at = header.start + (wide ? 20 : 12);
  if (at + (wide ? 12 : 8) > header.end) return null;
  const scale = bytes.readUInt32BE(at);
  const length = wide ? Number(bytes.readBigUInt64BE(at + 4)) : bytes.readUInt32BE(at + 4);
  const ms = scale ? Math.round((length * 1000) / scale) : 0;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}
