import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import { env, serverKind } from "./env";
import { canUpdateProgram } from "../../contracts/local-ai";
import { nativeIncident, type Incident } from "../../contracts/incidents";

type StoredIncident = Incident & { account?: string; id?: string; enabled?: boolean; version?: string };
let recent: StoredIncident[] | undefined;
const file = () => path.join(env.dataDir, "recent-incidents.json");
const local = () => serverKind() === "mac";
const read = (name: string): StoredIncident[] => {
  try {
    const data = JSON.parse(readFileSync(name, "utf8"));
    return Array.isArray(data) ? data.filter((e) => e && Number.isFinite(e.at) && typeof e.kind === "string") : [];
  } catch { return []; }
};

function history() {
  return recent ??= local() ? read(file()) : [];
}

/** Only fixed event names, program ids and numbers. No paths, report bodies, prompts or command output. */
export function remember(e: Incident & { account?: string }) {
  const rows = history();
  rows.push(e);
  if (rows.length > 60) rows.shift();
  if (!local()) return;
  try {
    writeFileSync(file() + ".tmp", JSON.stringify(rows), { mode: 0o600 });
    renameSync(file() + ".tmp", file());
  } catch { /* A full disk must not interrupt recovery. */ }
}

export function incidentsFor(account: string, owner: boolean) {
  return history().filter((e) => e.account ? e.account === account : owner)
    .map(({ account: _, ...e }) => e).sort((a, b) => a.at - b.at).slice(-30);
}

export function updateIncident(body: unknown, account: string) {
  const b = body as Record<string, unknown> | null;
  if (!b || !canUpdateProgram(b.program) || typeof b.outcome !== "string" ||
      !["started", "updated", "skipped", "missing", "updater", "verification", "interrupted", "timeout", "refresh"].includes(b.outcome) ||
      typeof b.durationMs !== "number" || !Number.isSafeInteger(b.durationMs) || b.durationMs < 0) return;
  const props = { program: b.program, outcome: b.outcome, durationMs: b.durationMs };
  remember({ kind: "provider-update", account, at: Date.now(), ...props });
  return props;
}

// Older app versions saved the whole last row. Its field order can change on every native write.
const eventId = (r: StoredIncident) => r.id ?? [r.at, r.kind, r.status, r.count, r.enabled].join("|");
let position: { cursor: string; seen: string; dirty: boolean } | undefined;

/** One writer (the app), one reader (its bundled server). Advance even with reports off. */
export function consumeMacIncidents(emit: (kind: string, at: number, status: number, count: number, version?: string) => void) {
  const folder = process.env.CT_APP_FOLDER;
  if (!folder || !local()) return;
  const cursor = path.join(folder, "mac-incidents-seen");
  const rows = read(path.join(folder, "mac-incidents.json"));
  if (!rows.length) return;
  try {
    if (position?.cursor !== cursor) {
      const saved = existsSync(cursor) ? readFileSync(cursor, "utf8") : "";
      let seen = saved;
      if (saved.startsWith("{")) {
        try { seen = eventId(JSON.parse(saved)); } catch { seen = ""; }
      }
      position = { cursor, seen, dirty: false };
    }
    const index = rows.map(eventId).lastIndexOf(position.seen);
    for (const row of rows.slice(index + 1)) {
      position.seen = eventId(row);
      position.dirty = true;
      const e = nativeIncident(row);
      if (!e) continue;
      remember(e);
      if (row.enabled === true) {
        const version = typeof row.version === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(row.version) ? row.version : undefined;
        emit(e.kind, e.at, e.status, e.count, version);
      }
    }
    if (!position.dirty) return;
    writeFileSync(cursor + ".tmp", position.seen, { mode: 0o600 });
    renameSync(cursor + ".tmp", cursor);
    position.dirty = false;
  } catch { /* Diagnostic storage may be unavailable. */ }
}
