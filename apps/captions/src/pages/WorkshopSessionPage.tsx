import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { createDesign, listDesigns } from "@/lib/designs";
import { Eye, Loader2, Users, X } from "lucide-react";
import { AppBar } from "@/components/AppBar";
import { WorkshopShareView } from "@/pages/WorkshopSharePage";
import { ProjectSwitcher } from "@/components/workspace/ProjectSwitcher";
import { AuditButton } from "@/components/workshop/AuditButton";
import { AuditModal } from "@/components/workshop/AuditModal";
import { ChatPane } from "@/components/workshop/ChatPane";
import { PersonaBuilder } from "@/components/workshop/PersonaBuilder";
import { DocShapeRules, DocView, type DocSettingsPatch } from "@/components/workshop/ComposerBar";
import { DocumentEditor } from "@/components/workshop/DocumentEditor";
import { DocumentTabs } from "@/components/workshop/DocumentTabs";
import { ExportMarkdown } from "@/components/workshop/ExportMarkdown";
import { SessionPosted, SessionStatusSelect } from "@/components/workshop/SessionStatusSelect";
import { AddFinalButton } from "@/components/workshop/AddFinalDialog";
import { DeskControls, WorkshopDesk } from "@/components/workshop/WorkshopDesk";
import { SelectedSourcesStrip } from "@/components/workshop/SelectedSourcesStrip";
import { SelectionToContext } from "@/components/workshop/SelectionToContext";
import { SourceReader } from "@/components/workshop/SourceReader";
import { SourceResultCard } from "@/components/workshop/SourceResultCard";
import { SourceSearch, type BrowseOrder } from "@/components/workshop/SourceSearch";
import { workshopUsesByPost } from "@/components/instagram/PostCard";
import { canChange, canUse, useMe } from "@/lib/auth";
import { itemActionsFor } from "@/lib/plugin";
import { webPlugins } from "@/plugins.gen";
import { accountPathFor, addAccount, analyzerHome, findPosts, getPost, ingestPosts, recipeFromPreset, isOwnPost, listAccounts, listPosts, mediaUrl, mineAccount, patchPostResearch, thumbUrl, type FindHit, type FindResult, type InstagramAccount, type InstagramPost, type PostKind, type SavedFor } from "@/lib/instagram";
import {
  MAX_SESSION_SOURCES,
  WORKSHOP_HOME,
  ANOTHER_POST_DESCRIPTION,
  WRITE_POST_DESCRIPTION,
  applyAuditFixes,
  createDocument,
  deleteChatMessage,
  deleteDocument,
  restoreDocument,
  getVersion,
  getSession,
  AVAILABILITY_LIVE,
  getWorkshopAvailability,
  isStockDocTitle,
  KIND_STOCK_TITLE,
  docTabLabel,
  listChat,
  listDocuments,
  listFrameworks,
  listProjects,
  listRules,
  listFinalsForDoc,
  describeDocVersions,
  listSessions,
  moveId,
  patchDocument,
  generateCarouselLayouts,
  patchSession,
  respondProposal,
  revertDocument,
  listCaptionTakes,
  restoreCaptionTake,
  keepDocument,
  readComposerContext,
  saveComposerContext,
  sendTurn,
  stopTurn,
  startAudit,
  startReview,
  lineOptions,
  askAbout,
  type ChatMessage,
  type TurnInput,
  type AuditDepth,
  type Persona,
  type ContextSnippet,
  type PieceQuote,
  usageTally,
  tokensLabel,
  type DocKind,
  type SessionPatch,
  postingsOfSession,
  type SessionRecord,
  type SessionRow,
  type SessionStatus,
  type DocumentBase,
  type WorkshopDocument,
  type WorkshopFramework,
  type WorkshopProject,
  type WorkshopRule,
  readScope,
  saveScope,
  keepSession,
  sessionKeys,
  type ChangeScope,
  sessionStatusLabel,
  sessionStatusOf,
  statusSteps,
} from "@/lib/workshop";
import { exportFilename } from "@/lib/workshop-markdown";
import { enterFocus, useDeskLayout, visibleIslands } from "@/lib/workshop-desk";
import { createPieceSaveQueue, type PieceSaveQueue } from "@/lib/workshop-save-queue";
import { useChatShown } from "@/lib/chat-mode";
import { mineIndex } from "@/lib/mine";
import { SharePopover } from "@/components/workshop/SharePopover";
import { SavedSlides } from "@/components/workshop/SavedSlides";
import { SessionFinals } from "@/components/workshop/SessionFinals";
import { Notice } from "@/components/workshop/Notice";
import { CitePopover } from "@/components/workshop/SelectionPill";
import { WorkshopSidebar } from "@/components/workshop/WorkshopSidebar";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import InstagramAccountPage from "@/pages/InstagramAccountPage";
import { markSeen, patchSummary, refreshSummaries } from "@/lib/workshop-summary";
import { undoable } from "@/lib/undo";
import { useCachedList, useCachedLoad } from "@/lib/local-cache";
import { useWorkspace } from "@/lib/workspace";

type BlockEdit = { id?: string; text: string };
const MAX_PINNED = 12;
const rest0 = (docs: WorkshopDocument[], docId: string) => docs.filter((d) => d.id !== docId);

/** First working document to show: the newest non-notes one, else notes. */
const pickActive = (docs: WorkshopDocument[], cur: string | null) =>
  cur && docs.some((d) => d.id === cur) ? cur : (docs.find((d) => d.kind !== "notes") ?? docs[0])?.id ?? null;

/** A quiet block in the size a real element takes: the page's shape shows before its data lands (no spinner, no text). */
function Ghost({ className }: { className: string }) {
  return <span aria-hidden className={`block shrink-0 rounded-md bg-muted/50 ${className}`} />;
}

export default function WorkshopSessionPage() {
  const { sessionId = "" } = useParams();
  const me = useMe();
  // Read on this app: the page shows the project and changes nothing (the server refuses those requests too)
  const readOnly = !canChange(me, "workshop");
  // buttons a plug-in puts on a session (itemActions.session in its web.tsx), gated per account
  const sessionActions = useMemo(() => itemActionsFor(me, webPlugins, "session"), [me]);
  const allowed = canUse(me, "workshop");
  const selectProject = useWorkspace((s) => s.select);

  // The session, its pieces and its chat are saved copies (lib/local-cache): one opened or warmed before paints at once,
  // and each stays live (a change elsewhere refetches it; this tab's own writes don't). Until a copy exists the page
  // paints its layout with placeholders.
  const keys = sessionKeys(sessionId);
  const on = allowed && !!sessionId;
  const sessionLoad = useCachedLoad<SessionRecord>(on ? keys.session : null, () => getSession(sessionId), keys.live);
  const docsLoad = useCachedLoad<WorkshopDocument[]>(on ? keys.docs : null, () => listDocuments(sessionId), keys.live);
  const chatLoad = useCachedLoad<ChatMessage[]>(on ? keys.chat : null, () => listChat(sessionId), keys.live);
  const session = sessionLoad.data;
  const setSession = sessionLoad.set;
  // a failed refresh keeps the saved copy on screen (offline, a restart); without one the error shows
  const pageError = !session && sessionLoad.error ? sessionLoad.error : null;
  // what was saved when this session opened: until a fetch replaces it the piece is not editable (it may be behind)
  const opened = useRef({ id: sessionId, docs: docsLoad.data, chat: chatLoad.data });
  if (opened.current.id !== sessionId) opened.current = { id: sessionId, docs: docsLoad.data, chat: chatLoad.data };
  const fresh = docsLoad.data !== null && docsLoad.data !== opened.current.docs;
  const chatFresh = chatLoad.data !== null && chatLoad.data !== opened.current.chat;
  useEffect(() => keepSession(me?.username, sessionId), [me?.username, sessionId]);
  const [title, setTitle] = useState(session?.title ?? "");
  // the title field follows the saved name (a rename elsewhere) until you type in it
  const titleDirty = useRef(false);
  useEffect(() => {
    if (!titleDirty.current) setTitle(session?.title ?? "");
  }, [sessionId, session?.title]);
  const [error, setError] = useState<string | null>(null);

  // ---- the desk: documents and the conversation
  // A piece being typed in keeps the copy it showed until its save lands (`held`): a refetch caused elsewhere never
  // moves the text under the cursor.
  const held = useRef(new Map<string, WorkshopDocument>());
  // What the next save of a piece was typed on, sent with it so the server keeps what a turn wrote meanwhile: the
  // copy it showed, or the last save itself while newer typing kept that save's answer off the screen.
  const based = useRef(new Map<string, DocumentBase>());
  const saveQueues = useRef(new Map<string, PieceSaveQueue<DocumentBase>>());
  const queueFor = useCallback((sid: string) => {
    let q = saveQueues.current.get(sid);
    if (!q) {
      q = createPieceSaveQueue<DocumentBase>();
      saveQueues.current.set(sid, q);
    }
    return q;
  }, []);
  // `held` changes only with a docs write, which changes the data
  const setDocsData = docsLoad.set;
  const docs = useMemo(() => (docsLoad.data ?? []).map((d) => held.current.get(d.id) ?? d), [docsLoad.data]);
  const setDocs = useCallback(
    (next: WorkshopDocument[] | ((prev: WorkshopDocument[]) => WorkshopDocument[])) => setDocsData((prev) => (typeof next === "function" ? next(prev ?? []) : next)),
    [setDocsData],
  );
  // the pieces are known: saved, or fetched (an empty list is an answer too); until then the tabs and the body show placeholders
  const docsKnown = docsLoad.data !== null;
  // ?doc= opens on that piece (a Convert to copy opens on the piece being written)
  const [searchParams] = useSearchParams();
  const [activeDocId, setActiveDocId] = useState<string | null>(() => searchParams.get("doc") ?? pickActive(docs, null));
  // and follows it: a link to another piece of the session that is open shows that piece, once the list has it
  const linkedDoc = searchParams.get("doc");
  const linkedHere = docs.some((d) => d.id === linkedDoc);
  useEffect(() => {
    if (linkedDoc && linkedHere) setActiveDocId(linkedDoc);
  }, [linkedDoc, linkedHere]);
  const [closed, setClosed] = useState<Array<{ doc: WorkshopDocument; index: number }>>([]);
  const setChatData = chatLoad.set;
  const messages = useMemo(() => chatLoad.data ?? [], [chatLoad.data]);
  const setMessages = useCallback(
    (next: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => setChatData((prev) => (typeof next === "function" ? next(prev ?? []) : next)),
    [setChatData],
  );
  // A sidebar click keeps this page mounted: the piece shown and the closed tabs belong to the session.
  const [shownFor, setShownFor] = useState(sessionId);
  if (shownFor !== sessionId) {
    setShownFor(sessionId);
    setActiveDocId(pickActive(docs, null));
    setClosed([]);
  }
  // the piece shown: the one picked while it exists, else the first working one
  useEffect(() => {
    if (docsKnown) setActiveDocId((cur) => pickActive(docs, cur));
  }, [docsKnown, docs]);
  // The composer's context survives a reload (per session); send() clears it once the turn is accepted.
  const draftKey = `workshop-draft:${sessionId}`;
  const [savedContext] = useState(() => readComposerContext(`${draftKey}:ctx`));
  const [pinned, setPinned] = useState<ContextSnippet[]>(() => savedContext.pinned?.slice(0, MAX_PINNED) ?? []);
  /** Deep research runs before the next message is answered; off again after each send. */
  const [deep, setDeep] = useState(() => savedContext.deep === true);
  /** "My words only": the AI builds from what you said and the page marks anything else. Stays on until switched off. */
  const [wordsOnly, setWordsOnly] = useState(() => savedContext.mine === true);
  // the slider: how much a message may change the piece, kept where the author leaves it
  const [scope, setScopeState] = useState<ChangeScope | undefined>(readScope);
  const setScope = (v: ChangeScope | undefined) => {
    setScopeState(v);
    saveScope(v);
  };
  /** Words of the piece you selected and commented on; they go with your next message. */
  const [quotes, setQuotes] = useState<PieceQuote[]>(() => (savedContext.quotes?.slice(0, 20) ?? []).map((q, i) => (q.id ? q : { ...q, id: `q${Date.now()}-${i}` })));
  // Cite: the comment box opens where you clicked; Save adds the chip (or changes its comment)
  const [citing, setCiting] = useState<{ quote: PieceQuote; at: { x: number; y: number }; editing?: boolean } | null>(null);
  const withId = (q: PieceQuote) => (q.id ? q : { ...q, id: `q${Date.now()}-${Math.random().toString(36).slice(2, 7)}` });
  const cite = (quote: PieceQuote, at?: { x: number; y: number }) => (at ? setCiting({ quote: withId(quote), at }) : setQuotes((qs) => (qs.some((x) => x.id === quote.id) ? qs : [...qs, withId(quote)])));
  const saveCite = (comment: string) => {
    if (!citing) return;
    const quote = { ...citing.quote, comment: comment || undefined };
    setQuotes((qs) => (citing.editing ? qs.map((q) => (q.id === quote.id ? quote : q)) : [...qs, quote]));
    setCiting(null);
  };
  useEffect(() => {
    saveComposerContext(`${draftKey}:ctx`, { pinned, quotes, deep, mine: wordsOnly });
  }, [draftKey, pinned, quotes, deep, wordsOnly]);
  const [docSaving, setDocSaving] = useState(false);
  // the piece being reverted: locked, and its edits are dropped until the revert lands
  const [revertingDoc, setRevertingDoc] = useState<string | null>(null);
  const [docPreview, setDocPreview] = useState(false);
  const [visualize, setVisualize] = useState(false);
  // "Not mine": mark the AI's words you never said in this session (kept per browser)
  const [notMine, setNotMine] = useState(() => localStorage.getItem("workshop.notMine") === "1");
  const toggleNotMine = () =>
    setNotMine((v) => {
      localStorage.setItem("workshop.notMine", v ? "0" : "1");
      return !v;
    });
  // The running Claude tally instead of a line under every answer: this session live, plus the project's other sessions.
  const usageHint = useMemo(() => {
    const here = usageTally(messages);
    const elsewhere = session?.projectUsageElsewhere;
    if (!here.turns && !elsewhere?.turns) return "";
    const session$ = `Project $${here.costUsd.toFixed(2)} (${tokensLabel(here.tokens)} tokens)`;
    if (!elsewhere?.turns) return `${session$} API-equivalent`;
    return `${session$} · Workspace $${(here.costUsd + elsewhere.costUsd).toFixed(2)} (${tokensLabel(here.tokens + elsewhere.tokens)}, ${elsewhere.sessions + 1} projects) API-equivalent`;
  }, [messages, session?.projectUsageElsewhere]);
  const mineSet = useMemo(
    () =>
      notMine
        ? mineIndex([...messages.filter((m) => m.role === "user").map((m) => m.text), ...docs.flatMap((d) => d.blocks.filter((b) => b.author === "user").map((b) => b.text))])
        : null,
    [notMine, messages, docs],
  );
  const activeSessionId = useRef(sessionId);
  activeSessionId.current = sessionId;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const blockTimer = useRef<number | null>(null);
  const retryTimers = useRef(new Map<string, number>());
  const pendingBlocks = useRef(new Map<string, { sessionId: string; docId: string; blocks: BlockEdit[]; caption: string; pinned: string; hooks?: BlockEdit[]; attempt?: number }>());
  const docEpoch = useRef(new Map<string, number>());
  const bumpDocEpoch = useCallback((docId: string) => {
    docEpoch.current.set(docId, (docEpoch.current.get(docId) ?? 0) + 1);
  }, []);

  // ---- the library on the right
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<PostKind | "">("");
  const [results, setResults] = useState<FindResult | null>(null);
  const [searching, setSearching] = useState(false);
  /** The whole library, shown until a search narrows it. */
  const [library, setLibrary] = useState<InstagramPost[] | null>(null);
  // A post opens in a preview over the piece and the chat, from Browse or from the session's own strip; ←/→ step through the list it came from.
  const [peek, setPeek] = useState<InstagramPost | null>(null);
  const [peekInSession, setPeekInSession] = useState(false);
  const openPeek = (post: InstagramPost, inSession = false) => {
    setPeekInSession(inSession);
    setPeek(post);
  };
  const [readerSlide, setReaderSlide] = useState<{ postId: string; index: number } | null>(null);

  const pid = useWorkspace((s) => s.currentProjectId) ?? "";
  const { items: projects } = useCachedList<WorkshopProject>(allowed ? "workshop/projects" : null, listProjects);
  const { items: accounts } = useCachedList<InstagramAccount>(allowed ? "instagram/accounts?all" : null, () => listAccounts("", { projectId: null }));
  const [mineOnly, setMineOnly] = useState(false);
  // Browse: your own posts only under My account, posts other sessions use hidden unless asked for,
  // and the library by date, newest or oldest first (both remembered)
  const [showElsewhere, setShowElsewhere] = useState(() => localStorage.getItem("workshop:browse-elsewhere") === "1");
  const [order, setOrder] = useState<BrowseOrder>(() => {
    const saved = localStorage.getItem("workshop:browse-order");
    return saved === "newest" || saved === "oldest" ? saved : "recent";
  });
  useEffect(() => {
    localStorage.setItem("workshop:browse-elsewhere", showElsewhere ? "1" : "0");
    localStorage.setItem("workshop:browse-order", order);
  }, [showElsewhere, order]);
  const [formatOnly, setFormatOnly] = useState(false);
  // the same keys as the Workshop list and the warm-up (lib/warm-cache)
  const { items: sessions } = useCachedList<SessionRow>(allowed ? `workshop/sessions?p=${pid}` : null, listSessions);
  const { items: frameworks } = useCachedList<WorkshopFramework>(allowed ? "workshop/frameworks" : null, listFrameworks);
  const { items: rules } = useCachedList<WorkshopRule>(allowed ? "workshop/rules" : null, listRules);
  // the availability saved on this device decides the banners from the first frame; asked again when the window is
  // focused (a Mac that was off a moment ago is back: that is not a change the server announces)
  const avail = useCachedLoad(allowed ? "workshop/availability" : null, getWorkshopAvailability, AVAILABILITY_LIVE);
  const aiAvailable = avail.data?.ai ?? true;
  const researchAvailable = avail.data?.research ?? false;
  const macOff = avail.data?.mac === false;
  const refreshAvail = avail.refresh;
  useEffect(() => {
    const check = () => void refreshAvail().catch(() => {});
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [refreshAvail]);
  const [savedDesk, setDesk] = useDeskLayout();
  // in chat mode the page shows only the piece: the chats beside it are the conversation, and the other sessions are a
  // click away in the Workshop. The saved layout is left as it was for when chat mode ends.
  const chatMode = useChatShown();
  const desk = chatMode ? enterFocus(savedDesk, "writing") : savedDesk;
  const [auditMessageId, setAuditMessageId] = useState<string | null>(null);
  const [personasOpen, setPersonasOpen] = useState(false);
  // the session's workspace holds the personas "Read as a follower" reads with
  const personas = useWorkspace((s) => s.projects.find((p) => p.id === session?.projectId)?.personas);
  const auditThinking = useRef(new Set<string>());

  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  // a session opens in its own project (its search box too)
  useEffect(() => {
    if (!session) return;
    setQuery((q) => q || session.query);
    if (session.projectId && useWorkspace.getState().currentProjectId !== session.projectId) void selectProject(session.projectId).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per session opened
  }, [session?.id]);

  useEffect(() => {
    setDocPreview(false);
    setVisualize(false);
  }, [activeDocId]);

  // ⌘A selects the whole page, and the browser keeps a selection when the click
  // lands on a button or inside the selected text (it reads as a drag): any plain
  // click lets go of it. Shift-click still extends; "Add to AI context" prevents it.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.detail > 1 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) sel.removeAllRanges();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);


  // ---- the running reply's words, pushed as they arrive (its saves refetch the chat and the pieces: lib/local-cache).
  // A saved copy's "thinking" from an earlier visit counts once the chat is fetched again.
  const liveId = chatFresh ? messages.find((m) => m.status === "thinking")?.id : undefined;
  const [streamed, setStreamed] = useState<{ id: string; text: string } | null>(null);
  useEffect(() => {
    if (!liveId || !sessionId) return;
    const es = new EventSource(`/api/workshop/sessions/${sessionId}/chat/${liveId}/live`);
    es.onmessage = (e) => {
      try {
        setStreamed({ id: liveId, text: (JSON.parse(e.data) as { text: string }).text });
      } catch {
        // a broken event: the chat's refetch still brings the text
      }
    };
    es.addEventListener("end", () => es.close());
    return () => es.close();
  }, [liveId, sessionId]);
  const shownMessages = useMemo(
    () => (streamed ? messages.map((m) => (m.id === streamed.id && m.status === "thinking" && streamed.text.length > m.text.length ? { ...m, text: streamed.text } : m)) : messages),
    [messages, streamed],
  );

  const thinking = !!liveId;
  // A rename from the sidebar (double-click a session) lands in the title field too.
  useEffect(() => {
    const on = (e: Event) => {
      const { id, title: t } = (e as CustomEvent<{ id: string; title: string }>).detail;
      if (id !== sessionId) return;
      setTitle(t);
      setSession((s) => (s ? { ...s, title: t } : s));
    };
    window.addEventListener("workshop:renamed", on);
    return () => window.removeEventListener("workshop:renamed", on);
  }, [sessionId, setSession]);

  // The tab's title and the sidebar's dots come from the session summary (WorkshopSidebar). Looking at a finished
  // reply here marks it seen, so its dot goes everywhere.
  const latestReply = [...messages].reverse().find((m) => m.role === "assistant");
  useEffect(() => {
    if (!sessionId || readOnly || !latestReply || latestReply.status === "thinking") return;
    const look = () => document.visibilityState === "visible" && markSeen(sessionId, latestReply.id);
    look();
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", look);
    return () => {
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("focus", look);
    };
  }, [sessionId, latestReply?.id, latestReply?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  // A reply this window asked for that fails while the Chat panel is hidden (beside the assistant, Writing only)
  // shows its error on the page, or a button like Rewrite looks like it did nothing.
  const sentReplies = useRef(new Set<string>());
  const chatHidden = !visibleIslands(desk).includes("cowork");
  useEffect(() => {
    for (const m of messages) {
      if (!sentReplies.current.has(m.id) || m.status === "thinking") continue;
      sentReplies.current.delete(m.id);
      if (m.status === "error" && chatHidden) setError(m.text || "Could not write the reply");
    }
  }, [messages, chatHidden]);
  // a turn that made a new piece opens it when it ends
  const running = useRef<string | null>(null);
  useEffect(() => {
    if (liveId) {
      running.current = liveId;
      return;
    }
    const ended = running.current ? messages.find((m) => m.id === running.current) : undefined;
    running.current = null;
    if (ended?.edits?.created) setActiveDocId(ended.edits.docId);
  }, [liveId, messages]);

  useEffect(() => {
    for (const m of messages) {
      if (m.status === "thinking" && m.audit) auditThinking.current.add(m.id);
      if (m.status === "done" && m.audit?.result && auditThinking.current.has(m.id)) {
        auditThinking.current.delete(m.id);
        setAuditMessageId(m.id);
      }
    }
  }, [messages]);

  const clearDocPending = useCallback((docId: string) => {
    bumpDocEpoch(docId);
    const rt = retryTimers.current.get(docId);
    if (rt !== undefined) {
      window.clearTimeout(rt);
      retryTimers.current.delete(docId);
    }
    pendingBlocks.current.delete(docId);
    held.current.delete(docId);
    based.current.delete(docId);
  }, [bumpDocEpoch]);

  // ---- block edits: 700 ms debounce, flushed before a turn and when leaving
  // Resolves true once the server has the edits. A failed save puts the words back and retries a few times, quietly.
  const flushBlocks = useCallback((onlyDocId?: string): Promise<boolean> => {
    if (!sessionId) return Promise.resolve(true);
    const entries =
      onlyDocId !== undefined
        ? pendingBlocks.current.has(onlyDocId)
          ? [[onlyDocId, pendingBlocks.current.get(onlyDocId)!] as const]
          : []
        : [...pendingBlocks.current.entries()];
    if (!entries.length) return saveQueues.current.get(sessionId)?.whenIdle(onlyDocId) ?? Promise.resolve(true);
    const toFlush: Array<{ sessionId: string; docId: string; blocks: BlockEdit[]; caption: string; pinned: string; hooks?: BlockEdit[]; attempt?: number }> = [];
    for (const [id, p] of entries) {
      pendingBlocks.current.delete(id);
      const rt = retryTimers.current.get(id);
      if (rt !== undefined) {
        window.clearTimeout(rt);
        retryTimers.current.delete(id);
      }
      if (p.sessionId === sessionId) toFlush.push(p);
    }
    if (onlyDocId === undefined && blockTimer.current) {
      window.clearTimeout(blockTimer.current);
      blockTimer.current = null;
    }
    if (!toFlush.length) return saveQueues.current.get(sessionId)?.whenIdle(onlyDocId) ?? Promise.resolve(true);
    const promises = toFlush.map((p) => {
      const targetSession = p.sessionId;
      const attempt = p.attempt ?? 0;
      const epoch = docEpoch.current.get(p.docId) ?? 0;
      if (mounted.current && activeSessionId.current === targetSession) setDocSaving(true);
      const queue = queueFor(targetSession);
      const shown = held.current.get(p.docId);
      const initialBase: DocumentBase | undefined =
        based.current.get(p.docId) ??
        (shown && {
          blocks: shown.blocks.map((b) => ({ id: b.id, text: b.text })),
          caption: shown.caption?.text ?? "",
          pinned: shown.pinned?.text ?? "",
          ...(shown.kind === "reel" ? { hooks: (shown.hooks ?? []).map((h) => ({ id: h.id, text: h.text })) } : {}),
        });
      return queue
        .enqueue(
          p.docId,
          (queuedBase, advanceBase) => {
            if ((docEpoch.current.get(p.docId) ?? 0) !== epoch) return Promise.resolve(true);
            const liveShown = activeSessionId.current === targetSession ? held.current.get(p.docId) : undefined;
            const base: DocumentBase | undefined =
              queuedBase ??
              (activeSessionId.current === targetSession ? based.current.get(p.docId) : undefined) ??
              (liveShown && {
                blocks: liveShown.blocks.map((b) => ({ id: b.id, text: b.text })),
                caption: liveShown.caption?.text ?? "",
                pinned: liveShown.pinned?.text ?? "",
                ...(liveShown.kind === "reel" ? { hooks: (liveShown.hooks ?? []).map((h) => ({ id: h.id, text: h.text })) } : {}),
              }) ??
              initialBase;
            return patchDocument(targetSession, p.docId, {
              blocks: p.blocks,
              caption: p.caption,
              pinned: p.pinned,
              ...(p.hooks !== undefined ? { hooks: p.hooks } : {}),
              ...(base ? { base } : {}),
            })
              .then((doc) => {
                if ((docEpoch.current.get(p.docId) ?? 0) !== epoch) return true;
                const nextBase: DocumentBase = {
                  blocks: p.blocks,
                  caption: p.caption,
                  pinned: p.pinned,
                  ...(p.hooks !== undefined ? { hooks: p.hooks } : {}),
                };
                advanceBase(nextBase);
                if (!mounted.current || activeSessionId.current !== targetSession) return true;
                // the saved copy takes the server's; the piece on screen lets go of its own once no newer edit is waiting
                const hasMore =
                  pendingBlocks.current.get(doc.id)?.sessionId === targetSession ||
                  queue.pendingCount(doc.id) > 1;
                if (!hasMore) {
                  held.current.delete(doc.id);
                  based.current.delete(doc.id);
                } else {
                  based.current.set(doc.id, nextBase);
                }
                setDocs((ds) => ds.map((d) => (d.id === doc.id ? doc : d)));
                return true;
              })
              .catch((e) => {
                if ((docEpoch.current.get(p.docId) ?? 0) !== epoch) return true;
                if (!mounted.current || activeSessionId.current !== targetSession) return false;
                setError(e instanceof Error ? e.message : String(e));
                const hasMore =
                  pendingBlocks.current.get(p.docId)?.sessionId === targetSession ||
                  queue.pendingCount(p.docId) > 1;
                if (!hasMore) {
                  pendingBlocks.current.set(p.docId, { ...p, attempt: attempt + 1 });
                  if (attempt < 3) {
                    const prevTimer = retryTimers.current.get(p.docId);
                    if (prevTimer !== undefined) window.clearTimeout(prevTimer);
                    retryTimers.current.set(
                      p.docId,
                      window.setTimeout(() => {
                        retryTimers.current.delete(p.docId);
                        if (!mounted.current || activeSessionId.current !== targetSession) return;
                        void flushBlocks(p.docId);
                      }, 5000),
                    );
                  }
                }
                return false;
              });
          },
          initialBase,
        )
        .finally(() => {
          if (queue.totalPending() === 0 && activeSessionId.current !== targetSession) {
            saveQueues.current.delete(targetSession);
          }
          if (mounted.current && activeSessionId.current === targetSession && queue.totalPending() === 0) {
            setDocSaving(false);
          }
        });
    });
    if (onlyDocId !== undefined) return promises[0] ?? Promise.resolve(true);
    const idle = saveQueues.current.get(sessionId)?.whenIdle() ?? Promise.resolve(true);
    return Promise.all([Promise.all(promises), idle]).then(([res, idleOk]) => res.every(Boolean) && idleOk);
  }, [queueFor, sessionId, setDocs]);

  const onBlocks = (docId: string, blocks: BlockEdit[], companions: { caption: string; pinned: string; hooks?: BlockEdit[] }) => {
    if (docId === revertingDoc) return;
    for (const [otherId, other] of pendingBlocks.current) {
      if (other.sessionId !== sessionId) pendingBlocks.current.delete(otherId);
      else if (otherId !== docId && !other.attempt) void flushBlocks(otherId);
    }
    const rt = retryTimers.current.get(docId);
    if (rt !== undefined) {
      window.clearTimeout(rt);
      retryTimers.current.delete(docId);
    }
    const shown = docs.find((d) => d.id === docId);
    if (shown && !held.current.has(docId)) held.current.set(docId, shown);
    pendingBlocks.current.set(docId, { sessionId, docId, blocks, ...companions });
    if (blockTimer.current) window.clearTimeout(blockTimer.current);
    blockTimer.current = window.setTimeout(() => {
      blockTimer.current = null;
      void flushBlocks(docId);
    }, 700);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") void flushBlocks();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flushBlocks]);

  useEffect(() => {
    const onLeave = () => void flushBlocks();
    window.addEventListener("beforeunload", onLeave);
    return () => {
      window.removeEventListener("beforeunload", onLeave);
      if (blockTimer.current) {
        window.clearTimeout(blockTimer.current);
        blockTimer.current = null;
      }
      for (const t of retryTimers.current.values()) window.clearTimeout(t);
      retryTimers.current.clear();
      void flushBlocks();
    };
  }, [flushBlocks]);

  useEffect(() => {
    setDocSaving((saveQueues.current.get(sessionId)?.totalPending() ?? 0) > 0);
    return () => {
      for (const t of retryTimers.current.values()) window.clearTimeout(t);
      retryTimers.current.clear();
      for (const [id, p] of pendingBlocks.current) {
        if (p.sessionId === sessionId) pendingBlocks.current.delete(id);
      }
      for (const [sid, q] of saveQueues.current) {
        if (q.totalPending() === 0) saveQueues.current.delete(sid);
      }
      held.current.clear();
      based.current.clear();
    };
  }, [sessionId]);

  // ---- documents
  const activeDoc = docs.find((d) => d.id === activeDocId) ?? null;
  const navigate = useNavigate();
  const canCreateDesign = canChange(me, "design");
  const canViewDesign = canUse(me, "design");
  const [existingDesign, setExistingDesign] = useState<{ docId: string; id: string } | null>(null);
  useEffect(() => {
    if (!sessionId || !activeDoc || activeDoc.kind !== "carousel" || !canViewDesign || (canCreateDesign && !docPreview)) {
      setExistingDesign(null);
      return;
    }
    let live = true;
    listDesigns({ session: sessionId, doc: activeDoc.id }).then(
      (have) => live && setExistingDesign(have[0] ? { docId: activeDoc.id, id: have[0].id } : null),
      () => live && setExistingDesign(null),
    );
    return () => {
      live = false;
    };
  }, [sessionId, activeDoc?.id, activeDoc?.kind, canViewDesign, canCreateDesign, docPreview]);
  const existingDesignId = activeDoc && existingDesign?.docId === activeDoc.id ? existingDesign.id : null;
  /** The carousel's design: the one this piece has, or a new one (a page a slide, portrait) to start from. */
  const openDesign = async () => {
    if (!activeDoc) return;
    try {
      const have = await listDesigns({ session: sessionId, doc: activeDoc.id });
      if (have[0]) {
        navigate(`/design/${have[0].id}`);
        return;
      }
      if (!canCreateDesign) return;
      navigate(`/design/${(await createDesign({ format: "portrait", session: sessionId, doc: activeDoc.id })).id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const auditOpen = messages.find((m) => m.id === auditMessageId) ?? null;
  const replaceDoc = (doc: WorkshopDocument) => {
    const h = held.current.get(doc.id);
    if (h) {
      held.current.set(doc.id, { ...doc, blocks: h.blocks, hooks: h.hooks, caption: h.caption, pinned: h.pinned });
    } else {
      bumpDocEpoch(doc.id);
    }
    setDocs((ds) => (ds.some((d) => d.id === doc.id) ? ds.map((d) => (d.id === doc.id ? doc : d)) : [...ds, doc]));
  };
  // the Finals versions linked to the active piece: one post-description tab each (Finals → Workshop session link)
  const [finalsTabs, setFinalsTabs] = useState<{ docId: string; versions: { key: string; label: string }[] } | null>(null);
  const [extraCaptionVersions, setExtraCaptionVersions] = useState<Record<string, { key: string; label: string }[]>>({});
  useEffect(() => {
    if (!session || !activeDoc) return;
    let live = true;
    listFinalsForDoc(session.id, activeDoc.id).then(
      (versions) => live && setFinalsTabs({ docId: activeDoc.id, versions }),
      () => live && setFinalsTabs(null),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the session and the piece id are the keys
  }, [session?.id, activeDoc?.id]);
  const captionVersions = useMemo(() => {
    if (!activeDoc) return [];
    const base = finalsTabs?.docId === activeDoc.id ? finalsTabs.versions : [];
    const seen = new Set(base.map((v) => v.key));
    const merged = [...base];
    for (const [key, entry] of Object.entries(activeDoc.captions ?? {})) {
      if (seen.has(key)) continue;
      seen.add(key);
      const m = /^v(\d+)$/i.exec(key);
      const label = (entry as { label?: string }).label?.trim();
      merged.push({ key, label: label || (m ? `v${m[1]}` : key) });
    }
    for (const extra of extraCaptionVersions[activeDoc.id] ?? []) {
      if (seen.has(extra.key)) continue;
      seen.add(extra.key);
      merged.push(extra);
    }
    return merged;
  }, [activeDoc, finalsTabs, extraCaptionVersions]);
  const addCaptionVersion = () => {
    if (!activeDoc) return;
    const taken = new Set(captionVersions.map((v) => v.key));
    let n = 1;
    while (taken.has(`v${n}`)) n++;
    const key = `v${n}`;
    setExtraCaptionVersions((cur) => ({
      ...cur,
      [activeDoc.id]: [...(cur[activeDoc.id] ?? []), { key, label: key }],
    }));
    return key;
  };
  const saveVersionCaption = async (key: string, text: string) => {
    if (!session || !activeDoc) return;
    try {
      replaceDoc(await patchDocument(session.id, activeDoc.id, { captions: { [key]: text } }));
    } catch (e) {
      fail(e);
    }
  };

  const selectDoc = (id: string) => {
    void flushBlocks();
    setActiveDocId(id);
  };
  const createDoc = async (k: Exclude<DocKind, "notes">) => {
    if (!session) return;
    setError(null);
    try {
      const carry = activeDoc && activeDoc.kind !== "notes" ? { frameworkIds: activeDoc.frameworkIds, ruleIds: activeDoc.ruleIds } : {};
      const doc = await createDocument(session.id, { kind: k, ...carry });
      replaceDoc(doc);
      setActiveDocId(doc.id);
    } catch (e) {
      fail(e);
    }
  };
  const removeDoc = async (docId: string) => {
    if (!session) return;
    const gone = docs.find((d) => d.id === docId);
    const index = docs.findIndex((d) => d.id === docId);
    if (!gone || gone.kind === "notes" || index < 0) return;
    try {
      clearDocPending(docId);
      await flushBlocks();
      clearDocPending(docId);
      await deleteDocument(session.id, docId);
      setClosed((cs) => [...cs, { doc: gone, index }]);
      const rest = rest0(docs, docId);
      if (rest.some((d) => d.kind !== "notes")) {
        setDocs(rest);
        setActiveDocId((cur) => (cur === docId ? pickActive(rest, null) : cur));
      } else {
        // The last working document went; the server makes a fresh one.
        const fresh = await listDocuments(session.id);
        setDocs(fresh);
        setActiveDocId(pickActive(fresh, null));
      }
    } catch (e) {
      fail(e);
    }
  };
  const restoreClosed = async () => {
    if (!session || !closed.length) return;
    const last = closed[closed.length - 1]!;
    try {
      const doc = await restoreDocument(session.id, last.doc.id);
      setClosed((cs) => cs.slice(0, -1));
      setDocs((ds) => {
        if (ds.some((d) => d.id === doc.id)) return ds;
        const next = [...ds];
        next.splice(Math.min(last.index, next.length), 0, doc);
        return next;
      });
      setActiveDocId(doc.id);
    } catch (e) {
      fail(e);
    }
  };
  // ---- your words, mechanically: lock approved slides; mark what you never said
  const lockSlides = async (ids: string[]) => {
    if (!session || !activeDoc) return;
    if (!(await flushBlocks())) return;
    try {
      replaceDoc(await patchDocument(session.id, activeDoc.id, { locked: ids }));
    } catch (e) {
      fail(e);
    }
  };
  const patchSettings = async (patch: DocSettingsPatch) => {
    if (!session || !activeDoc) return;
    try {
      const next =
        patch.kind && patch.kind !== "notes" && isStockDocTitle(activeDoc.title)
          ? { ...patch, title: KIND_STOCK_TITLE[patch.kind] }
          : patch;
      replaceDoc(await patchDocument(session.id, activeDoc.id, next));
    } catch (e) {
      fail(e);
    }
  };
  const keepVersion = async (docId: string, input: { name?: string; versionId?: string; kept?: boolean }) => {
    if (!session) return;
    if (!(await flushBlocks())) return;
    try {
      replaceDoc(await keepDocument(session.id, docId, input));
    } catch (e) {
      fail(e);
    }
  };
  const revertTo = async (docId: string, versionId: string) => {
    if (!session || revertingDoc) return;
    setRevertingDoc(docId);
    try {
      if (!(await flushBlocks())) return;
      const rt = retryTimers.current.get(docId);
      if (rt !== undefined) {
        window.clearTimeout(rt);
        retryTimers.current.delete(docId);
      }
      // dropped before the round trip, so no save of this piece can land after the revert
      clearDocPending(docId);
      const doc = await revertDocument(session.id, docId, versionId);
      replaceDoc(doc);
      setActiveDocId(doc.id);
    } catch (e) {
      fail(e);
    } finally {
      setRevertingDoc(null);
    }
  };
  const bringBackCaption = async (docId: string, versionId: string) => {
    if (!session) return;
    if (!(await flushBlocks())) return;
    try {
      replaceDoc(await restoreCaptionTake(session.id, docId, versionId));
    } catch (e) {
      fail(e);
    }
  };
  const setStatus = (status: SessionStatus) => {
    if (!session) return;
    const id = session.id;
    // an old record with no status counts as an idea
    const was = sessionStatusOf(session.status);
    const put = (to: SessionStatus) => {
      setSession((s) => (s && s.id === id ? { ...s, status: to } : s));
      patchSummary(id, { status: to });
      return patchSession(id, { status: to });
    };
    put(status).then(
      () =>
        was !== status &&
        undoable(`set to ${sessionStatusLabel(status)}`, async () => {
          for (const s of statusSteps(status, was)) await put(s);
        }),
      fail,
    );
  };
  const setPosted = (posted: SessionPatch["posted"]) => {
    if (!session) return;
    patchSession(session.id, { posted })
      .then((m) => setSession((s) => (s ? { ...s, status: m.status, postings: m.postings, posted: m.posted } : s)))
      .catch(fail);
  };

  // ---- what the AI changed: the last turn's new words on the open piece light up while it
  // writes, fade out a few seconds after, and the Changes button shows them again
  const lastEdit = [...messages].reverse().find((m) => m.role === "assistant" && m.edits?.docId === activeDoc?.id && !!m.edits?.versionBefore)?.edits;
  const editKey = lastEdit ? `${lastEdit.versionBefore}:${lastEdit.blockIds.join(",")}` : "";
  const [changedFrom, setChangedFrom] = useState<{ key: string; before: Map<string, string> } | null>(null);
  useEffect(() => {
    if (!session || !lastEdit?.versionBefore) return;
    const ids = [...new Set(lastEdit.blockIds)];
    if (!ids.length) return;
    let stale = false;
    getVersion(session.id, lastEdit.docId, lastEdit.versionBefore, ids)
      .then((v) => {
        // a block the turn added was not there before: all of it is new
        if (!stale) setChangedFrom({ key: editKey, before: new Map(ids.map((id) => [id, v.blocks.find((b) => b.id === id)?.text ?? ""])) });
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [editKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [showChanges, setShowChanges] = useState(false);
  const [flash, setFlash] = useState(false);
  const wasThinking = useRef(false);
  useEffect(() => {
    const ended = wasThinking.current && !thinking;
    wasThinking.current = thinking;
    if (!ended) return;
    setFlash(true);
    const t = window.setTimeout(() => setFlash(false), 3000);
    return () => window.clearTimeout(t);
  }, [thinking]);
  // the flash belongs to the newest reply, and only when it wrote on this piece (an answer that edits nothing shows nothing)
  const newestReply = [...messages].reverse().find((m) => m.role === "assistant");
  const newestEdited = newestReply?.edits?.docId === activeDoc?.id && !!newestReply?.edits?.blockIds.length;
  const changes = changedFrom && changedFrom.key === editKey ? { before: changedFrom.before, on: showChanges || ((thinking || flash) && newestEdited) } : undefined;

  // ---- sources
  const posts = session?.posts ?? [];
  const selectedIds = posts.map((p) => p.id);
  // the session's own sources warm in the background once it opens: images and video poster thumbnails first,
  // then lightweight video metadata (preload="metadata", never full streams), one at a time so the page never waits.
  const sourceKey = selectedIds.join(",");
  useEffect(() => {
    return preloadSessionMedia(sessionPreloadItems(posts));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the list of sources, not each re-read of them
  }, [sourceKey]);
  // the session's source open in the preview: the AI is told which one, and which slide
  const readerPost = peek && selectedIds.includes(peek.id) ? peek : null;

  // ---- the conversation
  // Resolves true once the server has taken the message. A refused send (4xx) changes nothing; after a
  // network error or a 5xx the chat is read back, and the words are only given up if the message is not there.
  const send = async (text: string, opts?: { deep?: false; keepContext?: boolean; captionFor?: string; pasted?: Array<{ name: string; text: string }>; images?: TurnInput["images"]; files?: TurnInput["files"]; quotes?: PieceQuote[] }): Promise<boolean> => {
    if (!session || !activeDoc) return false;
    setError(null);
    if (!(await flushBlocks())) {
      setError("Could not save the last edits, so nothing was sent");
      return false;
    }
    const reading = readerPost ? { postId: readerPost.id, slide: readerSlide?.postId === readerPost.id ? readerSlide.index : 0 } : undefined;
    const before = new Set(messages.map((m) => m.id));
    try {
      const { ask, reply } = await sendTurn(session.id, {
        docId: activeDoc.id,
        text,
        context: pinned.length ? pinned : undefined,
        reading,
        deep: opts?.deep === false ? undefined : deep || undefined,
        mine: opts?.deep === false ? undefined : wordsOnly || undefined,
        scope: opts?.deep === false ? undefined : scope,
        captionFor: opts?.captionFor,
        // the message box sends its own citations, in the order they stand (the box clears them once sent)
        quotes: opts?.quotes?.length ? opts.quotes : undefined,
        pasted: opts?.pasted,
        images: opts?.images,
        files: opts?.files,
      });
      sentReplies.current.add(reply.id);
      setMessages((ms) => [...ms, ask, reply]);
      patchSummary(session.id, { working: true, ready: false });
      if (wordsOnly && opts?.deep !== false && !notMine) toggleNotMine();
      if (!opts?.keepContext) {
        setPinned([]);
        setDeep(false);
      }
      return true;
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status !== undefined && status < 500) {
        fail(e);
        return false;
      }
      // ambiguous: the server may have taken it. Read the chat back before deciding.
      try {
        const ms = await listChat(session.id);
        // a message with no words of its own is sent as "Look at these." / "Read what I pasted." (the server's wording)
        if (!ms.some((m) => m.role === "user" && !before.has(m.id) && (text.trim() ? m.text.trim() === text.trim() : !!(m.images?.length || m.pasted?.length)))) {
          fail(e);
          return false;
        }
        setMessages(ms);
        if (!opts?.keepContext) {
          setPinned([]);
          setDeep(false);
        }
        return true;
      } catch {
        fail(e);
        return false;
      }
    }
  };
  // Write/Rewrite stay off from the click until the reply runs, so a double-click sends once
  const [captionSending, setCaptionSending] = useState(false);
  const generateCaption = (another: boolean, version?: string) => {
    setCaptionSending(true);
    const label = version ? (captionVersions.find((v) => v.key === version)?.label ?? version) : "";
    const text = version
      ? another
        ? `Rewrite the post description for ${label}`
        : `Write the post description for ${label}`
      : another
        ? ANOTHER_POST_DESCRIPTION
        : WRITE_POST_DESCRIPTION;
    void send(text, { deep: false, keepContext: true, captionFor: version }).finally(() => setCaptionSending(false));
  };
  const generateAllCaptions = async (keys: string[], rewrite: boolean) => {
    if (!session || !activeDoc || !keys.length) return;
    setCaptionSending(true);
    setError(null);
    try {
      if (!(await flushBlocks())) {
        setError("Could not save the last edits, so nothing was sent");
        return;
      }
      const res = await describeDocVersions(session.id, activeDoc.id, { keys, rewrite });
      if (res.keys.length) {
        patchSummary(session.id, { working: true, ready: false });
        // pull chat right away so the first version's thinking turn is visible
        void listChat(session.id).then(setMessages).catch(() => {});
      }
    } catch (e) {
      fail(e);
    } finally {
      setCaptionSending(false);
    }
  };
  // Retry sends the question once more and removes the failed pair in the same server write, so a failed retry loses nothing.
  const retry = async (m: ChatMessage) => {
    if (!session) return;
    const at = messages.findIndex((x) => x.id === m.id);
    const ask = at > 0 && messages[at - 1]!.role === "user" ? messages[at - 1]! : null;
    if (!ask) return;
    setError(null);
    try {
      if (m.audit) {
        const res = await startAudit(session.id, { docId: ask.docId, postId: m.audit.target.type === "post" ? m.audit.target.id : undefined, depth: m.audit.depth });
        await deleteChatMessage(session.id, m.id);
        await deleteChatMessage(session.id, ask.id);
        setMessages((ms) => [...ms.filter((x) => x.id !== m.id && x.id !== ask.id), res.ask, res.reply]);
        return;
      }
      const res = await sendTurn(session.id, { docId: ask.docId, text: ask.text, context: ask.context, reading: ask.reading, deep: ask.deep, comments: ask.comments, mine: ask.mine, scope: ask.scope, quotes: ask.quotes, pastedRefs: ask.pasted, imageRefs: ask.images, fileRefs: ask.files, library: ask.library, web: ask.web, found: ask.found, captionFor: ask.captionFor, retryOf: [m.id, ask.id] });
      setMessages((ms) => [...ms.filter((x) => x.id !== m.id && x.id !== ask.id), res.ask, res.reply]);
    } catch (e) {
      fail(e);
    }
  };
  // Stop ends the reply that is thinking; its partial edits are undone on the server. The draft in the box stays.
  const stop = (messageId: string) => {
    if (!session) return;
    stopTurn(session.id, messageId)
      .catch(fail)
      .finally(() => void listChat(session.id).then(setMessages).catch(() => {}));
  };
  const pin = (s: ContextSnippet) => setPinned((p) => (p.length >= MAX_PINNED ? p : [...p, s]));
  const isTagged = (postId: string) => pinned.some((s) => s.field === "source" && s.postId === postId);
  const tag = (post: InstagramPost) =>
    !isTagged(post.id) &&
    pin({ postId: post.id, handle: post.creator.username, field: "source", text: post.caption.split("\n").find((l) => l.trim())?.trim().slice(0, 200) || `@${post.creator.username}'s video` });
  // The creator's account page over the Workshop, adding the account first when it isn't tracked yet.
  const [creatorId, setCreatorId] = useState<string | null>(null);
  const openCreator = async (post: InstagramPost) => {
    const known = accountPathFor(analyzerHome(), post, accounts);
    if (known) return setCreatorId(known.split("/").pop()!);
    try {
      const handle = `@${post.creator.username}`;
      const acc = await addAccount(handle, { run: "now" }).catch(() => addAccount(handle, { run: "later" }));
      setCreatorId(acc.id);
    } catch (e) {
      fail(e);
    }
  };
  // a post opened in that page shows in the Workshop's reader
  const openCreatorPost = (id: string) => {
    setCreatorId(null);
    void getPost(id).then((p) => openPeek(p)).catch(fail);
  };

  // ---- a follower's read: Claude Fable reads the open piece with only the piece in front of it
  const review = async (saved?: Persona[]) => {
    if (!session || !activeDoc) return;
    if (!session.projectId) return setError("Needs a workspace");
    // the first read in a workspace builds its personas first; Save comes back here
    if (!(saved ?? personas)?.length) return setPersonasOpen(true);
    setError(null);
    await flushBlocks();
    try {
      const { ask, reply } = await startReview(session.id, activeDoc.id);
      setMessages((ms) => [...ms, ask, reply]);
    } catch (e) {
      fail(e);
    }
  };

  // ---- accuracy audit: a chat message that fills in when the research lands
  const audit = async (depth: AuditDepth, postId?: string) => {
    if (!session || !activeDoc) return;
    setError(null);
    await flushBlocks();
    try {
      const { ask, reply } = await startAudit(session.id, { docId: activeDoc.id, postId, depth });
      setMessages((ms) => [...ms, ask, reply]);
    } catch (e) {
      fail(e);
    }
  };
  const respond = async (m: ChatMessage, action: "accept" | "decline", depth?: AuditDepth, question?: string) => {
    if (!session) return;
    setError(null);
    await flushBlocks();
    try {
      const res = await respondProposal(session.id, m.id, action, depth, question);
      setMessages((ms) => {
        const next = ms.map((x) => (x.id === res.message.id ? res.message : x));
        return res.ask && res.reply ? [...next, res.ask, res.reply] : next;
      });
    } catch (e) {
      fail(e);
    }
  };
  const processAudit = async (m: ChatMessage, claimIds: string[]) => {
    if (!session || !claimIds.length) return;
    setError(null);
    await flushBlocks();
    try {
      const res = await applyAuditFixes(session.id, m.id, claimIds);
      replaceDoc(res.doc);
      setMessages((ms) => ms.map((x) => (x.id === m.id && x.audit ? { ...x, audit: { ...x.audit, applied: res.applied } } : x)));
    } catch (e) {
      fail(e);
    }
  };
  const resetLoaded = () => {
    if (!session) return;
    setSession({ ...session, loaded: [] });
    patchSession(session.id, { loaded: [] }).catch(fail);
  };

  // ---- search (300 ms debounce, ≥ 2 chars); the query is remembered on the session
  const mine = mineAccount(accounts);
  // what this session's project switched off is not offered (one already picked stays, so it can be taken off)
  const sessionOff = projects.find((p) => p.id === session?.projectId)?.off ?? [];
  const contextAccount = accounts.find((a) => a.id === projects.find((p) => p.id === session?.projectId)?.accountId) ?? mine;
  useEffect(() => {
    if (!allowed) return;
    listPosts(
      mineOnly && mine
        ? { account: mine.id, projectId: null }
        : { projectId: session?.projectId },
    )
      .then(setLibrary)
      .catch(() => setLibrary([]));
  }, [allowed, mineOnly, mine?.id, session?.projectId]);
  // A post link pasted into Browse's box is a post to add, not a search
  const pastedLinks = [...new Set(query.match(/https?:\/\/(?:www\.)?instagram\.com\/(?:[\w.]+\/)?(?:p|reels?|tv)\/[\w-]+|https?:\/\/(?:(?:www|m)\.)?youtube\.com\/(?:watch\?[^\s]*v=[\w-]+|shorts\/[\w-]+|live\/[\w-]+)|https?:\/\/youtu\.be\/[\w-]+/gi) ?? [])];
  const [adding, setAdding] = useState<{ busy: boolean; error?: string } | null>(null);
  const addFromLinks = async () => {
    if (!session || !pastedLinks.length) return;
    setAdding({ busy: true });
    try {
      // "watch": the video and its words too (the default reads only the numbers)
      const { posts: got, errors } = await ingestPosts(pastedLinks, { recipe: recipeFromPreset("watch"), run: "now", projectId: session.projectId ?? null });
      const fresh = got.filter((p) => !selectedIds.includes(p.id)).slice(0, MAX_SESSION_SOURCES - posts.length);
      if (fresh.length) await saveSources([...posts, ...fresh]);
      setLibrary((lib) => (lib ? [...got.filter((p) => !lib.some((x) => x.id === p.id)), ...lib] : lib));
      setAdding(errors.length ? { busy: false, error: errors.map((e) => `${e.input}: ${e.error}`).join(" · ") } : null);
      if (!errors.length) setQuery("");
      if (got[0]) openPeek(got[0]);
    } catch (e) {
      setAdding({ busy: false, error: e instanceof Error ? e.message : String(e) });
    }
  };
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2 || /instagram\.com\//i.test(q)) {
      setResults(null);
      setSearching(false);
      return;
    }
    let stopped = false;
    const t = window.setTimeout(() => {
      setSearching(true);
      findPosts(q, {
        limit: 120,
        account: mineOnly && mine ? mine.id : undefined,
        projectId: mineOnly ? null : session?.projectId,
      })
        .then((r) => {
          if (!stopped) setResults(r);
        })
        .catch((e) => {
          if (!stopped) setError(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (!stopped) setSearching(false);
        });
      if (sessionId && !readOnly) patchSession(sessionId, { query: q.slice(0, 200) }).catch(() => {});
    }, 300);
    return () => {
      stopped = true;
      window.clearTimeout(t);
    };
  }, [query, sessionId, mineOnly, mine?.id, session?.projectId]);

  const saveSources = async (nextPosts: InstagramPost[]) => {
    if (!session) return;
    const prev = session;
    const byId = new Map(prev.sources.map((s) => [s.postId, s]));
    const sources = nextPosts.map((p) => byId.get(p.id) ?? { postId: p.id, addedAt: Date.now() });
    setSession({ ...prev, sources, posts: nextPosts });
    try {
      await patchSession(prev.id, { sources });
    } catch (e) {
      fail(e);
      setSession(prev);
    }
  };

  const markSavedFor = async (id: string, savedFor: SavedFor[]) => {
    try {
      const next = await patchPostResearch(id, { savedFor });
      setSession((s) => (s ? { ...s, posts: s.posts.map((p) => (p.id === next.id ? next : p)) } : s));
      setLibrary((list) => list?.map((p) => (p.id === next.id ? next : p)) ?? list);
      setResults((r) =>
        r ? { ...r, hits: r.hits.map((h) => (h.post.id === next.id ? { ...h, post: next } : h)) } : r,
      );
      setPeek((p) => (p?.id === next.id ? next : p));
    } catch (e) {
      fail(e);
    }
  };

  const toggle = (post: InstagramPost) => {
    if (selectedIds.includes(post.id)) {
      void saveSources(posts.filter((p) => p.id !== post.id));
    } else if (posts.length < MAX_SESSION_SOURCES) {
      void saveSources([...posts, post]);
    }
  };
  const move = (id: string, dir: -1 | 1) => {
    const order = moveId(selectedIds, id, dir);
    void saveSources(order.map((pid) => posts.find((p) => p.id === pid)!));
  };
  // A Browse card opens a preview over the piece and the chat: the list stays in view, ←/→ step through it, a click on another card swaps it.
  const stepRef = useRef<(d: -1 | 1) => void>(() => {});
  useEffect(() => {
    if (!peek) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return setPeek(null);
      const typing = e.target instanceof HTMLElement && !!e.target.closest("input, textarea, select, [contenteditable]");
      if (typing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return; // Shift+←/→ is the reader's own
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        stepRef.current(e.key === "ArrowLeft" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [peek]);
  const read = (post: InstagramPost) => openPeek(post, selectedIds.includes(post.id));

  const keptForFormat = (p: InstagramPost) => !formatOnly || !!p.savedFor?.includes("format");
  const usedElsewhere = workshopUsesByPost(sessions);
  const usesOf = (postId: string) => (usedElsewhere.get(postId) ?? []).filter((u) => u.id !== sessionId);
  // My account on: only yours. Off: never yours, and nothing another session uses unless that chip is on.
  const elsewhereCount = (library ?? []).filter((p) => !isOwnPost(p, mine) && usesOf(p.id).length > 0).length;
  const browsable = (p: InstagramPost) =>
    keptForFormat(p) && (mineOnly ? isOwnPost(p, mine) : !isOwnPost(p, mine) && (showElsewhere || !usesOf(p.id).length));
  const postedAt = (p: InstagramPost) => p.takenAt || 0;
  // same fallback as the server's own sort: pulledAt is when it entered the library
  const addedAt = (p: InstagramPost) => p.pulledAt || p.takenAt || 0;
  const sortKey = order === "recent" ? addedAt : postedAt;
  const scopedLibrary = (library ?? []).filter(browsable).sort((a, b) => (order === "oldest" ? sortKey(a) - sortKey(b) : sortKey(b) - sortKey(a)));
  const activeResults = query.trim().length >= 2 ? results : null;
  const allHits = activeResults ? activeResults.hits.filter((h) => browsable(h.post)) : [];
  const hits = allHits.filter((h) => !kind || h.post.kind === kind);
  const hitCounts = activeResults ? allHits.reduce<Record<PostKind, number>>((acc, h) => ({ ...acc, [h.post.kind]: acc[h.post.kind] + 1 }), { reel: 0, carousel: 0, post: 0 }) : null;
  // No search: the library itself, as cards, with the kind chips counting it.
  const shelf: FindHit[] = activeResults ? [] : scopedLibrary.filter((p) => !kind || p.kind === kind).map((post) => ({ post, score: 0, matches: [], commentsOnly: false }));
  const browseList = activeResults ? hits.map((h) => h.post) : shelf.map((h) => h.post);
  const peekList = peekInSession ? posts : browseList;
  const peekAt = peek ? peekList.findIndex((p) => p.id === peek.id) : -1;
  const peekStep = (d: -1 | 1) => {
    const next = peekList[peekAt + d];
    if (peekAt >= 0 && next) setPeek(next);
  };
  stepRef.current = peekStep;
  const libraryCounts = library
    ? scopedLibrary.reduce<Record<PostKind, number>>((acc, p) => ({ ...acc, [p.kind]: acc[p.kind] + 1 }), { reel: 0, carousel: 0, post: 0 })
    : null;

  if (!allowed) return null;

  return (
    <div data-fills-window className="flex h-dvh flex-col bg-zinc-950 text-foreground">
      <AppBar
        tool="Content Workshop"
        className="sm:h-auto sm:flex-wrap [&_[data-page-title]]:basis-72 [&_[data-page-title]]:grow"
        to={WORKSHOP_HOME}
        trail={
        // as wide as the title (an invisible copy sizes it), so the rest of the bar stays free to drag the Mac window
        <span className="inline-grid min-w-0">
        <span aria-hidden className="invisible col-start-1 row-start-1 truncate whitespace-pre border border-transparent px-2 py-1 text-sm font-medium">{title || "Project title"}</span>
        <input
          value={title}
          onChange={(e) => {
            titleDirty.current = true;
            setTitle(e.target.value);
          }}
          onBlur={() => {
            const typed = titleDirty.current;
            titleDirty.current = false;
            if (session && typed && title.trim() !== session.title) {
              patchSummary(session.id, { title: title.trim() || "Untitled project" });
              patchSession(session.id, { title }).then((m) => setSession((s) => (s ? { ...s, title: m.title } : s))).catch(() => {});
            }
          }}
          onKeyDown={(e) => {
            // Enter saves and leaves the field, Esc puts the saved name back
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") {
              titleDirty.current = false;
              setTitle(session?.title ?? "");
              requestAnimationFrame(() => (document.activeElement as HTMLElement | null)?.blur());
            }
          }}
          readOnly={readOnly}
          placeholder="Project title"
          className="col-start-1 row-start-1 w-full min-w-0 rounded-md border border-transparent bg-transparent px-2 py-1 text-sm font-medium text-foreground outline-none hover:border-border focus:border-violet-500"
        />
        </span>
        }
      >
        {session && !readOnly && searchParams.has("first") && activeDoc && activeDoc.kind !== "notes" && canChange(me, "captions") && (
          <button type="button" className="rounded-md bg-violet-600 px-3 py-1.5 text-sm text-white" onClick={async () => {
            const script = activeDoc.blocks.map((b) => b.text.trim()).filter(Boolean).join("\n\n");
            await flushBlocks();
            navigate("/?setup=start", { state: { script } });
          }}>Use this script</button>
        )}
        {session ? <SessionPosted postings={postingsOfSession(session)} status={session.status} onChange={setPosted} readOnly={readOnly} /> : null}
        {session && !readOnly ? (
          <AddFinalButton
            key={session.id}
            id={session.id}
            title={session.title}
            status={session.status}
            activeDocId={activeDocId ?? undefined}
            docsKey={docs.filter((d) => d.kind !== "notes").map((d) => `${d.id}:${d.kind}:${d.title}`).join("|")}
          />
        ) : null}
        {session ? <SessionStatusSelect value={session.status} onChange={setStatus} readOnly={readOnly} /> : <Ghost className="h-8 w-[107px]" />}
        {/* no project picker here: the session works in the project chosen up top, whose
            instructions and context live in Projects */}
        {!chatMode && <DeskControls layout={desk} onChange={setDesk} />}
        {session ? (
          <ExportMarkdown
            sessionId={session.id}
            filename={exportFilename(
              projects.find((p) => p.id === session.projectId)?.name,
              (docs.find((d) => d.id === activeDocId && d.kind !== "notes") ?? docs.find((d) => d.kind !== "notes" && d.blocks.length))?.kind ?? "notes",
              session.title,
            )}
            onError={fail}
            onExported={() => {
              // an export moved it to In Production (the server's rule, like a share): show it here and in the sidebar
              window.setTimeout(() => {
                void getSession(session.id).then((fresh) => setSession((cur) => (cur ? { ...cur, status: fresh.status } : cur)));
                void refreshSummaries();
              }, 300);
            }}
          />
        ) : (
          <Ghost className="h-7 w-[84px]" />
        )}
        {session ? (
          <SharePopover
            sessionId={session.id}
            readOnly={readOnly}
            title={session.title}
            onStatus={(status) => setSession((s) => (s ? { ...s, status } : s))}
            className="flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
          />
        ) : (
          <Ghost className="w-16" />
        )}
        {session && !readOnly
          ? sessionActions.map((a) => (
              <button
                key={a.label}
                type="button"
                onClick={() => void a.onRun(session.id)}
                className="flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {a.icon ? <a.icon className="h-3.5 w-3.5" /> : null} {a.label}
              </button>
            ))
          : null}
        <ProjectSwitcher />
      </AppBar>

      <div className="flex min-h-0 flex-1">
      {!chatMode && !desk.focus && <WorkshopSidebar activeId={sessionId} title={title || "Content Workshop"} readOnly={readOnly} />}
      {pageError ? (
        // not theirs: the team owner's project in a workspace given to them opens to read (WorkshopShareView `src`)
        <TeamRead id={sessionId} fallback={<p className="p-6 text-sm text-red-300">{pageError}</p>} />
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {citing ? <CitePopover at={citing.at} comment={citing.quote.comment} onSave={saveCite} onCancel={() => setCiting(null)} /> : null}
          {error && (
            <Notice onDismiss={() => setError(null)} className="mx-2 mt-2">
              {error}
            </Notice>
          )}
          <div className="min-h-0 flex-1">
          <WorkshopDesk
            layout={desk}
            onChange={setDesk}
            overlay={
              peek ? (
                // a modal over the piece and the chat: dimmed behind, a card in the
                // middle; a click on the dim closes it. Browse stays clickable beside it to switch posts.
                <div
                  className="flex h-full items-center justify-center bg-black/60 p-6 backdrop-blur-[2px] animate-in fade-in-0"
                  onMouseDown={(e) => e.target === e.currentTarget && setPeek(null)}
                >
                <div className="flex h-[min(100%,820px)] w-[min(100%,1120px)] min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-zinc-950 shadow-2xl animate-in zoom-in-95 fade-in-0">
                  <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 text-[12px] text-muted-foreground">
                    <span className="font-medium text-foreground">{peekInSession ? "This project’s sources" : "From Browse"}</span>
                    {peekAt >= 0 ? <span className="tabular-nums">{peekAt + 1} / {peekList.length}</span> : null}
                    <span className="text-[11px]">← → to step through · Esc to close</span>
                    {readOnly ? null : selectedIds.includes(peek.id) ? (
                      <span className="ml-auto rounded-md border border-emerald-500/40 px-2 py-0.5 text-emerald-300">In this project</span>
                    ) : (
                      <button type="button" disabled={posts.length >= MAX_SESSION_SOURCES} onClick={() => toggle(peek)} className="ml-auto rounded-md bg-violet-600 px-2.5 py-1 font-medium text-white hover:bg-violet-500 disabled:opacity-50">
                        + Add to project
                      </button>
                    )}
                    <button type="button" onClick={() => setPeek(null)} className="rounded-md p-1 hover:bg-muted hover:text-foreground" aria-label="Close the preview" title="Close (Esc)">
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-scroll p-3 bars:pr-1">
                    <SelectionToContext onPin={pin}>
                      <SourceReader
                        key={peek.id}
                        post={peek}
                        at={peekAt}
                        total={peekList.length}
                        onPrev={() => peekStep(-1)}
                        onNext={() => peekStep(1)}
                        onSlide={(index) => setReaderSlide({ postId: peek.id, index })}
                        onTag={!readOnly && selectedIds.includes(peek.id) ? () => tag(peek) : undefined}
                        tagged={isTagged(peek.id)}
                        onAudit={readOnly ? undefined : (depth) => void audit(depth, peek.id)}
                        onSavedFor={readOnly ? undefined : (savedFor) => void markSavedFor(peek.id, savedFor)}
                        onOpenCreator={() => void openCreator(peek)}
                        analyzerHref={`${analyzerHome()}/${peek.id}`}
                        researchAvailable={researchAvailable}
                        auditBusy={thinking}
                      />
                    </SelectionToContext>
                  </div>
                </div>
                </div>
              ) : null
            }
            islands={{
              writing: {
                header: session && docsKnown ? (
                  <DocumentTabs
                    docs={docs}
                    activeId={activeDocId}
                    busy={thinking}
                    undo={closed.length && !readOnly ? { label: docTabLabel(closed[closed.length - 1]!.doc), onUndo: () => void restoreClosed() } : undefined}
                    onSelect={selectDoc}
                    onCreate={(k) => void createDoc(k)}
                    onKind={readOnly ? undefined : (k) => void patchSettings({ kind: k })}
                    readOnly={readOnly}
                    onRevert={(d, v) => void revertTo(d, v)}
                    onKeep={(d, input) => void keepVersion(d, input)}
                    onDelete={(d) => void removeDoc(d)}
                    tools={
                      activeDoc ? (
                        <>
                          {!readOnly && <DocShapeRules
                            doc={activeDoc}
                            frameworks={frameworks.filter((f) => !sessionOff.includes(f.id) || activeDoc.frameworkIds.includes(f.id))}
                            rules={rules.filter((r) => !sessionOff.includes(r.id) || activeDoc.ruleIds?.includes(r.id))}
                            busy={thinking}
                            onPatch={(patch) => void patchSettings(patch)}
                          />}
                          <DocView
                            kind={activeDoc.kind}
                            preview={docPreview}
                            onPreview={() => { setVisualize(false); setDocPreview((p) => !p); }}
                            visualize={visualize}
                            onVisualize={() => { setDocPreview(false); setVisualize((v) => !v); }}
                            onDesign={canCreateDesign ? () => void openDesign() : existingDesignId ? () => navigate(`/design/${existingDesignId}`) : undefined}
                            notMine={notMine}
                            onNotMine={toggleNotMine}
                            changes={showChanges}
                            onChanges={lastEdit ? () => setShowChanges((v) => !v) : undefined}
                          />
                        </>
                      ) : null
                    }
                  />
                ) : (
                  // the tabs' places (a piece, Notes, New) until the session's pieces land
                  <div aria-hidden className="flex items-center gap-1">
                    <Ghost className="h-7 w-[174px]" />
                    <Ghost className="h-7 w-[59px]" />
                    <Ghost className="h-7 w-[53px]" />
                  </div>
                ),
                body: session && activeDoc ? (
                  <div className="flex min-h-0 flex-1 flex-col">
                    <SessionFinals sessionId={session.id} />
                    {docPreview && existingDesignId && <SavedSlides key={existingDesignId} id={existingDesignId} />}
                    <DocumentEditor
                      key={activeDoc.id}
                      doc={activeDoc}
                      locked={!fresh || readOnly || revertingDoc === activeDoc.id}
                      writing={thinking || captionSending}
                      quiet={!thinking}
                      saving={docSaving}
                      aiAvailable={aiAvailable}
                      onChange={(b, c) => onBlocks(activeDoc.id, b, c)}
                      onGenerateCaption={readOnly ? undefined : generateCaption}
                      onGenerateAllCaptions={readOnly ? undefined : (keys, rewrite) => void generateAllCaptions(keys, rewrite)}
                      onAddCaptionVersion={readOnly ? undefined : addCaptionVersion}
                      captionHistory={
                        readOnly
                          ? undefined
                          : { load: () => listCaptionTakes(session.id, activeDoc.id), onUse: (versionId) => bringBackCaption(activeDoc.id, versionId) }
                      }
                      finalsVersions={captionVersions.length ? captionVersions : undefined}
                      onVersionCaption={readOnly ? undefined : saveVersionCaption}
                      onCarouselType={readOnly ? undefined : (id) => void patchSettings({ carouselType: id })}
                      onLayouts={readOnly ? undefined : async (opts) => {
                        await flushBlocks();
                        replaceDoc(await generateCarouselLayouts(session.id, activeDoc.id, opts));
                      }}
                      preview={docPreview}
                      visualize={visualize}
                      onCloseVisualize={() => setVisualize(false)}
                      mine={mineSet}
                      onLock={readOnly ? undefined : (ids) => void lockSlides(ids)}
                      onLines={(input) => lineOptions(session.id, activeDoc.id, input)}
                      onQuote={readOnly ? undefined : cite}
                      onAsk={(input) => askAbout(session.id, activeDoc.id, input)}
                      changes={changes}
                    />
                  </div>
                ) : session && docsKnown ? (
                  <p className="p-4 text-sm text-muted-foreground">No pieces</p>
                ) : (
                  // not loaded yet: the page's shape in quiet blocks (a title line, the piece's lines)
                  <div aria-hidden className="flex flex-col gap-3 p-4">
                    <Ghost className="h-5 w-1/2" />
                    <Ghost className="h-3 w-full" />
                    <Ghost className="h-3 w-5/6" />
                    <Ghost className="h-3 w-2/3" />
                  </div>
                ),
              },
              cowork: {
                hint: usageHint,
                body: session ? (
                  <ChatPane
                    messages={shownMessages}
                    readOnly={readOnly}
                    docs={docs}
                    activeDoc={activeDoc}
                    thinking={thinking}
                    aiAvailable={aiAvailable}
                    pinned={pinned}
                    onUnpin={(i) => setPinned((p) => p.filter((_, j) => j !== i))}
                    quotes={quotes}
                    onQuote={cite}
                    onUnquote={(id) => setQuotes((qs) => qs.filter((q) => q.id !== id))}
                    onEditQuote={(id, at) => {
                      const q = quotes.find((x) => x.id === id);
                      if (q) setCiting({ quote: q, at, editing: true });
                    }}
                    sources={posts.map((p) => ({ id: p.id, handle: p.creator.username }))}
                    loaded={session.loaded ?? []}
                    onResetLoaded={resetLoaded}
                    deep={deep}
                    mineOnly={wordsOnly}
                    onMineOnly={setWordsOnly}
                    scope={scope}
                    onScope={setScope}
                    onDeep={setDeep}
                    researchAvailable={researchAvailable}
                    selectedIds={selectedIds}
                    full={posts.length >= MAX_SESSION_SOURCES}
                    onAddHit={(post) => {
                      if (!selectedIds.includes(post.id)) toggle(post);
                    }}
                    onReadHit={read}
                    onSend={(text, pasted, images, sentQuotes, files) => send(text, { pasted, images, quotes: sentQuotes, files })}
                    onStop={() => {
                      const live = messages.find((m) => m.status === "thinking");
                      if (live) stop(live.id);
                    }}
                    macOff={macOff}
                    ai={session.ai}
                    onAiChange={
                      !readOnly && me?.role === "admin"
                        ? (ai) => {
                            setSession((s) => (s ? { ...s, ai: ai ?? undefined } : s));
                            patchSession(session.id, { ai }).catch(fail);
                          }
                        : undefined
                    }
                    sessionId={session.id}
                    onRevert={(m) => m.edits?.versionBefore && void revertTo(m.edits.docId, m.edits.versionBefore)}
                    onRetry={(m) => void retry(m)}
                    onOpenDoc={selectDoc}
                    onOpenAudit={(m) => setAuditMessageId(m.id)}
                    onProposal={(m, action, depth, question) => void respond(m, action, depth, question)}
                    draftKey={draftKey}
                    audit={
                      activeDoc && !readOnly && activeDoc.kind !== "notes" && activeDoc.blocks.length > 0 ? (
                        <>
                          <AuditButton
                            available={researchAvailable}
                            busy={thinking}
                            onAudit={(depth) => void audit(depth)}
                            menu="up"
                            className="flex items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                          />
                          <button
                            type="button"
                            onClick={() => void review()}
                            disabled={thinking}
                            title="A read of the piece alone, by each persona: where they would stop, what they would take away, whether they would save or send it."
                            className="flex items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                          >
                            <Eye className="h-3.5 w-3.5" /> Read as a follower
                          </button>
                          {personas?.length ? (
                            <button
                              type="button"
                              onClick={() => setPersonasOpen(true)}
                              aria-label="Edit personas"
                              title={`Personas: ${personas.map((p) => p.name).join(", ")}`}
                              className="flex items-center rounded-md border border-border bg-background/80 px-1.5 py-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <Users className="h-3.5 w-3.5" />
                            </button>
                          ) : null}
                        </>
                      ) : null
                    }
                  />
                ) : (
                  <div aria-hidden className="flex flex-col gap-3 p-4">
                    <Ghost className="h-16 w-4/5" />
                    <Ghost className="h-16 w-3/5 self-end" />
                    <Ghost className="h-16 w-4/5" />
                  </div>
                ),
              },
              content: {
                header: (
                  <div className="flex h-full items-center px-3 text-sm font-medium text-foreground">Browse</div>
                ),
                body: (
                  <div className="min-h-0 flex-1 overflow-y-scroll p-3 bars:pr-1">
                      <div className="flex flex-col gap-4">
                        <section>
                          <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                            In this project · {posts.length}/{MAX_SESSION_SOURCES}
                          </p>
                          <SelectedSourcesStrip
                            posts={posts}
                            readOnly={readOnly}
                            activeId={peekInSession ? (peek?.id ?? null) : null}
                            onCite={cite}
                            onRead={(id) => {
                              const p = posts.find((x) => x.id === id);
                              if (p) openPeek(p, true);
                            }}
                            onMove={move}
                            onRemove={(id) => {
                              const p = posts.find((x) => x.id === id);
                              if (p) toggle(p);
                            }}
                          />
                        </section>
                        <SourceSearch
                          query={query}
                          onQuery={setQuery}
                          kind={kind}
                          onKind={setKind}
                          counts={hitCounts ?? libraryCounts}
                          searching={searching}
                          mine={
                            mine
                              ? { on: mineOnly, label: `Your account · @${mine.username}`, onToggle: () => setMineOnly((v) => !v) }
                              : null
                          }
                          format={{ on: formatOnly, onToggle: () => setFormatOnly((v) => !v) }}
                          elsewhere={mineOnly ? undefined : { on: showElsewhere, count: elsewhereCount, onToggle: () => setShowElsewhere((v) => !v) }}
                          order={activeResults ? undefined : { value: order, onChange: setOrder }}
                        />
                        {pastedLinks.length && !readOnly ? (
                          <div className="flex flex-col gap-2 rounded-lg border border-violet-400/30 bg-violet-500/[0.06] p-3 text-[12px]">
                            <p className="text-foreground">
                              {pastedLinks.length === 1 ? "1 post or video" : `${pastedLinks.length} posts or videos`}
                            </p>
                            <div className="flex items-center gap-2">
                              <button type="button" disabled={adding?.busy || posts.length >= MAX_SESSION_SOURCES} onClick={() => void addFromLinks()} className="flex items-center gap-1.5 rounded-md bg-violet-600 px-3 py-1.5 font-medium text-white hover:bg-violet-500 disabled:opacity-50">
                                {adding?.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Add to Content Analyzer and this project
                              </button>
                              <button type="button" onClick={() => setQuery("")} className="rounded-md px-2 py-1.5 text-muted-foreground hover:text-foreground">
                                Clear
                              </button>
                            </div>
                            {adding?.error ? <p className="text-red-300">{adding.error}</p> : null}
                          </div>
                        ) : activeResults && hits.length === 0 ? (
                          <p className="py-8 text-center text-sm text-muted-foreground">No posts found</p>
                        ) : !activeResults ? (
                          library === null ? (
                            <div aria-hidden className="grid gap-2 md:grid-cols-2">
                              {Array.from({ length: 4 }, (_, i) => (
                                <Ghost key={i} className="h-24 w-full" />
                              ))}
                            </div>
                          ) : library.length === 0 ? (
                            <p className="py-8 text-center text-sm text-muted-foreground">
                              No posts ·{" "}
                              <Link to="/instagram" className="text-violet-700 hover:underline dark:text-violet-300">
                                Add posts in Content Analyzer
                              </Link>
                            </p>
                          ) : (
                            <div className="grid gap-2 md:grid-cols-2">
                              {shelf.map((h) => (
                                <SourceResultCard key={h.post.id} hit={h} plain selected={selectedIds.includes(h.post.id)} full={posts.length >= MAX_SESSION_SOURCES} usedIn={usesOf(h.post.id)} own={isOwnPost(h.post, contextAccount ?? mine)} onToggle={() => toggle(h.post)} onRead={() => openPeek(h.post)} readOnly={readOnly} />
                              ))}
                            </div>
                          )
                        ) : (
                          <div className="grid gap-2 md:grid-cols-2">
                            {hits.map((h) => (
                              <SourceResultCard key={h.post.id} hit={h} selected={selectedIds.includes(h.post.id)} full={posts.length >= MAX_SESSION_SOURCES} usedIn={usesOf(h.post.id)} own={isOwnPost(h.post, contextAccount ?? mine)} onToggle={() => toggle(h.post)} onRead={() => openPeek(h.post)} readOnly={readOnly} />
                            ))}
                          </div>
                        )}
                      </div>
                  </div>
                ),
              },
            }}
          />
          </div>
        </div>
      )}
      </div>
      {creatorId ? (
        <Dialog open onOpenChange={(open) => !open && setCreatorId(null)}>
          <DialogContent className="flex h-[min(900px,calc(100dvh-2rem))] w-[min(1100px,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-y-auto p-6 sm:max-w-none">
            <DialogTitle className="sr-only">Creator</DialogTitle>
            <InstagramAccountPage accountId={creatorId} onOpenPost={openCreatorPost} onClose={() => setCreatorId(null)} />
          </DialogContent>
        </Dialog>
      ) : null}
      {personasOpen && session?.projectId ? (
        <PersonaBuilder
          projectId={session.projectId}
          initial={personas ?? []}
          intro={!personas?.length}
          onClose={() => setPersonasOpen(false)}
          onSaved={(saved) => {
            setPersonasOpen(false);
            // first time: the read the person asked for; an edit only saves
            if (!personas?.length) void review(saved);
          }}
        />
      ) : null}
      {auditOpen?.audit?.result ? (
        <AuditModal
          audit={{ ...auditOpen.audit, result: auditOpen.audit.result }}
          readOnly={readOnly}
          doc={docs.find((d) => d.id === auditOpen.audit!.target.id)}
          busy={thinking}
          onClose={() => setAuditMessageId(null)}
          onProcess={(claimIds) => processAudit(auditOpen, claimIds)}
        />
      ) : null}
    </div>
  );
}

/** The team owner's project, to read, when this person was given its workspace; else `fallback`. */
function TeamRead({ id, fallback }: { id: string; fallback: ReactNode }) {
  const src = `/api/workshop/team/sessions/${encodeURIComponent(id)}`;
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    fetch(src).then((r) => live && setOk(r.ok), () => live && setOk(false));
    return () => void (live = false);
  }, [src]);
  return ok ? <WorkshopShareView token="" embedded src={src} /> : ok === false ? fallback : null;
}

export type SessionPreloadItem =
  | { kind: "image"; url: string }
  | { kind: "video"; poster: string; url: string };

/** Slides to warm for a session's sources: image slides plus poster + metadata URLs for videos. */
export function sessionPreloadItems(posts: Pick<InstagramPost, "id" | "slides">[]): SessionPreloadItem[] {
  return posts.flatMap((p) =>
    p.slides
      .filter((x) => x.bytes > 0)
      .map((x): SessionPreloadItem =>
        x.kind === "video"
          ? { kind: "video", poster: thumbUrl(p.id, x.index), url: mediaUrl(p.id, x.index) }
          : { kind: "image", url: mediaUrl(p.id, x.index) },
      ),
  );
}

/**
 * Warms session source media sequentially in the background:
 * 1. Image slides and video poster thumbnails (cheap, makes source cards instant)
 * 2. Video metadata only (`preload="metadata"`, never full streams) so duration and first-frame info are ready
 * Returns a cancel callback that aborts any in-flight element cleanly.
 */
export function preloadSessionMedia(
  items: SessionPreloadItem[],
  opts?: { timeoutMs?: number },
): () => void {
  let stop = false;
  let cancelCurrent: (() => void) | null = null;
  const timeoutMs = opts?.timeoutMs ?? 8000;

  const warmImage = (url: string) =>
    new Promise<void>((resolve) => {
      if (stop) return resolve();
      const im = new Image();
      const finish = () => {
        im.onload = im.onerror = null;
        if (cancelCurrent === abort) cancelCurrent = null;
        resolve();
      };
      const abort = () => {
        im.src = "";
        finish();
      };
      cancelCurrent = abort;
      im.onload = im.onerror = finish;
      im.src = url;
    });

  const warmVideoMetadata = (url: string) =>
    new Promise<void>((resolve) => {
      if (stop || typeof document === "undefined") return resolve();
      const v = document.createElement("video");
      v.preload = "metadata";
      v.muted = true;
      v.playsInline = true;
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        v.removeEventListener("loadedmetadata", cleanup);
        v.removeEventListener("error", cleanup);
        if (cancelCurrent === cleanup) cancelCurrent = null;
        v.removeAttribute("src");
        v.load?.();
        resolve();
      };
      const timer = window.setTimeout(cleanup, timeoutMs);
      cancelCurrent = cleanup;
      v.addEventListener("loadedmetadata", cleanup, { once: true });
      v.addEventListener("error", cleanup, { once: true });
      v.src = url;
    });

  const images = items.map((item) => (item.kind === "video" ? item.poster : item.url));
  const videos = items.filter((item): item is Extract<SessionPreloadItem, { kind: "video" }> => item.kind === "video");

  void (async () => {
    for (const url of images) {
      if (stop) return;
      await warmImage(url);
    }
    for (const item of videos) {
      if (stop) return;
      await warmVideoMetadata(item.url);
    }
  })();

  return () => {
    stop = true;
    cancelCurrent?.();
  };
}

