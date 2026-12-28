import { useState } from "react";
import { Link } from "react-router";
import { RefreshCw } from "lucide-react";
import type { PostingHour, SchedulerInsights } from "@contracts/insights";
import type { WeeklySlot } from "@contracts/posting-times";
import { Button } from "@/components/ui/button";
import { useClock } from "./PublisherClock";
import { Alert, base, card, muted, useAction, useReport, type Panel } from "./shared";

const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const hourLabel = (h: PostingHour) =>
  days[h.weekday] +
  " " +
  h.time +
  " · " +
  h.medianViews.toLocaleString() +
  " median views · " +
  h.samples +
  (h.samples === 1 ? " Reel" : " Reels");

function Heatmap({ hours }: { hours: PostingHour[] }) {
  const [selected, setSelected] = useState<string>();
  const byTime = new Map(hours.map((h) => [h.weekday + h.time, h]));
  const max = Math.max(...hours.map((h) => h.medianViews), 1);
  const highlight = selected && byTime.get(selected);
  return (
    <div>
      <details className="md:hidden">
        <summary className="cursor-pointer py-3 text-sm font-medium">All posting hours by median views</summary>
        <ol className="divide-y text-sm tabular-nums">
          {[...hours]
            .sort((a, b) => b.medianViews - a.medianViews)
            .map((h) => (
              <li key={h.weekday + h.time} className="py-2">
                {hourLabel(h)}
              </li>
            ))}
        </ol>
      </details>
      <div className="hidden md:block">
        <table
          aria-label="Median views by posting hour"
          className="w-full min-w-[42rem] table-fixed border-separate border-spacing-0.5 text-xs text-muted-foreground"
        >
          <thead>
            <tr>
              <th className="w-9" />
              {Array.from({ length: 24 }, (_, i) => (
                <th scope="col" key={i} className="font-normal">
                  {i.toString().padStart(2, "0")}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[1, 2, 3, 4, 5, 6, 0].map((d) => (
              <tr key={d}>
                <th scope="row" className="sticky left-0 bg-card text-left font-medium">
                  {days[d]}
                </th>
                {Array.from({ length: 24 }, (_, i) => {
                  const key = d + String(i).padStart(2, "0") + ":00";
                  const h = byTime.get(key);
                  return (
                    <td key={i} className="h-7 rounded bg-muted p-0">
                      {h && (
                        <button
                          className={
                            "block size-full rounded text-xs tabular-nums hover:ring-2 focus-visible:ring-2 ring-inset ring-foreground " +
                            (selected === key ? "ring-2 " : "") +
                            (h.medianViews / max > 0.6 ? "text-white" : "text-foreground")
                          }
                          style={{
                            backgroundColor:
                              "rgb(var(--action-fill, var(--violet-600)) / " + (0.18 + (0.82 * h.medianViews) / max) + ")",
                          }}
                          title={hourLabel(h)}
                          aria-label={hourLabel(h)}
                          onFocus={() => setSelected(key)}
                          onClick={() => setSelected(key)}
                          onMouseEnter={() => setSelected(key)}
                        >
                          {h.samples}
                        </button>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="hidden md:flex flex-wrap justify-between gap-1 pt-2 text-xs text-muted-foreground">
        <span>Stronger color means more views. Numbers count Reels.</span>
        <span className="font-medium text-foreground" aria-live="polite">
          {highlight ? hourLabel(highlight) : "Select an hour to see its median."}
        </span>
      </div>
    </div>
  );
}

type Props = Panel & { suggestTimes?: (slots: WeeklySlot[]) => void };

export function Insights({ account, editable, suggestTimes }: Props) {
  const { zone: timezone, when } = useClock();
  const report = useReport<SchedulerInsights>("/insights?" + new URLSearchParams({ account, timezone }));
  const data = report.data;
  const [selection, setTrial] = useState<boolean>();
  const trial = selection ?? (!data?.regular.samples && !!data?.trials.samples);
  const group = trial ? data?.trials : data?.regular;
  const slots = (trial ? data?.trialRecommendations : data?.recommendations) ?? [];
  const calendar = (extra?: Record<string, string>) => base + "calendar?" + new URLSearchParams({ account, ...extra });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={muted}>
          Last 90 days · {timezone.replaceAll("_", " ")}
          {data?.measuredAt && " · Results from " + when(data.measuredAt)}
        </p>
        <Button size="sm" variant="outline" disabled={report.busy} onClick={report.refresh}>
          <RefreshCw /> {report.busy ? "Reading…" : "Refresh"}
        </Button>
      </div>
      {report.busy && !data && (
        <div role="status" className="rounded-xl border bg-muted/40 p-6 text-sm text-muted-foreground">
          Loading Instagram results…
        </div>
      )}
      <Alert error={report.error} />
      {data?.savedAt && <p className={muted}>Missing view counts use saved results from {when(data.savedAt)}.</p>}
      {data?.warnings.map((w) => (
        <p key={w} className="text-sm text-amber-700 dark:text-amber-400">
          {w}
        </p>
      ))}
      {!!data?.warnings.length && (
        <Link to="/settings/connectors" className="text-sm underline">
          Check social accounts
        </Link>
      )}
      {data && group && (
        <>
          <section className={card}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">When to post</h2>
              <div className="flex flex-wrap gap-1">
                {[false, true].map((test) => (
                  <Button
                    key={String(test)}
                    size="sm"
                    variant={test === trial ? "secondary" : "ghost"}
                    aria-pressed={test === trial}
                    onClick={() => setTrial(test)}
                  >
                    {test ? "Trials" : "Regular Reels"} · {test ? data.trials.samples : data.regular.samples}
                  </Button>
                ))}
              </div>
            </div>
            <div className="border-t pt-3 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <h3 className="text-sm font-semibold">{slots.length ? "Times to try" : "No clear time to recommend yet"}</h3>
                {slots.map((h) => (
                  <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm tabular-nums" key={h.weekday + h.time}>
                    {hourLabel(h)}
                  </p>
                ))}
                <p className={muted}>
                  Once this group has 10 Reels, we suggest hours with at least 3 Reels and a median above the group’s.
                </p>
              </div>
              {!!slots.length && editable && suggestTimes && (
                <Button size="sm" onClick={() => suggestTimes(slots.map(({ weekday, time }) => ({ weekday, time })))}>
                  Review weekly times
                </Button>
              )}
            </div>
            {group.samples > 0 ? (
              <Heatmap key={String(trial) + account} hours={group.hours} />
            ) : (
              <div className="rounded-lg bg-muted/60 p-5 text-sm">
                No {trial ? "trials" : "regular Reels"} with view counts are ready for comparison yet. Results appear after 48
                hours.
              </div>
            )}
            <p className={muted}>
              {group.medianViews !== undefined && (
                <strong className="text-foreground">{group.medianViews.toLocaleString()} median views · </strong>
              )}
              Lifetime views for Reels at least 48 hours old. Older Reels have had more time to collect views. For Reels posted
              elsewhere, we estimate trial status from whether Instagram shared them to the feed.
            </p>
          </section>
          <div className="grid gap-4 lg:grid-cols-2">
            <section className={card}>
              <h2 className="font-semibold">Check for repeats</h2>
              <p className={muted}>
                Scheduled Reels that reuse a video or the first five caption words within 14 days. Trials are excluded.
              </p>
              {!data.repeats.length && <p className="text-sm">No upcoming repeats found.</p>}
              {data.repeats.map((r) => (
                <div key={r.id} className="space-y-1 border-t pt-3 text-sm">
                  <Link className="font-medium underline" to={calendar({ day: String(r.at) })}>
                    {r.title} · {when(r.at)}
                  </Link>
                  <p>
                    {r.reason === "video" ? "Same video" : "Same caption opening"} as {when(r.previous)}.{" "}
                    {r.reason === "video" ? "Space the posts further apart." : "Try a different first line."}
                  </p>
                </div>
              ))}
            </section>
            <section className={card}>
              <h2 className="font-semibold">Ideas worth revisiting</h2>
              <p className={muted}>
                {data.recycleBaseline === undefined
                  ? "Compare ideas once 5 regular Reels are at least 30 days old."
                  : "Above the median of " +
                    data.recycleBaseline.toLocaleString() +
                    " views across " +
                    data.recycleSamples +
                    " regular Reels aged 30–90 days. Try a new angle or opening."}
              </p>
              {data.recycleBaseline !== undefined && !data.recycle.length && (
                <p className="text-sm">No new suggestions. Recent repeats are excluded.</p>
              )}
              {data.recycle.map((r) => (
                <Recycle
                  key={account + r.id}
                  reel={r}
                  to={
                    editable ? calendar(r.itemId && r.versionId ? { item: r.itemId, version: r.versionId } : undefined) : undefined
                  }
                />
              ))}
            </section>
          </div>
        </>
      )}
    </div>
  );
}

function Recycle({ reel, to }: { reel: SchedulerInsights["recycle"][number]; to?: string }) {
  const { when } = useClock();
  const copy = useAction();
  const [copied, setCopied] = useState("");
  return (
    <div className="space-y-1 border-t pt-3 text-sm">
      <p className="font-medium">
        {reel.views.toLocaleString()} views · {when(reel.at)}
      </p>
      <p className="line-clamp-2 break-words">{reel.caption}</p>
      <div className="flex flex-wrap gap-3">
        {reel.url && (
          <a className="underline" target="_blank" rel="noreferrer" href={reel.url}>
            View Reel
          </a>
        )}
        {reel.caption && (
          <button
            className="underline"
            disabled={copy.busy}
            onClick={() =>
              void copy.run(
                async () => navigator.clipboard.writeText(reel.caption),
                () => setCopied(reel.caption),
              )
            }
          >
            {copied === reel.caption ? "Copied" : "Copy caption"}
          </button>
        )}
        {to && (
          <Link className="underline" to={to}>
            {reel.itemId && reel.versionId ? "Open in composer" : "Open calendar"}
          </Link>
        )}
      </div>
      <Alert error={copy.error} />
    </div>
  );
}
