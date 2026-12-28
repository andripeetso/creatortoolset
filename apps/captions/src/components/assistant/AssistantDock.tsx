import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { ArrowUpRight, ChevronDown, Clapperboard, CornerDownLeft, FileText, Film, Folder, GitFork, KeyRound, Loader2, MessageCircle, PanelRight, PanelRightClose, RotateCcw, SquarePen, VolumeX, X } from "lucide-react";
import { inlineParts, lastWorkMessage, trimMessage, type InlineAttachment } from "@contracts/assistant";
import type { AssistantImage, AssistantMessage, AssistantRef, AssistantView, AssistantWork } from "@contracts/assistant";
import { isLimitLine, isLimitNotice, limitResetAt } from "@contracts/plans";
import { providerIssue, type Selection } from "@contracts/providers";
import { LinkedText, ReplyText } from "@/components/ReplyText";
import { Button } from "@/components/ui/button";
import { ChatSurface } from "@/components/ui/chat-surface";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { chatAddInPlace, chatWhereTheyAre } from "@/pages/library/Import";
import { Input } from "@/components/ui/input";
import { useMe } from "@/lib/auth";
import {
  branchChat,
  cancelSecret,
  createChat,
  getAssistant,
  getChat,
  keySaved,
  navigated,
  openAssistant,
  openPast,
  saveKey,
  seenChat,
  sendTurn,
  sendTurnTo,
  startOver,
  stopTurn,
  steerTurn,
  sendAnswer,
  useAssistant,
} from "@/lib/assistant";
import { toast } from "sonner";
import { useStudio } from "@/lib/store";
import { bareNow, keepsOpenedFor, leavesChat, useChatMode, useChatModeKey, useChatModeLayout, washTo } from "@/lib/chat-mode";
import { historyDepth } from "@/lib/history-depth";
import { cornerOf, storePlace, storedPlace, type Corner, type Place } from "@/lib/dock-place";
import { pageContext } from "@/lib/page-context";
import { saveDesignerBeforeMessage } from "@/lib/native-designer";
import { speak, stopSpeaking, unlockAudio, useReadAloud } from "@/lib/read-aloud";
import { persistChatBubble, useAppearance } from "@/lib/settings";
import { onTopic } from "@/lib/sync";
import { cn } from "@/lib/utils";
import { whenSaid } from "@/lib/when-said";
import { Composer } from "./Composer";
import { ShownPictures } from "./ShownPictures";
import { ChatPicture } from "@/components/chat/ChatPicture";
import { AiPicker } from "./AiPicker";
import { CLIP_CARDS, LIBRARY_REFS, readClips, readRefs, refKey, withClips, withRefs, type DraggedClip } from "@/lib/chat-clips";
import { refIcon } from "./mention-data";
import { EMPTY_DRAFT, MAX_PASTED, MAX_PASTES, MAX_PICTURES, cancelUpload, draftEmpty, droppedByPath, droppedFiles, folderName, isLongPaste, isMediaFile, isPicture, readingFiles, removeUpload, startUploads, uploadVideo, type Draft, type Upload } from "./draft";
import { fitsDraft, useAssistantQueue } from "./assistant-queue";
import { attachmentKey, insertAt, restoredInline, sentInline } from "./draft-inline";
import { finishAttachments, readAttachments } from "./read-attachments";
import { shortName, type FileInsertion } from "./MessageEditor";
import { draftPreview, hasDraftContent, useChatDrafts, type NewChatDraft } from "./chat-drafts";
import { chooseFolderOnMac, droppedOnMac, importPrint, macImports, macMediaUrl, thisMacBridge } from "@/lib/thisMac";
import type { MacFile } from "@/lib/onMac";
import { chunkedUpload, macRangeSource, macReadError } from "@/lib/uploads";
import { useThrow } from "./useThrow";
import { WorkCards, WorkingFor, servedWork } from "./WorkCards";
import { chatTitle, useChats, withFirstChats, type NewChatOpts } from "./ChatList";
import { ChatEdge, ChatHeader, ChatsAside } from "./ChatModeChrome";
import { StartSuggestions, WorkPicker } from "./WorkPicker";
import { openedFor, useWorkspace } from "@/lib/workspace";
import { leaveFor, leftForWorkspace } from "@/lib/page-workspace";
import { chatFilterNow, NewChatWorkspace } from "./Workspaces";
import { rememberChatPage, useChatPage } from "./useChatPage";
import { Steps } from "@/components/chat/Steps";
import { QueuedRow } from "@/components/chat/QueuedRow";
import { useFollowEnd } from "@/components/chat/useFollowEnd";
import { ScrollToEnd } from "@/components/chat/ScrollToEnd";
import { CiteButton, SelectionPill, citeAt } from "@/components/workshop/SelectionPill";
import { CopyButton } from "@/components/workshop/CopyButton";
import { VideoCards } from "./VideoCard";
import { ApprovalCards } from "./ApprovalCards";
import { LimitBanner, LimitNotice } from "./LimitBanner";
import { ErrorBox, ModelSwapDivider, PendingModelSwap, modelSwapsOf } from "./ChatNotices";
import { useProviders } from "@/lib/providers";
import { ChatVideos } from "./ChatVideos";
import { FeedbackBar, FeedbackSlot } from "./FeedbackBar";
import { useFeedback } from "@/lib/review-feedback";
import { ActionCard } from "./ActionCard";
import { ConfirmCards } from "./ConfirmCards";
import { NoticeLine, WelcomeLine, WelcomePill, RemindAsk, REMIND_REPLY, SetupSteps, useWelcome } from "./Welcome";
import { openSetupAt, remindLater, remindersOn, setupFinished, setupLeft, useReminders, type RemindLater, useSetup, useWorkTalk } from "@/lib/setup";

/** Width of the chat docked to the right edge; the page moves over by as much. */
const DOCK_W = 400;
/** Below the pages' top bars, above the corner buttons bottom left. */
/** On the right it stands in from the window's edge by what a page's scrollbar takes, where a screen has none
 *  (--edge-room, index.css): the same place on every screen. */
const RIGHT = "right-[calc(1rem+var(--edge-room,0px))]";
const AT: Record<Corner, string> = { tl: "left-4 top-16", tr: `${RIGHT} top-16`, bl: "left-4 bottom-14", br: `${RIGHT} bottom-4` };
/** The bubble's own place. Bottom right it sits above what a screen keeps in that corner: the screen says how high that
 *  stands (--corner-taken on <html>: a Review video's comment box, whose Send button the bubble used to cover). */
const BUBBLE_AT: Record<Corner, string> = { ...AT, br: `${RIGHT} bottom-[calc(1rem+var(--corner-taken,0px))] motion-safe:transition-[bottom]` };
const ORIGIN: Record<Corner, string> = { tl: "origin-top-left", tr: "origin-top-right", bl: "origin-bottom-left", br: "origin-bottom-right" };

/** A message waiting its turn, with what goes with it (an older stored one is only { id, text }). */
export type Queued = { id: string; draftId?: string; context?: ReturnType<typeof pageContext>; steer?: string; chat?: string; workspace?: string; text: string; inline?: InlineAttachment[]; images?: AssistantImage[]; missingImages?: string[]; pasted?: Draft["pasted"]; files?: Array<{ id: string; name: string }>; local?: string[]; folders?: string[]; clips?: DraggedClip[]; refs?: AssistantRef[]; quote?: string; ai?: Selection | null; comments?: false | "all" };
/** A file can finish loading after its follow-up moved into the accepted chat or a separate draft. */
function updateFollowUp(hasFile: (draft: Draft) => boolean, update: (draft: Draft) => Draft) {
  const store = useChatDrafts.getState();
  const reply = Object.entries(store.replyDrafts).find(([, d]) => hasFile(d));
  if (reply) return store.setReplyDraft(reply[0], update);
  const parked = store.drafts.find((d) => hasFile(d.draft));
  if (parked) store.updateDraft(parked.id, { draft: update });
}

/** A few things to ask, for the page you're on; a tap sends it. */
/** Between one suggestion arriving and the next. */
const POP_MS = 190;

/**
 * How many of the `n` suggestions are up. None while `go` is off (the welcome is still writing); then one more every
 * POP_MS, so each arrives by itself. All at once for someone who asked for less motion.
 */
export function usePopIn(n: number, go: boolean): number {
  const [up, setUp] = useState(0);
  useEffect(() => {
    if (!go) return setUp(0);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return setUp(n);
    const t = window.setInterval(() => setUp((u) => Math.min(n, u + 1)), POP_MS);
    return () => window.clearInterval(t);
  }, [go, n]);
  return up;
}

function suggestionsFor(path: string): string[] {
  if (path.startsWith("/workshop")) return ["Tighten the piece I'm on", "Give me three other hooks", "What should I make next?"];
  if (path.startsWith("/review")) return ["What's new in Review?", "Sum up the comments on my latest video", "Which versions are approved?"];
  if (path.startsWith("/editor")) return ["How are my edits doing?", "What changed in the last draft?"];
  if (path.startsWith("/instagram") || path.startsWith("/analyzer")) return ["How did my last five posts do?", "Refresh my Instagram numbers"];
  return ["Where did I leave off?", "What can I finish right away?", "Find my next content idea"];
}

/** The chat's newest reply, when a usage limit stopped it, is said by the bar over the message box alone; older ones by a card in the chat. */
export const quietLimit = (all: AssistantMessage[], i: number): boolean => all[i]?.status === "error" && !!all[i]!.limit && lastWorkMessage(all) === all[i];

/** Show `id` in this window when it is one of the person's workspaces (without changing the account default). */
function followWorkspace(id: string | null | undefined) {
  const w = useWorkspace.getState();
  if (id && id !== w.currentProjectId && w.projects.some((p) => p.id === id)) w.view(id);
}

/**
 * The assistant, on every signed-in page (App.tsx): a bubble you can drag or throw to any corner, that opens into
 * the chat. Drag the chat by its header to another corner, or against the right edge to dock it there as a panel
 * beside the page. Its state is the server's (api/assistant.ts): no AI yet = a line and "Connect your AI" (setup,
 * step 4); an AI = the chat. It starts folded to the bubble. After setup it says hello once (Welcome.tsx). A key it
 * asks for is typed into a password box that saves straight to Settings → API keys. You can talk to it (the mic) and have its
 * replies read aloud (the speaker). In chat mode (lib/chat-mode.ts) it is the left of the window instead: every chat in a
 * list, the open one beside it, the page to the right.
 */
export function AssistantDock() {
  const me = useMe();
  const navigate = useNavigate();
  const { pathname, search, state: routeState } = useLocation();
  const { collapsed, set, quote, setQuote, askAbout, images: handed, notice } = useAssistant();
  // Cite on the replies: select words, a pill where you let go; they become the quote of your next message
  const [cite, setCite] = useState<ReturnType<typeof citeAt>>(null);
  const readAloud = useReadAloud();
  const real = !!me;
  const [view, applyView] = useState<AssistantView | null>(null);
  const readNumber = useRef(0);
  const setView = useCallback((next: AssistantView) => {
    readNumber.current++;
    applyView(next);
  }, []);
  /** Each video upload of this window, by its chip's key: Stop and a chip's X end it. */
  const uploads = useRef(new Map<string, Upload>());
  /** The sends this window answered, by their reply's id (null: it told the server the file isn't here), and how far each is. */
  const sends = useRef(new Map<string, Upload | null>());
  const [sendState, setSendState] = useState<Record<string, { pct: number; error?: string }>>({});
  const [secret, setSecret] = useState("");
  const [posting, setPosting] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  // dropped videos from outside every folder this Mac reads: the two buttons over the message box (chatWhereTheyAre)
  const [whereAsk, setWhereAsk] = useState<((v: "ok" | "other" | null) => void) | null>(null);
  const [place, setPlaceState] = useState<Place>(storedPlace);
  const [closing, setClosing] = useState(false);
  /** The last message you've seen (undefined until the first load): a newer reply while closed nudges the bubble. */
  const [seenId, setSeenId] = useState<string | null | undefined>(undefined);
  const chatMode = useChatMode((s) => s.on);
  const feedbackOn = useFeedback((s) => s.on && s.count !== null);
  const [listed, reloadChats, rememberChat] = useChats(real && chatMode);
  const [firstSends, setFirstSends] = useState<{ draftId: string; item: Queued; title: string; at: number; delivery: { chat?: string; failed?: boolean } }[]>([]);
  // The one pre-existing empty chat can take one first message. Other drafts get distinct ids.
  const reserved = useRef<Promise<void> | null>(null);
  const switching = useRef<ReturnType<typeof openPast> | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLElement>(null);

  const setPlace = useCallback((p: Place) => {
    setPlaceState(p);
    storePlace(p);
  }, []);
  const bubbleThrow = useThrow(bubbleRef, false, setPlace);
  const cardThrow = useThrow(cardRef, true, setPlace);
  const { talk } = useWorkTalk();
  const providersView = useProviders().data;
  const setup = useSetup((s) => s.view);
  const chatDrafts = useChatDrafts((s) => s.drafts);
  const activeDraftId = useChatDrafts((s) => (chatMode ? s.activeDraftId : null));
  const replyDrafts = useChatDrafts((s) => s.replyDrafts);
  const activeDraft = activeDraftId ? (chatDrafts.find((d) => d.id === activeDraftId) ?? null) : null;
  // Keep the original draft intact until the server accepts it. Its next message has its own box.
  const preview = firstSends.find((first) => first.draftId === activeDraftId);
  const busy = !activeDraft && !!view && posting.has(view.id);
  const sidebarDrafts = useMemo(() => chatDrafts.filter((d) => !firstSends.some((first) => first.draftId === d.id)), [chatDrafts, firstSends]);
  const selectedChat = activeDraftId ?? view?.id;
  const chats = useMemo(() => withFirstChats(listed, firstSends, selectedChat), [listed, firstSends, selectedChat]);
  // the AI picked in a chat's message box (null: back to the default), by chat, until a message takes it to the server
  const [picks, setPicks] = useState<Record<string, Selection | null>>({});
  const picked = activeDraft ? activeDraft.ai : view && picks[view.id];
  const chatAi = picked === undefined ? view?.ai : picked ?? undefined;
  const selected = chatAi ?? view?.defaultAi ?? providersView?.own?.jobs.notes ?? providersView?.own?.default;
  const instance = providersView?.own?.instances.find((i) => i.id === selected?.instance);
  const issue = instance && providersView?.devices && providersView?.checks ? providerIssue(instance, providersView.devices?.find((d) => d.id === instance.device),
    providersView.checks?.[`${me?.username}:${instance.id}`], selected?.model) : null;
  const connected = !!view && view.provider !== "none" && !issue;
  useEffect(() => { useAssistant.getState().set({ connected }); }, [connected]);
  const left = setup ? setupLeft(setup) : [];
  const reminders = useReminders();
  // after the hello, an empty chat keeps the list until everything is set up or Hide is answered
  const params = new URLSearchParams(search);
  const project = useStudio((s) => s.projectId);
  const task = setup?.first?.task;
  const guided = params.has("setup") || params.has("first") ||
    (pathname === "/captions" && task?.kind === "captions" && task.id === project && !params.has("view"));
  const remind = !!setup && !guided && left.length > 0 && remindersOn(setup, reminders);
  // Hide pressed: the question, then what was answered (its reply stays until the chat is next drawn)
  const [hiding, setHiding] = useState<"ask" | RemindLater | null>(null);
  const { chatBubble } = useAppearance();
  // the bubble's own Hide (its right-click menu): off until the page is next loaded, the chat is opened another way
  // (chat mode, Send back) or a reply needs reading; Settings → Appearance can also turn it off permanently
  const [bubbleOff, setBubbleOff] = useState(false);
  useEffect(() => {
    if (collapsed) setHiding(null);
    if (!collapsed || chatMode) setBubbleOff(false);
  }, [collapsed, chatMode]);
  useEffect(() => {
    if (chatBubble) setBubbleOff(false);
  }, [chatBubble]);
  const welcome = useWelcome({
    open: !collapsed || chatMode,
    eligible: !!view && !!setup && !setup.first?.revision && talk !== "chat" && setupFinished(setup) && view.messages.length === 0,
    connected,
    left: left.length > 0,
    user: me?.username ?? "",
  });
  // the suggestions under an empty chat arrive one at a time, once the welcome has finished writing
  // in chat mode with the page not drawn (a new chat's start, or only chats), the suggestions are not about a page
  const pageHidden = useChatMode((s) => s.on && (s.bare || !s.page));
  const chipPath = pageHidden ? "/" : pathname;
  const popped = usePopIn(suggestionsFor(chipPath).length, (!collapsed || useChatMode.getState().on) && !!view && welcome.stage !== "typing");

  // a chat opened or started here goes on screen with its layout in one wash (land, below): a re-read that comes back
  // in between would put the chat up first, in the old layout, so it waits
  const landing = useRef<{ on: boolean; missed: boolean; target?: string }>({ on: false, missed: false });
  const load = useCallback(async () => {
    const read = ++readNumber.current;
    const r = await getAssistant();
    if (!r.ok || read !== readNumber.current) return;
    if (landing.current.on) return void (landing.current.missed = true);
    setView(r.data);
    setSeenId((s) => (s === undefined ? (r.data.messages.at(-1)?.id ?? null) : s));
  }, []);

  // the AI is read with the view: again on each page (back from Settings → Providers) and when the window comes back
  useEffect(() => {
    if (real) void load();
  }, [real, load, pathname]);
  useEffect(() => {
    if (!real) return;
    const again = () => void load();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [real, load]);

  const viewRef = useRef(view);
  viewRef.current = view;
  // local sidebar drafts live in chat mode: exiting chat mode parks any non-empty draft so the floating dock stays on the real chat
  useEffect(() => {
    if (!chatMode && useChatDrafts.getState().activeDraftId) useChatDrafts.getState().leaveDraft();
  }, [chatMode]);

  const last = view?.messages.at(-1);
  const workReply = view && lastWorkMessage(view.messages);
  // A status check can answer immediately beneath an active reply. Stop still belongs to that reply.
  const viewThinking = !!view?.messages.some((m) => m.status === "thinking");
  const thinking = !activeDraft && viewThinking;
  // background work started by a reply (an edit, an export) still running after the reply itself finished
  const processing = !activeDraft && !viewThinking && !!view?.messages.some((m) => m.work?.some((w) => w.status === "running"));
  const busyDot = thinking || processing;
  // a reply is written on the server from the Mac's answer, and a scheduled task may post in the chat any time: the
  // server says when the conversation changed (api/assistant.ts) and it is read again then, never on a timer. Also
  // in a hidden window: a reply that finishes there is still read aloud
  useEffect(() => (real ? onTopic("assistant", () => void load()) : undefined), [real, load]);

  // a reply that just finished: read it aloud, when that's on
  const waitingOn = useRef<string | null>(null);
  useEffect(() => {
    if (!last) return;
    if (last.status === "thinking") waitingOn.current = last.id;
    else if (waitingOn.current === last.id) {
      waitingOn.current = null;
      if (last.status === "done" && last.text && useReadAloud.getState().on) speak(last.text);
    }
  }, [last]);
  // the reply asks to do something on the Mac: the closed bubble nudges until it's answered
  const asking = viewThinking && !!workReply?.approvals?.some((a) => a.status === "waiting");
  const unread = asking || (collapsed && !busyDot && seenId !== undefined && last?.role === "assistant" && last.status === "done" && last.id !== seenId);

  // ?chat=<id> on any page (a scheduled task's run, the inbox): open that chat, then take the id out of the address
  // (read fresh: a run may have made the chat since this view was loaded)
  useEffect(() => {
    const chat = new URLSearchParams(search).get("chat");
    if (!chat || !real) return;
    const q = new URLSearchParams(search);
    q.delete("chat");
    navigate({ pathname, search: q.toString() ? `?${q}` : "" }, { replace: true });
    void (async () => {
      useChatDrafts.getState().leaveDraft();
      setError(null);
      const fresh = await getAssistant();
      const r = fresh.ok && fresh.data.id !== chat && fresh.data.past.some((p) => p.id === chat) ? await openPast(chat) : fresh;
      if (!r.ok) return setError(r.error);
      setView(r.data);
      setSeenId(r.data.messages.at(-1)?.id ?? null);
      openAssistant();
    })();
  }, [search, real, pathname, navigate]);

  // a page the assistant opened: move there once, then clear it on the server (wait while the user is composing a draft)
  useEffect(() => {
    if (!view?.navigate || activeDraft) return;
    navigate(view.navigate);
    void navigated().then((r) => r.ok && setView(r.data));
    // `navigate` changes with the page, which ran this twice: two history entries, and Back reopened a dialog the link had opened
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view?.navigate, !!activeDraft]);

  // docked and open: the page moves over to make room
  const docked = !collapsed && place.mode === "dock" && !chatMode;
  useEffect(() => {
    if (!docked) return;
    const body = document.body.style;
    body.transition = "padding-right 300ms cubic-bezier(.2,.8,.2,1)";
    body.paddingRight = `${DOCK_W}px`;
    return () => {
      body.paddingRight = "";
    };
  }, [docked]);

  // chat mode: the chats take the left of the window and the page moves over by as much, laid out for the room it has left
  const showChatMode = real && chatMode;
  const layout = useChatModeLayout(showChatMode, docked ? DOCK_W : 0);
  useChatModeKey(real);
  const currentKey = activeDraft ? `draft:${activeDraft.id}` : view?.id;
  // The newest message in view (useFollowEnd). After the chat-mode layout above, which gives the list its width, and so
  // its height
  const { follow, away, toEnd } = useFollowEnd(() => bottom.current?.parentElement, collapsed && !chatMode ? null : `${chatMode} ${currentKey}`, [view?.messages.length, last?.text, last?.steps?.length, last?.progress?.result, view?.pending, preview?.item.id]);
  // the list folded away opens over the chat from its button, until a chat is picked
  const [listOpen, setListOpen] = useState(false);
  // a finished edit whose draft card is in the chat shows as that one card
  const served = servedWork(view?.messages ?? []);
  // the page beside the chats is the open chat's own (useChatPage): its newest card or video is what it works on
  const newest = view?.messages
    .flatMap((m) => [...(m.work ?? []), ...(m.media ?? [])])
    .filter((w) => w.href?.startsWith("/"))
    .at(-1);
  const pageWanted = useChatMode((s) => s.page);
  // chat mode turned on while the open chat is another workspace's (the newest one, maybe started on another device):
  // the window stays in its workspace and a new draft is started in it (leavesChat)
  const onWas = useRef(chatMode);
  const elsewhere = useRef<string | null>(null);
  const wsLoaded = useWorkspace((s) => s.loaded);
  const wsNow = useWorkspace((s) => (s.loaded ? s.currentProjectId : null));
  if (!activeDraft && view && leavesChat({ was: onWas.current, on: chatMode, started: !!view.messages.length, chatWs: view.workspace, ws: wsNow })) elsewhere.current = view.id;
  else if (elsewhere.current && (activeDraft || view?.id !== elsewhere.current)) elsewhere.current = null;
  // chat mode turned on before the workspaces are known counts as coming on once they are
  if (wsLoaded) onWas.current = chatMode;
  const leaving = !activeDraft && !!view && view.id === elsewhere.current;
  const openWs = activeDraft ? activeDraft.workspaceId : view?.workspace;
  const pageCard = activeDraft
    ? (activeDraft.pagePath ? { id: `draft:${activeDraft.pagePath}`, href: activeDraft.pagePath } : undefined)
    : newest && { id: newest.id, href: newest.href };
  useChatPage(showChatMode && !layout.forced && pageWanted, !layout.full, leaving ? undefined : currentKey, openWs ?? undefined, pageCard, () => {
    if (useChatMode.getState().bare) washTo({ bare: false });
  });
  // a new chat without a picked page has no page beside it (`bare`), until it picks one, makes something, or a link is followed
  const wantsBare = activeDraft ? !activeDraft.pagePath : !!view && (leaving || (!view.messages.length && !view.pending));
  const chatWas = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!currentKey) return;
    const cm = useChatMode.getState();
    const another = chatWas.current !== undefined && chatWas.current !== currentKey;
    chatWas.current = currentKey;
    const bare = bareNow(cm.bare, { chatMode: showChatMode, another, unsent: wantsBare });
    if (bare === cm.bare) return;
    // another chat put on show from elsewhere (another device, a link to a chat): the layout follows with the wash
    if (showChatMode && another) washTo({ bare });
    else cm.set({ bare });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showChatMode, currentKey, wantsBare]);
  // the page is not on show (only chats, or a new chat's start) and a link is followed (a card, the app's name, a page
  // the assistant opens): the page shows
  const route = pathname + search;
  const routeRef = useRef(route);
  routeRef.current = route;
  // the page's address, as last seen (null until the first one that is not a dialog's)
  const routeWas = useRef<string | null>(null);
  const forcedFull = useRef(false);
  forcedFull.current = showChatMode && layout.forced;
  useEffect(() => {
    // Settings, Projects and Community open over the whole window (App.tsx): they are not the page. One opened from
    // the chats stands over them, and when it closes the page is where and as it was
    if (historyDepth.modal.has(window.history.state?.idx ?? 0)) return;
    const was = routeWas.current;
    routeWas.current = route;
    // the first page seen (the app loaded on it, or on a dialog over it) is no link followed
    if (was === null || was === route) return;
    const cm = useChatMode.getState();
    if (!cm.on) return;
    const curDraftId = useChatDrafts.getState().activeDraftId;
    if (leftForWorkspace(routeState)) {
      if (curDraftId && cm.page && !cm.bare) useChatDrafts.getState().updateDraft(curDraftId, { pagePath: route });
      return;
    }
    // keep the active draft's picked page in step with navigation beside it
    if (curDraftId) useChatDrafts.getState().updateDraft(curDraftId, { pagePath: route });
    // a window with no room for the page beside the chats: the page is what was asked for, the assistant floats over it
    if (forcedFull.current) {
      cm.set({ on: false });
      openAssistant();
    } else if (!cm.page || cm.bare) washTo({ page: true, bare: false });
  }, [route]);
  // the chat on screen is seen once its reply and any running work cards finish: what ended in it is not marked Done in the list
  const visible = (showChatMode || !collapsed) && !activeDraft;
  useEffect(() => {
    if (!visible || !view?.id || !view.chats || busyDot) return;
    const look = () => document.visibilityState === "visible" && void seenChat(view.id);
    look();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
    // again when the newest message changes or running work ends
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, view?.id, last?.id, last?.status, busyDot]);
  // in chat mode the window follows the open chat's or draft's workspace (window-local, never overwriting other drafts or the account default)
  const firstShown = useRef(true);
  useEffect(() => {
    if (!chatMode || !wsLoaded) return;
    // a run from before the chat on show changed follows nothing (the dev server runs a first effect twice)
    if (useChatDrafts.getState().activeDraftId !== activeDraftId) return;
    if (leaving) {
      elsewhere.current = null;
      useChatDrafts.getState().startDraft({ workspaceId: wsNow, pagePath: null });
      if (!useChatMode.getState().bare) washTo({ bare: true });
      return;
    }
    if (!currentKey) return; // no chat on show yet: nothing to follow
    const first = firstShown.current;
    firstShown.current = false;
    // a window opened for one workspace keeps it, with the page it was opened on beside a new chat there (keepsOpenedFor)
    if (keepsOpenedFor({ first, openedFor: openedFor(), chatWs: openWs, ws: wsNow })) {
      useChatDrafts.getState().startDraft({ workspaceId: wsNow, pagePath: routeRef.current });
      return;
    }
    followWorkspace(openWs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatMode, currentKey, openWs, wsLoaded, leaving]);
  // a reply that starts, ends or asks changes the list's groups
  useEffect(() => {
    if (chatMode) reloadChats();
  }, [chatMode, reloadChats, view?.id, view?.messages.length, last?.status]);

  // the current project's colour, like the home page's tools (violet when Settings → Appearance turns it off)
  const tint = { "--tint": "rgb(var(--violet-600))" } as React.CSSProperties; // the project's colour (data-tint on <html>)

  const postTurn = async (it: Omit<Queued, "id">, action?: true | { resumeOf: string }) => {
    stopSpeaking();
    unlockAudio();
    const targetWs = it.workspace ?? useWorkspace.getState().currentProjectId;
    const input = {
      ...turnOf(it),
      ...(it.steer ? { steer: it.steer } : {}),
      context: { ...(it.context ?? pageContext()), ...(it.quote ? { selection: it.quote } : {}) },
      // a new chat is filed in the workspace picked for it (a chat that has one keeps it)
      ...(targetWs ? { workspace: targetWs } : {}),
      ...(it.ai !== undefined ? { ai: it.ai } : {}),
      ...(action === true ? { again: true as const } : action),
    };
    // a message goes to the chat it was written in, even when another one is open by now
    if (input.context.path.startsWith("/design/")) {
      const snapshot = await saveDesignerBeforeMessage(input.context.path);
      // Keep the original destination and quote if the user navigated while saving.
      const fresh = pageContext(snapshot.picked);
      if (fresh.path === input.context.path) input.context.visible = fresh.visible;
      if (!snapshot.ok) input.context.visible = "Recent changes in Designer may still be unsaved. " + (input.context.visible ?? "");
    }
    const r = it.chat && (viewRef.current?.chats || it.chat !== viewRef.current?.id) ? await sendTurnTo(it.chat, input) : await sendTurn(input);
    // the server has the chat's AI now: its view says it from here on
    const chat = it.chat;
    if (r.ok && chat && it.ai !== undefined) setPicks((p) => (p[chat] !== it.ai ? p : Object.fromEntries(Object.entries(p).filter(([k]) => k !== chat))));
    if (r.ok && it.comments === "all") useFeedback.setState({ resend: false });
    return r;
  };

  const send = async (it: Omit<Queued, "id">, action?: true | { resumeOf: string }): Promise<boolean> => {
    const destination = it.chat ?? openId.current ?? "";
    setPosting((ids) => new Set(ids).add(destination));
    if (!useChatDrafts.getState().activeDraftId && (!it.chat || it.chat === openId.current)) setError(null);
    const sentAt = readNumber.current;
    const r = await postTurn(it, action);
    setPosting((ids) => {
      const next = new Set(ids);
      next.delete(destination);
      return next;
    });
    if (r.ok) {
      if (r.data.id === openId.current && sentAt !== readNumber.current) void load();
      else if (r.data.id === openId.current) setView(r.data);
      else reloadChats();
    } else {
      const shown = !it.chat || (!useChatDrafts.getState().activeDraftId && openId.current === it.chat);
      if (shown) setError(r.error);
      if (r.code === "NO_PROVIDER") void load();
    }
    return r.ok;
  };

  const picksRef = useRef(picks);
  picksRef.current = picks;
  const draft = preview ? replyDrafts[preview.draftId] ?? EMPTY_DRAFT
    : activeDraft ? activeDraft.draft : view?.id ? (replyDrafts[view.id] ?? EMPTY_DRAFT) : EMPTY_DRAFT;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const activeQuote = activeDraft && !preview ? activeDraft.quote : quote;
  // an external quote ("Ask assistant") while a local draft is open attaches to that draft instead of leaking across chats
  useEffect(() => {
    if (!quote || !activeDraftId || preview) return;
    useChatDrafts.getState().updateDraft(activeDraftId, { quote });
    setQuote(null);
  }, [quote, activeDraftId, preview, setQuote]);
  const setDraft = useCallback(
    (updater: Draft | ((cur: Draft) => Draft)) => {
      const store = useChatDrafts.getState();
      if (useChatMode.getState().on && store.activeDraftId) {
        if (store.activeDraftId === preview?.draftId) store.setReplyDraft(preview.draftId, updater);
        else store.updateDraft(store.activeDraftId, { draft: updater });
        return;
      }
      const curView = viewRef.current;
      if (!curView) return;
      // in chat mode, typing or attaching into an empty server chat promotes it to a local draft so switching away keeps it parked
      if (useChatMode.getState().on && !curView.messages.length && !curView.pending) {
        const next = typeof updater === "function" ? updater(EMPTY_DRAFT) : updater;
        if (draftEmpty(next)) return;
        const cm = useChatMode.getState();
        const beside = cm.on && cm.page && !cm.bare;
        const q = useAssistant.getState().quote;
        store.startDraft({
          workspaceId: useWorkspace.getState().currentProjectId,
          pagePath: beside ? routeRef.current : null,
          draft: next,
          quote: q,
          ...(curView.id in picksRef.current ? { ai: picksRef.current[curView.id] } : {}),
        });
        if (q) setQuote(null);
        return;
      }
      store.setReplyDraft(curView.id, updater);
    },
    [preview, setQuote],
  );
  // This callback belongs to the render in which the mic started. Keep the words with that chat.
  const dictate = (append: (d: Draft) => Draft) => {
    const store = useChatDrafts.getState();
    const here = store.activeDraftId ?? viewRef.current?.id;
    const target = preview?.delivery.chat ?? selectedChat;
    if (target === here && !preview?.delivery.failed) {
      setDraft(append);
      return true;
    }
    if (preview && target && !preview.delivery.failed) store.setReplyDraft(target, append);
    else if (activeDraft && !preview && store.drafts.some((d) => d.id === activeDraft.id)) store.updateDraft(activeDraft.id, { draft: append });
    else if (!activeDraft && view?.messages.length) store.setReplyDraft(view.id, append);
    else {
      // Leaving a blank new chat prunes it. Park the words in its workspace without stealing focus.
      store.startDraft({ workspaceId: activeDraft?.workspaceId ?? view?.workspace ?? wsNow, pagePath: activeDraft?.pagePath, draft: append(EMPTY_DRAFT), background: true });
    }
    return false;
  };
  // `openId` is the server chat on screen now, for replies that come back after a switch
  const openId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (view?.id) openId.current = view.id;
  }, [view?.id]);
  // switching between chats or drafts clears stale composer errors and pending upload-then-send waits
  const keyWas = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!currentKey || keyWas.current === currentKey) return;
    const prev = keyWas.current;
    keyWas.current = currentKey;
    if (prev !== undefined) {
      sendWhenUp.current = null;
      setError(null);
    }
  }, [currentKey]);
  const { queue, setQueue, ready: queueReady, saved: queueSaved } = useAssistantQueue();
  // a queued message the server refused waits for a click (no retry loop), and holds back the ones after it in its own
  // chat only: another chat's messages still go
  const [held, setHeld] = useState<string[]>([]);
  const sending = useRef(false);
  // the queued message on its way to the server: its row can't be edited or removed meanwhile
  const [sendingId, setSendingId] = useState<string | null>(null);
  // Pictures and long pastes: dropped on the card, pasted, picked with the paperclip, or handed over from
  // elsewhere in the app (a screenshot of this screen). Each one is shrunk here to stay well under the server's cap.
  const [dropping, setDropping] = useState<false | "files" | "clips" | "refs">(false);
  const insertion = useRef<FileInsertion>(null);
  const addPictures = useCallback(
    (imgs: AssistantImage[]) => {
      setError(null);
      const key = attachmentKey();
      const point = insertion.current?.(key);
      setDraft((d) => {
        if (d.images.length + imgs.length > MAX_PICTURES) setError(`Send up to ${MAX_PICTURES} pictures at a time`);
        const images = [...d.images, ...imgs].slice(0, MAX_PICTURES);
        let next = { ...d, images };
        for (let i = d.images.length; i < images.length; i++) {
          const position = point && { ...point, preceding: point.preceding + i - d.images.length };
          next = insertAt(next, { key: i === images.length - 1 ? key : attachmentKey(), kind: "images", index: i }, position);
        }
        return next;
      });
    },
    [setDraft],
  );
  const patchFile = (key: string, target: { kind: "draft" | "chat"; id: string }) => (p: Partial<Draft["files"][number]>) => {
    const patch = (d: Draft): Draft => ({ ...d, files: d.files.map((x) => (x.key === key ? { ...x, ...p } : x)) });
    const store = useChatDrafts.getState();
    if (preview) updateFollowUp((d) => d.files.some((f) => f.key === key), patch);
    else if (target.kind === "draft") store.updateDraft(target.id, { draft: patch });
    else store.setReplyDraft(target.id, patch);
  };
  // Send with videos still in the box: they upload, and the message goes once each has its id (the server waits for
  // the rest). A failed one ends the wait: its chip says so and the words stay.
  const sendWhenUp = useRef<{ kind: "draft" | "chat"; id: string } | null>(null);
  useEffect(() => {
    const waiting = sendWhenUp.current;
    if (!waiting) return;
    if ((waiting.kind === "draft" && waiting.id !== activeDraftId) || (waiting.kind === "chat" && (activeDraftId || waiting.id !== view?.id))) return;
    if (draftEmpty(draft) || draft.files.some((f) => f.error)) {
      sendWhenUp.current = null;
      return;
    }
    // one added while the others upload goes too
    startUploads(draft, uploads.current, (k) => patchFile(k, waiting));
    if (readingFiles(draft) || !draft.files.every((f) => f.id || f.path)) return;
    sendWhenUp.current = null;
    const ready = { ...draft, ...trimMessage(draft.text, draft.inline) };
    if (waiting.kind === "chat") useChatDrafts.getState().clearReplyDraft(waiting.id);
    submit(ready);
    // submit is a fresh function each render; only the box decides when
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, activeDraftId, view?.id]);
  const addFiles = useCallback(
    async (files: File[], drop?: React.DragEvent) => {
      if (!files.length) return;
      setError(null);
      const key = attachmentKey();
      const point = insertion.current?.(key, drop);
      setDraft((d) => insertAt(d, { key, kind: "pending", name: files[0]!.name || "Adding file" }, point));
      // Inserting into an empty chat may have just promoted it to a new local draft.
      const draftId = useChatMode.getState().on ? useChatDrafts.getState().activeDraftId : null;
      const chatId = viewRef.current?.id;
      const update = (fn: (d: Draft) => Draft) => {
        const store = useChatDrafts.getState();
        if (preview) return updateFollowUp((d) => !!d.inline?.some((m) => m.key === key), fn);
        if (draftId) store.updateDraft(draftId, { draft: fn });
        else if (chatId) store.setReplyDraft(chatId, fn);
      };
      const here = () => draftId ? useChatDrafts.getState().activeDraftId === draftId :
        !useChatDrafts.getState().activeDraftId && viewRef.current?.id === chatId;
      try {
        const initial = draftRef.current;
        const input = drop ? await droppedFiles(drop.dataTransfer, () => droppedOnMac({ chosen: true })) : { files };
        const batch = await readAttachments(input, initial);
        let added = false;
        update((d) => {
          const next = finishAttachments(d, key, batch);
          added = next !== d;
          return next;
        });
        if (!added || !here()) return;
        if (batch.problems.size) setError([...batch.problems].join(". "));
        if ("paths" in input) {
          const videos = [...input.paths].filter(([f]) => !isPicture(f) && isMediaFile(f)).map(([, p]) => p);
          void chatWhereTheyAre(videos, () => new Promise((done) => setWhereAsk(() => (v: "ok" | "other" | null) => (setWhereAsk(null), done(v)))));
        }
      } catch (err) {
        update((d) => ({ ...d, inline: d.inline?.filter((m) => m.key !== key) }));
        if (here()) setError(err instanceof Error ? err.message : String(err));
      }
    },
    [preview, setDraft],
  );
  const handlePaste = useCallback(
    (data: DataTransfer): boolean => {
      const files = Array.from(data.files);
      if (files.length) {
        void addFiles(files);
        return true;
      }
      const t = data.getData("text/plain");
      if (!isLongPaste(t)) return false;
      const cur = draftRef.current.pasted;
      if (cur.length >= MAX_PASTES) return (setError(`Send up to ${MAX_PASTES} text files at a time`), true);
      if (cur.reduce((n, p) => n + p.text.length, 0) + t.length > MAX_PASTED)
        return (setError(`The pasted text is too long: up to ${MAX_PASTED.toLocaleString("en-US")} characters in all`), true);
      setError(null);
      const key = attachmentKey();
      const point = insertion.current?.(key);
      setDraft((d) => insertAt({
        ...d, pasted: [...d.pasted, { name: d.pasted.length ? `Pasted text ${d.pasted.length + 1}` : "Pasted text", text: t }],
      }, { key, kind: "pasted", index: d.pasted.length }, point));
      return true;
    },
    [addFiles, setDraft],
  );
  // a paste while a dock button has focus (not the box) still lands in the box
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const a = document.activeElement;
      if (!e.clipboardData || !cardRef.current?.contains(a) || a?.closest("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      if (handlePaste(e.clipboardData)) return;
      const t = e.clipboardData.getData("text/plain");
      if (t) setDraft((d) => ({ ...d, text: d.text + t }));
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [handlePaste]);
  // a picture handed to the dock from elsewhere (useAssistant.addImage) moves into the box
  useEffect(() => {
    if (handed.length) addPictures(useAssistant.getState().takeImages());
  }, [handed, addPictures]);
  const chatting = !!view && view.provider !== "none";
  useEffect(() => {
    if (!queueReady || !view) return;
    const stuck = new Set(queue.filter((q) => held.includes(q.id) || q.missingImages?.length).map((q) => q.chat ?? ""));
    const next = queue.find((q) => !q.draftId && !posting.has(q.chat ?? view.id) && !stuck.has(q.chat ?? ""));
    // the server queues a message sent while a reply is being written: only a send in flight or a refused one holds this
    if (!next || sending.current) return;
    sending.current = true;
    setSendingId(next.id);
    void send(next).then((ok) => {
      sending.current = false;
      setSendingId(null);
      if (ok) setQueue((q) => q.filter((x) => x.id !== next.id));
      else setHeld((h) => [...h, next.id]);
    });
    // send is a fresh function each render; the queue, the reply and the hold decide when to go
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue, held, posting, queueReady, view?.id]);
  // a reply that needs a file on this Mac on the server (a tool's send, api/assistant.ts askSend): dropped files upload
  // or index directly, and granted-folder files (or post-reload files) probe ctlocal://media/ with Range requests so
  // multi-GB files never buffer in JS memory and failures always settle conv.held instead of stalling
  useEffect(() => {
    // only the Mac app can read local files by their path: a browser window shows inline guidance + Cancel instead
    if (!thisMacBridge()) return;
    const msgs = view?.messages ?? [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i]!;
      if (m.status !== "thinking" || !m.send || m.send.id || sends.current.has(m.id)) continue;
      // wait for the reply before this send to finish first so upload progress/errors never appear above or with an earlier timestamp than it
      if (msgs.slice(0, i).some((prev) => prev.status === "thinking" && !prev.send)) continue;
      const reply = m.id;
      const path = m.send.path;
      const sendTo = m.send.to;
      const sendName = m.send.name || folderName(path);
      const ws = view?.workspace ?? useWorkspace.getState().currentProjectId ?? undefined;
      const at = (p: { pct: number; error?: string }) => setSendState((s) => ({ ...s, [reply]: p }));
      // fixable: the AI can put it right itself, so the reply goes back to it instead of ending in this error
      const fail = (error: string, fixable = false) => {
        at({ pct: 0, error });
        void sendAnswer(reply, { error, ...(fixable ? { fixable: true as const } : {}) }).then((r) => r.ok && setView(r.data));
      };
      const uploadFile = (file: File) =>
        uploadVideo(file, {
          pct: (pct) => at({ pct }),
          id: (id) => void sendAnswer(reply, { id }).then((r) => r.ok && setView(r.data)),
          done: () => at({ pct: 100 }),
          error: (error) => fail(error),
        });
      const uploadMacSource = (url: string, meta: { size: number; name: string; type: string }): Upload => {
        const u: Upload = { ctl: new AbortController() };
        const source = macRangeSource(url, meta, u.ctl.signal);
        chunkedUpload<{ id: string }>(
          "/api/assistant/files",
          "/api/assistant/files",
          source,
          { name: source.name || "Recording", mime: source.type },
          (pct) => at({ pct }),
          (id) => {
            u.id = id;
            if (u.ctl.signal.aborted) cancelUpload(u);
            else void sendAnswer(reply, { id }).then((r) => r.ok && setView(r.data));
          },
          u.ctl.signal,
          2,
        )
          .then(() => at({ pct: 100 }))
          .catch((e) => {
            if (!u.ctl.signal.aborted) fail(e instanceof Error ? e.message : String(e));
          });
        return u;
      };
      const addInPlace = async (item: File | MacFile, fallbackUpload: () => Upload) => {
        const res = await chatAddInPlace(item, path, ws);
        if ("fallback" in res) {
          sends.current.set(reply, fallbackUpload());
          return;
        }
        if ("error" in res) {
          fail(res.error);
          return;
        }
        const r = await sendAnswer(reply, { added: res.assetId });
        if (!r.ok) {
          fail(r.error);
          return;
        }
        at({ pct: 100 });
        setView(r.data);
      };

      at({ pct: 0 });
      const dropped = droppedByPath.get(path);
      if (dropped) {
        if (sendTo !== "Media Library") {
          sends.current.set(reply, uploadFile(dropped));
        } else {
          // a file this Mac reads goes into the Media Library from here (in place or copied into Imports/), never raw-uploaded
          sends.current.set(reply, null);
          void addInPlace(dropped, () => uploadFile(dropped)).catch((e) => fail(e instanceof Error ? e.message : String(e)));
        }
        continue;
      }

      const probeCtl = new AbortController();
      sends.current.set(reply, { ctl: probeCtl });
      void (async () => {
        try {
          const url = macMediaUrl(path, ws);
          const res = await fetch(url, { headers: { Range: "bytes=0-0" }, signal: probeCtl.signal });
          if (!res.ok) {
            const msg = await macReadError(res);
            // outside the folders this Mac reads (403), or not where the AI said (404): the AI can copy or find it
            if (!probeCtl.signal.aborted) fail(msg, res.status === 403 || res.status === 404);
            return;
          }
          const rangeHeader = res.headers.get("Content-Range") ?? "";
          const rangeMatch = /\/(\d+)$/.exec(rangeHeader);
          const size = rangeMatch ? Number(rangeMatch[1]) : Number(res.headers.get("Content-Length") ?? "");
          const mime = (res.headers.get("Content-Type") ?? "").split(";")[0]!.trim();
          void res.body?.cancel?.().catch(() => {});
          if (probeCtl.signal.aborted) return;
          if (!Number.isSafeInteger(size) || size <= 0) {
            fail(size === 0 ? "That file is empty and cannot be sent." : "Could not determine file size on this Mac.");
            return;
          }
          const meta = { size, name: sendName, type: mime };
          if (sendTo === "Media Library" && macImports()) {
            const prints = await importPrint([path]);
            if (probeCtl.signal.aborted) return;
            const quick = prints[path];
            if (!quick) {
              fail("This Mac cannot read that file (grant access to its folder in Settings → Folders, or drop it into chat).");
              return;
            }
            const macFile: MacFile = { url, name: sendName, size, quick };
            await addInPlace(macFile, () => uploadMacSource(url, meta));
          } else {
            sends.current.set(reply, uploadMacSource(url, meta));
          }
        } catch (e) {
          if (!probeCtl.signal.aborted) fail(e instanceof Error ? e.message : String(e));
        }
      })();
    }
  }, [view?.messages, view?.workspace]);
  /** A message (and the highlighted text it asks about) back in the box, after what's there. */
  const putBack = (it: Queued, editing = false) => {
    const store = useChatDrafts.getState();
    const other = it.chat && (store.activeDraftId || (openId.current && it.chat !== openId.current)) ? it.chat : null;
    const current = preview ? store.replyDrafts[preview.draftId] : other ? store.replyDrafts[other] : store.activeDraftId
      ? store.drafts.find((entry) => entry.id === store.activeDraftId)?.draft
      : store.replyDrafts[openId.current ?? ""];
    if (!fitsDraft(current ?? EMPTY_DRAFT, it)) {
      if (!editing) {
        setHeld((h) => [...h, it.id]);
        setQueue((q) => [it, ...q]);
      }
      setError("The attachments won’t fit together. Send the current draft or remove some files first.");
      return false;
    }
    if (other) store.setReplyDraft(other, (cur) => withMessage(cur, it));
    else {
      setDraft((cur) => withMessage(cur, it));
      if (it.quote) setQuote(it.quote);
    }
    if (it.missingImages?.length) setError(`Add the missing pictures again: ${it.missingImages.join(", ")}`);
    return true;
  };
  /** The box with a message added back after what's there. */
  const withMessage = (cur: Draft, it: Queued): Draft => {
    const prefix = cur.text.trim() || cur.inline?.length ? `${cur.text}\n\n` : "";
    return {
      text: prefix + it.text,
      ...restoredInline(cur, it, prefix),
      images: [...cur.images, ...(it.images ?? [])],
      pasted: [...cur.pasted, ...(it.pasted ?? [])],
      files: [
        ...cur.files,
        ...(it.files ?? []).map((f) => ({ key: f.id, name: f.name, size: 0, pct: 100, id: f.id, done: true })),
        ...(it.local ?? []).map((p) => ({ key: p, name: folderName(p), size: 0, pct: 100, done: true, path: p })),
      ],
    };
  };
  const startFirst = async (snap: NewChatDraft, it: Queued) => {
    setError(null);
    const line = draftPreview(snap);
    const base = viewRef.current;
    const reuse = base && !base.messages.length && !base.pending && !reserved.current && !landing.current.on;
    const delivery: { chat?: string; failed?: boolean } = {};
    const first = {
      delivery, draftId: snap.id, title: line.length > 70 ? line.slice(0, 69) + "…" : line, at: Date.now(),
      item: { ...it, workspace: snap.workspaceId ?? it.workspace, chat: reuse ? base.id : undefined },
    };
    let release: (() => void) | undefined;
    if (reuse) reserved.current = new Promise<void>((resolve) => { release = resolve; });
    setFirstSends((all) => [first, ...all]);
    const deliver = async () => {
      if (first.item.chat) return postTurn(first.item);
      const created = await createChat();
      if (!created.ok) return created;
      const item = { ...first.item, chat: created.data.id };
      setFirstSends((all) => all.map((f) => f.draftId === snap.id ? { ...f, item } : f));
      return postTurn(item);
    };
    const r = await deliver();
    if (r.ok) delivery.chat = r.data.id;
    else delivery.failed = true;
    if (release) {
      reserved.current = null;
      release();
    }
    setFirstSends((all) => all.filter((f) => f.draftId !== snap.id));
    const current = useChatDrafts.getState();
    const focused = current.activeDraftId === snap.id;
    if (sendWhenUp.current?.id === snap.id) sendWhenUp.current = r.ok ? { kind: "chat", id: r.data.id } : null;
    if (!r.ok) {
      current.finishFirst(snap.id);
      if (focused) setError(r.error);
      if (r.code === "NO_PROVIDER") void load();
      return;
    }
    const chat = r.data;
    if (snap.pagePath) rememberChatPage(chat.id, { path: snap.pagePath, ws: snap.workspaceId });
    rememberChat({
      id: chat.id, title: first.title, at: first.at, count: chat.messages.length,
      workspace: chat.workspace ?? first.item.workspace, last: chat.messages.at(-1)?.text ?? "",
      working: chat.messages.some((m) => m.status === "thinking") || undefined,
    });
    if (focused) {
      openId.current = chatWas.current = keyWas.current = chat.id;
      setView(chat);
      // Coming back to this draft supersedes any switch waiting for its first message.
      if (reuse) landing.current = { on: false, missed: false };
      else void selectChat(chat.id, true);
    }
    current.finishFirst(snap.id, chat.id);
    setQueue((q) => q.map((msg) => msg.draftId === snap.id ? { ...msg, draftId: undefined, chat: chat.id } : msg));
    reloadChats();
  };

  // the pending highlighted text goes with this message and leaves the box
  const submit = ({ files, folders, clips, refs, ...d }: Draft, opts?: { keepDraft?: boolean }) => {
    follow();
    const store = useChatDrafts.getState();
    const rawDraft = useChatMode.getState().on && store.activeDraftId ? (store.drafts.find((x) => x.id === store.activeDraftId) ?? null) : null;
    const keepDraft = Boolean(!preview && opts?.keepDraft && rawDraft && hasDraftContent(rawDraft));
    const curDraft = keepDraft || preview ? null : rawDraft;
    const usedQuote = curDraft ? curDraft.quote : keepDraft ? null : quote;
    const it: Queued = {
      id: attachmentKey(),
      context: pageContext(),
      ...(!rawDraft && view?.id ? { chat: view.id } : {}),
      workspace: (rawDraft ? rawDraft.workspaceId : view?.workspace) ?? wsNow ?? undefined,
      ...d,
      inline: sentInline({ files, inline: d.inline }),
      ...(files.some((f) => !f.path) ? { files: files.filter((f) => !f.path).map((f) => ({ id: f.id!, name: f.name })) } : {}),
      ...(files.some((f) => f.path) ? { local: files.flatMap((f) => (f.path ? [f.path] : [])) } : {}),
      ...(folders.length ? { folders } : {}),
      ...(clips.length ? { clips } : {}),
      ...(refs.length ? { refs } : {}),
      ...(usedQuote ? { quote: usedQuote } : {}),
      ...(rawDraft ? {} : commentsOf(view?.openNotes, useFeedback.getState())),
      ...(curDraft ? (curDraft.ai !== undefined ? { ai: curDraft.ai } : {}) : !keepDraft && view?.id && view.id in picks ? { ai: picks[view.id] } : {}),
    };
    // the chat on screen is still the other workspace's one being left (leavesChat): the message waits in the box
    if (leaving) return putBack(it);
    // the first thing sent ends the welcome and any notice a tool left
    set({ notice: null });
    welcome.end("sent");
    if (preview) {
      store.clearReplyDraft(preview.draftId);
      setQuote(null);
      // A queued follow-up has no destination until its first message succeeds.
      setQueue((q) => [...q, { ...it, draftId: preview.draftId }]);
      return;
    }
    if (rawDraft || (chatMode && view && !view.messages.length && !view.pending)) {
      const content = { files, folders, clips, refs, ...d };
      // A suggestion beside an existing draft gets a draft of its own.
      const id = curDraft?.id ?? store.startDraft({
        workspaceId: rawDraft?.workspaceId ?? wsNow, pagePath: keptPageForSwitch(), draft: content, quote: usedQuote, ai: it.ai,
      });
      if (curDraft) store.updateDraft(id, { draft: content });
      if (!rawDraft) setQuote(null);
      const snap = useChatDrafts.getState().drafts.find((entry) => entry.id === id)!;
      void startFirst(snap, it);
      return;
    }
    setQuote(null);
    // a reply being written doesn't hold it: the server queues it behind that reply
    if (!queueReady || busy || queue.some((q) => !q.draftId && (!q.chat || q.chat === it.chat))) setQueue((q) => [...q, it]);
    // refused or failed: it comes back to the box rather than being lost
    else void send(it).then((ok) => !ok && putBack(it));
  };
  /** A notice's chip: its words go out as a message. */
  const chipSend = (text: string) => submit({ ...EMPTY_DRAFT, text }, { keepDraft: true });
  const stop = () => {
    // the reply Stop ends (the one being written, else the first that waits, as the server picks): the uploads it waits
    // for stop too (the server deletes what reached it: nothing will use them)
    const msgs = view?.messages ?? [];
    const thinking = msgs.filter((m) => m.role === "assistant" && m.status === "thinking");
    const target = thinking.find((m) => !m.wait) ?? thinking[0];
    if (!target || activeDraft) return;
    const i = msgs.indexOf(target);
    const ids = new Set((i > 0 && target?.wait ? (msgs[i - 1]!.files ?? []) : []).map((f) => f.id));
    for (const u of uploads.current.values()) if (u.id && ids.has(u.id)) u.ctl.abort();
    sends.current.get(target.id)?.ctl.abort();
    // by its id: with several chats at work, never another chat's reply
    void stopTurn(target.id).then((r) => r.ok && openId.current === view?.id && setView(r.data));
  };
  /** A chip's X in the box: its upload stops, and what reached the server is deleted. */
  const removeFile = (f: Draft["files"][number]) => removeUpload(f, uploads.current);
  /** The X on a reply's send: its upload stops, its copy is deleted, and the reply that waited for it ends as stopped. */
  const cancelSend = (reply: string) => {
    const u = sends.current.get(reply);
    if (u) cancelUpload(u);
    void stopTurn(reply).then((r) => r.ok && setView(r.data));
  };
  const [steering, setSteering] = useState<string>();
  const running = view?.messages.find((m) => m.role === "assistant" && m.status === "thinking" && !m.wait);
  const steerWaiting = async (queued: string) => {
    if (!running || steering) return;
    setSteering(queued);
    const result = await steerTurn(running.id, queued);
    setSteering(undefined);
    if (openId.current !== view?.id) return;
    if (!result.ok || !result.data.accepted) toast("Message still queued");
    void load();
  };
  const steer = (id: string) => {
    setQueue((q) => [...q.filter((x) => x.id === id).map((x) => ({ ...x, steer: running?.id })), ...q.filter((x) => x.id !== id)]);
    setHeld((h) => h.filter((x) => x !== id));
  };
  const editQueued = (it: Queued) => {
    if (!putBack(it, true)) return;
    setQueue((q) => q.filter((x) => x.id !== it.id));
    setHeld((h) => h.filter((x) => x !== it.id));
  };
  const unqueue = (it: Queued) => {
    setQueue((q) => q.filter((x) => x.id !== it.id));
    setHeld((h) => h.filter((x) => x !== it.id));
  };

  const close = useCallback(() => {
    welcome.end("closed");
    setSeenId(last?.id ?? null);
    setClosing(true);
    setTimeout(() => {
      setClosing(false);
      set({ collapsed: true });
    }, 160);
  }, [last?.id, set, welcome.end]);

  // once the welcome has been said, a press outside the card and the bubble closes the dock, as the X does
  useEffect(() => {
    if (welcome.stage !== "ready" || chatMode) return;
    const away = (e: PointerEvent) => {
      const t = e.target as Node;
      if (cardRef.current?.contains(t) || bubbleRef.current?.contains(t)) return;
      welcome.end("away");
      close();
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [welcome.stage, welcome.end, close, chatMode]);

  if (!real) return null;

  const corner = cornerOf(place);

  if (collapsed && !chatMode) {
    if ((!chatBubble && !asking) || (bubbleOff && !unread)) return null;
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button
            ref={bubbleRef}
            type="button"
            onPointerDown={bubbleThrow.onPointerDown}
            onClick={() => {
              if (bubbleThrow.dragged.current) return;
              setSeenId(last?.id ?? null);
              openAssistant();
            }}
            aria-label={asking ? "Open the assistant: needs an answer" : unread ? "Open the assistant: a new reply" : "Open the assistant"}
            // opening the chat keeps the clips picked in the Media Library: they are what gets dragged in next
            data-keep-picked
            style={tint}
            title="Assistant · drag to move, right-click to hide"
            data-assistant-dock
            // which corner it is in, for what else stands in the corners (a toast keeps clear of it, index.css)
            data-corner={corner}
            className={cn(
              "group pointer-events-auto fixed z-[45] size-14 touch-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] focus-visible:ring-offset-2 focus-visible:ring-offset-background",
              "motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-50 motion-safe:duration-300",
              BUBBLE_AT[corner],
            )}
          >
            <span
              className={cn(
                "relative flex size-full items-center justify-center rounded-full bg-[var(--tint)] text-white shadow-lg shadow-black/25",
                "transition-transform duration-300 ease-[cubic-bezier(.3,1.6,.5,1)] group-hover:scale-110 group-active:scale-95",
                unread && "motion-safe:animate-[ct-nudge_0.9s_ease-out_2]",
              )}
            >
              <MessageCircle className="size-6 transition-transform duration-300 group-hover:-rotate-12" aria-hidden />
              {unread && <span className={cn("absolute top-0.5 right-0.5 size-3.5 rounded-full border-2 border-background", asking ? "bg-amber-400" : "bg-emerald-400")} aria-hidden />}
            </span>
          </button>
        </ContextMenuTrigger>
        {/* over the bubble (z-55), which it opens on */}
        <ContextMenuContent className="z-[60]">
          {/* read first: an unread reply would bring it straight back */}
          <ContextMenuItem disabled={asking} onSelect={() => { setSeenId(last?.id ?? null); setBubbleOff(true); }}>Hide until restart</ContextMenuItem>
          {chatBubble && (
            <ContextMenuItem
              disabled={asking}
              onSelect={() => {
                setSeenId(last?.id ?? null);
                persistChatBubble(false);
                toast("Chat button turned off", { description: "Turn it back on in Settings → Appearance." });
              }}
            >
              Turn off
            </ContextMenuItem>
          )}
        </ContextMenuContent>
        {/* the one "I'm here if you need me" after the welcome, once */}
        {welcome.pillDue && <WelcomePill corner={corner} onOpen={openAssistant} onDone={welcome.pillDone} />}
      </ContextMenu>
    );
  }

  /** Put a chat that was just started or opened on screen; with `layout`, in one wash with that change to the layout. */
  const land = (v: AssistantView, seen: string | null, layout: Parameters<typeof washTo>[0] | null) => {
    const request = landing.current;
    const show = () => {
      if (request !== landing.current) return;
      landing.current.on = false;
      setView(v);
      setSeenId(seen);
      if (landing.current.missed) {
        landing.current.missed = false;
        void load();
      }
    };
    if (layout) washTo(layout, null, { also: show });
    else show();
  };
  const newChat = async (opts?: NewChatOpts) => {
    stopSpeaking();
    setError(null);
    sendWhenUp.current = null;
    const cm = useChatMode.getState();
    if (!cm.on) {
      landing.current.on = true;
      const r = await startOver();
      if (!r.ok) {
        landing.current.on = false;
        setError(r.error);
        return;
      }
      land(r.data, null, null);
      return;
    }
    const ws = opts?.workspaceId ?? (opts?.keepPage ? useWorkspace.getState().currentProjectId : chatFilterNow() ?? useWorkspace.getState().currentProjectId);
    const keepPage = !!opts?.keepPage && cm.page && !cm.bare;
    followWorkspace(ws);
    useChatDrafts.getState().startDraft({ workspaceId: ws, pagePath: keepPage ? routeRef.current : null });
    if (!keepPage && !cm.bare) washTo({ bare: true });
  };
  // Opening a past chat archives the current one. An empty chat is dropped, so show the
  // selected conversation by id while its first message is in flight, and save the choice after.
  const selectChat = async (id: string, shown = false) => {
    const request = { on: true, missed: false, target: id };
    landing.current = request;
    const wait = reserved.current;
    if (wait && !shown) {
      const read = await getChat(id);
      if (landing.current !== request) return;
      if (read.ok) setView(read.data);
    }
    if (wait) await wait;
    if (switching.current) await switching.current;
    if (landing.current !== request) return;
    const read = readNumber.current;
    const change = openPast(id);
    switching.current = change;
    const r = await change;
    if (switching.current === change) switching.current = null;
    if (landing.current !== request) return;
    if (!r.ok) {
      request.on = false;
      if (!useChatDrafts.getState().activeDraftId) setError(r.error);
      return;
    }
    if (shown) {
      request.on = false;
      if (openId.current === id) {
        if (request.missed || readNumber.current !== read) void load();
        else setView(r.data);
      }
      return;
    }
    const cm = useChatMode.getState();
    land(r.data, r.data.messages.at(-1)?.id ?? null, cm.on && cm.bare && r.data.messages.length ? { bare: false } : null);
  };
  const openChat = async (id: string) => {
    if (firstSends.some((first) => first.draftId === id)) return openDraft(id);
    setError(null);
    sendWhenUp.current = null;
    const hadDraft = !!useChatDrafts.getState().activeDraftId;
    if (id === view?.id && !hadDraft && !landing.current.on) return;
    if (hadDraft) useChatDrafts.getState().leaveDraft();
    const cm = useChatMode.getState();
    if (id === view?.id && view) {
      if (landing.current.on && landing.current.target && landing.current.target !== id) void selectChat(id, true);
      followWorkspace(view.workspace);
      if (cm.on && cm.bare && view.messages.length) washTo({ bare: false });
      return;
    }
    await selectChat(id);
  };
  const openDraft = (id: string) => {
    setError(null);
    sendWhenUp.current = null;
    const found = useChatDrafts.getState().openDraft(id);
    if (!found) return;
    const cm = useChatMode.getState();
    if (cm.on) {
      followWorkspace(found.workspaceId);
      if (found.pagePath) {
        if (cm.bare || !cm.page) washTo({ page: true, bare: false });
        if (found.pagePath !== routeRef.current) navigate(found.pagePath);
      } else if (!cm.bare) {
        washTo({ bare: true });
      }
    }
  };
  const syncView = (v: AssistantView) => {
    openId.current = v.id;
    setView(v);
  };
  const keptPageForSwitch = () => {
    const cm = useChatMode.getState();
    return cm.on && cm.page && !cm.bare ? (leaveFor(pathname, search) ?? routeRef.current) : null;
  };
  const discardDraft = (id: string) => {
    const store = useChatDrafts.getState();
    const found = store.drafts.find((d) => d.id === id);
    if (found) for (const f of found.draft.files) removeUpload(f, uploads.current);
    const wasActive = store.activeDraftId === id;
    store.removeDraft(id);
    setQueue((q) => q.filter((it) => it.draftId !== id));
    if (wasActive) {
      setError(null);
      sendWhenUp.current = null;
      const cm = useChatMode.getState();
      const keepPage = cm.on && cm.page && !cm.bare;
      const ws = found?.workspaceId ?? (cm.on ? chatFilterNow() : null) ?? useWorkspace.getState().currentProjectId;
      store.startDraft({ workspaceId: ws, pagePath: keepPage ? routeRef.current : null });
    }
  };
  const pickDraftWorkspace = (id: string) => {
    const store = useChatDrafts.getState();
    if (store.activeDraftId) {
      const cur = store.drafts.find((d) => d.id === store.activeDraftId);
      const switched = cur?.workspaceId !== id;
      store.updateDraft(store.activeDraftId, {
        workspaceId: id,
        ...(switched ? {
          pagePath: keptPageForSwitch(),
          draft: (d) => ({ ...d, refs: [], clips: [], inline: d.inline?.filter((m) => m.kind !== "refs" && m.kind !== "clips") }),
        } : {}),
      });
    }
    if (id !== useWorkspace.getState().currentProjectId) void useWorkspace.getState().select(id);
  };
  const scopeWorkspace = (id: string) => {
    setError(null);
    sendWhenUp.current = null;
    const store = useChatDrafts.getState();
    const curDraft = store.activeDraftId ? (store.drafts.find((d) => d.id === store.activeDraftId) ?? null) : null;
    const openWsNow = curDraft ? curDraft.workspaceId : viewRef.current?.workspace;
    const nextPage = keptPageForSwitch();
    if (id !== useWorkspace.getState().currentProjectId) void useWorkspace.getState().select(id);
    if (openWsNow === id) return;
    if (curDraft && !hasDraftContent(curDraft)) {
      store.updateDraft(curDraft.id, { workspaceId: id, pagePath: nextPage });
    } else {
      store.startDraft({ workspaceId: id, pagePath: nextPage });
    }
  };
  const pickDraftWork = (path: string) => {
    const cm = useChatMode.getState();
    const store = useChatDrafts.getState();
    if (cm.on && store.activeDraftId) store.updateDraft(store.activeDraftId, { pagePath: path });
    else if (cm.on && view && !view.messages.length && !view.pending) store.startDraft({ workspaceId: useWorkspace.getState().currentProjectId, pagePath: path });
    if (cm.on && (cm.bare || !cm.page)) washTo({ page: true, bare: false });
  };
  const clearDraftWork = () => {
    const store = useChatDrafts.getState();
    if (store.activeDraftId) store.updateDraft(store.activeDraftId, { pagePath: null });
  };
  /** A new chat holding the one on screen up to a reply, opened in its place (the one it came from stays in the list). */
  const branchFrom = async (from: string) => {
    if (!view) return;
    const r = await branchChat(view.id, from);
    if (!r.ok) return setError(r.error);
    await openChat(r.data.id);
  };
  /** The queued messages written in the chat on screen (one from before chats were told apart shows everywhere). */
  const shownQueue = queue.filter((q) => activeDraft ? q.draftId === activeDraft.id : !q.draftId && (!q.chat || q.chat === view?.id));
  const headerTitle = preview?.title ?? (!activeDraft && view?.messages.length && !leaving
    ? chats?.find((c) => c.id === view.id)?.title ?? "Assistant"
    : chatTitle({ title: "", count: 0 }));
  const empty = chatting && !preview && (!!activeDraft || leaving || !view.messages.length);
  const pending = !activeDraft && !leaving && view?.pending;
  const canNew = !!preview || (activeDraft ? hasDraftContent(activeDraft) : !!view?.messages.length && !leaving);
  const headBtn = "flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40";
  // a new chat in chat mode: the question and the message box in the middle of the column, the suggestions under the box
  const centred = chatMode && empty && !pending;
  // a few things to ask from the page you're on; a press sends one
  const chips = suggestionsFor(chipPath).slice(0, popped).map((s, i) => (
              <div key={`${chipPath}-${s}`} className="grid motion-safe:[animation:ct-pop-in_260ms_cubic-bezier(0.2,0.8,0.2,1)_both]">
                <div className={cn("min-h-0 motion-safe:[animation:ct-pop-clip_260ms_both]", i === 0 && welcome.showing ? "pt-3" : "pt-2")}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => submit({ ...EMPTY_DRAFT, text: s }, { keepDraft: true })}
                    className={cn(
                      "group flex w-fit max-w-full items-center gap-2 rounded-2xl border bg-background px-3.5 py-2 text-left text-sm transition-all duration-200",
                      "hover:-translate-y-0.5 hover:border-[color-mix(in_srgb,var(--tint)_50%,transparent)] hover:shadow-md active:translate-y-0",
                      "motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-90 motion-safe:duration-300",
                    )}
                  >
                    <span>{s}</span>
                    <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--tint)]" />
                  </button>
                </div>
              </div>
            ));

  const panel = (
    <section
      ref={cardRef}
      aria-label="Assistant"
      data-assistant-dock
      data-keep-picked
      data-wheel-own
      // where the open card stands, for what else stands at the window's edges (a toast keeps clear of it, index.css)
      data-corner={chatMode ? "chats" : place.mode === "dock" ? "dock" : place.corner}
      data-chat-panel={chatMode || undefined}
      className={cn(
        // Page dialogs and sheets sit above the assistant.
        "pointer-events-auto fixed z-[45] flex overflow-hidden bg-popover text-popover-foreground",
        chatMode ? "flex-row" : "flex-col",
        // in chat mode the chats are part of the window: a dialog (z-50) stands over them as it does over the page
        chatMode
          ? cn("inset-y-0 left-0", !layout.full && "border-r")
          : place.mode === "dock"
          ? "inset-y-0 right-0 border-l shadow-2xl"
          : cn("h-[min(600px,calc(100dvh-6rem))] w-[min(400px,calc(100vw-2rem))] rounded-2xl border shadow-2xl shadow-black/30", AT[place.corner], ORIGIN[place.corner]),
        // opening grows out of the bubble's corner with a little overshoot (docked: slides in); closing shrinks back
        chatMode
          ? ""
          : closing
          ? cn("motion-safe:animate-out motion-safe:fill-mode-forwards motion-safe:duration-150", place.mode === "dock" ? "motion-safe:slide-out-to-right" : "motion-safe:fade-out motion-safe:zoom-out-90")
          : cn(
              "motion-safe:animate-in motion-safe:duration-300",
              place.mode === "dock" ? "motion-safe:slide-in-from-right" : "motion-safe:fade-in motion-safe:zoom-in-90 motion-safe:ease-[cubic-bezier(.3,1.3,.5,1)]",
            ),
      )}
      // --chat-w is the layout's width on <html> (lib/chat-mode.ts): the panel follows a drag of its edge at once
      style={chatMode ? { width: "var(--chat-w)" } : place.mode === "dock" ? { ...tint, width: DOCK_W } : tint}
      onDragOver={(e) => {
        // the Media Library's clips or folders (only the type list is readable while dragging) or files from the computer
        const clips = e.dataTransfer.types.includes(CLIP_CARDS);
        const refs = e.dataTransfer.types.includes(LIBRARY_REFS);
        if (!chatting || (!clips && !refs && !e.dataTransfer.types.includes("Files"))) return;
        e.preventDefault();
        if (clips || refs) e.dataTransfer.dropEffect = "copy";
        setDropping(clips ? "clips" : refs ? "refs" : "files");
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropping(false)}
      onDrop={(e) => {
        setDropping(false);
        const dropInline = <K extends "clips" | "refs">(kind: K, nextOf: (cur: Draft[K]) => Draft[K]) => {
          e.preventDefault();
          const key = attachmentKey();
          const point = insertion.current?.(key, e);
          setDraft((cur) => {
            const next = nextOf(cur[kind]);
            const added = next.length - cur[kind].length;
            if (!added) return cur;
            const inline = [...(cur.inline ?? [])];
            const { at, preceding } = point ?? { at: cur.text.length, preceding: inline.length };
            inline.splice(preceding, 0, ...Array.from({ length: added }, (_, i) => ({
              key: i === added - 1 ? key : attachmentKey(),
              kind,
              index: cur[kind].length + i,
              at,
            })));
            return { ...cur, [kind]: next, inline };
          });
        };
        const clips = chatting ? readClips(e.dataTransfer) : [];
        if (clips.length) return dropInline("clips", (cur) => withClips(cur, clips));
        const refs = chatting ? readRefs(e.dataTransfer) : [];
        if (refs.length) return dropInline("refs", (cur) => withRefs(cur, refs));
        if (!chatting || !e.dataTransfer.files.length) return;
        e.preventDefault();
        void addFiles(Array.from(e.dataTransfer.files), e);
      }}
    >
      {dropping && (
        <div className="pointer-events-none absolute inset-1.5 z-10 flex items-center justify-center rounded-[14px] border-2 border-dashed border-[var(--tint)] bg-[color-mix(in_srgb,var(--tint)_10%,transparent)] text-sm font-medium text-[var(--tint)] motion-safe:animate-in motion-safe:fade-in">
          {dropping === "clips" ? "Drop clips to add them to the message" : dropping === "refs" ? "Drop to tag in the message" : "Drop files or a folder"}
        </div>
      )}
      {chatMode && layout.list && <ChatsAside chats={chats} drafts={sidebarDrafts} activeDraftId={activeDraftId} onOpen={openChat} onOpenDraft={openDraft} onDiscardDraft={discardDraft} onNew={newChat} onView={syncView} onScopeWorkspace={scopeWorkspace} canNew={canNew} reload={reloadChats} layout={layout} />}
      {chatMode && !layout.list && listOpen && <ChatsAside chats={chats} drafts={sidebarDrafts} activeDraftId={activeDraftId} onOpen={openChat} onOpenDraft={openDraft} onDiscardDraft={discardDraft} onNew={newChat} onView={syncView} onScopeWorkspace={scopeWorkspace} canNew={canNew} reload={reloadChats} onClose={() => setListOpen(false)} />}
      <div className={cn("flex min-w-0 flex-1 flex-col", !chatMode && "contents")}>
      {chatMode ? (
        <ChatHeader
          layout={layout}
          title={view ? headerTitle : ""}
          dot={!activeDraft && !!view?.messages.length && !leaving && (
            processing ? (
              <Loader2 className="size-3.5 shrink-0 text-[var(--tint)] motion-safe:animate-spin" aria-label="Processing" />
            ) : (
              <span className="relative flex size-2.5 shrink-0" aria-hidden>
                {busyDot && <span className="absolute inset-0 rounded-full bg-[color-mix(in_srgb,var(--tint)_70%,transparent)] motion-safe:animate-ping" />}
                <span className={cn("relative size-2.5 rounded-full", busyDot ? "bg-[var(--tint)]" : connected ? "bg-emerald-500" : "bg-muted-foreground/50")} />
              </span>
            )
          )}
          onNew={() => void newChat()}
          canNew={canNew}
          onList={() => setListOpen(true)}
        >
          {processing && (
            <span className="shrink-0 text-[11px] font-medium text-[var(--tint)]" title="Processing video or background work">
              Processing
            </span>
          )}
          {issue && <button type="button" className="max-w-44 truncate text-xs text-amber-500" title={issue} onClick={() => openSetupAt("agents", true)}>{issue}</button>}
        <NoToolsNote view={view} />
          {!activeDraft && <ChatVideos messages={view?.messages} />}
          {readAloud.speaking && (
            <button type="button" onClick={stopSpeaking} className={cn(headBtn, "text-[var(--tint)] motion-safe:animate-pulse")} aria-label="Stop reading aloud" title="Stop reading">
              <VolumeX className="size-4" />
            </button>
          )}
        </ChatHeader>
      ) : (
      <header
        onPointerDown={cardThrow.onPointerDown}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          cardThrow.moveTo(place.mode === "dock" ? { mode: "float", corner: "br" } : { mode: "dock" });
        }}
        className="flex shrink-0 cursor-grab touch-none items-center gap-2.5 px-4 pt-3 pb-2 select-none active:cursor-grabbing"
        title="Drag to move · against the right edge to dock · double-click to dock or float"
      >
        {processing ? (
          <Loader2 className="size-3.5 shrink-0 text-[var(--tint)] motion-safe:animate-spin" aria-label="Processing" />
        ) : (
          <span className="relative flex size-2.5" aria-hidden>
            {busyDot && <span className="absolute inset-0 rounded-full bg-[color-mix(in_srgb,var(--tint)_70%,transparent)] motion-safe:animate-ping" />}
            <span className={cn("relative size-2.5 rounded-full transition-colors duration-500", busyDot ? "bg-[var(--tint)]" : connected ? "bg-emerald-500" : "bg-muted-foreground/50")} />
          </span>
        )}
        <span className="flex-1 text-sm font-semibold tracking-tight">Assistant</span>
        {processing && (
          <span className="shrink-0 text-[11px] font-medium text-[var(--tint)]" title="Processing video or background work">
            Processing
          </span>
        )}
        <NoToolsNote view={view} />
        {/* read-aloud is an add-on (Settings → Voice): the dock only offers to stop a reply being read */}
        {readAloud.speaking && (
          <button type="button" onClick={stopSpeaking} className={cn(headBtn, "text-[var(--tint)] motion-safe:animate-pulse")} aria-label="Stop reading aloud" title="Stop reading">
            <VolumeX className="size-4" />
          </button>
        )}
        {!activeDraft && <ChatVideos messages={view?.messages} />}
        {canNew && (
          <button type="button" className={headBtn} onClick={() => void newChat()} aria-label="New chat" title="New chat">
            <SquarePen className="size-4" />
          </button>
        )}
        {/* small over the page, or big down its side. Chat mode has its one button in the page's bar (and ⌘J) */}
        <button
          type="button"
          className={headBtn}
          onClick={() => cardThrow.moveTo(place.mode === "dock" ? { mode: "float", corner: "br" } : { mode: "dock" })}
          aria-label={place.mode === "dock" ? "Float over the page" : "Dock to the side"}
          title={place.mode === "dock" ? "Float over the page" : "Dock to the side"}
        >
          {place.mode === "dock" ? <PanelRightClose className="size-4" /> : <PanelRight className="size-4" />}
        </button>
        <button type="button" className={headBtn} onClick={close} aria-label="Hide the assistant" title="Hide">
          <X className="size-4" />
        </button>
      </header>
      )}

      {/* docked, the list ends at the window's edge: it keeps its bar's room, so a chat that starts to scroll moves nothing.
          In chat mode the messages and the box keep to a readable column in the middle */}
      <div onMouseUp={(e) => setCite(citeAt(e))} className={cn("relative min-h-0 flex-1 overflow-x-hidden pt-2 pb-3 text-sm [overflow-wrap:anywhere]", chatMode ? "overflow-y-scroll overscroll-contain px-[max(1.5rem,calc((100%-46rem)/2))] pt-6" : place.mode === "dock" ? "overflow-y-scroll px-4" : "overflow-y-auto px-4")}>
        {cite && (
          <SelectionPill at={cite.at} onDismiss={() => setCite(null)}>
            <CiteButton onClick={() => {
                askAbout(cite.text);
                window.getSelection()?.removeAllRanges();
                setCite(null);
              }} />
          </SelectionPill>
        )}
        {!view && <Dots />}

        {view?.provider === "none" && (
          <div className={cn("flex h-full flex-col gap-3 pb-2 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-2", chatMode ? "items-center justify-center text-center" : "items-start justify-end")}>
            {notice && <NoticeLine notice={notice} />}
            {welcome.showing ? (
              <WelcomeLine text={welcome.shown} typing={welcome.stage === "typing"} />
            ) : (
              <p className="text-base font-semibold">Needs an AI provider</p>
            )}
            {(!welcome.showing || welcome.stage === "ready") && (
              <Button size="sm" onClick={() => openSetupAt("agents", true)}>
                Connect your AI
              </Button>
            )}
          </div>
        )}

        {empty && (
          <div className="flex h-full flex-col justify-end">
            {notice && (
              <div className="pb-2">
                <NoticeLine notice={notice} onChip={chipSend} />
              </div>
            )}
            {/* the welcome writes at the bottom, right above the message box. The suggestions come after it has finished,
                one after another, and each grows in under it, so the line is pushed up a step at a time (owner, 2026-11-10) */}
            {welcome.showing ? (
              <>
                <WelcomeLine text={welcome.shown} typing={welcome.stage === "typing"} />
                {welcome.stage === "ready" && left.length > 0 && <SetupSteps steps={left} />}
              </>
            ) : (
              centred && (
                // the new-chat screen: the question, what this chat is to work on (something new, or a thing in the
                // works), then the message box. The row keeps its height while the list of work is read
                <div className="flex flex-col items-center pb-5">
                  <h3 className="text-center text-3xl font-normal tracking-tight text-balance">What should we make?</h3>
                  <div className="mt-2 flex h-7 max-w-full items-center gap-2">
                    <NewChatWorkspace value={activeDraft?.workspaceId} onPick={pickDraftWorkspace} />
                    <WorkPicker onPickWork={pickDraftWork} onSomethingNew={clearDraftWork} />
                  </div>
                </div>
              )
            )}
            {!welcome.showing && (remind || (hiding && hiding !== "ask")) && (
              <div className={cn("pb-3", centred && "mx-auto w-full max-w-sm")}>
                {hiding === null ? (
                  <SetupSteps steps={left} onHide={() => setHiding("ask")} />
                ) : hiding === "ask" ? (
                  <RemindAsk onPick={(r) => (remindLater(r), setHiding(r))} />
                ) : (
                  <WelcomeLine text={REMIND_REPLY[hiding]} typing={false} />
                )}
              </div>
            )}
            {!centred && chips}
          </div>
        )}

        {preview && <Message m={outgoingMessage(preview.item, preview.at)} onView={setView} waiting={{ text: "Sending…" }} />}
        {chatting && !empty && !preview && (() => {
          const { swaps, lastAi } = modelSwapsOf(view.messages);
          return (
            <div className="flex flex-col gap-3">
              {view.messages.map((m, i, all) => {
                // the newest reply a usage limit stopped is said by the bar over the message box, older ones by a card in
                // the chat, never as an error (owner, 11-14: "the inside the chat error makes it feel broken")
                const quiet = quietLimit(all, i);
                const resumeOf = view.resumable;
                const resume = resumeOf && !quiet && !me?.viewOnly && !thinking && !busy && i === all.length - 1
                  ? () => void send({ chat: view.id, text: "Resume" }, { resumeOf })
                  : undefined;
                // the last reply failed or was cut off (a restart, the Mac gone): send the question again in place
                let askAt = i - 1;
                while (askAt >= 0 && all[askAt]!.role === "assistant" && all[askAt]!.status === "error") askAt--;
                const asked = all[askAt];
                const retry =
                  !quiet && i === all.length - 1 && m.status === "error" && asked?.role === "user" && !thinking && !busy
                    ? () =>
                        void send(
                          {
                            chat: view.id,
                            text: asked.text,
                            ...(asked.quote ? { quote: asked.quote } : {}),
                            ...(asked.refs?.length ? { refs: asked.refs } : {}),
                            ...(view.id in picks ? { ai: picks[view.id] } : {}),
                          },
                          true,
                        )
                    : undefined;
                // the newest reply's buttons (offer_choices) answer it in one press, until something else is said
                const choose = i === all.length - 1 && m.status === "done" && m.choices?.length && !thinking && !busy ? chipSend : undefined;
                // the newest reply asked for a folder (ask_folder): the Mac app's own open panel, and the choice goes as the next message
                const folder =
                  i === all.length - 1 && m.status === "done" && m.folderAsk && !thinking && !busy && thisMacBridge()
                    ? () => void chooseFolderOnMac().then((p) => p && submit({ ...EMPTY_DRAFT, folders: [p] }))
                    : undefined;
                const branch = m.role === "assistant" && m.status !== "thinking" ? () => void branchFrom(m.id) : undefined;
                // a reply that waits (for its videos, or for the reply before it) is said under the message it answers
                // (owner, 2026-11-15: "it should be placed underneath my message"); the server starts the first one
                // waiting for a reply next. Steer targets the reply already in progress.
                const next = all[i + 1];
                const waiting =
                  m.role === "user" && next?.wait
                    ? { text: steering === next.id ? "Sending…" : next.wait.text, onSteer: !quiet && !me?.viewOnly && !steering && running && running.canSteer !== false && next.wait.for === "reply" ? () => void steerWaiting(next.id) : undefined }
                    : undefined;
                const swap = swaps.get(i);
                return (
                  <Fragment key={m.id}>
                    {swap && <ModelSwapDivider from={swap.from} to={swap.to} providersView={providersView} />}
                    <Message m={m} onRetry={retry} onResume={resume} onChoose={choose} onFolder={folder} onView={setView} sending={sendState[m.id]} onCancelSend={() => cancelSend(m.id)} onBranch={branch} waiting={waiting} quiet={quiet} served={served} />
                  </Fragment>
                );
              })}
              <PendingModelSwap view={view} picked={view.id in picks ? picks[view.id] : undefined} lastAi={lastAi} providersView={providersView} />
              {notice && <NoticeLine notice={notice} onChip={chipSend} />}
            </div>
          );
        })()}

        {pending && (
          <form
            className="mt-3 space-y-2 rounded-lg border border-dashed p-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const value = secret.trim();
              setSecret("");
              if (!value) return;
              const saved = await saveKey(pending.env, value);
              if (!saved.ok) return setError(saved.error);
              const r = await keySaved(pending.env);
              if (r.ok) setView(r.data);
              else setError(r.error);
            }}
          >
            <p className="flex items-center gap-2 font-medium"><KeyRound className="size-4" aria-hidden /> {pending.name} key</p>
            <p className="text-muted-foreground">{pending.why}</p>
            <Input type="password" autoComplete="off" spellCheck={false} value={secret} onChange={(e) => setSecret(e.target.value)} aria-label={`${pending.name} key`} />
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={!secret.trim()}>Save key</Button>
              <Button type="button" size="sm" variant="ghost" onClick={async () => { setSecret(""); const r = await cancelSecret(); if (r.ok) setView(r.data); }}>Cancel</Button>
            </div>
          </form>
        )}

        {!queueSaved && !!queue.length && <p role="alert" className="text-xs text-destructive">Could not save the queue. Keep the app open until the messages are sent.</p>}
        {error && <ErrorBox text={error} onDismiss={() => setError(null)} className="mt-3 motion-safe:animate-in motion-safe:fade-in" />}
        <div ref={bottom} />
        <ScrollToEnd show={away} onClick={toEnd} />
      </div>

      {/* the message box shares the header's and the chat's left and right edges */}
      {chatting && (
        <div className={cn("shrink-0 pt-1 pb-4", chatMode ? "px-[max(1.5rem,calc((100%-46rem)/2))]" : "px-4")}>
          {/* a question still waiting for a press sits over the message box, however far up its reply is (owner,
              2026-11-12: he opened a chat that asked for his approval and could not see where); answered, it goes back
              under its reply */}
          {whereAsk && (
            <div role="group" aria-label="Folder access" className="mb-1.5 flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs">
              <span className="min-w-0 flex-1">Use the videos where they are and add their folders to Folder access, or copy them into the Media Library.</span>
              <Button type="button" size="sm" onClick={() => whereAsk("ok")}>Use where they are</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => whereAsk("other")}>Copy to Media Library</Button>
            </div>
          )}
          {!activeDraft && <ApprovalCards approvals={view?.messages.flatMap((m) => m.approvals ?? []).filter((x) => x.status === "waiting")} />}
          {!activeDraft && <ConfirmCards confirms={view?.messages.flatMap((m) => m.confirms ?? []).filter((x) => x.status === "waiting")} onView={setView} />}
          {shownQueue.length > 0 && (
            <ul className="mb-1.5 flex flex-col gap-1">
              {shownQueue.map((it) => (
                <QueuedRow key={it.id} text={it.text} extra={attachmentsLabel(it)} missing={!!it.missingImages?.length} held={held.includes(it.id) || (!!it.draftId && !preview)} thinking={thinking || !!it.draftId} canSteer={it.draftId ? false : running?.canSteer} sending={sendingId === it.id} onSteer={() => steer(it.id)} onEdit={() => editQueued(it)} onRemove={() => unqueue(it)} />
              ))}
            </ul>
          )}
          {/* the newest reply was stopped by a usage limit: when it resets, and what happens then */}
          {!activeDraft && view && workReply?.status === "error" && workReply.limit && !busy && (
            <LimitBanner chat={view.id} limit={workReply.limit} snoozed={view.snoozed} said={workReply.error ?? workReply.text} />
          )}
          {/* a Review video beside the chats: the box can be its comment box instead (lib/review-feedback) */}
          <FeedbackBar messages={activeDraft ? undefined : view?.messages} notes={activeDraft ? undefined : view?.openNotes} />
          <div className="relative">
          {feedbackOn ? <FeedbackSlot /> : <Composer
            insertion={insertion}
            draft={draft}
            setDraft={setDraft}
            onDictate={dictate}
            onSend={(d) => {
              // videos still in the box upload now; the message goes when each has its id (sendWhenUp)
              if (d.files.some((f) => f.file)) {
                const target = activeDraftId
                  ? { kind: "draft" as const, id: activeDraftId }
                  : view?.id
                  ? { kind: "chat" as const, id: view.id }
                  : null;
                if (!target) return;
                sendWhenUp.current = target;
                startUploads(d, uploads.current, (k) => patchFile(k, target));
                return;
              }
              if (!activeDraftId && view?.id) useChatDrafts.getState().clearReplyDraft(view.id);
              submit(d);
            }}
            onStop={stop}
            onFiles={(fs) => void addFiles(fs)}
            onRemoveFile={removeFile}
            onAttachmentError={setError}
            onPaste={handlePaste}
            onPickRef={(ref) => {
              if (!centred || forcedFull.current || ref.kind !== "workshop") return;
              const cm = useChatMode.getState();
              if (!cm.on || (cm.page && !cm.bare)) return;
              const path = `/workshop/sessions/${ref.id}`;
              pickDraftWork(path);
              if (routeRef.current !== path) navigate(path);
            }}
            quote={activeQuote}
            onDropQuote={() => (activeDraftId && !preview ? useChatDrafts.getState().updateDraft(activeDraftId, { quote: null }) : setQuote(null))}
            waiting={activeDraft ? !!preview : busy || thinking}
            sending={draftEmpty(draft) && (!!preview || (busy && !thinking))}
            autoFocus
            workspaceId={activeDraft ? (activeDraft.workspaceId ?? wsNow) : (view?.workspace ?? wsNow)}
            aiPicker={
              view && view.provider !== "none" ? (
                <AiPicker
                  ai={chatAi}
                  fallback={view.defaultAi}
                  onChange={(ai) => {
                    if (activeDraft) useChatDrafts.getState().updateDraft(activeDraft.id, { ai });
                    else setPicks((p) => ({ ...p, [view.id]: ai }));
                  }}
                />
              ) : null
            }
          />}
          </div>
        </div>
      )}
      {/* a new chat's suggestions under the box; as tall as the room above it, so the box sits in the middle */}
      {centred && (
        <div className="min-h-0 flex-1 overflow-y-auto px-[max(1.5rem,calc((100%-46rem)/2))] pb-4">
          {/* not while the welcome writes or once the user started drafting; then a different three for each new chat, side by side (owner, 11-14) */}
          {welcome.stage !== "typing" && (!activeDraft || !hasDraftContent(activeDraft)) && (
            <StartSuggestions seed={activeDraft?.id ?? view.id} disabled={busy || leaving} onPick={(text) => submit({ ...EMPTY_DRAFT, text }, { keepDraft: true })} />
          )}
        </div>
      )}
      </div>
      {chatMode && !layout.full && <ChatEdge />}
    </section>
  );
  return <ChatSurface.Provider value={chatMode}>{panel}</ChatSurface.Provider>;
}

/**
 * A queued message as POST /turn takes it, before its page context: the words and what came with them. Uploaded videos by
 * their upload ids, Mac files and folders by path, library clips by version id (they never upload), tagged workspace items by kind and id.
 */
export const turnOf = (it: Omit<Queued, "id">) => ({
  text: it.text,
  ...(it.inline?.length ? { inline: it.inline } : {}),
  ...(it.images?.length ? { images: it.images } : {}),
  ...(it.pasted?.length ? { pasted: it.pasted } : {}),
  ...(it.files?.length ? { files: it.files.map((f) => f.id) } : {}),
  ...(it.local?.length ? { localFiles: it.local } : {}),
  ...(it.folders?.length ? { paths: it.folders } : {}),
  ...(it.clips?.length ? { clips: it.clips.map((k) => k.versionId) } : {}),
  ...(it.refs?.length ? { refs: it.refs.map((r) => ({ kind: r.kind, id: r.id, ...(r.subId ? { subId: r.subId } : {}) })) } : {}),
  ...(it.comments !== undefined ? { comments: it.comments } : {}),
});

/**
 * What the box's comments ticks (FeedbackBar) say for a message, as POST /turn takes it: the sent ones again when that
 * tick is the one showing and on, none while new ones are unticked, else nothing (the new ones go). The untick is sent
 * whatever the page knows of new comments: the server has the newest, and marks the message only when it held some back.
 */
export const commentsOf = (n: AssistantView["openNotes"], fb: { withComments: boolean; resend: boolean }): Pick<Queued, "comments"> =>
  !n?.fresh.length && n?.told.length && fb.resend ? { comments: "all" } : fb.withComments ? {} : { comments: false };

/** The same bubble as a saved message, with local pictures until their server ids arrive. */
function outgoingMessage(it: Queued, at: number): AssistantMessage {
  return {
    id: it.id, at, role: "user", text: it.text, quote: it.quote, inline: it.inline,
    files: it.files, localFiles: it.local, folders: it.folders, clips: it.clips, refs: it.refs,
    pasted: it.pasted?.map((p) => p.name),
    images: it.images?.map((im, i) => ({ id: String(i), name: im.name, src: `data:${im.type};base64,${im.data}` })),
  };
}

const pictureSource = (image: { id: string; src?: string }) => image.src ?? `/api/assistant/images/${encodeURIComponent(image.id)}`;

function SentAttachment({ message, mark }: { message: AssistantMessage; mark: InlineAttachment }) {
  const { kind, index } = mark;
  let name = "";
  let detail: string | undefined;
  let Icon = Film;
  let image: NonNullable<AssistantMessage["images"]>[number] | undefined;
  if (kind === "refs") {
    const ref = message.refs?.[index];
    if (!ref) return null;
    name = ref.kind === "skill" ? `/${ref.title}` : `@${ref.title}`;
    detail = ref.detail;
    Icon = refIcon(ref);
  } else if (kind === "clips") {
    const clip = message.clips?.[index];
    if (!clip) return null;
    name = clip.title;
    Icon = Clapperboard;
  } else if (kind === "images") {
    image = message.images?.[index];
    if (!image) return null;
    name = image.name;
  } else if (kind === "files") {
    const file = message.files?.[index];
    if (!file) return null;
    name = file.name;
  } else if (kind === "folders" || kind === "localFiles") {
    const path = message[kind]?.[index];
    if (!path) return null;
    name = folderName(path);
    Icon = kind === "folders" ? Folder : Film;
  } else {
    const pasted = message.pasted?.[index];
    if (!pasted) return null;
    name = pasted;
    Icon = FileText;
  }
  const title = detail ? `${name} · ${detail}` : name;
  return (
    <span className="mx-0.5 inline-flex max-w-[95%] items-center gap-1 rounded bg-white/15 px-1 align-[-3px] text-[13px] leading-5" title={title}>
      {image ? <ChatPicture src={pictureSource(image)} name={name} className="size-4 rounded-sm" />
        : <Icon className="size-3.5 shrink-0" aria-hidden />}
      <span className="truncate">{shortName(name)}</span>
    </span>
  );
}

/** "2 pictures, Pasted text": what a queued message carries besides its words. */
const attachmentsLabel = (it: Queued) =>
  [
    ...(it.missingImages ?? []),
    it.images?.length ? `${it.images.length} picture${it.images.length === 1 ? "" : "s"}` : "",
    ...(it.pasted ?? []).map((p) => p.name),
    ...(it.files ?? []).map((f) => f.name),
    ...(it.local ?? []).map(folderName),
    ...(it.folders ?? []).map(folderName),
    ...(it.clips ?? []).map((k) => k.title),
    ...(it.refs ?? []).map((r) => (r.kind === "skill" ? `/${r.title}` : r.title)),
  ]
    .filter(Boolean)
    .join(", ");

/** The header's "OpenCode · no app tools", only for an AI that truly has none of the app's tools. */
export function NoToolsNote({ view }: { view: AssistantView | null }) {
  if (view?.provider !== "other" || view.tools) return null;
  return (
    <span className="min-w-0 truncate text-[11px] text-muted-foreground" title={`${view.aiName} cannot use the app's tools or run commands on the Mac (Claude Code, Codex, Gemini CLI and Grok can).`}>
      {view.aiName} · no app tools
    </span>
  );
}

/** A reply's questions that were answered: the ones still waiting are over the message box. */
const answered = <T extends { status: string }>(xs?: T[]) => xs?.filter((x) => x.status !== "waiting");

/** Compact summary label for a server-initiated internal prompt turn (e.g. directorPass, revisePrompt). */
function internalLabel(text: string): string {
  const first = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!first) return "Auto-check / Revise instructions";
  const dir = /^Director's pass on "[^"]+", [^:]+/i.exec(first);
  if (dir) return dir[0];
  const rev = /^Revise \S+ of "[^"]+" from its open Review comments/i.exec(first);
  if (rev) return rev[0];
  return first.length > 72 ? `${first.slice(0, 71)}…` : first;
}

export function Message({
  m,
  onRetry,
  onResume,
  onChoose,
  onFolder,
  onView,
  sending,
  onCancelSend,
  onBranch,
  waiting,
  quiet,
  served,
}: {
  m: AssistantMessage;
  /** Finished edit cards a draft card took the place of (servedWork): not drawn. */
  served?: Set<AssistantWork>;
  onRetry?: () => void;
  onResume?: () => void;
  onChoose?: (text: string) => void;
  onFolder?: () => void;
  onView: (v: AssistantView) => void;
  /** How far this window's upload for the reply's send is (m.send). */
  sending?: { pct: number; error?: string };
  onCancelSend?: () => void;
  /** A new chat holding this one up to this reply, opened in its place. */
  onBranch?: () => void;
  /** The person's message whose reply waits (for its videos or the reply before it): the line under it, and Steer
   * to add its instructions to the reply being written. */
  waiting?: { text: string; onSteer?: () => void };
  /** A reply a usage limit stopped, said only by the bar over the message box (it is not said twice in the chat). */
  quiet?: boolean;
}) {
  const enter = "motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300";
  if (m.role === "note") return <p className={cn("mx-auto max-w-[90%] text-center text-xs text-muted-foreground", enter)}>{m.text}</p>;
  if (m.role === "user" && m.internal)
    return (
      <div className={cn("mx-auto flex w-full max-w-[90%] flex-col items-center gap-1", enter)}>
        <details className="group max-w-full">
          <summary className="mx-auto flex w-fit max-w-full cursor-pointer list-none items-center gap-1.5 rounded-full border border-border/70 bg-muted/50 px-3 py-1 text-xs text-muted-foreground select-none transition-colors hover:bg-muted hover:text-foreground [&::-webkit-details-marker]:hidden">
            <span className="truncate">{internalLabel(m.text)}</span>
            <ChevronDown className="size-3 shrink-0 -rotate-90 transition-transform group-open:rotate-0" aria-hidden />
          </summary>
          {m.text.trim() && (
            <div className="mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs whitespace-pre-wrap text-muted-foreground">
              <LinkedText text={m.text} linkClass="underline underline-offset-2 hover:text-foreground" />
            </div>
          )}
        </details>
        {waiting && (
          <div className="flex items-center gap-1.5">
            <p className="ct-shimmer w-fit text-xs text-muted-foreground">{waiting.text}</p>
            {waiting.onSteer && (
              <button
                type="button"
                onClick={waiting.onSteer}
                className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--tint)] hover:bg-[color-mix(in_srgb,var(--tint)_15%,transparent)]"
                title="Send to the running reply"
              >
                <CornerDownLeft className="size-3" /> Steer
              </button>
            )}
          </div>
        )}
      </div>
    );
  if (m.role === "user")
    return (
      <div data-chat-message="user" className={cn("ml-auto flex max-w-[85%] flex-col items-end gap-1", enter)}>
        {m.task && (
          <Link to={`/settings/automations?task=${encodeURIComponent(m.task.id)}`} className="text-[11px] text-muted-foreground underline-offset-2 hover:underline" title="Open the scheduled task">
            Scheduled task · {m.task.name}
          </Link>
        )}
        {m.quote && (
          <p className="line-clamp-2 border-r-2 border-[color-mix(in_srgb,var(--tint)_50%,transparent)] pr-2 text-right text-xs text-muted-foreground" title={m.quote}>
            «{m.quote}»
          </p>
        )}
        {(!!m.images?.length || !!m.pasted?.length || !!m.files?.length || !!m.folders?.length || !!m.localFiles?.length || !!m.clips?.length || !!m.refs?.length) && (
          <div className="flex flex-wrap justify-end gap-1.5">
            {m.images?.map((im) => (
              <ChatPicture key={im.id} src={pictureSource(im)} name={im.name} />
            ))}
            {m.refs?.map((r) => {
              const Icon = refIcon(r);
              const label = r.kind === "skill" ? `/${r.title}` : r.title;
              return (
                <span key={refKey(r)} className="flex h-8 max-w-full items-center gap-1.5 rounded-lg border bg-muted px-2 text-[11px]" title={r.detail ? `${label} · ${r.detail}` : label}>
                  <Icon className="size-3.5 shrink-0 text-[var(--tint)]" aria-hidden />
                  <span className="truncate">{label}</span>
                </span>
              );
            })}
            {m.files?.map((f) => (
              <span key={f.id} className="flex h-8 max-w-full items-center gap-1.5 rounded-lg border bg-muted px-2 text-[11px]" title={f.name}>
                <Film className="size-3.5 shrink-0 text-[var(--tint)]" aria-hidden />
                <span className="truncate">{f.name}</span>
                {f.uploading && <span className="shrink-0 text-muted-foreground">Uploading</span>}
              </span>
            ))}
            {m.localFiles?.map((p) => (
              <span key={p} className="flex h-8 max-w-full items-center gap-1.5 rounded-lg border bg-muted px-2 text-[11px]" title={p}>
                <Film className="size-3.5 shrink-0 text-[var(--tint)]" aria-hidden />
                <span className="truncate">{folderName(p)}</span>
              </span>
            ))}
            {m.clips?.map((k) => (
              <span key={k.versionId} className="flex h-8 max-w-full items-center gap-1.5 rounded-lg border bg-muted px-2 text-[11px]" title={k.title}>
                <Clapperboard className="size-3.5 shrink-0 text-[var(--tint)]" aria-hidden />
                <span className="truncate">{k.title}</span>
              </span>
            ))}
            {m.folders?.map((p) => (
              <span key={p} className="flex h-8 max-w-full items-center gap-1.5 rounded-lg border bg-muted px-2 text-[11px]" title={p}>
                <Folder className="size-3.5 shrink-0 text-[var(--tint)]" aria-hidden />
                <span className="truncate">{folderName(p)}</span>
              </span>
            ))}
            {m.pasted?.map((name, i) => (
              <span key={i} className="flex h-8 items-center gap-1.5 rounded-lg border bg-muted px-2 text-[11px]">
                <FileText className="size-3.5 shrink-0 text-[var(--tint)]" aria-hidden />
                {name}
              </span>
            ))}
          </div>
        )}
        {(m.text.trim() || !!m.inline?.length) && (
          <div className={cn("rounded-2xl rounded-br-md bg-[var(--tint)] px-3.5 py-2 whitespace-pre-wrap text-white", enter, "motion-safe:slide-in-from-bottom-2 motion-safe:zoom-in-95 motion-safe:origin-bottom-right")}>
            {inlineParts(m.text, m.inline).map((part, i) => typeof part === "string"
              ? <LinkedText key={i} text={part} linkClass="underline decoration-white/50 underline-offset-2 hover:decoration-white" />
              : <SentAttachment key={i} message={m} mark={part} />)}
          </div>
        )}
        {/* which messages took Review comments to the AI: each comment goes once */}
        {(m.notes?.length || m.noComments) && (
          <p className="text-[11px] text-muted-foreground">{m.notes?.length ? `Sent with ${m.notes.length} comment${m.notes.length === 1 ? "" : "s"}` : "Sent without comments"}</p>
        )}
        {waiting && (
          <div className="flex items-center gap-1.5">
            <p className="ct-shimmer w-fit text-xs text-muted-foreground">{waiting.text}</p>
            {waiting.onSteer && (
              <button
                type="button"
                onClick={waiting.onSteer}
                className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--tint)] hover:bg-[color-mix(in_srgb,var(--tint)_15%,transparent)]"
                title="Send to the running reply"
              >
                <CornerDownLeft className="size-3" /> Steer
              </button>
            )}
          </div>
        )}
      </div>
    );
  const steps = m.steps ?? [];
  const working = m.status === "thinking";
  const clock = (
    <p className={cn("w-fit text-xs text-muted-foreground tabular-nums", m.text && "mt-2", !steps.length && !m.text && "ct-shimmer")}>
      Working for <WorkingFor since={m.started ?? m.at} changed={m.progress?.changed ?? (!m.text ? m.started ?? m.at : undefined)} />
      {!!m.progress?.count && <> · Step {m.progress.count}</>}
    </p>
  );
  const outcome = m.progress?.result && (working || m.status === "error" || m.text.endsWith("*Stopped.*"))
    ? <p className="text-xs text-muted-foreground">{m.progress.result}</p> : null;
  // a reply waiting for its videos or its turn hasn't started: its line is under the message it answers
  if (working && !m.text && m.wait && !steps.length && !m.send) return null;
  const needsMacSend = !!m.send && !thisMacBridge();
  if (working && !m.text)
    return (
      <div className="space-y-1">
        {/* a reply waiting for its videos or its turn, or sending a file, isn't working yet: its own line says so */}
        {!m.wait && !(m.send && (sending || needsMacSend)) && clock}
        <Steps steps={steps.map((label) => ({ label }))} working={!m.wait && !(m.send && (sending || needsMacSend))} />
        {outcome}
        <WorkCards work={m.work} hidden={served} />
        <VideoCards media={m.media} />
        <ShownPictures images={m.images} work={m.work} />
        <ApprovalCards approvals={answered(m.approvals)} />
        <ConfirmCards confirms={answered(m.confirms)} onView={onView} />
        <ActionCard action={m.action} />
        {m.send && sending ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className="truncate" title={m.send.path}>
              {sending.error ? `Could not send "${m.send.name}": ${sending.error}` : `Sending to ${m.send.to} · ${sending.pct}%`}
            </span>
            <button type="button" onClick={onCancelSend} className="shrink-0 rounded p-0.5 hover:bg-muted hover:text-foreground" aria-label={`Stop sending ${m.send.name}`} title="Stop sending">
              <X className="size-3" />
            </button>
          </p>
        ) : m.send && needsMacSend ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span title={m.send.path}>
              Open Creator Toolset on your Mac to send {m.send.name || "this file"}, or drop it here.
            </span>
            <button
              type="button"
              onClick={onCancelSend}
              className="shrink-0 rounded-md border px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-muted"
            >
              Cancel
            </button>
          </div>
        ) : (
          m.wait && <p className="ct-shimmer w-fit text-xs text-muted-foreground">{m.wait.text}</p>
        )}
      </div>
    );
  const action = "flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors hover:border-[color-mix(in_srgb,var(--tint)_50%,transparent)] hover:text-[var(--tint)]";
  const again = (onRetry || onResume) && (
    <div className="mt-1.5 flex flex-wrap gap-2">
      {onRetry && <button type="button" onClick={onRetry} className={action} title="Send the last message again">
        <RotateCcw className="size-3.5" /> Retry
      </button>}
      {onResume && <button type="button" onClick={onResume} className={action} title="Check existing work and continue the interrupted request">
        Resume
      </button>}
    </div>
  );
  const errLine = m.error ?? m.text;
  const endedAt = (m.started ?? m.at) + (m.took ?? 0);
  if (m.status === "error" && !errLine)
    return (
      <div className="max-w-[94%]">
        <WorkCards work={m.work} hidden={served} />
        <VideoCards media={m.media} />
        <ShownPictures images={m.images} work={m.work} />
        <ApprovalCards approvals={answered(m.approvals)} />
        <ConfirmCards confirms={answered(m.confirms)} onView={onView} />
        <ErrorBox text="Reply failed" at={endedAt} providerReply={!!m.ai} className={enter} />
        {again}
      </div>
    );
  // Live progress follows the latest text. Keep the step list open when it moves above the finished answer.
  const progress = (
    <Fragment key="progress">
      {working && clock}
      <Steps steps={steps.map((label) => ({ label }))} working={working} took={m.took} />
      {outcome}
    </Fragment>
  );
  return (
    <div className={cn("group/msg max-w-[94%] leading-relaxed", enter, "motion-safe:slide-in-from-bottom-1")}>
      {!working && progress}
      <WorkCards work={m.work} hidden={served} />
      <VideoCards media={m.media} />
      <ShownPictures images={m.images} work={m.work} />
      {/* a used-up plan is a wait, said by a card (the newest only in the bar over the message box: quiet); a real failure is boxed */}
      {m.status === "error" ? (
        <>
          {m.error && m.text.trim() && (
            <div data-cite>
              <ReplyText text={m.text} />
            </div>
          )}
          <ApprovalCards approvals={answered(m.approvals)} />
          <ConfirmCards confirms={answered(m.confirms)} onView={onView} />
          {quiet ? null : m.limit || isLimitLine(errLine) ? (
            <div className={cn(m.error && m.text.trim() && "mt-2")}>
              <LimitNotice said={errLine} until={m.limit?.until} />
            </div>
          ) : (
            <ErrorBox
              text={errLine}
              at={endedAt}
              providerReply={!!m.ai}
              className={cn(m.error && m.text.trim() && "mt-2")}
            />
          )}
        </>
      ) : (
        <>
          {/* a provider's limit notice kept as a reply, from before such notices became limits */}
          {isLimitNotice(m.text) ? (
            <LimitNotice said={m.text} until={limitResetAt(m.text, m.at)} />
          ) : (
            <div data-cite>
              <ReplyText text={m.text} />
            </div>
          )}
          {/* the questions waiting for a press come under the words, as the reply says ("the card below"): the words
              written meanwhile go above them, and the list keeps to its end, so a card stays where it is pressed */}
          <ApprovalCards approvals={answered(m.approvals)} />
          <ConfirmCards confirms={answered(m.confirms)} onView={onView} />
        </>
      )}
      <ActionCard action={m.action} />
      {working && progress}
      {m.text.endsWith("*Stopped.*") && !!steps.length && !m.work?.length && (
        <p className="mt-1 text-xs text-muted-foreground">The reply stopped. Work started separately may still be running.</p>
      )}
      {again}
      {onFolder && (
        <button
          type="button"
          onClick={onFolder}
          title={m.folderAsk!.why}
          className="mt-2 flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors hover:border-[color-mix(in_srgb,var(--tint)_50%,transparent)] hover:text-[var(--tint)] motion-safe:animate-in motion-safe:fade-in"
        >
          <Folder className="size-3.5" aria-hidden /> Choose a folder
        </button>
      )}
      {onChoose && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {m.choices!.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => onChoose(c)}
              className="rounded-full border px-3 py-1 text-xs font-medium transition-colors hover:border-[color-mix(in_srgb,var(--tint)_50%,transparent)] hover:text-[var(--tint)] motion-safe:animate-in motion-safe:fade-in"
            >
              {c}
            </button>
          ))}
        </div>
      )}
      <MessageMeta className="-ml-1 mt-1" text={working ? undefined : m.text} at={working ? undefined : (m.started ?? m.at) + (m.took ?? 0)} onBranch={working ? undefined : onBranch} />
    </div>
  );
}

/**
 * Under a reply, while the pointer is on it (always on a touch screen): copy it, a new chat from here, and when it was
 * said. The row keeps its height while the reply is written, so nothing moves when it ends. The person's own messages
 * have none: they wrote them.
 */
function MessageMeta({ text, at, onBranch, className }: { text?: string; at?: number; onBranch?: () => void; className?: string }) {
  return (
    <div
      className={cn(
        "flex h-6 items-center gap-2 text-xs text-muted-foreground tabular-nums opacity-0 transition-opacity duration-200 group-hover/msg:opacity-100 has-[:focus-visible]:opacity-100 [@media(hover:none)]:opacity-100 [&_svg]:size-3",
        className,
      )}
    >
      {text && <CopyButton className={`${metaBtn} [&_svg]:size-3.5`} text={() => text} title="Copy" />}
      {onBranch && (
        <button type="button" className={metaBtn} onClick={onBranch} aria-label="New chat from here" title="New chat from here">
          <GitFork />
        </button>
      )}
      {at !== undefined && <span title={new Date(at).toLocaleString([], { dateStyle: "full", timeStyle: "short" })}>{whenSaid(at)}</span>}
    </div>
  );
}
const metaBtn = "flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-muted hover:text-foreground";



function Dots() {
  return (
    <span className="flex h-6 items-center gap-1 motion-safe:animate-in motion-safe:fade-in" role="status" aria-label="Loading">
      {[0, 1, 2].map((i) => (
        <span key={i} className="size-1.5 rounded-full bg-muted-foreground/70 motion-safe:animate-[ct-dot_1.2s_ease-in-out_infinite]" style={{ animationDelay: `${i * 0.15}s` }} />
      ))}
    </span>
  );
}

/** A message's picture, opened big on a click; one emptied in Settings → Storage shows as removed and opens nothing. */
