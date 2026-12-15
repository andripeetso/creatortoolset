/**
 * Client for the community catalog's read side (api/pack-catalog.ts). The shapes are contracts/pack-catalog.ts.
 * Every failed request throws a CatalogError with the server's message, its problems list, and its publishAt link
 * (publishing happens on the catalog's own site) or reason (a delisted pack).
 */
import type { CatalogDetail, CatalogEntry, CatalogInstallResult, UpdateRow } from "@contracts/pack-catalog";
import type { InstalledPack, Pack, PackSlot } from "@contracts/packs";

export class CatalogError extends Error {
  status: number;
  problems: string[];
  publishAt?: string;
  reason?: string;

  constructor(message: string, status: number, problems: string[] = [], publishAt?: string, reason?: string) {
    super(message);
    this.name = "CatalogError";
    this.status = status;
    this.problems = problems;
    this.publishAt = publishAt;
    this.reason = reason;
  }
}

export async function json<T>(res: Response): Promise<T> {
  const j = (await res.json().catch(() => null)) as {
    error?: string;
    problems?: string[];
    publishAt?: string;
    reason?: string;
  } | null;
  if (!res.ok) throw new CatalogError(j?.error || `Request failed (${res.status})`, res.status, j?.problems, j?.publishAt, j?.reason);
  return j as T;
}

const jsonInit = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** Browse the catalog: a search over name, description, niche and author; `slot` = packs with instructions for it. */
export async function browseCatalog(opts: { q?: string; slot?: PackSlot } = {}): Promise<CatalogEntry[]> {
  const qs = new URLSearchParams();
  if (opts.q) qs.set("q", opts.q);
  if (opts.slot) qs.set("slot", opts.slot);
  const suffix = qs.size ? `?${qs}` : "";
  return json<CatalogEntry[]>(await fetch(`/api/pack-catalog/public${suffix}`));
}

/** One listed pack with its full text. A delisted pack throws a CatalogError with status 410 and `reason`. */
export async function catalogPack(id: string): Promise<CatalogDetail> {
  return json<CatalogDetail>(await fetch(`/api/pack-catalog/public/${encodeURIComponent(id)}`));
}

/** Install the latest approved version into the signed-in account: every project when `projectIds` is empty or missing. */
export async function installCatalogPack(id: string, projectIds?: string[]): Promise<CatalogInstallResult> {
  return json<CatalogInstallResult>(await fetch(`/api/pack-catalog/${encodeURIComponent(id)}/install`, jsonInit({ projectIds })));
}

export async function updateCatalogPack(id: string, from: string, latest: string, automatic = false): Promise<CatalogInstallResult> {
  return json(await fetch(`/api/pack-catalog/${encodeURIComponent(id)}/update`, jsonInit({ from, latest, automatic })));
}

export async function setPackAutoUpdate(id: string, from: string, on: boolean): Promise<InstalledPack> {
  return json(await fetch(`/api/pack-catalog/${encodeURIComponent(id)}/auto-update`, jsonInit({ from, on }, "PUT")));
}

/** The app checks only skill downloads in the background. Community also checks other kinds of packs. */
export async function catalogUpdates(skillsOnly = false, signal?: AbortSignal): Promise<UpdateRow[]> {
  return json(await fetch("/api/pack-catalog/updates" + (skillsOnly ? "?skills=1" : ""), { signal }));
}

export async function reconcileRemovals(rows: UpdateRow[]) {
  await Promise.allSettled(rows.filter(r => r.needsDelisting).map(({ id, installed }) =>
    fetch(`/api/pack-catalog/${encodeURIComponent(id)}/delist`, jsonInit({ from: installed })),
  ));
}

/** This server only reads the catalog: it answers 409 with `publishAt`, the catalog's site, where packs are sent. */
export async function submitPack(pack: Pack): Promise<unknown> {
  return json<unknown>(await fetch("/api/pack-catalog/submit", jsonInit({ pack, rights: true })));
}

/** What the Mac app answers a publish with (Account.swift publish). */
export type MacPublish = { state: "sent" | "signedOut" | "cancelled" | "off" | "error"; message?: string };
type PublishBridge = { postMessage: (m: string) => Promise<MacPublish> };

/**
 * Publish with the Mac app's Creator Toolset account: the app shows its own alert with the pack's name and what it
 * holds, and only a click there sends it to the catalog for review. Null without the Mac app, or with one from before
 * it could, so the caller offers the file instead.
 */
export async function publishFromMac(pack: Pack): Promise<MacPublish | null> {
  const bridge = (window as unknown as { webkit?: { messageHandlers?: { publishPack?: PublishBridge } } }).webkit?.messageHandlers?.publishPack;
  if (!bridge) return null;
  try {
    return await bridge.postMessage(JSON.stringify(pack));
  } catch (e) {
    return { state: "error", message: e instanceof Error ? e.message : String(e) };
  }
}
