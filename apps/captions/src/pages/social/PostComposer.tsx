import { DescriptionDraft } from "./DescriptionDraft";
import { occupiedMinutes, openings, type PostingTimes } from "@contracts/posting-times";
import { useRef, useState } from "react";
import { ChevronDown, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  POST_LIMIT,
  shortTitle,
  type DestinationOptions,
  type PendingPost,
  type Publication,
  type PublishAccount,
  type PublishView,
} from "@contracts/publish";
import { destinationName, type CalendarPost, type Plan, type SocialVideo } from "@contracts/social";
import { publishItem } from "@/lib/library";
import { Alert, input, muted, social, useAction, when } from "./shared";

const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
type Draft = DestinationOptions & { selected: boolean; at: string; instant?: number; lateMinutes?: number };
type Video = Pick<SocialVideo, "itemId" | "versionId">;
const keyOf = (v: Video) => JSON.stringify([v.itemId, v.versionId]);
const blocked = (a: PublishAccount) => a.publishingPermission === "expired" || a.publishingPermission === "missing";
type Props = {
  videos: SocialVideo[];
  accounts: PublishAccount[];
  pending: PendingPost[];
  history: Publication[];
  initial?: Video;
  day: Date;
  initialAt?: number;
  schedules?: PostingTimes[];
  edit?: CalendarPost;
  fixed?: boolean;
  account?: string;
  trial?: boolean;
  later: boolean;
  close: (at?: number, view?: PublishView, accounts?: string[]) => void;
};

export function PostComposer({
  videos,
  accounts,
  pending,
  history,
  initial,
  day,
  initialAt,
  schedules,
  edit,
  fixed,
  account,
  trial,
  later: startLater,
  close,
}: Props) {
  const opener = useRef(document.activeElement);
  const [selected, setSelected] = useState(initial ? keyOf(initial) : "");
  const [later, setLater] = useState(startLater);
  const [preview, setPreview] = useState(false);
  const [search, setSearch] = useState("");
  const save = useAction();
  const video = videos.find((v) => keyOf(v) === selected);
  const choices = accounts.filter((a) => !edit || a.key === edit.account).sort((a, b) => Number(b.key === account) - Number(a.key === account));
  const date = new Date(day);
  date.setHours(10, 0, 0, 0);
  if (date.getTime() <= Date.now() && day.toDateString() === new Date().toDateString()) date.setHours(new Date().getHours() + 1);
  const latestId = (v: SocialVideo, key: string) => history.find((p) => p.account === key && p.versionId === v.versionId)?.id ?? null;
  function nextOpening(key: string) {
    const saved = schedules?.find((s) => s.account === key);
    if (!saved) return;
    const occupied = occupiedMinutes(pending, key, edit?.id);
    return openings(saved, Math.max(Date.now() + 1, +new Date(day).setHours(0, 0, 0, 0)), 1, occupied)[0];
  }
  const base = (v: SocialVideo, key: string): Draft => {
    const at = initialAt ?? nextOpening(key);
    return { selected: true, instant: at, at: local(at ? new Date(at) : date), caption: v.caption, previous: latestId(v, key) };
  };
  // Preserve every cut's edits independently, including unchecked destinations.
  const [drafts, setDrafts] = useState<Record<string, Record<string, Draft>>>(() => {
    if (!video) return {};
    if (edit)
      return {
        [selected]: {
          [edit.account]: {
            selected: true,
            at: local(new Date(edit.at)),
            instant: edit.at,
            previous: latestId(video, edit.account),
            ...(!startLater && edit.revision && { pending: { action: "replace" as const, revisions: [edit.revision] } }),
            caption: edit.caption,
            trial: edit.trial ?? undefined,
            lateMinutes: edit.lateMinutes ?? undefined,
          },
        },
      };
    const available = choices.filter((a) => !blocked(a));
    const here = available.filter((a) => a.here);
    const chosen = trial
      ? available.find((a) => a.key === account && a.platform === "instagram")
      : account && !fixed
        ? available.find((a) => a.key === account)
        : fixed && here.length === 1
          ? here[0]
          : fixed && available.length === 1
            ? available[0]
            : undefined;
    return chosen ? { [selected]: { [chosen.key]: { ...base(video, chosen.key), trial: trial ? "manual" : undefined } } } : {};
  });
  const current = drafts[selected] ?? {};
  function change(key: string, patch: Partial<Draft>) {
    if (!video) return;
    setDrafts((all) => ({ ...all, [selected]: { ...all[selected], [key]: { ...(all[selected]?.[key] ?? base(video, key)), ...patch } } }));
  }
  const keys = Object.keys(current).filter((key) => current[key]?.selected);
  const unavailable = keys.some((key) => !choices.some((a) => a.key === key));
  const waiting = (key: string) => pending.filter((p) => p.account === key && p.versionId === video?.versionId && (!later || p.id !== edit?.id));
  const attempts = (key: string) =>
    history.filter((p) => p.account === key && (p.versionId ? p.versionId === video?.versionId : p.itemId === video?.itemId));
  const conflict = (key: string) => {
    const d = current[key]!;
    const latest = attempts(key)[0];
    const list = waiting(key);
    return (
      d.caption.length > POST_LIMIT ||
      latest?.state === "running" ||
      (!later && video && d.previous !== latestId(video, key)) ||
      (latest?.state === "unconfirmed" && d.retry !== latest.id) ||
      (!later &&
        (list.length > 0 || !!d.pending) &&
        (!d.pending || d.pending.revisions.length !== list.length || list.some((p) => !d.pending?.revisions.includes(p.revision))))
    );
  };
  function submit() {
    if (!video || save.busy || !keys.length) return;
    const titleFor = (key: string, caption: string) =>
      choices.find((a) => a.key === key)?.platform === "youtube" ? shortTitle(caption, video.label) : undefined;
    void save.run(
      async () => {
        if (!later) {
          const destinations: Record<string, DestinationOptions> = {};
          for (const key of keys) {
            const { trial, caption, pending, retry, previous } = current[key]!;
            destinations[key] = { trial, caption, pending, previous, retry, reviewedTitle: titleFor(key, caption) };
          }
          const view = await publishItem(video.libraryId, video.pieceId, video.itemId, { accounts: keys, versionId: video.versionId, destinations });
          return { at: Date.now(), view };
        }
        const plans = keys.map((key): Plan => {
          const draft = current[key]!;
          const at = new Date(draft.instant ?? draft.at);
          if (!Number.isFinite(at.getTime()) || local(at) !== draft.at || at.getTime() <= Date.now())
            throw new Error("Choose a future time in " + zone + ".");
          return {
            account: key,
            itemId: video.itemId,
            versionId: video.versionId,
            caption: draft.caption,
            reviewedTitle: titleFor(key, draft.caption),
            trial: draft.trial,
            at: at.getTime(),
            lateMinutes: draft.lateMinutes,
            retry: draft.retry,
          };
        });
        await social("/schedule", { plans, ...(edit?.state === "scheduled" && { id: edit.id, revision: edit.revision }) });
        return { at: Math.min(...plans.map((p) => p.at)), view: undefined };
      },
      (result) => close(result.at, result.view, keys),
    );
  }
  const action =
    later && edit?.state === "scheduled"
      ? "Save changes"
      : later
        ? keys.length > 1
          ? "Schedule " + keys.length + " posts"
          : "Schedule post"
        : keys.length > 1
          ? "Publish " + keys.length + " posts"
          : "Publish now";
  const filtered = videos.filter((v) => keyOf(v) === selected || (v.title + " " + v.label).toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.busy) close();
      }}
    >
      <DialogContent
        className="flex max-h-[92dvh] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
        onCloseAutoFocus={(e) => {
          if (opener.current instanceof HTMLElement && opener.current.isConnected) {
            e.preventDefault();
            opener.current.focus();
          }
        }}
      >
        <div className="space-y-1 border-b px-4 py-3 sm:px-5">
          <DialogTitle>{edit && later ? "Edit schedule" : later ? "Schedule a Reel or Short" : "Publish a Reel or Short"}</DialogTitle>
          <DialogDescription>
            {later ? "Times in " + zone + ". Keep the server running at publish time." : "Each video goes live after processing."}
          </DialogDescription>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-5">
          <fieldset className="min-w-0 space-y-4" disabled={save.busy}>
            {!fixed && !edit && (
              <div className="space-y-2">
                {videos.length > 8 && (
                  <input
                    type="search"
                    value={search}
                    className={input}
                    placeholder="Find a video or cut"
                    aria-label="Find a video or cut"
                    onChange={(e) => setSearch(e.target.value)}
                  />
                )}
                <select
                  aria-label="Finals video"
                  className={input}
                  value={selected}
                  onChange={(e) => {
                    const next = e.target.value;
                    const cut = videos.find((v) => keyOf(v) === next);
                    const destination = choices.find((a) => a.key === account && !blocked(a));
                    if (cut && destination && !drafts[next] && !trial) {
                      setDrafts((all) => ({ ...all, [next]: { [destination.key]: base(cut, destination.key) } }));
                    }
                    setSelected(next);
                    setPreview(false);
                  }}
                >
                  <option value="">Choose a version</option>
                  {filtered.map((v) => (
                    <option key={v.itemId} value={keyOf(v)}>
                      {v.title} · {v.label}
                      {v.winner ? " · Winner" : ""}
                    </option>
                  ))}
                </select>
                {!videos.length && (
                  <a className="text-sm underline" href="/finals">
                    Add a video in Finals
                  </a>
                )}
              </div>
            )}
            {selected && !video && <Alert error="This video changed. Review the current version in Finals." />}
            {video && (
              <div className="space-y-2">
                <button
                  type="button"
                  className="flex w-full items-center gap-3 text-left text-sm"
                  aria-expanded={preview}
                  onClick={() => setPreview(!preview)}
                >
                  <img
                    key={video.versionId}
                    alt=""
                    onError={(e) => {
                      e.currentTarget.hidden = true;
                    }}
                    className="h-16 w-12 shrink-0 rounded-md bg-muted object-cover"
                    src={"/api/library/media/" + encodeURIComponent(video.versionId) + "/thumb"}
                  />
                  <span className="min-w-0 flex-1 break-words">
                    <strong className="block">{video.title}</strong>
                    {video.label}
                  </span>
                  <span className="flex items-center gap-1 text-xs underline">
                    {preview ? <ChevronDown size={14} /> : <Play size={14} />}
                    {preview ? "Hide" : "Review"}
                  </span>
                </button>
                {preview && (
                  <video
                    key={video.versionId}
                    aria-label={video.label}
                    src={"/api/library/media/" + encodeURIComponent(video.versionId) + "/play"}
                    controls
                    playsInline
                    className="max-h-72 w-full rounded-lg bg-black"
                  />
                )}
              </div>
            )}
            {!edit && (
              <div role="group" aria-label="Posting time" className="flex gap-1 rounded-lg bg-muted p-1">
                {[false, true].map((value) => (
                  <Button
                    key={String(value)}
                    type="button"
                    size="sm"
                    className="flex-1"
                    aria-pressed={later === value}
                    variant={later === value ? "outline" : "ghost"}
                    onClick={() => setLater(value)}
                  >
                    {value ? "Schedule" : "Now"}
                  </Button>
                ))}
              </div>
            )}
            {unavailable && <Alert error="An account was disconnected. Close and reopen to choose accounts again." />}
            {choices.map((a) => {
              const d = current[a.key];
              const name = destinationName(a);
              const last = attempts(a.key)[0];
              const list = waiting(a.key);
              const uncertain = last?.state === "unconfirmed";
              return (
                <div key={a.key} className={"min-w-0 space-y-3 rounded-xl border p-3 " + (d?.selected ? "border-violet-500/60" : "")}>
                  <label className="flex items-center gap-2.5 break-words text-sm font-medium">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-violet-600"
                      disabled={!!edit || !video || (blocked(a) && !d?.selected)}
                      checked={!!d?.selected}
                      onChange={(e) =>
                        change(a.key, {
                          selected: e.target.checked,
                          ...(!d && trial && a.platform === "instagram" ? { trial: "manual" as const } : {}),
                        })
                      }
                    />
                    <span className="min-w-0">
                      {name}
                      <span className="block text-xs font-normal text-muted-foreground">{a.workspace}</span>
                    </span>
                  </label>
                  {a.publishingCheckFailed && <p className={muted}>Last check failed. Using previously verified Page access.</p>}
                  {(blocked(a) || (d?.selected && !a.publishingPermission)) && (
                    <p className={muted} role="alert">
                      {blocked(a) ? "Publishing permission is missing or expired. " : "Publishing permission hasn’t been verified. "}
                      <a className="underline" href="/settings/connectors">
                        Sign in again
                      </a>
                    </p>
                  )}
                  {d?.selected && (
                    <>
                      {a.platform === "instagram" && (
                        <label className="block text-sm">
                          Audience
                          <select
                            aria-label="Reel type"
                            className={input}
                            value={d.trial ?? ""}
                            onChange={(e) => change(a.key, { trial: (e.target.value || undefined) as Draft["trial"] })}
                          >
                            <option value="">Regular Reel</option>
                            <option value="manual">Manual trial</option>
                            <option value="auto">Automatic trial</option>
                          </select>
                          {d.trial && (
                            <span className="mt-1 block text-xs text-muted-foreground">
                              {d.trial === "manual"
                                ? "Non-followers first. Share with followers yourself in Instagram."
                                : "Non-followers first. Instagram can share with followers if it performs well."}
                            </span>
                          )}
                        </label>
                      )}
                      <label className="block text-sm">
                        Post description
                        <textarea
                          aria-label={"Post description for " + name}
                          className={input}
                          rows={3}
                          value={d.caption}
                          onChange={(e) => change(a.key, { caption: e.target.value })}
                        />
                        <span className={"block text-right text-xs " + (d.caption.length > POST_LIMIT ? "text-red-500" : "text-muted-foreground")}>
                          {d.caption.length} / {POST_LIMIT}
                        </span>
                      </label>
                      {a.platform === "youtube" && (
                        <p className={muted}>
                          <strong>YouTube title · {shortTitle(d.caption, video?.label ?? "")}</strong>
                          <span className="block">
                            The first line also becomes the title, up to 100 characters. Use a square or vertical video up to three minutes long.
                          </span>
                        </p>
                      )}
                      {video && (
                        <DescriptionDraft video={video} account={a.key} caption={d.caption} apply={(caption) => change(a.key, { caption })} />
                      )}
                      {later && schedules?.some((s) => s.account === a.key && s.slots.length > 0) && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            const at = nextOpening(a.key);
                            if (at) change(a.key, { at: local(new Date(at)), instant: at });
                          }}
                        >
                          Use next opening
                        </Button>
                      )}
                      {later && (
                        <div className="grid min-w-0 gap-2 text-sm sm:grid-cols-2">
                          <label className="min-w-0">
                            Publish time
                            <input
                              type="datetime-local"
                              aria-label={"Publish time for " + name}
                              className={input}
                              value={d.at}
                              onChange={(e) => change(a.key, { at: e.target.value, instant: undefined })}
                            />
                          </label>
                          <label className="min-w-0">
                            If the server is late
                            <select
                              className={input}
                              value={d.lateMinutes ?? ""}
                              onChange={(e) => change(a.key, { lateMinutes: Number(e.target.value) || undefined })}
                            >
                              <option value="">Send when available</option>
                              <option value="15">Skip after 15 minutes</option>
                              <option value="60">Skip after 1 hour</option>
                              <option value="1440">Skip after 24 hours</option>
                            </select>
                          </label>
                        </div>
                      )}
                      {!later && d.pending && !list.length && (
                        <Alert error="The schedule changed. Check the account and reopen the form before posting again." />
                      )}
                      {list.length > 0 && (
                        <div className="space-y-2 text-sm">
                          <p>Already scheduled for {list.map((p) => when(p.at)).join(", ")}.</p>
                          {!later && (
                            <select
                              className={input}
                              aria-label={"Scheduled posts on " + name}
                              value={
                                d.pending?.revisions.length === list.length && list.every((p) => d.pending?.revisions.includes(p.revision))
                                  ? d.pending.action
                                  : ""
                              }
                              onChange={(e) =>
                                change(a.key, {
                                  pending: e.target.value
                                    ? { action: e.target.value as "keep" | "replace", revisions: list.map((p) => p.revision) }
                                    : undefined,
                                })
                              }
                            >
                              <option value="">Choose what to do</option>
                              <option value="replace">
                                {list.length === 1 ? "Post now instead" : "Replace all " + list.length + " scheduled posts"}
                              </option>
                              <option value="keep">{list.length === 1 ? "Keep both" : "Keep all scheduled posts"}</option>
                            </select>
                          )}
                        </div>
                      )}
                      {!later && video && (!d.pending || !!list.length) && d.previous !== latestId(video, a.key) && last?.state !== "running" && (
                        <div role="alert" className="text-sm">
                          The posting history changed. Check the account before posting again.{" "}
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => change(a.key, { previous: latestId(video, a.key), retry: undefined, pending: undefined })}
                          >
                            I checked the account
                          </Button>
                        </div>
                      )}
                      {last?.state === "running" && <p role="status">Already publishing</p>}
                      {uncertain && (
                        <div role="alert" className="space-y-1 text-sm">
                          <p>The last post may already be live. Check the account before posting again.</p>
                          <label className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={d.retry === last.id}
                              onChange={(e) => change(a.key, { retry: e.target.checked ? last.id : undefined })}
                            />
                            I checked the account. Try again.
                          </label>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
            {!choices.length && (
              <a className="text-sm underline" href="/settings/connectors">
                Connect Instagram, Facebook or YouTube
              </a>
            )}
          </fieldset>
        </div>
        <div className="space-y-2 border-t bg-background px-4 py-3 sm:px-5">
          <Alert error={save.error} />
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={save.busy} onClick={() => close()}>
              Cancel
            </Button>
            <Button
              disabled={
                save.busy ||
                !video ||
                !keys.length ||
                unavailable ||
                keys.some(conflict) ||
                choices.some((a) => blocked(a) && current[a.key]?.selected)
              }
              onClick={submit}
            >
              {save.busy ? "Saving…" : action}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
