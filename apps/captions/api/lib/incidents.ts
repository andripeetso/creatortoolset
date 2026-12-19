import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import { env, serverKind } from "./env";
import { canUpdateProgram } from "../../contracts/local-ai";

const nativeKinds = ["mac-crash", "web-terminated", "server-exit", "server-signal", "server-timeout", "server-restart"];
type Incident = { at: number; kind: string; status?: number; count?: number; program?: string; durationMs?: number; outcome?: string; account?: string };
let recent: Incident[] | undefined;
const file = () => path.join(env.dataDir, "recent-incidents.json");
const local = () => serverKind() === "mac";
const read = (name: string): Incident[] => {
  try {
    const data = JSON.parse(readFileSync(name, "utf8"));
    return Array.isArray(data) ? data.filter((e) => e && Number.isFinite(e.at) && typeof e.kind === "string") : [];
  } catch { return []; }
};

function history() {
  return recent ??= local() ? read(file()) : [];
}

/** Only fixed event names, program ids and numbers. No paths, report bodies, prompts or command output. */
export function remember(e: Incident) {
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

/** One writer (the app), one reader (its bundled server). Advance even with reports off. */
export function consumeMacIncidents(emit: (kind: string, at: number, status: number, count: number) => void) {
  const folder = process.env.CT_APP_FOLDER;
  if (!folder || !local()) return;
  const cursor = path.join(folder, "mac-incidents-seen");
  const rows = read(path.join(folder, "mac-incidents.json"));
  if (!rows.length) return;
  try {
    const seen = existsSync(cursor) ? readFileSync(cursor, "utf8") : "";
    const index = rows.map((r) => JSON.stringify(r)).lastIndexOf(seen);
    if (index === rows.length - 1) return;
    for (const row of rows.slice(index + 1)) {
      if (!nativeKinds.includes(row.kind)) continue;
      const status = Number.isSafeInteger(row.status) ? row.status! : 0;
      const count = Number.isSafeInteger(row.count) ? row.count! : 0;
      remember({ at: row.at, kind: row.kind, status, count });
      if ((row as { enabled?: boolean }).enabled === true) emit(row.kind, row.at, status, count);
    }
    writeFileSync(cursor, JSON.stringify(rows.at(-1)), { mode: 0o600 });
  } catch { /* Diagnostic storage may be unavailable. */ }
}
