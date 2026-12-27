import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { destinationName, type CalendarPost, type Plan } from "@contracts/social";
import type { Trial } from "@contracts/publish";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { undoable } from "@/lib/undo";
import { Alert, base, card, input, muted, social, useAction, type Panel } from "./shared";
import { UnavailablePlatforms } from "./UnavailablePlatforms";

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join("-");
const time = (d: Date) => pad(d.getHours()) + ":" + pad(d.getMinutes());
const local = (d: Date) => dayKey(d) + "T" + time(d);
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const status = {
  scheduled: "Scheduled",
  running: "Publishing",
  done: "Published",
  failed: "Failed",
  cancelled: "Cancelled",
  unconfirmed: "Check account",
};
const planOf = (p: CalendarPost): Plan => ({
  at: p.at,
  itemId: p.itemId,
  versionId: p.versionId,
  account: p.account,
  caption: p.caption,
  trial: p.trial ?? undefined,
});
const identify = (p: CalendarPost) => ({ id: p.id, revision: p.revision });

export function Calendar(props: Panel) {
  const { home, account, editable, refresh } = props;
  const [query, setQuery] = useSearchParams();
  const [day, setDay] = useState(() => new Date());
  const [open, setOpen] = useState<true | CalendarPost | null>(query.has("item") ? true : null);
  const today = new Date();
  const year = day.getFullYear(),
    month = day.getMonth();
  const start = (new Date(year, month, 1).getDay() + 6) % 7;
  const count = Math.ceil((start + new Date(year, month + 1, 0).getDate()) / 7) * 7;
  const posts = home.posts.filter((p) => (!account || p.account === account) && p.state !== "cancelled");
  const byDay = new Map<string, CalendarPost[]>();
  for (const p of posts) {
    const key = dayKey(new Date(p.at));
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key)!.push(p);
  }
  const agenda = byDay.get(dayKey(day)) ?? [];
  const upcoming = posts.filter((p) => p.state === "scheduled").slice(0, 4);
  const cancel = useAction();
  function close(at?: number) {
    setOpen(null);
    if (query.has("item")) setQuery({}, { replace: true });
    if (at) {
      setDay(new Date(at));
      refresh();
    }
  }
  function remove(post: CalendarPost) {
    void cancel.run(
      () => social("/cancel", identify(post)),
      () => {
        refresh();
        undoable("Schedule cancelled", () => social("/schedule", { plans: [planOf(post)] }).then(refresh));
      },
    );
  }
  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <section className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center gap-1">
          <Button variant="ghost" size="icon-sm" aria-label="Previous month" onClick={() => setDay(new Date(year, month - 1, 1))}>
            <ChevronLeft />
          </Button>
          <h2 className="text-center text-sm font-medium sm:min-w-36 sm:text-base">{day.toLocaleString(undefined, { month: "long", year: "numeric" })}</h2>
          <Button variant="ghost" size="icon-sm" aria-label="Next month" onClick={() => setDay(new Date(year, month + 1, 1))}>
            <ChevronRight />
          </Button>
          <Button variant="outline" size="sm" className="px-2" onClick={() => setDay(today)}>
            Today
          </Button>
          {editable && (
            <Button className="ml-auto px-2" size="sm" onClick={() => setOpen(true)}>
              <Plus className="hidden sm:block" /> Schedule
            </Button>
          )}
        </div>
        <div className="grid grid-cols-7 overflow-hidden rounded-xl border">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
            <div key={d} className="bg-muted/50 p-2 text-center text-xs text-muted-foreground">
              {d}
            </div>
          ))}
          {Array.from({ length: count }, (_, n) => {
            const date = new Date(year, month, n - start + 1);
            const key = dayKey(date);
            const events = byDay.get(key) ?? [];
            const selected = key === dayKey(day);
            return (
              <button
                type="button"
                key={key}
                onClick={() => setDay(date)}
                aria-label={date.toDateString() + ", " + events.length + " posts"}
                aria-pressed={selected}
                className={
                  "flex min-h-16 min-w-0 flex-col items-center gap-1 border-t p-1 text-xs hover:bg-muted/60 sm:min-h-24 sm:items-start sm:p-1.5 " +
                  (n % 7 ? "border-l " : "") +
                  (selected ? "bg-violet-500/10 ring-2 ring-inset ring-violet-500 " : "") +
                  (date.getMonth() !== month ? "text-muted-foreground" : "")
                }
              >
                <span className={"grid size-6 place-items-center rounded-full " + (key === dayKey(today) ? "bg-violet-600 font-semibold text-white" : "")}>
                  {date.getDate()}
                </span>
                {events.length > 0 && <span className="text-violet-500 sm:hidden">{events.length}</span>}
                {events.slice(0, 2).map((p) => (
                  <span
                    key={p.id}
                    className={
                      "hidden w-full truncate rounded px-1 py-0.5 text-left sm:block " +
                      (p.state === "failed" || p.state === "unconfirmed"
                        ? "bg-red-500/15"
                        : p.platform === "instagram"
                          ? "bg-fuchsia-500/15"
                          : "bg-blue-500/15")
                    }
                  >
                    {p.platform === "instagram" ? "IG" : "FB"} {time(new Date(p.at))} · {p.title}
                  </span>
                ))}
                {events.length > 2 && <span className="hidden sm:inline">+{events.length - 2}</span>}
              </button>
            );
          })}
        </div>
        <div className={"flex flex-wrap items-center gap-4 " + muted}>
          <span>
            <span className="text-fuchsia-500">●</span> Instagram
          </span>
          <span>
            <span className="text-blue-500">●</span> Facebook
          </span>
          <span className="ml-auto">{zone}</span>
        </div>
        <UnavailablePlatforms />
      </section>
      <aside className="min-w-0 space-y-4">
        <section className={card}>
          <h2 className="font-medium">{day.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</h2>
          <Alert error={cancel.error} />
          {!agenda.length && <p className={muted}>No posts for this day.</p>}
          {agenda.map((p) => {
            const v = home.videos.find((v) => v.itemId === p.itemId && v.versionId === p.versionId);
            return (
              <article className="space-y-1.5 border-t pt-3 text-sm" key={p.id}>
                <p className="flex justify-between gap-2 font-medium">
                  <span>
                    {time(new Date(p.at))}
                    {p.trial && " · Trial"}
                  </span>
                  <span>{status[p.state]}</span>
                </p>
                <p className="break-words">
                  {v ? (
                    <Link className="underline" to={"/finals/" + v.pieceId}>
                      {p.title} · {p.label}
                    </Link>
                  ) : (
                    p.title + " · " + p.label
                  )}
                </p>
                <p className={muted}>{destinationName(p)}</p>
                {p.caption && <p className="line-clamp-3 whitespace-pre-line break-words">{p.caption}</p>}
                {p.error && <p className="text-amber-600">{p.error}</p>}
                {p.url && (
                  <a className="underline" target="_blank" rel="noreferrer" href={p.url}>
                    View post
                  </a>
                )}
                {editable && p.state === "scheduled" && (
                  <div className="flex gap-2">
                    {v && (
                      <Button variant="outline" size="sm" disabled={cancel.busy} onClick={() => setOpen(p)}>
                        Edit
                      </Button>
                    )}
                    <Button variant="ghost" size="sm" disabled={cancel.busy} onClick={() => remove(p)}>
                      Cancel schedule
                    </Button>
                  </div>
                )}
              </article>
            );
          })}
        </section>
        {!!upcoming.length && (
          <section className={card}>
            <h2 className="font-medium">Up next</h2>
            {upcoming.map((p) => (
              <button key={p.id} className="block w-full truncate text-left text-sm hover:underline" onClick={() => setDay(new Date(p.at))}>
                <span className="block text-xs text-muted-foreground">
                  {new Date(p.at).toLocaleDateString()} · {time(new Date(p.at))} · {destinationName(p)}
                </span>
                {p.title} · {p.label}
              </button>
            ))}
          </section>
        )}
        <Link to={base + "replies"} className="block px-1 text-sm underline">
          Set up comment replies
        </Link>
      </aside>
      {editable && open && <Composer {...props} day={day} edit={open === true ? undefined : open} close={close} />}
    </div>
  );
}

type Draft = { at: string; caption: string; trial?: Trial };
function Composer({ home, account, day, edit, close }: Panel & { day: Date; edit?: CalendarPost; close: (at?: number) => void }) {
  const [query] = useSearchParams();
  const requested = query.get("item");
  const [item, setItem] = useState(edit?.itemId ?? requested ?? "");
  const video = home.videos.find(
    (v) =>
      v.itemId === item &&
      (!edit || v.versionId === edit.versionId) &&
      (requested !== item || !query.has("version") || query.get("version") === v.versionId),
  );
  const [version, setVersion] = useState(video?.versionId);
  const save = useAction();
  const next = new Date(day);
  next.setHours(10, 0, 0, 0);
  if (next.getTime() < Date.now() && dayKey(day) === dayKey(new Date())) next.setHours(new Date().getHours() + 1);
  const choices = home.accounts.filter((a) => !edit || a.key === edit.account).sort((a, b) => Number(b.key === account) - Number(a.key === account));
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => {
    const initial: Record<string, Draft> = {};
    if (edit) initial[edit.account] = { at: local(new Date(edit.at)), caption: edit.caption, trial: edit.trial ?? undefined };
    const trial = choices.find((a) => a.key === query.get("account") && a.platform === "instagram");
    if (!edit && query.get("trial") && video && trial && !["missing", "expired"].includes(trial.publishingPermission ?? "")) {
      initial[trial.key] = { at: local(next), caption: video.caption, trial: "manual" };
    }
    return initial;
  });
  const selected = Object.keys(drafts);
  const valid = video && version === video.versionId;
  function change(key: string, patch?: Partial<Draft>) {
    const all = { ...drafts };
    if (patch) all[key] = { ...(all[key] ?? { at: local(next), caption: video?.caption ?? "" }), ...patch };
    else delete all[key];
    setDrafts(all);
  }
  function submit() {
    if (!valid || !selected.length) return;
    void save.run(async () => {
      const plans = selected.map((key): Plan => {
        const draft = drafts[key]!;
        const at = new Date(draft.at);
        if (local(at) !== draft.at || at.getTime() <= Date.now()) throw new Error("Choose a future time in " + zone + ".");
        return { ...draft, account: key, itemId: item, versionId: version, at: at.getTime() };
      });
      await social("/schedule", { plans, ...(edit && identify(edit)) });
      return Math.min(...plans.map((p) => p.at));
    }, close);
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.busy) close();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogTitle>{edit ? "Edit schedule" : "Schedule a Reel"}</DialogTitle>
        <DialogDescription>Set a time and caption for each destination in {zone}. Keep the server running at publish time.</DialogDescription>
        <fieldset disabled={save.busy} className="min-w-0 space-y-4">
          <label className="block space-y-1 text-sm">
            Finals video
            <select
              className={input}
              disabled={!!edit}
              value={item}
              onChange={(e) => {
                setItem(e.target.value);
                setVersion(home.videos.find((v) => v.itemId === e.target.value)?.versionId);
                setDrafts({});
              }}
            >
              <option value="">Choose a version</option>
              {home.videos.map((v) => (
                <option key={v.itemId} value={v.itemId}>
                  {v.title} · {v.label}
                </option>
              ))}
            </select>
          </label>
          {!home.videos.length && (
            <Link className="text-sm underline" to="/finals">
              Add a video in Finals
            </Link>
          )}
          {item && !valid && <Alert error="The video changed. Check this version in Finals." />}
          {valid && (
            <Link className="text-sm underline" to={"/finals/" + video.pieceId}>
              Review video in Finals
            </Link>
          )}
          {choices.map((a) => {
            const draft = drafts[a.key];
            const blocked = a.publishingPermission === "expired" || a.publishingPermission === "missing";
            return (
              <div className={card} key={a.key}>
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input
                    type="checkbox"
                    checked={!!draft}
                    disabled={!!edit || !valid || blocked}
                    onChange={(e) =>
                      change(a.key, e.target.checked ? (a.platform === "instagram" && query.get("trial") ? { trial: "manual" } : {}) : undefined)
                    }
                  />
                  {destinationName(a)}
                </label>
                {draft && !a.publishingPermission && (
                  <p className={muted}>
                    Publishing permission is unverified.{" "}
                    <Link className="underline" to="/settings/connectors">
                      Sign in again
                    </Link>
                  </p>
                )}
                {blocked && (
                  <Link to="/settings/connectors" className="text-sm underline">
                    Sign in again to allow publishing
                  </Link>
                )}
                {draft && home.posts.some((p) => p.itemId === item && p.account === a.key && p.state === "unconfirmed") && (
                  <p className="text-sm text-amber-600">An earlier attempt may be live. Check the account before scheduling again.</p>
                )}
                {draft && (
                  <>
                    <input
                      className={input}
                      type="datetime-local"
                      aria-label={"Publish time for " + destinationName(a)}
                      value={draft.at}
                      onChange={(e) => change(a.key, { at: e.target.value })}
                    />
                    {a.platform === "instagram" && (
                      <select
                        aria-label="Reel type"
                        className={input}
                        value={draft.trial ?? ""}
                        onChange={(e) => change(a.key, { trial: (e.target.value || undefined) as Trial | undefined })}
                      >
                        <option value="">Regular Reel</option>
                        <option value="manual">Trial · share with followers manually</option>
                        <option value="auto">Trial · let Instagram share if it performs well</option>
                      </select>
                    )}
                    <textarea
                      aria-label={"Caption for " + destinationName(a)}
                      className={input}
                      rows={3}
                      maxLength={2200}
                      placeholder="Caption"
                      value={draft.caption}
                      onChange={(e) => change(a.key, { caption: e.target.value })}
                    />
                  </>
                )}
              </div>
            );
          })}
          {!choices.length && (
            <Link className="text-sm underline" to="/settings/connectors">
              Connect an Instagram account or Facebook Page
            </Link>
          )}
          {!edit && <UnavailablePlatforms />}
          <Alert error={save.error} />
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => close()}>
              Back
            </Button>
            <Button onClick={submit} disabled={!valid || !selected.length || selected.some((key) => !choices.find((a) => a.key === key))}>
              {edit ? "Save changes" : selected.length > 1 ? "Schedule " + selected.length + " posts" : "Schedule post"}
            </Button>
          </div>
        </fieldset>
      </DialogContent>
    </Dialog>
  );
}
