import { useEffect, useRef, useState, type RefObject } from "react";
import { Link, useSearchParams } from "react-router";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { destinationName, type CalendarPost, type Plan, type SocialHome } from "@contracts/social";
import type { PendingPost, Publication } from "@contracts/publish";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { occupiedMinutes, type PostingTimes } from "@contracts/posting-times";
import { InstagramGrid } from "./InstagramGrid";
import { network, Week } from "./Week";
import { PostComposer } from "./PostComposer";
import { undoable, undoRevision } from "@/lib/undo";
import { Alert, base, card, input, muted, social, useAction, useReport, when, type Panel } from "./shared";

import { Queue } from "./Queue";
import { Series } from "./Series";
import { dayKey, time, zone, status, thumb, postsByDay, needsAttention } from "./planning";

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
    schedules?: PostingTimes[];
    checked?: number;
    day?: Date;
    setDay?: (date: Date) => void;
    showAgenda?: RefObject<boolean>;
    clearFilter?: () => void;
  },
) {
  const { home, account, editable, refresh } = props;
  const [query, setQuery] = useSearchParams();
  const requestedView = query.get("view");
  const view =
    requestedView === "week" || requestedView === "month" || requestedView === "grid" ? requestedView : query.has("day") ? "month" : "week";
  const [preview, setPreview] = useState("");
  const [localDay, setLocalDay] = useState(() => new Date());
  const day = props.day ?? localDay;
  const setDay = props.setDay ?? setLocalDay;
  const details = useRef<HTMLElement>(null);
  const localAgenda = useRef(false);
  const reveal = props.showAgenda ?? localAgenda;
  function select(date: Date) {
    reveal.current = window.innerWidth < 1024;
    setDay(date);
  }
  useEffect(() => {
    if (!reveal.current) return;
    const frame = requestAnimationFrame(() => {
      details.current?.scrollIntoView?.({ block: "start" });
      reveal.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [day, reveal]);
  const [action, setAction] = useState<DialogAction | null>(editable && query.has("item") ? { kind: "new" } : null);
  const [showHistory, setShowHistory] = useState(false);
  const history = useReport<SocialHome>((props.queue ? showHistory : view === "grid") ? "?tab=calendar" : null);
  const [queueDay, setQueueDay] = useState("");
  const [queueVersion, setQueueVersion] = useState(0);
  const postingDay = props.queue ? (queueDay ? new Date(queueDay + "T12:00") : new Date()) : day;
  const picker = useReport<SocialHome>(editable && action && props.day ? "?tab=composer" : null);
  const data = props.day ? picker.data : home;
  const edit = action && "post" in action ? action.post : undefined;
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
  const posts = [...older, ...home.posts].filter((p) => (!account || p.account === account) && p.state !== "cancelled");
  const visible =
    proposal && !move.error
      ? posts.map((p) =>
          p.id === proposal.id && p.revision === proposal.revision && p.state === "scheduled"
            ? { ...p, at: proposal.at, revision: proposal.confirmed ?? proposal.revision }
            : p,
        )
      : posts;
  const selected = visible.find((p) => p.id === preview);
  const destinations = home.accounts.filter((a) => !account || a.key === account);
  function reschedule(post: CalendarPost, at: number | null) {
    if (!editable || disabled || !post.revision || post.state !== "scheduled") return;
    if (at === post.at) {
      setPreview("");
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
        if (preview && view === "week") setDay(new Date(change.at));
        setPreview("");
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
    setPreview("");
    if (query.has("item")) {
      const next = new URLSearchParams(query);
      for (const key of ["item", "version", "trial"]) next.delete(key);
      setQuery(next, { replace: true });
    }
    if (at) {
      if (account && accounts?.some((key) => key !== account)) props.clearFilter?.();
      if (props.queue) {
        setQueueDay("");
        setQueueVersion((v) => v + 1);
        setDay(new Date(at));
      } else if (view === "month") select(new Date(at));
      else setDay(new Date(at));
      refresh();
    }
  }
  function remove(post: CalendarPost) {
    void cancel.run(
      () => social("/cancel", identify(post)),
      () => {
        refresh();
        setPreview("");
        undoable("Schedule cancelled", () => social("/schedule", { plans: [planOf(post)] }).then(refresh));
      },
    );
  }
  function detailsFor(p: CalendarPost) {
    const matches = (v: SocialHome["videos"][number]) => v.itemId === p.itemId && v.versionId === p.versionId;
    const v = home.videos.find(matches) ?? history.data?.videos.find(matches);
    return (
      <article className="space-y-1.5 pt-3 text-sm" key={p.id}>
        <p className="flex justify-between gap-2 font-medium">
          <span>
            {time(new Date(p.at))}
            {p.trial && " · Trial"}
          </span>
          <span>{status[p.state]}</span>
        </p>
        <p className="break-words">
          {v ? (
            <Link className="underline" to={"/finals/" + v.pieceId + "?version=" + encodeURIComponent(v.versionId)}>
              {p.title} · {p.label}
            </Link>
          ) : (
            p.title + " · " + p.label
          )}
        </p>
        <p className={muted}>{destinationName(p)}</p>
        {p.lateMinutes && <p className="text-xs text-muted-foreground">Skip after {p.lateMinutes} minutes</p>}
        {p.finishedAt && p.state === "done" && <p className="text-xs text-muted-foreground">Published {when(p.finishedAt)}</p>}
        {p.state === "scheduled" && p.at < Date.now() && <p className="text-amber-600">Past the scheduled time</p>}
        {p.caption && <p className="whitespace-pre-line break-words">{p.caption}</p>}
        {v && (
          <details>
            <summary className="cursor-pointer text-sm font-medium">Preview video</summary>
            <video
              controls
              playsInline
              preload="none"
              poster={thumb(p.versionId)}
              className="mt-2 max-h-80 w-full rounded-lg bg-black"
              src={"/api/library/media/" + encodeURIComponent(p.versionId) + "/play"}
            />
          </details>
        )}
        {p.trial && (
          <Link className="block underline" to={base + "trials?" + new URLSearchParams({ account: p.account, ...(v && { piece: v.pieceId }) })}>
            Trial results
          </Link>
        )}
        {p.error && <p className="text-amber-600">{p.error}</p>}
        {p.url && (
          <a className="underline" target="_blank" rel="noreferrer" href={p.url}>
            View post
          </a>
        )}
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
      </article>
    );
  }
  const actions = editable && (
    <>
      <Button variant="outline" size="sm" disabled={disabled} onClick={() => setAction({ kind: "series" })}>
        Plan series
      </Button>
      <Button size="sm" disabled={disabled} onClick={() => setAction({ kind: "new" })}>
        <Plus /> New post
      </Button>
    </>
  );
  return (
    <>
      {!selected && <Alert error={cancel.error || move.error} />}
      {selected && !action && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPreview("");
          }}
        >
          <DialogContent className="max-h-[90dvh] overflow-y-auto">
            <DialogTitle>Post details</DialogTitle>
            <DialogDescription>
              {when(selected.at)} · {zone}
            </DialogDescription>
            <Alert error={cancel.error || move.error} />
            {editable && selected.state === "scheduled" && selected.revision && (
              <form
                key={selected.revision}
                className="flex flex-wrap items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const value = String(new FormData(e.currentTarget).get("at"));
                  const target = new Date(value);
                  reschedule(selected, dayKey(target) + "T" + time(target) === value ? +target : null);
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
                    defaultValue={dayKey(new Date(selected.at)) + "T" + time(new Date(selected.at))}
                  />
                </label>
                <Button variant="outline" disabled={disabled}>
                  Move post
                </Button>
              </form>
            )}
            {detailsFor(selected)}
          </DialogContent>
        </Dialog>
      )}
      {history.error && (
        <div>
          <Alert error={history.error} />
          <Button onClick={history.refresh}>Retry</Button>
        </div>
      )}
      {action && picker.busy && !data && <p role="status">Loading videos…</p>}
      {action && !data && picker.error && (
        <div>
          <Alert error={picker.error} />
          <Button onClick={picker.refresh}>Retry</Button>
          <Button variant="ghost" onClick={() => close()}>
            Cancel
          </Button>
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
          <div role="group" aria-label="Calendar view" className="inline-flex rounded-lg bg-muted p-1">
            {(["week", "month", "grid"] as const).map((key) => (
              <Button
                key={key}
                size="sm"
                variant={view === key ? "outline" : "ghost"}
                aria-pressed={view === key}
                disabled={disabled}
                onClick={() => {
                  const next = new URLSearchParams(query);
                  next.set("view", key);
                  setQuery(next, { replace: true });
                }}
              >
                {key === "week" ? "Week" : key === "month" ? "Month" : "Instagram grid"}
              </Button>
            ))}
          </div>
          {view === "month" ? (
            <Month {...{ day, setDay, select, posts: visible, actions, details, detailsFor }} />
          ) : view === "grid" ? (
            <InstagramGrid
              posts={visible}
              accounts={destinations}
              actions={actions}
              loading={history.busy}
              onSelect={(post) => setPreview(post.id)}
            />
          ) : (
            <Week
              {...{ day, setDay, posts: visible, editable, disabled, actions }}
              schedules={props.schedules ?? []}
              accounts={destinations}
              onSelect={(post) => setPreview(post.id)}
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
          account={action.kind === "new" ? (action.account ?? account) : account}
          initialAt={action.kind === "new" ? action.at : undefined}
          schedules={props.schedules}
          trial={!!query.get("trial")}
          initial={initial}
          day={action.kind === "new" ? (action.day ?? postingDay) : postingDay}
          later={action.kind !== "publish"}
          edit={edit}
          close={close}
          pending={home.posts.filter((p): p is CalendarPost & PendingPost => p.state === "scheduled" && !!p.revision)}
          history={data.posts
            .filter((p): p is CalendarPost & Publication => p.state !== "scheduled" && p.state !== "cancelled" && (!p.revision || !!p.attemptAt))
            .sort((a, b) => (b.attemptAt ?? b.at) - (a.attemptAt ?? a.at))}
        />
      )}
    </>
  );
}

function Month({
  day,
  setDay,
  select,
  posts,
  actions,
  details,
  detailsFor,
}: {
  day: Date;
  setDay: (date: Date) => void;
  select: (date: Date) => void;
  posts: CalendarPost[];
  actions: React.ReactNode;
  details: RefObject<HTMLElement | null>;
  detailsFor: (post: CalendarPost) => React.ReactNode;
}) {
  const today = new Date();
  const year = day.getFullYear(),
    month = day.getMonth();
  const start = (new Date(year, month, 1).getDay() + 6) % 7;
  const count = Math.ceil((start + new Date(year, month + 1, 0).getDate()) / 7) * 7;
  const byDay = postsByDay(posts);
  const agenda = byDay.get(dayKey(day)) ?? [];
  const upcoming = posts.filter((p) => p.state === "scheduled").slice(0, 4);
  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <section className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center gap-1">
          <Button variant="ghost" size="icon-sm" aria-label="Previous month" onClick={() => setDay(new Date(year, month - 1, 1))}>
            <ChevronLeft />
          </Button>
          <h2 className="text-center text-sm font-medium sm:min-w-36 sm:text-base">
            {day.toLocaleString(undefined, { month: "long", year: "numeric" })}
          </h2>
          <Button variant="ghost" size="icon-sm" aria-label="Next month" onClick={() => setDay(new Date(year, month + 1, 1))}>
            <ChevronRight />
          </Button>
          <Button variant="outline" size="sm" className="px-2" onClick={() => setDay(today)}>
            Today
          </Button>
          <div className="ml-auto flex gap-2">{actions}</div>
        </div>
        <div className="grid grid-cols-7 overflow-hidden rounded-xl border">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
            <div key={d} className="bg-muted/50 p-2 text-center text-xs text-muted-foreground">
              {d}
            </div>
          ))}
          {Array.from({ length: count }, (_, n) => {
            const date = new Date(year, month, n - start + 1);
            const key = dayKey(date);
            const events = byDay.get(key) ?? [];
            const selected = key === dayKey(day);
            return (
              <button
                type="button"
                key={key}
                onClick={() => select(date)}
                aria-label={
                  date.toDateString() +
                  ", " +
                  events.length +
                  " posts" +
                  (events.some((p) => needsAttention(p, +today)) ? ", check posting status" : "")
                }
                aria-pressed={selected}
                className={
                  "flex min-h-16 min-w-0 flex-col items-center gap-1 border-t p-1 text-xs hover:bg-muted/60 sm:min-h-24 sm:items-start sm:p-1.5 " +
                  (n % 7 ? "border-l " : "") +
                  (selected ? "bg-violet-500/10 ring-2 ring-inset ring-violet-500 " : "") +
                  (date.getMonth() !== month ? "text-muted-foreground" : "")
                }
              >
                <span
                  className={"grid size-6 place-items-center rounded-full " + (key === dayKey(today) ? "bg-violet-600 font-semibold text-white" : "")}
                >
                  {date.getDate()}
                </span>
                {events.length > 0 && <span className="text-violet-500 sm:hidden">{events.length}</span>}
                {events.slice(0, 2).map((p) => (
                  <span
                    key={p.id}
                    className={
                      "hidden w-full truncate rounded px-1 py-0.5 text-left sm:block " +
                      (needsAttention(p, +today)
                        ? "bg-red-500/15"
                        : p.platform === "instagram"
                          ? "bg-fuchsia-500/15"
                          : p.platform === "youtube"
                            ? "bg-red-500/15"
                            : "bg-blue-500/15")
                    }
                  >
                    {network(p.platform)} {time(new Date(p.at))} · {p.trial ? "Trial · " : ""}
                    {p.label || p.title}
                  </span>
                ))}
                {events.length > 2 && <span className="hidden sm:inline">+{events.length - 2}</span>}
              </button>
            );
          })}
        </div>
        <div className={"flex flex-wrap items-center gap-4 " + muted}>
          <span>
            <span className="text-fuchsia-500">●</span> Instagram
          </span>
          <span>
            <span className="text-blue-500">●</span> Facebook
          </span>
          <span>
            <span className="text-red-500">●</span> YouTube Shorts
          </span>
          <span className="ml-auto">{zone}</span>
        </div>
      </section>
      <aside ref={details} className="min-w-0 scroll-mt-4 space-y-4">
        <section className={card}>
          <h2 className="font-medium">{day.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</h2>
          {!agenda.length && <p className={muted}>No posts for this day.</p>}
          {agenda.map(detailsFor)}
        </section>
        {!!upcoming.length && (
          <section className={card}>
            <h2 className="font-medium">Up next</h2>
            {upcoming.map((p) => (
              <button key={p.id} className="block w-full truncate text-left text-sm hover:underline" onClick={() => select(new Date(p.at))}>
                <span className="block text-xs text-muted-foreground">
                  {new Date(p.at).toLocaleDateString()} · {time(new Date(p.at))} · {destinationName(p)}
                </span>
                {p.title} · {p.label}
              </button>
            ))}
          </section>
        )}
        <Link to={base + "replies"} className="block px-1 text-sm underline">
          Set up comment replies
        </Link>
      </aside>
    </div>
  );
}
