import { createContext, useContext, type ReactNode, useEffect, useMemo, useState } from "react";
import { Plus, X } from "lucide-react";
import { occupiedMinutes, openings, type PostingTimes, type WeeklySlot } from "@contracts/posting-times";
import { Button } from "@/components/ui/button";
import { undoRevision } from "@/lib/undo";
import { ZonePicker, useClock } from "./PublisherClock";
import { Alert, card, muted, social, useAction, type Panel } from "./shared";

const panel = card + " dark:bg-zinc-900 dark:border-zinc-700";
const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const week = [1, 2, 3, 4, 5, 6, 0];

const saveTimes = (s: PostingTimes) => social<{ revision: string }>("/times", s);

// Scoped to the open Publisher workspace, across tab and account changes.
type Drafts = Map<string, PostingTimes>;
const DraftContext = createContext<[Drafts, React.Dispatch<React.SetStateAction<Drafts>>] | null>(null);
export function PostingDrafts({ children }: { children: ReactNode }) {
  const state = useState<Drafts>(() => new Map());
  return <DraftContext.Provider value={state}>{children}</DraftContext.Provider>;
}

export function PostingEditor({
  home,
  account,
  editable,
  refresh,
  suggestion,
  clear,
}: Panel & { suggestion?: WeeklySlot[]; clear: () => void }) {
  const { zone } = useClock();
  const stored = home.schedules?.find((s) => s.account === account) ?? { account, timezone: zone, slots: [], revision: "" };
  const [drafts, update] = useContext(DraftContext)!;
  const edits = editable ? drafts.get(account) : undefined;
  const draft = edits ?? (suggestion && editable ? { ...stored, timezone: zone, slots: suggestion } : stored);
  function setDraft(value?: PostingTimes) {
    update((current) => {
      const next = new Map(current);
      if (value) next.set(account, value);
      else next.delete(account);
      return next;
    });
  }
  const [tick, advance] = useState(0);
  const [daysToAdd, choose] = useState(week.slice(0, 5));
  const [time, setTime] = useState("09:00");
  const save = useAction();
  const { slots, timezone } = draft;
  const next = useMemo(
    () => openings(draft, Date.now() + 1, 6, occupiedMinutes(home.posts, account)),
    [draft, account, home.posts, tick],
  );
  const first = next[0];
  useEffect(() => {
    if (!first) return;
    const timer = setTimeout(() => advance((t) => t + 1), Math.min(2147483647, Math.max(1, first - Date.now())));
    return () => clearTimeout(timer);
  }, [first, tick]);
  const additions = daysToAdd
    .filter((weekday) => !slots.some((s) => s.weekday === weekday && s.time === time))
    .map((weekday) => ({ weekday, time }));
  const changed = timezone !== stored.timezone || JSON.stringify(slots) !== JSON.stringify(stored.slots);
  function submit() {
    if (!editable || save.busy || !changed) return;
    void save.run(
      () => saveTimes(draft),
      ({ revision }) => {
        setDraft(undefined);
        clear();
        refresh();
        undoRevision("posting times saved", stored.revision, revision, async (expected) => {
          const restored = await saveTimes({ ...stored, revision: expected });
          refresh();
          return restored.revision;
        });
      },
    );
  }
  return (
    <div className="mx-auto grid max-w-6xl items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(16rem,1fr)]">
      <section className={panel + " !space-y-5"}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Weekly posting times</h2>
          <div className="flex max-w-full flex-wrap items-center gap-2">
            <span className={muted}>Time zone</span>
            <ZonePicker
              disabled={!editable || save.busy}
              value={timezone}
              onChange={(timezone) => setDraft({ ...draft, timezone })}
            />
          </div>
        </div>
        <p className={muted}>
          Optional times for this account. Plan a series or ask the Assistant to fill the next openings. Saving times alone never
          publishes or moves a post.
        </p>
        {suggestion && editable && (
          <p role="status" className="rounded-lg bg-violet-500/10 p-3 text-sm">
            {edits ? (
              <>
                You have unsaved edits.{" "}
                <button className="underline" disabled={save.busy} onClick={() => setDraft(undefined)}>
                  Replace edits with suggested week
                </button>
              </>
            ) : (
              "Review the suggested week from Insights. Saving replaces the weekly schedule for this account."
            )}
          </p>
        )}
        {editable && (
          <fieldset disabled={save.busy} className="space-y-3 rounded-xl bg-muted/60 p-4">
            <p className="text-sm font-medium">Repeat on</p>
            <div className="flex flex-wrap gap-1">
              {week.map((d) => (
                <Button
                  key={d}
                  size="sm"
                  variant={daysToAdd.includes(d) ? "default" : "outline"}
                  className="min-h-10 min-w-11 px-2 aria-pressed:underline aria-pressed:underline-offset-4"
                  aria-pressed={daysToAdd.includes(d)}
                  aria-label={days[d]}
                  onClick={() => choose(daysToAdd.includes(d) ? daysToAdd.filter((day) => day !== d) : [...daysToAdd, d])}
                >
                  {days[d]?.slice(0, 3)}
                </Button>
              ))}
              <Button size="sm" variant="ghost" onClick={() => choose(daysToAdd.length === 7 ? [] : week)}>
                {daysToAdd.length === 7 ? "Clear" : "Every day"}
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                className="h-9 w-32 rounded-md border bg-background px-3 text-sm tabular-nums"
                type="time"
                aria-label="Posting time"
                value={time}
                onChange={(e) => setTime(e.target.value)}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!time || !additions.length}
                onClick={() => setDraft({ ...draft, slots: [...slots, ...additions] })}
              >
                <Plus />
                Add time
              </Button>
              <span role="status" className={muted}>
                {!time
                  ? "Choose a time."
                  : !daysToAdd.length
                    ? "Choose a day."
                    : !additions.length
                      ? "Already added."
                      : additions.length + " " + (additions.length === 1 ? "day" : "days") + " to add"}
              </span>
            </div>
          </fieldset>
        )}
        {slots.length > 0 ? (
          <div className="divide-y">
            <h3 className="pb-2 text-sm font-medium">
              {slots.length} {slots.length === 1 ? "time" : "times"} each week
              {changed && <span className="ml-2 font-normal text-muted-foreground">Unsaved</span>}
            </h3>
            {week.map((d) => {
              const rows = slots.filter((s) => s.weekday === d).sort((a, b) => a.time.localeCompare(b.time));
              return (
                <div key={d} className="flex min-h-12 items-center gap-2 py-2 text-sm">
                  <span className="w-24 shrink-0 font-medium">{days[d]}</span>
                  <div className="flex flex-wrap gap-2">
                    {!rows.length && <span className="text-muted-foreground">Off</span>}
                    {rows.map((s) => (
                      <span key={s.time} className="flex items-center gap-1 rounded-md bg-violet-500/10 px-2 py-1 tabular-nums">
                        {s.time}
                        {editable && (
                          <button
                            disabled={save.busy}
                            aria-label={"Remove " + days[d] + " " + s.time}
                            className="p-2 hover:text-destructive"
                            onClick={() => setDraft({ ...draft, slots: slots.filter((slot) => slot !== s) })}
                          >
                            <X size={14} />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className={muted}>
            {changed
              ? "Save to clear all weekly times."
              : "No weekly times set. You can always pick a date and time for each post."}
          </p>
        )}
        <Alert
          error={
            draft.revision !== stored.revision
              ? "Posting times changed elsewhere. Discard your edits to load the latest schedule."
              : save.error
          }
        />
        {editable && (
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              disabled={save.busy || (!changed && !suggestion && !edits)}
              onClick={() => {
                clear();
                setDraft(undefined);
              }}
            >
              Discard
            </Button>
            <Button disabled={save.busy || !changed || draft.revision !== stored.revision} onClick={submit}>
              {save.busy ? "Saving…" : "Save posting times"}
            </Button>
          </div>
        )}
      </section>
      <aside className={panel}>
        <h2 className="flex items-center gap-2 font-medium">{slots.length ? "Next openings" : "When to use this"}</h2>
        <p className={muted}>
          {slots.length
            ? "Skips times already in the queue. Shown in " + timezone.replaceAll("_", " ") + "."
            : "For two videos a day, add 08:00 and 18:00 for every day. A series of eight videos can then fill four days if those times are free."}
        </p>
        {changed && !!slots.length && <p className="text-xs text-muted-foreground">Preview of your unsaved changes</p>}
        {next.map((at) => (
          <div className="flex justify-between border-t pt-3 text-sm" key={at}>
            <span>
              {new Date(at).toLocaleDateString(undefined, { timeZone: timezone, weekday: "short", month: "short", day: "numeric" })}
            </span>
            <strong className="font-medium tabular-nums">
              {new Date(at).toLocaleTimeString(undefined, { timeZone: timezone, timeStyle: "short" })}
            </strong>
          </div>
        ))}
      </aside>
    </div>
  );
}
