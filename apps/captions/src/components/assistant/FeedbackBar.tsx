import { MessageSquareText } from "lucide-react";
import { useFeedback } from "@/lib/review-feedback";

const setSlot = (el: HTMLElement | null) => useFeedback.setState({ slot: el });
const toggle = () => useFeedback.setState((s) => ({ on: !s.on }));

/**
 * Over the message box while a Review video stands beside the chats: switches the box to the video's comment box
 * (feedback mode) and back. In feedback mode it says how many comments the video has; the chat reads them.

 * Feedback mode wears the workspace's colour through --workspace-tint (index.css): the chat side turns the violet
 * classes grey (tailwind.config.js), and this mode has to stand out.
 */
export function FeedbackBar() {
  const { count, on } = useFeedback();
  if (count === null) return null;
  return (
    <div
      className={
        on
          ? "mx-4 -mb-4 rounded-t-2xl border border-b-0 border-[var(--workspace-tint)] bg-[var(--workspace-tint)] px-3 pt-1.5 pb-5 text-xs text-white motion-safe:animate-in motion-safe:fade-in"
          : "mx-4 -mb-4 rounded-t-2xl border border-b-0 border-violet-400/50 bg-violet-50 px-3 pt-1.5 pb-5 text-xs motion-safe:animate-in motion-safe:fade-in dark:border-violet-400/25 dark:bg-violet-400/10"
      }
    >
      <div className="flex min-h-6 items-center gap-2">
        <MessageSquareText className={on ? "size-3.5 shrink-0" : "size-3.5 shrink-0 text-violet-600 dark:text-violet-300"} aria-hidden />
        <span className="shrink-0 font-medium">{on ? "Feedback mode: writing comments on the video" : "Feedback mode"}</span>
        <span className={on ? "min-w-0 flex-1 truncate text-white/80" : "min-w-0 flex-1 truncate text-muted-foreground"}>
          {on ? `${count} comment${count === 1 ? "" : "s"} on this video · the chat reads them` : "Timecoded comments on this video"}
        </span>
        <button
          type="button"
          onClick={toggle}
          className={
            on
              ? "shrink-0 rounded-md bg-white px-2 py-0.5 text-xs font-semibold text-black hover:bg-white/90"
              : "shrink-0 rounded px-1 py-0.5 text-xs font-medium text-foreground hover:bg-foreground/5"
          }
        >
          {on ? "Back to chat" : "Switch to feedback mode"}
        </button>
      </div>
    </div>
  );
}

/** Where the Review page draws its comment box in feedback mode (it portals it here). */
export function FeedbackSlot() {
  return <div ref={setSlot} className="relative rounded-2xl border-2 border-[var(--workspace-tint)] bg-[color-mix(in_srgb,var(--workspace-tint)_8%,hsl(var(--background)))] p-3" />;
}
