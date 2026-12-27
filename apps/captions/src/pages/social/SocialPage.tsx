import { useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { CalendarDays, ChartNoAxesCombined, MessagesSquare, MessageSquareReply, FlaskConical, RefreshCw } from "lucide-react";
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
  ["calendar", "Calendar", CalendarDays],
  ["replies", "Auto replies", MessageSquareReply],
  ["audience", "Audience", MessagesSquare],
  ["trials", "Trial reels", FlaskConical],
  ["ads", "Ad results", ChartNoAxesCombined],
] as const;

export default function SocialPage() {
  const workspace = useWorkspace((s) => s.currentProjectId);
  return <Social key={workspace} />;
}

function Social() {
  const { tab } = useParams();
  const [query] = useSearchParams();
  const [selected, setSelected] = useState(query.get("account") ?? "");
  const [page, title] = tabs.find(([id]) => id === tab) ?? tabs[0];
  const editable = canChange(useMe(), "media");
  const showAgenda = useRef(false);
  const [day, setDay] = useState(() => {
    const at = Number(query.get("day"));
    return at && Number.isFinite(new Date(at).getTime()) ? new Date(at) : new Date();
  });
  const start = new Date(day.getFullYear(), day.getMonth(), 1);
  const from = +start - 7 * 86400000;
  const until = +new Date(day.getFullYear(), day.getMonth() + 1, 8);
  const path = "?tab=" + page + (page === "calendar" ? "&from=" + from + "&until=" + until : "");
  const { data: home, error, busy, refresh } = useReport<SocialHome>(path, page === "calendar" || page === "replies" ? 30000 : undefined);
  const accounts = home?.accounts.filter((a) => page !== "trials" || a.platform === "instagram") ?? [];
  const calendar = page === "calendar";
  const account =
    accounts.find((a) => a.key === selected)?.key ??
    ((!selected && accounts.find((a) => a.platform === "instagram" && a.handle === query.get("instagram"))?.key) ||
      (calendar ? "" : (accounts[0]?.key ?? "")));
  const props = home && { home, editable, account, refresh };
  return (
    <div className="flex min-h-dvh flex-col">
      <AppBar tool="Finals" to="/finals" trail="Social" />
      <main className="mx-auto w-full max-w-6xl space-y-5 px-4 py-5 sm:px-6">
        <nav aria-label="Social" className="flex flex-wrap gap-1 border-b">
          {tabs.map(([key, label, Icon]) => (
            <Link
              key={key}
              to={base + key}
              aria-current={key === page ? "page" : undefined}
              className={
                "flex shrink-0 items-center gap-1.5 border-b-2 px-2 py-2 text-xs font-medium sm:gap-2 sm:px-3 sm:py-2.5 sm:text-sm " +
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
          <h1 className="mr-auto w-full text-xl font-semibold sm:w-auto">{calendar ? "Social calendar" : title}</h1>
          {home && (
            <select
              aria-label="Account"
              value={account}
              onChange={(e) => setSelected(e.target.value)}
              className={input + " max-w-full flex-1 sm:w-auto sm:flex-none"}
            >
              {calendar && <option value="">All accounts</option>}
              {accounts.map((a) => (
                <option value={a.key} key={a.key}>
                  {destinationName(a)}
                </option>
              ))}
              {!accounts.length && !calendar && <option value="">No connected accounts</option>}
            </select>
          )}
          {(calendar || page === "replies") && (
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
        {home && !accounts.length && (
          <p className="rounded-lg border p-4 text-sm">
            {page === "trials" ? "Connect Instagram to compare trials. " : "Connect an Instagram account or Facebook Page for this workspace. "}
            {editable && (
              <Link className="underline" to="/settings/connectors">
                Social accounts
              </Link>
            )}
          </p>
        )}
        {props &&
          (calendar ? (
            <Calendar {...props} day={day} setDay={setDay} showAgenda={showAgenda} clearFilter={() => setSelected("")} />
          ) : page === "replies" ? (
            <Replies {...props} key={account} />
          ) : (
            account && <Reports {...props} key={page + account} page={page} />
          ))}
      </main>
    </div>
  );
}
