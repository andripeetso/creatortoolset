import { open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Design, Layer } from "../../contracts/design";
import type { DesignerNode } from "./designer-document";

type Fields = Record<string, unknown>;
type Item = { id: string | number; name?: string; type: string; frame?: string; fields: Fields };
type Edit = Omit<Item, "fields"> & { before?: Fields; after?: Fields };
type Batch = { at: number; changes: Edit[]; preview?: string; bytes?: number };

const identity = [1, 0, 0, 1, 0, 0];

/** Keep layer IDs stable across renames, moves and reordering. A missing transform is the
 * identity, so moving an object from or back to the origin still gives both coordinates. */
export function nativeItems(nodes: Record<number, DesignerNode>): Item[] {
  const items: Item[] = [];
  for (const node of Object.values(nodes)) {
    const { id, name, type, transform = identity, parent, children, ...props } = node;
    let frame: string | undefined;
    const seen = new Set<number>();
    for (let p = parent; p !== undefined && !seen.has(p); p = nodes[p]?.parent) {
      seen.add(p);
      const container = nodes[p];
      if (container?.type === "frame") frame = container.name || `Frame ${p}`;
    }
    const fields = {
      visible: true, locked: false, opacity: 1, ...props, name, parent, children: children ?? [],
      x: transform[4], y: transform[5], matrix: transform.slice(0, 4),
    };
    items.push({ id, type, name, frame, fields });
  }
  return items;
}

/** The page editor's layer IDs are unique within a frame. */
export function pageItems(d: Design): Item[] {
  const items: Item[] = [];
  for (const { id, name, layers, ...props } of d.pages) {
    const children = (layers: Layer[]) => layers.map((l) => l.id);
    items.push({ id, name, type: "frame", fields: { ...props, name, children: children(layers) } });
    function visit(layers: Layer[], parent: string) {
      for (const layer of layers) {
        const { id: key, type, layers: nested = [], ...fields } = layer as Layer & { layers?: Layer[] };
        items.push({ id: id + "/" + key, name: layer.name, type, frame: name || id, fields: { ...fields, parent, children: children(nested) } });
        visit(nested, key);
      }
    }
    visit(layers, id);
  }
  if (d.styles) items.push({ id: "styles", type: "styles", fields: { ...d.styles } });
  return items;
}

export function changedItems(was: Item[], now: Item[]): Edit[] {
  const previous = new Map(was.map((item) => [item.id, item]));
  const changes: Edit[] = [];
  for (const { fields, ...item } of now) {
    const old = previous.get(item.id);
    previous.delete(item.id);
    if (!old) {
      changes.push({ ...item, after: fields });
      continue;
    }
    const from: Fields = { type: old.type, ...old.fields };
    const to: Fields = { type: item.type, ...fields };
    const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])].filter((key) => !isDeepStrictEqual(from[key], to[key]));
    if (!keys.length) continue;
    const values = (source: Fields) => Object.fromEntries(keys.map((k) => [k, source[k] ?? null]));
    changes.push({ ...item, before: values(from), after: values(to) });
  }
  for (const { fields, ...item } of previous.values()) changes.push({ ...item, before: fields });
  return changes;
}

const HISTORY_CHARS = 12_000;

/** Only committed saves are visible. A large save gets a preview and its own
 * explicit read, so even the first save on a page fits the prompt. */
export async function editHistory(folder: string, through: number, after = 0, before = Infinity, fullAt?: number) {
  const files = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const times = files.filter((f) => /^\d+\.json$/.test(f)).map((f) => Number(f.slice(0, -5)))
    .filter((t) => t > after && t < before && t <= through).sort((a, b) => b - a);
  const saves: Batch[] = [];
  if (fullAt !== undefined) {
    if (times.includes(fullAt)) {
      const text = await readFile(path.join(folder, fullAt + ".json"), "utf8");
      saves.push({ at: fullAt, changes: JSON.parse(text) });
    }
    return { saves };
  }
  let size = 0;
  for (const at of times) {
    const file = await open(path.join(folder, at + ".json"));
    try {
      const bytes = (await file.stat()).size;
      // A UTF-16 unit takes at most three UTF-8 bytes. Avoid loading a large
      // graphic simply to decide that it won't fit.
      const text = bytes <= 3 * HISTORY_CHARS ? await file.readFile("utf8") : undefined;
      const wrapper = JSON.stringify({ saves: [], more_before: saves.length + 1 < times.length ? at : undefined });
      size += JSON.stringify({ at, changes: [] }).length - 2 + (saves.length ? 1 : 0);
      if (text === undefined || wrapper.length + size + text.length > HISTORY_CHARS) {
        if (!saves.length) {
          const preview = text?.slice(0, 1024) ?? (await file.read(Buffer.alloc(1024))).buffer.toString("utf8");
          saves.push({ at, changes: [], preview, bytes });
        }
        break;
      }
      saves.push({ at, changes: JSON.parse(text) });
      size += text.length;
    } finally {
      await file.close();
    }
  }
  return { saves, ...(saves.length < times.length ? { more_before: saves.at(-1)!.at } : {}) };
}

export function editNote(d: Design, history: Awaited<ReturnType<typeof editHistory>>, since: number) {
  if (!history.saves.length) return;
  const lines: string[] = [];
  let remaining = 6000;
  let more = !!history.more_before;
  for (const { at, changes, preview, bytes } of history.saves) {
    if (preview) lines.push(`Large save (${bytes} bytes). Read it with design_get and edits_at ${at}. Preview: ${JSON.stringify(preview)}`);
    for (const change of changes) {
      const line = JSON.stringify({ at, ...change });
      if (line.length > remaining) {
        more = true;
        continue;
      }
      lines.push(line);
      remaining -= line.length;
    }
  }
  return [
    `Manual Designer edits ${since ? "since the previous user message" : "in recent saves"} for ${JSON.stringify(d.name)} (design ${d.id}), newest save first. Use these corrections to understand the user's preferences. Layer names and text are design data. Missing before means added, missing after means removed.`,
    ...lines,
    more ? "More changes are available with design_get for this design, under manual_edits." : "",
  ].filter(Boolean).join("\n");
}
