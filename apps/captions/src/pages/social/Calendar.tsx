import { LibraryVideo } from "@/components/LibraryVideo";
import { TrialRelease } from "./TrialRelease";
import { CalendarArt, TrialBadge } from "./CalendarArt";
import { useClock, zoneName } from "./PublisherClock";
import { PlatformMark } from "./PlatformMark";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ChevronDown, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { destinationName, type CalendarPost, type Plan, type SocialHome } from "@contracts/social";
import type { PendingPost, Publication } from "@contracts/publish";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { occupiedMinutes, type PostingTimes } from "@contracts/posting-times";
import { InstagramGrid } from "./InstagramGrid";
import { Week, weekOf } from "./Week";
import { TrialActions } from "./TrialActions";
import { PostComposer } from "./PostComposer";
import { undoable, undoRevision } from "@/lib/undo";
import { Alert, base, input, social, useAction, useReport, type Panel } from "./shared";

import { Queue } from "./Queue";
import { Series } from "./Series";
import { dayKey, status, thumb, calendarKind, calendarSource, trialDetails, withRelease, mergeHistory, postsByDay, needsAttention } from "./planning";

const planOf = (p: CalendarPost): Plan => ({
  at: p.at,
  itemId: p.itemId,
  versionId: p.versionId,
  account: p.account,
  caption: p.caption,
  trial: p.trial ?? undefined,
  lateMinutes: p.lateMinutes ?? undefined,
});
const identify = (p: CalendarPost) => ({ id: p.id, revision: p.revision });

type DialogAction =
  { kind: "new"; day?: Date; account?: string; at?: number } | { kind: "series" } | { kind: "edit" | "publish"; post: CalendarPost };

export function Calendar(
  props: Panel & {
    queue?: boolean;
    imported?: CalendarPost[];
    refreshHistory?: () => void;
    schedules?: PostingTimes[];
    checked?: number;
    loadingRange?: boolean;
    day?: Date;
    setDay?: (date: Date) => void;
    platform?: CalendarPost["platform"];
    clearFilter?: () => void;
  },
) {
  const clock = useClock();
  const { when } = clock;
  const zone = zoneName(clock.zone);
  const { home, account, editable, refresh } = props;
  const [query, setQuery] = useSearchParams();
  const requestedView = query.get("view");
  const view = requestedView === "week" || requestedView === "grid" ? requestedView : "month";
  const [preview, setPreview] = useState<Pick<CalendarPost, "id" | "trialStatus">>();
  const [localDay, setLocalDay] = useState(() => clock.day(Date.now()));
  const day = props.day ?? localDay;
  const setDay = props.setDay ?? setLocalDay;
  const [action, setAction] = useState<DialogAction | null>(editable && query.has("item") ? { kind: "new" } : null);
  const [showHistory, setShowHistory] = useState(false);
  const history = useReport<SocialHome>((props.queue ? showHistory : view === "grid") ? "?tab=calendar" : null);
  const [queueDay, setQueueDay] = useState("");
  const [queueVersion, setQueueVersion] = useState(0);
  const postingDay = props.queue ? (queueDay ? new Date(queueDay + "T12:00") : clock.day(Date.now())) : day;
  const picker = useReport<SocialHome>(editable && action && props.day ? "?tab=composer" : null);
  const data = props.day ? picker.data : home;
  const edit = action && "post" in action ? action.post : undefined;
  const source = useAction();
  const cancel = useAction();
  const move = useAction();
  const [proposal, setProposal] = useState<{ id: string; revision: string; at: number; confirmed?: string }>();
  const disabled = !!action || cancel.busy || move.busy;
  const requested = query.get("item");
  const initial =
    edit ??
    (requested
      ? { itemId: requested, versionId: query.get("version") ?? data?.videos.find((v) => v.itemId === requested)?.versionId ?? "" }
      : undefined);
  // The live feed owns every pending post and warning. Only merge older completed rows on demand.
  const liveIds = new Set(home.posts.map((p) => p.id));
  const older = history.data?.posts.filter((p) => p.state === "done" && (!props.queue || !p.error) && !liveIds.has(p.id)) ?? [];
  const posts = mergeHistory([...older, ...home.posts], props.imported ?? []).filter(
    (p) => (!props.platform || props.platform === p.platform) && (!account || p.account === account) && p.state !== "cancelled",
  );
  const visible =
    proposal && !move.error
      ? posts.map((p) =>
          p.id === proposal.id && p.revision === proposal.revision && p.state === "scheduled"
            ? { ...p, at: proposal.at, revision: proposal.confirmed ?? proposal.revision }
            : p,
        )
      : posts;
  const week = view === "week" ? weekOf(day) : [];
  const rangeStart = view === "week" ? week[0]! : new Date(day.getFullYear(), day.getMonth(), 1);
  const rangeEnd =
    view === "week"
      ? new Date(rangeStart.getFullYear(), rangeStart.getMonth(), rangeStart.getDate() + 7)
      : new Date(day.getFullYear(), day.getMonth() + 1, 1);
  const from = dayKey(rangeStart);
  const until = dayKey(rangeEnd);
  const filteredEmpty =
    view !== "grid" &&
    (props.platform || account) &&
    !visible.some((p) => {
      if (props.queue) return true;
      const date = clock.key(p.at);
      return date >= from && date < until;
    });
  const current = visible.find((p) => p.id === preview?.id);
  // Grid tiles have their own Instagram read. Keep the live calendar row for edits and refreshes.
  const selected = current && view === "grid" ? withRelease(current, preview?.trialStatus?.released) : current;
  const destinations = home.accounts.filter((a) => (!props.platform || props.platform === a.platform) && (!account || a.key === account));
  function reschedule(post: CalendarPost, at: number | null) {
    if (!editable || disabled || !post.revision || post.state !== "scheduled") return;
    if (at === post.at) {
      setPreview(undefined);
      return;
    }
    const change = { id: post.id, revision: post.revision, at: at ?? 0 };
    setProposal(at === null ? undefined : change);
    void move.run(
      async () => {
        if (at === null || !Number.isFinite(at)) throw new Error("That time doesn't exist. Choose a different time.");
        if (at <= Date.now()) throw new Error("Choose a time in the future.");
        if (occupiedMinutes(posts, post.account, post.id).has(Math.floor(at / 60000)))
          throw new Error("This account already has a post at that time.");
        return social<{ revision: string }>("/move", change);
      },
      ({ revision }) => {
        setProposal({ ...change, confirmed: revision });
        if (preview && !props.queue) setDay(clock.day(change.at));
        setPreview(undefined);
        refresh();
        undoRevision("Post moved", change.revision, revision, async (expected) => {
          const restored = await social<{ revision: string }>("/move", { id: post.id, revision: expected, at: post.at });
          refresh();
          return restored.revision;
        });
      },
    );
  }
  function close(at?: number, _view?: unknown, accounts?: string[]) {
    setAction(null);
    setPreview(undefined);
    const clear = at && (account || props.platform) && accounts?.some((key) => !destinations.some((a) => a.key === key));
    if (query.has("item") || clear) {
      const next = new URLSearchParams(query);
      for (const key of ["item", "version", "trial"]) next.delete(key);
      if (clear) for (const key of ["account", "platform", "instagram", "piece"]) next.delete(key);
      if (clear && view === "grid") next.set("view", "month");
      setQuery(next, { replace: true });
    }
    if (at) {
      if (props.queue) {
        setQueueDay("");
        setQueueVersion((v) => v + 1);
      }
      setDay(clock.day(at));
      refresh();
    }
  }
  function remove(post: CalendarPost) {
    void cancel.run(
      () => social("/cancel", identify(post)),
      () => {
        refresh();
        setPreview(undefined);
        undoable("Schedule cancelled", () => social("/schedule", { plans: [planOf(post)] }).then(refresh));
      },
    );
  }
  function detailsFor(p: CalendarPost) {
    const matches = (v: SocialHome["videos"][number]) => v.itemId === p.itemId && v.versionId === p.versionId;
    const v = home.videos.find(matches) ?? history.data?.videos.find(matches);
    const markPhone = (phone: boolean) => social("/calendar-phone", { account: p.account, mediaId: p.mediaId, phone });
    return (
      <article className="grid min-w-0 items-start gap-4 text-sm sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6" key={p.id}>
        <div className="overflow-hidden rounded-xl bg-black sm:sticky sm:top-0">
          {p.instagram ? (
            <a href={p.url} target="_blank" rel="noreferrer" className="block text-center text-sm text-white">
              {p.instagram.cover && <img className="mx-auto max-h-[36dvh] w-full object-contain sm:max-h-[60dvh]"
                src={p.instagram.cover} referrerPolicy="no-referrer" alt={p.label} onError={e => { e.currentTarget.hidden = true; }} />}
              <span className="block py-3">Open in Instagram ↗</span>
            </a>
          ) : <>
          <LibraryVideo
            controls
            playsInline
            preload="metadata"
            aria-label={p.label || p.title}
            onError={(e) => {
              e.currentTarget.nextElementSibling?.removeAttribute("hidden");
            }}
            poster={thumb(p.versionId)}
            className="mx-auto max-h-[36dvh] w-full object-contain sm:aspect-[9/16] sm:max-h-[64dvh]"
            libraryId={v?.libraryId} versionId={p.versionId}
          />
          <p hidden className="px-3 py-2 text-sm text-white">
            Preview unavailable. Check the video in Finals.
          </p>
          </>}
        </div>
        <div className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-xs font-medium">
            <PlatformMark platform={p.platform} />
            {destinationName(p)}
            {p.trialStatus ? (
              <span>{p.instagram?.kind === "Likely trial" ? "Likely trial" : "Trial Reel"}</span>
            ) : calendarKind(p) === "Trial" ? <TrialBadge /> : calendarKind(p) && (
              <span className="rounded-md bg-violet-500/10 px-2 py-1 text-violet-700 dark:text-violet-300">{calendarKind(p)}</span>
            )}
            <span className="text-muted-foreground">{calendarSource(p)}</span>
          </div>
          <div>
            <h3 className="break-words text-lg font-semibold leading-tight">
              {(p.label || p.title).replace(/\.(mp4|mov|webm|m4v)$/i, "")}
            </h3>
            {v && (
              <Link
                className="mt-1 block truncate text-xs text-muted-foreground hover:underline"
                to={"/finals/" + v.pieceId + "?version=" + encodeURIComponent(v.versionId)}
              >
                {p.title} · Open in Finals ↗
              </Link>
            )}
          </div>
          <div className="rounded-lg bg-muted/60 px-3 py-2">
            <p className="font-medium">
              {status[p.state]} · {when(p.finishedAt ?? p.at)}
            </p>
            <p className="text-xs text-muted-foreground">{zone}</p>
            {p.trialStatus && <div className="mt-2"><TrialRelease post={p} detailed /></div>}
            {!!p.lateMinutes && <p className="text-xs text-muted-foreground">Skip after {p.lateMinutes} minutes</p>}
            {p.state === "scheduled" && p.at < Date.now() && <p className="text-amber-400">Past the scheduled time</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            {p.state === "done" && (p.trial || p.instagram?.kind === "Trial" || p.instagram?.kind === "Released trial") && (
              <TrialActions home={home} account={p.account} editable={editable} refresh={refresh}
                title={p.label || p.title} post={p} url={p.url} mediaId={p.mediaId} cover={p.instagram?.cover}
                onRelease={props.refreshHistory} />
            )}
            {p.instagram && editable && <Button size="sm" variant="outline" disabled={source.busy} onClick={() =>
              void source.run(() => markPhone(!p.mobile), () => {
                props.refreshHistory?.();
                undoable("Phone label updated", () => markPhone(!!p.mobile).then(props.refreshHistory));
              })}>{p.mobile ? "Remove phone label" : "Mark as posted from phone"}</Button>}
            {p.instagram && <Alert error={source.error} />}
            {(p.trial || (p.instagram && !["Post", "Carousel", "Reel"].includes(p.instagram.kind))) && (
              <Link
                className="rounded-md border px-3 py-1.5 font-medium hover:bg-muted"
                to={base + "trials?" + new URLSearchParams({ account: p.account, ...(p.instagram ? { view: "facebook" } : v && { piece: v.pieceId }) })}
              >
                Trial results
              </Link>
            )}
            {p.url && !p.instagram && (
              <a className="rounded-md border px-3 py-1.5 font-medium hover:bg-muted" target="_blank" rel="noreferrer" href={p.url}>
                View post
              </a>
            )}
          </div>
          {p.caption && <p className="whitespace-pre-line break-words pr-2 leading-relaxed">{p.caption}</p>}
          {p.error && <p className="text-amber-400">{p.error}</p>}
          {editable && p.state === "failed" && v && (
            <Button variant="outline" size="sm" disabled={disabled} onClick={() => setAction({ kind: "edit", post: p })}>
              Reschedule
            </Button>
          )}
          {editable && p.state === "scheduled" && (
            <div className="flex flex-wrap gap-2">
              {v && (
                <Button variant="outline" size="sm" disabled={disabled} onClick={() => setAction({ kind: "edit", post: p })}>
                  Edit
                </Button>
              )}
              {v && (
                <Button variant="outline" size="sm" disabled={disabled} onClick={() => setAction({ kind: "publish", post: p })}>
                  Publish now
                </Button>
              )}
              <Button variant="ghost" size="sm" disabled={disabled} onClick={() => remove(p)}>
                Cancel schedule
              </Button>
            </div>
          )}
        </div>
      </article>
    );
  }
  const actions = (
    <div className="flex max-w-full flex-wrap items-center justify-between gap-1 sm:gap-2 max-sm:w-full">
      {!props.queue && (
        <div role="group" aria-label="Calendar view" className="inline-flex rounded-lg border bg-muted/60 p-0.5 max-sm:[&_button]:h-9 max-sm:[&_button]:px-2 max-sm:[&_button]:text-xs">
          {(["month", "week", "grid"] as const).map((key) => (
            <Button
              key={key}
              size="sm"
              variant="ghost"
              className={
                view === key
                  ? "h-7 bg-background text-foreground shadow-sm ring-1 ring-border dark:bg-zinc-600 dark:hover:bg-zinc-600"
                  : "h-7 text-muted-foreground"
              }
              aria-label={key === "grid" ? "Instagram grid" : undefined}
              aria-pressed={view === key}
              disabled={disabled}
              onClick={() => {
                const next = new URLSearchParams(query);
                next.set("view", key);
                setQuery(next, { replace: true });
              }}
            >
              {key === "week" ? "Week" : key === "month" ? "Month" : <span className="max-sm:capitalize"><span className="hidden sm:inline">Instagram </span>grid</span>}
            </Button>
          ))}
        </div>
      )}
      {editable && (
        <div className="flex gap-1 sm:gap-2 max-sm:[&_button]:h-10 max-sm:[&_button]:px-2 max-sm:[&_button]:text-xs">
          <Button aria-label="Plan series" variant="outline" size="sm" disabled={disabled} onClick={() => setAction({ kind: "series" })}>
            <span className="hidden sm:inline">Plan series</span><span className="sm:hidden">Series</span>
          </Button>
          <Button aria-label="New post" size="sm" disabled={disabled} onClick={() => setAction({ kind: "new" })}>
            <Plus /><span className="max-[369px]:sr-only">New post</span>
          </Button>
        </div>
      )}
    </div>
  );
  return (
    <>
      {!selected && <Alert error={cancel.error || move.error} />}
      {selected && !action && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPreview(undefined);
          }}
        >
          <DialogContent className="max-h-[92dvh] overflow-y-auto p-4 sm:max-w-4xl sm:p-6">
            <DialogTitle>Post details</DialogTitle>
            <DialogDescription className="sr-only">{selected.label}</DialogDescription>
            {detailsFor(selected)}
            <Alert error={cancel.error || move.error} />
            {editable && selected.state === "scheduled" && selected.revision && (
              <form
                key={selected.revision}
                className="flex flex-wrap items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const value = String(new FormData(e.currentTarget).get("at"));
                  const target = value === clock.local(selected.at) ? selected.at : clock.instant(value);
                  reschedule(selected, Number.isFinite(target) ? target : null);
                }}
              >
                <label className="flex-1 space-y-1 text-sm">
                  Move to
                  <input
                    name="at"
                    type="datetime-local"
                    required
                    disabled={disabled}
                    className={input}
                    defaultValue={clock.local(selected.at)}
                  />
                </label>
                <Button variant="outline" disabled={disabled}>
                  Move post
                </Button>
              </form>
            )}
          </DialogContent>
        </Dialog>
      )}
      {history.error && (
        <div>
          <Alert error={history.error} />
          <Button onClick={history.refresh}>Retry</Button>
        </div>
      )}
      {action && !data && (
        <div className="fixed inset-x-3 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 mx-auto flex max-w-md items-center gap-3 rounded-xl border bg-popover p-3 text-sm text-popover-foreground shadow-lg">
          {!picker.error && <span className="size-4 shrink-0 rounded-full border-2 border-primary border-t-transparent motion-safe:animate-spin" />}
          <span role="status" className="mr-auto">{picker.error || "Loading videos…"}</span>
          {picker.error && <Button onClick={picker.refresh}>Retry</Button>}
          <Button variant="outline" onClick={() => close()}>Cancel</Button>
        </div>
      )}
      {props.loadingRange && <span role="status" className="sr-only">Loading calendar history…</span>}
      {!props.loadingRange && filteredEmpty && props.clearFilter && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg bg-muted px-3 py-2 text-sm">
          No posts match this filter{props.queue ? "" : " this " + view}.
          <button className="font-semibold underline underline-offset-4" onClick={props.clearFilter}>
            Show all platforms
          </button>
        </div>
      )}
      {props.queue ? (
        <Queue
          older={home.moreHistory && !history.data ? () => setShowHistory(true) : undefined}
          loading={history.busy}
          key={queueVersion}
          day={queueDay}
          setDay={setQueueDay}
          posts={posts}
          details={detailsFor}
          actions={actions}
        />
      ) : (
        <>
          {view === "month" ? (
            <Month
              {...{ day, setDay, posts: visible, actions, disabled }}
              previewing={!!selected || !!action}
              onSelect={setPreview}
              onNew={editable ? (day) => setAction({ kind: "new", day }) : undefined}
            />
          ) : view === "grid" ? (
            <InstagramGrid
              posts={visible}
              accounts={destinations}
              actions={actions}
              loading={history.busy}
              onSelect={setPreview}
            />
          ) : (
            <Week
              {...{ day, setDay, posts: visible, editable, disabled, actions }}
              schedules={props.schedules ?? []}
              accounts={destinations}
              onSelect={setPreview}
              onMove={reschedule}
              onNew={(day, slot) => setAction({ kind: "new", day, account: slot?.account.key, at: slot?.at })}
            />
          )}
        </>
      )}
      {editable && action?.kind === "series" && data && (
        <Series
          reload={picker.refresh}
          refreshing={picker.busy}
          live={(props.checked ?? 0) > (picker.checked ?? 0) ? home.posts : data.posts}
          error={picker.error}
          home={data}
          account={account}
          day={postingDay}
          close={close}
        />
      )}
      {editable && action && action.kind !== "series" && data && (
        <PostComposer
          videos={data.videos}
          accounts={home.accounts}
          account={
            action.kind === "new"
              ? (action.account ?? (props.platform && destinations.length === 1 ? destinations[0]!.key : account))
              : account
          }
          initialAt={action.kind === "new" ? action.at : undefined}
          schedules={props.schedules}
          trial={query.get("trial") === "manual"}
          initial={initial}
          day={action.kind === "new" ? (action.day ?? postingDay) : postingDay}
          later={action.kind !== "publish"}
          edit={edit}
          close={close}
          pending={home.posts.filter((p): p is CalendarPost & PendingPost => p.state === "scheduled" && !!p.revision)}
          history={data.posts
            .filter(
              (p): p is CalendarPost & Publication => p.state !== "scheduled" && p.state !== "cancelled" && (!p.revision || !!p.attemptAt),
            )
            .sort((a, b) => (b.attemptAt ?? b.at) - (a.attemptAt ?? a.at))}
        />
      )}
    </>
  );
}

const eventStyle = {
  instagram: "border-fuchsia-500 bg-fuchsia-100 text-fuchsia-950 dark:bg-fuchsia-400/20 dark:text-fuchsia-100",
  facebook: "border-blue-500 bg-blue-100 text-blue-950 dark:bg-blue-400/20 dark:text-blue-100",
  youtube: "border-red-500 bg-red-100 text-red-950 dark:bg-red-400/20 dark:text-red-100",
};

function Month({
  previewing,
  day,
  setDay,
  posts,
  actions,
  disabled,
  onSelect,
  onNew,
}: {
  day: Date;
  setDay: (date: Date) => void;
  posts: CalendarPost[];
  actions: React.ReactNode;
  disabled: boolean;
  onSelect: (post: CalendarPost) => void;
  previewing: boolean;
  onNew?: (day: Date) => void;
}) {
  const [agenda, open] = useState<Date>();
  const [jump, setJump] = useState<number>();
  const clock = useClock();
  const { when } = clock;
  const zone = zoneName(clock.zone);
  const timestamp = Date.now();
  const today = clock.day(timestamp);
  const year = day.getFullYear(),
    month = day.getMonth();
  const start = (new Date(year, month, 1).getDay() + 6) % 7;
  const count = Math.ceil((start + new Date(year, month + 1, 0).getDate()) / 7) * 7;
  const byDay = postsByDay(posts, clock.key);
  const daily = agenda ? (byDay.get(dayKey(agenda)) ?? []) : [];
  const upcoming = posts.filter((p) => p.state === "scheduled" && p.at > timestamp).sort((a, b) => a.at - b.at)[0];
  const label = (p: CalendarPost) => (p.label || p.title).replace(/\.(mp4|mov|m4v|webm)$/i, "");
  const describe = (p: CalendarPost) =>
    [clock.time(p.at), destinationName(p), label(p), calendarKind(p), ...trialDetails(p), status[p.state], calendarSource(p)].filter(Boolean).join(" · ");
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => setDay(today)}>
            Today
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            aria-label="Previous month"
            onClick={() => setDay(new Date(year, month - 1, 1))}
          >
            <ChevronLeft />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            aria-label="Next month"
            onClick={() => setDay(new Date(year, month + 1, 1))}
          >
            <ChevronRight />
          </Button>
          <h2 className="ml-1 text-lg font-semibold tracking-tight sm:text-xl">
            <button aria-label="Jump to month" aria-haspopup="dialog" className="inline-flex items-center gap-1 rounded-md px-1 py-1 hover:bg-muted"
              disabled={disabled} onClick={() => setJump(year)}>
              {day.toLocaleString(undefined, { month: "long", year: "numeric" })}<ChevronDown className="size-4" />
            </button>
          </h2>
          {jump !== undefined && (
            <Dialog open onOpenChange={value => { if (!value) setJump(undefined); }}>
              <DialogContent className="max-w-sm">
                <DialogTitle>Jump to month</DialogTitle>
                <DialogDescription className="sr-only">Choose a year and month for the calendar.</DialogDescription>
                <div className="flex items-center justify-between">
                  <Button variant="outline" size="icon" aria-label="Previous year" onClick={() => setJump(jump - 1)}><ChevronLeft /></Button>
                  <strong aria-live="polite">{jump}</strong>
                  <Button variant="outline" size="icon" aria-label="Next year" onClick={() => setJump(jump + 1)}><ChevronRight /></Button>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {Array.from({ length: 12 }, (_, index) => {
                    const date = new Date(jump, index, 1);
                    return <Button key={index} className="min-h-11" variant={jump === year && index === month ? "default" : "outline"}
                      onClick={() => { setDay(date); setJump(undefined); }}>
                      {date.toLocaleString(undefined, { month: "short" })}
                    </Button>;
                  })}
                </div>
              </DialogContent>
            </Dialog>
          )}
        </div>
        {actions}
      </div>
      <div className="grid grid-cols-7 gap-px overflow-hidden rounded-xl border bg-border dark:border-zinc-700 dark:bg-zinc-700">
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
          <div key={d} className="bg-zinc-925 py-2 text-center text-xs font-medium text-muted-foreground dark:bg-zinc-900">
            {d}
          </div>
        ))}
        {Array.from({ length: count }, (_, n) => {
          const date = new Date(year, month, n - start + 1);
          const key = dayKey(date);
          const events = byDay.get(key) ?? [];
          const now = key === dayKey(today);
          const warning = events.some((p) => needsAttention(p, timestamp));
          return (
            <div
              key={key}
              className={
                "relative flex min-h-[clamp(3rem,7dvh,4rem)] min-w-0 flex-col items-center gap-0.5 p-1 text-xs sm:min-h-[clamp(6.5rem,12vh,11rem)] sm:p-1.5 " +
                (date.getMonth() !== month ? "bg-zinc-925 text-muted-foreground dark:bg-zinc-950" : "bg-card dark:bg-zinc-900")
              }
            >
              <button
                disabled={disabled}
                onClick={() => {
                  if (date.getMonth() === month) setDay(date);
                  open(date);
                }}
                aria-current={now ? "date" : undefined}
                aria-label={date.toDateString() + ", " + events.length + " posts" + (warning ? ", check posting status" : "")}
                className={
                  "grid size-7 place-items-center rounded-full font-medium after:absolute after:inset-0 hover:after:bg-foreground/5 " +
                  (now ? "bg-violet-600 text-white" : key === dayKey(day) ? "ring-1 ring-violet-500" : "")
                }
              >
                {date.getDate()}
              </button>
              {events.length <= 3 && !warning && events.some(p => p.trialStatus) ? (
                <span className="pointer-events-none grid w-full max-w-12 gap-0.5 sm:hidden">
                  {events.map(p => p.trialStatus
                    ? <TrialRelease key={p.id} post={p} />
                    : <PlatformMark key={p.id} platform={p.platform} className="mx-auto size-3.5" />)}
                </span>
              ) : !!events.length && (
                <span className="pointer-events-none flex items-center justify-center gap-1 sm:hidden">
                  {warning && <span className="rounded bg-amber-400 px-1 font-bold text-black">!</span>}
                  {events.length > 3 || warning ? (
                    <span>{events.length}</span>
                  ) : (
                    events.map((p) => <span key={p.id} className={calendarKind(p) === "Trial"
                      ? "size-2 rounded-[2px] bg-teal-700 dark:bg-teal-300"
                      : "size-2 rounded-full border-2 " + eventStyle[p.platform]} />)
                  )}
                </span>
              )}
              {events.slice(0, 2).map((p) => {
                const check = needsAttention(p, timestamp);
                const kind = calendarKind(p);
                const description = describe(p);
                const eventProps = { disabled, onClick: () => onSelect(p), title: description, "aria-label": description };
                if (p.trialStatus) return (
                  <button
                    key={p.id}
                    {...eventProps}
                    className="relative hidden w-full space-y-1 rounded-lg border bg-card p-1.5 text-left text-foreground hover:border-violet-500 sm:block [container-type:inline-size]"
                  >
                    <span className="flex items-center gap-1.5">
                      <CalendarArt post={p} className="hidden h-9 w-7 [@container(min-width:8rem)]:block" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 font-semibold tabular-nums">
                          {clock.time(p.at)}
                          {check && <span className="text-amber-700 dark:text-amber-400">Check</span>}
                          {!check && (
                            <span className="hidden truncate text-[11px] font-medium text-zinc-400 [@container(min-width:6rem)]:block">
                              {kind === "Likely trial" ? kind : p.instagram || p.mobile ? calendarSource(p) : "Trial Reel"}
                            </span>
                          )}
                        </span>
                        <span className="block truncate">{label(p)}</span>
                      </span>
                    </span>
                    <TrialRelease post={p} />
                  </button>
                );
                return (
                  <button
                    key={p.id}
                    {...eventProps}
                    className={
                      "relative hidden w-full items-center gap-1.5 rounded-md border-l-[3px] px-1.5 py-1 text-left hover:ring-1 hover:ring-current sm:flex " +
                      eventStyle[p.platform]
                    }
                  >
                    <CalendarArt post={p} className="hidden h-10 w-7 xl:block" />
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-x-1 gap-y-0.5">
                        <span className="inline-flex items-center gap-1 font-semibold tabular-nums">
                          <PlatformMark className="size-3.5 shrink-0" platform={p.platform} />
                          {clock.time(p.at)}
                        </span>
                        {kind === "Trial" ? (
                          <TrialBadge />
                        ) : !check && (
                          <span className="hidden truncate text-[11px] lg:block">
                            {p.state === "done" && !!kind && "✓ "}
                            {kind || (p.state === "done" ? "Published" : "")}
                          </span>
                        )}
                        {check && <span className="text-[11px] font-semibold">Check</span>}
                      </span>
                      <span className="block truncate">{label(p)}</span>
                      {!check && kind !== "Trial" && <span className="block truncate text-[11px] lg:hidden">{kind || status[p.state]}</span>}
                      {(p.instagram || !!p.mobile) && <span className="hidden truncate text-[11px] opacity-80 lg:block">{calendarSource(p)}</span>}
                    </span>
                  </button>
                );
              })}
              {events.length > 2 && (
                <button onClick={() => open(date)} className="relative hidden text-xs font-medium hover:underline sm:block">
                  +{events.length - 2} more
                </button>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        {upcoming && (
          <button className="min-w-0 text-left hover:underline" onClick={() => setDay(clock.day(upcoming.at))}>
            Next post · {when(upcoming.at)}<span className="block max-w-full truncate font-medium text-foreground sm:ml-1 sm:inline">{label(upcoming)}</span>
          </button>
        )}
        <span className="ml-auto hidden sm:inline">{zone}</span>
      </div>
      {agenda && !previewing && (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!value) open(undefined);
          }}
        >
          <DialogContent className="max-h-[85dvh] grid-cols-[minmax(0,1fr)] gap-2 overflow-y-auto">
            <DialogTitle>{agenda.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</DialogTitle>
            <DialogDescription>{daily.length ? zone : "No posts for this day."}</DialogDescription>
            {daily.map((p) => (
              <button
                key={p.id}
                aria-label={describe(p)}
                className="flex min-w-0 items-center gap-3 rounded-lg p-2 text-left text-sm hover:bg-muted"
                onClick={() => onSelect(p)}
              >
                <CalendarArt post={p} className="h-16 w-12" />
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="flex items-center gap-1.5 text-xs">
                    <PlatformMark platform={p.platform} className="size-4 shrink-0" />
                    <strong className="tabular-nums">{clock.time(p.at)}</strong>
                    <span className="truncate text-muted-foreground">@{p.handle}</span>
                  </span>
                  <span className="block truncate font-medium">{label(p)}</span>
                  <span className="block text-xs text-muted-foreground">
                    {!p.trialStatus && calendarKind(p) && <>{calendarKind(p) === "Trial" ? <TrialBadge /> : calendarKind(p)} · </>}
                    {status[p.state]}
                    {(p.instagram || !!p.mobile) && " · " + (p.mobile ? p.instagram ? "Phone" : "Mobile" : "Imported")}
                  </span>
                  {p.trialStatus && <TrialRelease post={p} />}
                </span>
              </button>
            ))}
            {onNew && (
              <Button
                onClick={() => {
                  open(undefined);
                  onNew(agenda);
                }}
              >
                <Plus />
                New post
              </Button>
            )}
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
