import type { DatabaseSync } from "node:sqlite";

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * Vector search store for library picture vectors (`pictures`) and semantic embedding vectors (`embeddings`).
 *
 * Uses `IndexedVectorBackend`, which caches per-(db, space, library, model) partitions in memory using a
 * metadata-only SQLite sync (dual-read / incremental backfill: BLOBs are read only for added or changed versions)
 * and prunes candidates via Int8 max-abs quantized unit vectors with an exact Cauchy-Schwarz error bound before
 * evaluating exact Float32 `cosine()` on surviving candidates — guaranteeing 100% exact-recall parity with brute force.
 */

export type VectorSpace = "pictures" | "embeddings";

export interface WhereClause {
  sql: string;
  params: (string | number)[];
}

export interface VectorEntry {
  version_id: string;
  slot: number; // `seg` for pictures, `chunk` for embeddings
  start_s: number;
  vec: Float32Array;
}

export interface VectorMatch {
  version_id: string;
  slot: number;
  start_s: number;
  score: number;
}

export interface SearchTopOptions {
  model: string;
  top: number;
  floor?: number;
  where?: WhereClause[];
  exclude?: (entry: Pick<VectorEntry, "version_id" | "slot">) => boolean;
}

export interface SearchClosestOptions {
  model: string;
  floor: number;
  excludeVersionId?: string;
  where?: WhereClause[];
}

export interface VectorBackend {
  readonly name: string;
  hasVectors(db: DatabaseSync, space: VectorSpace, libraryId: string, model: string, where?: WhereClause[]): boolean;
  vectorsForVersion(db: DatabaseSync, space: VectorSpace, libraryId: string, model: string, versionId: string): VectorEntry[];
  searchTop(db: DatabaseSync, space: VectorSpace, libraryId: string, query: Float32Array, opts: SearchTopOptions): VectorMatch[];
  searchClosestVersions(
    db: DatabaseSync,
    space: VectorSpace,
    libraryId: string,
    queries: Float32Array[],
    opts: SearchClosestOptions,
  ): { versionId: string; score: number }[];
  invalidate(db: DatabaseSync, space?: VectorSpace, versionId?: string): void;
  clear(db?: DatabaseSync): void;
}

const SQL_IN_BATCH = 500;
const EPS_GUARD = 1e-5;

interface IndexedItem {
  version_id: string;
  slot: number;
  start_s: number;
  raw: Float32Array;
  dims: number;
  norm: number;
  scale: number;
  q: Int8Array;
  eps: number;
}

interface VersionBucket {
  count: number;
  sizeSum: number;
  rowidSum: number;
  sig: string;
  items: IndexedItem[];
}

interface PartitionIndex {
  versions: Map<string, VersionBucket>;
}

interface DbCache {
  dataVersion: number;
  partitions: Map<string, PartitionIndex>;
}

interface MetaRow {
  version_id: string;
  cnt: number;
  size_sum: number;
  rowid_sum: number;
  sig: string;
}

function readDataVersion(db: DatabaseSync): number {
  return (db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined)?.data_version ?? 0;
}

const toFloat32 = (b: Uint8Array): Float32Array => new Float32Array(Uint8Array.from(b).buffer);

/** Quantizes a vector to unit-length Int8 with an exact L2 error bound `eps` for Cauchy-Schwarz pruning. */
function indexItem(version_id: string, slot: number, start_s: number, raw: Float32Array): IndexedItem {
  const dims = raw.length;
  let normSq = 0;
  for (let i = 0; i < dims; i++) normSq += raw[i]! * raw[i]!;
  const norm = Math.sqrt(normSq);
  const q = new Int8Array(dims);
  if (norm === 0 || dims === 0) {
    return { version_id, slot, start_s, raw, dims, norm: 0, scale: 0, q, eps: 0 };
  }
  const invNorm = 1 / norm;
  let maxAbs = 0;
  for (let i = 0; i < dims; i++) {
    const a = Math.abs(raw[i]! * invNorm);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs / 127;
  if (scale === 0) {
    return { version_id, slot, start_s, raw, dims, norm, scale: 0, q, eps: 0 };
  }
  const invScale = 1 / scale;
  let errSq = 0;
  for (let i = 0; i < dims; i++) {
    const u = raw[i]! * invNorm;
    const qi = Math.max(-127, Math.min(127, Math.round(u * invScale)));
    q[i] = qi;
    const diff = u - qi * scale;
    errSq += diff * diff;
  }
  return { version_id, slot, start_s, raw, dims, norm, scale, q, eps: Math.sqrt(errSq) };
}

function unitOf(v: Float32Array): Float32Array | null {
  let normSq = 0;
  for (let i = 0; i < v.length; i++) normSq += v[i]! * v[i]!;
  const norm = Math.sqrt(normSq);
  if (norm === 0) return null;
  const inv = 1 / norm;
  const u = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) u[i] = v[i]! * inv;
  return u;
}

/** Exact upper bound on `cosine(q, item.raw)` via Int8 dot product + Cauchy-Schwarz error bound. */
function upperBound(uQuery: Float32Array | null, item: IndexedItem): number {
  if (!uQuery || item.norm === 0 || item.scale === 0) return 0;
  const q = item.q;
  let dot = 0;
  for (let i = 0; i < q.length; i++) dot += uQuery[i]! * q[i]!;
  return item.scale * dot + item.eps + EPS_GUARD;
}

const sigDbs = new WeakSet<DatabaseSync>();

/** Registers deterministic `ct_blob_sig(val)` on `db` once per connection so SQLite computes 64-bit content digests in-place. */
export function ensureBlobSigFn(db: DatabaseSync): void {
  if (sigDbs.has(db)) return;
  sigDbs.add(db);
  if (typeof db.function !== "function") return;
  db.function("ct_blob_sig", { deterministic: true }, (v) => {
    if (v === null || v === undefined) return "";
    const bytes = typeof v === "string" ? Buffer.from(v, "utf8") : (v as Uint8Array);
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      h1 = Math.imul(h1 ^ b, 0x01000193);
      h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b);
    }
    return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  });
}

function readMeta(
  db: DatabaseSync,
  space: VectorSpace,
  libraryId: string,
  model: string,
  where: WhereClause[] = [],
): MetaRow[] {
  ensureBlobSigFn(db);
  const wSql = where.map((w) => ` AND ${w.sql}`).join("");
  const wParams = where.flatMap((w) => w.params);
  if (space === "pictures") {
    return db
      .prepare(
        `SELECT p.version_id, COUNT(*) AS cnt, SUM(length(p.vec)) AS size_sum, SUM(p.rowid) AS rowid_sum,
                group_concat(p.seg || ':' || p.start_s || ':' || ct_blob_sig(p.vec), ',') AS sig
         FROM pictures p JOIN assets a ON a.current_version_id = p.version_id
         WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND p.model = ? AND length(p.vec) > 0${wSql}
         GROUP BY p.version_id
         ORDER BY p.version_id`,
      )
      .all(libraryId, model, ...wParams) as unknown as MetaRow[];
  }
  return db
    .prepare(
      `SELECT e.version_id, COUNT(*) AS cnt, SUM(e.dims) AS size_sum, SUM(e.rowid) AS rowid_sum,
              group_concat(e.chunk || ':' || e.start_s || ':' || ct_blob_sig(e.vec), ',') AS sig
       FROM embeddings e JOIN assets a ON a.current_version_id = e.version_id
       WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND e.model = ? AND e.dims > 0${wSql}
       GROUP BY e.version_id
       ORDER BY e.version_id`,
    )
    .all(libraryId, model, ...wParams) as unknown as MetaRow[];
}

function readVersionMeta(db: DatabaseSync, space: VectorSpace, model: string, versionId: string): MetaRow | undefined {
  ensureBlobSigFn(db);
  if (space === "pictures") {
    return db
      .prepare(
        `SELECT p.version_id, COUNT(*) AS cnt, SUM(length(p.vec)) AS size_sum, SUM(p.rowid) AS rowid_sum,
                group_concat(p.seg || ':' || p.start_s || ':' || ct_blob_sig(p.vec), ',') AS sig
         FROM pictures p
         WHERE p.version_id = ? AND p.model = ? AND length(p.vec) > 0
         GROUP BY p.version_id`,
      )
      .get(versionId, model) as unknown as MetaRow | undefined;
  }
  return db
    .prepare(
      `SELECT e.version_id, COUNT(*) AS cnt, SUM(e.dims) AS size_sum, SUM(e.rowid) AS rowid_sum,
              group_concat(e.chunk || ':' || e.start_s || ':' || ct_blob_sig(e.vec), ',') AS sig
       FROM embeddings e
       WHERE e.version_id = ? AND e.model = ? AND e.dims > 0
       GROUP BY e.version_id`,
    )
    .get(versionId, model) as unknown as MetaRow | undefined;
}

function fetchVersionBlobs(
  db: DatabaseSync,
  space: VectorSpace,
  model: string,
  versionIds: string[],
): Map<string, IndexedItem[]> {
  const grouped = new Map<string, IndexedItem[]>();
  for (let i = 0; i < versionIds.length; i += SQL_IN_BATCH) {
    const batch = versionIds.slice(i, i + SQL_IN_BATCH);
    const placeholders = batch.map(() => "?").join(",");
    const rows =
      space === "pictures"
        ? (db
            .prepare(
              `SELECT version_id, seg AS slot, start_s, vec FROM pictures
               WHERE model = ? AND length(vec) > 0 AND version_id IN (${placeholders})
               ORDER BY version_id, seg`,
            )
            .all(model, ...batch) as { version_id: string; slot: number; start_s: number; vec: Uint8Array }[])
        : (db
            .prepare(
              `SELECT version_id, chunk AS slot, start_s, vec FROM embeddings
               WHERE model = ? AND dims > 0 AND version_id IN (${placeholders})
               ORDER BY version_id, chunk`,
            )
            .all(model, ...batch) as { version_id: string; slot: number; start_s: number; vec: Uint8Array }[]);
    for (const r of rows) {
      const list = grouped.get(r.version_id) ?? [];
      list.push(indexItem(r.version_id, r.slot, r.start_s, toFloat32(r.vec)));
      grouped.set(r.version_id, list);
    }
  }
  return grouped;
}

const MAX_PARTITION_VERSIONS = 4_000;

/**
 * Default in-process indexed vector backend: zero native dependencies, incremental metadata-only sync,
 * and Int8 quantized Cauchy-Schwarz upper-bound pruning with exact Float32 cosine scoring.
 */
export class IndexedVectorBackend implements VectorBackend {
  readonly name = "indexed";
  private readonly store = new WeakMap<DatabaseSync, DbCache>();
  private readonly dbs = new Set<WeakRef<DatabaseSync>>();
  private hits = 0;
  private misses = 0;

  private dbState(db: DatabaseSync): DbCache {
    ensureBlobSigFn(db);
    const dv = readDataVersion(db);
    let state = this.store.get(db);
    if (!state) {
      state = { dataVersion: dv, partitions: new Map() };
      this.store.set(db, state);
      this.dbs.add(new WeakRef(db));
    } else if (state.dataVersion !== dv) {
      state.dataVersion = dv;
      state.partitions.clear();
    }
    return state;
  }

  private partition(db: DatabaseSync, space: VectorSpace, libraryId: string, model: string): PartitionIndex {
    const state = this.dbState(db);
    const key = `${space}\0${libraryId}\0${model}`;
    let part = state.partitions.get(key);
    if (!part) {
      part = { versions: new Map() };
      state.partitions.set(key, part);
    }
    return part;
  }

  private setBucket(part: PartitionIndex, versionId: string, bucket: VersionBucket): void {
    if (part.versions.has(versionId)) part.versions.delete(versionId);
    else if (part.versions.size >= MAX_PARTITION_VERSIONS) {
      const oldest = part.versions.keys().next().value;
      if (oldest !== undefined) part.versions.delete(oldest);
    }
    part.versions.set(versionId, bucket);
  }

  /** Syncs only new/changed versions into the partition index and returns the active buckets for `where`. */
  private sync(
    db: DatabaseSync,
    space: VectorSpace,
    libraryId: string,
    model: string,
    where: WhereClause[] = [],
  ): { buckets: VersionBucket[]; metaCount: number } {
    const part = this.partition(db, space, libraryId, model);
    const meta = readMeta(db, space, libraryId, model, where);
    if (!meta.length) {
      if (!where.length) part.versions.clear();
      return { buckets: [], metaCount: 0 };
    }
    const stale: MetaRow[] = [];
    const seen = where.length ? null : new Set<string>();
    for (const m of meta) {
      seen?.add(m.version_id);
      const cur = part.versions.get(m.version_id);
      if (!cur || cur.count !== m.cnt || cur.sizeSum !== m.size_sum || cur.rowidSum !== m.rowid_sum || cur.sig !== m.sig) {
        stale.push(m);
        if (space === "embeddings") this.misses++;
      } else if (space === "embeddings") {
        this.hits++;
      }
    }
    if (seen) {
      for (const vid of part.versions.keys()) {
        if (!seen.has(vid)) part.versions.delete(vid);
      }
    }
    if (stale.length) {
      const fetched = fetchVersionBlobs(
        db,
        space,
        model,
        stale.map((m) => m.version_id),
      );
      for (const m of stale) {
        this.setBucket(part, m.version_id, {
          count: m.cnt,
          sizeSum: m.size_sum,
          rowidSum: m.rowid_sum,
          sig: m.sig,
          items: fetched.get(m.version_id) ?? [],
        });
      }
    }
    const buckets: VersionBucket[] = [];
    for (const m of meta) {
      const b = part.versions.get(m.version_id);
      if (b) buckets.push(b);
    }
    return { buckets, metaCount: meta.length };
  }

  /** Pre-warms a single version's vectors into its partition index right after writing them. */
  warmVersion(db: DatabaseSync, space: VectorSpace, libraryId: string, model: string, versionId: string): void {
    const part = this.partition(db, space, libraryId, model);
    const m = readVersionMeta(db, space, model, versionId);
    if (!m) {
      part.versions.delete(versionId);
      return;
    }
    const fetched = fetchVersionBlobs(db, space, model, [versionId]);
    this.setBucket(part, versionId, {
      count: m.cnt,
      sizeSum: m.size_sum,
      rowidSum: m.rowid_sum,
      sig: m.sig,
      items: fetched.get(versionId) ?? [],
    });
  }

  hasVectors(db: DatabaseSync, space: VectorSpace, libraryId: string, model: string, where: WhereClause[] = []): boolean {
    const wSql = where.map((w) => ` AND ${w.sql}`).join("");
    const wParams = where.flatMap((w) => w.params);
    if (space === "pictures") {
      return !!db
        .prepare(
          `SELECT 1 FROM pictures p JOIN assets a ON a.current_version_id = p.version_id
           WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND p.model = ? AND length(p.vec) > 0${wSql}
           LIMIT 1`,
        )
        .get(libraryId, model, ...wParams);
    }
    return !!db
      .prepare(
        `SELECT 1 FROM embeddings e JOIN assets a ON a.current_version_id = e.version_id
         WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND e.model = ? AND e.dims > 0${wSql}
         LIMIT 1`,
      )
      .get(libraryId, model, ...wParams);
  }

  vectorsForVersion(db: DatabaseSync, space: VectorSpace, libraryId: string, model: string, versionId: string): VectorEntry[] {
    const { buckets } = this.sync(db, space, libraryId, model, [
      { sql: "a.current_version_id = ?", params: [versionId] },
    ]);
    const out: VectorEntry[] = [];
    for (const b of buckets) {
      for (const it of b.items) {
        out.push({ version_id: it.version_id, slot: it.slot, start_s: it.start_s, vec: it.raw });
      }
    }
    return out;
  }

  searchTop(db: DatabaseSync, space: VectorSpace, libraryId: string, query: Float32Array, opts: SearchTopOptions): VectorMatch[] {
    const top = Math.max(0, Math.floor(opts.top));
    if (top === 0) return [];
    const floor = opts.floor ?? -1;
    const { buckets } = this.sync(db, space, libraryId, opts.model, opts.where);
    if (!buckets.length) return [];

    const dims = query.length;
    const uQuery = unitOf(query);
    // Keep top-K candidates in a sorted small array (top <= 50) to tighten the pruning threshold dynamically.
    const best: { item: IndexedItem; score: number }[] = [];
    let cutoff = floor;

    for (const bucket of buckets) {
      for (const item of bucket.items) {
        if (item.dims !== dims) continue;
        if (opts.exclude?.(item)) continue;
        // Exact upper-bound pruning: when the top-K buffer is full, skip items that cannot possibly enter top-K.
        const bound = upperBound(uQuery, item);
        if (bound < cutoff) continue;
        const score = cosine(query, item.raw);
        if (score < floor) continue;
        if (best.length === top && score <= best[top - 1]!.score) continue;
        // Binary-insert descending (preserving insertion order on ties).
        let lo = 0;
        let hi = best.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (best[mid]!.score >= score) lo = mid + 1;
          else hi = mid;
        }
        best.splice(lo, 0, { item, score });
        if (best.length > top) best.pop();
        if (best.length === top && best[top - 1]!.score > cutoff) {
          cutoff = best[top - 1]!.score;
        }
      }
    }

    return best.map(({ item, score }) => ({
      version_id: item.version_id,
      slot: item.slot,
      start_s: item.start_s,
      score,
    }));
  }

  searchClosestVersions(
    db: DatabaseSync,
    space: VectorSpace,
    libraryId: string,
    queries: Float32Array[],
    opts: SearchClosestOptions,
  ): { versionId: string; score: number }[] {
    if (!queries.length) return [];
    const { buckets } = this.sync(db, space, libraryId, opts.model, opts.where);
    if (!buckets.length) return [];

    const dims = queries[0]!.length;
    const unitQueries = queries.map(unitOf);
    const floor = opts.floor;
    const out: { versionId: string; score: number }[] = [];

    for (const bucket of buckets) {
      if (!bucket.items.length) continue;
      const versionId = bucket.items[0]!.version_id;
      if (opts.excludeVersionId && versionId === opts.excludeVersionId) continue;
      let bestForVersion = -1;
      let threshold = floor;

      for (const item of bucket.items) {
        if (item.dims !== dims) continue;
        for (let qi = 0; qi < queries.length; qi++) {
          const bound = upperBound(unitQueries[qi]!, item);
          if (bound < threshold) continue;
          const s = cosine(queries[qi]!, item.raw);
          if (s > bestForVersion) {
            bestForVersion = s;
            if (s > threshold) threshold = s;
          }
        }
      }
      if (bestForVersion >= floor) {
        out.push({ versionId, score: bestForVersion });
      }
    }

    out.sort((a, b) => b.score - a.score);
    return out;
  }

  invalidate(db: DatabaseSync, space?: VectorSpace, versionId?: string): void {
    const state = this.store.get(db);
    if (!state) return;
    for (const [key, part] of state.partitions) {
      if (space && !key.startsWith(`${space}\0`)) continue;
      if (versionId) part.versions.delete(versionId);
      else part.versions.clear();
    }
  }

  invalidateAll(space?: VectorSpace, versionId?: string): void {
    for (const ref of this.dbs) {
      const db = ref.deref();
      if (!db) this.dbs.delete(ref);
      else this.invalidate(db, space, versionId);
    }
  }

  stats(space?: VectorSpace): { size: number; maxSize: number; hits: number; misses: number } {
    let size = 0;
    for (const ref of this.dbs) {
      const db = ref.deref();
      if (!db) {
        this.dbs.delete(ref);
        continue;
      }
      const state = this.store.get(db);
      if (!state) continue;
      for (const [key, part] of state.partitions) {
        if (space && !key.startsWith(`${space}\0`)) continue;
        size += part.versions.size;
      }
    }
    return { size, maxSize: MAX_PARTITION_VERSIONS, hits: this.hits, misses: this.misses };
  }

  clear(db?: DatabaseSync): void {
    if (db) {
      this.store.delete(db);
      return;
    }
    for (const ref of this.dbs) {
      const d = ref.deref();
      if (d) this.store.delete(d);
    }
    this.dbs.clear();
    this.hits = 0;
    this.misses = 0;
  }
}

const defaultBackend = new IndexedVectorBackend();
let activeBackend: VectorBackend = defaultBackend;

/** Returns the active `VectorBackend` (allows test overrides or custom backends). */
export function vectorStore(_db?: DatabaseSync): VectorBackend {
  return activeBackend;
}

/** Overrides the active vector backend (primarily for tests or custom native extensions). Pass `null` to restore default. */
export function setVectorBackend(backend: VectorBackend | null): void {
  activeBackend = backend ?? defaultBackend;
}

/** Invalidates cached vector entries for `versionId` (or the whole `space`) on `db`. */
export function invalidateVectors(db: DatabaseSync, space?: VectorSpace, versionId?: string): void {
  activeBackend.invalidate(db, space, versionId);
}

/** Invalidates cached vector entries across all open `DatabaseSync` instances. */
export function invalidateAllVectors(space?: VectorSpace, versionId?: string): void {
  defaultBackend.invalidateAll(space, versionId);
}

/** Pre-warms `versionId`'s vectors in the default indexed vector store after a write. */
export function warmVersionVectors(db: DatabaseSync, space: VectorSpace, libraryId: string, model: string, versionId: string): void {
  if (activeBackend === defaultBackend) defaultBackend.warmVersion(db, space, libraryId, model, versionId);
}

/** Diagnostic cache statistics for `space` (or all spaces) in the default indexed vector store. */
export function vectorCacheStats(space?: VectorSpace): { size: number; maxSize: number; hits: number; misses: number } {
  return defaultBackend.stats(space);
}
