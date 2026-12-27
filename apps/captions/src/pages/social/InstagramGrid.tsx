import { useState, type ReactNode } from "react";
import { Clock3 } from "lucide-react";
import type { PublishAccount } from "@contracts/publish";
import type { CalendarPost } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { status, thumb } from "./planning";
import { muted, when } from "./shared";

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
        <div>
          <h2 className="font-medium">Instagram preview</h2>
          <p className={muted}>Regular Reels from Scheduler. Trial Reels, pinned positions and posts from elsewhere are excluded.</p>
        </div>
        <div className="flex gap-2">{actions}</div>
      </div>
      {!destinations.length ? (
        <p className={muted}>Choose an Instagram account to preview its grid.</p>
      ) : loading ? (
        <p role="status" className={muted}>
          Loading Reels…
        </p>
      ) : (
        <div className="grid gap-6 md:grid-cols-[repeat(auto-fit,minmax(21rem,1fr))]">
          {destinations.map((account) => (
            <Profile
              key={account.key}
              account={account}
              posts={posts.filter((p) => p.account === account.key && p.platform === "instagram" && !p.trial)}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function Profile({ account, posts, onSelect }: { account: PublishAccount; posts: CalendarPost[]; onSelect: Props["onSelect"] }) {
  const [step, setStep] = useState<number>();
  const published = posts.filter((p) => p.state === "done").sort((a, b) => (b.finishedAt ?? b.at) - (a.finishedAt ?? a.at));
  const upcoming = posts.filter((p) => p.state === "scheduled").sort((a, b) => a.at - b.at);
  const count = Math.min(step ?? upcoming.length, upcoming.length);
  const tiles = [...upcoming.slice(0, count).reverse(), ...published].slice(0, 12);
  return (
    <section className="mx-auto w-full max-w-lg space-y-3">
      <h3 className="font-semibold">@{account.handle}</h3>
      {upcoming.length > 0 && (
        <div className="space-y-1">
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
            className="w-full accent-violet-600"
            type="range"
            aria-label={"Scheduled Reels to include for @" + account.handle}
            min={0}
            max={upcoming.length}
            value={count}
            onChange={(e) => setStep(Number(e.target.value))}
          />
        </div>
      )}
      {!tiles.length ? (
        <p className={muted}>No regular Reels to show here yet.</p>
      ) : (
        <div className="grid grid-cols-3 gap-0.5 overflow-hidden rounded-xl">
          {tiles.map((p) => {
            const label = [p.label || p.title, status[p.state], when(p.finishedAt ?? p.at)].join(" · ");
            return (
              <button
                key={p.id}
                type="button"
                className="group relative aspect-[3/4] overflow-hidden bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500"
                aria-label={label}
                title={label}
                onClick={() => onSelect(p)}
              >
                <img src={thumb(p.versionId)} alt="" loading="lazy" className="absolute inset-0 h-full w-full object-cover" />
                {p.state === "scheduled" && (
                  <span className="absolute right-2 top-2 rounded-full bg-black/70 p-1.5 text-white">
                    <Clock3 size={15} />
                  </span>
                )}
                <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent p-2 pt-7 text-left text-xs text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
                  {label}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
