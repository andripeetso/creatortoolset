import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Check, ChevronDown, ChevronRight, MessageSquareText } from "lucide-react";
import type { AssistantMessage, CutState } from "@contracts/assistant";
import { useChatMode, washTo } from "@/lib/chat-mode";
import { useFeedback, type CurrentFeedback } from "@/lib/review-feedback";
import { FeedbackComments } from "./FeedbackComments";

const setSlot = (el: HTMLElement | null) => useFeedback.setState({ slot: el });
const toggle = () => useFeedback.setState((s) => ({ on: !s.on }));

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
 * and statuses. Skips replaced/trashed cuts unless they are currently open in Review.
 */
export function chatFeedbackVideos(messages: AssistantMessage[] | undefined, current: CurrentFeedback | null): FeedbackVideoItem[] {
  const byKey = new Map<string, Omit<FeedbackVideoItem, "shortTitle">>();
  for (const m of messages ?? []) {
    for (const v of m.media ?? []) {
      const cut = v.cut;
      if (!cut) continue;
      const key = `${cut.asset}:${cut.n}`;
      const isCurrent = !!current && current.asset === cut.asset && current.n === cut.n;
      const comments = isCurrent ? current.comments.length : (cut.comments ?? 0);
      const openComments = isCurrent
        ? current.comments.filter((c) => !c.resolved).length
        : (cut.openComments ?? cut.comments ?? 0);
      if ((cut.state === "removed" || cut.state === "replaced") && !isCurrent) {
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
      byKey.set(key, {
        key,
        asset: current.asset,
        n: current.n,
        title: current.title,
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

function statusText(v: FeedbackVideoItem): string | undefined {
  if (v.state === "approved") return "Approved";
  if (v.state === "changes") return "Changes requested";
  if (v.state === "rejected") return "Rejected";
  if (v.openComments > 0) return `${v.openComments} open`;
  if (v.comments > 0) return "Resolved";
  return "Needs review";
}

/**
 * Over the message box while a Review video stands beside the chats OR any cut in this chat has feedback: one plain
 * line until it is unrolled or feedback mode is on, then all feedbacked/active videos with live statuses, inline
 * timecoded comments to jump/resolve/delete. Switches the box into workspace-tinted feedback mode and back.
 *
 * In feedback mode the box writes on the video on the right, so the one picked here is always that video: its pill is
 * the lit one, its comments the list, and another video's pill opens that video on the right.
 *
 * Feedback mode wears the workspace's colour through --workspace-tint (index.css): the chat side turns the violet
 * classes grey (tailwind.config.js), and this mode has to stand out.
 */
export function FeedbackBar({ messages }: { messages?: AssistantMessage[] }) {
  const count = useFeedback((s) => s.count);
  const current = useFeedback((s) => s.current);
  const on = useFeedback((s) => s.on);
  const added = useFeedback((s) => s.added);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [unrolled, setUnrolled] = useState(false);
  const navigate = useNavigate();

  const videos = chatFeedbackVideos(messages, current);
  const withFeedback = videos.filter((v) => v.comments > 0);
  const totalComments = videos.reduce((sum, v) => sum + v.comments, 0);
  const totalOpen = videos.reduce((sum, v) => sum + v.openComments, 0);

  const active = on && count !== null;
  const currentItem = videos.find((v) => v.isCurrent);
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

  // Switching to a different video follows the newly opened video.
  const prevCurrentKey = useRef(currentKey);
  useEffect(() => {
    if (prevCurrentKey.current !== currentKey) {
      prevCurrentKey.current = currentKey;
      setPickedKey(null);
      setDismissed(false);
    }
  }, [currentKey]);

  if (count === null && totalComments === 0) return null;

  const expandedKey = active
    ? currentItem && !dismissed && (pickedKey === currentItem.key || currentItem.comments > 0) ? currentItem.key : null
    : pickedKey && videos.some((v) => v.key === pickedKey) ? pickedKey : null;
  const hasStrip = videos.length > 1 || totalComments > 0;
  // out of feedback mode the videos and their comments stay folded away until the line is unrolled
  const showStrip = hasStrip && (active || unrolled);
  const expanded = showStrip && expandedKey ? videos.find((v) => v.key === expandedKey) ?? null : null;
  const currentCount = currentItem?.comments ?? count ?? 0;

  const collapse = () => {
    setPickedKey(null);
    if (active) setDismissed(true);
  };

  const unroll = () => {
    if (unrolled) setPickedKey(null);
    setUnrolled(!unrolled);
  };

  const toggleVideo = (v: FeedbackVideoItem) => {
    if (active && !v.isCurrent) {
      // as a video card's click: the page beside the chats shows, then that video on it
      const cm = useChatMode.getState();
      if (cm.on && (!cm.page || cm.bare)) washTo({ page: true, bare: false });
      navigate(v.href);
    } else if (v.key === expandedKey) {
      collapse();
    } else {
      setPickedKey(v.key);
      setDismissed(false);
    }
  };

  const subtitle = active
    ? withFeedback.length > 1
      ? `${currentCount} on this · ${totalOpen > 0 ? `${totalOpen} open` : `${totalComments} total`} across ${withFeedback.length} videos`
      : `${currentCount} comment${currentCount === 1 ? "" : "s"} on this video · the chat reads them`
    : withFeedback.length > 0
      ? `${totalOpen > 0 ? `${totalOpen} open` : `${totalComments} resolved`} across ${withFeedback.length === 1 ? "1 video" : `${withFeedback.length} videos`} · the chat reads them`
      : "Timecoded comments on this video";

  const head = (
    <>
      <MessageSquareText className={active ? "size-3.5 shrink-0" : "size-3.5 shrink-0 text-muted-foreground"} aria-hidden />
      <span className={active ? "shrink-0 font-medium [text-shadow:0_1px_1px_rgb(0_0_0/0.22)]" : "shrink-0 font-medium"}>
        {active ? "Feedback mode" : "Video feedback"}
      </span>
      <span className={active ? "min-w-0 flex-1 truncate text-white/95 [text-shadow:0_1px_1px_rgb(0_0_0/0.22)]" : "min-w-0 flex-1 truncate text-muted-foreground"}>
        {subtitle}
      </span>
    </>
  );

  return (
    <div
      className={
        active
          ? "mx-4 -mb-4 rounded-t-2xl border border-b-0 border-[var(--workspace-tint)] bg-[var(--workspace-tint)] px-3 pt-1.5 pb-5 text-xs text-white motion-safe:animate-in motion-safe:fade-in"
          : "mx-4 -mb-4 rounded-t-2xl border border-b-0 border-border bg-muted/40 px-3 pt-1.5 pb-5 text-xs motion-safe:animate-in motion-safe:fade-in"
      }
    >
      <div className="flex min-h-6 items-center gap-2">
        {hasStrip && !active ? (
          <button
            type="button"
            aria-expanded={unrolled}
            onClick={unroll}
            className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)]"
          >
            {unrolled ? <ChevronDown className="size-3 shrink-0 opacity-75" aria-hidden /> : <ChevronRight className="size-3 shrink-0 opacity-75" aria-hidden />}
            {head}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">{head}</div>
        )}
        {count !== null && (
          <button
            type="button"
            onClick={toggle}
            className={
              active
                ? "shrink-0 rounded-md bg-white px-2 py-0.5 text-xs font-semibold text-black hover:bg-white/90"
                : "shrink-0 rounded px-1.5 py-0.5 text-xs font-medium text-foreground hover:bg-foreground/5"
            }
          >
            {active ? "Back to chat" : "Switch to feedback mode"}
          </button>
        )}
      </div>

      {showStrip && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5" role="list" aria-label="Videos in this chat">
          {videos.map((v) => {
            const isOpen = expanded?.key === v.key;
            const hasOpen = v.openComments > 0;
            const allDone = v.comments > 0 && v.openComments === 0;
            const justAdded = !!added && added.asset === v.asset && added.n === v.n;
            // on the tint: every pill in feedback mode but the lit one (the video on the right)
            const onTint = active && !v.isCurrent;
            const pillClass = active
              ? v.isCurrent
                ? "bg-white text-black shadow-xs"
                : "bg-black/20 text-white/95 hover:bg-black/30"
              : isOpen
                ? "border-[var(--workspace-tint)] bg-[color-mix(in_srgb,var(--workspace-tint)_14%,hsl(var(--background)))] text-foreground"
                : v.isCurrent
                  ? "border-[color-mix(in_srgb,var(--workspace-tint)_55%,transparent)] bg-background text-foreground hover:bg-muted/60"
                  : hasOpen
                    ? "border-[color-mix(in_srgb,var(--workspace-tint)_35%,transparent)] bg-background/85 text-foreground hover:bg-background"
                    : "border-border/70 bg-background/60 text-muted-foreground hover:bg-background hover:text-foreground";
            return (
              <button
                key={v.key}
                type="button"
                role="listitem"
                aria-expanded={onTint ? undefined : isOpen}
                aria-current={active && v.isCurrent ? "true" : undefined}
                title={`${onTint ? "Open " : ""}${v.title} · ${statusText(v)}`}
                onClick={() => toggleVideo(v)}
                className={`inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors ${active ? "" : "border"} ${pillClass}`}
              >
                {onTint ? null : isOpen ? (
                  <ChevronDown className="size-3 shrink-0 opacity-75" aria-hidden />
                ) : (
                  <ChevronRight className="size-3 shrink-0 opacity-75" aria-hidden />
                )}
                {v.state === "approved" || allDone ? (
                  <Check className={`size-3 shrink-0 ${onTint ? "text-white" : "text-emerald-600 dark:text-emerald-400"}`} aria-hidden />
                ) : v.state === "changes" ? (
                  <span className="size-1.5 shrink-0 rounded-full bg-orange-500" aria-hidden />
                ) : v.state === "rejected" ? (
                  <span className="size-1.5 shrink-0 rounded-full bg-rose-500" aria-hidden />
                ) : hasOpen ? (
                  <span className={`size-1.5 shrink-0 rounded-full ${onTint ? "bg-white" : "bg-[var(--workspace-tint)]"}`} aria-hidden />
                ) : (
                  <span className={`size-1.5 shrink-0 rounded-full border ${onTint ? "border-white/70" : "border-muted-foreground/60"}`} aria-hidden />
                )}
                <span className="max-w-[11rem] truncate">{v.shortTitle}</span>
                {hasOpen ? (
                  <span
                    key={justAdded ? `pop-${added.at}` : "count"}
                    className={`shrink-0 rounded-full px-1.5 text-[10px] font-semibold tabular-nums ${
                      justAdded ? "ct-feedback-pop" : ""
                    } ${
                      onTint
                        ? "bg-white text-black"
                        : "bg-[var(--workspace-tint)] text-white"
                    }`}
                  >
                    {v.openComments}
                  </span>
                ) : allDone ? (
                  <span className={`shrink-0 text-[10px] ${onTint ? "text-white/85" : "text-emerald-600 dark:text-emerald-400"}`}>
                    Done
                  </span>
                ) : v.state === "approved" ? (
                  <span className={`shrink-0 text-[10px] ${onTint ? "text-white/85" : "text-emerald-600 dark:text-emerald-400"}`}>
                    Approved
                  </span>
                ) : v.state === "changes" ? (
                  <span className={`shrink-0 text-[10px] ${onTint ? "text-white/85" : "text-orange-600 dark:text-orange-400"}`}>
                    Changes
                  </span>
                ) : v.state === "rejected" ? (
                  <span className={`shrink-0 text-[10px] ${onTint ? "text-white/85" : "text-rose-600 dark:text-rose-400"}`}>
                    Rejected
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      {expanded && (
        <div className="mt-2 overflow-hidden rounded-xl border border-border/80 bg-background text-foreground shadow-sm motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-200">
          <FeedbackComments
            key={expanded.key}
            asset={expanded.asset}
            n={expanded.n}
            href={expanded.href}
            countHint={expanded.comments}
            title={expanded.title}
            statusLabel={statusText(expanded)}
            onClose={collapse}
          />
        </div>
      )}
    </div>
  );
}

/** Where the Review page draws its comment box in feedback mode (it portals it here). */
export function FeedbackSlot() {
  return <div ref={setSlot} className="relative rounded-2xl border-2 border-[var(--workspace-tint)] bg-[color-mix(in_srgb,var(--workspace-tint)_8%,hsl(var(--background)))] p-3" />;
}
