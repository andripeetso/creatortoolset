import type { Usage } from "./film-credits";
import { byMoment, revisionNotes } from "./film-revisions";

type Row = Record<string, unknown>;
export class MapError extends Error {}
const hash = (input: unknown) => {
  if (input == null || input === "") return undefined;
  if (typeof input !== "string" || !/^[a-f0-9]{64}$/i.test(input)) throw new MapError("Expected a SHA-256 digest in hexadecimal.");
  return input.toLowerCase();
};

function table(text: string): Row[] {
  // Edit maps commonly include commas, quotes and line breaks inside narration.
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? "\n";
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (ch === "," || ch === "\n" || ch === "\r")) {
      row.push(cell);
      cell = "";
      if (ch === ",") continue;
      if (row.some(s => s.trim())) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (quoted) throw new MapError("Unclosed quotation mark in CSV.");
  const names = rows.shift()?.map(s => s.trim());
  if (!names?.length || names.includes("") || new Set(names).size !== names.length)
    throw new MapError("Give CSV with a header and distinct column names.");
  return rows.map((cells, index) => {
    if (cells.length !== names.length) throw new MapError(`Wrong number of fields in CSV row ${index + 2}.`);
    return Object.fromEntries(names.map((name, i) => [name, cells[i]]));
  });
}

function records(input: unknown): Row[] {
  if (typeof input === "string") {
    const text = input.trim();
    if (!text.startsWith("[")) return table(text);
    try { input = JSON.parse(text); } catch { throw new MapError("Invalid JSON array."); }
  }
  if (!Array.isArray(input) || input.some(x => !x || typeof x !== "object" || Array.isArray(x)))
    throw new MapError("Give a list of records or paste CSV including the header.");
  return input;
}

function fields(row: Row) {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [
    k.toLowerCase().trim().replace(/\s*\(\d+(?:\.\d+)? fps\)$/i, "").replace(/\s+/g, "_"),
    typeof v === "string" ? v.trim() || undefined : v,
  ]));
}
function seconds(value: unknown, fps: number): number {
  const bad = () => { throw new MapError(`Expected seconds, mm:ss, hh:mm:ss or hh:mm:ss:ff. Check ${String(value)}.`); };
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value !== "string") return bad();
  const s = String(value);
  if (!/^(?:\d+:){0,3}\d+(?:\.\d+)?$/.test(s)) return bad();
  const parts = s.split(":").map(Number);
  let frame = 0;
  if (parts.length === 4) {
    frame = parts.pop()!;
    if (!fps || !Number.isInteger(frame) || frame >= Math.ceil(fps)) return bad();
  }
  if (parts.slice(1).some(n => n >= 60)) return bad();
  const result = parts.reduce((n, part) => 60 * n + part, 0) + (frame ? frame / fps : 0);
  if (!Number.isFinite(result)) return bad();
  return result;
}

type Group = { key?: string; start: number; end?: number; sha256?: string; raw: Row };
type OutputUse = { output: string; key: string; layer: string; sha256?: string; group_sha256?: string; raw: Row };
type Response = { comment_id: string; at?: number; key?: string; raw: Row };
type MapData = {
  fps: number;
  revision: number;
  updated: number;
  sha256?: string;
  groups?: Group[];
  music?: Group[];
  effects?: Group[];
  responses?: Response[];
  outputs?: OutputUse[];
};
type Comment = { id: string; version: number; t?: number; tEnd?: number; resolved?: boolean; parentId?: string };
type Version = { n: number; versionId?: string; fps: number; duration: number; name: string };
export type Production = { version: Version; map?: MapData; filed?: Usage[] };

function group(raw: Row, fps: number): Group {
  const r = fields(raw);
  const start = seconds(r.start ?? r.in ?? r.at ?? r.at_s ?? r.seconds, fps);
  const end = r.out ?? r.end;
  const duration = r.duration ?? r.duration_s;
  const stop = end != null ? seconds(end, fps) : duration != null ? start + seconds(duration, fps) : undefined;
  if (stop !== undefined && (stop <= start || !Number.isFinite(stop))) throw new MapError("A range must end after its start.");
  const key = r.key ?? r.beat ?? r.source ?? r.shot_group ?? r.group;
  for (const n of [r.from, r.span, r.source_in, r.source_out]) if (n != null) seconds(n, fps);
  if (r.source_out != null && seconds(r.source_out, fps) < seconds(r.source_in ?? 0, fps))
    throw new MapError("Source out precedes source in.");
  return { raw, key: key == null ? undefined : String(key), start, end: stop, sha256: hash(r.sha256) };
}

// Omitted sections survive a patch. Empty arrays clear a section explicitly.
export function attachMap(old: MapData | undefined, body: Row, v: Version, comments: Comment[], now: number): MapData {
  const fps = body.fps ?? old?.fps ?? v.fps;
  if (typeof fps !== "number" || !Number.isFinite(fps) || fps < 0 || (body.fps !== undefined && !fps))
    throw new MapError("Give a positive frame rate.");
  if (old && fps !== old.fps && [old.groups, old.music, old.effects].some(s => s?.length))
    throw new MapError("Use the existing map frame rate or clear the old ranges first.");
  const map: MapData = { ...old, fps, revision: (old?.revision ?? 0) + 1, updated: now };
  const sections = ["groups", "music", "effects"] as const;
  if (![...sections, "responses", "outputs", "sha256"].some(k => body[k] !== undefined)) throw new MapError("Supply at least one section or a master digest.");
  if (body.sha256 !== undefined) map.sha256 = hash(body.sha256);
  for (const key of sections) {
    if (body[key] !== undefined) map[key] = records(body[key]).map(row => group(row, fps));
  }
  if (body.outputs !== undefined) {
    // Preserve the known input at declaration time if a later patch corrects the group.
    const { groups } = indexMap(map);
    map.outputs = records(body.outputs).map(raw => {
      const { output, key, layer = "picture", sha256 } = fields(raw);
      if (typeof output !== "string" || (typeof key !== "string" && typeof key !== "number") || typeof layer !== "string")
        throw new MapError("Each output use needs an output name, a group key and optionally a layer.");
      const source = groups.get(identity(String(key), layer));
      const group_sha256 = source?.length === 1 ? source[0].sha256 : undefined;
      return { output, key: String(key), layer, sha256: hash(sha256), group_sha256, raw };
    });
  }
  if (body.responses !== undefined) {
    const previous = body.append ? map.responses ?? [] : [];
    map.responses = [...previous, ...records(body.responses).map(raw => {
      const r = fields(raw);
      if (typeof r.comment_id !== "string" || !comments.some(c => c.id === r.comment_id))
        throw new MapError("Each response needs a comment_id from this Review.");
      const at = r.at ?? r.start;
      return { raw, comment_id: r.comment_id, key: r.key == null ? undefined : String(r.key), at: at == null ? undefined : seconds(at, fps) };
    })];
  }
  return map;
}

const words = (value: unknown) => typeof value === "string" ? value : undefined;

function usage({ version, map, filed }: Production): Usage[] {
  const sources = byMoment(filed ?? []);
  if (!map) return sources;
  for (const [name, track] of [["groups", "V1"], ["music", "A2"], ["effects", "A3"]] as const) {
    const rows = map[name] ?? [];
    for (const [i, g] of rows.entries()) {
      const r = fields(g.raw);
      const end = g.end ?? rows[i + 1]?.start ?? version.duration;
      if (!(end > g.start)) continue;
      const duration = end - g.start;
      const from = seconds(r.from ?? r.source_in ?? 0, map.fps);
      // An edit-map Source column often names the composite group, not a media file.
      // Only explicit media IDs should generate a source-time match.
      const src = r.src ?? r.version_id;
      sources.push({
        src: src == null ? JSON.stringify([version.n, name, i]) : String(src),
        sourceKey: src == null ? undefined : String(src), version: String(version.n),
        title: String(r.title ?? r.scene ?? r.sound ?? g.key ?? ""),
        track: String(r.track ?? (r.layer === "voice" ? "A1" : r.layer === "captions" ? "C1" : track)),
        beat: g.key, at: g.start, duration, from, ramp: !!r.ramp,
        span: r.source_out != null ? seconds(r.source_out, map.fps) - from : seconds(r.span ?? duration, map.fps),
        line: words(r.voice ?? r.line ?? r.narration), spoken: words(r.spoken), action: words(r.action), recipe: words(r.recipe),
      });
    }
  }
  return sources;
}

function summary({ version: v, map, filed }: Production) {
  return {
    version: v.n, version_id: v.versionId, name: v.name, duration: v.duration, fps: v.fps,
    revision: map?.revision ?? 0, updated: map?.updated, sha256: map?.sha256, filed_shots: filed?.length ?? 0,
    groups: map?.groups?.length ?? 0, music: map?.music?.length ?? 0, effects: map?.effects?.length ?? 0,
    responses: map?.responses?.length ?? 0, outputs: [...new Set(map?.outputs?.map(o => o.output))],
  };
}

const identity = (key: string, layer: string) => JSON.stringify([key, layer]);
function indexMap(map?: MapData) {
  const groups = new Map<string, Group[]>(), unkeyed: Group[] = [];
  for (const section of ["groups", "music", "effects"] as const) {
    for (const row of map?.[section] ?? []) {
      if (!row.key) { unkeyed.push(row); continue; }
      const layer = words(fields(row.raw).layer) ?? (section === "groups" ? "picture" : section);
      const id = identity(row.key, layer);
      const rows = groups.get(id) ?? [];
      rows.push(row);
      groups.set(id, rows);
    }
  }
  return { groups, unkeyed };
}

function range(review: string, v: Version, group: Group, handles: number) {
  if (group.end == null) return undefined;
  const start_s = Math.max(0, group.start - handles);
  const end_s = Math.min(v.duration || Infinity, group.end + handles);
  return end_s > start_s ? { review, n: v.n, start_s, end_s } : undefined;
}

function compare(before: Production, after: Production, handles: number, review: string) {
  const a = indexMap(before.map), b = indexMap(after.map);
  const keys = new Set([...a.groups.keys(), ...b.groups.keys()]);
  const by_key = [...keys].map(id => {
    const [key, layer] = JSON.parse(id) as [string, string];
    const left = a.groups.get(id) ?? [], right = b.groups.get(id) ?? [];
    const unique = left.length === 1 && right.length === 1;
    const digest = !left.length || !right.length ? "absent" : !unique ? "ambiguous"
      : !left[0].sha256 || !right[0].sha256 ? "unknown" : left[0].sha256 === right[0].sha256 ? "same" : "different";
    const timing = !unique ? "unknown" : left[0].start !== right[0].start ? "different"
      : left[0].end == null || right[0].end == null ? "unknown" : left[0].end === right[0].end ? "same" : "different";
    const preview = unique && (digest === "different" || timing === "different")
      ? [range(review, before.version, left[0], handles), range(review, after.version, right[0], handles)].filter(r => !!r)
      : [];
    return { key, layer, digest, timing, before: left, after: right, ...(preview.length > 0 && { preview }) };
  });

  // The output can use an older copy even after a new master was made. Prefer
  // its explicitly supplied input hash over an inference from the source cut.
  const timings = new Map(by_key.map(row => [identity(row.key, row.layer), row.timing]));
  const outputUses = (cut: Production) => (cut.map?.outputs ?? []).map(use => {
    const id = identity(use.key, use.layer);
    const used = use.sha256 ?? use.group_sha256;
    const target = b.groups.get(id);
    const current = target?.length === 1 ? target[0].sha256 : undefined;
    const status = !used || !current ? "unknown" : used === current ? "same" : "different";
    return { output: use.output, key: use.key, layer: use.layer, used, current, status };
  });
  const from = outputUses(before), to = outputUses(after);
  const status = (values: string[]) => values.includes("different") ? "changed"
    : !values.length || values.includes("unknown") ? "unknown" : "unchanged";
  const outputs = [...new Set([...from, ...to].map(u => u.output))].map(output => {
    const previous = from.filter(u => u.output === output), current = to.filter(u => u.output === output);
    return {
      output, before: previous, after: current,
      input_impact: status(previous.map(u => u.status)),
      timing_impact: status(previous.map(u => timings.get(identity(u.key, u.layer)) ?? "unknown")),
      target_inputs: status(current.map(u => u.status)),
    };
  });
  return {
    ...(!before.map?.groups || !after.map?.groups ? { missing_groups: true } : {}),
    unkeyed: { before: a.unkeyed, after: b.unkeyed },
    by_key, outputs,
    basis: "input_impact compares declared input hashes from the source version with the target cut. timing_impact compares their timeline ranges separately. target_inputs checks the target declaration against that cut. Only declared uses are assessed. No output is rebuilt.",
    preview_help: "Pass preview to scene_inspect as ranges. For a matching local edit use editor_render({edit,version,range:{in_s:start_s,out_s:end_s}}). Preview handles are already included.",
  };
}

export function productionHistory(versions: Production[], query: Record<string, string>, comments: Comment[], review = "") {
  const lookup = (id: string) => {
    const found = versions.find(p => p.version.n === Number(id));
    if (!found) throw new MapError("No such Review version.");
    return found;
  };
  const source = query.version ? lookup(query.version) : undefined;
  if (query.trace !== "true") {
    const target = query.compare_to ? lookup(query.compare_to) : undefined;
    if (target && !source) throw new MapError("Choose the version to compare from.");
    return {
      versions: versions.map(summary),
      ...(source && { map: source.map ?? null, filed: source.filed }),
      ...(target && source && { comparison: compare(source, target, seconds(query.handles_s ?? 0, 0), review), compared: target.map ?? null, compared_filed: target.filed }),
    };
  }
  const targets = query.versions ? query.versions.split(",").map(lookup) : versions;
  const notes = comments.filter(c => (!source || c.version === source.version.n) &&
    (query.comment_id ? c.id === query.comment_id : !c.parentId));
  if (query.comment_id && !notes.length) throw new MapError("No such comment on this selection.");
  const offset = Number(query.notes_offset ?? 0), limit = Number(query.notes_limit ?? Math.max(notes.length, 1));
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit <= 0)
    throw new MapError("Give a non-negative notes offset and positive limit.");
  const page = notes.slice(offset, offset + limit);
  const tracks = new Map(page.length ? versions.map(p => [p.version.n, usage(p)] as const) : []);
  return {
    versions: versions.map(summary),
    notes_total: notes.length,
    notes_next_offset: offset + limit < notes.length ? offset + limit : undefined,
    notes: page.map(note => ({
      original: note, replies: comments.filter(c => c.parentId === note.id),
      original_responses: versions.find(p => p.version.n === note.version)?.map?.responses?.filter(r => r.comment_id === note.id) ?? [],
      destinations: targets.filter(p => p.version.n !== note.version).map(p => ({
        version: p.version.n, responses: p.map?.responses?.filter(r => r.comment_id === note.id) ?? [],
        layers: revisionNotes([note], tracks.get(note.version) ?? [], tracks.get(p.version.n)!)[0].layers,
      })),
    })),
    basis: "Responses record editor intent. Beat and media matches are possible locations, not proof of a fix. Inspect the rendered version before resolving.",
  };
}
