import { useState } from "react";
import { Link } from "react-router";
import type { PendingPost, Publication } from "@contracts/publish";
import type { CalendarPost, SocialVideo } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Alert, base, muted, social, useAction, type Panel } from "./shared";
import { useClock } from "./PublisherClock";
import { PostComposer } from "./PostComposer";

type Props = Panel & { title: string; url?: string; mediaId?: string; post?: CalendarPost; caption?: string };

export function TrialActions(props: Props) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState("");
  if (!props.editable) return null;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Release or repost</Button>
      {result && <Link role="status" className="block text-xs underline" to={base + "queue?" + new URLSearchParams({ account: props.account })}>{result}</Link>}
      {open && <TrialOptions {...props} close={(message) => {
        setOpen(false);
        if (message) {
          setResult(message);
          props.refresh();
        }
      }} />}
    </>
  );
}

function TrialOptions({ home, account, title, url, mediaId, post, caption, close }: Props & { close: (message?: string) => void }) {
  const { day, when } = useClock();
  const [draft, setDraft] = useState<SocialVideo | "choose">();
  const source = useAction();
  const original = post ?? home.posts.find((p) => mediaId && p.account === account && p.mediaId === mediaId && p.trial && p.state === "done");
  const local = original && home.videos.find((v) => v.itemId === original.itemId && v.versionId === original.versionId);
  const profile = home.accounts.find((a) => a.key === account && a.platform === "instagram");
  if (!profile) return null;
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
      <DialogContent>
        <DialogTitle className="pr-6">Release or repost</DialogTitle>
        <DialogDescription className="line-clamp-3 break-words">@{profile.handle} · {title}</DialogDescription>
        <section className="space-y-2">
          <h3 className="font-semibold">Release original</h3>
          <p className={muted}>Keep the existing Reel and its engagement. In Instagram, open View insights and choose Share to everyone if the trial is still active.</p>
          {url ? (
            <Button asChild variant="outline">
              <a href={url} target="_blank" rel="noreferrer">Open original in Instagram ↗</a>
            </Button>
          ) : <p className={muted}>Instagram didn’t return a link. Open this trial from your Reels tab.</p>}
        </section>
        <section className="space-y-2 border-t pt-4">
          <h3 className="font-semibold">Repost as a regular Reel</h3>
          <p className={muted}>Create a new post with its own views. The original stays as it is. Review the video and caption before publishing or scheduling.</p>
          {!local && mediaId && <p className={muted}>Importing saves a copy from Instagram to Finals.</p>}
          <Alert error={source.error} />
          <div className="flex flex-wrap gap-2">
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
