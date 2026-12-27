import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Clock, Flag, List, MonitorPlay, Undo2, X } from "lucide-react";
import type { AssetCard } from "@contracts/library";
import type { BatchPlan, SocialVideo } from "@contracts/social";
import type { PreparedReview, ReviewData, ReviewProgress } from "@contracts/finals-review";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { onTopic, whenVisible } from "@/lib/sync";
import { clock } from "@/lib/time-axis";
import { Alert, useReport, when } from "../social/shared";
import { FinalsReviewPlayer } from "../FinalsReviewPlayer";
import { ReviewQueue } from "./ReviewQueue";
import { ReviewDetails } from "./ReviewDetails";
import { ReviewPlan } from "./ReviewPlan";
import {
  matches,
  status,
  type Filter,
  chooseCut,
  loadReview,
  savedReview,
  retryFailed,
  submitted,
  nextIn,
  reviewRows,
  spread,
  withDraft,
  type Decision,
  type Entry,
  type Review,
} from "./review";

export type Start = { ids: string[]; saved?: Review; prepared?: string };
type Props = {
  start: Start;
  cards: AssetCard[];
  storageKey: string;
  close: () => void;
};

export default function BatchReview(props: Props) {
  const { start, close } = props;
  const proposal = useReport<PreparedReview>(start.prepared ? "/review/" + encodeURIComponent(start.prepared) : null);
  const pieces = start.prepared ? proposal.data?.videos.map((v) => v.pieceId) : start.ids;
  const home = useReport<ReviewData>(pieces ? "/review-data" : null, undefined, { pieces });
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState(false);
  const error = home.error || proposal.error;
  const data = home.data;
  const initial = useMemo(
    () => (data && (!start.prepared || proposal.data) ? loadReview(data, start.ids, start.saved, proposal.data) : undefined),
    [data, start, proposal.data],
  );
  const dialog = useRef<HTMLDivElement>(null);
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
    >
      <DialogContent
        ref={dialog}
        showCloseButton={false}
        className="top-[calc(50%+var(--ct-titlebar,0px)/2)] flex h-[calc(100dvh-var(--ct-titlebar,0px)-1rem)] max-w-[calc(100%-1rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(98vw,100rem)]"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          dialog.current?.focus();
        }}
        onEscapeKeyDown={(e) => {
          if (busy || plan) {
            e.preventDefault();
            if (!busy) setPlan(false);
          }
        }}
      >
        <DialogDescription className="sr-only">
          Check each video and choose the cuts to include. You confirm the plan separately.
        </DialogDescription>
        {error || !initial || !data || !initial.review.entries.length ? (
          <div className="m-auto max-w-lg space-y-4 p-6">
            <DialogTitle>Batch review</DialogTitle>
            {error ? (
              <>
                <Alert error={error} />
                <Button
                  onClick={() => {
                    home.refresh();
                    if (start.prepared) proposal.refresh();
                  }}
                >
                  Retry
                </Button>
              </>
            ) : (
              <p>
                {initial
                  ? "No editable videos in this selection. Check that the original files are still in Finals."
                  : "Loading videos and posting history…"}
              </p>
            )}
            <Button variant="outline" onClick={close}>
              Close
            </Button>
          </div>
        ) : (
          <Session {...props} initial={initial} home={data} plan={plan} setPlan={setPlan} busy={busy} setBusy={setBusy} />
        )}
      </DialogContent>
    </Dialog>
  );
}

type SessionProps = Props & {
  initial: ReturnType<typeof loadReview>;
  home: ReviewData;
  plan: boolean;
  setPlan: (v: boolean) => void;
  busy: boolean;
  setBusy: (v: boolean) => void;
};
type Undo = { current: string; changes: Map<string, Partial<Pick<Entry, "decision" | "drafts">>> };

function Session({ start, storageKey, cards, close, initial, home, plan, setPlan, busy, setBusy }: SessionProps) {
  const [review, update] = useState(initial.review);
  const { entries, current } = review;
  const [wide, setWide] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [saveError, setSaveError] = useState(false);
  const [last, setLast] = useState("");
  const [history, setHistory] = useState<Undo[]>([]);

  const sent = entries.flatMap((e) => e.sent ?? e.tracking ?? []);
  const [watch, setWatch] = useState(false);
  const [historyPosts, setHistoryPosts] = useState(home.posts);
  const report = useReport<ReviewProgress>(
    sent.length || watch ? "/review-data" : null,
    undefined,
    sent.length ? { posts: sent.map((p) => p.id) } : { pieces: entries.map((e) => e.id) },
  );
  const accounts = report.data?.accounts ?? home.accounts;
  const outcomes = useMemo(() => {
    const all = new Map(historyPosts.map((p) => [p.id, p]));
    for (const p of report.data?.posts ?? []) all.set(p.id, p);
    return all;
  }, [historyPosts, report.data]);
  const posts = useMemo(() => [...outcomes.values()], [outcomes]);
  const running = sent.some((p) => outcomes.get(p.id)?.state === "running");
  const due = sent.reduce((time, p) => {
    const post = outcomes.get(p.id);
    return post?.state === "scheduled" ? Math.min(time, post.at) : time;
  }, Infinity);
  const refresh = report.refresh;
  useEffect(() => {
    let alive = true;
    const changed = () =>
      whenVisible(storageKey, () => {
        if (!alive) return;
        if (watch || sent.length) refresh();
        else setWatch(true);
      });
    const stop = onTopic("connectors", changed, { own: true });
    const stopPosts = sent.length ? onTopic("library", changed, { own: true }) : undefined;
    window.addEventListener("focus", changed);
    return () => {
      alive = false;
      stop();
      stopPosts?.();
      window.removeEventListener("focus", changed);
    };
  }, [storageKey, refresh, watch, sent.length]);
  useEffect(() => {
    if ((!running && !Number.isFinite(due)) || report.busy) return;
    // Wake at the first scheduled time. If the server is still dispatching, retry at the normal polling rate.
    const wait = due - Date.now();
    const delay = running || wait <= 0 ? 5000 : Math.min(wait, 2_147_483_647);
    const timer = setTimeout(() => whenVisible(storageKey, refresh), delay);
    return () => clearTimeout(timer);
  }, [running, due, report.busy, refresh, storageKey]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (plan) return;
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [plan]);
  const slots = report.data?.slots ?? home.slots;
  const rows = useMemo(
    () => reviewRows(entries, { videos: home.videos, accounts, posts, slots }, now),
    [entries, home.videos, accounts, posts, slots, now],
  );
  const at = rows.findIndex((r) => r.entry.id === current);
  const row = rows[at];
  const { entry, video, draft, cuts } = row;
  const ready = entries.filter((e) => e.decision === "ready").length;
  const checked = entries.filter((e) => e.sent || e.decision === "ready" || e.decision === "flag").length;
  const remaining = entries.filter((e) => e !== entry && !e.decision && !e.sent && !e.tracking).length;
  const visible = rows.filter((r) => matches(r, filter));
  const order = filter === "all" ? entries : visible.map((r) => r.entry);
  const next = nextIn(order, current, filter !== "all" && filter !== "issues");
  const panel = useRef<HTMLDivElement>(null);
  const note = useRef<HTMLTextAreaElement>(null);
  const focus = () => panel.current?.focus({ preventScroll: true });
  const positionKey = storageKey + ":playhead";
  const resume = useMemo(() => {
    if (wide || plan) return 0;
    try {
      const p = JSON.parse(localStorage.getItem(positionKey) ?? "null");
      if (p?.id === current && p.cut === entry.cut) return p.seconds;
    } catch {
      /* No saved playhead. */
    }
    return 0;
  }, [positionKey, current, entry.cut, wide, plan]);

  useEffect(() => {
    // Commit before the next input event, including closing the review.
    queueMicrotask(() => {
      try {
        localStorage.setItem(storageKey, JSON.stringify(savedReview(review, start.saved)));
        setSaveError(false);
      } catch {
        setSaveError(true);
      }
    });
  }, [review, storageKey, start.saved]);
  useEffect(() => {
    if (!plan) focus();
  }, [plan, wide, current]);
  const pick = useCallback(
    (id: string) => {
      update((old) => ({ ...old, current: id }));
      setWide(false);
      setPlan(false);
      focus();
    },
    [setPlan],
  );

  function edit(value: Entry) {
    update({ entries: entries.map((e) => (e === entry ? value : e)), current });
    // Never restore a stale approval or overwrite a later edit. Keep undo for the rest of the queue.
    setHistory((history) =>
      history.flatMap((step) => {
        if (!step.changes.has(value.id)) return [step];
        const changes = new Map(step.changes);
        changes.delete(value.id);
        return changes.size ? [{ ...step, changes }] : [];
      }),
    );
    setLast(entry.decision === "ready" ? "Changes need review" : "");
  }
  function choose(v: SocialVideo) {
    if (entry.sent || entry.tracking) return;
    edit(chooseCut(entry, v));
    focus();
  }
  function decide(decision: Decision) {
    if (entry.sent || (decision === "ready" && row.problems.length)) return;
    if (decision !== entry.decision) setHistory((h) => [...h, { current, changes: new Map([[current, { decision: entry.decision }]]) }]);
    const value = { ...entry, decision };
    update({
      entries: entries.map((e) => (e === entry ? value : e)),
      current: next?.id ?? current,
    });
    setLast(video.title + " · " + status({ ...row, entry: value }) + (!next ? " · End of queue" : ""));
    if (!next && filter !== "all") setFilter("all");
    focus();
  }
  function undo() {
    const before = history.at(-1);
    if (!before) return;
    update({
      current: before.current,
      entries: entries.map((e) => (before.changes.has(e.id) ? { ...e, ...before.changes.get(e.id) } : e)),
    });
    setHistory((h) => h.slice(0, -1));
    setLast("Undone");
    setFilter("all");
    focus();
  }
  const shortcut = useEffectEvent((e: KeyboardEvent) => {
    if (plan || busy || wide || e.defaultPrevented || e.repeat || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.target instanceof Element && e.target.closest('textarea,input,select,[contenteditable],[role="combobox"],[role="slider"]'))
      return;
    const key = e.key.toLowerCase();
    if (key === "arrowdown" || key === "arrowup") {
      const index = order.findIndex((r) => r.id === current);
      const n = order[index + (key === "arrowdown" ? 1 : -1)];
      if (n) pick(n.id);
    } else if (key === "z") undo();
    else if (key === "r") decide("ready");
    else if (key === "f") decide("flag");
    else if (key === "l") decide("later");
    else return;
    e.preventDefault();
  });
  useEffect(() => {
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  function submit(accepted: (BatchPlan & { id: string })[]) {
    setHistoryPosts(posts);
    const updated = entries.map((e) =>
      e.decision !== "ready"
        ? e
        : submitted(
            e,
            accepted.filter((p) => p.pieceId === e.id).map(({ account, id }) => ({ account, id })),
          ),
    );
    update({ entries: updated, current: accepted[0].pieceId });
    setWide(false);
    setFilter("all");
    setHistory([]);
    setLast(accepted.length + " submitted · Check the social calendar for progress");
    setPlan(false);
    setBusy(false);
  }
  const accepted = (entry.sent ?? entry.tracking)?.map((p) => ({
    ...p,
    result: outcomes.get(p.id),
  }));
  const failed = accepted?.filter((p) => p.result?.state === "failed");
  const pending = next && rows.find((r) => r.entry === next)?.video;
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2.5 sm:gap-4 sm:px-4">
        <DialogTitle className="text-base">{plan ? "Check plan" : "Batch review"}</DialogTitle>
        <div className="mr-auto min-w-24 text-xs text-muted-foreground">
          {checked} of {entries.length} checked
          <div className="mt-1 h-1 overflow-hidden rounded-full bg-muted">
            <div className="h-full bg-emerald-500" style={{ width: (checked / entries.length) * 100 + "%" }} />
          </div>
        </div>
        {!plan && (
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (!wide) setWide(true);
                else {
                  if (!visible.length) setFilter("all");
                  pick(matches(row, filter) ? current : (visible[0]?.entry.id ?? current));
                }
              }}
            >
              {wide ? (
                <>
                  <MonitorPlay />
                  Review
                </>
              ) : (
                <>
                  <List />
                  List
                </>
              )}
            </Button>
            <Button size="sm" disabled={!ready} onClick={() => setPlan(true)}>
              Check plan ({ready})<ArrowRight />
            </Button>
          </>
        )}
        <Button variant="ghost" size="icon-sm" aria-label="Close batch review" disabled={busy} onClick={close}>
          <X />
        </Button>
      </div>
      {saveError && <Alert error="Could not save progress on this computer. Keep this window open." />}
      {!!(initial.unavailable || initial.changed) && (
        <p className="border-b px-4 py-2 text-xs text-amber-700 dark:text-amber-400">
          {!!initial.unavailable && initial.unavailable + " unavailable or changed videos left out. "}
          {!!initial.changed && initial.changed + " replaced cuts need a new review."}
        </p>
      )}
      {plan ? (
        <ReviewPlan
          rows={rows}
          accounts={accounts}
          back={(id) => {
            if (id) {
              setFilter("all");
              pick(id);
            } else setPlan(false);
          }}
          busy={busy}
          onBusy={setBusy}
          onSent={submit}
        />
      ) : (
        <>
          <div
            ref={panel}
            tabIndex={-1}
            className={
              "min-h-0 flex-1 outline-none " +
              (wide
                ? "flex"
                : "overflow-y-auto md:grid md:grid-cols-[minmax(11rem,21%)_minmax(0,1fr)_minmax(17rem,27%)] md:overflow-hidden")
            }
          >
            <ReviewQueue
              rows={rows}
              accounts={accounts}
              current={current}
              filter={filter}
              wide={wide}
              onPick={pick}
              setFilter={(f) => {
                setFilter(f);
                if (!wide && !matches(row, f)) {
                  const first = rows.find((r) => matches(r, f));
                  if (first) pick(first.entry.id);
                  else setWide(true);
                }
              }}
            />
            {!wide && (
              <>
                <div className="flex min-h-0 min-w-0 flex-col p-3 max-md:h-[60dvh]">
                  <FinalsReviewPlayer
                    video={video}
                    cuts={accepted ? [video] : cuts}
                    card={cards.find((c) => c.versionId === video.versionId)}
                    next={pending}
                    active
                    canNote={!entry.sent}
                    onCut={choose}
                    resumeAt={resume}
                    onPosition={(seconds) => {
                      try {
                        localStorage.setItem(
                          positionKey,
                          JSON.stringify({
                            id: current,
                            cut: entry.cut,
                            seconds,
                          }),
                        );
                      } catch {
                        /* The review save reports storage errors. */
                      }
                    }}
                    onNote={(seconds) => {
                      if (entry.sent) return;
                      edit(
                        withDraft(entry, {
                          ...draft,
                          note: draft.note + (draft.note ? "\n" : "") + clock(seconds) + " ",
                        }),
                      );
                      requestAnimationFrame(() => {
                        const el = note.current;
                        if (el) {
                          el.focus();
                          el.setSelectionRange(el.value.length, el.value.length);
                        }
                      });
                    }}
                  />
                </div>
                <aside key={entry.cut} className="min-w-0 space-y-4 overflow-y-auto overscroll-contain border-l p-4">
                  {accepted && (
                    <>
                      <h3 className="font-semibold">
                        {video.title} · {video.label}
                      </h3>
                      {accepted.map(({ id, account, result }) => (
                        <div key={id} className="space-y-1 text-sm">
                          <p>
                            {result?.platform === "instagram" ? "Instagram · " : result?.platform === "facebook" ? "Facebook · " : ""}@
                            {result?.handle ??
                              [...draft.destinations, ...(draft.unchecked ?? [])].find((d) => d.account === account)?.handle}
                          </p>
                          <p>
                            {result
                              ? {
                                  running: "Publishing",
                                  scheduled: "Scheduled · " + when(result.at),
                                  done: "Published",
                                  failed: "Not published",
                                  cancelled: "Cancelled",
                                  unconfirmed: "Check this account",
                                }[result.state]
                              : "Submitted"}
                          </p>
                          {result?.error && <p>{result.error}</p>}
                        </div>
                      ))}
                      {!!failed?.length && (
                        <Button
                          variant="outline"
                          onClick={() => {
                            // Keep the latest failed results when their ids leave the progress request.
                            setHistoryPosts(posts);
                            edit(retryFailed(entry, new Set(failed.map((p) => p.account))));
                          }}
                        >
                          Review failed posts
                        </Button>
                      )}
                      {report.error && (
                        <>
                          <Alert error={report.error} />
                          <Button onClick={refresh} disabled={report.busy}>
                            Retry
                          </Button>
                        </>
                      )}
                      <a className="block text-sm underline" href="/finals/social/calendar">
                        Social calendar
                      </a>
                    </>
                  )}
                  {!entry.sent && (
                    <ReviewDetails
                      row={row}
                      accounts={accounts.filter((a) => !entry.tracking?.some((p) => p.account === a.key))}
                      remaining={remaining}
                      noteRef={note}
                      onChange={(d) => edit(withDraft(entry, d))}
                      onSpread={(days) => {
                        const copied = spread(entries, entry, days);
                        const changes: Undo["changes"] = new Map();
                        entries.forEach((e, i) => {
                          if (e !== copied[i]) changes.set(e.id, { drafts: e.drafts });
                        });
                        setHistory((h) => [...h, { current, changes }]);
                        update({ ...review, entries: copied });
                        setLast("Updated " + remaining + " unchecked videos");
                        focus();
                      }}
                    />
                  )}
                </aside>
              </>
            )}
          </div>
          {!wide && (
            <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t px-3 py-3 sm:px-4">
              <Button variant="outline" size="sm" onClick={undo} disabled={!history.length} title="Undo (Z)">
                <Undo2 />
                Undo
              </Button>
              <div className="mr-auto min-w-0 flex-1 truncate text-xs text-muted-foreground" aria-live="polite">
                {last || "↑ ↓ Video · ← → Cut · Space to play"}
              </div>
              <span className="text-xs tabular-nums text-muted-foreground">
                {at + 1} / {rows.length}
              </span>
              {!entry.sent ? (
                <>
                  <Button variant="outline" size="sm" onClick={() => decide("later")}>
                    <Clock />
                    Later <kbd className="opacity-60 max-sm:hidden">L</kbd>
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => decide("flag")}>
                    <Flag />
                    Flag <kbd className="opacity-60 max-sm:hidden">F</kbd>
                  </Button>
                  <Button
                    size="sm"
                    disabled={!!row.problems.length}
                    title={row.problems[0] ?? "Add to the plan"}
                    onClick={() => decide("ready")}
                  >
                    <Check />
                    Ready <kbd className="opacity-80 max-sm:hidden">R</kbd>
                  </Button>
                </>
              ) : (
                <>
                  <Button size="sm" variant="outline" disabled={!at} onClick={() => pick(rows[at - 1].entry.id)}>
                    <ArrowLeft />
                    Previous
                  </Button>
                  <Button size="sm" disabled={!rows[at + 1]} onClick={() => pick(rows[at + 1].entry.id)}>
                    Next
                    <ArrowRight />
                  </Button>
                </>
              )}
            </footer>
          )}
        </>
      )}
    </>
  );
}
