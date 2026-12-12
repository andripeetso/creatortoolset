import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import type { LibrarySummary, ShareFile, ShareRow } from "@contracts/library";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { canChange, useMe } from "@/lib/auth";
import { createShare, listLibraries, useLibraryChanges } from "@/lib/library";
import { useCachedLoad } from "@/lib/local-cache";
import { clipHref, daysLeft, knownLink, LINK_DAYS, linksOf, rememberLink } from "./clip";

/**
 * Share one clip, or with `target` a Finals piece or one version of it. Opening it gives its own link in the app at once, with Copy: it opens for the people who can
 * open the library. "Anyone with the link" makes a public link (watch only, 7 days, no password) and the box then
 * gives that one; turning it off stops it. While it is on, rows change that same link in place (PATCH
 * /api/library/shares/:id): Allow download, Password, Stops working in. Below, the clip's other links that still work,
 * each with Copy (when this device made it) and Stop.
 */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function call<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(out.error ?? "Could not update the link");
  return out;
}

type Link = { row: ShareRow; url: string };
type Target = ShareRow["target"];

// one link in the making per clip: a second open while the first is on its way gets the same one
const making = new Map<string, Promise<Link>>();
function newLink(libraryId: string, target: Target): Promise<Link> {
  let p = making.get(target.id);
  if (!p) {
    p = createShare(libraryId, { target, scope: "view", expiresInDays: 7 })
      .then((s) => {
        const url = `${location.origin}${s.url}`;
        rememberLink(s.id, url);
        return { url, row: { id: s.id, target, scope: "view", locked: false, createdBy: "", expiresAt: s.expiresAt, views: 0 } as ShareRow };
      })
      .finally(() => making.delete(target.id));
    making.set(target.id, p);
  }
  return p;
}

const ends = (at: number) => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const days = (n: number) => (n === 1 ? "1 day" : `${n} days`);

/** A working link needs both permission and an available file. The owner can provide just this version. */
function LinkFile({ row }: { row: ShareRow }) {
  const canEdit = canChange(useMe(), "media");
  const [file, setFile] = useState<ShareFile>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = `/api/library/shares/${row.id}/file`;
  useLibraryChanges(() => {
    if (file?.original === "sending") setRefresh((n) => n + 1);
  });
  useEffect(() => {
    let live = true;
    call<ShareFile>(path)
      .then((v) => { if (live) { setFile(v); setError(""); } })
      .catch(() => { if (live) setError("Could not check this file. Reopen Share to try again."); });
    return () => void (live = false);
  }, [path, refresh]);
  const enable = async () => {
    if (!file || busy) return;
    setBusy(true);
    setError("");
    try {
      await call(path, "POST", { versionId: file.versionId });
      setFile(undefined);
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  if (!file) return <p role="status" className="px-3 py-2 text-xs">{error || "Checking the file…"}</p>;
  if (file.downloadable || (file.playable && row.scope === "view")) return null;
  const sending = file.original === "sending";
  const available = file.original === "available";
  const offer = row.scope === "download" && !sending && file.original !== "unavailable" && canEdit;
  return (
    <div className="flex flex-col items-start gap-2 px-3 py-2.5 text-xs" role="status">
      <p>{sending ? "Upload pending. Keep the app open on the computer with the original."
        : file.original === "unavailable" ? "The original isn’t available to share."
        : row.scope === "view" ? "This link has no preview. Turn on Allow download to share the original."
        : available ? "Downloads are off for this file. You can allow them on this link only."
        : file.original === "failed" ? "The upload failed. Check that the computer with the original is connected."
        : "The original is on your computer. Upload it to the server for this link only."}</p>
      {offer && <Button size="sm" variant="outline" disabled={busy} onClick={() => void enable()}>
        {available ? "Make available on this link" : file.original === "failed" ? "Retry upload" : "Upload this original"}
      </Button>}
      {error && <p className="text-red-400">{error}</p>}
    </div>
  );
}

export function ClipShare({
  libraryId,
  assetId,
  versionId,
  title,
  open,
  onOpenChange,
  target,
  href,
}: {
  libraryId: string;
  assetId: string;
  versionId: string;
  /** Something other than a clip (a Finals piece, one version of it): what the link opens, and its page in the app. */
  target?: Target;
  href?: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [link, setLink] = useState<Link | null>(null); // the public link this device knows; null: off
  const [loaded, setLoaded] = useState(false);
  const [turning, setTurning] = useState(false);
  const [changing, setChanging] = useState(false);
  const libs = useCachedLoad<LibrarySummary[]>("/api/library", listLibraries).data;
  const appUrl = `${location.origin}${href ?? clipHref(libs?.[0]?.id === libraryId ? null : libraryId, assetId)}`;
  const own: Target = target ?? { kind: "asset", id: assetId };
  const [others, setOthers] = useState<ShareRow[]>([]);
  const [lock, setLock] = useState(false); // the password row is on (its field shows)
  const [password, setPassword] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    (async () => {
      const shares = (await call<{ shares: ShareRow[] }>(`/api/library/${libraryId}/shares`)).shares;
      const all = target ? shares.filter((s) => s.target.kind === target.kind && s.target.id === target.id) : linksOf(shares, assetId, versionId);
      const known = all.find((s) => knownLink(s.id)); // newest first: the list is by expiry
      const current = known ? { row: known, url: knownLink(known.id)! } : null;
      if (!live) return;
      setLink(current);
      setLock(!!current?.row.locked);
      setPassword("");
      setFailed(null);
      setOthers(all.filter((s) => s.id !== current?.row.id));
      setLoaded(true);
    })().catch((e) => live && setFailed(message(e)));
    return () => void (live = false);
  }, [open, libraryId, assetId, versionId, target?.kind, target?.id]);

  const change = (patch: { scope?: "view" | "download"; expiresInDays?: number; password?: string | null }) => {
    if (!link || changing) return;
    setChanging(true);
    setFailed(null);
    call<ShareRow>(`/api/library/shares/${link.row.id}`, "PATCH", patch)
      .then((row) => setLink((l) => (l && l.row.id === row.id ? { ...l, row } : l)))
      .catch((e) => setFailed(message(e)))
      .finally(() => setChanging(false));
  };

  const copy = (url: string) =>
    void navigator.clipboard?.writeText(url).then(() => {
      setCopied(url);
      window.setTimeout(() => setCopied((c) => (c === url ? null : c)), 1500);
    });

  const stop = (id: string) =>
    call(`/api/library/shares/${id}`, "DELETE")
      .then(() => setOthers((all) => all.filter((s) => s.id !== id)))
      .catch((e) => setFailed(message(e)));

  // "Anyone with the link": on makes the public link, off stops it (a stopped link never works again)
  const turn = (on: boolean) => {
    setFailed(null);
    setTurning(true);
    const id = link?.row.id;
    // a stop that failed leaves the switch on: the link still works
    (on ? newLink(libraryId, own).then((l) => setLink(l)) : id ? call(`/api/library/shares/${id}`, "DELETE").then(() => setLink(null)) : Promise.resolve())
      .then(() => {
        setLock(false);
        setPassword("");
      })
      .catch((e) => setFailed(message(e)))
      .finally(() => setTurning(false));
  };
  const shown = link?.url ?? appUrl;

  const row = link?.row;
  const left = row ? daysLeft(row.expiresAt) : 7;
  const choices = (LINK_DAYS as readonly number[]).includes(left) ? LINK_DAYS : [...LINK_DAYS, left].sort((x, y) => x - y);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="flex max-h-[90dvh] flex-col gap-4 overflow-y-auto sm:max-w-md">
        <DialogTitle className="truncate pr-6 text-base">Share “{title}”</DialogTitle>

        <div className="flex items-center gap-2">
          <Input readOnly value={shown} aria-label="Link address" onFocus={(e) => e.currentTarget.select()} className="h-9 text-xs" />
          <Button size="sm" disabled={!loaded || turning || changing} onClick={() => copy(shown)} className="w-24 shrink-0">
            {copied === shown ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            {copied === shown ? "Copied" : "Copy"}
          </Button>
        </div>

        <div className="flex flex-col divide-y divide-zinc-500/15 rounded-lg border border-zinc-500/20 text-sm">
          <label className="flex items-center justify-between gap-3 px-3 py-2.5">
            Anyone with the link
            <Switch checked={!!link} disabled={!loaded || turning || changing} onCheckedChange={turn} />
          </label>
          {row && (
            <>
              <label className="flex items-center justify-between gap-3 px-3 py-2.5">
                Allow download
                <Switch checked={row.scope === "download"} disabled={changing || turning} onCheckedChange={(on) => change({ scope: on ? "download" : "view" })} />
              </label>
              {open && (row.target.kind === "asset" || row.target.kind === "version") && <LinkFile key={row.id + row.scope} row={row} />}
              <div className="flex flex-col gap-2 px-3 py-2.5">
                <label className="flex items-center justify-between gap-3">
                  Password
                  <Switch
                    checked={lock}
                    disabled={changing || turning}
                    onCheckedChange={(on) => {
                      setLock(on);
                      setPassword("");
                      if (!on && row?.locked) change({ password: null });
                    }}
                  />
                </label>
                {lock && (
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (password) change({ password });
                      setPassword("");
                    }}
                  >
                    <Input
                      type="password"
                      autoFocus
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={row?.locked ? "New password" : "Password"}
                      aria-label="Link password"
                      autoComplete="new-password"
                      className="h-8"
                    />
                    <Button type="submit" size="sm" variant="outline" disabled={!password || changing || turning}>
                      Save
                    </Button>
                  </form>
                )}
              </div>
              <label className="flex items-center justify-between gap-3 px-3 py-2.5">
                Expires in
                <select
                  value={left}
                  disabled={changing || turning}
                  onChange={(e) => change({ expiresInDays: Number(e.target.value) })}
                  className="h-8 rounded-md border border-zinc-500/30 bg-transparent px-2"
                >
                  {choices.map((d) => (
                    <option key={d} value={d}>
                      {days(d)}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
        </div>

        {others.length > 0 && (
          <section aria-label="Other links" className="flex flex-col gap-1">
            <span className="text-xs font-medium text-zinc-500">Other links</span>
            {others.map((s) => {
              const url = knownLink(s.id);
              return (
                <div key={s.id} className="flex flex-wrap items-center gap-1 text-sm">
                  <span className="min-w-0 flex-1 truncate">
                    {s.scope === "download" ? "Download allowed" : "Watch only"}
                    <span className="text-zinc-500">
                      {` · until ${ends(s.expiresAt)}`}
                      {s.locked && " · password"}
                    </span>
                  </span>
                  {url && (
                    <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => copy(url)}>
                      {copied === url ? "Copied" : "Copy"}
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" className="h-7 text-xs text-zinc-500 hover:text-red-400" onClick={() => void stop(s.id)}>
                    Turn off
                  </Button>
                  {open && s.scope === "download" && (s.target.kind === "asset" || s.target.kind === "version") && (
                    <div className="basis-full empty:hidden"><LinkFile row={s} /></div>
                  )}
                </div>
              );
            })}
          </section>
        )}
        {failed && <p className="text-xs text-red-400">{failed}</p>}
      </DialogContent>
    </Dialog>
  );
}
