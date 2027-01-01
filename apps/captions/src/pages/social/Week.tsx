import { TrialRelease } from "./TrialRelease";
import { CalendarArt, TrialBadge } from "./CalendarArt";
import { useClock, localZone, publisherClock, zoneName } from "./PublisherClock";
import { useState, type DragEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { ChevronLeft, ChevronRight, Clock3, Plus } from "lucide-react";
import { occupiedMinutes, slotsBetween, type PostingTimes } from "@contracts/posting-times";
import { destinationName, type CalendarPost } from "@contracts/social";
import type { PublishAccount } from "@contracts/publish";
import { Button } from "@/components/ui/button";
import { dayKey, needsAttention, postsByDay, status, calendarKind, calendarSource, trialDetails } from "./planning";
import { muted } from "./shared";

export const network = (name: string) => (name === "instagram" ? "IG" : name === "facebook" ? "FB" : "YT");
const shift = (date: Date, offset: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
const slotKey = (account: string, at: number) => account + "/" + at;

export function weekOf(day: Date) {
  const first = shift(day, -((day.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => shift(first, i));
}

// A day drop keeps wall-clock time. A slot drop uses its exact instant, even in a repeated hour.
export function dropTime(post: CalendarPost, date: Date, at?: number, clock = publisherClock(localZone)) {
  if (at !== undefined) return at;
  if (clock.key(post.at) === dayKey(date)) return post.at;
  const moved = clock.instant(dayKey(date) + "T" + clock.time(post.at));
  return Number.isFinite(moved) ? moved + (post.at % 60000) : null;
}

type Slot = { account: PublishAccount; at: number };
type Props = {
  day: Date;
  setDay: (date: Date) => void;
  posts: CalendarPost[];
  accounts: PublishAccount[];
  schedules: PostingTimes[];
  editable: boolean;
  disabled: boolean;
  actions: ReactNode;
  onSelect: (post: CalendarPost) => void;
  onNew: (day: Date, slot?: Slot) => void;
  onMove: (post: CalendarPost, at: number | null) => void;
};

export function Week({ day, setDay, posts, accounts, schedules, editable, disabled, actions, onSelect, onNew, onMove }: Props) {
  const clock = useClock();
  const { when } = clock;
  const days = weekOf(day);
  const from = clock.start(dayKey(days[0]!));
  const until = clock.start(dayKey(shift(days[6]!, 1)));
  const now = Date.now();
  const byDay = postsByDay(
    posts.filter((p) => p.at >= from && p.at < until),
    clock.key,
  );
  const open = new Map<string, Slot[]>();
  for (const schedule of schedules) {
    const account = accounts.find((a) => a.key === schedule.account);
    if (!account) continue;
    const occupied = occupiedMinutes(posts, account.key);
    for (const at of slotsBetween(schedule, Math.max(from, now + 1), until)) {
      if (occupied.has(Math.floor(at / 60000))) continue;
      const key = clock.key(at);
      if (!open.has(key)) open.set(key, []);
      open.get(key)!.push({ at, account });
    }
  }

  const [drag, setDrag] = useState<CalendarPost | null>(null);
  const [hover, setHover] = useState("");
  function clear() {
    setHover("");
    setDrag(null);
  }
  function target(date: Date, slot?: Slot) {
    const key = slot ? slotKey(slot.account.key, slot.at) : dayKey(date);
    const allowed = editable && !disabled && drag && (!slot || slot.account.key === drag.account);
    return {
      onDragOver(e: DragEvent) {
        if (!drag) return;
        e.stopPropagation();
        if (!allowed) {
          setHover("");
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setHover(key);
      },
      onDrop(e: DragEvent) {
        if (!drag) return;
        e.preventDefault();
        e.stopPropagation();
        clear();
        if (allowed) onMove(drag, dropTime(drag, date, slot?.at, clock));
      },
    };
  }
  const format = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
  return (
    <section className="[container-type:inline-size] min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-1">
        <Button variant="outline" size="sm" disabled={disabled} onClick={() => setDay(clock.day(now))}>
          Today
        </Button>
        <Button variant="ghost" size="icon-sm" disabled={disabled} aria-label="Previous week" onClick={() => setDay(shift(day, -7))}>
          <ChevronLeft />
        </Button>
        <Button variant="ghost" size="icon-sm" disabled={disabled} aria-label="Next week" onClick={() => setDay(shift(day, 7))}>
          <ChevronRight />
        </Button>
        <h2 className="text-xs font-semibold sm:text-base">{format.formatRange(days[0]!, days[6]!)}</h2>
        <div className="ml-auto flex gap-2 max-sm:mt-1 max-sm:w-full">{actions}</div>
      </div>
      <div className="grid grid-cols-7 gap-1 [@container(min-width:980px)]:hidden" role="group" aria-label="Day of week">
        {days.map((date) => {
          const key = dayKey(date);
          const entries = byDay.get(key) ?? [];
          const selected = dayKey(day) === key;
          return (
            <button
              key={key}
              type="button"
              disabled={disabled}
              aria-pressed={selected}
              aria-current={key === clock.key(now) ? "date" : undefined}
              aria-label={date.toDateString() + ", " + entries.length + " posts"}
              onClick={() => setDay(date)}
              className={"rounded-lg py-2 text-xs " + (selected ? "bg-violet-700 text-white" : "hover:bg-muted")}
            >
              {date.toLocaleString(undefined, { weekday: "short" })}
              <span className="block text-base font-semibold">{date.getDate()}</span>
              <span className="block h-4">
                {entries.some((p) => needsAttention(p, now)) ? "! " : ""}
                {entries.length || ""}
              </span>
            </button>
          );
        })}
      </div>
      <div className="grid grid-cols-1 divide-x rounded-xl border bg-card [@container(min-width:980px)]:grid-cols-7">
        {days.map((date) => {
          const key = dayKey(date);
          const today = key === clock.key(now);
          const future = clock.start(dayKey(shift(date, 1))) > now;
          const rows = [...(byDay.get(key) ?? []), ...(open.get(key) ?? [])].sort((a, b) => a.at - b.at);
          return (
            <section
              key={key}
              aria-label={date.toDateString()}
              {...target(date)}
              className={
                "min-w-0 space-y-2 p-2 [@container(min-width:980px)]:min-h-72 " +
                (key === dayKey(day) ? "" : "hidden [@container(min-width:980px)]:block ") +
                (hover === key ? "bg-violet-500/10 ring-2 ring-inset ring-violet-500" : today ? "bg-violet-500/5" : "")
              }
            >
              <div className="flex items-center justify-between border-b pb-2">
                <h3 className="flex items-center gap-2 text-sm">
                  <span
                    className={"grid size-7 place-items-center rounded-full font-semibold " + (today ? "bg-violet-600 text-white" : "")}
                  >
                    {date.getDate()}
                  </span>
                  {date.toLocaleString(undefined, { weekday: "short" })}
                </h3>
                {editable && future && (
                  <Button
                    size="icon-xs"
                    className="size-10 [@container(min-width:980px)]:size-7"
                    variant="ghost"
                    disabled={disabled}
                    aria-label={"New post on " + date.toDateString()}
                    onClick={() => onNew(date)}
                  >
                    <Plus />
                  </Button>
                )}
              </div>
              {rows.map((row) => {
                const at = clock.time(row.at);
                if (!("id" in row)) {
                  const slot = slotKey(row.account.key, row.at);
                  return (
                    <button
                      key={slot}
                      {...target(date, row)}
                      disabled={!editable || disabled}
                      aria-label={"Open slot · " + when(row.at) + " · " + destinationName(row.account)}
                      className={
                        "block w-full space-y-1 rounded-lg border border-dashed p-2 text-left text-xs text-muted-foreground enabled:hover:border-violet-500 enabled:hover:text-violet-600 " +
                        (hover === slot
                          ? "bg-violet-500/10 ring-2 ring-violet-500 "
                          : drag && drag.account !== row.account.key
                            ? "opacity-40"
                            : "")
                      }
                      onClick={() => onNew(date, row)}
                    >
                      <span className="flex items-center gap-1 font-medium tabular-nums">
                        <Clock3 size={13} />
                        {at} · Open
                      </span>
                      <span className="block truncate">
                        {network(row.account.platform)} · @{row.account.handle}
                      </span>
                    </button>
                  );
                }
                const movable = editable && !disabled && row.state === "scheduled" && !!row.revision;
                const warning = needsAttention(row, now);
                return (
                  <button
                    key={row.id}
                    title={row.trialStatus ? trialDetails(row).join(" · ") : undefined}
                    draggable={movable}
                    disabled={disabled}
                    aria-label={[row.label, when(row.at), destinationName(row), calendarKind(row), ...trialDetails(row), calendarSource(row), status[row.state]]
                      .filter(Boolean)
                      .join(" · ")}
                    onDragStart={(e) => {
                      if (!movable) {
                        e.preventDefault();
                        return;
                      }
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", row.label);
                      setDrag(row);
                    }}
                    onDragEnd={clear}
                    onClick={() => onSelect(row)}
                    className={
                      "flex w-full items-center overflow-hidden [@container(min-width:980px)]:block rounded-lg border bg-card text-left shadow-sm hover:border-violet-500 focus-visible:ring-2 focus-visible:ring-violet-500 " +
                      (movable ? "cursor-grab active:cursor-grabbing " : "") +
                      (drag?.id === row.id ? "opacity-40" : "")
                    }
                  >
                    <span className="relative block w-20 shrink-0 aspect-[3/4] bg-muted [@container(min-width:980px)]:aspect-[4/3] [@container(min-width:980px)]:w-full">
                      <CalendarArt post={row} className="absolute inset-0" />
                      <span className="absolute left-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 text-xs font-medium tabular-nums text-white">
                        {at}
                      </span>
                      {(row.trialStatus?.released === undefined || row.instagram?.kind === "Likely trial") && calendarKind(row) && (
                        <span className="absolute bottom-1.5 left-1.5">
                          {calendarKind(row) === "Trial" ? <TrialBadge /> : (
                            <span className="block rounded bg-black/75 px-1.5 py-0.5 text-xs font-medium text-white">{calendarKind(row)}</span>
                          )}
                        </span>
                      )}
                    </span>
                    <span className="block min-w-0 flex-1 space-y-1 p-2 text-sm [@container(min-width:980px)]:text-xs">
                      <span className="line-clamp-2 break-words font-semibold">
                        {row.label.replace(/\.(mp4|mov|m4v)$/i, "") || row.title}
                      </span>
                      {row.trialStatus && <TrialRelease post={row} />}
                      <span className="block truncate text-muted-foreground">
                        {network(row.platform)} · @{row.handle}
                      </span>
                      <span
                        className={
                          "block " +
                          (warning
                            ? "text-amber-700 dark:text-amber-400"
                            : row.state === "done"
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-muted-foreground")
                        }
                      >
                        {warning ? "Needs attention" : status[row.state]}{(row.instagram || !!row.mobile) && " · " + calendarSource(row)}
                      </span>
                    </span>
                  </button>
                );
              })}
              {!rows.length && <p className="py-8 text-center text-xs text-muted-foreground">No posts</p>}
            </section>
          );
        })}
      </div>
      <div className={"flex flex-wrap items-center gap-3 " + muted}>
        {editable && (
          <>
            <Link to="/scheduler/times" className="underline">
              Posting times
            </Link>
            <span>
              Select a post for details.
              <span className="hidden [@container(min-width:980px)]:inline"> Drag to a day or open time to move it.</span>
            </span>
          </>
        )}
        <span className="ml-auto">{zoneName(clock.zone)}</span>
      </div>
    </section>
  );
}
