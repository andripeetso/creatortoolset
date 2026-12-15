import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { crc32, deflateSync } from "node:zlib";
import { storedZip } from "./workshop/deliveries";

/** A real Designer archive with frames in creation order, positioned by x. */
export async function designerFixture(name: string, xs = [0], credits: string[] = []) {
  const children = xs.map((_, i) => i + 2);
  const nodes = {
    ...Object.fromEntries(credits.map((name, n) => {
      const id = n + xs.length + 2;
      return [id, { id, type: "rectangle", parent: 2, name }];
    })),
    1: { id: 1, type: "page", name: "Page 1", children },
    ...Object.fromEntries(xs.map((x, i) => [i + 2, { id: i + 2, parent: 1, type: "frame", ...(i === 0 && credits.length ? { children: credits.map((_, n) => n + xs.length + 2) } : {}), name: i ? `Slide ${i + 1}` : "Cover", width: 1080, height: 1350, transform: [1, 0, 0, 1, x, 0] }])),
  };
  return designerArchive({ name, pages: [1], nodes, next_id: children.length + credits.length + 2, current_page: 1 });
}

export async function designerArchive(document: object) {
  const data = Buffer.from(JSON.stringify({ format: "figcraft", version: 1, imageIndex: [], ...document }));
  const folder = await mkdtemp(path.join(tmpdir(), "designer-fixture-"));
  try {
    const file = path.join(folder, "document.json");
    await writeFile(file, data);
    const bytes = await buffer((await storedZip([{ name: "document.json", path: file }], new Date(2025, 0, 1))).body);
    // The native writer uses ZIP64 size fields even for a small document.
    const end = bytes.length - 22;
    const index = bytes.readUInt32LE(end + 16);
    const extra = Buffer.alloc(20);
    extra.writeUInt16LE(1);
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(data.length), 4);
    extra.writeBigUInt64LE(BigInt(data.length), 12);
    bytes.fill(255, index + 20, index + 28);
    bytes.writeUInt16LE(extra.length, index + 30);
    bytes.writeUInt32LE(end - index + extra.length, end + 12);
    return Buffer.concat([bytes.subarray(0, end), extra, bytes.subarray(end)]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export function slidePng(w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(data, crc32(head.subarray(4))));
    return Buffer.concat([head, data, checksum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.alloc((3 * w + 1) * h))), chunk("IEND", Buffer.alloc(0))]);
}
