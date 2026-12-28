import { useClock, zoneName } from "./PublisherClock";
import { PlatformMark } from "./PlatformMark";
import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown, CircleAlert, CircleCheck, Clock3, ExternalLink, Search } from "lucide-react";
import { destinationName, type CalendarPost } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { dayKey, needsAttention, postsByDay, status, thumb } from "./planning";
import { input, muted } from "./shared";

type Props = {
  posts: CalendarPost[];
  details: (post: CalendarPost) => ReactNode;
  actions: ReactNode;
  older?: () => void;
  loading?: boolean;
  day: string;
  setDay: (key: string) => void;
};
export function Queue({ posts, details, actions, day, setDay, older, loading }: Props) {
  const clock = useClock();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("All");
  const [expanded, setExpanded] = useState("");
  const [limit, setLimit] = useState(40);
  const now = Date.now();
  const week = Array.from({ length: 7 }, (_, i) => {
    const date = clock.day(now);
    date.setDate(date.getDate() + i);
    return dayKey(date);
  });
  const needle = search.trim().toLowerCase();
  const matches = (p: CalendarPost) =>
    !needle || [p.title, p.label, p.handle, p.caption, p.platform].some((s) => s.toLowerCase().includes(needle));
  const checks: Record<string, (post: CalendarPost) => boolean> = {
    All: () => true,
    Upcoming: (p) => p.state === "scheduled" || p.state === "running",
    Published: (p) => p.state === "done",
    Trials: (p) => !!p.trial,
    "Needs attention": (p) => needsAttention(p, now),
  };

  const days = useMemo(() => postsByDay(posts, clock.key), [posts, clock]);
  const activeDay = week.includes(day) ? day : "";
  const matching = (activeDay ? (days.get(activeDay) ?? []) : posts).filter(matches);
  const visible = matching.filter(checks[filter]!);
  const sections: [string, CalendarPost[]][] = [
    ["Needs attention", visible.filter((p) => needsAttention(p, now)).reverse()],
    ["Up next", visible.filter((p) => !needsAttention(p, now) && p.state !== "done")],
    ["Published", visible.filter((p) => p.state === "done" && !needsAttention(p, now)).reverse()],
  ];
  return (
    <section className="min-w-0 space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <label className="relative mr-auto min-w-0 flex-1 basis-full sm:basis-52 sm:max-w-sm">
          <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
          <input
            type="search"
            aria-label="Search posts"
            placeholder="Search posts"
            className={input + " pl-9"}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              if (e.target.value.trim()) older?.();
            }}
          />
        </label>
        <div className="flex gap-2">{actions}</div>
      </div>
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Next 7 days</span>
          <span>{zoneName(clock.zone)}</span>
        </div>
        <div className="grid grid-cols-7 divide-x overflow-hidden rounded-xl border bg-card">
          {week.map((key, i) => {
            const date = new Date(key + "T12:00");
            const events = (days.get(key) ?? []).filter((p) => matches(p) && checks[filter]!(p));
            const selected = activeDay === key;
            return (
              <button
                key={key}
                aria-pressed={selected}
                aria-label={date.toDateString() + ", " + events.length + " posts"}
                onClick={() => setDay(selected ? "" : key)}
                className={
                  "flex min-w-0 flex-col items-center gap-1 px-1 py-3 hover:bg-muted/60 sm:items-start sm:px-2 lg:px-4 " +
                  (selected ? "bg-violet-500/10 ring-2 ring-inset ring-violet-500" : "")
                }
              >
                <span className={"text-xs font-medium " + (i ? "text-muted-foreground" : "text-violet-600 dark:text-violet-400")}>
                  {i ? date.toLocaleDateString(undefined, { weekday: "short" }) : "Today"}
                </span>
                <span className="text-lg font-semibold tabular-nums">{date.getDate()}</span>
                <span className="flex h-4 items-center gap-1">
                  {events.slice(0, 3).map((p) => (
                    <span
                      key={p.id}
                      className={
                        "size-1.5 rounded-full " +
                        (needsAttention(p, now) ? "bg-amber-500" : p.state === "done" ? "bg-emerald-500" : "bg-violet-500")
                      }
                    />
                  ))}
                  <span className="hidden text-xs text-muted-foreground md:inline">
                    {events.length ? events.length + (events.length === 1 ? " post" : " posts") : needle || filter !== "All" ? "—" : "Open"}
                  </span>
                  {events.length > 3 && <span className="text-xs md:hidden">+</span>}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {Object.entries(checks).map(([label, check]) => (
          <Button
            key={label}
            variant={filter === label ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={filter === label}
            onClick={() => {
              setFilter(label);
              setLimit(40);
            }}
          >
            {label}{" "}
            <span className="text-xs tabular-nums text-muted-foreground">
              {matching.filter(check).length}
              {older && !activeDay && !["Upcoming", "Needs attention"].includes(label) && "+"}
            </span>
          </Button>
        ))}
        {(activeDay || needle || filter !== "All") && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setDay("");
              setFilter("All");
              setSearch("");
              setLimit(40);
            }}
          >
            Clear filters
          </Button>
        )}
      </div>
      {loading && (
        <p role="status" className={muted}>
          Loading older posts…
        </p>
      )}
      {!loading && !visible.length && (
        <p className={"rounded-xl border border-dashed py-12 text-center " + muted}>{posts.length ? "No matching posts" : "No posts"}</p>
      )}
      {sections.map(
        ([label, rows]) =>
          rows.length > 0 && (
            <section key={label} className="space-y-2">
              <h2 className="text-sm font-semibold">
                {label} <span className="font-normal text-muted-foreground">{rows.length}</span>
              </h2>
              <div className="divide-y overflow-hidden rounded-xl border bg-card">
                {rows.slice(0, limit).map((p) => {
                  const date = clock.day(p.at);
                  const open = expanded === p.id;
                  const warning = needsAttention(p, now);
                  const Icon = warning ? CircleAlert : p.state === "done" ? CircleCheck : Clock3;
                  return (
                    <article key={p.id}>
                      <div className="flex items-center hover:bg-muted/40">
                        <button
                          aria-expanded={open}
                          className="flex min-w-0 flex-1 items-center gap-3 p-3 text-left sm:gap-5 sm:px-5"
                          onClick={() => setExpanded(open ? "" : p.id)}
                        >
                          <span className="hidden w-24 shrink-0 text-xs text-muted-foreground sm:block">
                            {date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}
                            <span className="block text-base font-semibold tabular-nums text-foreground">{clock.time(p.at)}</span>
                          </span>
                          {!open && (
                            <img
                              alt=""
                              loading="lazy"
                              className="h-20 w-14 shrink-0 rounded-md bg-muted object-cover"
                              src={thumb(p.versionId)}
                            />
                          )}
                          <span className="min-w-0 flex-1 space-y-1 text-sm">
                            <span className="block text-xs text-muted-foreground sm:hidden">
                              {date.toLocaleDateString()} · {clock.time(p.at)}
                            </span>
                            <span className="block truncate font-semibold">{p.label.replace(/\.(mov|mp4|m4v)$/i, "") || p.title}</span>
                            <span className="block truncate text-xs text-muted-foreground">
                              <PlatformMark platform={p.platform} className="mr-1 inline size-4 align-text-bottom" />
                              {destinationName(p)} · {p.title}
                            </span>
                            <span className="flex flex-wrap items-center gap-2 text-xs">
                              {p.trial && (
                                <span className="inline-flex items-center gap-1 font-medium text-violet-700 dark:text-violet-300">
                                  {p.trial === "manual" ? "Manual trial" : "Automatic trial"}
                                </span>
                              )}
                              <span
                                className={
                                  "inline-flex items-center gap-1 " +
                                  (warning
                                    ? "text-amber-700 dark:text-amber-400"
                                    : p.state === "done"
                                      ? "text-emerald-700 dark:text-emerald-400"
                                      : "text-muted-foreground")
                                }
                              >
                                <Icon size={13} />
                                {warning && p.state === "scheduled" ? "Overdue" : status[p.state]}
                              </span>
                            </span>
                          </span>
                          {p.state === "done" && p.error ? (
                            <span className="max-w-[35%] break-words text-xs text-amber-700 dark:text-amber-400">{p.error}</span>
                          ) : (
                            <span className="hidden w-[35%] text-sm text-muted-foreground lg:line-clamp-2">{p.caption}</span>
                          )}
                          <ChevronDown size={16} className={open ? "rotate-180" : ""} />
                        </button>
                        {p.url && (
                          <a
                            href={p.url}
                            aria-label={"View post " + p.label}
                            target="_blank"
                            rel="noreferrer"
                            className="mr-3 inline-flex items-center gap-1 p-2 text-sm hover:underline"
                          >
                            <ExternalLink size={16} />
                            <span className="hidden sm:inline">View post</span>
                          </a>
                        )}
                      </div>
                      {open && <div className="border-t bg-muted/20 px-4 pb-4 sm:px-6">{details(p)}</div>}
                    </article>
                  );
                })}
              </div>
              {rows.length > limit && (
                <Button variant="outline" onClick={() => setLimit(limit + 40)}>
                  Show more
                </Button>
              )}
            </section>
          ),
      )}
      {older && !loading && (
        <Button variant="outline" onClick={older}>
          Load older posts
        </Button>
      )}
    </section>
  );
}
