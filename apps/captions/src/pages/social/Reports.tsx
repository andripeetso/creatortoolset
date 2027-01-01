import { LibraryVideo } from "@/components/LibraryVideo";
import { TrialActions } from "./TrialActions";
import { FacebookTrials } from "./FacebookTrials";
import { status, thumb, trialRates, withRelease } from "./planning";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { ChevronDown, ExternalLink, Play, RefreshCw, Star } from "lucide-react";
import type { AdReport, AdResult, Audience, CalendarPost, SocialVideo, Topic, TrialStats } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { canChange, useMe } from "@/lib/auth";
import { patchPieceItem } from "@/lib/library";
import { undoable } from "@/lib/undo";
import { createSession, sessionPath } from "@/lib/workshop";
import { useClock } from "./PublisherClock";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Alert, base, card, muted, useAction, useReport, type Panel } from "./shared";

const explain = {
  audience: "Questions from recent comments and inbox conversations, grouped by wording. Start a draft from any idea.",
  ads: "Last 30 days for the connected Page. Meta counts attributed purchases, which can include repeat customers.",
  trials: "Compare lifetime results for each opening. Choosing a winner only updates Finals.",
};

export function Reports(props: Panel & { page: keyof typeof explain; initialPiece?: string | null }) {
  const [query, setQuery] = useSearchParams();
  if (props.page !== "trials") return <ReportBody {...props} />;
  const ranking = query.get("view") === "facebook";
  return (
    <div className="space-y-4">
      <div className="inline-flex max-w-full rounded-lg bg-muted p-1 max-sm:w-full">
        {(["Compare trials", "Not shared to Facebook"] as const).map((label, i) => (
          <Button key={label} variant="ghost" size="sm" aria-pressed={ranking === (i === 1)}
            className={"min-h-10 max-sm:grow max-sm:px-1.5 max-sm:text-xs " + (ranking === (i === 1) ? "bg-background shadow-sm ring-1 ring-border" : "text-muted-foreground")}
            onClick={() => {
              const next = new URLSearchParams(query);
              if (i) next.set("view", "facebook");
              else next.delete("view");
              setQuery(next);
            }}>
            {label}
          </Button>
        ))}
      </div>
      {ranking ? <FacebookTrials {...props} /> : <ReportBody {...props} />}
    </div>
  );
}

function ReportBody(props: Panel & { page: keyof typeof explain; initialPiece?: string | null }) {
  const { page, account } = props;
  const { when } = useClock();
  const [piece, setPiece] = useState(() => props.home.videos.find((v) => v.pieceId === props.initialPiece)?.pieceId ?? "");
  const [limit, setLimit] = useState(5);
  const tested: string[] = [];
  if (page === "trials") {
    const byVersion = new Map(props.home.videos.map((v) => [v.versionId, v.pieceId]));
    const seen = new Set<string>();
    for (let i = props.home.posts.length - 1; i >= 0; i--) {
      const p = props.home.posts[i]!;
      if (p.account !== account || !p.trial || p.state === "cancelled") continue;
      const id = byVersion.get(p.versionId);
      if (id && !seen.has(id)) {
        seen.add(id);
        tested.push(id);
      }
    }
  }
  const visible = piece ? [piece] : tested.slice(0, limit);
  const query = new URLSearchParams({ account });
  if (page === "trials") for (const id of visible) query.append("piece", id);
  const report = useReport<Audience | AdReport | TrialStats[]>(
    page === "trials" && !visible.length ? null : "/" + page + "?" + query,
  );
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className={muted}>{explain[page]}</p>
        <Button
          size="sm"
          variant="outline"
          disabled={report.busy}
          onClick={() => {
            report.refresh();
            props.refresh();
          }}
        >
          <RefreshCw /> {report.busy ? "Reading…" : "Refresh"}
        </Button>
      </div>
      {report.busy && !report.data && page !== "trials" && (
        <div role="status" className="rounded-xl border bg-muted/40 p-6 text-sm text-muted-foreground">
          Loading {page === "ads" ? "ad results" : "audience questions"}…
        </div>
      )}
      <Alert error={report.error} />
      {report.checked && (
        <p className="text-xs text-muted-foreground">
          {report.error ? "Showing previous results from " : "Checked "}
          {when(report.checked)}
        </p>
      )}
      {(report.error || (report.data && !Array.isArray(report.data) && report.data.warnings.length > 0)) && (
        <Link to="/settings/connectors" className="text-sm underline">
          Check social accounts
        </Link>
      )}
      {report.data && !Array.isArray(report.data) && report.data.warnings.map((w) => <Alert key={w} error={w} />)}
      {page === "trials" && (
        <>
          <Trials
            {...props}
            report={Array.isArray(report.data) ? report.data : []}
            piece={piece}
            setPiece={setPiece}
            visible={visible}
          />
          {!piece && tested.length > limit && (
            <Button variant="outline" onClick={() => setLimit(limit + 5)}>
              Show more trials
            </Button>
          )}
        </>
      )}
      {report.data &&
        !Array.isArray(report.data) &&
        ("topics" in report.data ? <Ideas report={report.data} /> : <Ads report={report.data} {...props} />)}
    </div>
  );
}

function Ideas({ report }: { report: Audience }) {
  const navigate = useNavigate();
  const write = canChange(useMe(), "workshop");
  const draft = useAction();
  const [filter, setFilter] = useState("all");
  const missing = report.comments === null && report.messages === null;
  const counts = (t: Topic) =>
    [report.comments === null ? null : t.comments + " comments", report.messages === null ? null : t.messages + " messages"]
      .filter(Boolean)
      .join(" · ");
  const partial = !missing && (report.comments === null || report.messages === null);
  const unavailable = (filter === "comments" && report.comments === null) || (filter === "messages" && report.messages === null);
  const topics = report.topics.filter(
    (t) =>
      filter === "all" || (filter === "recurring" ? t.comments + t.messages > 1 : filter === "comments" ? t.comments : t.messages),
  );
  function create(t: Topic) {
    void draft.run(
      () => createSession({ title: t.question.slice(0, 100), notes: t.idea + "\n" + counts(t) }),
      (s) => navigate(sessionPath(s.id)),
    );
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-sm">
          {report.comments === null ? "Comments unavailable" : report.comments + " comments"} ·{" "}
          {report.messages === null ? "Messages unavailable" : report.messages + " inbound messages"}
        </p>
        <div role="group" aria-label="Question filter" className="flex flex-wrap gap-1 rounded-lg bg-muted/60 p-1">
          {Object.entries({ all: "All questions", recurring: "Recurring", comments: "Comments", messages: "Messages" }).map(
            ([key, name]) => (
              <Button
                key={key}
                size="sm"
                variant="ghost"
                className="aria-pressed:bg-card aria-pressed:shadow-sm"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {name}
              </Button>
            ),
          )}
        </div>
      </div>
      <Alert error={draft.error} />
      {unavailable && !missing && <p className={card}>This source is unavailable.</p>}
      {!missing && !unavailable && !topics.length && (
        <p className={card}>{partial ? "No questions in the available results." : "No questions found in this sample."}</p>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {topics.map((t) => (
          <article key={t.question} className={card}>
            <p className={muted}>{counts(t)}</p>
            <h2 className="break-words font-medium">{t.question}</h2>
            <p className={"break-words " + muted}>{t.idea}</p>
            {write && (
              <Button size="sm" variant="outline" disabled={draft.busy} onClick={() => create(t)}>
                {draft.busy ? "Creating draft…" : "Create draft in Workshop"}
              </Button>
            )}
          </article>
        ))}
      </div>
    </>
  );
}

const metrics = {
  views: "Views",
  reach: "Reach",
  watchMs: "Avg. watch",
  saved: "Saves",
  shares: "Shares",
  saveRate: "Saves per 1,000 reached",
  shareRate: "Shares per 1,000 reached",
};
type Metric = keyof typeof metrics;
const number = (n?: number) => (n === undefined ? "—" : n.toLocaleString());
type TrialRow = { v: SocialVideo; p?: CalendarPost; stats?: ReturnType<typeof trialRates> };

// Compare complete tests only. A re-post of one cut is a different exposure, not another opening.
function trialComparison(rows: TrialRow[], metric: Metric) {
  const trials = rows.filter((row) => row.p && row.p.state !== "failed");
  if (!trials.length) return;
  if (trials.length < 2) return "Schedule another cut to compare openings.";
  if (trials.some((row) => row.p!.state !== "done")) return "Compare openings after all trials finish publishing.";
  if (new Set(trials.map((row) => row.v.versionId)).size !== trials.length)
    return "A cut ran more than once. Compare the individual results below.";
  if (new Set(trials.map((row) => row.p!.trial)).size > 1)
    return "These trials used different sharing settings. Compare the individual results below.";
  const ages: number[] = [];
  for (const { p, stats } of trials) {
    if (!stats?.checkedAt || stats.error || stats[metric] === undefined) return "Waiting for complete results for this metric.";
    ages.push(stats.checkedAt - (p!.finishedAt ?? p!.at));
  }
  if (Math.min(...ages) < 48 * 3600000) return "Give each opening at least 48 hours before comparing results.";
  if (Math.max(...ages) > Math.min(...ages) * 1.1)
    return "These trials differ in age by more than 10%. Older cuts have had more time to collect views.";
  const [first, second] = trials;
  if (first!.stats![metric] === second!.stats![metric]) return "The top cuts are tied on " + metrics[metric].toLowerCase() + ".";
  return (
    <>
      <strong>{first!.v.label}</strong> leads {trials.length} cuts on {metrics[metric].toLowerCase()}. Preview the openings before
      choosing a winner.
    </>
  );
}

function ReportPicker({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: string;
  choices: [string, string][];
  onChange: (value: string) => void;
}) {
  const [query, search] = useState("");
  const [open, toggle] = useState(false);
  const visible = choices.filter(([id, text]) => !id || text.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        toggle(next);
        search("");
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="outline" aria-label={label} value={value} className="max-w-full sm:max-w-sm">
          {label === "Rank by" && <span className="text-muted-foreground">Rank by</span>}
          <span className="truncate">{choices.find(([id]) => id === value)?.[1] ?? label}</span>
          <ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-[90vw] space-y-1 p-2">
        {label === "Piece to test" && (
          <input
            type="search"
            className="w-full rounded-lg border bg-background px-3 py-2 text-sm"
            aria-label="Find a piece"
            placeholder="Find a piece"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        )}
        <div className="max-h-[min(20rem,50dvh)] overflow-y-auto">
          {visible.map(([id, title]) => (
            <button
              key={id}
              type="button"
              aria-pressed={id === value}
              className="block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-muted aria-pressed:bg-muted aria-pressed:font-medium"
              onClick={() => {
                onChange(id);
                search("");
                toggle(false);
              }}
            >
              {title}
            </button>
          ))}
          {query && visible.length === 1 && <p className="p-3 text-sm text-muted-foreground">No matching pieces</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function Trials({
  account,
  home,
  report,
  editable,
  refresh,
  visible,
  piece,
  setPiece,
}: Panel & { report: TrialStats[]; visible: string[]; piece: string; setPiece: (id: string) => void }) {
  const { when } = useClock();
  const [preview, setPreview] = useState<SocialVideo>();
  const [metric, setMetric] = useState<Metric>("views");
  const results = new Map(report.map((r) => [r.id, trialRates(r)]));
  const mark = useAction();
  const posts = home.posts.filter((p) => p.account === account && p.trial && p.state !== "cancelled");
  const byVersion = new Map<string, CalendarPost[]>();
  for (const post of posts) {
    const rows = byVersion.get(post.versionId) ?? [];
    rows.push(post);
    byVersion.set(post.versionId, rows);
  }
  const pieces = new Map(home.videos.map((v) => [v.pieceId, v.title]));
  const groups = visible.flatMap((id) => (pieces.has(id) ? [[id, pieces.get(id)!] as const] : []));
  function winner(v: SocialVideo) {
    const previous = home.videos.find((i) => i.pieceId === v.pieceId && i.winner);
    void mark.run(
      () => patchPieceItem(v.libraryId, v.pieceId, v.itemId, { winner: true }),
      () => {
        refresh();
        undoable("Winner changed", () =>
          patchPieceItem(v.libraryId, v.pieceId, previous?.itemId ?? v.itemId, { winner: !!previous }).then(refresh),
        );
      },
    );
  }
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <ReportPicker label="Piece to test" value={piece} choices={[["", "All tested pieces"], ...pieces]} onChange={setPiece} />
        <ReportPicker
          label="Rank by"
          value={metric}
          choices={Object.entries(metrics)}
          onChange={(value) => setMetric(value as Metric)}
        />
      </div>
      <Alert error={mark.error} />
      {!groups.length && (
        <p className={card}>
          Choose a piece above to schedule your first trial, or{" "}
          <Link className="underline" to="/finals">
            add versions in Finals
          </Link>
          .
        </p>
      )}
      {groups.map(([id, title]) => {
        const videos = home.videos.filter((v) => v.pieceId === id);
        const rows = videos
          .flatMap((v) => {
            const trials = (byVersion.get(v.versionId) ?? []).filter((p) => p.itemId === v.itemId);
            return (trials.length ? trials : [undefined]).map((p) => ({
              v,
              p,
              stats: p?.mediaId ? results.get(p.mediaId) : undefined,
            }));
          })
          .sort((a, b) => (b.stats?.[metric] ?? -1) - (a.stats?.[metric] ?? -1));
        const comparison = trialComparison(rows, metric);
        return (
          <section className="space-y-3 pt-2" key={id}>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Link to={"/finals/" + id} className="text-lg font-semibold tracking-tight hover:underline">
                {title}
              </Link>
              <span className="text-xs text-muted-foreground">
                {rows.filter((r) => r.p?.state === "done").length} published ·{" "}
                {rows.filter((r) => r.p?.state === "scheduled").length} scheduled
              </span>
            </div>
            {comparison && <p className={muted}>{comparison}</p>}
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))] items-start gap-4">
              {rows.map(({ v, p, stats }) => (
                <article
                  key={p?.id ?? v.itemId}
                  className="grid grid-cols-[5rem_minmax(0,1fr)] sm:block min-w-0 overflow-hidden rounded-xl border bg-card shadow-sm dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <button
                    type="button"
                    onClick={() => setPreview(v)}
                    aria-label={"Preview first 5 seconds of " + v.label}
                    className="group relative grid aspect-[3/4] sm:aspect-[4/3] self-start w-full place-items-center overflow-hidden bg-neutral-800 text-white"
                  >
                    <img
                      loading="lazy"
                      alt=""
                      className="absolute inset-0 size-full object-cover object-[50%_35%]"
                      src={thumb(v.versionId)}
                    />
                    <span className="absolute inset-0 bg-gradient-to-b from-black/40 via-transparent to-black/20" />
                    <span className="absolute left-3 top-3 hidden sm:flex items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs font-medium">
                      <span
                        className={
                          "size-1.5 rounded-full " +
                          (!p
                            ? "bg-zinc-300"
                            : p.state === "done"
                              ? "bg-emerald-400"
                              : p.state === "scheduled"
                                ? "bg-sky-400"
                                : "bg-amber-400")
                        }
                      />
                      {p ? status[p.state] : "Unscheduled"}
                    </span>
                    <span className="relative grid size-10 place-items-center rounded-full bg-black/50 ring-1 ring-white/40 group-hover:bg-black/80">
                      <Play size={16} fill="currentColor" />
                    </span>
                    <span className="hidden sm:block absolute bottom-2 right-2 rounded bg-black/70 px-1.5 py-0.5 text-xs">
                      5s preview
                    </span>
                  </button>
                  <div className="flex min-w-0 flex-col items-start gap-2 p-3 sm:gap-3 sm:p-4 [&>details]:w-full">
                    <div className="w-full space-y-1">
                      <span className="text-xs font-medium text-muted-foreground sm:hidden">
                        {p ? status[p.state] : "Unscheduled"}
                      </span>
                      <h3 className="break-words font-semibold leading-snug">
                        <Link
                          className="hover:underline"
                          to={"/finals/" + v.pieceId + "?version=" + encodeURIComponent(v.versionId)}
                        >
                          {v.label.replace(/\.(mp4|mov|m4v|webm)$/i, "")}
                        </Link>
                        {!!v.winner && " · Winner"}
                      </h3>
                      {p && (
                        <p className="text-xs text-muted-foreground">
                          {when(p.finishedAt ?? p.at)}
                          {p.url && (
                            <>
                              {" "}
                              ·{" "}
                              <a
                                className="font-medium text-foreground hover:underline"
                                target="_blank"
                                rel="noreferrer"
                                href={p.url}
                              >
                                View Reel <ExternalLink className="inline size-3" aria-hidden />
                              </a>
                            </>
                          )}
                        </p>
                      )}
                      {stats?.released && <p className="text-sm font-medium">Public on Instagram</p>}
                      {p?.state === "done" && stats?.checkedAt && (
                        <p className="text-xs text-muted-foreground">
                          {Math.max(0, (stats.checkedAt - (p.finishedAt ?? p.at)) / 3600000).toFixed(1)} hours live
                          {stats.error && " · Previous results from " + when(stats.checkedAt)}
                        </p>
                      )}
                      <Alert
                        error={
                          stats?.error ??
                          (p?.state === "done" && !p.mediaId ? "Instagram did not return a media ID for this trial." : p?.error)
                        }
                      />
                    </div>
                    {p?.state === "done" && (
                      <details open className="space-y-2 border-t pt-2">
                        <summary className="cursor-pointer text-sm font-medium">
                          {metrics[metric]} ·{" "}
                          {metric === "watchMs" && stats?.watchMs !== undefined
                            ? (stats.watchMs / 1000).toFixed(1) + "s"
                            : number(stats?.[metric])}
                        </summary>
                        <dl className="grid grid-cols-3 gap-y-2 [overflow-wrap:anywhere]">
                          {(Object.keys(metrics) as Metric[]).map((k) => (
                            <div
                              key={k}
                              className={
                                k === "saveRate" || k === "shareRate"
                                  ? "col-span-3 flex items-center justify-between gap-1 text-sm"
                                  : ""
                              }
                            >
                              <dt className="text-xs text-muted-foreground">{metrics[k]}</dt>
                              <dd className="font-semibold tabular-nums">
                                {k === "watchMs" && stats?.watchMs !== undefined
                                  ? (stats.watchMs / 1000).toFixed(1) + "s"
                                  : number(stats?.[k])}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </details>
                    )}
                    {p?.state === "done" && (
                      <TrialActions {...{ home, account, editable, refresh }} title={v.label} url={p.url} mediaId={p.mediaId}
                        post={withRelease(p, stats?.released)} />
                    )}
                    {editable && (!p || p.state === "failed") && (
                      <Button asChild size="sm" variant="outline">
                        <Link
                          to={
                            base +
                            "calendar?" +
                            new URLSearchParams({ item: v.itemId, version: v.versionId, trial: "manual", account })
                          }
                        >
                          Schedule trial
                        </Link>
                      </Button>
                    )}
                    {editable &&
                      !!v.winner &&
                      p?.state === "done" &&
                      home.accounts
                        .filter((a) => a.platform === "youtube")
                        .map((a) => {
                          const existing = home.posts.find(
                            (post) =>
                              post.account === a.key &&
                              post.versionId === v.versionId &&
                              post.state !== "cancelled" &&
                              post.state !== "failed",
                          );
                          return (
                            <Button key={a.key} asChild size="sm" variant="outline">
                              <Link
                                to={
                                  existing
                                    ? base + "queue?" + new URLSearchParams({ account: a.key })
                                    : base +
                                      "calendar?" +
                                      new URLSearchParams({ item: v.itemId, version: v.versionId, account: a.key })
                                }
                              >
                                {existing ? "Check YouTube queue" : "Schedule Short"} · @{a.handle}
                              </Link>
                            </Button>
                          );
                        })}
                    {editable && !v.winner && p?.state === "done" && (
                      <Button size="sm" variant="outline" disabled={mark.busy} onClick={() => winner(v)}>
                        <Star /> Mark Finals winner
                      </Button>
                    )}
                  </div>
                </article>
              ))}
            </div>
          </section>
        );
      })}
      {preview && (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!value) setPreview(undefined);
          }}
        >
          <DialogContent>
            <DialogTitle className="break-words pr-6">{preview.label}</DialogTitle>
            <DialogDescription>First 5 seconds</DialogDescription>
            <LibraryVideo
              controls
              playsInline
              autoPlay
              poster={thumb(preview.versionId)}
              aria-label={"Opening of " + preview.label}
              className="max-h-[65dvh] w-full rounded-lg bg-black"
              libraryId={preview.libraryId} versionId={preview.versionId} fragment="#t=0,5"
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function byVideo(rows: AdResult[]) {
  const grouped = new Map<string, AdResult & { ads: AdResult[] }>();
  for (const row of rows) {
    const id = row.currency + "/" + (row.video || row.mediaId || "ad-" + row.id);
    const sum = grouped.get(id);
    if (!sum) {
      grouped.set(id, { ...row, id, ads: [row] });
      continue;
    }
    sum.ads.push(row);
    sum.spend += row.spend;
    sum.impressions += row.impressions;
    sum.purchases += row.purchases;
    sum.value = sum.value === undefined || row.value === undefined ? undefined : sum.value + row.value;
    sum.name = "Multiple ads";
    if (sum.account !== row.account) sum.account = "Multiple accounts";
  }
  return [...grouped.values()].sort((a, b) => b.purchases - a.purchases);
}
function Ads({ report, home }: Panel & { report: AdReport }) {
  const [group, setGroup] = useState(true);
  const rows: (AdResult & { ads?: AdResult[] })[] = group ? byVideo(report.rows) : report.rows;
  if (!rows.length)
    return (
      <section className="mx-auto max-w-xl space-y-2 rounded-xl border bg-card p-8 text-center dark:bg-zinc-900">
        <h2 className="font-semibold">
          {report.warnings.length ? "Some ad results are unavailable" : "No matching ads in the last 30 days"}
        </h2>
        <p className={muted}>
          Choose another profile above or check which accounts are connected in{" "}
          <Link className="underline" to="/settings/connectors">
            Social accounts
          </Link>
          .
        </p>
      </section>
    );
  const columns = ["Impressions", "Spend", "Purchases", "Cost / purchase", "Revenue", "ROAS"];
  const byMedia = new Map<string, CalendarPost>();
  for (const p of home.posts) if (p.mediaId && !byMedia.has(p.mediaId)) byMedia.set(p.mediaId, p);
  const formats = new Map<string, Intl.NumberFormat>();
  const totals = new Map<string, { spend: number; impressions: number; purchases: number }>();
  for (const r of report.rows) {
    if (!formats.has(r.currency))
      formats.set(r.currency, new Intl.NumberFormat(undefined, { style: "currency", currency: r.currency }));
    const sum = totals.get(r.currency) ?? { spend: 0, impressions: 0, purchases: 0 };
    sum.spend += r.spend;
    sum.impressions += r.impressions;
    sum.purchases += r.purchases;
    totals.set(r.currency, sum);
  }
  return (
    <section className={card}>
      {[...totals].map(([currency, total]) => {
        const money = new Intl.NumberFormat(undefined, { style: "currency", currency, currencyDisplay: "code" });
        return (
          <dl key={currency} className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {Object.entries({
              Spend: money.format(total.spend),
              Impressions: number(total.impressions),
              Purchases: number(total.purchases),
              "Cost per purchase": total.purchases ? money.format(total.spend / total.purchases) : "—",
            }).map(([name, value]) => (
              <div key={name} className="rounded-lg bg-muted/50 p-3">
                <dt className="text-xs text-muted-foreground">{name}</dt>
                <dd className="mt-1 break-words font-semibold tabular-nums sm:text-xl">{value}</dd>
              </div>
            ))}
          </dl>
        );
      })}
      <div className="flex gap-2">
        <Button size="sm" aria-pressed={group} variant={group ? "secondary" : "ghost"} onClick={() => setGroup(true)}>
          By creative
        </Button>
        <Button size="sm" aria-pressed={!group} variant={group ? "ghost" : "secondary"} onClick={() => setGroup(false)}>
          By ad
        </Button>
      </div>
      <div className="overflow-x-auto">
        <table className="block w-full text-left text-sm tabular-nums md:table md:text-right">
          <thead className="sr-only text-muted-foreground md:not-sr-only">
            <tr>
              {[group ? "Creative" : "Ad", ...columns].map((h) => (
                <th className="whitespace-nowrap px-2 py-3 font-medium first:text-left" key={h}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="block md:table-row-group">
            {rows.map((r) => {
              const post = byMedia.get(r.mediaId ?? "") ?? byMedia.get(r.video ?? "");
              const money = formats.get(r.currency)!.format;
              return (
                <tr key={r.id} className="grid grid-cols-2 border-t py-2 md:table-row [&>td]:p-2">
                  <td className="col-span-2 break-words text-left md:min-w-48 md:max-w-xs">
                    {post && (
                      <img
                        alt=""
                        src={thumb(post.versionId)}
                        className="float-left mr-3 h-14 w-10 rounded object-cover"
                        loading="lazy"
                      />
                    )}
                    {post?.url ? (
                      <a className="underline" href={post.url} target="_blank" rel="noreferrer">
                        {post.title} · {post.label}
                      </a>
                    ) : (
                      r.name
                    )}
                    <p className="text-xs text-muted-foreground">{r.account}</p>
                    {r.ads && r.ads.length > 1 && (
                      <details className="mt-2 text-sm">
                        <summary className="cursor-pointer font-medium">{r.ads.length} contributing ads</summary>
                        {r.ads.map((ad) => (
                          <div className="border-t py-2" key={ad.id}>
                            {ad.name}
                            <div className="text-xs text-muted-foreground">
                              {ad.account} · {money(ad.spend)} spent · {ad.purchases} purchases
                            </div>
                          </div>
                        ))}
                      </details>
                    )}
                  </td>
                  {[
                    number(r.impressions),
                    money(r.spend),
                    number(r.purchases),
                    r.purchases ? money(r.spend / r.purchases) : "—",
                    r.value === undefined ? "—" : money(r.value),
                    r.value !== undefined && r.spend ? (r.value / r.spend).toFixed(2) + "×" : "—",
                  ].map((value, i) => (
                    <td key={columns[i]} className="break-words md:whitespace-nowrap">
                      <span className="block text-xs text-muted-foreground md:hidden">{columns[i]}</span>
                      {value}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
