import { Film } from "lucide-react";
import { useNavigate } from "react-router";
import type { AssistantMessage, CutState } from "@contracts/assistant";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useChatMode, washTo } from "@/lib/chat-mode";
import { useFeedback } from "@/lib/review-feedback";
import { chatFeedbackVideos } from "./FeedbackBar";

const STANDS: Partial<Record<CutState, string>> = { approved: "Approved", changes: "Changes requested", updating: "Being made" };
/** Where a video stands, as its card says it: its state, and how many of its comments are still open. */
const standsAs = (v: { state?: CutState; openComments: number }): string =>
  `${(v.state && STANDS[v.state]) ?? "Needs review"}${v.openComments ? ` · ${v.openComments} open` : ""}`;

/**
 * The videos this chat made, in the chat's bar: each one's newest draft, where it stands and its open comments, and a
 * click opens it beside the chat. Shown once the chat has made two: a chat of eight episodes was asked "where are the
 * others" four times, each of them buried somewhere up the scroll. A rejected or deleted one is not listed
 * (chatFeedbackVideos): Review's Rejected tab has those.
 */
export function ChatVideos({ messages }: { messages?: AssistantMessage[] }) {
  const navigate = useNavigate();
  const current = useFeedback((s) => s.current);
  const videos = chatFeedbackVideos(messages, current);
  if (videos.length < 2) return null;
  const open = (href: string) => {
    const cm = useChatMode.getState();
    if (cm.on && (!cm.page || cm.bare)) washTo({ page: true, bare: false });
    navigate(href);
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground tabular-nums transition-colors hover:bg-muted hover:text-foreground"
          aria-label={`This chat's ${videos.length} videos`}
          title="This chat's videos"
        >
          <Film className="size-4" />
          {videos.length}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-96 max-w-[90vw]">
        <DropdownMenuLabel>This chat's videos</DropdownMenuLabel>
        {videos.map((v) => (
          <DropdownMenuItem key={v.key} onClick={() => open(v.href)} className="flex items-center gap-3" title={v.title}>
            <span className={v.isCurrent ? "min-w-0 flex-1 truncate font-medium" : "min-w-0 flex-1 truncate"}>{v.shortTitle}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{standsAs(v)}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
