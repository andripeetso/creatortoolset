import { indexZip, type ZipEntry } from "@contracts/zip-index";
import { docxText, epubFromEntries, markupToText } from "@contracts/doc-markup";

/**
 * Browser-side text extraction for zipped documents (.docx, .odt, .epub), loaded only when one is dropped in the chat:
 * nothing uploads before Send, and the chip shows the extracted text and line count.
 */

const MAX_DOC_UNZIP_BYTES = 8 * 1024 * 1024;
const utf8 = new TextDecoder();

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
