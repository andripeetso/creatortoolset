import { useState } from "react";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { POST_LIMIT, type Trial } from "@contracts/publish";
import { destinationName, type BatchPlan, type BatchResult, type SocialHome, type SocialVideo } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Alert, input, muted, social, useAction, when } from "./shared";
import { dayKey, fillSlots, thumb, usualTimes, zone } from "./planning";

type Props = {
  home: SocialHome;
  account: string;
  day: Date;
  close: (at?: number, view?: undefined, accounts?: string[]) => void;
};

export function Series({ home, account, day, close }: Props) {
  const choices = home.accounts.filter((a) => a.publishingPermission !== "expired" && a.publishingPermission !== "missing");
  const [key, setKey] = useState(account || choices.find((a) => a.here && a.platform === "instagram")?.key || choices[0]?.key || "");
  const target = choices.find((a) => a.key === key);
  const [trial, setTrial] = useState<Trial | "">("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<SocialVideo[]>([]);
  const [start, setStart] = useState(dayKey(+day < Date.now() ? new Date() : day));
  const suggested = usualTimes(home.posts, key);
  const [times, setTimes] = useState<string[]>(suggested.length ? suggested : ["09:00", "18:00"]);
  const save = useAction();
  const needle = search.toLowerCase().trim();
  const matches = home.videos.filter((v) => (v.title + " " + v.label).toLowerCase().includes(needle));
  const used = new Set(home.posts.filter((p) => p.account === key && p.state !== "cancelled" && p.state !== "failed").map((p) => p.versionId));
  const picked = new Set(selected.map((v) => v.versionId));
  const slots = fillSlots(start, times, Math.max(1, selected.length), home.posts, key, Date.now());
  const valid =
    target &&
    slots.length === selected.length &&
    selected.length > 0 &&
    new Set(times).size === times.length &&
    selected.every((v) => !used.has(v.versionId) && v.caption.length <= POST_LIMIT);
  function move(index: number, by: number) {
    const next = selected.slice();
    next.splice(index + by, 0, ...next.splice(index, 1));
    setSelected(next);
  }
  function submit() {
    if (!target || !valid || save.busy) return;
    const plans: BatchPlan[] = selected.map(({ itemId, pieceId, versionId, caption }, i) => ({
      itemId,
      pieceId,
      versionId,
      caption,
      account: key,
      handle: target.handle,
      at: slots[i]!,
      trial: trial || undefined,
    }));
    void save.run(
      async () => {
        const { results } = await social<BatchResult>("/batch", { plans, confirm: true });
        const issue = results.findIndex((r) => r.error);
        if (issue >= 0) throw new Error(selected[issue]!.label + " · " + results[issue]!.error);
        if (results.length !== plans.length || results.some((r) => !r.id)) throw new Error("Check the queue before trying again.");
      },
      () => close(slots[0], undefined, [key]),
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.busy) close();
      }}
    >
      <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
        <div className="shrink-0 space-y-1 border-b p-4">
          <DialogTitle>Plan a series</DialogTitle>
          <DialogDescription>Fill the next open times in {zone} and skip slots already taken on this account.</DialogDescription>
        </div>
        <div className="min-h-0 overflow-y-auto">
          <fieldset disabled={save.busy} className="min-w-0 space-y-4 p-4 text-sm">
            <div className="grid gap-3 sm:grid-cols-3">
              <label>
                Account
                <select
                  value={key}
                  className={input}
                  onChange={(e) => {
                    setKey(e.target.value);
                    if (choices.find((a) => a.key === e.target.value)?.platform !== "instagram") setTrial("");
                  }}
                >
                  {!target && <option value={key}>Choose an account</option>}
                  {choices.map((a) => (
                    <option key={a.key} value={a.key}>
                      {destinationName(a)}
                    </option>
                  ))}
                </select>
              </label>
              {target?.platform === "instagram" && (
                <label>
                  Reel type
                  <select className={input} value={trial} onChange={(e) => setTrial(e.target.value as Trial | "")}>
                    <option value="">Regular Reel</option>
                    <option value="manual">Manual trial</option>
                    <option value="auto">Automatic trial</option>
                  </select>
                </label>
              )}
              <label>
                Start date
                <input type="date" min={dayKey(new Date())} className={input} value={start} onChange={(e) => setStart(e.target.value)} />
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
            {slots[0] && target && !selected.length && (
              <p className={muted}>
                Next opening on @{target.handle} · {when(slots[0])}
              </p>
            )}
            {new Set(times).size !== times.length && <Alert error="Choose a different time for each post." />}
            <div className="grid min-w-0 gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              <div className="min-w-0 space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="font-medium">Finals</h3>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!matches.some((v) => !picked.has(v.versionId) && !used.has(v.versionId))}
                    onClick={() => {
                      const next = new Map(selected.map((v) => [v.versionId, v]));
                      for (const v of matches) if (!next.has(v.versionId) && !used.has(v.versionId)) next.set(v.versionId, v);
                      setSelected([...next.values()]);
                    }}
                  >
                    Add available
                  </Button>
                </div>
                <input
                  type="search"
                  value={search}
                  placeholder="Search Finals"
                  aria-label="Search Finals"
                  className={input}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <div className="max-h-56 divide-y overflow-auto rounded-lg border sm:max-h-80">
                  {!matches.length && <p className="p-3">No videos</p>}
                  {matches.map((v) => (
                    <button
                      key={v.itemId}
                      disabled={used.has(v.versionId) || picked.has(v.versionId)}
                      onClick={() => setSelected([...selected, v])}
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
                </div>
              </div>
              <div className="min-w-0 space-y-2">
                <h3 className="py-1.5 font-medium">Posting order · {selected.length}</h3>
                {!selected.length && (
                  <p className="rounded-lg border border-dashed p-6 text-center text-muted-foreground">Choose videos from Finals</p>
                )}
                {selected.map((v, i) => (
                  <div className="rounded-lg border p-2" key={v.versionId}>
                    <div className="flex items-center gap-1">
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
                        onClick={() => setSelected(selected.filter((_, n) => n !== i))}
                      >
                        <X />
                      </Button>
                    </div>
                    {used.has(v.versionId) && <Alert error="Already in the queue or history for this account." />}
                    <details>
                      <summary className="cursor-pointer text-xs text-muted-foreground">
                        Post description · {v.caption.length}/{POST_LIMIT}
                      </summary>
                      <textarea
                        className={input + " mt-2 h-28"}
                        aria-label={"Post description for " + v.label}
                        value={v.caption}
                        onChange={(e) => setSelected(selected.map((item, n) => (n === i ? { ...item, caption: e.target.value } : item)))}
                      />
                    </details>
                  </div>
                ))}
              </div>
            </div>
          </fieldset>
        </div>
        <div className="shrink-0 space-y-2 border-t bg-background p-4">
          <Alert error={save.error} />
          <div className="flex flex-wrap items-center justify-end gap-2">
            {target && (
              <span className="mr-auto text-sm">
                @{target.handle} · {trial === "manual" ? "Manual trial" : trial === "auto" ? "Automatic trial" : "Regular Reel"}
              </span>
            )}
            <Button variant="outline" disabled={save.busy} onClick={() => close()}>
              Cancel
            </Button>
            <Button disabled={!valid || save.busy} onClick={submit}>
              {save.busy ? "Scheduling…" : "Schedule " + selected.length + (selected.length === 1 ? " post" : " posts")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
