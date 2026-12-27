import { PostComposer } from "./social/PostComposer";
import { when } from "./social/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarDays, Loader2, Send } from "lucide-react";
import type { PublishView } from "@contracts/publish";
import { Button } from "@/components/ui/button";
import { getPublish } from "@/lib/library";
import { onTopic, whenVisible } from "@/lib/sync";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const LABEL = { instagram: "Instagram", facebook: "Facebook" } as const;

/** Publishes one version as a Reel on the connected accounts, and says how each is going. */
export function PublishRow({
  libraryId,
  pieceId,
  itemId,
  versionId,
  text,
  disabled,
  title = "Finals video",
  label = "Video",
  saved,
}: {
  title?: string;
  label?: string;
  saved?: Promise<boolean> | null;
  libraryId: string;
  pieceId: string;
  itemId: string;
  versionId: string;
  text: string;
  disabled: boolean;
}) {
  const [view, setView] = useState<PublishView | null>(null);
  const [open, setOpen] = useState<"now" | "later" | null>(null);
  const [opening, setOpening] = useState(false);
  const pending = view?.scheduled?.filter((p) => p.versionId === versionId) ?? [];
  const [loadError, setLoadError] = useState("");
  const request = useRef<symbol | null>(null);
  const mine = view?.publications.filter((p) => p.itemId === itemId && (!p.versionId || p.versionId === versionId)) ?? [];
  const previous = view?.publications.filter((p) => p.itemId === itemId && p.versionId && p.versionId !== versionId) ?? [];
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
  }, [read, libraryId, pieceId, itemId, running]);

  async function start(mode: "now" | "later") {
    if (saved) {
      setOpening(true);
      const ok = await saved;
      setOpening(false);
      if (!ok) return;
    }
    setOpen(mode);
  }

  // the newest try on each account: an old failure stops showing once it worked
  const latest = mine.filter((p, i) => mine.findIndex((q) => q.account === p.account) === i);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={disabled || !view || opening} onClick={() => void start("now")}>
          <Send className="size-4" /> Publish now
        </Button>
        <Button size="sm" variant="outline" disabled={disabled || !view || opening} onClick={() => void start("later")}>
          <CalendarDays className="size-4" /> Schedule
        </Button>
        {loadError && (
          <>
            <span role="alert" className="text-xs text-red-500">
              Could not check publishing. {loadError}
            </span>
            <Button size="sm" variant="outline" onClick={() => void read()}>
              Retry
            </Button>
          </>
        )}
      </div>
      {pending.map((p) => {
        const account = view?.accounts.find((a) => a.key === p.account);
        return (
          <a key={p.id} className="block text-sm underline" href={"/finals/social/calendar?day=" + p.at}>
            Scheduled · {account ? LABEL[account.platform] + " @" + account.handle : p.account} · {when(p.at)}
            {p.trial ? " · Trial" : ""}
          </a>
        );
      })}
      {!!previous.length && (
        <details className="text-sm">
          <summary>Earlier files · {previous.length}</summary>
          {previous.map((p) => (
            <p key={p.id}>
              {p.label ?? "Earlier post"} · {when(p.at)} · {p.state}
              {p.caption ? " · " + p.caption : ""}
            </p>
          ))}
        </details>
      )}
      {latest.map((p) => (
        <div key={p.id} className="flex flex-wrap items-center gap-x-2 text-sm">
          {p.state === "running" && <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-500" />}
          <span className="min-w-0 truncate">
            {LABEL[p.platform]} @{p.handle}
          </span>
          <span className="text-xs text-zinc-500">
            {p.state === "running"
              ? "Publishing"
              : p.state === "done"
                ? "Published"
                : p.state === "unconfirmed"
                  ? "Check the account"
                  : "Not published"}
            {p.trial ? " · Trial reel" : ""}
          </span>
          {p.error && <span className="basis-full text-xs text-red-500">{p.error}</span>}
          {p.warning && <span className="basis-full text-xs text-amber-600">{p.warning}</span>}
        </div>
      ))}
      {open && view && (
        <PostComposer
          key={versionId}
          fixed
          later={open === "later"}
          day={new Date()}
          videos={[{ libraryId, pieceId, itemId, versionId, title, label, caption: text, winner: 0 }]}
          initial={{ itemId, versionId }}
          accounts={view.accounts}
          history={view.publications}
          pending={pending}
          close={(at, updated) => {
            setOpen(null);
            if (updated) setView(updated);
            if (at) void read();
          }}
        />
      )}
    </>
  );
}
