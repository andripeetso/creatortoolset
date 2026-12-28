import { TrialActions } from "./TrialActions";
import { useState } from "react";
import { RefreshCw } from "lucide-react";
import type { RankedTrial, TrialRanking } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { useClock } from "./PublisherClock";
import { Alert, muted, useReport, type Panel } from "./shared";

const filters = [
  ["unmatched", "No Facebook match"],
  ["review", "Check manually"],
  ["shared", "Shared"],
] as const;

export function FacebookTrials(props: Panel) {
  const { account } = props;
  const { when } = useClock();
  const { data, busy, error, checked, refresh } = useReport<TrialRanking>("/trial-ranking?" + new URLSearchParams({ account }));
  const [filter, setFilter] = useState<RankedTrial["facebook"]>();
  const active = filter ?? (data?.rows.some((r) => r.facebook === "unmatched") ? "unmatched" : "review");
  const rows = data?.rows.filter((r) => r.facebook === active) ?? [];
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold">Trial Reels by Instagram views</h2>
          <p className={muted}>All available dates · Lifetime views · Highest first</p>
        </div>
        <Button variant="outline" size="sm" onClick={refresh} disabled={busy}>
          <RefreshCw className={busy ? "animate-spin" : ""} /> {busy ? "Checking…" : "Refresh"}
        </Button>
      </div>
      <Alert error={error} />
      {busy && !data && <p role="status" className={muted}>Reading Instagram history and checking Facebook Pages…</p>}
      {data && (
        <>
          <div className="flex flex-wrap gap-2">
            {filters.map(([key, label]) => (
              <Button key={key} size="sm" variant={active === key ? "default" : "outline"}
                aria-pressed={active === key} onClick={() => setFilter(key)}>
                {label} · {data.rows.filter((r) => r.facebook === key).length}
              </Button>
            ))}
          </div>
          <p className={muted}>
            We check Publisher, Facebook views and captions on connected Pages. Separate uploads with different captions may be missed.
            {" "}“Likely trial” means Instagram shows the Reel outside the feed. Regular Reels can also be outside the feed.
          </p>
          {data.warnings.map((w) => <p className={muted} key={w}>{w}</p>)}
          {!rows.length ? (
            <p className="rounded-xl border bg-card p-5 text-sm">{!data.rows.length ? "No trials found for this Instagram account." :
              active === "unmatched" ? "No unmatched trials. Check manually for uncertain results." :
              active === "review" ? "No trials need a manual check." : "No Facebook shares found."}</p>
          ) : (
            <ol className="divide-y rounded-xl border bg-card">
              {rows.map((row, i) => (
                <li key={row.id} className="flex flex-wrap items-center gap-2 p-3 sm:gap-4">
                  <span className="min-w-5 text-center text-xs tabular-nums text-muted-foreground">{i + 1}</span>
                  {row.cover && <img src={row.cover} referrerPolicy="no-referrer" loading="lazy" alt=""
                    className="h-16 w-12 shrink-0 rounded-md bg-muted object-cover" />}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="line-clamp-2 break-words text-sm font-medium">
                      {row.url ? <a className="hover:underline" href={row.url} target="_blank" rel="noreferrer">{row.title}</a> : row.title}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {row.inferred ? "Likely trial" : "Trial"}{row.at ? " · " + when(row.at) : ""}
                    </p>
                    {row.reason && <p className="text-xs">{row.facebookUrl ?
                      <a href={row.facebookUrl} target="_blank" rel="noreferrer" className="underline">{row.reason}</a> : row.reason}</p>}
                  </div>
                  <div className="text-right">
                    <div className="font-semibold tabular-nums">{row.views?.toLocaleString() ?? "—"}</div>
                    <div className="text-xs text-muted-foreground">{row.views === undefined ? "Unavailable" : "IG views"}</div>
                  </div>
                  <div className="w-full text-right sm:w-auto">
                    <TrialActions {...props} mediaId={row.id} title={row.title} url={row.url} caption={row.caption} />
                  </div>
                </li>
              ))}
            </ol>
          )}
          {checked && <p className={muted}>{error ? "Previous results from " : "Checked "}{when(checked)}</p>}
        </>
      )}
    </section>
  );
}
