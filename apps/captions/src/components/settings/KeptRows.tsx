import { useEffect, useState } from "react";
import { EMPTIED, type KeptKind, type KeptRow, type KeptView, type WorkspaceStorage } from "@contracts/storage";
import { Button } from "@/components/ui/button";
import { confirmDialog, type DialogOpts } from "@/lib/dialogs";
import { useCachedLoad } from "@/lib/local-cache";
import { cacheFolder, chooseCacheFolder, chooseDownloadLocation, downloadLocation, showCacheFolder, showDownloadLocation, thisMacBridge, thisMacState } from "@/lib/thisMac";
import { call } from "./StorageRows";
import { Card, EmptyRow, ErrorRow, InfoTip, LoadingRow, Row, RowMenu, saveFailed, Section } from "./ui";

/**
 * "Your files" (api/kept.ts): what this account keeps in the server's data folder, in every workspace, one row per kind
 * with its size, the biggest first, and the total beside the title. Each row has a bar: its share of everything kept, all on one scale
 * and in one colour, so the rows compare at a glance (the same bar as Settings → Usage). Each computer's proxies are a
 * row of their own. The trash, a chat's pictures and videos, finished renders and a computer's proxies have Empty, which asks first in the app's own dialog; the rest is the account's work,
 * deleted one by one in its own tool.
 */

const KEPT_API = "/api/devices/storage/kept";
const WORKSPACES_API = `${KEPT_API}/workspaces`;

const LABEL: Record<KeptKind, [title: string, one: string, many: string]> = {
  captions: ["Caption Studio projects", "project", "projects"],
  review: ["Review videos", "video", "videos"],
  notes: ["Video Notes", "note", "notes"],
  guides: ["Guides", "guide", "guides"],
  enhance: ["Audio Enhancer sessions", "session", "sessions"],
  editor: ["Editor edits", "edit", "edits"],
  analyzer: ["Content Analyzer posts", "post", "posts"],
  workshop: ["Content Workshop sessions and sources", "item", "items"],
  designs: ["Designs", "design", "designs"],
  "captions-trash": ["Deleted Caption Studio projects", "project", "projects"],
  "review-trash": ["Deleted Review videos", "video", "videos"],
  "editor-trash": ["Deleted Editor edits", "edit", "edits"],
  library: ["Media Library", "item", "items"],
  "chat-pictures": ["Chat pictures", "picture", "pictures"],
  exports: ["Exported videos", "video", "videos"],
  "chat-videos": ["Chat videos", "video", "videos"],
  "look-sheets": ["Shot description sheets on the Mac", "clip", "clips"],
  proxies: ["Proxies", "clip", "clips"],
};

/** A row's title: a computer's proxies name the computer (one row each). */
export const keptTitle = (r: KeptRow) => (r.device ? `Proxies on ${r.device.name}` : LABEL[r.kind][0]);

export const bytesLabel = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
/** A whole-GB cap reads "25 GB" as the copy does; any other cap keeps its exact size. */
export const capLabel = (n: number) => (n % 1e9 === 0 ? `${n / 1e9} GB` : bytesLabel(n));

const keepLabel = (days: number) => (days < 1 ? `deleted after ${Math.round(days * 24)} hours` : `deleted after ${days} ${days === 1 ? "day" : "days"}`);

export function keptLine(r: KeptRow): string {
  const [, one, many] = LABEL[r.kind];
  return [bytesLabel(r.bytes), r.items ? `${r.items} ${r.items === 1 ? one : many}` : "", r.keepDays ? keepLabel(r.keepDays) : ""].filter(Boolean).join(" · ");
}

/** The rows the page shows: the kinds that hold something, the biggest first. */
export const keptRows = (rows: KeptRow[]): KeptRow[] => rows.filter((r) => r.items > 0 || r.bytes > 0).sort((a, b) => b.bytes - a.bytes);

/** A row's share of everything kept, as the bar's hover text and its name for a screen reader say it. */
export const shareLabel = (bytes: number, total: number): string => {
  const pct = total > 0 ? (bytes / total) * 100 : 0;
  return `${pct > 0 && pct < 1 ? "under 1" : Math.round(pct)}% of ${bytesLabel(total)}`;
};

/** The bar under a row: this kind's share of the total. A kind that holds something always shows, however small. */
function ShareBar({ name, bytes, total }: { name: string; bytes: number; total: number }) {
  const pct = total > 0 ? (bytes / total) * 100 : 0;
  return (
    <div role="meter" aria-label={`${name}: ${shareLabel(bytes, total)}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} title={shareLabel(bytes, total)} className="h-2 w-full overflow-hidden rounded-full bg-muted">
      {bytes > 0 && <div className="h-full min-w-0.5 rounded-full bg-foreground/60" style={{ width: `${pct}%` }} />}
    </div>
  );
}

/** What Empty deletes, for the question asked before it: the thing in one word pair, then the one line on what is kept (the button says how much). */
const ASK: Partial<Record<KeptKind, [thing: string, kept: string]>> = {
  "captions-trash": ["deleted Caption Studio project", "This cannot be undone."],
  "review-trash": ["deleted Review video", "This cannot be undone."],
  "editor-trash": ["deleted Editor edit", "This cannot be undone."],
  "chat-pictures": ["chat picture", "The chats are not deleted."],
  exports: ["exported video", "The projects are not deleted."],
  "chat-videos": ["chat video", "A video sent on to another tool is not deleted."],
  "look-sheets": ["", "The shot descriptions are not deleted."],
  proxies: ["", "Clips kept offline are not deleted."],
};

/** The question Empty asks first, in the app's own dialog: how many of what in the title, what is kept under it, how much on the button. */
export function emptyQuestion(r: KeptRow): DialogOpts {
  const [thing, kept] = ASK[r.kind] ?? [LABEL[r.kind][1], ""];
  const s = r.items === 1 ? "" : "s";
  return {
    title:
      r.kind === "look-sheets"
        ? `Delete the shot description sheets of ${r.items} clip${s}?`
        : r.kind === "proxies"
          ? `Delete the proxies of ${r.items} clip${s} on ${r.device?.name ?? "your computers"}?`
          : `Delete ${r.items} ${thing}${s}?`,
    body: kept,
    ok: `Delete ${bytesLabel(r.bytes)}`,
    danger: true,
  };
}

/** Empty always asks first (never skipped by the "ask before deleting" setting: this deletes many things at once, for good). */
function EmptyButton({ row, onEmpty }: { row: KeptRow; onEmpty: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      onClick={async () => {
        if (!(await confirmDialog(emptyQuestion(row)))) return;
        setBusy(true);
        await onEmpty().finally(() => setBusy(false));
      }}
    >
      {busy ? "Emptying…" : "Empty"}
    </Button>
  );
}

/** This Mac's device id in the Mac app (null in a browser, or until the app answers): its proxy cache is under This computer. */
function useThisDevice(): string | null {
  const [device, setDevice] = useState<string | null>(null);
  useEffect(() => void thisMacState().then((s) => setDevice(s?.device ?? null)), []);
  return device;
}

export function KeptSection() {
  const kept = useCachedLoad<KeptView>(KEPT_API, () => call<KeptView>(KEPT_API), { own: true });
  const mine = useThisDevice();
  // a failed Empty: what went wrong, and the same Empty again for Retry
  const [error, setError] = useState<{ detail: string; retry: () => void } | null>(null);
  const rows = kept.data && keptRows(kept.data.rows).filter((r) => !(r.kind === "proxies" && r.device?.id === mine));
  const total = rows?.reduce((n, r) => n + r.bytes, 0) ?? 0;
  const empty = async (kind: KeptKind, device?: string) => {
    setError(null);
    await call<KeptView>(`${KEPT_API}/${kind}/empty${device ? `?device=${encodeURIComponent(device)}` : ""}`, "POST").catch((e: unknown) =>
      setError({ detail: e instanceof Error ? e.message : String(e), retry: () => void empty(kind, device) }),
    );
    await kept.refresh().catch(() => {});
  };
  return (
    <Section
      title={
        <>
          Your files
          {total > 0 && <span className="ml-2 font-normal text-muted-foreground">{bytesLabel(total)}</span>}
        </>
      }
    >
      <Card>
        {!kept.data && !kept.error ? (
          <LoadingRow />
        ) : !rows ? (
          <ErrorRow title="Could not load files" detail={kept.error} retry={() => void kept.refresh().catch(() => {})} />
        ) : rows.length === 0 ? (
          <EmptyRow title="No files" />
        ) : (
          rows.map((r) => (
            <Row
              key={r.device ? `${r.kind}:${r.device.id}` : r.kind}
              title={keptTitle(r)}
              description={keptLine(r)}
              control={EMPTIED.includes(r.kind) && r.bytes > 0 ? <EmptyButton row={r} onEmpty={() => empty(r.kind, r.device?.id)} /> : undefined}
            >
              <ShareBar name={keptTitle(r)} bytes={r.bytes} total={total} />
            </Row>
          ))
        )}
        {error && <ErrorRow title="Could not empty" detail={error.detail} retry={error.retry} />}
      </Card>
    </Section>
  );
}

/** Storage › Workspaces (admin, a server): the Media Library's bytes on this server for each workspace (M19). */
export function WorkspaceStorageSection() {
  const work = useCachedLoad<WorkspaceStorage[]>(WORKSPACES_API, () => call<WorkspaceStorage[]>(WORKSPACES_API), { own: true });
  return (
    <Section title={<>Workspaces <InfoTip text="Media Library files stored on this server for each workspace: originals, proxies and analysis files." /></>}>
      <Card>
        {!work.data && !work.error ? (
          <LoadingRow />
        ) : !work.data ? (
          <ErrorRow title="Could not load workspaces" detail={work.error} retry={() => void work.refresh().catch(() => {})} />
        ) : work.data.length === 0 ? (
          <EmptyRow title="No workspaces" />
        ) : (
          work.data.map((w) => <Row key={w.id} title={w.name} control={<span className="text-sm text-muted-foreground">{bytesLabel(w.bytes)}</span>} />)
        )}
      </Card>
    </Section>
  );
}

/** Storage › This computer (the Mac app only): this Mac's download cache with its limit and Empty, and where it is kept. */
export function ThisComputerSection() {
  return thisMacBridge() ? <MacComputer /> : null;
}

function MacComputer() {
  const kept = useCachedLoad<KeptView>(KEPT_API, () => call<KeptView>(KEPT_API), { own: true });
  const mine = useThisDevice();
  const [location, setLocation] = useState<string | null>(null);
  // the row shows only once the Mac answers: a Mac release without the location bridge shows nothing, not a blank path
  useEffect(() => void downloadLocation().then((r) => setLocation(r?.path ?? null), () => {}), []);
  // undefined until the Mac answers (an app without it never does); null: the internal disk's own folders
  const [cache, setCache] = useState<string | null | undefined>(undefined);
  useEffect(() => void cacheFolder().then((r) => r && "path" in r && setCache(r.path ?? null), () => {}), []);
  const row = kept.data?.rows.find((r) => r.kind === "proxies" && r.device?.id === mine);
  // the cap is named only when the server enforces one (cacheLimit), so the tooltip never promises a limit it does not hold
  const cap = row?.limit ? capLabel(row.limit) : "";
  const limit = cap ? ` of ${cap}` : "";
  const cacheTip = `Files downloaded for edits on this computer. ${cap ? `Past ${cap}, the files used longest ago are removed. ` : ""}Files you made available offline are never removed.`;
  // the computer's proxies: Empty keeps the ones made available offline (the same route as the Your files row)
  const emptyCache = async (device: string | null) => {
    await call<KeptView>(`${KEPT_API}/proxies/empty?device=${encodeURIComponent(device ?? "")}`, "POST").catch((e: unknown) => saveFailed(e instanceof Error ? e.message : "Could not empty"));
    await kept.refresh().catch(() => {});
  };
  const change = async () => {
    const r = await chooseDownloadLocation();
    if (r?.path) setLocation(r.path);
    else if (r?.error) saveFailed(r.error); // no room on that disk, or the downloads are still moving
  };
  const changeCache = async () => {
    const r = await chooseCacheFolder();
    if (r?.path) setCache(r.path);
  };
  return (
    <Section title="This computer">
      <Card>
        <Row
          title="Download cache"
          tip={cacheTip}
          control={
            <>
              <span className="text-sm text-muted-foreground">{`${bytesLabel(row?.bytes ?? 0)}${limit}`}</span>
              {row && row.bytes > 0 && <EmptyButton row={row} onEmpty={() => emptyCache(mine)} />}
            </>
          }
        />
        {location !== null && (
          <Row
            title="Download location"
            tip="Proxies and files you make available offline."
            control={
              <>
                <span className="min-w-0 truncate text-sm text-muted-foreground">{location}</span>
                <RowMenu label="Download location" items={[{ label: "Change…", onSelect: change }, { label: "Show in Finder", onSelect: () => showDownloadLocation() }]} />
              </>
            }
          />
        )}
        {cache !== undefined && (
          <Row
            title="Cache folder"
            tip="The AI Editor's temporary work, shared by all workspaces; safe to empty."
            description="Changing it moves nothing: you can delete the old folder by hand."
            control={
              <>
                <span className="min-w-0 truncate text-sm text-muted-foreground">{cache ?? "On this computer's own disk"}</span>
                <RowMenu label="Cache folder" items={[{ label: "Change…", onSelect: changeCache }, ...(cache ? [{ label: "Show in Finder", onSelect: () => showCacheFolder() }] : [])]} />
              </>
            }
          />
        )}
      </Card>
    </Section>
  );
}

/** The editor's render cache (a server whose editor keeps one answers RENDER_CACHE_API): the shots already rendered, in
 *  each edit's own project folder on the computers. */
export const RENDER_CACHE_API = "/api/editor/render-cache";
export type RenderCacheView = { bytes: number; limit: number; folders: number; clearedAt?: number };

/** Storage › Render cache: its size and Clear (asks first); nothing on a server whose editor keeps none. */
export function RenderCacheSection() {
  const rc = useCachedLoad<RenderCacheView>(RENDER_CACHE_API, () => call<RenderCacheView>(RENDER_CACHE_API), { own: true });
  const [busy, setBusy] = useState(false);
  if (!rc.data) return null;
  const { bytes, limit } = rc.data;
  const clear = async () => {
    const ok = await confirmDialog({ title: "Clear the render cache?", body: "The next render of each edit renders every shot again.", ok: `Delete ${bytesLabel(bytes)}`, danger: true });
    if (!ok) return;
    setBusy(true);
    await call<RenderCacheView>(`${RENDER_CACHE_API}/clear`, "POST").catch((e: unknown) => saveFailed(e instanceof Error ? e.message : "Could not clear"));
    await rc.refresh().catch(() => {});
    setBusy(false);
  };
  return (
    <Section title="Editor">
      <Card>
        <Row
          title="Render cache"
          tip={`Shots the editor already rendered, kept in each edit's project folder, so a change renders only the shots it touches. Past ${capLabel(limit)} in a Projects folder, the shots used longest ago are removed.`}
          control={
            <>
              <span className="text-sm text-muted-foreground">{bytesLabel(bytes)}</span>
              {bytes > 0 && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void clear()}>
                  {busy ? "Clearing…" : "Clear"}
                </Button>
              )}
            </>
          }
        />
      </Card>
    </Section>
  );
}
