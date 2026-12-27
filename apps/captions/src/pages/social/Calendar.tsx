import { useEffect, useRef, useState, type RefObject } from "react";
import { Link, useSearchParams } from "react-router";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { destinationName, type CalendarPost, type Plan, type SocialHome } from "@contracts/social";
import type { PendingPost, Publication } from "@contracts/publish";
import { Button } from "@/components/ui/button";
import { PostComposer } from "./PostComposer";
import { undoable } from "@/lib/undo";
import { Alert, base, card, muted, social, useAction, useReport, when, type Panel } from "./shared";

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

type DialogAction = { kind: "new" | "series" } | { kind: "edit" | "publish"; post: CalendarPost };

export function Calendar(
  props: Panel & {
    queue?: boolean;
    checked?: number;
    day?: Date;
    setDay?: (date: Date) => void;
    showAgenda?: RefObject<boolean>;
    clearFilter?: () => void;
  },
) {
  const { home, account, editable, refresh } = props;
  const [query, setQuery] = useSearchParams();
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
  const [action, setAction] = useState<DialogAction | null>(query.has("item") ? { kind: "new" } : null);
  const [showHistory, setShowHistory] = useState(false);
  const history = useReport<SocialHome>(props.queue && showHistory ? "?tab=calendar" : null);
  const [queueDay, setQueueDay] = useState("");
  const [queueVersion, setQueueVersion] = useState(0);
  const postingDay = props.queue ? (queueDay ? new Date(queueDay + "T12:00") : new Date()) : day;
  const picker = useReport<SocialHome>(editable && action && props.day ? "?tab=composer" : null);
  const data = props.day ? picker.data : home;
  const edit = action && "post" in action ? action.post : undefined;
  const cancel = useAction();
  const disabled = !!action || cancel.busy;
  const requested = query.get("item");
  const initial =
    edit ??
    (requested
      ? { itemId: requested, versionId: query.get("version") ?? data?.videos.find((v) => v.itemId === requested)?.versionId ?? "" }
      : undefined);
  // The live feed owns every pending post and warning. Only merge older completed rows on demand.
  const liveIds = new Set(home.posts.map((p) => p.id));
  const older = history.data?.posts.filter((p) => p.state === "done" && !p.error && !liveIds.has(p.id)) ?? [];
  const posts = [...older, ...home.posts].filter((p) => (!account || p.account === account) && p.state !== "cancelled");
  function close(at?: number, _view?: unknown, accounts?: string[]) {
    setAction(null);
    if (query.has("item")) setQuery({}, { replace: true });
    if (at) {
      if (account && accounts?.some((key) => key !== account)) props.clearFilter?.();
      if (props.queue) {
        setQueueDay("");
        setQueueVersion((v) => v + 1);
        setDay(new Date(at));
      } else select(new Date(at));
      refresh();
    }
  }
  function remove(post: CalendarPost) {
    void cancel.run(
      () => social("/cancel", identify(post)),
      () => {
        refresh();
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
      <Alert error={cancel.error} />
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
        <Month {...{ day, setDay, select, posts, actions, details, detailsFor }} />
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
          account={account}
          trial={!!query.get("trial")}
          initial={initial}
          day={postingDay}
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
                      (needsAttention(p, +today) ? "bg-red-500/15" : p.platform === "instagram" ? "bg-fuchsia-500/15" : "bg-blue-500/15")
                    }
                  >
                    {p.platform === "instagram" ? "IG" : "FB"} {time(new Date(p.at))} · {p.trial ? "Trial · " : ""}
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
