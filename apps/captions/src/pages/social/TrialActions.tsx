import { ExternalLink } from "lucide-react";
import { thumb } from "./planning";
import { useState } from "react";
import { Link } from "react-router";
import type { PendingPost, Publication } from "@contracts/publish";
import type { CalendarPost, SocialVideo } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Alert, base, muted, social, useAction, type Panel } from "./shared";
import { useClock } from "./PublisherClock";
import { PostComposer } from "./PostComposer";

type Props = Panel & { title: string; compact?: boolean; cover?: string; url?: string; mediaId?: string; post?: CalendarPost; caption?: string };

export function TrialActions(props: Props) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState("");
  if (!props.editable) return null;
  return (
    <div className="min-w-0">
      <Button size="sm" variant="outline" aria-label="Release or repost" aria-haspopup="dialog"
        className={props.compact ? "h-10 px-2 text-xs md:px-3 md:text-sm" : "min-h-10 max-w-full"}
        onClick={() => setOpen(true)}>
        {props.compact ? <><span className="md:hidden">Actions</span><span className="hidden md:inline">Release or repost</span></> : "Release or repost"}
      </Button>
      {result && <Link role="status" className="mt-1 block max-w-24 text-xs underline" to={base + "queue?" + new URLSearchParams({ account: props.account })}>{result}</Link>}
      {open && <TrialOptions {...props} close={(message) => {
        setOpen(false);
        if (message) {
          setResult(message);
          props.refresh();
        }
      }} />}
    </div>
  );
}

function TrialOptions({ home, account, title, cover, url, mediaId, post, caption, close }: Props & { close: (message?: string) => void }) {
  const { day, when } = useClock();
  const [draft, setDraft] = useState<SocialVideo | "choose">();
  const source = useAction();
  const original = post ?? home.posts.find((p) => mediaId && p.account === account && p.mediaId === mediaId && p.trial && p.state === "done");
  const local = original && home.videos.find((v) => v.itemId === original.itemId && v.versionId === original.versionId);
  const profile = home.accounts.find((a) => a.key === account && a.platform === "instagram");
  if (!profile) return null;
  const poster = cover ?? (local && thumb(local.versionId));
  const text = caption ?? original?.caption;
  if (draft) {
    const initial = draft === "choose" ? undefined : draft;
    return (
      <PostComposer
        repost
        fixed={!!initial}
        videos={initial ? [initial] : home.videos.map((v) => ({ ...v, caption: text ?? v.caption }))}
        accounts={[profile]}
        account={account}
        initial={initial}
        schedules={home.schedules}
        day={day(Date.now())}
        later={false}
        pending={home.posts.filter((p): p is CalendarPost & PendingPost => p.state === "scheduled" && !!p.revision)}
        history={home.posts.filter((p): p is CalendarPost & Publication =>
          p.state !== "scheduled" && p.state !== "cancelled" && (!p.revision || !!p.attemptAt),
        ).sort((a, b) => (b.attemptAt ?? b.at) - (a.attemptAt ?? a.at))}
        close={(at, view) => close(at ? view ? "Check publishing progress" : "Scheduled · " + when(at) : undefined)}
      />
    );
  }
  return (
    <Dialog open onOpenChange={(value) => { if (!value && !source.busy) close(); }}>
      <DialogContent className="max-h-[92dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto rounded-2xl p-4 sm:p-6">
        <div className="flex items-center gap-3 pr-7">
          {poster && <img className="h-20 w-14 shrink-0 rounded-lg object-cover" src={poster} alt="" referrerPolicy="no-referrer"
            onError={(event) => { event.currentTarget.hidden = true; }} />}
          <div className="min-w-0">
            <DialogTitle>Release or repost</DialogTitle>
            <DialogDescription className="mt-1 line-clamp-2 break-words">{title}</DialogDescription>
            <p className="truncate text-xs text-muted-foreground">@{profile.handle}</p>
          </div>
        </div>
        <section className="space-y-2">
          <h3 className="font-semibold">Release original</h3>
          <p className={muted}>Keep the views and comments. For an active trial, open <strong>View insights</strong> in Instagram and tap <strong>Share to everyone</strong>.</p>
          {url ? (
            <Button asChild variant="outline" className="min-h-11 w-full">
              <a href={url} target="_blank" rel="noreferrer">Open in Instagram <ExternalLink aria-hidden /></a>
            </Button>
          ) : <p className={muted}>Instagram didn’t return a link. Open this trial from your Reels tab.</p>}
        </section>
        <section className="space-y-2 border-t pt-4">
          <h3 className="font-semibold">Repost as a regular Reel</h3>
          <p className={muted}>Start a new post with its own views. Review it before publishing or scheduling. The original stays unchanged.</p>
          {!local && mediaId && <p className={muted}>Import saves a copy to Finals.</p>}
          <Alert error={source.error} />
          <div className="grid min-w-0 gap-2 [&_button]:min-h-11 [&_button]:whitespace-normal">
            {local ? (
              <Button onClick={() => setDraft({ ...local, caption: text ?? local.caption })}>Review repost</Button>
            ) : (
              <>
                {mediaId && <Button disabled={source.busy} onClick={() => void source.run(
                  () => social<SocialVideo>("/repost-source", { account, mediaId }), setDraft,
                )}>{source.busy ? "Importing…" : "Import and review"}</Button>}
                {home.videos.length > 0 && <Button variant="outline" disabled={source.busy} onClick={() => setDraft("choose")}>Choose original from Finals</Button>}
                {!home.videos.length && <Link to="/finals" className="text-sm underline">Add the original in Finals</Link>}
              </>
            )}
          </div>
        </section>
      </DialogContent>
    </Dialog>
  );
}
