import { useState } from "react";
import { ChevronDown, Film, RefreshCw, Search } from "lucide-react";
import type { RankedTrial, TrialRanking } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { TrialActions } from "./TrialActions";
import { useClock } from "./PublisherClock";
import { Alert, muted, social, useAction, useReport, type Panel } from "./shared";

const filters = [
  ["unmatched", "No match"],
  ["review", "Review"],
  ["shared", "Shared"],
] as const;
const pageSize = 40;

export function FacebookTrials(props: Panel) {
  const { when, zone } = useClock();
  const path = "/trial-ranking?" + new URLSearchParams({ account: props.account });
  const report = useReport<TrialRanking>(path, undefined, props.editable ? {} : undefined);
  const sync = useAction();
  const refresh = () => {
    if (!props.editable) return report.refresh();
    void sync.run(() => social(path + "&refresh=1", {}), () => { report.refresh(); props.refresh(); });
  };
  const [kind, setKind] = useState("all");
  const { data, busy, error, checked } = report;
  const [filter, setFilter] = useState<RankedTrial["facebook"]>();
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const needle = search.trim().toLowerCase();
  const matching = (data?.rows ?? []).filter(r => {
    const type = r.classification === "regular" ? "regular" : r.inferred && !r.classification ? "likely" : "confirmed";
    return kind === "all" ? type !== "regular" : kind === type;
  }).filter((r) => !needle || [r.title, r.caption, r.url].some((s) => s?.toLowerCase().includes(needle)));
  const groups = filters.map(([key, label]) => ({ key, label, rows: matching.filter((r) => r.facebook === key) }));
  const active = groups.find((g) => g.key === filter) ?? groups.find((g) => g.rows.length) ?? groups[0]!;
  const maximum = active.rows[0]?.views ?? 0;
  const updated = data?.syncedAt ?? checked;
  const date = new Intl.DateTimeFormat(undefined, { timeZone: zone, month: "short", day: "numeric", year: "numeric" });
  return (
    <section className="space-y-3" aria-label="Trial Reels by Instagram views">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="hidden sm:block">
          <h2 className="font-semibold">Facebook sharing</h2>
          <p className={muted}>{updated ? "Checked " + when(updated) : "Checking connected Pages…"}</p>
        </div>
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <label className="relative min-w-0 flex-1">
            <Search className="absolute left-3 top-3 size-4 text-muted-foreground" />
            <input type="search" aria-label="Search trial reels" placeholder="Search titles and captions"
              className="h-10 w-full rounded-lg border bg-background pl-9 pr-2 text-base sm:w-72 sm:text-sm"
              value={search} onChange={(e) => { setSearch(e.target.value); setLimit(pageSize); }} />
          </label>
          <Button variant="outline" size="icon" className="size-10" disabled={busy || sync.busy} aria-label="Refresh trials"
            title={updated ? "Last checked " + when(updated) : "Refresh trials"}
            onClick={refresh}>
            <RefreshCw className={busy || sync.busy ? "animate-spin" : ""} />
          </Button>
        </div>
      </div>
      <Alert error={error || sync.error} />
      {error && <div className="flex flex-wrap items-center gap-3 text-sm">
        <Button variant="outline" disabled={busy} onClick={report.refresh}>Retry</Button>
        <a className="underline" href="/settings/connectors">Check social accounts</a>
        {checked && <span>Previous results from {when(checked)}</span>}
      </div>}
      {busy && !data && <p role="status" className={muted}>Reading Instagram history and checking Facebook Pages…</p>}
      {data && (
        <>
          <div className="flex items-center border-b" aria-label="Facebook status" role="group">
            {groups.map(({ key, label, rows }) => (
              <button key={key} type="button" aria-pressed={active.key === key}
                className={"flex min-h-11 flex-1 items-center justify-center gap-1 border-b-2 text-xs font-medium sm:flex-none sm:gap-2 sm:px-4 sm:text-sm " +
                  (active.key === key ? "border-violet-500 text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}
                onClick={() => { setFilter(key); setLimit(pageSize); }}>
                {label} <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs tabular-nums">{rows.length}</span>
              </button>
            ))}
          </div>
          <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
            <label>Show <select aria-label="Trial classification" className="min-h-10 rounded-md border bg-background px-2 text-sm"
              value={kind} onChange={e => { setKind(e.target.value); setLimit(pageSize); }}>
              <option value="all">All trials</option><option value="confirmed">Confirmed trials</option>
              <option value="likely">Likely trials</option><option value="regular">Marked regular</option>
            </select></label>
            <details className="group max-w-full open:w-full">
              <summary className="flex cursor-pointer list-none items-center gap-1">How we match <ChevronDown className="size-3 group-open:rotate-180" /></summary>
              <p className="mt-2 max-w-2xl text-sm">A confirmed Instagram crosspost or a completed Facebook upload counts as shared. Facebook views alone can come from recommendations. Matching captions, pending posts and missing data need review. A separate upload with a different caption can go undetected.</p>
              <p className="mt-2 max-w-2xl text-sm">Likely trials are Reels outside the Instagram feed. They can include regular Reels. Trial views are the last count observed before release. A likely trial may include regular views. Recent trials are checked every 30 minutes and older history daily.</p>
            </details>
          </div>
          <p className="text-xs text-muted-foreground">Trial views · Highest first{updated && <span className="sm:hidden"> · Checked {when(updated)}</span>}</p>
          {data.warnings.map((w) => <p className={muted} key={w}>{w}</p>)}
          {active.rows.length === 0 ? (
            <div role="status" className="rounded-xl border bg-card p-5 text-sm">
              {!data.rows.length ? "No trials found for this Instagram account." : needle ? (
                <>No results in this group. <button className="underline" onClick={() => setSearch("")}>Clear search</button></>
              ) : kind !== "all" ? "No results for this classification and Facebook status." : active.key === "unmatched" ? "No unmatched trials found." :
                active.key === "review" ? "No trials need a manual check." : "No Facebook shares found."}
            </div>
          ) : (
            <ol className="divide-y rounded-xl border bg-card">
              {active.rows.slice(0, limit).map((row, i) => (
                <li key={row.id} className="flex items-center gap-2 px-2 py-3 sm:gap-4 sm:px-4">
                  <span className="hidden min-w-5 text-center text-sm tabular-nums text-muted-foreground sm:block">{row.views === undefined ? "—" : i + 1}</span>
                  <div className="relative grid h-16 w-12 shrink-0 place-items-center overflow-hidden rounded-md bg-muted sm:h-20 sm:w-16">
                    <Film className="size-4 text-muted-foreground" />
                    {row.cover && <img key={row.cover} src={row.cover} referrerPolicy="no-referrer" loading="lazy" alt=""
                      className="absolute inset-0 size-full object-cover" onError={(event) => { event.currentTarget.hidden = true; }} />}
                    <span className="absolute bottom-0 left-0 rounded-tr-md bg-black/75 px-1.5 text-xs text-white sm:hidden">{row.views === undefined ? "—" : i + 1}</span>
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="line-clamp-2 break-words text-sm font-medium">
                      {row.url ? <a className="hover:underline" href={row.url} target="_blank" rel="noreferrer">{row.title}</a> : row.title}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {row.classification === "regular" ? "Regular" : row.inferred && !row.classification ? "Likely trial" : "Trial"}{row.released && " · Public"}{row.at ? " · " + date.format(row.at) : ""}
                    </p>
                    {row.crossposted !== undefined && row.reason !== "Shared through Instagram" && (
                      <p className="text-xs">{row.crossposted ? "Shared through Instagram" : "Not shared through Instagram"}</p>
                    )}
                    {row.reason && <p className="text-xs">{row.facebookUrl ?
                      <a href={row.facebookUrl} target="_blank" rel="noreferrer" className="underline">{row.reason}</a> : row.reason}</p>}
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1 text-right md:flex-row md:items-center md:gap-6">
                    <div className="text-sm font-semibold tabular-nums sm:text-base">
                      <span title={row.observedAt ? "Observed " + when(row.observedAt) : undefined}>{row.views?.toLocaleString() ?? "—"}</span>
                      {row.lifetime !== undefined && (row.released || row.views === undefined) &&
                        <span className="block text-xs font-normal text-muted-foreground">{row.lifetime.toLocaleString()} lifetime</span>}
                      {maximum > 0 && row.views !== undefined && (
                        <div aria-hidden className="mt-1 hidden h-1.5 w-32 overflow-hidden rounded-full bg-muted md:flex">
                          <div className="rounded-full bg-violet-500" style={{ width: (row.views / maximum) * 100 + "%" }} />
                        </div>
                      )}
                    </div>
                    <TrialActions {...props} row={row} reload={report.refresh} onRelease={refresh} compact mediaId={row.id} title={row.title} url={row.url} caption={row.caption} cover={row.cover} />
                  </div>
                </li>
              ))}
            </ol>
          )}
          {active.rows.length > limit && <Button variant="outline" onClick={() => setLimit(limit + pageSize)}>Show more · {active.rows.length - limit} remaining</Button>}
        </>
      )}
    </section>
  );
}
