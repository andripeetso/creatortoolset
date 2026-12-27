import { thumb, trialRates } from "./planning";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { RefreshCw, Star } from "lucide-react";
import type { AdReport, AdResult, Audience, CalendarPost, SocialVideo, Topic, TrialStats } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { canChange, useMe } from "@/lib/auth";
import { patchPieceItem } from "@/lib/library";
import { undoable } from "@/lib/undo";
import { createSession, sessionPath } from "@/lib/workshop";
import { Alert, base, card, input, muted, useAction, useReport, when, type Panel } from "./shared";

const explain = {
  audience: "Questions from recent comments and inbox conversations, grouped by wording. Start a draft from any idea.",
  ads: "Last 30 days for the connected Page. Meta counts attributed purchases, which can include repeat customers.",
  trials:
    "Test different openings by scheduling versions of the same Finals piece as trials. Results cover each trial’s lifetime. Marking a winner only changes Finals.",
};

export function Reports(props: Panel & { page: keyof typeof explain; initialPiece?: string | null }) {
  const { page, account } = props;
  const [piece, setPiece] = useState(() => props.home.videos.find((v) => v.pieceId === props.initialPiece)?.pieceId ?? "");
  const [limit, setLimit] = useState(5);
  const byVersion = new Map(props.home.videos.map((v) => [v.versionId, v.pieceId]));
  const tested = [
    ...new Set(
      props.home.posts
        .slice()
        .reverse()
        .flatMap((p) => {
          const id = byVersion.get(p.versionId);
          return id && p.account === account && p.trial && p.state !== "cancelled" ? [id] : [];
        }),
    ),
  ];
  const visible = piece ? [piece] : tested.slice(0, limit);
  const query = new URLSearchParams({ account });
  if (page === "trials") for (const id of visible) query.append("piece", id);
  const report = useReport<Audience | AdReport | TrialStats[]>(page === "trials" && !visible.length ? null : "/" + page + "?" + query);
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
          <Trials {...props} report={Array.isArray(report.data) ? report.data : []} piece={piece} setPiece={setPiece} visible={visible} />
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
    (t) => filter === "all" || (filter === "recurring" ? t.comments + t.messages > 1 : filter === "comments" ? t.comments : t.messages),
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
        <select aria-label="Question filter" className={input + " sm:w-auto"} value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="all">All questions</option>
          <option value="recurring">Recurring questions</option>
          <option value="comments">In comments</option>
          <option value="messages">In messages</option>
        </select>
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
                Start in Content Workshop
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
  if (new Set(trials.map((row) => row.v.versionId)).size !== trials.length) return "A cut ran more than once. Compare the individual results below.";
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
      <strong>{first!.v.label}</strong> leads {trials.length} cuts on {metrics[metric].toLowerCase()}. Preview the openings before choosing a winner.
    </>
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
  const [metric, setMetric] = useState<Metric>("views");
  const results = new Map(report.map((r) => [r.id, trialRates(r)]));
  const mark = useAction();
  const posts = home.posts.filter((p) => p.account === account && p.trial && p.state !== "cancelled");
  const pieces = new Map(home.videos.map((v) => [v.pieceId, v.title]));
  const groups = visible.flatMap((id) => (pieces.has(id) ? [[id, pieces.get(id)!] as const] : []));
  function winner(v: SocialVideo) {
    const previous = home.videos.find((i) => i.pieceId === v.pieceId && i.winner);
    void mark.run(
      () => patchPieceItem(v.libraryId, v.pieceId, v.itemId, { winner: true }),
      () => {
        refresh();
        undoable("Winner changed", () => patchPieceItem(v.libraryId, v.pieceId, previous?.itemId ?? v.itemId, { winner: !!previous }).then(refresh));
      },
    );
  }
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <select aria-label="Piece to test" value={piece} className={input + " sm:w-auto sm:max-w-sm"} onChange={(e) => setPiece(e.target.value)}>
          <option value="">All tested pieces</option>
          {[...pieces].map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <select aria-label="Rank by" value={metric} className={input + " sm:w-auto"} onChange={(e) => setMetric(e.target.value as Metric)}>
          {Object.entries(metrics).map(([k, label]) => (
            <option key={k} value={k}>
              Rank by {label.toLowerCase()}
            </option>
          ))}
        </select>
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
            const trials = posts.filter((p) => p.itemId === v.itemId && p.versionId === v.versionId);
            return (trials.length ? trials : [undefined]).map((p) => ({
              v,
              p,
              stats: p?.mediaId ? results.get(p.mediaId) : undefined,
            }));
          })
          .sort((a, b) => (b.stats?.[metric] ?? -1) - (a.stats?.[metric] ?? -1));
        const comparison = trialComparison(rows, metric);
        return (
          <section className={card} key={id}>
            <Link to={"/finals/" + id} className="font-semibold hover:underline">
              {title}
            </Link>
            {comparison && <p className="rounded-lg bg-muted px-3 py-2 text-sm">{comparison}</p>}
            {rows.map(({ v, p, stats }) => (
              <div key={p?.id ?? v.itemId} className="flex flex-wrap items-center gap-4 border-t pt-3">
                <div className="min-w-40 flex-1 space-y-1">
                  <h3 className="font-medium">
                    <Link className="underline" to={"/finals/" + v.pieceId + "?version=" + encodeURIComponent(v.versionId)}>
                      {v.label}
                    </Link>
                    {!!v.winner && " · Winner"}
                  </h3>
                  {p?.state === "done" && stats?.checkedAt && (
                    <p className="text-xs text-muted-foreground">
                      {Math.max(0, (stats.checkedAt - (p.finishedAt ?? p.at)) / 3600000).toFixed(1)} hours live ·{" "}
                      {stats.error ? "Previous results" : "Checked"} {when(stats.checkedAt)}
                    </p>
                  )}
                  {p?.state === "done" && p.trial === "manual" && <p className={muted}>Share with followers in Instagram.</p>}
                  <details>
                    <summary className="cursor-pointer text-sm">Preview first 5 seconds</summary>
                    <video
                      controls
                      playsInline
                      preload="none"
                      poster={thumb(v.versionId)}
                      aria-label={"Opening of " + v.label}
                      className="mt-2 max-h-80 w-full rounded-lg bg-black"
                      src={"/api/library/media/" + encodeURIComponent(v.versionId) + "/play#t=0,5"}
                    />
                  </details>
                  {p && (
                    <p className={muted}>
                      {p.url ? (
                        <a className="underline" target="_blank" rel="noreferrer" href={p.url}>
                          View Reel
                        </a>
                      ) : p.state === "done" ? (
                        "Published"
                      ) : (
                        p.state
                      )}{" "}
                      · {when(p.finishedAt ?? p.at)}
                    </p>
                  )}
                  <Alert
                    error={stats?.error ?? (p?.state === "done" && !p.mediaId ? "Instagram did not return a media ID for this trial." : p?.error)}
                  />
                </div>
                {p?.state === "done" && (
                  <dl className="flex flex-wrap gap-4">
                    {(Object.keys(metrics) as Metric[]).map((k) => (
                      <div key={k}>
                        <dt className="text-xs text-muted-foreground">{metrics[k]}</dt>
                        <dd className="tabular-nums">
                          {k === "watchMs" && stats?.watchMs !== undefined ? (stats.watchMs / 1000).toFixed(1) + "s" : number(stats?.[k])}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
                {editable && (!p || p.state === "failed") && (
                  <Button asChild size="sm" variant="outline">
                    <Link to={base + "calendar?" + new URLSearchParams({ item: v.itemId, version: v.versionId, trial: "manual", account })}>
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
                        (post) => post.account === a.key && post.versionId === v.versionId && post.state !== "cancelled" && post.state !== "failed",
                      );
                      return (
                        <Button key={a.key} asChild size="sm" variant="outline">
                          <Link
                            to={
                              existing
                                ? base + "queue?" + new URLSearchParams({ account: a.key })
                                : base + "calendar?" + new URLSearchParams({ item: v.itemId, version: v.versionId, account: a.key })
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
            ))}
          </section>
        );
      })}
    </>
  );
}

function byVideo(rows: AdResult[]) {
  const grouped = new Map<string, AdResult>();
  for (const row of rows) {
    const id = row.currency + "/" + (row.video || row.mediaId || "ad-" + row.id);
    const sum = grouped.get(id);
    if (!sum) {
      grouped.set(id, { ...row, id });
      continue;
    }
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
  const rows = group ? byVideo(report.rows) : report.rows;
  if (!rows.length)
    return <p className={card}>{report.warnings.length ? "Some ad results are unavailable." : "No ads matched this Page over the last 30 days."}</p>;
  return (
    <section className={card}>
      <div className="flex gap-2">
        <Button size="sm" variant={group ? "default" : "outline"} onClick={() => setGroup(true)}>
          By creative
        </Button>
        <Button size="sm" variant={group ? "outline" : "default"} onClick={() => setGroup(false)}>
          By ad
        </Button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-right text-sm tabular-nums">
          <thead className="text-muted-foreground">
            <tr>
              {["Creative", "Impressions", "Spend", "Purchases", "Cost / purchase", "Revenue", "ROAS"].map((h) => (
                <th className="whitespace-nowrap px-2 py-3 font-medium first:text-left" key={h}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const post = home.posts.find((p) => p.mediaId && (p.mediaId === r.mediaId || p.mediaId === r.video));
              const money = (n: number) => n.toLocaleString(undefined, { style: "currency", currency: r.currency });
              return (
                <tr key={r.id} className="border-t [&>td]:whitespace-nowrap [&>td]:p-2">
                  <td className="text-left">
                    {post?.url ? (
                      <a className="underline" href={post.url} target="_blank" rel="noreferrer">
                        {post.title} · {post.label}
                      </a>
                    ) : (
                      r.name
                    )}
                    <p className="text-xs text-muted-foreground">
                      {r.account} · {r.video ? "Video " + r.video : r.mediaId || r.name}
                    </p>
                  </td>
                  <td>{number(r.impressions)}</td>
                  <td>{money(r.spend)}</td>
                  <td>{number(r.purchases)}</td>
                  <td>{r.purchases ? money(r.spend / r.purchases) : "—"}</td>
                  <td>{r.value === undefined ? "—" : money(r.value)}</td>
                  <td>{r.value !== undefined && r.spend ? (r.value / r.spend).toFixed(2) + "×" : "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
