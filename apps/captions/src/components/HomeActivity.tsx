import { useCachedLoad } from "@/lib/local-cache";
import { useState } from "react";
import { toast } from "sonner";
import { Link, useNavigate } from "react-router";
import { CircleAlert, Eye, Hourglass, Inbox, KeyRound, Loader2, MessageSquare, Monitor, Pause, X, type LucideIcon } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { canChange, canUse, useMe, type Me } from "@/lib/auth";
import type { EditSummary } from "@contracts/editor";
import type { ActivityChoice, ActivityRow } from "@contracts/activity";
import { listEdits } from "@/lib/editor";
import { byProject } from "@/lib/by-project";
import { openInWorkspace } from "@/lib/page-workspace";
import { PROJECT_COLORS, projectColor, useWorkspace } from "@/lib/workspace";
import { assetTitle, listReviewAssets, reviewApi, waitsOnYou, type ReviewAsset } from "@/lib/review";
import { undoable } from "@/lib/undo";
import { useSessionSummaries, type SessionSummary } from "@/lib/workshop-summary";
import { ownMacLine } from "@/lib/wording";
import { hasThisMac, useThisMac } from "@/components/settings/ThisMacSection";
import { stopScreenExport, useScreenExport, type ScreenExportJob } from "@/lib/screen-export-jobs";

export interface TodoRow {
  key: string;
  to: string;
  text: string;
  icon: "review" | "failed" | "key";
  /** the Review video behind a review row: the row can be cleared */
  asset?: string;
  /** what can be done about it (a failed edit: Retry) */
  choices?: ActivityChoice[];
}

/** An edit whose last step failed (not one the person stopped), needs a key, or waits for your go: it waits on you. */
export const editWaits = (e: EditSummary) => (e.last?.state === "failed" && !e.last.stopped) || e.last?.state === "needs_key" || e.waits === "go";

/** What waits on you, from the lists the Home page already reads: videos to review, and edits whose last step failed
 *  or needs a key. Pure, so the rows can be tested without a server. */
export function todoRows(edits: EditSummary[], assets: ReviewAsset[], canRetryEdit = true): TodoRow[] {
  const review = assets
    .filter(waitsOnYou)
    .map((a): TodoRow => ({ key: `r:${a.id}`, to: `/review/${a.id}`, text: `${assetTitle(a.name)}: needs review`, icon: "review", asset: a.id }));
  const edit = edits
    .filter(editWaits)
    .map((e): TodoRow => {
      const needsKey = e.last?.state === "needs_key";
      const go = !needsKey && e.waits === "go" && e.last?.state !== "failed";
      const retry = !go && canRetryEdit && e.last?.id != null ? [{ label: "Retry", post: `/api/editor/${e.id}/jobs/${e.last.id}/retry` }] : undefined;
      return {
        key: `e:${e.id}`,
        to: `/editor/${e.id}`,
        text: needsKey ? `${e.name}: needs a key` : go ? `${e.name}: waits for your go` : `${e.name}: the last step failed`,
        icon: needsKey ? "key" : go ? "review" : "failed",
        ...(retry ? { choices: retry } : {}),
      };
    });
  return [...review, ...edit];
}

/** The list with these videos' status set (a cleared row: back to No status; a clear that failed: Needs review again). Pure. */
export function withStatus(assets: ReviewAsset[], ids: string[], status: "none" | "needs_review"): ReviewAsset[] {
  const these = new Set(ids);
  return assets.map((a) => (these.has(a.id) ? { ...a, approval: { status } } : a));
}

/** The two lists the Activity list and Home's badges count, from their saved copies (the same keys as Review's page), live. */
export function useTodoLists(me: Me | null) {
  const edits = useCachedLoad<EditSummary[]>(canUse(me, "editor") ? "/api/editor" : null, listEdits, { own: true });
  const assets = useCachedLoad<ReviewAsset[]>(canUse(me, "review") ? "/api/review" : null, listReviewAssets);
  // the edits list is every workspace's, each saying its own (EditorPage keeps them apart the same way)
  const ws = useWorkspace((s) => s.currentProjectId);
  return {
    edits: byProject(edits.data ?? [], ws).here,
    assets: assets.data ?? [],
    refresh: () => void Promise.all([edits.refresh(), assets.refresh()]).catch(() => {}),
    /**
     * "Not waiting on me": these videos go back to No status, so they leave the list and Home's badge on every device.
     * The saved copy is changed at once (a refresh could join a read already going and bring them back); a video the
     * server refused comes back. Undo puts the ones it took back to Needs review.
     */
    clear: async (ids: string[]) => {
      /** Sets the status here and on the server; answers the videos the server took. The others are shown as `else`. */
      const put = async (these: string[], status: "none" | "needs_review", otherwise: "none" | "needs_review") => {
        assets.set((prev) => prev && withStatus(prev, these, status));
        const done = await Promise.allSettled(these.map((id) => reviewApi(`/api/review/assets/${id}`).approve(status)));
        const failed = these.filter((_, i) => done[i].status === "rejected");
        if (failed.length) assets.set((prev) => prev && withStatus(prev, failed, otherwise));
        return these.filter((id) => !failed.includes(id));
      };
      const cleared = await put(ids, "none", "needs_review");
      if (!cleared.length) return;
      undoable("cleared", async () => {
        const back = await put(cleared, "needs_review", "none");
        if (back.length < cleared.length) throw new Error(`${cleared.length - back.length} could not be put back`);
      }, cleared.length);
    },
  };
}

const loadActivity = () =>
  fetch("/api/activity").then((r) => (r.ok ? (r.json() as Promise<ActivityRow[]>) : Promise.reject(new Error(`Request failed (${r.status})`))));

/** The topics of the tools whose work has a row (api/activity.ts): a change to one reads the rows again. */
const WORK_TOPICS = ["library", "editor", "exports", "instagram", "clips", "enhance", "review", "documents", "projects", "workshop"];

/** GET /api/activity: the app's own background work and the plug-ins' rows, live: read again when a tool with running
 *  work changes (lib/sync.ts), never on a timer, this window's own writes included (a stop pressed here ends a row).
 *  An upload's progress is read again when the list opens. */
export function useActivityRows(me: Me | null) {
  return useCachedLoad<ActivityRow[]>(me ? "/api/activity" : null, loadActivity, { topic: WORK_TOPICS, own: true });
}

/** A row's action button: server POST, link, or a local action (stopping an in-window screen export). */
export type LineChoice = ActivityChoice & { run?: () => void };

/** One line of the list. `reason`: why running work waits (a plan's limit), said once, in place of a spinner. */
export interface Line {
  key: string;
  to: string;
  title: string;
  detail: string;
  icon: "running" | "review" | "failed" | "key" | "reply" | "stuck" | "computer" | "waits";
  /** library work held for a computer (ActivityRow.mark): its reason is said in that row's own colour */
  mark?: ActivityRow["mark"];
  progress?: number;
  reason?: string;
  /** the Review video a row waits on: it can be cleared */
  asset?: string;
  /** what can be done about it (a key out of credit: Top up, …) */
  choices?: LineChoice[];
  /** the workspace an in-window job runs in, so the row names it and opens there */
  workspace?: string;
}

/**
 * The list's two parts. Running: the server's working rows, any in-window screen recording export, and Workshop replies
 * being written. Waiting on you: videos to review, edits that failed or need a key, Workshop replies you haven't read,
 * then the server's ready rows. A row with buttons is the menu bar's own (they start and stop things on the Mac): it is
 * left out here. `bridge`: in the Mac app, this Mac's own switch; a wait for computers that are all offline, this Mac
 * among them, is then the person's to switch on (wording.ts ownMacLine). Pure.
 */
export function activityLines(
  server: ActivityRow[],
  sessions: SessionSummary[],
  todo: TodoRow[],
  bridge?: Parameters<typeof ownMacLine>[1],
  screenExport?: ScreenExportJob | null,
): { running: Line[]; waiting: Line[] } {
  const rows = server
    .filter((r) => !r.actions?.length)
    .map((r) => {
      // appRows gives `devices` only to a wait whose computers are all offline
      const own = r.mark === "waits" && r.devices ? ownMacLine({ wait: "offline", devices: r.devices }, bridge) : null;
      return own ? { ...r, state: "ready" as const, mark: "computer" as const, reason: own.reason, href: own.href } : r;
    });
  const line = (r: ActivityRow, icon: Line["icon"]): Line => ({
    key: r.id,
    to: r.href,
    title: r.title,
    detail: r.detail,
    icon: r.mark ?? icon,
    ...(r.mark ? { mark: r.mark } : {}),
    ...(r.progress !== undefined ? { progress: r.progress } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.choices?.length ? { choices: r.choices } : {}),
  });
  const session = (s: SessionSummary, detail: string, icon: Line["icon"]): Line => ({ key: `s:${s.id}`, to: `/workshop/sessions/${s.id}`, title: s.title, detail, icon });
  const exportLine: Line[] = screenExport
    ? [{
        key: `screen-export:${screenExport.href}`,
        to: screenExport.href,
        title: screenExport.title,
        detail: `${screenExport.step} ${screenExport.pct}%`,
        icon: "running",
        progress: screenExport.pct / 100,
        ...(screenExport.workspace ? { workspace: screenExport.workspace } : {}),
        choices: [{ label: "Stop", run: stopScreenExport }],
      }]
    : [];
  return {
    running: [
      ...exportLine,
      ...rows.filter((r) => r.state === "working").map((r) => line(r, "running")),
      ...sessions.filter((s) => s.working).map((s) => session(s, "Content Workshop · writing a reply", "running")),
    ],
    waiting: [
      ...todo.map((t): Line => ({ key: t.key, to: t.to, title: t.text, detail: "", icon: t.icon, ...(t.asset ? { asset: t.asset } : {}), ...(t.choices?.length ? { choices: t.choices } : {}) })),
      ...sessions.filter((s) => s.ready && !s.working).map((s) => session(s, "Content Workshop · new reply", "reply")),
      ...rows.filter((r) => r.state === "ready").map((r) => line(r, "key")),
    ],
  };
}

/** What a Home tile says while work runs at its tool: the chip's words, its hover line, and whether it is moving. */
export interface Chip {
  text: string;
  title: string;
  moving: boolean;
}

/** Each server row's tile and its word, by the page it opens ("/editor/e1" → the AI Editor's tile); the first line that
 *  matches takes the row, so a longer page comes before the one it starts with. */
const TILE: [string, string, string][] = [
  ["/library", "/library", ""],
  ["/editor", "/editor", "editing"],
  ["/captions?view=projects", "/captions?view=projects", "captioning"],
  ["/captions", "/captions?view=projects", "exporting"],
  ["/instagram", "/instagram", "reading"],
  ["/clips", "/clips", "processing"],
  ["/enhance", "/enhance", "enhancing"],
  ["/review", "/review", "preparing"],
  ["/record", "/record", "exporting"],
  ["/documents", "/documents", "writing"],
  ["/workshop", "/workshop", "reading"],
];
const lineOf = (href: string) => TILE.find(([p]) => href === p || href.startsWith(`${p}/`) || href.startsWith(`${p}?`));

/**
 * Home's tiles, by their page: the Media Library says how far it is ("45%"), or when the plan's limit lets it carry on
 * ("until 5pm"); the other tools how many things run there and one word ("2 editing", "1 reading"), two kinds of work at
 * one tool "2 working"; the Workshop how many replies are being written. The hover lists what runs. Pure.
 */
export function runningByTile(
  server: ActivityRow[],
  writing: number,
  screenExport?: ScreenExportJob | null,
  currentWorkspace?: string | null,
): Record<string, Chip> {
  const sameWorkspace = !screenExport?.workspace || currentWorkspace === undefined || screenExport.workspace === currentWorkspace;
  const all = screenExport && sameWorkspace
    ? [...server, { id: `screen-export:${screenExport.href}`, title: screenExport.title, detail: `${screenExport.step} ${screenExport.pct}%`, state: "working" as const, href: screenExport.href, progress: screenExport.pct / 100 }]
    : server;
  const out: Record<string, Chip> = {};
  const counts: Record<string, number> = {};
  const count = (tile: string, n: number, verb: string, title: string, moving: boolean) => {
    const before = out[tile];
    counts[tile] = (counts[tile] ?? 0) + n;
    out[tile] = { text: `${counts[tile]} ${before ? "working" : verb}`, title: before ? `${before.title}\n${title}` : title, moving: moving || !!before?.moving };
  };
  if (writing) count("/workshop", writing, "writing", `${writing} writing`, true);
  for (const line of TILE) {
    const [, tile, verb] = line;
    // a row with buttons is the menu bar's own (a worker's Start), left out here as in the list
    // library work held for a computer is said in the list, never on the tile: the tile stays as it was
    const rows = all.filter((r) => r.state === "working" && !r.actions?.length && !r.mark && lineOf(r.href) === line);
    if (!rows.length) continue;
    const moving = rows.filter((r) => !r.reason);
    // the hover: what each thing is (the Media Library's one row says how far it is)
    const title = rows.map((r) => r.reason ?? (verb ? r.title : r.detail)).join("\n");
    if (verb) count(tile, rows.length, verb, title, moving.length > 0);
    else if (moving.length) {
      // the stage furthest behind: a folder still being taken in at 92% while its clips are prepared at 39% says 39%
      const far = Math.min(...moving.map((r) => r.progress ?? 1));
      out[tile] = { text: moving.some((r) => r.progress !== undefined) ? `${Math.round(far * 100)}%` : "working", title, moving: true };
    }
    else out[tile] = { text: until(rows[0].reason!), title, moving: false };
  }
  return out;
}

/** "…; it resets 5pm. They carry on…" → "until 5pm" (the plan's own words, contracts/plans.ts limitMessage). */
const until = (reason: string) => {
  const at = /resets ([^.;]+)/.exec(reason)?.[1];
  return at ? `until ${at}` : "waiting";
};

/** Home's running chips, from the same saved rows as the list. */
export function useRunning(me: Me | null): Record<string, Chip> {
  const server = useActivityRows(me).data ?? [];
  const writing = (useSessionSummaries() ?? []).filter((s) => s.working).length;
  const screenExport = useScreenExport((s) => s.job);
  const ws = useWorkspace((s) => s.currentProjectId);
  return runningByTile(server, canUse(me, "workshop") ? writing : 0, screenExport, ws);
}

/** Home's Activity list: an icon that turns while something runs and counts what waits on you, opening the two parts. */
export function HomeActivity() {
  const me = useMe();
  if (!me) return null;
  return <ActivityButton me={me} />;
}

const ICON: Record<Line["icon"], LucideIcon> = {
  running: Loader2, review: Eye, failed: CircleAlert, key: KeyRound, reply: MessageSquare, stuck: Hourglass, computer: Monitor, waits: Pause,
};
const TONE: Record<Line["icon"], string> = {
  running: "text-muted-foreground", review: "text-amber-500", failed: "text-red-500", key: "text-amber-400", reply: "text-emerald-500",
  stuck: "text-red-500", computer: "text-amber-400", waits: "text-muted-foreground",
};
/** A row's reason: red for work a computer has not taken, grey while it waits for a computer, amber for what needs you. */
const REASON_TONE = (mark?: Line["mark"]) =>
  mark === "stuck" ? "text-red-600 dark:text-red-400" : mark === "waits" ? "text-muted-foreground" : "text-amber-700 dark:text-amber-300";

function ActivityButton({ me }: { me: Me }) {
  const { edits, assets, refresh, clear } = useTodoLists(me);
  const server = useActivityRows(me);
  const sessions = useSessionSummaries() ?? [];
  const screenExport = useScreenExport((s) => s.job);
  const [open, setOpen] = useState(false);
  // this Mac's switch, read while the list is open (its last answer is kept for the badge)
  const bridge = useThisMac(open && hasThisMac());
  const { running, waiting } = activityLines(server.data ?? [], canUse(me, "workshop") ? sessions : [], todoRows(edits, assets, canChange(me, "editor")), bridge, screenExport);
  const moving = running.some((l) => !l.reason);
  const label = ["Activity", running.length && `${running.length} running`, waiting.length && `${waiting.length} waiting on you`].filter(Boolean).join(", ");
  const actChoice = me.viewOnly
    ? undefined
    : (c: LineChoice) => {
        if (c.run) return c.run();
        void choose(c).then(() => { refresh(); void server.refresh().catch(() => {}); });
      };
  return (
    <Popover
      onOpenChange={(on) => {
        setOpen(on);
        if (!on) return;
        refresh();
        void server.refresh().catch(() => {});
      }}
    >
      <PopoverTrigger asChild>
        <button
          // in chat mode it stands under the chats, so Home's own bar leaves it out (index.css)
          data-activity
          title="Activity"
          aria-label={label}
          className="relative rounded-lg p-2 text-muted-foreground outline-none hover:bg-accent hover:text-foreground data-[state=open]:bg-accent"
        >
          {moving ? <Loader2 className="h-4 w-4 motion-safe:animate-spin" /> : <Inbox className="h-4 w-4" />}
          {waiting.length > 0 && (
            <span className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold text-white">
              {waiting.length > 9 ? "9+" : waiting.length}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={12} className="w-96 max-w-[calc(100vw-24px)] p-0">
        <p className="border-b px-3 py-2 text-sm font-medium">Activity</p>
        <div className="max-h-96 overflow-y-scroll pb-1">
          {!running.length && !waiting.length && <p className="px-3 py-8 text-center text-xs text-muted-foreground">No activity</p>}
          {/* a plain browser is for viewing: the rows are there, their buttons are not */}
          <Part label="Running" lines={running} onChoice={actChoice} />
          <Part label="Waiting on you" lines={waiting} onClear={me.viewOnly ? undefined : (ids) => void clear(ids)} onChoice={actChoice} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * `onClear`: the rows that wait on a Review video get a button that takes them off the list, and the part one for all of
 * them. The one for all asks once more in its own place ("Clear 11?"): it sits above the rows' buttons, where a miss lands.
 */
function Part({ label, lines, onClear, onChoice }: { label: string; lines: Line[]; onClear?: (assets: string[]) => void; onChoice?: (c: LineChoice) => void }) {
  const [sure, setSure] = useState(false);
  const projects = useWorkspace((s) => s.projects);
  const navigate = useNavigate();
  if (!lines.length) return null;
  const clearable = onClear ? lines.flatMap((l) => l.asset ?? []) : [];
  return (
    <section aria-label={label}>
      <div className="flex items-center justify-between px-3 pb-1 pt-2.5">
        <h3 className="text-[11px] font-medium text-muted-foreground">{label}</h3>
        {clearable.length > 1 && (
          <button
            onClick={() => {
              if (sure) onClear!(clearable);
              setSure(!sure);
            }}
            onBlur={() => setSure(false)}
            onMouseLeave={() => setSure(false)}
            className={`rounded text-[11px] font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring ${sure ? "text-red-500" : "text-muted-foreground hover:text-foreground"}`}
          >
            {sure ? `Clear ${clearable.length}?` : clearable.length === lines.length ? "Clear all" : `Clear ${clearable.length} reviews`}
          </button>
        )}
      </div>
      {lines.map((l) => {
        const Icon = l.reason && !l.mark ? Pause : ICON[l.icon];
        const ws = l.workspace ? projects.find((p) => p.id === l.workspace) : undefined;
        return (
          <div key={l.key}>
            <div className="flex items-stretch hover:bg-accent">
              <Link
                to={l.to}
                onClick={(e) => {
                  if (!l.workspace || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  openInWorkspace(navigate, l.to, l.workspace);
                }}
                className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2 text-xs"
              >
                <Icon className={`mt-px h-3.5 w-3.5 shrink-0 ${TONE[l.icon]} ${l.icon === "running" && !l.reason ? "motion-safe:animate-spin" : ""}`} />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="line-clamp-3 min-w-0 break-words">
                    {l.title}
                    {l.detail && <span className="text-muted-foreground">{` ${l.detail}`}</span>}
                  </span>
                  {ws && (
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${PROJECT_COLORS[projectColor(ws, projects)].dot}`} />
                      <span className="truncate">{ws.name}</span>
                    </span>
                  )}
                  {l.progress !== undefined && !l.reason && <Progress value={l.progress * 100} className="h-1" />}
                  {l.reason && <span className={REASON_TONE(l.mark)}>{l.reason}</span>}
                </span>
              </Link>
              {onClear && l.asset && (
                <button
                  onClick={() => onClear([l.asset!])}
                  title="Clear"
                  aria-label={`Clear: ${l.title}`}
                  className="shrink-0 px-3 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {l.choices && onChoice && <Choices choices={l.choices} onChoice={onChoice} />}
          </div>
        );
      })}
    </section>
  );
}

/** A row's buttons, under it (a running row's Stop, a waiting row's way out): a service's page opens in the browser, an app page here, the others ask the server. */
function Choices({ choices, onChoice }: { choices: LineChoice[]; onChoice: (c: LineChoice) => void }) {
  const look = "rounded-md border px-2 py-0.5 text-[11px] font-medium hover:bg-accent outline-none focus-visible:ring-1 focus-visible:ring-ring";
  return (
    <div className="flex flex-wrap gap-1.5 pb-2 pl-8 pr-3">
      {choices.map((c) =>
        c.url?.startsWith("https://") ? (
          <a key={c.label} href={c.url} target="_blank" rel="noreferrer" className={look}>
            {c.label}
          </a>
        ) : c.url ? (
          <Link key={c.label} to={c.url} className={look}>
            {c.label}
          </Link>
        ) : (
          <button key={c.label} onClick={() => onChoice(c)} className={look}>
            {c.label}
          </button>
        ),
      )}
    </div>
  );
}

/** POSTs a row's choice; says so when the server refuses it. */
export async function choose(c: ActivityChoice): Promise<void> {
  if (!c.post) return;
  const r = await fetch(c.post, { method: "POST" }).catch(() => null);
  if (!r?.ok) toast.error(((await r?.json().catch(() => null)) as { error?: string } | null)?.error ?? (c.label === "Stop" ? "Could not stop" : c.label === "Retry" ? "Could not retry" : "Could not be saved"));
}
