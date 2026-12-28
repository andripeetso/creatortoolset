import { PostingDrafts, PostingEditor } from "./PostingTimes";
import { Insights } from "./Insights";
import type { WeeklySlot } from "@contracts/posting-times";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { ChevronDown, RefreshCw } from "lucide-react";
import type { InstagramHistory, SocialHome } from "@contracts/social";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Channels } from "./Channels";
import { publisherClock, ZoneContext, ZonePicker, localZone } from "./PublisherClock";
import { validTimezone } from "@contracts/automations";
import { AppBar } from "@/components/AppBar";
import { Button } from "@/components/ui/button";
import { canChange, useMe } from "@/lib/auth";
import { useWorkspace } from "@/lib/workspace";
import { Alert, base, muted, useReport } from "./shared";
import { Calendar } from "./Calendar";
import { Replies } from "./Replies";
import { Reports } from "./Reports";

const tabs = [
  ["calendar", "Calendar"],
  ["queue", "Queue"],
  ["trials", "Trial reels"],
  ["replies", "Auto replies"],
  ["insights", "Insights"],
  ["audience", "Audience"],
  ["ads", "Ad results"],
  ["times", "Posting times"],
] as const;

export default function SocialPage() {
  const workspace = useWorkspace((s) => s.currentProjectId);
  return (
    <PostingDrafts key={workspace}>
      <Social />
    </PostingDrafts>
  );
}

function Social() {
  const { tab } = useParams();
  const [query, setQuery] = useSearchParams();
  const navigate = useNavigate();
  const [suggestion, suggest] = useState<{ account: string; slots: WeeklySlot[] }>();
  const selected = query.get("account") ?? "";
  function setSelected(key: string, platform = "") {
    const next = new URLSearchParams(query);
    next.delete("instagram");
    next.delete("piece");
    if (platform) next.set("platform", platform);
    else next.delete("platform");
    if (key) next.set("account", key);
    else next.delete("account");
    setQuery(next, { replace: true });
  }
  const [page, title] = tabs.find(([id]) => id === tab) ?? tabs[0];
  // Remember browsing scope separately from the sender for each task.
  const [locations, remember] = useState<Record<string, string>>({});
  useEffect(() => {
    const saved = new URLSearchParams();
    for (const key of ["account", "platform", "view"]) {
      const value = query.get(key);
      if (value) saved.set(key, value);
    }
    const suffix = saved.size ? "?" + saved : "";
    remember((old) => ((old[page] ?? "") === suffix ? old : { ...old, [page]: suffix }));
  }, [page, query]);
  const link = (key: string) => base + key + (locations[key] ?? "");
  const editable = canChange(useMe(), "media");
  const [zone, setZone] = useState(() => {
    let saved;
    try {
      saved = globalThis.localStorage?.getItem("publisher.zone");
    } catch {
      return localZone;
    }
    return saved && validTimezone(saved) ? saved : localZone;
  });
  const clock = useMemo(() => publisherClock(zone), [zone]);
  const [day, setDay] = useState(() => {
    const at = Number(query.get("day"));
    return at && Number.isFinite(new Date(at).getTime()) ? clock.day(at) : clock.day(Date.now());
  });
  const linkedDay = query.get("day");
  useEffect(() => {
    if (linkedDay && Number.isFinite(+new Date(Number(linkedDay)))) setDay(publisherClock(zone).day(Number(linkedDay)));
  }, [linkedDay, zone]);
  const planning = page === "calendar" || page === "queue";
  let path = "?tab=" + page;
  let historyPath: string | null = null;
  if (page === "calendar") {
    const from = Date.UTC(day.getFullYear(), day.getMonth(), -7);
    const until = Date.UTC(day.getFullYear(), day.getMonth() + 1, 9);
    path += "&from=" + from + "&until=" + until;
    if (from <= Date.now()) historyPath = "/calendar-history?from=" + from + "&until=" + until;
  }
  const {
    data: home,
    checked,
    partial,
    error,
    busy,
    refresh,
  } = useReport<SocialHome>(path, planning || page === "times" || page === "replies" ? 30000 : undefined, undefined, planning);
  const grid = page === "calendar" && query.get("view") === "grid";
  const instagram = grid || page === "trials" || page === "insights";
  const accounts =
    home?.accounts.filter((a) => (instagram ? a.platform === "instagram" : planning || page === "times" || a.platform !== "youtube")) ?? [];
  const needsProfile = page === "replies" || page === "times";
  const missing = !!selected && !home?.accounts.some((a) => a.key === selected);
  const account =
    accounts.find((a) => a.key === selected)?.key ??
    ((!selected && accounts.find((a) => a.platform === "instagram" && a.handle === query.get("instagram"))?.key) ||
      ((planning && !grid) || missing || (needsProfile && accounts.length > 1) ? "" : (accounts[0]?.key ?? "")));
  const platform = planning
    ? accounts.find((a) => (account ? a.key === account : a.platform === query.get("platform")))?.platform
    : undefined;

  const imported = useReport<InstagramHistory>(
    !grid && (!platform || platform === "instagram") && accounts.some(a => a.platform === "instagram") ? historyPath : null,
    5 * 60000,
  );
  const destination = (key: string) =>
    key === "times" && planning && account ? base + "times?account=" + encodeURIComponent(account) : link(key);
  const props = home && { home, editable, account, refresh };
  return (
    <ZoneContext.Provider value={zone}>
      <div className="flex min-h-dvh flex-col">
        <AppBar tool="Publisher" to="/scheduler" workspace />
        <main className="mx-auto w-full max-w-[1600px] min-w-0 space-y-4 px-3 pb-8 pt-2 sm:px-6 lg:px-9">
          <nav aria-label="Publisher" className="flex items-center border-b">
            {tabs.map(([key, label]) => (
              <Link
                key={key}
                to={destination(key)}
                aria-current={key === page ? "page" : undefined}
                className={
                  (key === "calendar" || key === "queue" ? "flex " : "hidden md:flex ") +
                  "shrink-0 whitespace-nowrap justify-center items-center gap-1.5 border-b-2 px-3 py-3 text-sm font-medium md:px-2 lg:px-4 " +
                  (key === page
                    ? "border-violet-500 text-violet-600 dark:text-violet-400"
                    : "border-transparent text-muted-foreground hover:text-foreground")
                }
              >
                {label}
              </Link>
            ))}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" className="ml-auto h-11 min-w-0 md:hidden">
                  {planning ? "More" : title}
                  <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {tabs.slice(2).map(([key, label]) => (
                  <DropdownMenuItem asChild key={key} className="min-h-11">
                    <Link to={destination(key)} aria-current={key === page ? "page" : undefined}>
                      {label}
                    </Link>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </nav>
          <div className={planning ? "flex min-w-0 items-center gap-2 [&>button:first-of-type]:shrink [&>span]:min-w-0" : "flex flex-wrap items-center gap-2"}>
            <h1 className={planning ? "sr-only" : "mr-auto text-xl font-semibold"}>{title}</h1>
            {!!accounts.length && (
              <Channels
                purpose={page === "replies" ? "Reply from" : page === "times" ? "Posting times for" : undefined}
                accounts={accounts}
                account={account}
                platform={platform}
                planning={planning && !grid}
                choose={setSelected}
              />
            )}
            {planning && (
              <div className="ml-auto flex shrink-0 items-center gap-2 max-sm:[&_button]:h-10 max-[370px]:[&_button>span]:hidden max-[370px]:[&_button>svg:last-child]:hidden max-[370px]:[&_button]:size-10">
                <ZonePicker
                  value={zone}
                  onChange={(value) => {
                    try {
                      globalThis.localStorage?.setItem("publisher.zone", value);
                    } catch {
                      /* Apply for this session when storage is unavailable. */
                    }
                    if (day.toDateString() === clock.day(Date.now()).toDateString()) setDay(publisherClock(value).day(Date.now()));
                    setZone(value);
                  }}
                />
              </div>
            )}
            {(planning || page === "times" || page === "replies") && (
              <Button variant="outline" size="icon-sm" className="shrink-0 max-sm:size-10" aria-label="Refresh" disabled={busy} onClick={() => { refresh(); imported.refresh(); }}>
                <RefreshCw className={busy ? "animate-spin" : ""} />
              </Button>
            )}
          </div>
          {error && (
            <div className="flex items-center gap-2">
              <Alert error={error} />
              <Button variant="outline" size="sm" onClick={refresh} disabled={busy}>
                Retry
              </Button>
            </div>
          )}
          {!home && !error && (
            <div role="status" className="animate-pulse rounded-xl border bg-muted/40 p-8 text-center text-sm text-muted-foreground">
              Loading {title.toLowerCase()}…
            </div>
          )}
          {home && accounts.length > 0 && !account && (missing || needsProfile) && (
            <p role="status" className={muted}>
              {missing ? "This profile is no longer connected. " : ""}
              {planning && !grid
                ? "Showing all available profiles."
                : page === "replies"
                  ? "Choose the profile that will send private replies."
                  : "Choose a profile to continue."}
            </p>
          )}
          {home && !accounts.length && (
            <p className="rounded-lg border p-4 text-sm">
              {instagram
                ? "Connect Instagram to see results. "
                : planning || page === "times"
                  ? "Connect Instagram, a Facebook Page or YouTube for this workspace. "
                  : "Connect an Instagram account or Facebook Page for this workspace. "}
              {editable && (
                <Link className="underline" to="/settings/connectors">
                  Social accounts
                </Link>
              )}
            </p>
          )}
          {imported.busy && !imported.data && <p role="status" className={muted}>Loading Instagram history…</p>}
          {(imported.error || !!imported.data?.warnings?.length) && (
            <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
              {imported.error || imported.data?.warnings.join(" ")}
              <Button size="sm" variant="outline" disabled={imported.busy} onClick={imported.refresh}>Retry history</Button>
            </div>
          )}
          {props &&
            (!needsProfile || account || !accounts.length) &&
            (planning ? (
              <Calendar
                key={page + zone}
                platform={grid ? undefined : platform}
                schedules={home?.schedules}
                queue={page === "queue"}
                checked={checked}
                loadingRange={partial || (imported.busy && !imported.data)}
                imported={imported.data?.posts}
                refreshHistory={imported.refresh}
                {...props}
                day={day}
                setDay={setDay}
                clearFilter={() => setSelected("")}
              />
            ) : page === "times" ? (
              account && (
                <PostingEditor
                  {...props}
                  key={account}
                  suggestion={suggestion?.account === account ? suggestion.slots : undefined}
                  clear={() => suggest(undefined)}
                />
              )
            ) : page === "insights" ? (
              account && (
                <Insights
                  {...props}
                  key={account}
                  suggestTimes={
                    editable
                      ? (slots) => {
                          suggest({ account, slots });
                          navigate(base + "times?account=" + encodeURIComponent(account));
                        }
                      : undefined
                  }
                />
              )
            ) : page === "replies" ? (
              <Replies {...props} key={account} />
            ) : (
              account && <Reports {...props} key={page + account + query.get("piece")} page={page} initialPiece={query.get("piece")} />
            ))}
        </main>
      </div>
    </ZoneContext.Provider>
  );
}
