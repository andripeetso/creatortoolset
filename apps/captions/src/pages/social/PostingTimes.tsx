import { useEffect, useMemo, useState } from "react";
import { Clock3, Plus, X } from "lucide-react";
import { occupiedMinutes, openings, type PostingTimes, type WeeklySlot } from "@contracts/posting-times";
import { Button } from "@/components/ui/button";
import { undoRevision } from "@/lib/undo";
import { Alert, card, input, muted, social, useAction, type Panel } from "./shared";

const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const week = [1, 2, 3, 4, 5, 6, 0];
const zones = Intl.supportedValuesOf?.("timeZone") ?? [];
const saveTimes = (s: PostingTimes) => social<{ revision: string }>("/times", s);

export function PostingEditor({ home, account, editable, refresh, suggestion, clear }: Panel & { suggestion?: WeeklySlot[]; clear: () => void }) {
  const stored = home.schedules?.find((s) => s.account === account) ?? { account, timezone: local, slots: [], revision: "" };
  const [edits, setDraft] = useState<PostingTimes | undefined>(() => (suggestion ? { ...stored, timezone: local, slots: suggestion } : undefined));
  const draft = edits ?? stored;
  const [tick, advance] = useState(0);
  const [daysToAdd, choose] = useState(week.slice(0, 5));
  const [time, setTime] = useState("09:00");
  const save = useAction();
  const { slots, timezone } = draft;
  const next = useMemo(() => openings(draft, Date.now() + 1, 6, occupiedMinutes(home.posts, account)), [draft, account, home.posts, tick]);
  const first = next[0];
  useEffect(() => {
    if (!first) return;
    const timer = setTimeout(() => advance((t) => t + 1), Math.min(2147483647, Math.max(1, first - Date.now())));
    return () => clearTimeout(timer);
  }, [first, tick]);
  const additions = daysToAdd.filter((weekday) => !slots.some((s) => s.weekday === weekday && s.time === time)).map((weekday) => ({ weekday, time }));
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
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(16rem,1fr)]">
      <section className={card}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-medium">Weekly schedule</h2>
          <select
            aria-label="Time zone"
            className={input + " w-auto max-w-full"}
            disabled={!editable || save.busy}
            value={timezone}
            onChange={(e) => setDraft({ ...draft, timezone: e.target.value })}
          >
            {[...new Set([local, "UTC", timezone, ...zones])].map((t) => (
              <option key={t} value={t}>
                {t.replaceAll("_", " ")}
              </option>
            ))}
          </select>
        </div>
        <p className={muted}>New posts can use these times. Saving leaves the current queue unchanged.</p>
        {suggestion && (
          <p role="status" className="rounded-lg bg-violet-500/10 p-3 text-sm">
            Review the suggested week from Insights. Saving replaces the weekly schedule for this account.
          </p>
        )}
        {editable && (
          <fieldset disabled={save.busy} className="space-y-3 rounded-lg bg-muted/50 p-3">
            <div className="flex flex-wrap gap-1">
              {week.map((d) => (
                <Button
                  key={d}
                  size="sm"
                  variant={daysToAdd.includes(d) ? "default" : "outline"}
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
              <input className={input + " w-auto"} type="time" aria-label="Posting time" value={time} onChange={(e) => setTime(e.target.value)} />
              <Button
                size="sm"
                variant="outline"
                disabled={!time || !additions.length}
                onClick={() => setDraft({ ...draft, slots: [...slots, ...additions] })}
              >
                <Plus />
                Add time
              </Button>
            </div>
          </fieldset>
        )}
        <div className="divide-y">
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
                          className="p-1 hover:text-destructive"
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
        <Alert
          error={draft.revision !== stored.revision ? "Posting times changed elsewhere. Discard your edits to load the latest schedule." : save.error}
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
      <aside className={card}>
        <h2 className="flex items-center gap-2 font-medium">
          <Clock3 size={16} />
          Next openings
        </h2>
        <p className={muted}>
          {slots.length
            ? "Skips times already in the queue. Shown in " + timezone.replaceAll("_", " ") + "."
            : "Add a time above to see the next available dates."}
        </p>
        {next.map((at) => (
          <div className="flex justify-between text-sm" key={at}>
            <span>{new Date(at).toLocaleDateString(undefined, { timeZone: timezone, weekday: "short", month: "short", day: "numeric" })}</span>
            <strong className="font-medium tabular-nums">
              {new Date(at).toLocaleTimeString(undefined, { timeZone: timezone, timeStyle: "short" })}
            </strong>
          </div>
        ))}
      </aside>
    </div>
  );
}
