/** Central directory for the document formats read in the page and by the server. */
const utf8 = new TextDecoder();

export type ZipEntry = { crc: number; method: number; compSize: number; uncompSize: number; localOff: number };

export function indexZip(bytes: Uint8Array): Map<string, ZipEntry> {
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
    if (off + 46 > bytes.length || dv.getUint32(off, true) !== 0x02014b50) throw new Error("Damaged archive");
    const method = dv.getUint16(off + 10, true);
    let compSize = dv.getUint32(off + 20, true);
    let uncompSize = dv.getUint32(off + 24, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    let localOff = dv.getUint32(off + 42, true);
    // The Designer streams its files using ZIP64 sizes even for small documents.
    // Its extra record contains only the fields marked with a 32-bit sentinel, in this order.
    const end = off + 46 + nameLen + extraLen;
    if (end + commentLen > eocd) throw new Error("Damaged archive");
    for (let p = off + 46 + nameLen; p + 4 <= end;) {
      const tag = dv.getUint16(p, true);
      const next = p + 4 + dv.getUint16(p + 2, true);
      if (next > end) throw new Error("Damaged archive");
      if (tag === 1) {
        let cursor = p + 4;
        const size = (value: number) => {
          if (value !== 0xffffffff) return value;
          if (cursor + 8 > next) throw new Error("Missing ZIP64 size");
          const n = Number(dv.getBigUint64(cursor, true));
          if (!Number.isSafeInteger(n)) throw new Error("Invalid ZIP64 size");
          cursor += 8;
          return n;
        };
        uncompSize = size(uncompSize);
        compSize = size(compSize);
        localOff = size(localOff);
      }
      p = next;
    }
    const name = utf8.decode(bytes.subarray(off + 46, off + 46 + nameLen));
    map.set(name, { crc: dv.getUint32(off + 16, true), method, compSize, uncompSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return map;
}
