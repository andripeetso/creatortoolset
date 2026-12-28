import { useDiscardEdits } from "./PostComposer";
import { useClock } from "./PublisherClock";
import { PlatformMark } from "./PlatformMark";
import { DescriptionDraft } from "./DescriptionDraft";
import { occupiedMinutes, openings } from "@contracts/posting-times";
import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { POST_LIMIT, shortTitle, type Trial } from "@contracts/publish";
import { destinationName, type BatchPlan, type BatchResult, type SocialHome, type SocialVideo } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Alert, input, muted, social, useAction } from "./shared";
import { dayKey, fillSlots, thumb, usualTimes } from "./planning";

type Props = {
  home: SocialHome;
  live: SocialHome["posts"];
  refreshing: boolean;
  reload: () => void;
  error?: string;
  account: string;
  day: Date;
  close: (at?: number, view?: undefined, accounts?: string[]) => void;
};

export function Series({ home, live, refreshing, reload, error, account, day, close }: Props) {
  const { zone, when, key: dateKey, start: midnight } = useClock();
  const choices = home.accounts.filter((a) => a.publishingPermission !== "expired" && a.publishingPermission !== "missing");
  const [key, setKey] = useState(account || choices.find((a) => a.here && a.platform === "instagram")?.key || choices[0]?.key || "");
  const target = choices.find((a) => a.key === key);
  const [audiences, setAudiences] = useState<Record<string, Trial | "">>({});
  const trial = target?.platform === "instagram" ? (audiences[key] ?? "") : "";
  // Freeze the availability used to lay out the plan. Later reads only mark conflicts.
  const [basis, setBasis] = useState(() => ({
    posts: home.posts,
    now: Date.now(),
  }));
  const [issues, setIssues] = useState(new Map<string, string>());
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(24);
  const [lastBulk, setLastBulk] = useState<Set<string>>(new Set());
  const [cuts, setSelected] = useState<SocialVideo[]>([]);
  const [copy, setCopy] = useState<Record<string, Record<string, string>>>({});
  const selected = cuts.map((v) => ({
    ...v,
    caption: copy[key]?.[v.versionId] ?? v.caption,
  }));
  function editCaption(v: SocialVideo, caption: string) {
    setCopy((prev) => ({
      ...prev,
      [key]: { ...prev[key], [v.versionId]: caption },
    }));
  }
  const [start, setStart] = useState(dayKey(day) < dateKey(Date.now()) ? dateKey(Date.now()) : dayKey(day));
  const schedule = home.schedules?.find((s) => s.account === key && s.slots.length);
  const [daily, setDaily] = useState(false);
  const weekly = !daily && schedule;
  const suggested = usualTimes(home.posts, key, zone);
  const [times, setTimes] = useState<string[]>(suggested.length ? suggested : ["09:00", "18:00"]);
  const save = useAction();
  const { confirmation, dismiss } = useDiscardEdits(cuts.length > 0 || Object.keys(copy).length > 0, save.busy, close);
  const needle = search.toLowerCase().trim();
  const matches = useMemo(
    () => (needle ? home.videos.filter((v) => (v.title + " " + v.label).toLowerCase().includes(needle)) : home.videos),
    [home.videos, needle],
  );
  const now = Date.now();
  const occupied = occupiedMinutes(live, key);
  const used = new Set(
    [...home.posts.filter((p) => p.state === "done"), ...live]
      .filter((p) => p.account === key && p.state !== "cancelled" && p.state !== "failed")
      .map((p) => p.versionId),
  );
  const picked = new Set(selected.map((v) => v.versionId));
  const available = new Map<string, SocialVideo>();
  for (const v of matches) {
    if (!picked.has(v.versionId) && !used.has(v.versionId) && !available.has(v.versionId)) available.set(v.versionId, v);
  }
  const slots = useMemo(
    () =>
      weekly
        ? openings(weekly, Math.max(midnight(start), basis.now + 1), Math.max(1, selected.length), occupiedMinutes(basis.posts, key))
        : fillSlots(start, times, Math.max(1, selected.length), basis.posts, key, basis.now, zone),
    [weekly, start, times, selected.length, basis, key, zone, midnight],
  );
  const conflicts = slots.map((at) =>
    at <= now ? "This time has passed." : occupied.has(Math.floor(at / 60000)) ? "This time is taken." : undefined,
  );
  function recalculate() {
    setBasis({ posts: live, now: Date.now() });
    if (start < dateKey(Date.now())) setStart(dateKey(Date.now()));
    setIssues(new Map());
  }
  const valid =
    target &&
    !refreshing &&
    !error &&
    !conflicts.some(Boolean) &&
    slots.length === selected.length &&
    selected.length > 0 &&
    (!!weekly || new Set(times).size === times.length) &&
    selected.every((v) => !used.has(v.versionId) && v.caption.length <= POST_LIMIT);
  function move(index: number, by: number) {
    const next = cuts.slice();
    next.splice(index + by, 0, ...next.splice(index, 1));
    setSelected(next);
  }
  function submit() {
    if (!target || !valid || save.busy) return;
    const plans: BatchPlan[] = selected.map(({ itemId, pieceId, versionId, caption, label }, i) => ({
      itemId,
      pieceId,
      versionId,
      caption,
      account: key,
      reviewedTitle: target.platform === "youtube" ? shortTitle(caption, label) : undefined,
      handle: target.handle,
      at: slots[i]!,
      trial: trial || undefined,
    }));
    setIssues(new Map());
    void save.run(
      async () => {
        const { results } = await social<BatchResult>("/batch", { plans, confirm: true });
        const problems = new Map<string, string>();
        results.forEach((result, i) => {
          if (result.error && plans[i]) problems.set(plans[i].versionId, result.error);
        });
        if (!problems.size && (results.length !== plans.length || results.some((r) => !r.id)))
          throw new Error("Check the queue before trying again.");
        return problems;
      },
      (problems) => {
        if (!problems.size) return close(slots[0], undefined, [key]);
        setIssues(problems);
        reload();
      },
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
        <div className="shrink-0 space-y-1 border-b p-4">
          <DialogTitle>Plan a series</DialogTitle>
          <DialogDescription>
            Fill the next open times in {zone.replaceAll("_", " ")} and skip slots already taken on this account.
          </DialogDescription>
        </div>
        <div className="min-h-0 overflow-y-auto">
          <fieldset disabled={save.busy || !!confirmation} className="min-w-0 space-y-4 p-4 text-sm">
            <div role="group" aria-label="Post to" className="flex flex-wrap items-center gap-2">
              <h3 className="mr-1 font-medium">Post to</h3>
              {choices.map((a) => (
                <button
                  type="button"
                  key={a.key}
                  aria-label={destinationName(a)}
                  aria-pressed={a.key === key}
                  className="flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2 text-left hover:bg-muted aria-pressed:border-violet-500 aria-pressed:bg-violet-500/5"
                  onClick={() => {
                    if (a.key === key) return;
                    setKey(a.key);
                    setBasis({ posts: live, now: Date.now() });
                    setIssues(new Map());
                  }}
                >
                  <PlatformMark platform={a.platform} />
                  <span className="truncate">{destinationName(a)}</span>
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-3 [&>label]:min-w-0 [&>label]:space-y-1">
              {target?.platform === "instagram" && (
                <label>
                  Reel type
                  <select
                    aria-label="Reel type"
                    className={input}
                    value={trial}
                    onChange={(e) => setAudiences({ ...audiences, [key]: e.target.value as Trial | "" })}
                  >
                    <option value="">Regular Reel</option>
                    <option value="manual">Manual trial</option>
                    <option value="auto">Automatic trial</option>
                  </select>
                </label>
              )}
              <label>
                Start date
                <input type="date" min={dateKey(Date.now())} className={input} value={start} onChange={(e) => setStart(e.target.value)} />
              </label>
            </div>
            {!choices.length && (
              <a className="underline" href="/settings/connectors">
                Connect a social account
              </a>
            )}
            {trial && (
              <p className={muted}>
                {trial === "manual"
                  ? "Only you can share these trials with followers in Instagram."
                  : "Instagram can share successful trials with followers automatically."}
              </p>
            )}
            {schedule && (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={!!weekly} onChange={(e) => setDaily(!e.target.checked)} />
                Use weekly posting times · {schedule.timezone.replaceAll("_", " ")}
              </label>
            )}
            {!weekly && (
              <div className="flex flex-wrap items-center gap-2">
                <span>Daily times</span>
                {times.map((t, i) => (
                  <div className="flex items-center" key={i}>
                    <input
                      type="time"
                      aria-label={"Time " + (i + 1)}
                      className={input + " w-auto"}
                      value={t}
                      onChange={(e) => setTimes(times.map((time, n) => (n === i ? e.target.value : time)))}
                    />
                    {times.length > 1 && (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={"Remove time " + (i + 1)}
                        onClick={() => setTimes(times.filter((_, n) => n !== i))}
                      >
                        <X />
                      </Button>
                    )}
                  </div>
                ))}
                <Button variant="outline" size="sm" onClick={() => setTimes([...times, ""])}>
                  <Plus /> Add time
                </Button>
                {!!suggested.length && (
                  <Button variant="ghost" size="sm" onClick={() => setTimes(suggested)}>
                    Usual times · {suggested.join(", ")}
                  </Button>
                )}
              </div>
            )}
            {slots[0] && target && !selected.length && (
              <p className={muted}>
                Next opening on @{target.handle} · {when(slots[0])}
              </p>
            )}
            {!weekly && new Set(times).size !== times.length && <Alert error="Choose a different time for each post." />}
            <div className="grid min-w-0 gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              <div className="min-w-0 space-y-2 sm:sticky sm:top-0 sm:self-start sm:bg-background">
                <div className="flex items-center justify-between">
                  <h3 className="font-medium">Finals</h3>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!available.size}
                    aria-describedby="bulk-scope"
                    onClick={() => {
                      setLastBulk(new Set(available.keys()));
                      setSelected([...cuts, ...available.values()]);
                    }}
                  >
                    Add available
                  </Button>
                </div>
                <p id="bulk-scope" className={muted}>
                  {available.size} available {needle ? "across all search results" : "across all Finals"}
                </p>
                <input
                  type="search"
                  value={search}
                  placeholder="Search Finals"
                  aria-label="Search Finals"
                  className={input}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setLimit(24);
                  }}
                />
                <div className="max-h-56 divide-y overflow-auto rounded-lg border sm:max-h-80">
                  {!matches.length && <p className="p-3">No videos</p>}
                  {matches.slice(0, limit).map((v) => (
                    <button
                      key={v.itemId}
                      disabled={used.has(v.versionId) || picked.has(v.versionId)}
                      onClick={() => {
                        setLastBulk(new Set());
                        setSelected([...cuts, v]);
                      }}
                      className="flex w-full items-center gap-2 p-2 text-left hover:bg-muted disabled:opacity-50"
                    >
                      <img src={thumb(v.versionId)} loading="lazy" alt="" className="h-12 w-9 shrink-0 rounded bg-muted object-cover" />
                      <span className="min-w-0">
                        <span className="block truncate">{v.label}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {used.has(v.versionId) ? "Already in queue or history" : picked.has(v.versionId) ? "Added" : v.title}
                        </span>
                      </span>
                    </button>
                  ))}
                  {matches.length > limit && (
                    <Button className="w-full" variant="ghost" onClick={() => setLimit(limit + 24)}>
                      Show more videos
                    </Button>
                  )}
                </div>
              </div>
              <div className="min-w-0 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <h3 className="py-1.5 font-medium">Posting order · {selected.length}</h3>
                  {cuts.some((v) => lastBulk.has(v.versionId)) && (
                    <Button size="sm" variant="outline" onClick={() => setSelected(cuts.filter((v) => !lastBulk.has(v.versionId)))}>
                      Undo bulk add
                    </Button>
                  )}
                </div>
                {!selected.length && (
                  <p className="rounded-lg border border-dashed p-6 text-center text-muted-foreground">Choose videos from Finals</p>
                )}
                {selected.map((v, i) => (
                  <div className="space-y-2 rounded-lg border bg-card p-3" key={v.versionId}>
                    <div className="flex items-center gap-1">
                      <img src={thumb(v.versionId)} alt="" className="mr-1 h-14 w-10 shrink-0 rounded-md bg-muted object-cover" />
                      <div className="min-w-0 flex-1">
                        <span className="text-xs font-medium text-primary">{slots[i] ? when(slots[i]!) : "Check the date and times"}</span>
                        <p className="truncate">{v.label}</p>
                      </div>
                      <Button variant="ghost" size="icon-sm" aria-label={"Move up " + v.label} disabled={!i} onClick={() => move(i, -1)}>
                        <ArrowUp />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={"Move down " + v.label}
                        disabled={i === selected.length - 1}
                        onClick={() => move(i, 1)}
                      >
                        <ArrowDown />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={"Remove " + v.label}
                        onClick={() => setSelected(cuts.filter((_, n) => n !== i))}
                      >
                        <X />
                      </Button>
                    </div>
                    <Alert
                      error={
                        issues.get(v.versionId) ?? (used.has(v.versionId) ? "Already in the queue or history for this account." : undefined)
                      }
                    />
                    <Alert error={conflicts[i]} />
                    {target?.platform === "youtube" && <p className={muted}>YouTube title · {shortTitle(v.caption, v.label)}</p>}
                    <details>
                      <summary className="cursor-pointer border-t pt-2 text-xs text-muted-foreground">
                        Post description · {v.caption.length}/{POST_LIMIT}
                      </summary>
                      <textarea
                        className={input + " mt-2 h-28"}
                        aria-label={"Post description for " + v.label}
                        value={v.caption}
                        onChange={(e) => editCaption(v, e.target.value)}
                      />
                      <DescriptionDraft video={v} account={key} caption={v.caption} apply={(caption) => editCaption(v, caption)} />
                    </details>
                  </div>
                ))}
              </div>
            </div>
          </fieldset>
        </div>
        <div className="shrink-0 space-y-2 border-t bg-background p-4">
          {confirmation ?? (
            <>
              <Alert error={save.error || error} />
              {error && (
                <Button variant="outline" disabled={refreshing} onClick={reload}>
                  Retry
                </Button>
              )}
              {refreshing ? (
                <p role="status" className={muted}>
                  Checking availability…
                </p>
              ) : (
                (selected.some((v) => issues.has(v.versionId)) || conflicts.some(Boolean) || (start && start < dateKey(Date.now()))) && (
                  <div className="flex flex-wrap items-center justify-between gap-1 text-sm">
                    <span>Check the highlighted posts before scheduling.</span>
                    <Button size="sm" variant="outline" disabled={save.busy || !!error} onClick={recalculate}>
                      Recalculate times
                    </Button>
                  </div>
                )
              )}
              {selected.length > 1 && slots[0] && slots[selected.length - 1] && (
                <p className="text-xs">
                  {when(slots[0])} – {when(slots[selected.length - 1]!)}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-end gap-2">
                {target && (
                  <span className="mr-auto text-sm">
                    @{target.handle} ·{" "}
                    {target.platform === "youtube"
                      ? "YouTube Shorts"
                      : trial === "manual"
                        ? "Manual trial"
                        : trial === "auto"
                          ? "Automatic trial"
                          : target.platform === "facebook"
                            ? "Facebook Reel"
                            : "Instagram Reel"}
                  </span>
                )}
                <Button variant="outline" disabled={save.busy} onClick={dismiss}>
                  Cancel
                </Button>
                <Button disabled={!valid || save.busy} onClick={submit}>
                  {save.busy ? "Scheduling…" : "Schedule " + selected.length + (selected.length === 1 ? " post" : " posts")}
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
