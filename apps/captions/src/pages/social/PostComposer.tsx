import { LibraryVideo } from "@/components/LibraryVideo";
import { DescriptionDraft } from "./DescriptionDraft";
import { occupiedMinutes, openings, type PostingTimes } from "@contracts/posting-times";
import { useMemo, useRef, useState } from "react";
import { PlatformMark } from "./PlatformMark";
import { thumb, dayKey } from "./planning";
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
import { Alert, input, muted, social, useAction } from "./shared";

import { useClock } from "./PublisherClock";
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
  repost?: boolean;
  account?: string;
  trial?: boolean;
  later: boolean;
  close: (at?: number, view?: PublishView, accounts?: string[]) => void;
};

export function useDiscardEdits(dirty: boolean, busy: boolean, close: () => void) {
  const [discard, setDiscard] = useState(false);
  function dismiss() {
    if (busy) return;
    if (dirty) setDiscard(!discard);
    else close();
  }
  const confirmation = discard ? (
    <div role="alert" className="flex flex-wrap items-center justify-end gap-2 text-sm">
      <span className="mr-auto">Discard your edits?</span>
      <Button variant="outline" onClick={() => setDiscard(false)}>
        Keep editing
      </Button>
      <Button variant="destructive" onClick={() => close()}>
        Discard
      </Button>
    </div>
  ) : null;
  return { confirmation, dismiss };
}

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
  repost,
  account,
  trial,
  later: startLater,
  close,
}: Props) {
  const opener = useRef(document.activeElement);
  const [selected, setSelected] = useState(initial ? keyOf(initial) : "");
  const [later, setLater] = useState(startLater);
  const [choosing, setChoosing] = useState(!initial);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(12);
  const [dirty, setDirty] = useState(false);
  const save = useAction();
  const { confirmation, dismiss } = useDiscardEdits(dirty, save.busy, close);
  const video = videos.find((v) => keyOf(v) === selected);
  const choices = accounts
    .filter((a) => !edit || a.key === edit.account)
    .sort((a, b) => Number(b.key === account) - Number(a.key === account));
  const { zone, local, instant, start, when, key: dateKey } = useClock();
  const now = Date.now();
  const morning = instant(dayKey(day) + "T10:00");
  const date = morning <= now && dayKey(day) === dateKey(now) ? now + 3600000 : morning;
  const latestId = (v: SocialVideo, key: string) => history.find((p) => p.account === key && p.versionId === v.versionId)?.id ?? null;
  function nextOpening(key: string) {
    const saved = schedules?.find((s) => s.account === key);
    if (!saved) return;
    const occupied = occupiedMinutes(pending, key, edit?.id);
    return openings(saved, Math.max(Date.now() + 1, start(dayKey(day))), 1, occupied)[0];
  }
  const base = (v: SocialVideo, key: string): Draft => {
    const at = initialAt ?? nextOpening(key);
    return { selected: true, instant: at, at: local(at ?? date), caption: v.caption, previous: latestId(v, key) };
  };
  // Preserve every cut's edits independently, including unchecked destinations.
  const [drafts, setDrafts] = useState<Record<string, Record<string, Draft>>>(() => {
    if (!video) return {};
    if (edit)
      return {
        [selected]: {
          [edit.account]: {
            selected: true,
            at: local(edit.at),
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
    setDirty(true);
    setDrafts((all) => ({
      ...all,
      [selected]: {
        ...all[selected],
        [key]: { ...(all[selected]?.[key] ?? base(video, key)), ...patch },
      },
    }));
  }
  const keys = Object.keys(current).filter((key) => current[key]?.selected);
  const unavailable = keys.some((key) => !choices.some((a) => a.key === key));
  const waiting = (key: string) =>
    pending.filter((p) => p.account === key && p.versionId === video?.versionId && (!later || p.id !== edit?.id));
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
          const view = await publishItem(video.libraryId, video.pieceId, video.itemId, {
            accounts: keys,
            versionId: video.versionId,
            destinations,
          });
          return { at: Date.now(), view };
        }
        const plans = keys.map((key): Plan => {
          const draft = current[key]!;
          const at = new Date(draft.instant ?? instant(draft.at));
          if (!Number.isFinite(at.getTime()) || local(+at) !== draft.at || at.getTime() <= Date.now())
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
  function choose(cut: SocialVideo) {
    const next = keyOf(cut);
    const destination = choices.find((a) => a.key === account && !blocked(a));
    if (destination && !drafts[next] && !trial)
      setDrafts((all) => ({
        ...all,
        [next]: { [destination.key]: base(cut, destination.key) },
      }));
    setSelected(next);
    setChoosing(false);
  }
  const picking = !fixed && !edit && (choosing || !video);
  const needle = search.trim().toLowerCase();
  const filtered = useMemo(
    () => (needle ? videos.filter((v) => (v.title + " " + v.label).toLowerCase().includes(needle)) : videos),
    [videos, needle],
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent
        className="flex max-h-[92dvh] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
        onCloseAutoFocus={(e) => {
          if (opener.current instanceof HTMLElement && opener.current.isConnected) {
            e.preventDefault();
            opener.current.focus();
          }
        }}
      >
        <div className="shrink-0 space-y-1 border-b pl-5 pr-12 py-4">
          <DialogTitle>{repost ? "Repost as a regular Reel" : edit && later ? "Edit schedule" : later ? "Schedule a Reel or Short" : "Publish a Reel or Short"}</DialogTitle>
          <DialogDescription>
            {picking
              ? "Choose a video from Finals."
              : later
                ? "Publish times in " + zone.replaceAll("_", " ")
                : repost ? "The original trial stays unchanged." : "Each video goes live after processing."}
          </DialogDescription>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-5">
          {!edit && (
            <div role="group" aria-label="Posting time" className="mx-auto mb-4 flex max-w-sm gap-1 rounded-lg bg-muted p-1">
              {[false, true].map((value) => (
                <Button
                  key={String(value)}
                  type="button"
                  size="sm"
                  className="min-h-10 flex-1 aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm aria-pressed:ring-1 aria-pressed:ring-border dark:aria-pressed:bg-zinc-600"
                  aria-pressed={later === value}
                  variant="ghost"
                  disabled={save.busy || !!confirmation}
                  onClick={() => setLater(value)}
                >
                  {value ? "Schedule" : picking ? "Publish now" : "Now"}
                </Button>
              ))}
            </div>
          )}
          {selected && !video && <Alert error="This video changed. Review the current version in Finals." />}
          {picking ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <input
                  type="search"
                  value={search}
                  className={input}
                  placeholder="Search videos and versions"
                  aria-label="Find a video or cut"
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setLimit(12);
                  }}
                />
                {video && (
                  <Button variant="outline" onClick={() => setChoosing(false)}>
                    Back
                  </Button>
                )}
              </div>
              {!videos.length ? (
                <a className="text-sm underline" href="/finals">
                  Add a video in Finals
                </a>
              ) : !filtered.length ? (
                <p className={muted} role="status">
                  No videos match this search.
                </p>
              ) : (
                <div
                  role="group"
                  aria-label="Finals video"
                  className="grid max-h-[56dvh] grid-cols-2 gap-3 overflow-y-auto p-1 sm:grid-cols-3 md:grid-cols-4"
                >
                  {filtered.slice(0, limit).map((v) => (
                    <button
                      type="button"
                      key={keyOf(v)}
                      data-video-choice
                      aria-pressed={keyOf(v) === selected}
                      onClick={() => choose(v)}
                      className="min-w-0 overflow-hidden rounded-xl border text-left hover:border-violet-500 aria-pressed:ring-2 aria-pressed:ring-violet-500"
                    >
                      <span className="relative block aspect-[4/3] bg-muted">
                        <img alt="" loading="lazy" decoding="async" className="size-full object-contain" src={thumb(v.versionId)} />
                        {!!v.winner && (
                          <span className="absolute bottom-2 left-2 rounded-full bg-black/80 px-2 py-1 text-xs font-medium text-white">
                            Winner
                          </span>
                        )}
                      </span>
                      <span className="block p-2.5">
                        <span className="block break-words text-sm font-medium">{v.label.replace(/\.(mov|mp4|webm|m4v)$/i, "")}</span>
                        <span className="block truncate text-xs text-muted-foreground">{v.title}</span>
                      </span>
                    </button>
                  ))}
                  {filtered.length > limit && (
                    <Button className="col-span-full" variant="outline" onClick={() => setLimit(limit + 24)}>
                      Show more videos · {filtered.length - limit} remaining
                    </Button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <fieldset className="grid min-w-0 items-start gap-5 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]" disabled={save.busy || !!confirmation}>
              {video && (
                <div className="min-w-0 space-y-3 md:sticky md:top-0">
                  <LibraryVideo
                    key={video.versionId}
                    poster={thumb(video.versionId)}
                    aria-label={video.label}
                    libraryId={video.libraryId} versionId={video.versionId}
                    controls
                    playsInline
                    preload="metadata"
                    className="mx-auto block max-h-[21dvh] w-full rounded-xl bg-black object-contain md:max-h-[53dvh]"
                  />
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1 text-sm">
                      <strong className="block break-words">{video.label.replace(/\.(mov|mp4|webm|m4v)$/i, "")}</strong>
                      <span className="block break-words text-xs text-muted-foreground">{video.title}</span>
                    </div>
                    {!fixed && !edit && (
                      <Button variant="outline" size="sm" onClick={() => setChoosing(true)}>
                        Change video
                      </Button>
                    )}
                  </div>
                </div>
              )}
              <div className="min-w-0 space-y-4">
                {unavailable && <Alert error="An account was disconnected. Close and reopen to choose accounts again." />}
                {(!repost || choices.some(blocked)) && <div role="group" aria-label="Post to" className="space-y-2">
                  <h3 className="text-sm font-medium">Post to</h3>
                  <div className="grid grid-cols-2 gap-2 min-[370px]:grid-cols-3 sm:flex sm:flex-wrap">
                    {choices.map((a) => {
                      const d = current[a.key];
                      return (
                        <label
                          key={a.key}
                          className={
                            "relative flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2 text-sm max-sm:flex-col max-sm:gap-1 max-sm:px-1 max-sm:text-center max-sm:text-xs " +
                            (d?.selected
                              ? "border-violet-500 bg-violet-500/5"
                              : blocked(a)
                                ? "opacity-60"
                                : "cursor-pointer hover:bg-muted")
                          }
                        >
                          <PlatformMark platform={a.platform} />
                          <span className="min-w-0 max-w-full">
                            <span className="block truncate font-medium">
                              {a.platform === "youtube" ? "YouTube Shorts" : a.platform === "instagram" ? "Instagram" : "Facebook"}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">@{a.handle}</span>
                          </span>
                          <input
                            type="checkbox"
                            aria-label={destinationName(a)}
                            className="size-4 shrink-0 accent-violet-600 max-sm:absolute max-sm:right-1.5 max-sm:top-2"
                            disabled={!!edit || !video || (blocked(a) && !d?.selected)}
                            checked={!!d?.selected}
                            onChange={(e) =>
                              change(a.key, {
                                selected: e.target.checked,
                                ...(!d && trial && a.platform === "instagram" ? { trial: "manual" as const } : {}),
                              })
                            }
                          />
                        </label>
                      );
                    })}
                  </div>
                  {choices
                    .filter((a) => blocked(a))
                    .map((a) => (
                      <p key={a.key} className="text-xs text-muted-foreground">
                        {destinationName(a)} ·{" "}
                        <a className="underline" href="/settings/connectors">
                          Sign in again to publish
                        </a>
                      </p>
                    ))}
                </div>}
                {choices.map((a) => {
                  const d = current[a.key];
                  const name = destinationName(a);
                  const last = attempts(a.key)[0];
                  const list = waiting(a.key);
                  const uncertain = last?.state === "unconfirmed";
                  if (!d?.selected) return null;
                  return (
                    <div key={a.key} className={repost ? "min-w-0 space-y-3" : "min-w-0 space-y-3 rounded-xl border p-4"}>
                      <h3 className="flex items-center gap-2 break-all text-sm font-semibold">
                        <PlatformMark platform={a.platform} />
                        {name}
                      </h3>
                      {a.publishingCheckFailed && <p className={muted}>Last check failed. Using previously verified Page access.</p>}
                      {!a.publishingPermission && (
                        <p className={muted} role="alert">
                          Publishing permission hasn’t been verified.{" "}
                          <a className="underline" href="/settings/connectors">
                            Sign in again
                          </a>
                        </p>
                      )}
                      {a.platform === "instagram" && !repost && (
                        <label className="block text-sm">
                          Reel type
                          <select
                            aria-label="Reel type"
                            className={input + " max-sm:text-base"}
                            value={d.trial ?? ""}
                            onChange={(e) => change(a.key, { trial: (e.target.value || undefined) as Draft["trial"] })}
                          >
                            <option value="">Regular Reel</option>
                            <option value="manual">Manual trial</option>
                            <option value="auto">Automatic trial</option>
                          </select>
                          {!d.trial && <span className="mt-1 block text-xs text-muted-foreground">Shared with followers and shown in your feed.</span>}
                          {d.trial && (
                            <span className="mt-1 block text-xs text-muted-foreground">
                              {d.trial === "manual"
                                ? "Non-followers first. Share with followers yourself in Instagram."
                                : "Non-followers first. Instagram can share with followers if it performs well."}
                            </span>
                          )}
                        </label>
                      )}
                      {later && schedules?.some((s) => s.account === a.key && s.slots.length > 0) && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            const at = nextOpening(a.key);
                            if (at) change(a.key, { at: local(at), instant: at });
                          }}
                        >
                          Use next opening
                        </Button>
                      )}
                      {later && (
                        <div className="grid min-w-0 gap-3 text-sm sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2">
                          <label className="min-w-0">
                            Publish time
                            <input
                              type="datetime-local"
                              aria-label={"Publish time for " + name}
                              className={input + " max-sm:text-base"}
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
                      <label className="block text-sm">
                        Post description
                        <textarea
                          aria-label={"Post description for " + name}
                          className={input + " max-sm:text-base"}
                          rows={repost ? 4 : 6}
                          value={d.caption}
                          onChange={(e) => change(a.key, { caption: e.target.value })}
                        />
                        <span
                          className={
                            "block text-right text-xs " + (d.caption.length > POST_LIMIT ? "text-red-500" : "text-muted-foreground")
                          }
                        >
                          {d.caption.length} / {POST_LIMIT}
                        </span>
                      </label>
                      {a.platform === "youtube" && (
                        <p className={muted}>
                          <strong>YouTube title · {shortTitle(d.caption, video?.label ?? "")}</strong>
                          <span className="block">
                            The first line also becomes the title, up to 100 characters. Use a square or vertical video up to three minutes
                            long.
                          </span>
                        </p>
                      )}
                      {video && (
                        <DescriptionDraft
                          video={video}
                          account={a.key}
                          caption={d.caption}
                          apply={(caption) => change(a.key, { caption })}
                        />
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
                      {!later &&
                        video &&
                        (!d.pending || !!list.length) &&
                        d.previous !== latestId(video, a.key) &&
                        last?.state !== "running" && (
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
                    </div>
                  );
                })}
                {!choices.length && (
                  <a className="text-sm underline" href="/settings/connectors">
                    Connect Instagram, Facebook or YouTube
                  </a>
                )}
              </div>
            </fieldset>
          )}
        </div>
        <div className="shrink-0 space-y-2 border-t bg-background px-4 py-3 sm:px-5">
          <Alert error={save.error} />
          {confirmation ?? (
            <>
              {!picking && keys.length > 0 && (
                <div className="max-h-[14dvh] overflow-auto text-xs">
                  {choices
                    .filter((a) => current[a.key]?.selected)
                    .map((a) => {
                      const draft = current[a.key]!;
                      const at = draft.instant ?? instant(draft.at);
                      return (
                        <p key={a.key} className="break-words">
                          {repost ? "Regular Reel" : destinationName(a)}
                          {!repost && !draft.trial && a.platform === "instagram" && " · Regular Reel"}
                          {draft.trial ? " · " + (draft.trial === "manual" ? "Manual trial" : "Automatic trial") : ""}
                          {" · "}
                          {later ? (Number.isFinite(at) && local(at) === draft.at ? when(at) : "Check time") : "Publish now"}
                        </p>
                      );
                    })}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="outline" disabled={save.busy} onClick={dismiss}>
                  Cancel
                </Button>
                {!picking && (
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
                )}
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
