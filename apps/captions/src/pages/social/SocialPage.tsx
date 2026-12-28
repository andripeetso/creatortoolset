import { PostingEditor } from "./PostingTimes";
import { Insights } from "./Insights";
import type { WeeklySlot } from "@contracts/posting-times";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { RefreshCw } from "lucide-react";
import type { SocialHome } from "@contracts/social";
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
  return <Social key={workspace} />;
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
  const clock = publisherClock(zone);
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
  if (page === "calendar") {
    const from = Date.UTC(day.getFullYear(), day.getMonth(), -7);
    const until = Date.UTC(day.getFullYear(), day.getMonth() + 1, 9);
    path += "&from=" + from + "&until=" + until;
  }
  const {
    data: home,
    checked,
    error,
    busy,
    refresh,
  } = useReport<SocialHome>(path, planning || page === "times" || page === "replies" ? 30000 : undefined);
  const grid = page === "calendar" && query.get("view") === "grid";
  const instagram = grid || page === "trials" || page === "insights";
  const accounts =
    home?.accounts.filter((a) => (instagram ? a.platform === "instagram" : planning || page === "times" || a.platform !== "youtube")) ?? [];
  const linkedTrial = page === "trials" && !!selected;
  const account =
    accounts.find((a) => a.key === selected)?.key ??
    ((!selected && accounts.find((a) => a.platform === "instagram" && a.handle === query.get("instagram"))?.key) ||
      ((planning && !grid) || linkedTrial ? "" : (accounts[0]?.key ?? "")));
  const platform = planning
    ? accounts.find((a) => (account ? a.key === account : a.platform === query.get("platform")))?.platform
    : undefined;

  const props = home && { home, editable, account, refresh };
  return (
    <ZoneContext.Provider value={zone}>
      <div className="flex min-h-dvh flex-col">
        <AppBar tool="Publisher" to="/scheduler" workspace />
        <main className="mx-auto w-full max-w-[1600px] min-w-0 space-y-4 px-3 pb-8 pt-2 sm:px-6 lg:px-9">
          <nav aria-label="Publisher" className="flex overflow-x-auto border-b">
            {tabs.map(([key, label]) =>
              key === "times" ? null : (
                <Link
                  key={key}
                  to={base + key}
                  aria-current={key === (page === "times" ? "calendar" : page) ? "page" : undefined}
                  className={
                    "flex shrink-0 whitespace-nowrap justify-center items-center gap-1.5 border-b-2 px-3 py-3 text-sm font-medium sm:px-4 " +
                    (key === (page === "times" ? "calendar" : page)
                      ? "border-violet-500 text-violet-600 dark:text-violet-400"
                      : "border-transparent text-muted-foreground hover:text-foreground")
                  }
                >
                  {label}
                </Link>
              ),
            )}
          </nav>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className={page === "calendar" ? "sr-only" : "mr-auto text-xl font-semibold"}>{title}</h1>
            {!!accounts.length && (
              <Channels accounts={accounts} account={account} platform={platform} planning={planning && !grid} choose={setSelected} />
            )}
            {planning && (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Button asChild variant="ghost" size="sm">
                  <Link to={base + "times" + (account ? "?account=" + encodeURIComponent(account) : "")}>Posting times</Link>
                </Button>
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
              <Button variant="outline" size="icon-sm" className="shrink-0" aria-label="Refresh" disabled={busy} onClick={refresh}>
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
          {home && linkedTrial && !account && accounts.length > 0 && (
            <p role="status" className={muted}>
              This trial’s Instagram account is no longer connected.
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
          {props &&
            (planning ? (
              <Calendar
                key={page + zone}
                platform={grid ? undefined : platform}
                schedules={home?.schedules}
                queue={page === "queue"}
                checked={checked}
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
