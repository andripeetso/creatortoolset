import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Check, ChevronDown, ChevronRight, ChevronsUpDown, MessageSquarePlus, MessageSquareText } from "lucide-react";
import type { AssistantMessage, CutState } from "@contracts/assistant";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useChatMode, washTo } from "@/lib/chat-mode";
import { useFeedback, type CurrentFeedback } from "@/lib/review-feedback";
import { FeedbackComments } from "./FeedbackComments";

const setSlot = (el: HTMLElement | null) => useFeedback.setState({ slot: el });
const setOn = (on: boolean) => useFeedback.setState({ on });

function scrollToChatVideo(key: string) {
  let target: HTMLElement | undefined;
  for (const el of document.querySelectorAll<HTMLElement>("[data-feedback-cut]")) {
    if (el.dataset.feedbackCut === key) target = el;
  }
  target?.scrollIntoView?.({ behavior: "smooth", block: "center" });
}

export interface FeedbackVideoItem {
  key: string;
  asset: string;
  n: number;
  title: string;
  shortTitle: string;
  href: string;
  state?: CutState;
  comments: number;
  openComments: number;
  isCurrent: boolean;
}

/** Strip a shared leading segment ("Title · Draft 2 · Version A" -> "Version A") so multi-video pills stay scannable. */
export function shortenTitles(titles: string[]): string[] {
  if (titles.length < 2) return titles;
  const parts = titles.map((t) => t.split(/\s*[·–—-]\s*/).filter(Boolean));
  let common = 0;
  const minLen = Math.min(...parts.map((p) => p.length));
  while (common < minLen - 1 && parts.every((p) => p[common] === parts[0]![common])) common++;
  if (!common) return titles;
  return parts.map((p, i) => p.slice(common).join(" · ") || titles[i]!);
}

/**
 * Unique reviewable videos from this chat's cut cards plus the currently open Review video, with live comment counts
 * and statuses. Skips replaced/trashed/rejected cuts unless currently open (a rejected cut's notes are done with), and a
 * video a reply only showed (cut.shown) that the chat has no ready line of: its comments are not sent from here.
 */
export function chatFeedbackVideos(messages: AssistantMessage[] | undefined, current: CurrentFeedback | null): FeedbackVideoItem[] {
  const byKey = new Map<string, Omit<FeedbackVideoItem, "shortTitle">>();
  const made = new Set((messages ?? []).flatMap((m) => (m.media ?? []).flatMap((v) => (v.cut && !v.cut.shown ? [v.cut.asset] : []))));
  for (const m of messages ?? []) {
    for (const v of m.media ?? []) {
      const cut = v.cut;
      if (!cut || (cut.shown && !made.has(cut.asset))) continue;
      const key = `${cut.asset}:${cut.n}`;
      const isCurrent = !!current && current.asset === cut.asset && current.n === cut.n;
      const comments = isCurrent ? current.comments.length : (cut.comments ?? 0);
      const openComments = isCurrent
        ? current.comments.filter((c) => !c.resolved).length
        : (cut.openComments ?? cut.comments ?? 0);
      if ((cut.state === "removed" || cut.state === "replaced" || cut.state === "rejected") && !isCurrent) {
        byKey.delete(key);
        continue;
      }
      byKey.set(key, {
        key,
        asset: cut.asset,
        n: cut.n,
        title: v.title,
        href: v.href,
        state: cut.state,
        comments,
        openComments,
        isCurrent,
      });
    }
  }
  if (current) {
    const key = `${current.asset}:${current.n}`;
    if (!byKey.has(key)) {
      const title = current.n > 0 && !/\bDraft \d+\b/.test(current.title) ? `${current.title} · Draft ${current.n}` : current.title;
      byKey.set(key, {
        key,
        asset: current.asset,
        n: current.n,
        title,
        href: current.href,
        comments: current.comments.length,
        openComments: current.comments.filter((c) => !c.resolved).length,
        isCurrent: true,
      });
    }
  }
  const items = [...byKey.values()];
  const short = shortenTitles(items.map((x) => x.title));
  return items.map((x, i) => ({ ...x, shortTitle: short[i]! }));
}

function statusText(v: FeedbackVideoItem): string {
  if (v.state === "approved") return "Approved";
  if (v.state === "changes") return "Changes requested";
  if (v.state === "rejected") return "Rejected";
  if (v.openComments > 0) return `${v.openComments} open`;
  if (v.comments > 0) return "Resolved";
  return "Needs review";
}

function VideoStatusDot({ v }: { v: FeedbackVideoItem }) {
  const allDone = v.comments > 0 && v.openComments === 0;
  if (v.state === "approved" || allDone) {
    return <Check className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />;
  }
  if (v.state === "changes") return <span className="size-1.5 shrink-0 rounded-full bg-orange-500" aria-hidden />;
  if (v.state === "rejected") return <span className="size-1.5 shrink-0 rounded-full bg-rose-500" aria-hidden />;
  if (v.openComments > 0 || v.isCurrent) return <span className="size-1.5 shrink-0 rounded-full bg-[var(--workspace-tint)]" aria-hidden />;
  return <span className="size-1.5 shrink-0 rounded-full border border-muted-foreground/60" aria-hidden />;
}

function VideoPicker({
  videos,
  selected,
  onSelect,
  onTint,
}: {
  videos: FeedbackVideoItem[];
  selected: FeedbackVideoItem;
  onSelect: (v: FeedbackVideoItem) => void;
  onTint?: boolean;
}) {
  const [open, setOpen] = useState(false);

  if (videos.length <= 1) {
    return (
      <span
        className={onTint ? "min-w-0 truncate text-white/95 [text-shadow:0_1px_1px_rgb(0_0_0/0.2)]" : "min-w-0 truncate font-medium text-foreground"}
        title={selected.title}
      >
        {selected.shortTitle}
      </span>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Switch video"
          aria-haspopup="listbox"
          title={`Switch video · ${selected.title}`}
          className={
            onTint
              ? "inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-white/25 bg-black/20 px-1.5 py-0.5 text-[11px] font-medium text-white transition-colors hover:bg-black/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
              : "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border/80 bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)]"
          }
        >
          {!onTint && <VideoStatusDot v={selected} />}
          <span className="min-w-0 truncate">{selected.shortTitle}</span>
          <ChevronsUpDown className={onTint ? "size-3 shrink-0 opacity-85" : "size-3 shrink-0 text-muted-foreground"} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={6} className="w-72 max-w-[calc(100vw-2rem)] p-1 text-xs">
        <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          Videos in this chat ({videos.length})
        </div>
        <div role="listbox" aria-label="Videos in this chat" className="max-h-60 space-y-0.5 overflow-y-auto">
          {videos.map((v) => {
            const isSelected = v.key === selected.key;
            const hasOpen = v.openComments > 0;
            const allDone = v.comments > 0 && v.openComments === 0;
            return (
              <button
                key={v.key}
                type="button"
                role="option"
                aria-selected={isSelected}
                title={`${v.title} · ${statusText(v)}`}
                onClick={() => {
                  setOpen(false);
                  onSelect(v);
                }}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                  isSelected ? "bg-muted font-medium text-foreground" : "text-foreground/90 hover:bg-muted/60"
                }`}
              >
                <VideoStatusDot v={v} />
                <span className="min-w-0 flex-1 truncate">{v.shortTitle}</span>
                {v.state === "rejected" && (
                  <span className="shrink-0 text-[10px] text-rose-600 dark:text-rose-400">Rejected</span>
                )}
                {v.state === "changes" && (
                  <span className="shrink-0 text-[10px] text-orange-600 dark:text-orange-400">Changes</span>
                )}
                {v.state === "approved" && (
                  <span className="shrink-0 text-[10px] text-emerald-600 dark:text-emerald-400">Approved</span>
                )}
                {hasOpen ? (
                  <span className="shrink-0 rounded-full bg-[var(--workspace-tint)] px-1.5 text-[10px] font-semibold text-white tabular-nums">
                    {v.openComments}
                  </span>
                ) : allDone && v.state !== "approved" ? (
                  <span className="shrink-0 text-[10px] text-emerald-600 dark:text-emerald-400">Done</span>
                ) : !v.state ? (
                  <span className="shrink-0 text-[10px] text-muted-foreground">Needs review</span>
                ) : null}
                {isSelected ? (
                  <Check className="size-3.5 shrink-0 text-[var(--workspace-tint)]" aria-hidden />
                ) : (
                  <span className="size-3.5 shrink-0" aria-hidden />
                )}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Over the message box while a Review video stands beside the chats, or while the person's open comments would go to the
 * AI with a chat message (`notes`: the server's own lists of them). Closed, the box is the chat's: the line says what
 * goes with a message (the comments tick: the new ones once, or the sent ones again) and offers Comment on video. Open (feedback mode), the
 * box writes comments on that video until Back to chat (owner, 2026-12-10: open = comments, closed = chat; a two-way
 * "Sends to" switch read as neither). A compact video/version dropdown replaces stacked video pills so
 * the bar stays uncluttered while still letting you switch versions and jump/resolve/delete timecoded comments inline.
 *
 * In feedback mode the box writes on the video on the right, so the dropdown shows that video and picking another one
 * opens it on the right.
 *
 * Feedback mode wears the workspace's colour through --workspace-tint (index.css): the chat side turns the violet
 * classes grey (tailwind.config.js), and this mode has to stand out.
 */
export function FeedbackBar({ messages, notes }: { messages?: AssistantMessage[]; notes?: { fresh: string[]; told: string[] } }) {
  const count = useFeedback((s) => s.count);
  const current = useFeedback((s) => s.current);
  const on = useFeedback((s) => s.on);
  const added = useFeedback((s) => s.added);
  const withComments = useFeedback((s) => s.withComments);
  const resend = useFeedback((s) => s.resend);
  // a comment goes to the AI once: the tick is for the ones no message took yet; with none new, for sending the rest again
  const fresh = notes?.fresh.length ?? 0;
  const told = notes?.told.length ?? 0;
  const again = !fresh && told > 0;
  const hasTick = fresh > 0 || again;
  const sent = new Set(notes?.told);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [unrolled, setUnrolled] = useState(false);
  const navigate = useNavigate();

  const videos = chatFeedbackVideos(messages, current);
  const withFeedback = videos.filter((v) => v.comments > 0);
  const totalComments = videos.reduce((sum, v) => sum + v.comments, 0);
  const totalOpen = videos.reduce((sum, v) => sum + v.openComments, 0);

  const active = on && count !== null;
  const currentItem = videos.find((v) => v.isCurrent) ?? null;
  const currentKey = currentItem?.key ?? null;

  // Posting a comment reveals the drawer even if collapsed so the user watches it land.
  useEffect(() => {
    if (!added) return;
    setUnrolled(true);
    setDismissed(false);
    setPickedKey(`${added.asset}:${added.n}`);
  }, [added]);

  // Returning to chat folds the feedback-mode drawer so the chat stays compact.
  const prevActive = useRef(active);
  useEffect(() => {
    if (prevActive.current && !active) {
      setUnrolled(false);
      setPickedKey(null);
      setDismissed(false);
    }
    prevActive.current = active;
  }, [active]);

  const pendingScroll = useRef<string | null>(null);
  const scheduleScroll = (key: string) => {
    const run = () => scrollToChatVideo(key);
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else run();
  };

  // Switching to a different video follows the newly opened video.
  const prevCurrentKey = useRef(currentKey);
  useEffect(() => {
    if (prevCurrentKey.current !== currentKey) {
      prevCurrentKey.current = currentKey;
      setPickedKey(null);
      setDismissed(false);
      if (currentKey && pendingScroll.current === currentKey) {
        pendingScroll.current = null;
        scheduleScroll(currentKey);
      }
    }
  }, [currentKey]);

  if (count === null && !hasTick) return null;

  const canUnroll = videos.length > 0 && (videos.length > 1 || totalComments > 0);
  const currentCount = currentItem?.comments ?? count ?? 0;
  const chatSelected = (pickedKey && videos.find((v) => v.key === pickedKey)) || currentItem || withFeedback[0] || videos[0] || null;
  const expanded = active
    ? currentItem && !dismissed && currentItem.comments > 0 ? currentItem : null
    : unrolled ? chatSelected : null;

  const collapse = () => {
    if (active) setDismissed(true);
    else setUnrolled(false);
  };

  const selectVideo = (v: FeedbackVideoItem) => {
    scheduleScroll(v.key);
    if (active) {
      if (!v.isCurrent) {
        pendingScroll.current = v.key;
        const cm = useChatMode.getState();
        if (cm.on && (!cm.page || cm.bare)) washTo({ page: true, bare: false });
        navigate(v.href);
      }
      return;
    }
    setPickedKey(v.key);
    setUnrolled(true);
  };

  if (active) {
    const hasComments = !!currentItem && currentItem.comments > 0;
    const showDrawer = !!expanded;
    const showHiddenBar = hasComments && dismissed;
    const hasBody = showDrawer || showHiddenBar;

    return (
      <div
        className={`mx-4 -mb-4 overflow-hidden rounded-t-2xl border border-b-0 border-[var(--workspace-tint)] bg-[color-mix(in_srgb,var(--workspace-tint)_6%,hsl(var(--background)))] text-xs motion-safe:animate-in motion-safe:fade-in ${
          hasBody ? "pb-4" : ""
        }`}
      >
        <div
          className={`flex min-h-7 items-center gap-1.5 bg-[var(--workspace-tint)] px-2.5 text-white ${
            hasBody ? "py-1.5" : "pt-1.5 pb-5"
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <MessageSquareText className="size-3.5 shrink-0" aria-hidden />
            <span className="shrink-0 font-semibold [text-shadow:0_1px_1px_rgb(0_0_0/0.2)]">Commenting on</span>
            {currentItem ? (
              <VideoPicker videos={videos} selected={currentItem} onSelect={selectVideo} onTint />
            ) : (
              <span className="min-w-0 flex-1 truncate text-white/95 [text-shadow:0_1px_1px_rgb(0_0_0/0.2)]">
                this video · {currentCount} comment{currentCount === 1 ? "" : "s"}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setOn(false)}
            className="shrink-0 rounded-md bg-white px-2 py-0.5 text-[11px] font-semibold text-black hover:bg-white/90"
          >
            Back to chat
          </button>
        </div>

        {showDrawer && (
          <div className="px-2.5 pt-2 pb-1">
            <div className="overflow-hidden rounded-xl border border-border/80 bg-background text-foreground shadow-xs motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-200">
              <FeedbackComments
                key={expanded.key}
                asset={expanded.asset}
                n={expanded.n}
                href={expanded.href}
                countHint={expanded.comments}
                compactHeader
                statusLabel={statusText(expanded)}
                onClose={collapse}
                sent={sent}
              />
            </div>
          </div>
        )}

        {showHiddenBar && currentItem && (
          <div className="px-3 pt-1.5 pb-0.5">
            <button
              type="button"
              onClick={() => setDismissed(false)}
              className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
            >
              <ChevronRight className="size-3 shrink-0" aria-hidden />
              <span>
                Show {currentItem.openComments > 0 ? `${currentItem.openComments} open` : currentItem.comments} comment
                {(currentItem.openComments > 0 ? currentItem.openComments : currentItem.comments) === 1 ? "" : "s"}
              </span>
            </button>
          </div>
        )}
      </div>
    );
  }

  const chatSubtitle = withFeedback.length > 0
    ? totalOpen > 0
      ? `${totalOpen} open`
      : `${totalComments} resolved`
    : "None yet";

  const chatSubtitleTitle = withFeedback.length > 1
    ? `${totalOpen > 0 ? `${totalOpen} open` : `${totalComments} resolved`} across ${withFeedback.length} videos — the chat reads these comments when you ask for changes`
    : "The chat reads these comments when you ask for changes";

  const chatHead = (
    <>
      <MessageSquareText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="shrink-0 font-medium">Comments</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground" title={chatSubtitleTitle}>
        {chatSubtitle}
      </span>
    </>
  );

  return (
    <div className="mx-4 -mb-4 rounded-t-2xl border border-b-0 border-border bg-muted/40 px-3 pt-1.5 pb-5 text-xs motion-safe:animate-in motion-safe:fade-in">
      <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
        {hasTick && (
          <label
            className="flex shrink-0 items-center gap-1.5 font-medium"
            title={again
              ? "These comments already went to the assistant with an earlier message and are still open. Tick to send them again with this message"
              : "Comments the assistant has not been sent yet go with this message, once. Unticked, they wait for a later message"}
          >
            <Checkbox
              className="size-3.5 [&_svg]:size-3"
              checked={again ? resend : withComments}
              onCheckedChange={(v) => useFeedback.setState(again ? { resend: v === true } : { withComments: v === true })}
            />
            {again ? `Send ${told} comment${told === 1 ? "" : "s"} again` : `Send with ${fresh} new comment${fresh === 1 ? "" : "s"}`}
          </label>
        )}
        {canUnroll ? (
          <button
            type="button"
            aria-expanded={unrolled}
            onClick={() => setUnrolled(!unrolled)}
            className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)]"
          >
            {unrolled ? <ChevronDown className="size-3 shrink-0 opacity-75" aria-hidden /> : <ChevronRight className="size-3 shrink-0 opacity-75" aria-hidden />}
            {hasTick ? <span className="text-muted-foreground">{unrolled ? "Hide" : "Show"}</span> : chatHead}
          </button>
        ) : hasTick ? null : (
          <div className="flex min-w-0 flex-1 items-center gap-2">{chatHead}</div>
        )}
        {count !== null && (
          <button
            type="button"
            onClick={() => setOn(true)}
            title="Opens the comment box: what you write there is added to the video's comments, not sent as a chat message"
            className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--workspace-tint)_14%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--workspace-tint)] hover:bg-[color-mix(in_srgb,var(--workspace-tint)_22%,transparent)]"
          >
            <MessageSquarePlus className="size-3" aria-hidden />
            Comment on video
          </button>
        )}
      </div>
      {expanded && (
        <div className="mt-2 overflow-hidden rounded-xl border border-border/80 bg-background text-foreground shadow-xs motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-200">
          <FeedbackComments
            key={expanded.key}
            asset={expanded.asset}
            n={expanded.n}
            href={expanded.href}
            countHint={expanded.comments}
            title={<VideoPicker videos={videos} selected={expanded} onSelect={selectVideo} />}
            statusLabel={videos.length <= 1 ? statusText(expanded) : undefined}
            onClose={collapse}
            sent={sent}
          />
        </div>
      )}
    </div>
  );
}

/** Where the Review page draws its comment box in feedback mode (it portals it here). */
export function FeedbackSlot() {
  return <div ref={setSlot} className="relative rounded-2xl border-2 border-[var(--workspace-tint)] bg-[color-mix(in_srgb,var(--workspace-tint)_6%,hsl(var(--background)))] p-3" />;
}
