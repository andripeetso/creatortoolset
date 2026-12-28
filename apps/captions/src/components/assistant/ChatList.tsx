import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { AlarmClock, AlarmClockOff, Check, ChevronDown, CircleAlert, Clock, FolderPlus, Loader2, Pin, PinOff, Search, SquarePen, Trash2, Undo2, X } from "lucide-react";
import { Link } from "react-router";
import type { AssistantChat, AssistantView } from "@contracts/assistant";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { chatText, deletePast, getChat, pinChat, renameChat, settleChat, snoozeChat, startOver, unreadChat } from "@/lib/assistant";
import { localInput, snoozeChoices, snoozeLeft } from "@/lib/snooze";
import { onTopic } from "@/lib/sync";
import { undoable } from "@/lib/undo";
import { cn } from "@/lib/utils";
import { draftPreview, hasDraftContent, useChatDrafts, type NewChatDraft } from "./chat-drafts";
import { DeleteChatDialog } from "./DeleteChatDialog";
import { WorkingFor } from "./WorkCards";
import { WORK_ICONS } from "./work-icons";
import { ChatFilterButton, useChatFilter, useWorkspaceMarks, WorkspaceBadge } from "./Workspaces";

/** The longest a timer may wait (a longer one fires at once): past that the half-minute look brings a chat back. */
const TIMER_MOST = 24 * 3600_000;

/** Every chat (GET /api/assistant/chats), read again whenever the server says the assistant changed. */
export function useChats(on: boolean): [AssistantChat[] | null, () => void, (chat: AssistantChat) => void] {
  // A successful turn can precede its list update, even when another chat is open.
  const [accepted, setAccepted] = useState<AssistantChat[]>([]);
  const [chats, setChats] = useState<AssistantChat[] | null>(null);
  const lastApplied = useRef(0);
  const nextRead = useRef(0);
  const load = useCallback(() => {
    const read = ++nextRead.current;
    void fetch("/api/assistant/chats", { credentials: "same-origin" })
      .then((r) => (r.ok ? (r.json() as Promise<{ chats: AssistantChat[] }>) : null))
      .then((d) => {
        if (!d || read < lastApplied.current) return;
        lastApplied.current = read;
        setChats(d.chats);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (!on) return;
    load();
    return onTopic("assistant", load);
  }, [on, load]);
  // A chat put away comes back at its time: the list is read again then. On time while the window is open and the
  // computer awake; else at the next look (every half minute while anything is away, and when the window is shown
  // again), which also covers a computer that slept and a clock a little ahead of the server's.
  const next = Math.min(...(chats ?? []).flatMap((c) => (c.snoozed ? [c.snoozed] : [])));
  useEffect(() => {
    if (!on || !Number.isFinite(next)) return;
    const look = () => Date.now() >= next && load();
    const shown = () => document.visibilityState === "visible" && look();
    const every = setInterval(look, 30_000);
    const due = next - Date.now() < TIMER_MOST ? setTimeout(load, Math.max(next - Date.now(), 0) + 1000) : undefined;
    document.addEventListener("visibilitychange", shown);
    return () => {
      clearInterval(every);
      clearTimeout(due);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [on, next, load]);
  const pending = useMemo(() => accepted.filter((row) => !chats?.some((c) => c.id === row.id && c.count)), [accepted, chats]);
  useEffect(() => {
    if (pending.length < accepted.length) setAccepted(pending);
  }, [pending, accepted]);
  const rows = useMemo(() => pending.length
    ? [...pending, ...(chats ?? []).filter((c) => !pending.some((row) => row.id === c.id))]
    : chats, [pending, chats]);
  return [rows, load, (row) => setAccepted((current) => [row, ...current])];
}

type ChatRow = AssistantChat & { sending?: boolean };

/** Until acceptance, keep a local row that opens the draft, even if a list refresh
 * already includes its server id. Selection belongs to the conversation on screen. */
export function withFirstChats(
  listed: AssistantChat[] | null,
  sending: { draftId: string; item: { chat?: string; workspace?: string }; title: string; at: number }[],
  selected?: string,
): ChatRow[] | null {
  if (!listed && !sending.length) return null;
  const previews = sending.map(({ draftId, item, title, at }): ChatRow => ({
    id: draftId, title, at, workspace: item.workspace, count: 1, last: "",
    open: draftId === selected || undefined, working: true, sending: true,
  }));
  const rows = (listed ?? []).filter((c) => !sending.some((f) => f.item.chat === c.id)).map((c) => {
    const open = c.id === selected || undefined;
    return c.open === open ? c : { ...c, open };
  });
  return [...previews, ...rows];
}

const shortDate = { month: "short", day: "numeric" } as const;

export const ago = (at: number, formatter?: Intl.DateTimeFormat) => {
  const mins = Math.round((Date.now() - at) / 60_000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)}h`;
  if (mins < 7 * 24 * 60) return `${Math.round(mins / 1440)}d`;
  const date = new Date(at);
  return formatter && Number.isFinite(date.getTime()) ? formatter.format(date) : date.toLocaleDateString([], shortDate);
};

/** A chat nothing was said in yet has no first message to be named after. */
export const chatTitle = (c: Pick<AssistantChat, "title" | "count">) => (c.count ? c.title : "New chat");

export type ChatGroup = { name: string; chats: AssistantChat[] };

/**
 * The list's order: the pinned chats first (the newest pin on top), then what asks you something, what is still
 * working, and the rest (what finished since you looked, then the others), newest first in each. Chats put away till
 * later and settled chats are apart, each in its own fold: the ones put away by when they come back. A chat nothing
 * was said in is not in the list: it is the new-chat screen, and no chat until its first message. `query` keeps the
 * chats whose title, newest line or unsent reply contains every word.
 */
export function groupChats(chats: AssistantChat[], query = "", replies: Record<string, { text: string }> = {}): { groups: ChatGroup[]; snoozed: AssistantChat[]; settled: AssistantChat[] } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (c: AssistantChat) => words.every((w) => `${c.title} ${c.last} ${replies[c.id]?.text ?? ""}`.toLowerCase().includes(w));
  const all = chats.filter((c) => c.count && hit(c));
  const settled = all.filter((c) => c.settled && !c.asks && (!c.working || c.processing));
  const snoozed = all.filter((c) => c.snoozed && !settled.includes(c)).sort((a, b) => a.snoozed! - b.snoozed!);
  const here = all.filter((c) => !settled.includes(c) && !snoozed.includes(c));
  const loose = here.filter((c) => !c.pinned);
  const rest = loose.filter((c) => !c.asks && !c.working);
  const done = (c: AssistantChat) => !!c.unread && !c.open;
  return {
    groups: [
      { name: "Pinned", chats: here.filter((c) => c.pinned).sort((a, b) => b.pinned! - a.pinned!) },
      { name: "Needs you", chats: loose.filter((c) => c.asks) },
      { name: "Working", chats: loose.filter((c) => !c.asks && c.working) },
      { name: "Recent", chats: [...rest.filter(done), ...rest.filter((c) => !done(c))] },
    ].filter((g) => g.chats.length),
    snoozed,
    settled,
  };
}

/** The address that opens a chat (any page of the app opens it): what its menu copies as its link. */
const chatLink = (id: string) => `${window.location.origin}/?chat=${id}`;

const rowBtn = "flex items-center rounded-md px-1.5 text-muted-foreground hover:bg-background hover:text-foreground";

export type NewChatOpts = { workspaceId?: string | null; keepPage?: boolean };

type ChatListProps = {
  chats: AssistantChat[] | null;
  drafts?: NewChatDraft[];
  activeDraftId?: string | null;
  onOpen: (id: string) => Promise<unknown> | void;
  onOpenDraft?: (id: string) => void;
  onDiscardDraft?: (id: string) => void;
  onNew: (opts?: NewChatOpts) => Promise<unknown> | void;
  onView?: (view: AssistantView) => void;
  onScopeWorkspace?: (id: string) => void;
  reload: () => void;
  /** New chat, at the end of the search row. */
  newButton?: ReactNode;
};

function chatActions({
  onOpen, onNew, onView, activeDraftId, reload, navigate, setRenaming, setMenuOf, setCustom, setDeleting,
}: Pick<ChatListProps, "onOpen" | "onNew" | "onView" | "activeDraftId" | "reload"> & {
  navigate: ReturnType<typeof useNavigate>;
  setRenaming: (id: string | null) => void;
  setMenuOf: (id: string | null) => void;
  setCustom: (chat: AssistantChat) => void;
  setDeleting: (chat: AssistantChat) => void;
}) {
  /** Once the open chat leaves the list, stay in its workspace on a new chat and clear it on the server too. */
  const moveOn = async (gone: AssistantChat, nextView?: AssistantView) => {
    if (!gone.open) return;
    if (!activeDraftId) await onNew({ workspaceId: gone.workspace, keepPage: true });
    const draftAfter = useChatDrafts.getState().activeDraftId;
    const v = nextView ?? (await startOver().then((r) => (r.ok ? r.data : null)));
    if (v && useChatDrafts.getState().activeDraftId === draftAfter) onView?.(v);
  };
  /** What a settle takes from a chat besides its place: its pin and its snooze. An undo gives them back, the pin where it was. */
  const giveBack = async (c: AssistantChat) => {
    if (c.pinned) await pinChat(c.id, true, c.pinned);
    // (a time that has passed meanwhile is refused there, and the chat stays in the list)
    if (c.snoozed) await snoozeChat(c.id, c.snoozed);
  };
  const settle = (c: AssistantChat, on: boolean) =>
    void (async () => {
      const r = await settleChat(c.id, on);
      if (r.ok && on) {
        await moveOn(c);
        undoable("settled", async () => {
          await settleChat(c.id, false);
          await giveBack(c);
          reload();
        });
      }
      reload();
    })();
  /** Put a chat away until `until`, or bring it back now (null). */
  const snooze = (c: AssistantChat, until: number | null) =>
    void (async () => {
      if (until !== null && until <= Date.now()) return void toast.error("That time has passed");
      const r = await snoozeChat(c.id, until);
      if (r.ok && until !== null) {
        await moveOn(c);
        undoable("snoozed", async () => {
          await snoozeChat(c.id, c.snoozed && c.snoozed > Date.now() ? c.snoozed : null);
          reload();
        });
      }
      reload();
    })();
  const pin = (c: AssistantChat, on: boolean) =>
    void (async () => {
      const r = await pinChat(c.id, on);
      if (r.ok && !on)
        undoable("unpinned", async () => {
          await pinChat(c.id, true, c.pinned);
          reload();
        });
      reload();
    })();
  const rename = (c: AssistantChat, title: string) =>
    void (async () => {
      setRenaming(null);
      const name = title.replace(/\s+/g, " ").trim();
      if (name === chatTitle(c)) return;
      if (!name) return void toast.error("A chat's name cannot be empty");
      await renameChat(c.id, name);
      reload();
    })();
  const copy = (text: string, what: string) => void navigator.clipboard.writeText(text).then(() => toast.success(`${what} copied`, { description: text }), () => toast.error("Could not copy"));
  // The write starts inside the click, with the text still on its way: WebKit refuses a copy made after an await.
  const copyWhole = (id: string) => {
    const text = getChat(id).then((r) => (r.ok ? chatText(r.data.messages) : Promise.reject(new Error(r.error))));
    void navigator.clipboard
      .write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })])
      .then(() => toast.success("Whole chat copied"), () => void text.then(() => toast.error("Could not copy"), (e: Error) => toast.error(e.message)));
  };
  const deleteChat = async (c: AssistantChat) => {
    const r = await deletePast(c.id);
    if (!r.ok) throw new Error(r.error);
    await moveOn(c, r.data);
    reload();
  };

  const snoozeItems = (c: AssistantChat, menu: "context" | "dropdown") => <SnoozeItems menu={menu} onPick={(until) => snooze(c, until)} onCustom={() => setCustom(c)} />;

  return { onOpen, onNew, reload, navigate, setRenaming, setMenuOf, setDeleting, settle, snooze, pin, rename, copy, copyWhole, deleteChat, snoozeItems };
}

const ChatListRow = memo(
  function ChatListRow({ c, ws, marked, isOpen, menuOpen, renaming, time, actions }: {
    c: ChatRow;
    ws?: ComponentProps<typeof WorkspaceBadge>["ws"];
    marked: boolean;
    isOpen: boolean;
    menuOpen: boolean;
    renaming: boolean;
    time: string;
    actions: ReturnType<typeof chatActions>;
  }) {
    const { onOpen, onNew, reload, navigate, setRenaming, setMenuOf, setDeleting, settle, snooze, pin, rename, copy, copyWhole, snoozeItems } = actions;
    const title = chatTitle(c);
    const unsent = useChatDrafts((s) => s.replyDrafts[c.id]?.text.trim());
    const last = unsent ? `Draft · ${unsent}` : c.last;
    const Made = c.on && WORK_ICONS[c.on.kind];
    // The local first message can be opened, but there is no saved chat to rename, pin or delete yet.
    if (c.sending) return (
      <li>
        <button
          type="button"
          aria-label={title}
          aria-current={c.open}
          onClick={() => void onOpen(c.id)}
          className={cn("flex w-full items-center gap-1.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium", c.open ? "bg-zinc-500/15" : "hover:bg-zinc-500/10")}
        >
          {ws && <WorkspaceBadge ws={ws} />}
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <Loader2 className="size-3 shrink-0 text-[var(--tint)] motion-safe:animate-spin" aria-label="Sending" />
        </button>
      </li>
    );
    // what the row's own buttons are: a settled chat comes back, one put away wakes, any other is put away or settled
    const buttons: ReactNode = c.settled ? (
      <button type="button" onClick={() => settle(c, false)} className={rowBtn} aria-label={`Un-settle "${title}"`} title="Un-settle">
        <Undo2 className="size-3.5" />
      </button>
    ) : c.snoozed ? (
      <button type="button" onClick={() => snooze(c, null)} className={rowBtn} aria-label={`Wake "${title}" now`} title="Wake now">
        <AlarmClockOff className="size-3.5" />
      </button>
    ) : (
      <>
        {/* one that asks you something is back the moment it is put away: it has no clock */}
        {!c.asks && <DropdownMenu onOpenChange={(o) => setMenuOf(o ? c.id : null)}>
          <DropdownMenuTrigger asChild>
            <button type="button" className={rowBtn} aria-label={`Snooze "${title}"`} title="Snooze">
              <Clock className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-52">
            {snoozeItems(c, "dropdown")}
          </DropdownMenuContent>
        </DropdownMenu>}
        {(!c.working || c.processing) && (
          <button type="button" onClick={() => settle(c, true)} className={cn(rowBtn, "-mr-1 gap-1 text-xs")} aria-label={`Settle "${title}"`} title="Settle: mark as done">
            <Check className="size-3.5" />
            Settle
          </button>
        )}
      </>
    );
    return (
      <ContextMenu onOpenChange={(o) => setMenuOf(o ? c.id : null)}>
        <ContextMenuTrigger asChild>
          <li
            data-menu={menuOpen || undefined}
            onDoubleClick={() => setRenaming(c.id)}
            className={cn("chat-row relative rounded-lg", isOpen ? "bg-zinc-500/15" : marked || menuOpen ? "bg-zinc-500/10" : "hover:bg-zinc-500/10")}
          >
            {/* the whole row opens the chat; what stands on it (the pin, the buttons, the name's box) is over this */}
            <button
              type="button"
              // (the second press of a double-click is the rename's, not another opening)
              onClick={(e) => e.detail < 2 && void onOpen(c.id)}
              onKeyDown={(e) => e.key === "F2" && setRenaming(c.id)}
              aria-current={isOpen || undefined}
              aria-label={title}
              className="absolute inset-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--violet-600))]"
            />
            <div className="pointer-events-none relative flex min-w-0 flex-col gap-0.5 px-2.5 py-2">
              <span className="flex h-5 min-w-0 items-center gap-1.5">
                {ws && <WorkspaceBadge ws={ws} />}
                {!!c.pinned && (
                  <button type="button" onClick={() => pin(c, false)} className="group/pin pointer-events-auto -ml-0.5 shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground" aria-label={`Unpin "${title}"`} title="Unpin">
                    <Pin className="size-3 group-hover/pin:hidden" />
                    <PinOff className="hidden size-3 group-hover/pin:block" />
                  </button>
                )}
                {renaming ? (
                  <NameBox name={title} onName={(name) => rename(c, name)} onCancel={() => setRenaming(null)} />
                ) : (
                  <span className={cn("min-w-0 flex-1 truncate text-[13px] font-medium", (c.settled || c.snoozed || !c.count) && "text-muted-foreground")}>{title}</span>
                )}
                {/* the time and the buttons share this place (index.css, .chat-row): it is as wide as the one on show, so only the name gets shorter */}
                <span className="relative ml-auto flex h-5 min-w-8 shrink-0 items-stretch justify-end">
                  <span className="chat-row-when flex items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
                    {c.snoozed ? (
                      <span className="flex items-center gap-1" title={`Snoozed until ${new Date(c.snoozed).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`}>
                        <AlarmClock className="size-3" aria-label="Snoozed for" />
                        {time}
                      </span>
                    ) : c.asks ? (
                      <>
                        <span className="size-2 rounded-full bg-[rgb(var(--violet-600))] ring-[3px] ring-[rgb(var(--violet-600)/0.2)]" aria-label="Needs an answer" />
                        {time}
                      </>
                    ) : c.working ? (
                      // counts from when the active reply or running work card started, even if follow-up messages arrived
                      <span className="flex items-center gap-1.5 text-[rgb(var(--violet-600))]" title={c.processing ? "Processing video or background work" : "Working"}>
                        <Loader2 className="size-3 motion-safe:animate-spin" aria-label={c.processing ? "Processing" : "Working"} />
                        {c.processing && <span>Processing</span>}
                        <WorkingFor since={c.workingSince ?? c.at} compact />
                      </span>
                    ) : c.limited ? (
                      <span className="flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400" title="Usage limit reached">
                        <CircleAlert className="size-3" aria-hidden />
                        Limited
                      </span>
                    ) : c.woke && !c.open ? (
                      <span className="flex items-center gap-1 font-medium text-amber-500">
                        <AlarmClock className="size-3" aria-hidden />
                        Woke
                      </span>
                    ) : c.unread && !c.open ? (
                      <span className="flex items-center gap-1 font-medium text-emerald-500">
                        <Check className="size-3" aria-hidden />
                        Done
                      </span>
                    ) : c.count ? (
                      time
                    ) : null}
                  </span>
                  {!!c.count && !renaming && <span className="chat-row-do flex items-stretch">{buttons}</span>}
                </span>
              </span>
              {(c.on || last) && (
                <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                  {Made && (
                    <span className="flex max-w-[60%] shrink-0 items-center gap-1 text-foreground/70" title={`Last made: ${c.on!.title}`}>
                      <Made className="size-3 shrink-0" aria-hidden />
                      <span className="truncate">{c.on!.title}</span>
                      {last && <span aria-hidden>·</span>}
                    </span>
                  )}
                  <span className="min-w-0 truncate">{last}</span>
                </span>
              )}
            </div>
          </li>
        </ContextMenuTrigger>
        {/* the focus does not go back to the row when the menu closes: Rename's box takes it */}
        <ContextMenuContent className="min-w-52" onCloseAutoFocus={(e) => e.preventDefault()}>
          <ContextMenuItem onSelect={() => void onNew()}>New chat</ContextMenuItem>
          <ContextMenuItem onSelect={() => pin(c, !c.pinned)}>{c.pinned ? "Unpin chat" : "Pin chat"}</ContextMenuItem>
          {(!c.working || c.processing) && <ContextMenuItem onSelect={() => settle(c, !c.settled)}>{c.settled ? "Un-settle chat" : "Settle chat"}</ContextMenuItem>}
          {c.snoozed ? (
            <ContextMenuItem onSelect={() => snooze(c, null)}>Wake chat</ContextMenuItem>
          ) : c.asks ? null : (
            <ContextMenuSub>
              <ContextMenuSubTrigger>Snooze</ContextMenuSubTrigger>
              <ContextMenuSubContent className="min-w-52">{snoozeItems(c, "context")}</ContextMenuSubContent>
            </ContextMenuSub>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => setRenaming(c.id)}>Rename chat</ContextMenuItem>
          {/* the open chat is being looked at: it cannot be not looked at */}
          {!c.open && !c.working && !c.unread && (
            <ContextMenuItem
              onSelect={() =>
                void unreadChat(c.id).then((r) => {
                  if (!r.ok) toast.error(r.error);
                  reload();
                })
              }
            >
              Mark unread
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          <ContextMenuSub>
            <ContextMenuSubTrigger>Copy</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem onSelect={() => copy(chatLink(c.id), "Chat link")}>Chat link</ContextMenuItem>
              <ContextMenuItem onSelect={() => copy(c.id, "Chat ID")}>Chat ID</ContextMenuItem>
              <ContextMenuItem onSelect={() => copyWhole(c.id)}>Whole chat</ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
          <ContextMenuItem onSelect={() => navigate(c.workspace ? `/projects?edit=${encodeURIComponent(c.workspace)}` : "/projects")}>Workspace settings</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onSelect={() => setDeleting(c)}>
            <Trash2 />
            Delete chat
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  },
);

/**
 * The chats in chat mode. On a row, under the pointer, the time gives its place to two buttons: the clock puts the
 * chat away until a time (it is back then, or sooner if it asks something or fails), and Settle is done with it, kept
 * (it folds under Settled on every device). ⌘Z takes back a settle, a snooze or an unpin. A right-click has the rest:
 * pin, rename (also a double-click, or F2), mark unread, copy the chat's link, id or whole text, the project's settings, and
 * delete, which asks first. Settling, putting away or deleting the open chat opens a new chat in its workspace instead
 * of jumping to another chat. The search box narrows the list as you type: ↓ and ↑ move through it, Enter opens, Escape clears.
 */
export function ChatList({
  chats,
  drafts,
  activeDraftId,
  onOpen,
  onOpenDraft,
  onDiscardDraft,
  onNew,
  onView,
  onScopeWorkspace,
  reload,
  newButton,
}: ChatListProps) {
  const navigate = useNavigate();
  // chats of every workspace, each with its mark; the filter keeps one workspace's (owner, 11-14)
  const { byId, many } = useWorkspaceMarks();
  const [filter, setFilter] = useChatFilter();
  const [showSettled, setShowSettled] = useState(false);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(-1);
  /** The row whose menu is open (its buttons stay while it is), the one being renamed, the one a time is being picked for. */
  const [menuOf, setMenuOf] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [custom, setCustom] = useState<AssistantChat | null>(null);
  const [deleting, setDeleting] = useState<AssistantChat | null>(null);
  const box = useRef<HTMLInputElement>(null);
  const replies = useChatDrafts((s) => query.trim() ? s.replyDrafts : undefined);
  const { groups, snoozed, settled } = useMemo(() => groupChats((chats ?? []).filter((c) => !filter || !c.workspace || c.workspace === filter), query, replies), [chats, query, filter, replies]);
  const shownDrafts = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (drafts ?? []).filter((d) => {
      if (!hasDraftContent(d)) return false;
      if (filter && d.workspaceId && d.workspaceId !== filter) return false;
      if (!words.length) return true;
      const wsName = d.workspaceId ? (byId.get(d.workspaceId)?.name ?? "") : "";
      const hay = `${wsName} ${draftPreview(d)}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [drafts, filter, query, byId]);
  // while searching, the folded chats are in the list too: a search finds everything
  const searching = !!query.trim();
  const snoozedOpen = showSnoozed || searching;
  const settledOpen = showSettled || searching;
  const rows = useMemo(() => [...groups.flatMap((g) => g.chats), ...(snoozedOpen ? snoozed : []), ...(settledOpen ? settled : [])], [groups, snoozed, settled, snoozedOpen, settledOpen]);
  useEffect(() => setAt(-1), [query]);
  const actions = useMemo(
    () => chatActions({ onOpen, onNew, onView, activeDraftId, reload, navigate, setRenaming, setMenuOf, setCustom, setDeleting }),
    [onOpen, onNew, onView, activeDraftId, reload, navigate],
  );
  // not read yet: its room is kept, so what stands under the list is in its place from the first moment
  if (!chats) return <div className="flex-1" />;

  // Pass each row only its own state. Recompute the label so time can advance even for unchanged chats.
  const date = new Intl.DateTimeFormat([], shortDate);
  const row = (c: ChatRow) => (
    <ChatListRow
      key={c.id}
      c={c}
      actions={actions}
      ws={many && c.workspace ? byId.get(c.workspace) : undefined}
      marked={rows[at]?.id === c.id}
      isOpen={!!c.open && !activeDraftId}
      menuOpen={menuOf === c.id}
      renaming={renaming === c.id}
      time={c.snoozed ? snoozeLeft(c.snoozed) : ago(c.at, date)}
    />
  );
  const head = "flex items-center justify-between px-2.5 pb-1 text-[10.5px] font-semibold tracking-[0.08em] text-muted-foreground/80 uppercase";
  /** A fold under the list: chats put away till later, settled chats. Open while searching. */
  const fold = (name: string, list: AssistantChat[], open: boolean, toggle: () => void) =>
    !!list.length && (
      <section>
        <button type="button" onClick={toggle} aria-expanded={open} disabled={searching} className={cn(head, "w-full gap-2 pb-0 hover:text-foreground disabled:hover:text-muted-foreground/80")}>
          {name}
          <span className="h-px flex-1 bg-border" />
          <span className="tabular-nums">{list.length}</span>
          {!searching && <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} />}
        </button>
        {open && <ul className="mt-1 flex flex-col gap-px">{list.map(row)}</ul>}
      </section>
    );
  const newWorkspaceLink = (
    <Link to="/projects?add=1" className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground" aria-label="New workspace" title="New workspace">
      <FolderPlus className="size-4" />
    </Link>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {many && (
        <div className="mx-2 mt-2 flex shrink-0 items-center gap-1">
          <ChatFilterButton
            filter={filter}
            onFilter={(id) => {
              setFilter(id);
              if (id) onScopeWorkspace?.(id);
            }}
            className="min-w-0 flex-1"
          />
          {newWorkspaceLink}
        </div>
      )}
      {/* the search and a new chat (plus new workspace when there is only one) */}
      <div className={cn("mx-2 mb-1 flex shrink-0 items-center gap-0.5", many ? "mt-1.5" : "mt-2")}>
        <label className="mr-1 flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-zinc-500/10 px-2.5 text-muted-foreground focus-within:ring-1 focus-within:ring-[rgb(var(--violet-600))]">
          <Search className="size-3.5 shrink-0" aria-hidden />
          <input
            ref={box}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setAt((i) => Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1))));
              } else if (e.key === "Enter" && rows[Math.max(at, 0)]) {
                void onOpen(rows[Math.max(at, 0)]!.id);
                setQuery("");
              } else if (e.key === "Escape" && query) {
                e.stopPropagation();
                setQuery("");
              }
            }}
            placeholder="Search chats"
            aria-label="Search chats"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
          />
          {query && (
            <button type="button" onClick={() => (setQuery(""), box.current?.focus())} aria-label="Clear the search" className="rounded p-0.5 hover:text-foreground">
              <X className="size-3.5" />
            </button>
          )}
        </label>
        {!many && newWorkspaceLink}
        {newButton}
      </div>
      {/* keeps its bar's room at all times: a list that starts to scroll moves nothing; scrolling it never scrolls the page */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-scroll overscroll-contain py-2 pr-2 pl-2 bars:pr-0">
        {!!shownDrafts.length && (
          <ul className="flex flex-col gap-1.5" aria-label="Draft chats">
            {shownDrafts.map((d) => {
              const active = activeDraftId === d.id;
              const ws = d.workspaceId ? byId.get(d.workspaceId) : undefined;
              const preview = draftPreview(d);
              return (
                <li
                  key={d.id}
                  data-chat-draft={d.id}
                  className={cn(
                    "group/draft relative rounded-lg border transition-colors",
                    active ? "border-border bg-zinc-500/15" : "border-border/60 bg-zinc-500/[0.06] hover:bg-zinc-500/12",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onOpenDraft?.(d.id)}
                    aria-current={active || undefined}
                    aria-label={`Draft: ${preview}`}
                    className="absolute inset-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--violet-600))]"
                  />
                  <div className="pointer-events-none relative flex min-w-0 flex-col gap-1 px-2.5 py-2">
                    <span className="flex h-4 min-w-0 items-center gap-1.5">
                      <SquarePen className="size-3 shrink-0 text-amber-500" aria-hidden />
                      {many && ws ? (
                        <>
                          <WorkspaceBadge ws={ws} />
                          <span className="min-w-0 truncate text-[11px] text-muted-foreground">{ws.name}</span>
                        </>
                      ) : (
                        <span className="text-[11px] text-muted-foreground">Draft</span>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDiscardDraft?.(d.id);
                        }}
                        aria-label={`Discard draft "${preview}"`}
                        title="Discard draft"
                        className="pointer-events-auto ml-auto flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground focus-visible:opacity-100 group-hover/draft:opacity-100 [@media(hover:none)]:opacity-100"
                      >
                        <X className="size-3" />
                      </button>
                    </span>
                    <span className="min-w-0 truncate text-[13px] font-medium text-foreground">{preview}</span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {groups.map((g) => (
          <section key={g.name}>
            <h3 className={head}>
              {g.name}
              <span className="tabular-nums">{g.chats.length}</span>
            </h3>
            <ul className="flex flex-col gap-px">{g.chats.map(row)}</ul>
          </section>
        ))}
        {!shownDrafts.length && !rows.length && !snoozed.length && !settled.length && <p className="px-2.5 py-1 text-[13px] text-muted-foreground">{searching ? "No chats found" : filter && byId.get(filter) ? `No chats in ${byId.get(filter)!.name}` : "No chats"}</p>}
        {fold("Snoozed", snoozed, snoozedOpen, () => setShowSnoozed((v) => !v))}
        {fold("Settled", settled, settledOpen, () => setShowSettled((v) => !v))}
      </div>
      {/* made anew for each chat it is opened for: its time starts an hour from then */}
      <SnoozeUntil key={custom?.id ?? ""} chat={custom} onClose={() => setCustom(null)} onPick={(until) => custom && actions.snooze(custom, until)} />
      <DeleteChatDialog chat={deleting} title={deleting ? chatTitle(deleting) : ""} onClose={() => setDeleting(null)} onDelete={actions.deleteChat} />
    </div>
  );
}

/**
 * The times a chat can be put away until, in either kind of menu. Worked out when the menu opens (it is drawn only
 * then), and the one picked again at the click: "In 1 hour" is an hour from the click.
 */
function SnoozeItems({ menu, onPick, onCustom }: { menu: "context" | "dropdown"; onPick: (until: number) => void; onCustom: () => void }) {
  const Item = menu === "context" ? ContextMenuItem : DropdownMenuItem;
  const Line = menu === "context" ? ContextMenuSeparator : DropdownMenuSeparator;
  return (
    <>
      {snoozeChoices().map((s) => (
        <Item key={s.label} onSelect={() => onPick(snoozeChoices().find((x) => x.label === s.label)?.until ?? s.until)}>
          {s.label}
          <span className="ml-auto pl-4 text-xs text-muted-foreground tabular-nums">{s.when}</span>
        </Item>
      ))}
      <Line />
      <Item onSelect={onCustom}>Custom…</Item>
    </>
  );
}

/**
 * A chat's name in a box on its row: Enter or a click elsewhere names it, Escape leaves it as it was. The box takes
 * the focus, its text selected, once the menu it was asked from is gone (a menu that is closing still holds the focus).
 */
function NameBox({ name, onName, onCancel }: { name: string; onName: (name: string) => void; onCancel: () => void }) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let frame = 0;
    let tries = 0;
    const take = () => {
      if (document.querySelector('[role="menu"]') && tries++ < 40) return void (frame = requestAnimationFrame(take));
      box.current?.focus();
      box.current?.select();
    };
    take();
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <input
      ref={box}
      defaultValue={name}
      aria-label="The chat's name"
      onBlur={(e) => onName(e.currentTarget.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") onCancel();
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className="pointer-events-auto -mx-1 h-5 min-w-0 flex-1 rounded bg-background px-1 text-[13px] font-medium text-foreground outline-none ring-1 ring-[rgb(var(--violet-600))]"
    />
  );
}

/** Custom…: a date and a time to put a chat away until (an hour from now, until another is picked). */
function SnoozeUntil({ chat, onClose, onPick }: { chat: AssistantChat | null; onClose: () => void; onPick: (until: number) => void }) {
  const [when, setWhen] = useState(() => localInput(Date.now() + 3600_000));
  const until = when ? new Date(when).getTime() : Number.NaN;
  return (
    <Dialog open={!!chat} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Snooze until</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (Number.isNaN(until)) return;
            onPick(until);
            onClose();
          }}
        >
          <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} aria-label="Date and time" className="h-9 rounded-md border bg-background px-2.5 text-sm text-foreground" autoFocus />
          <DialogFooter>
            <button type="button" onClick={onClose} className="h-8 rounded-md px-3 text-sm text-muted-foreground hover:bg-muted hover:text-foreground">
              Cancel
            </button>
            <button type="submit" disabled={Number.isNaN(until)} className="h-8 rounded-md bg-[rgb(var(--violet-600))] px-3 text-sm font-medium text-white disabled:opacity-50">
              Snooze
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
