import { useState, type RefObject } from "react";
import { CalendarClock, Copy, NotebookPen, X } from "lucide-react";
import { POST_LIMIT, shortTitle, type PublishAccount, type Trial } from "@contracts/publish";
import { destinationName } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { input } from "../social/shared";
import { zone, asDestination, blocked, localTime, readTime, setDestinations, type Draft, type Destination, type Row } from "./review";

type Props = {
  row: Row;
  accounts: PublishAccount[];
  noteRef: RefObject<HTMLTextAreaElement | null>;
  onChange: (draft: Draft) => void;
  remaining: number;
  onSpread: (days: number) => void;
};

const field = input + " !min-h-8 !py-1 !text-xs";
export function ReviewDetails({ row, accounts, noteRef, onChange, remaining, onSpread }: Props) {
  const { draft, video, problems, warnings } = row;
  const { destinations } = draft;
  const [interval, setIntervalDays] = useState(1);
  const [showNotes, setShowNotes] = useState(!!draft.note);

  function set(key: string, value?: Destination) {
    const previous = destinations.find((d) => d.account === key);
    const next = previous
      ? destinations.flatMap((d) => (d.account === key ? (value ? [value] : []) : [d]))
      : [...destinations, ...(value ? [value] : [])];
    onChange(setDestinations(draft, next));
  }
  const scheduled = destinations.some((d) => d.at !== 0);
  return (
    <>
      <div>
        <h3 className="break-words text-base font-semibold">{video.title}</h3>
        <p className="text-xs text-muted-foreground">
          {video.label}
          {!!video.winner && " · Winner"}
        </p>
      </div>
      {!!problems.length && (
        <div role="alert" className="space-y-1 rounded-md bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-300">
          {problems.map((problem, i) => (
            <p key={i}>{problem}</p>
          ))}
        </div>
      )}
      <label className="block text-sm font-medium">
        Post description
        <textarea
          aria-label="Post description"
          rows={3}
          className={input + " mt-1 resize-y font-normal"}
          value={draft.caption}
          onChange={(e) => onChange({ ...draft, caption: e.target.value })}
        />
        {draft.caption.length >= POST_LIMIT - 100 && (
          <span className="text-xs">
            {draft.caption.length} / {POST_LIMIT}
          </span>
        )}
      </label>
      <section className="space-y-2 border-y py-3">
        <h4 className="text-xs font-medium text-muted-foreground">Planned posts{scheduled && " · " + zone}</h4>
        {!accounts.length && (
          <a className="text-sm underline" href="/settings/connectors">
            Connect a social account
          </a>
        )}
        {destinations
          .filter((d) => !accounts.some((a) => a.key === d.account && a.handle === d.handle))
          .map((d) => (
            <Button key={d.account} size="sm" variant="outline" onClick={() => set(d.account)}>
              <X />
              Remove {d.handle ? "@" + d.handle : "disconnected account"}
            </Button>
          ))}
        {accounts.map((a) => {
          const d = destinations.find((x) => x.account === a.key && x.handle === a.handle);
          const name = destinationName(a);
          const update = (patch: Partial<Destination>) => set(a.key, { ...d!, ...patch });
          return (
            <div key={a.key} className="space-y-2">
              <label className="flex items-start gap-2 break-words text-sm font-medium">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0 accent-violet-600"
                  checked={!!d}
                  aria-label={name}
                  disabled={!d && blocked(a)}
                  onChange={(e) =>
                    set(
                      a.key,
                      e.target.checked
                        ? (draft.unchecked?.find((x) => x.account === a.key && x.handle === a.handle) ?? asDestination(a))
                        : undefined,
                    )
                  }
                />
                <span className="min-w-0">
                  {name}
                  <span className="block text-xs font-normal text-muted-foreground">{a.workspace}</span>
                </span>
              </label>
              {blocked(a) ? (
                <a className="text-xs underline" href="/settings/connectors">
                  Sign in again to allow publishing
                </a>
              ) : (
                d &&
                (!a.publishingPermission || a.publishingCheckFailed) && (
                  <p className="text-xs text-amber-700 dark:text-amber-400">Check publishing access in Social accounts</p>
                )
              )}
              {d && (
                <div className="space-y-2 pl-6">
                  <div className="flex gap-1.5">
                    {a.platform === "instagram" && (
                      <select
                        aria-label={"Audience for " + name}
                        className={field + " flex-1"}
                        value={d.trial ?? ""}
                        onChange={(e) =>
                          update({
                            trial: (e.target.value || undefined) as Trial | undefined,
                          })
                        }
                      >
                        <option value="">Regular Reel</option>
                        <option value="manual">Manual trial</option>
                        <option value="auto">Automatic trial</option>
                      </select>
                    )}
                    <select
                      aria-label={"Timing for " + name}
                      className={field + (a.platform === "instagram" ? " !w-auto" : "")}
                      value={d.at === 0 ? "now" : "later"}
                      onChange={(e) =>
                        update({
                          at: e.target.value === "now" ? 0 : Math.ceil((Date.now() + 3600000) / 900000) * 900000,
                        })
                      }
                    >
                      <option value="now">Now</option>
                      <option value="later">Schedule</option>
                    </select>
                  </div>
                  {d.trial && (
                    <p className="text-xs text-muted-foreground">
                      {d.trial === "manual"
                        ? "Non-followers first. Share with followers yourself in Instagram."
                        : "Non-followers first. Instagram can share with followers if it performs well."}
                    </p>
                  )}
                  {d.at !== 0 && (
                    <input
                      type="datetime-local"
                      aria-label={"Publish time for " + name}
                      className={field}
                      value={d.at ? localTime(d.at) : ""}
                      onChange={(e) => update({ at: readTime(e.target.value) })}
                    />
                  )}
                  {a.platform === "youtube" && (
                    <p className="text-xs text-muted-foreground">YouTube title · {shortTitle(d.caption ?? draft.caption, video.label)}</p>
                  )}
                  {d.caption === undefined ? (
                    <button className="text-xs text-muted-foreground hover:underline" onClick={() => update({ caption: draft.caption })}>
                      Customize description
                    </button>
                  ) : (
                    <div>
                      <textarea
                        aria-label={"Description for " + name}
                        rows={2}
                        className={field}
                        value={d.caption}
                        onChange={(e) => update({ caption: e.target.value })}
                      />
                      <button className="text-xs underline" onClick={() => update({ caption: undefined })}>
                        Use shared description
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {remaining > 0 && destinations.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer py-1 font-medium text-violet-700 dark:text-violet-300">
              Use these settings for the next {remaining}
            </summary>
            <div className="mt-1 space-y-2">
              <p>Copy accounts, audience and timing to the other unchecked videos. Keep their descriptions and notes.</p>
              {scheduled && (
                <label className="flex items-center gap-1.5">
                  <CalendarClock className="size-4" />
                  Space videos
                  <input
                    type="number"
                    min={1}
                    value={interval || ""}
                    className={field + " !w-16"}
                    onChange={(e) => setIntervalDays(Number(e.target.value))}
                  />
                  days apart
                </label>
              )}
              <Button
                variant="outline"
                size="sm"
                disabled={destinations.some((d) => d.at === null) || (scheduled && (!Number.isSafeInteger(interval) || interval < 1))}
                onClick={() => onSpread(scheduled ? interval : 0)}
              >
                <Copy />
                Apply to {remaining} unchecked
              </Button>
            </div>
          </details>
        )}
      </section>
      <div>
        <button
          className="flex items-center gap-2 text-sm"
          aria-expanded={showNotes || !!draft.note}
          onClick={() => {
            setShowNotes(true);
            requestAnimationFrame(() => noteRef.current?.focus());
          }}
        >
          <NotebookPen className="size-4" />
          Review note <kbd className="text-xs text-muted-foreground">C</kbd>
        </button>
        <textarea
          ref={noteRef}
          aria-label="Review note"
          placeholder="What needs fixing?"
          rows={3}
          hidden={!showNotes && !draft.note}
          className={input + " mt-2"}
          value={draft.note}
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
        />
      </div>
      {warnings.map((message, i) => (
        <p key={i} className="text-xs text-amber-700 dark:text-amber-400">
          {message}
        </p>
      ))}
    </>
  );
}
