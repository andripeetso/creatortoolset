import { PostingEditor } from "./PostingTimes";
import { Insights } from "./Insights";
import type { WeeklySlot } from "@contracts/posting-times";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import {
  Clock3,
  Lightbulb,
  ListVideo,
  CalendarDays,
  ChartNoAxesCombined,
  MessagesSquare,
  MessageSquareReply,
  FlaskConical,
  RefreshCw,
} from "lucide-react";
import { destinationName, type SocialHome } from "@contracts/social";
import { AppBar } from "@/components/AppBar";
import { Button } from "@/components/ui/button";
import { canChange, useMe } from "@/lib/auth";
import { useWorkspace } from "@/lib/workspace";
import { Alert, base, input, muted, useReport } from "./shared";
import { Calendar } from "./Calendar";
import { Replies } from "./Replies";
import { Reports } from "./Reports";

const tabs = [
  ["queue", "Queue", ListVideo],
  ["calendar", "Calendar", CalendarDays],
  ["times", "Posting times", Clock3],
  ["insights", "Insights", Lightbulb],
  ["trials", "Trial reels", FlaskConical],
  ["replies", "Auto replies", MessageSquareReply],
  ["audience", "Audience", MessagesSquare],
  ["ads", "Ad results", ChartNoAxesCombined],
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
  function setSelected(key: string) {
    const next = new URLSearchParams(query);
    next.delete("instagram");
    next.delete("piece");
    if (key) next.set("account", key);
    else next.delete("account");
    setQuery(next, { replace: true });
  }
  const [page, title] = tabs.find(([id]) => id === tab) ?? tabs[0];
  const editable = canChange(useMe(), "media");
  const showAgenda = useRef(false);
  const [day, setDay] = useState(() => {
    const at = Number(query.get("day"));
    return at && Number.isFinite(new Date(at).getTime()) ? new Date(at) : new Date();
  });
  const linkedDay = query.get("day");
  useEffect(() => {
    if (linkedDay && Number.isFinite(+new Date(Number(linkedDay)))) setDay(new Date(Number(linkedDay)));
  }, [linkedDay]);
  const planning = page === "calendar" || page === "queue";
  let path = "?tab=" + page;
  if (page === "calendar") {
    const from = +new Date(day.getFullYear(), day.getMonth(), -6);
    const until = +new Date(day.getFullYear(), day.getMonth() + 1, 8);
    path += "&from=" + from + "&until=" + until;
  }
  const { data: home, checked, error, busy, refresh } = useReport<SocialHome>(path, planning || page === "replies" ? 30000 : undefined);
  const instagram = page === "trials" || page === "insights";
  const accounts =
    home?.accounts.filter((a) => (instagram ? a.platform === "instagram" : planning || page === "times" || a.platform !== "youtube")) ?? [];
  const linkedTrial = page === "trials" && !!selected;
  const account =
    accounts.find((a) => a.key === selected)?.key ??
    ((!selected && accounts.find((a) => a.platform === "instagram" && a.handle === query.get("instagram"))?.key) ||
      (planning || linkedTrial ? "" : (accounts[0]?.key ?? "")));
  const props = home && { home, editable, account, refresh };
  return (
    <div className="flex min-h-dvh flex-col">
      <AppBar tool="Scheduler" to="/scheduler" workspace />
      <main className="mx-auto w-full max-w-7xl min-w-0 space-y-5 px-4 py-5 sm:px-6">
        <nav aria-label="Scheduler" className="grid grid-cols-2 gap-1 border-b min-[440px]:grid-cols-4 lg:flex lg:flex-wrap">
          {tabs.map(([key, label, Icon]) => (
            <Link
              key={key}
              to={
                base +
                key +
                (account && ((key !== "trials" && key !== "insights") || accounts.some((a) => a.key === account && a.platform === "instagram"))
                  ? "?account=" + encodeURIComponent(account)
                  : "")
              }
              aria-current={key === page ? "page" : undefined}
              className={
                "flex shrink-0 justify-center items-center gap-1.5 border-b-2 px-2 py-2 text-xs font-medium sm:gap-2 sm:px-3 sm:py-2.5 sm:text-sm " +
                (key === page
                  ? "border-violet-500 text-violet-600 dark:text-violet-400"
                  : "border-transparent text-muted-foreground hover:text-foreground")
              }
            >
              <Icon size={16} />
              {label}
            </Link>
          ))}
        </nav>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="mr-auto text-xl font-semibold">{title}</h1>
          {home && (
            <select
              aria-label="Account"
              value={account}
              onChange={(e) => setSelected(e.target.value)}
              className={input + " max-w-full flex-1 sm:w-auto sm:flex-none sm:max-w-md"}
            >
              {linkedTrial && !account && accounts.length > 0 && <option value="">Choose Instagram account</option>}
              {planning && <option value="">All accounts</option>}
              {accounts.map((a) => (
                <option value={a.key} key={a.key}>
                  {destinationName(a)}
                </option>
              ))}
              {!accounts.length && !planning && <option value="">No connected accounts</option>}
            </select>
          )}
          {(planning || page === "times" || page === "replies") && (
            <Button variant="outline" size="icon" aria-label="Refresh" disabled={busy} onClick={refresh}>
              <RefreshCw />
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
        {!home && !error && <p className={muted}>Loading…</p>}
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
              key={page}
              schedules={home?.schedules}
              queue={page === "queue"}
              checked={checked}
              {...props}
              day={day}
              setDay={setDay}
              showAgenda={showAgenda}
              clearFilter={() => setSelected("")}
            />
          ) : page === "times" ? (
            account && (
              <PostingEditor
                {...props}
                key={account + JSON.stringify(home?.schedules?.find((s) => s.account === account)?.revision)}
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
  );
}
