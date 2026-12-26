export type Incident = { at: number; kind: string; status?: number; count?: number; program?: string; durationMs?: number; outcome?: string };
const nativeKinds = ["mac-crash", "mac-launch-interrupted", "web-terminated", "server-exit", "server-signal", "server-timeout", "server-restart"];

/** Never forward a native report body, path, local event ID or consent flag. */
export function nativeIncident(value: unknown) {
  const e = value as Incident | null;
  if (!e || !nativeKinds.includes(e.kind) || !Number.isSafeInteger(e.at)) return;
  return { at: e.at, kind: e.kind, status: Number.isSafeInteger(e.status) ? e.status! : 0, count: Number.isSafeInteger(e.count) ? e.count! : 0 };
}

/** Mac rows may already have been imported by the bundled server. */
export function reportIncidents(server: Incident[], mac: unknown): Incident[] {
  if (!Array.isArray(mac)) return server;
  const rows = [...server];
  for (const value of mac.slice(-30)) {
    const e = nativeIncident(value);
    if (e && !rows.some((r) => r.at === e.at && r.kind === e.kind && r.status === e.status && r.count === e.count)) rows.push(e);
  }
  return rows.sort((a, b) => a.at - b.at).slice(-30);
}
