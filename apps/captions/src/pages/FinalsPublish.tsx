import { UnavailablePlatforms } from "./social/UnavailablePlatforms";
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Send } from "lucide-react";
import type { PublishView, Trial } from "@contracts/publish";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { getPublish, publishItem } from "@/lib/library";
import { onTopic, whenVisible } from "@/lib/sync";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const LABEL = { instagram: "Instagram", facebook: "Facebook" } as const;

/** Publishes one version as a Reel on the connected accounts, and says how each is going. */
export function PublishRow({ libraryId, pieceId, itemId, versionId, text, disabled }: { libraryId: string; pieceId: string; itemId: string; versionId: string; text: string; disabled: boolean }) {
  const [view, setView] = useState<PublishView | null>(null);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [trial, setTrial] = useState<"" | Trial>("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const request = useRef<symbol | null>(null);
  const mine = view?.publications.filter((p) => p.itemId === itemId) ?? [];
  const running = mine.some((p) => p.state === "running");

  const read = useCallback(async () => {
    const n = Symbol();
    request.current = n;
    try {
      const next = await getPublish(libraryId, pieceId);
      if (request.current !== n) return;
      setLoadError("");
      setView(next);
    } catch (e) {
      if (request.current === n) setLoadError(message(e));
    }
  }, [libraryId, pieceId]);

  useEffect(() => {
    if (sending) return;
    let live = true;
    const refresh = () => whenVisible(`publish/${libraryId}/${pieceId}/${itemId}`, () => live && void read());
    const accountsChanged = onTopic("connectors", refresh, { own: true });
    const postsChanged = onTopic("library", refresh, { own: true });
    window.addEventListener("focus", refresh);
    void read();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await read();
      if (live) timer = setTimeout(poll, 5000);
    };
    if (running) timer = setTimeout(poll, 5000);
    return () => {
      live = false;
      request.current = null;
      clearTimeout(timer);
      accountsChanged();
      postsChanged();
      window.removeEventListener("focus", refresh);
    };
  }, [read, libraryId, pieceId, itemId, running, sending]);

  const accounts = view?.accounts ?? [];
  const selected = accounts.filter((a) => picked.includes(a.key));
  const needsPermission = selected.some((a) => a.publishingPermission === "missing" || a.publishingPermission === "expired");
  const unknown = selected.some((a) => !a.publishingPermission);
  const busy = (key: string) => mine.some((p) => p.state === "running" && p.account === key);
  const facebook = accounts.some((a) => picked.includes(a.key) && a.platform === "facebook");
  const start = () => {
    setError("");
    setTrial("");
    // one account in this workspace is the one meant; with more, the person says which
    const here = accounts.filter((a) => a.here && !busy(a.key));
    setPicked(here.length === 1 ? [here[0]!.key] : []);
    setOpen(true);
  };
  const publish = async () => {
    setSending(true);
    setError("");
    try {
      setView(await publishItem(libraryId, pieceId, itemId, { accounts: picked, versionId, caption: text, ...(trial ? { trial } : {}) }));
      setLoadError("");
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error && "code" in e && e.code ? message(e) : `No confirmation received. Check Finals and the account before trying again. ${message(e)}`);
    } finally {
      setSending(false);
    }
  };

  // the newest try on each account: an old failure stops showing once it worked
  const latest = mine.filter((p, i) => mine.findIndex((q) => q.account === p.account) === i);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={disabled || !view} onClick={start}>
          <Send className="h-4 w-4" /> Publish
        </Button>
        {loadError && (
          <>
            <span role="alert" className="text-xs text-red-500">Could not check publishing. {loadError}</span>
            <Button size="sm" variant="outline" onClick={() => void read()}>Retry</Button>
          </>
        )}
      </div>
      {latest.map((p) => (
        <div key={p.id} className="flex flex-wrap items-center gap-x-2 text-sm">
          {p.state === "running" && <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-500" />}
          <span className="min-w-0 truncate">
            {LABEL[p.platform]} @{p.handle}
          </span>
          <span className="text-xs text-zinc-500">
            {p.state === "running" ? "Publishing" : p.state === "done" ? "Published" : p.state === "unconfirmed" ? "Check the account" : "Not published"}
            {p.trial ? " · Trial reel" : ""}
          </span>
          {p.error && <span className="basis-full text-xs text-red-500">{p.error}</span>}
          {p.warning && <span className="basis-full text-xs text-amber-600">{p.warning}</span>}
        </div>
      ))}
      <Dialog open={open} onOpenChange={(o) => !sending && setOpen(o)}>
        <DialogContent className="max-h-[90dvh] overflow-auto sm:max-w-md">
          <DialogTitle>Publish as a Reel</DialogTitle>
          <DialogDescription>{trial ? "Instagram shows the trial to non-followers first." : "It goes public as soon as it is processed."}</DialogDescription>
          {!accounts.length && (
            <p className="text-sm">
              No Instagram or Facebook account.{" "}
              <a href="/settings/connectors" className="underline">
                Add one in Social accounts
              </a>
            </p>
          )}
          <div className="flex flex-col gap-2">
            {accounts.map((a) => (
              <label key={a.key} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  disabled={sending || busy(a.key) || (!!trial && a.platform === "facebook")}
                  checked={picked.includes(a.key)}
                  onChange={(e) => setPicked((was) => (e.target.checked ? [...was, a.key] : was.filter((k) => k !== a.key)))}
                />
                {LABEL[a.platform]} @{a.handle}
                {busy(a.key) && <span className="text-xs text-zinc-500">Publishing</span>}
                {!a.here && <span className="text-xs text-zinc-500">Another workspace</span>}
              </label>
            ))}
          </div>
          <UnavailablePlatforms />
          {selected.length !== picked.length && <p role="alert">An account was disconnected. Reopen Publish to choose accounts again.</p>}
          {latest.some((p) => p.state === "unconfirmed" && picked.includes(p.account)) && (
            <p role="alert" className="text-sm">The last post may already be live. Check the account before posting again.</p>
          )}
          {(needsPermission || unknown) && (
            <p className="text-sm" role="alert">
              {needsPermission ? "Publishing permission is missing or expired." : "Publishing permission hasn’t been verified."}{" "}
              <a href="/settings/connectors" className="underline">Sign in again in Social accounts</a>
            </p>
          )}
          {accounts.some((a) => a.platform === "instagram") && (
            <label className="flex flex-col gap-1 text-sm">
              Audience
              <select
                value={facebook ? "" : trial}
                disabled={sending || facebook}
                onChange={(e) => setTrial(e.target.value as "" | Trial)}
                className="rounded-md border border-zinc-500/30 bg-transparent px-2 py-1 text-sm"
              >
                <option value="">Everyone</option>
                <option value="manual">Trial reel, shared with followers by hand</option>
                <option value="auto">Trial reel, shared with followers if it does well</option>
              </select>
              {(facebook || trial) && <span className="text-xs text-zinc-500">Trial reels are only for Instagram.</span>}
            </label>
          )}
          <p className="max-h-40 overflow-y-auto text-sm whitespace-pre-wrap text-zinc-500">{text || "No post description"}</p>
          {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={sending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={disabled || sending || !picked.length || selected.length !== picked.length || picked.some(busy) || needsPermission} onClick={() => void publish()}>
              Publish
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
