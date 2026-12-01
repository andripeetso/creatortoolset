import { docxText, epubFromEntries, markupToText } from "@contracts/doc-markup";

/**
 * Browser-side text extraction for zipped documents (.docx, .odt, .epub), loaded only when one is dropped in the chat:
 * nothing uploads before Send, and the chip shows the extracted text and line count.
 */

const MAX_DOC_UNZIP_BYTES = 8 * 1024 * 1024;
const utf8 = new TextDecoder();

type ZipEntry = { method: number; compSize: number; uncompSize: number; localOff: number };

function indexZip(bytes: Uint8Array): Map<string, ZipEntry> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22, min = Math.max(0, bytes.length - 65_557); i >= min; i--) {
    if (dv.getUint32(i, true) === 0x06054b50 && dv.getUint16(i + 20, true) === bytes.length - i - 22) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a valid archive");
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const map = new Map<string, ZipEntry>();
  for (let i = 0; i < count; i++) {
    if (off + 46 > bytes.length || dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const compSize = dv.getUint32(off + 20, true);
    const uncompSize = dv.getUint32(off + 24, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const localOff = dv.getUint32(off + 42, true);
    const name = utf8.decode(bytes.subarray(off + 46, off + 46 + nameLen));
    map.set(name, { method, compSize, uncompSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return map;
}

async function readZipEntry(bytes: Uint8Array<ArrayBuffer>, entries: Map<string, ZipEntry>, name: string, budget: { left: number }): Promise<string | null> {
  const e = entries.get(name);
  if (!e) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (e.localOff + 30 > bytes.length || dv.getUint32(e.localOff, true) !== 0x04034b50) throw new Error("Damaged archive");
  const start = e.localOff + 30 + dv.getUint16(e.localOff + 26, true) + dv.getUint16(e.localOff + 28, true);
  if (start + e.compSize > bytes.length) throw new Error("Damaged archive");
  const slice = bytes.subarray(start, start + e.compSize);
  if (e.method === 0) {
    if (slice.length > budget.left) throw new Error("Document is too large");
    budget.left -= slice.length;
    return utf8.decode(slice);
  }
  if (e.method !== 8) throw new Error("Unsupported archive compression");
  if (e.uncompSize > budget.left) throw new Error("Document is too large");
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  // write and read concurrently so large entries never deadlock the transform stream
  const writing = writer.write(slice).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > budget.left) {
        void reader.cancel();
        throw new Error("Document is too large");
      }
      chunks.push(value);
    }
    await writing;
  } catch (err) {
    void writing.catch(() => {});
    throw err;
  }
  budget.left -= total;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return utf8.decode(out);
}

/** Extract plain text from a .docx, .odt or .epub File in the page. */
export async function docText(file: File, maxChars?: number): Promise<string> {
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? "";
  if (!["docx", "odt", "epub"].includes(ext)) throw new Error(`${file.name} is not a Word, OpenDocument or EPUB file`);
  let bytes: Uint8Array<ArrayBuffer>;
  let entries: Map<string, ZipEntry>;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
    entries = indexZip(bytes);
  } catch {
    throw new Error(`${file.name} could not be opened (damaged, or not a real .${ext})`);
  }
  const budget = { left: MAX_DOC_UNZIP_BYTES };
  const read = (entry: string) => readZipEntry(bytes, entries, entry, budget);
  const text =
    ext === "docx"
      ? docxText((await read("word/document.xml")) ?? "")
      : ext === "odt"
      ? markupToText((await read("content.xml")) ?? "")
      : await epubFromEntries({ read, maxChars });
  if (!text.trim()) throw new Error(`${file.name} has no text in it`);
  return text;
}
