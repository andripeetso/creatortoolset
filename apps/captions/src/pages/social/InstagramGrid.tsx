import { useState, type ReactNode } from "react";
import type { PublishAccount } from "@contracts/publish";
import type { CalendarPost, GridPost } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { status, thumb, withRelease } from "./planning";
import { muted, useReport } from "./shared";
import { useClock } from "./PublisherClock";

type Props = {
  posts: CalendarPost[];
  accounts: PublishAccount[];
  loading: boolean;
  actions: ReactNode;
  onSelect: (post: CalendarPost) => void;
};

export function InstagramGrid({ posts, accounts, loading, actions, onSelect }: Props) {
  const destinations = accounts.filter((a) => a.platform === "instagram");
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold tracking-tight">Instagram grid</h2>
        {actions}
      </div>
      {!destinations.length && <p className={muted}>Connect Instagram in Social accounts to preview posts here.</p>}
      {destinations.map((account) => (
        <Profile
          key={account.key}
          account={account}
          loading={loading}
          posts={posts.filter((p) => p.account === account.key && p.platform === "instagram")}
          onSelect={onSelect}
        />
      ))}
    </section>
  );
}

type Tile = { id: string; at: number; title: string; cover?: string; post?: CalendarPost; url?: string };
function localTile(p: CalendarPost): Tile {
  return {
    id: p.id,
    at: p.finishedAt ?? p.at,
    title: (p.label || p.title).replace(/\.(mp4|mov|m4v|webm)$/i, ""),
    cover: thumb(p.versionId),
    post: p,
  };
}

function Profile({ account, posts, loading, onSelect }: Pick<Props, "posts" | "loading" | "onSelect"> & { account: PublishAccount }) {
  const { when, time, day } = useClock();
  const report = useReport<GridPost[]>("/grid?" + new URLSearchParams({ account: account.key }));
  const [choice, choose] = useState<boolean>();
  const [step, setStep] = useState<number>();
  const [limit, setLimit] = useState(12);
  const recent = Array.isArray(report.data) ? report.data : [];
  const known = new Map(posts.filter((p) => p.mediaId).map((p) => [p.mediaId, p]));
  const byId = new Map(recent.map((p) => [p.id, p]));
  // A trial shared later can appear in both its original trial history and the public feed.
  const shared = (p: CalendarPost) => p.mediaId ? byId.get(p.mediaId)?.shared : undefined;
  const tile = (p: CalendarPost) => localTile(withRelease(p, shared(p)));
  const published = posts
    .filter((p) => p.state === "done" && (shared(p) ?? !p.trial))
    .map(tile);
  const live: Tile[] = [...published, ...recent.filter((p) => p.shared && !known.has(p.id))].sort((a, b) => b.at - a.at);
  const trials = posts
    .filter((p) => p.trial && (p.state === "scheduled" || p.state === "running" || p.state === "done"))
    .sort((a, b) => b.at - a.at);
  const upcoming = posts.filter((p) => !p.trial && p.state === "scheduled").sort((a, b) => a.at - b.at);
  const trial = choice ?? (!live.length && !upcoming.length && !!trials.length && (!!report.data || !!report.error));
  const count = Math.min(step ?? upcoming.length, upcoming.length);
  const tiles = trial ? trials.map(tile) : [...upcoming.slice(0, count).reverse().map(localTile), ...live];
  const planned = trial ? trials.filter((p) => p.state === "scheduled").reverse() : upcoming;
  const busy = report.busy || loading;
  return (
    <section className="mx-auto grid max-w-5xl gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]">
      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="truncate font-semibold">@{account.handle}</h3>
          <div className="flex items-center gap-1 rounded-lg border bg-muted/60 p-1" role="group" aria-label="Instagram posts">
            {[false, true].map((t) => (
              <Button
                key={String(t)}
                aria-pressed={trial === t}
                variant="ghost"
                size="sm"
                className={trial === t ? "bg-card shadow-sm dark:bg-zinc-700" : "text-muted-foreground"}
                onClick={() => {
                  choose(t);
                  setLimit(12);
                }}
              >
                {t ? "Trial Reels" : "Feed"} · {t ? trials.length : !report.data && report.busy ? "…" : live.length + count}
              </Button>
            ))}
          </div>
        </div>
        <p className={muted}>
          {trial
            ? "Scheduled and published trials. They only appear on your profile if shared to the feed."
            : "Recent Instagram posts and planned posts, newest first. Pinned positions may differ."}
        </p>
        {!trial && !!upcoming.length && (
          <div className="rounded-lg bg-muted/60 p-2">
            <div className="flex items-center justify-between gap-2">
              <Button size="sm" variant={count ? "ghost" : "outline"} aria-pressed={!count} onClick={() => setStep(0)}>
                Now
              </Button>
              <span className="text-center text-xs" aria-live="polite">
                {count ? when(upcoming[count - 1]!.at) : "Published only"}
              </span>
              <Button
                size="sm"
                variant={count === upcoming.length ? "outline" : "ghost"}
                aria-pressed={count === upcoming.length}
                onClick={() => setStep(undefined)}
              >
                All {upcoming.length} planned
              </Button>
            </div>
            <input
              type="range"
              className="h-10 w-full accent-violet-600"
              aria-label={"Scheduled posts to include for @" + account.handle}
              min={0}
              max={upcoming.length}
              value={count}
              onChange={(e) => setStep(Number(e.target.value))}
            />
          </div>
        )}
        <div className="grid grid-cols-3 gap-1 overflow-hidden rounded-xl">
          {tiles.slice(0, limit).map((tile) => {
            const p = tile.post;
            const label = [tile.title, p ? status[p.state] : "Instagram", when(tile.at)].join(" · ");
            const tileProps = {
              className:
                "group relative aspect-[3/4] overflow-hidden bg-muted text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500",
              title: label,
              "aria-label": label,
            };
            const content = (
              <>
                <Cover key={tile.cover} tile={tile} />
                {p && p.state !== "done" && (
                  <span className="absolute left-1 top-1 rounded-md bg-black/75 px-1.5 py-1 text-[10px] font-medium text-white sm:left-2 sm:top-2 sm:text-xs">
                    {status[p.state]}
                  </span>
                )}
                <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent p-2 pt-8 text-xs text-white">
                  {trial && <span className="mb-1 block truncate font-medium">{tile.title}</span>}
                  <span
                    className={p && p.state !== "done" ? "" : "[@media(hover:hover)]:hidden group-hover:block group-focus-visible:block"}
                  >
                    <span className="hidden sm:inline">{when(tile.at)}</span>
                    <span className="block truncate text-[10px] sm:hidden">
                      {day(tile.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })} · {time(tile.at)}
                    </span>
                  </span>
                </span>
              </>
            );
            return p ? (
              <button key={"local-" + tile.id} type="button" {...tileProps} onClick={() => onSelect(p)}>
                {content}
              </button>
            ) : (
              <a key={"ig-" + tile.id} {...tileProps} href={tile.url} target="_blank" rel="noreferrer">
                {content}
              </a>
            );
          })}
          {!tiles.length && busy && Array.from({ length: 6 }, (_, i) => <div key={i} className="aspect-[3/4] animate-pulse bg-muted" />)}
        </div>
        {tiles.length > limit && (
          <Button variant="outline" className="w-full" onClick={() => setLimit(limit + 12)}>
            Show more
          </Button>
        )}
        {!tiles.length && !busy && (
          <div className="rounded-xl border border-dashed p-6 text-center text-sm">
            {trial
              ? "No trials planned yet. Choose Trial Reel when scheduling an Instagram post."
              : report.error
                ? "Could not load the Instagram feed."
                : "No feed posts in this preview."}
            {!trial && !!trials.length && (
              <Button className="mx-auto mt-3 block" size="sm" variant="outline" onClick={() => choose(true)}>
                See {trials.length} Trial Reels
              </Button>
            )}
          </div>
        )}
      </div>
      <aside className="space-y-4">
        <section className="rounded-xl border bg-card p-4 dark:bg-zinc-900">
          <h3 className="mb-2 font-semibold">Up next · {planned.length}</h3>
          {!planned.length && <p className={muted}>{trial ? "No trials scheduled." : "No regular posts scheduled."}</p>}
          <div className="max-h-[58vh] divide-y overflow-y-auto">
            {planned.map((p) => (
              <button
                key={p.id}
                className="block w-full space-y-1 rounded-md px-1 py-3 text-left text-sm hover:bg-muted"
                onClick={() => onSelect(p)}
              >
                <span className="block text-xs text-muted-foreground">{when(p.at)}</span>
                <span className="block truncate font-medium">{localTile(p).title}</span>
              </button>
            ))}
          </div>
        </section>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={muted} role="status">
            {report.busy ? "Loading Instagram…" : report.error ? "Showing Publisher posts only." : "Feed from Instagram"}
          </span>
          <Button size="sm" variant="outline" disabled={report.busy} onClick={report.refresh}>
            {report.error ? "Retry" : "Refresh feed"}
          </Button>
        </div>
        {report.error && <p className="text-sm text-amber-700 dark:text-amber-400">{report.error}</p>}
      </aside>
    </section>
  );
}
function Cover({ tile }: { tile: Tile }) {
  const [failed, setFailed] = useState(false);
  return !tile.cover || failed ? (
    <span className="absolute inset-0 grid place-items-center overflow-hidden break-words p-2 text-xs sm:p-4 sm:text-sm">{tile.title}</span>
  ) : (
    <img
      referrerPolicy="no-referrer"
      src={tile.cover}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="absolute inset-0 size-full object-cover"
    />
  );
}
