import { confirmDialog } from "@/lib/dialogs";
import { whenSaid } from "@/lib/when-said";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import {
  ArrowLeft,
  Captions,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Columns2,
  Download,
  FolderOpen,
  Layers,
  Loader2,
  Maximize,
  MessageSquare,
  MoreHorizontal,
  MoveHorizontal,
  Paperclip,
  Pause,
  PenLine,
  Play,
  RotateCcw,
  Ruler,
  Send,
  SkipBack,
  SkipForward,
  Trash2,
  TriangleAlert,
  Undo2,
  Volume2,
  VolumeX,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { hasThisMac } from "@/components/settings/ThisMacSection";
import { Picture } from "@/components/Picture";
import { PictureRulers, RULER, type Guide } from "@/components/PictureRulers";
import { ChatModeButton } from "@/components/assistant/ChatModeButton";
import { HistoryArrows, HomeLink } from "@/components/HomeLink";
import { HomeActivity } from "@/components/HomeActivity";
import { UserMenu } from "@/components/UserMenu";
import { ReviewShareButton } from "@/components/ReviewShareButton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { timeAgo } from "@/lib/exports";
import {
  APPROVAL,
  deleteReviewAsset,
  frameAt,
  frameTime,
  markCaptioned,
  clearEarlierVersions,
  openInCaptionStudio,
  patchReviewAsset,
  reviewApi,
  REVIEW_ACCESS_DENIED,
  REVIEW_NOT_FOUND,
  reviewerName,
  setReviewerName,
  shareUrl,
  timecode,
  uploadReviewFile,
  type Approval,
  type ReviewAsset,
  attachTimeline,
  type ReviewAnchor,
  type ReviewComment,
  type ReviewRef,
  type ReviewView,
  type Stroke,
  assetTitle,
  cutOf,
  versionLabel,
  stopReview,
  retryReview,
} from "@/lib/review";
import { toast } from "sonner";
import { undoable } from "@/lib/undo";
import { TIMELINE_ACCEPT } from "@contracts/timeline-import";
import { cn } from "@/lib/utils";
import { createPortal } from "react-dom";
import { useChatShown } from "@/lib/chat-mode";
import { useFeedback } from "@/lib/review-feedback";
import { cornerTaken } from "@/lib/dock-place";
import { useCachedLoad } from "@/lib/local-cache";
import { fmtBytes } from "@/lib/exports";
import { ReviewCompare } from "./ReviewCompare";
import { VoiceMix } from "@/components/VoiceMix";
import { saveVoiceMix } from "@/lib/editor";
import { ScreenRecordingEditor } from "@/components/ScreenRecordingEditor";
import { currentWorkspace, onWorkspaceChange } from "@/lib/current-workspace";
import { openInWorkspace } from "@/lib/page-workspace";
import { reviewSource } from "@/lib/screen-source";
import { reviewSlotsFor, reviewTimelineOf, type ReviewActionEntry } from "@/lib/plugin";
import { ReviewActionButtons, ReviewPanelSlots, type ReviewBaseContext, type ReviewBind } from "@/components/ReviewSlots";
import ReviewEdits, { REVIEW_TIMELINE_ID } from "@/components/ReviewEdits";
import { ReviewSlotBridge } from "@/lib/review-slots";
import { mutedAt, planBoundaryCrossed, usePlanFollow } from "@/lib/review-play";
import { resumeSound, useEditSound } from "@/lib/synced-sound";
import { holdWaves } from "@/lib/waveform";
import { OriginalsPicture } from "@/components/OriginalsPicture";
import { PlanOverlay } from "@/components/PlanOverlay";
import { rateAt } from "@contracts/edit-timeline";
import { payloadError } from "@contracts/review-payload";
import { isSymbolicUnmaterialized, reviewProduction } from "@contracts/closed-manifest";
import { MaterializeConfirmDialog } from "@/components/MaterializeConfirmDialog";
import type { MaterializeTarget } from "@/lib/materialize";
import { canChange, useMe } from "@/lib/auth";
import { useKeymap } from "@/components/nle/NleKeyboard";
import { keyAction } from "@/lib/nle/keys";
import { isPhoneHub } from "@/lib/mobile";
import { webPlugins } from "@/plugins.gen";
import { canReveal, revealReviewFile } from "./library/clip";
import { captureReviewFiles, rememberOriginal, reviewOriginal, type ReviewOriginal } from "@/lib/review-original";
import { macImports } from "@/lib/thisMac";
import { isLocalSrc, useReviewPlay } from "@/lib/play-here";
import { localThumb } from "@/lib/local-thumbs";
import { isLocalOnThisMac } from "@/lib/providers";
export { isLocalOnThisMac };

const COLORS = ["#ff3b30", "#ffcc00", "#34c759", "#0a84ff", "#ffffff"];
const AVATARS = ["bg-violet-600", "bg-sky-600", "bg-emerald-600", "bg-amber-600", "bg-rose-600", "bg-fuchsia-600", "bg-teal-600"];
const avatarColor = (name: string) =>
  AVATARS[[...name].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % AVATARS.length];
const SPEEDS = [0.5, 1, 1.5, 2];
// what plug-ins add to the timeline editor (clips in cards, the camera frame, full-quality colour)
const timelineHooks = reviewTimelineOf(webPlugins);

const typing = (e: KeyboardEvent) => {
  const el = e.target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
};

/**
 * One video under review. Owners open /review/:assetId; reviewers open a
 * video's share link /r/:token or a project's /rp/:ptoken/:assetId. Same
 * screen, the server decides who may do what. ?v=<n>&c=<comment> (from a
 * notification) opens that version at that comment.
 */
/** A drag's seek: skims to the nearest keyframe when remote, slow-seeking, or jumping > 0.5 s (the exact frame comes on release). Returns true for an exact seek. */
function skimTo(el: HTMLVideoElement, t: number, dragging: boolean, fastAll = false): boolean {
  if (dragging && typeof el.fastSeek === "function" && (fastAll || Math.abs(el.currentTime - t) > 0.5)) {
    el.fastSeek(t);
    return false;
  }
  el.currentTime = t;
  return true;
}

export default function ReviewAssetPage() {
  const { assetId, token, ptoken } = useParams();
  const base = ptoken
    ? `/api/review/p/${ptoken}/a/${assetId}`
    : token
      ? `/api/review/s/${token}`
      : `/api/review/assets/${assetId}`;
  const username = useMe()?.username;
  const workspace = useSyncExternalStore(onWorkspaceChange, currentWorkspace, currentWorkspace);
  const shared = !!(ptoken || token);
  // A denial on the previous link or workspace must never clear the next screen's saved view.
  return <ReviewScreen key={JSON.stringify([base, username, shared && workspace])} base={base} shared={shared} />;
}

function ReviewScreen({ base, shared }: { base: string; shared: boolean }) {
  const api = useMemo(() => reviewApi(base), [base]);
  const [params] = useSearchParams();
  // the video's saved view shows at once; the fetch below refreshes it (signed in: kept on this device, lib/local-cache)
  const shown = useCachedLoad<ReviewView>(base, () => api.get());
  const denied = shown.error === REVIEW_NOT_FOUND || shown.error === REVIEW_ACCESS_DENIED;
  const view = denied ? null : shown.data;
  const loaded = !!view;
  const setView = shown.set;
  const { refresh: refreshShown, poll } = shown;
  useEffect(() => {
    if (denied && shown.data) setView(null);
  }, [denied, shown.data, setView]);
  const [retrying, setRetrying] = useState(false);
  // a version picked here wins until the link itself changes
  const [picked, setPicked] = useState<{ n: number; search: string } | null>(null);
  const pickedN = picked?.search === params.toString() ? picked.n : Number(params.get("v")) || null;
  // the words being typed stay through a switch of version (the screen below is made again per version), not onto another video
  const [typed, setTyped] = useState({ base, text: "" });

  // The cache reports the first request and each refresh through the same error state.
  const load = useCallback(() => refreshShown().catch(() => {}), [refreshShown]);
  useEffect(() => {
    // the first load is the hook's. Signed in, change notices keep it live (lib/local-cache); a link opened without
    // this server's stream (a share link's reviewer) asks again every 5 s while shown
    if (!shared || !loaded) return;
    let polling = false;
    const t = window.setInterval(() => {
      if (polling || document.visibilityState !== "visible") return;
      polling = true;
      void poll(api.get).catch(() => {}).finally(() => { polling = false; });
    }, 5000);
    return () => window.clearInterval(t);
  }, [api, poll, shared, loaded]);

  if (!view) {
    const missing = shown.error === REVIEW_NOT_FOUND;
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3 bg-zinc-950 px-6 text-center text-sm text-zinc-300">
        <p role="status" className="max-w-sm">
          {!shown.error || retrying ? "Loading review…" : missing
            ? shared ? "This review link is turned off or not found. Ask the person who shared it for a new link." : REVIEW_NOT_FOUND
            : denied ? "Could not open this review. Ask the owner for access."
            : "The review didn’t load. Check your connection and try again."}
        </p>
        {shown.error && !retrying && (
          <>
            {!missing && (
              <button type="button" className="rounded-md bg-violet-600 px-4 py-3 text-white" onClick={() => {
                setRetrying(true);
                void load().finally(() => setRetrying(false));
              }}>
                Try again
              </button>
            )}
            <Link to="/" className="py-3 text-violet-400 hover:underline">Creator Toolset</Link>
          </>
        )}
      </div>
    );
  }

  const version = view.asset.versions.find((v) => v.n === pickedN) ?? view.asset.versions.at(-1);
  if (!version) return null;
  return (
    <Review
      key={`${view.asset.id}:${version.n}:${version.createdAt}:${params.get("c") ?? ""}`}
      view={view}
      setView={setView}
      api={api}
      n={version.n}
      focusId={params.get("c")}
      faceAt={params.get("face") === null ? null : Number(params.get("face"))}
      pickVersion={(n) => setPicked({ n, search: params.toString() })}
      reload={load}
      text={typed.base === base ? typed.text : ""}
      setText={(text, onlyOver) => setTyped((t) => (onlyOver === undefined || (t.base === base && t.text === onlyOver) ? { base, text } : t))}
    />
  );
}

type Api = ReturnType<typeof reviewApi>;

function Review({
  view,
  setView,
  api,
  n,
  focusId,
  faceAt,
  pickVersion,
  reload,
  text,
  setText,
}: {
  view: ReviewView;
  setView: React.Dispatch<React.SetStateAction<ReviewView | null>>;
  api: Api;
  n: number;
  /** Comment to open on arrival. */
  focusId: string | null;
  /** ?face=<frame>: open the timeline's Face on that frame (the assistant's "refine my face") */
  faceAt?: number | null;
  pickVersion: (n: number) => void;
  reload: () => Promise<void>;
  /** The comment being typed, kept by the page. */
  text: string;
  /** With `onlyOver`, the words change only while they are still those: a comment that lands after a switch of version does not clear what was typed since. */
  setText: (text: string, onlyOver?: string) => void;
}) {
  const { asset, manage } = view;
  const navigate = useNavigate();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [comparing, setComparing] = useState(false);
  // a screen recording from the Mac app: its Zoom & pointer editor (components/ScreenRecordingEditor.tsx)
  const [screenEditor, setScreenEditor] = useState(false);
  const version = asset.versions.find((v) => v.n === n)!;
  const fps = version.fps;
  const video = useRef<HTMLVideoElement>(null);
  const versionKey = `${asset.id}:${n}:${version.createdAt}`;
  const upgradeResume = useRef<{ forKey: string; time: number; playing: boolean; rate: number } | null>(null);
  const [buffering, setBuffering] = useState(false);
  useEffect(() => {
    upgradeResume.current = null;
    setBuffering(false);
  }, [versionKey]);
  const localInput = useRef<HTMLInputElement>(null);
  const [checkingFile, setCheckingFile] = useState(false);
  const [chosen, setChosen] = useState<ReviewOriginal>();
  const original = useMemo(() => chosen ?? reviewOriginal(version), [chosen, version]);
  const savePosition = () => {
    const el = video.current;
    if (!el) return;
    upgradeResume.current = {
      forKey: versionKey, time: scrubTarget.current ?? pendingSeek.current ?? el.currentTime,
      playing: !el.paused || scrubWasPlaying.current, rate: el.playbackRate,
    };
  };
  const play = useReviewPlay(
    api.media(version, "play"),
    version.status === "ready" ? original : undefined,
    {
      bytes: version.playBytes ?? version.bytes,
      enabled: version.status === "ready" && !version.removed,
      video,
      onBeforeUpgrade: savePosition,
    },
  );
  const chooseOriginal = async (file: File) => {
    if (!version.quick || !version.versionId) return;
    captureReviewFiles([file]);
    setCheckingFile(true);
    const match = await rememberOriginal(file, version).catch(() => undefined);
    if (!mounted.current) return;
    setCheckingFile(false);
    if (!match) return toast.error("Choose the original file for this version.");
    savePosition();
    setChosen(match);
  };
  const player = useRef<HTMLDivElement>(null);
  const composerBox = useRef<HTMLTextAreaElement>(null);
  const fillEl = useRef<HTMLDivElement>(null);
  const headEl = useRef<HTMLDivElement>(null);
  const timecodeEl = useRef<HTMLSpanElement>(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(version.duration);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  // the voice controls play the version's sound parts; the video is muted while they do
  const [voiceLive, setVoiceLive] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [natural, setNatural] = useState<number | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "open" | "done">("all");
  // a comment just sent: the list glides to it and it lights up
  const [flash, setFlash] = useState<string | null>(null);
  useEffect(() => {
    if (!flash) return;
    document.getElementById(`c-${flash}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    const t = window.setTimeout(() => setFlash(null), 1800);
    return () => clearTimeout(t);
  }, [flash]);
  const [name, setName] = useState(reviewerName);
  const guest = !view.user;
  const me = useMe();
  // a signed-in account set to Read: looks and reads only (a share link's reviewer with no account keeps commenting)
  // Read locks the page. A plain browser is not locked: a cut is commented on and approved there, and nothing else
  const locked = !!view.user && !canChange(me && { ...me, viewOnly: undefined }, "review");
  // the AI Editor's version this is: its edit and draft (an older plug-in filed `edit` instead), for Use this voice
  const made = version.draft ?? (version.edit ? { edit: version.edit.project, name: version.edit.draft } : undefined);
  const slots = useMemo(() => reviewSlotsFor(me, webPlugins), [me]);
  // plug-in slots: their chips above the box, their data for the next comment, their ⌘Z (see lib/review-slots.ts)
  const [, setSlotTick] = useState(0);
  const bridge = useMemo(() => new ReviewSlotBridge(() => setSlotTick((t) => t + 1)), []);
  const slotCtx = { asset, version, manage: manage && !locked, api, reload, player: { video: () => video.current, seek: (t: number, scrub?: boolean) => seek(t, scrub), pause: () => pause() } };
  // each plug-in's slot functions, plus what its open comments on this version already sent (its panel shows them)
  const bindSlot = (pluginId: string) => ({
    ...bridge.bind(pluginId),
    sent: view.comments
      .filter((c) => c.version === version.n && !c.parentId && !c.resolved && c.plugins?.[pluginId] !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((c) => ({ id: c.id, data: c.plugins![pluginId] })),
  });

  // ---- composer ----
  // a plug-in that writes a placeholder's words reads what is typed here
  useEffect(() => bridge.setComposerText(text), [bridge, text]);
  const plugged = bridge.payload() !== undefined;
  const [withTime, setWithTime] = useState(true);
  const [rangeIn, setRangeIn] = useState<number | null>(null);
  // a range's end: set (drawn on the timeline, or O), else wherever the playhead is when you post
  const [rangeOut, setRangeOut] = useState<number | null>(null);
  const clearRange = () => {
    setRangeIn(null);
    setRangeOut(null);
  };
  // the timeline clip the comment being written is about (anyone who can comment picks it on the timeline)
  const [anchors, setAnchors] = useState<ReviewAnchor[]>([]);
  const anchor = anchors[0] ?? null;
  const setAnchor = (a: ReviewAnchor | null) => setAnchors(a ? [a] : []);
  useEffect(() => setAnchors([]), [n]);
  // a range only runs forwards: while its
  // end follows the playhead, a playhead behind the start moves the start there
  if (rangeIn !== null && rangeOut === null && time < rangeIn) setRangeIn(time);
  const [drawMode, setDrawMode] = useState(false);
  const [color, setColor] = useState(COLORS[0]);
  const [draft, setDraft] = useState<Stroke[]>([]);
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState("");
  // references for the comment being written, uploaded as they're added (to this version)
  const [refs, setRefs] = useState<{ key: string; n: number; name: string; ref?: ReviewRef; error?: string }[]>([]);
  const attached = refs.filter((x) => x.n === n);
  const uploadingRefs = attached.some((x) => !x.ref && !x.error);
  const refIds = attached.flatMap((x) => (x.ref ? [x.ref.id] : []));
  const refFailed = attached.find((x) => x.error);
  const refInput = useRef<HTMLInputElement>(null);
  const [dropping, setDropping] = useState(false);
  const dropTimer = useRef(0);
  const attach = (files: File[]) => {
    for (const file of files) {
      const key = crypto.randomUUID();
      setRefs((l) => [...l, { key, n, name: file.name }]);
      api.uploadRef(n, file).then(
        (ref) => setRefs((l) => l.map((x) => (x.key === key ? { ...x, ref } : x))),
        (e: Error) => setRefs((l) => l.map((x) => (x.key === key ? { ...x, error: e.message } : x))),
      );
    }
  };
  useEffect(() => {
    setPic({ z: 1, x: 0, y: 0 }); // a new version starts unzoomed
  }, [n]);

  // ---- playback ----
  const scrubbingRef = useRef(false);
  const scrubWasPlaying = useRef(false);
  const transientPauseRef = useRef(false);
  // a speed from the 1/3 keys (they pass play) lasts until a pause; the speed menu's choice stays
  const keySpeed = useRef(false);
  const playWhenReady = useRef(false);
  const pause = () => {
    playWhenReady.current = false;
    if (upgradeResume.current) upgradeResume.current.playing = false;
    const resumePending = scrubWasPlaying.current || transientPauseRef.current;
    scrubWasPlaying.current = false;
    scrubbingRef.current = false;
    transientPauseRef.current = false;
    const el = video.current;
    if (el && !el.paused) el.pause();
    else if (resumePending || !play.src) setPlaying(false);
    if (keySpeed.current) {
      keySpeed.current = false;
      targetRateRef.current = 1;
      setSpeed(1);
      if (el) syncVideoRate(el, 1);
    }
  };
  // a plug-in's preview (ReviewPlayPlan, lib/review-play.ts): the player skips, holds and follows it while it plays
  const plan = bridge.plan();
  // 1/2/3 control playback speed (1 toggles 0.5×/1×, 2 resets to 1×, 3 toggles 1.5×/2×); J/L shuttle 1×, 2×, 4×, 8× each way
  const [shuttle, setShuttle] = useState(0);
  const effectiveSpeed = shuttle > 0 ? shuttle : speed;
  const targetRateRef = useRef(1);
  targetRateRef.current = effectiveSpeed;
  const planSeekRef = useRef<(to: number) => void>(() => {});
  const { holding, endHold } = usePlanFollow(video, plan, time, playing, effectiveSpeed, {
    scrubbing: scrubbingRef,
    onSeek: (to) => planSeekRef.current(to),
  });
  // the timeline's edits with their sound from the originals (the plan's `sound`): disabled at non-1x so <video> preserves voice pitch
  const editSound = useEditSound(video, plan, holding, effectiveSpeed === 1);
  useEffect(() => (playing ? holdWaves() : undefined), [playing]);
  const pf = time * fps;
  const frameNow = plan?.frames.find((r) => pf >= r.from && pf < r.to);
  const lookNow = plan?.looks?.find((r) => pf >= r.from && pf < r.to);
  const clampRate = (rate: number) => Math.min(8, Math.max(0.25, Number.isFinite(rate) ? rate : 1));
  const syncVideoRate = (el: HTMLVideoElement, rate = targetRateRef.current) => {
    const base = clampRate(rate);
    const shot = plan ? rateAt(plan, el.currentTime * (plan.fps || 25)) : 1;
    const next = Number.isFinite(shot) && shot > 0 ? base * shot : base;
    el.defaultPlaybackRate = next;
    // Writing playbackRate mid-seek can wedge AVFoundation in WKWebView; onSeeked re-applies targetRateRef
    if (!el.seeking && Math.abs(el.playbackRate - next) > 1e-3) el.playbackRate = next;
  };
  const applySpeed = (next: number, opts?: { play?: boolean }) => {
    endHold();
    resumeSound();
    keySpeed.current = !!opts?.play;
    const clamped = clampRate(next);
    targetRateRef.current = clamped;
    setShuttle(0);
    setSpeed(clamped);
    const el = video.current;
    if (!el || version.status !== "ready") return;
    syncVideoRate(el, clamped);
    if (opts?.play && el.paused) {
      setDrawMode(false);
      setSelected(null);
      void el.play().catch(() => {});
    }
  };
  const rampUp = (x: number) => (x >= 4 ? 8 : x >= 2 ? 4 : x >= 1 ? 2 : 1);
  const shuttleTo = (n: number) => {
    endHold();
    resumeSound();
    const el = video.current;
    if (!el || version.status !== "ready") return;
    if (n > 0) {
      const clamped = clampRate(n);
      targetRateRef.current = clamped;
      setShuttle(clamped);
      syncVideoRate(el, clamped);
      if (el.paused) void el.play().catch(() => {});
    } else {
      targetRateRef.current = speed;
      setShuttle(n < 0 ? Math.max(-8, n) : 0);
      pause(); // may drop a key speed to 1
      syncVideoRate(el, targetRateRef.current);
    }
  };
  const clockMeta = useRef({ duration, fps, plan, liveRange: rangeIn !== null && rangeOut === null });
  clockMeta.current = { duration, fps, plan, liveRange: rangeIn !== null && rangeOut === null };
  const paintClock = useCallback((t: number) => {
    const { duration: d, fps: f } = clockMeta.current;
    const p = `${d ? Math.min(100, (t / d) * 100) : 0}%`;
    if (fillEl.current) fillEl.current.style.width = p;
    if (headEl.current) headEl.current.style.left = p;
    if (timecodeEl.current) timecodeEl.current.textContent = timecode(t, f);
  }, []);
  useEffect(() => {
    const el = video.current;
    if (shuttle >= 0 || !el) return;
    let last = performance.now();
    let lastReact = last;
    let at = el.currentTime;
    const id = window.setInterval(() => {
      const now = performance.now();
      at = Math.max(0, at - ((now - last) / 1000) * -shuttle);
      last = now;
      paintClock(at);
      // the decoder shows the frames it keeps up with; at 4× and up only keyframes
      if (!el.seeking && el.readyState >= 1) {
        if (shuttle <= -4 && typeof el.fastSeek === "function") el.fastSeek(at);
        else el.currentTime = at;
      }
      if (at <= 0 || now - lastReact >= 200) {
        lastReact = now;
        setTime(at);
      }
      if (at <= 0) setShuttle(0);
    }, 50);
    return () => clearInterval(id);
  }, [shuttle, paintClock]);
  const toggle = () => {
    endHold();
    resumeSound(); // sound made outside a click starts only after one
    const el = video.current;
    if (!el || version.status !== "ready") return;
    if (shuttle) {
      targetRateRef.current = speed;
      setShuttle(0);
      syncVideoRate(el, speed);
      if (shuttle < 0) return;
    }
    if (!play.src) {
      playWhenReady.current = !playWhenReady.current;
      setPlaying(playWhenReady.current);
      return;
    }
    if (el.paused && !scrubWasPlaying.current) {
      setDrawMode(false);
      setSelected(null);
      syncVideoRate(el, speed);
      void el.play().catch(() => {});
    } else {
      pause();
    }
  };

  useEffect(() => {
    if (!play.src || !playWhenReady.current || !video.current) return;
    playWhenReady.current = false;
    const el = video.current;
    void el.play().catch(() => {
      if (el === video.current && el.paused) setPlaying(false);
    });
  }, [play.src]);

  const pendingSeek = useRef<number | null>(null);
  const seekWatchdog = useRef<number | null>(null);
  const seekStartedAt = useRef(0);
  const slowSeek = useRef(false);
  const playSrcRef = useRef(play.src);
  playSrcRef.current = play.src;
  const preferFast = () => !isLocalSrc(playSrcRef.current) || slowSeek.current;
  const lastScrubSync = useRef(-1e9);
  const scrubTimer = useRef<number | null>(null);
  /** Where a drag last asked to be: the clock shows it while the picture skims keyframes (fastSeek). */
  const scrubTarget = useRef<number | null>(null);

  const scrubWaveHold = useRef<{ release: () => void; timer: number } | null>(null);
  const scrubPointerCleanup = useRef<(() => void) | null>(null);
  const lastVfc = useRef(0);
  const clearSeekWatchdog = () => {
    if (seekWatchdog.current !== null) {
      window.clearTimeout(seekWatchdog.current);
      seekWatchdog.current = null;
    }
  };
  const releaseScrubWaves = (delayMs: number) => {
    const cur = scrubWaveHold.current;
    if (!cur) return;
    window.clearTimeout(cur.timer);
    if (delayMs <= 0) {
      scrubWaveHold.current = null;
      cur.release();
    } else {
      cur.timer = window.setTimeout(() => {
        scrubWaveHold.current = null;
        cur.release();
      }, delayMs);
    }
  };
  const resumeAfterScrub = (v: HTMLVideoElement) => {
    if (!scrubWasPlaying.current) return;
    scrubWasPlaying.current = false;
    if (v.paused) {
      syncVideoRate(v);
      void v.play().catch(() => {
        transientPauseRef.current = false;
        setPlaying(false);
      });
    } else {
      transientPauseRef.current = false;
    }
  };
  const finishScrub = useCallback(() => {
    if (scrubPointerCleanup.current) {
      scrubPointerCleanup.current();
      scrubPointerCleanup.current = null;
    }
    scrubbingRef.current = false;
    releaseScrubWaves(150);
    const target = scrubTarget.current;
    scrubTarget.current = null;
    const settle = video.current;
    if (target !== null && settle) {
      if (settle.seeking) pendingSeek.current = target;
      else if (Math.abs(settle.currentTime - target) > 0.5 / (clockMeta.current.fps || 30)) {
        seekStartedAt.current = performance.now();
        settle.currentTime = target;
      }
    }
    if (scrubWasPlaying.current && settle && !settle.seeking && pendingSeek.current === null) {
      resumeAfterScrub(settle);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- syncVideoRate reads current refs
  }, []);
  planSeekRef.current = (to: number) => {
    const el = video.current;
    if (!el) return;
    paintClock(to);
    if (el.seeking) pendingSeek.current = to;
    else if (Math.abs(el.currentTime - to) > 0.005) el.currentTime = to;
  };
  useEffect(() => {
    pendingSeek.current = null;
    scrubbingRef.current = false;
    scrubWasPlaying.current = false;
    transientPauseRef.current = false;
    seekStartedAt.current = 0;
    slowSeek.current = false;
    clearSeekWatchdog();
    lastVfc.current = 0;
    setShuttle(0);
  }, [versionKey]);
  useEffect(() => {
    slowSeek.current = false;
  }, [play.src]);
  useEffect(() => () => {
    clearSeekWatchdog();
    if (scrubTimer.current !== null) window.clearTimeout(scrubTimer.current);
    if (scrubPointerCleanup.current) scrubPointerCleanup.current();
    releaseScrubWaves(0);
  }, []);

  const seek = useCallback(
    (t: number, scrub = false, immediate = false) => {
      if (!Number.isFinite(t)) return;
      endHold();
      const el = video.current;
      if (!el) return;
      if (scrub) {
        scrubbingRef.current = true;
        if (!scrubWaveHold.current) scrubWaveHold.current = { release: holdWaves(), timer: 0 };
        releaseScrubWaves(300);
        if (!scrubPointerCleanup.current) {
          const onEnd = () => {
            window.setTimeout(() => {
              if (scrubbingRef.current) finishScrub();
            }, 0);
          };
          window.addEventListener("pointerup", onEnd, true);
          window.addEventListener("pointercancel", onEnd, true);
          scrubPointerCleanup.current = () => {
            window.removeEventListener("pointerup", onEnd, true);
            window.removeEventListener("pointercancel", onEnd, true);
          };
        }
        // Pause AVFoundation during active drag-scrubbing so intermediate seeks don't fight CoreAudio time-pitch at 1.5x/2x
        if (!el.paused) {
          scrubWasPlaying.current = true;
          transientPauseRef.current = true;
          el.pause();
        }
      }
      const maxD = Number.isFinite(duration) && duration > 0 ? duration : Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
      const clamped = Math.max(0, maxD > 0 ? Math.min(t, Math.max(0, maxD - 0.001)) : t);
      if (!scrub) scrubbingRef.current = false;
      scrubTarget.current = scrub ? clamped : null;
      paintClock(clamped);
      if (el.seeking && (scrub || !immediate)) {
        // Coalesce rapid clicks and drags instead of aborting in-flight AVFoundation seeks/range reads
        pendingSeek.current = clamped;
        if (seekWatchdog.current === null) {
          seekWatchdog.current = window.setTimeout(() => {
            seekWatchdog.current = null;
            const next = pendingSeek.current;
            const v = video.current;
            if (next !== null && v && v.readyState >= 1) {
              pendingSeek.current = null;
              const exact = skimTo(v, next, scrubbingRef.current, preferFast());
              seekStartedAt.current = exact ? performance.now() : 0;
            }
          }, 250);
        }
      } else {
        clearSeekWatchdog();
        pendingSeek.current = el.readyState < 1 ? clamped : null;
        if (Math.abs(el.currentTime - clamped) > 0.005) {
          const exact = skimTo(el, clamped, scrubbingRef.current, preferFast());
          seekStartedAt.current = exact ? performance.now() : 0;
        }
      }
      if (!scrub) {
        if (scrubTimer.current !== null) {
          window.clearTimeout(scrubTimer.current);
          scrubTimer.current = null;
        }
        lastScrubSync.current = performance.now();
        setTime(clamped);
        finishScrub();
      } else {
        const now = performance.now();
        if (now - lastScrubSync.current >= 60) {
          lastScrubSync.current = now;
          setTime(clamped);
        } else if (scrubTimer.current === null) {
          scrubTimer.current = window.setTimeout(() => {
            scrubTimer.current = null;
            lastScrubSync.current = performance.now();
            setTime(scrubTarget.current ?? pendingSeek.current ?? el.currentTime);
          }, 60);
        }
      }
      setShuttle((sh) => (sh < 0 ? 0 : sh)); // a seek stops playing backwards
    },
    [duration, paintClock, finishScrub],
  );
  const step = (frames: number) => {
    endHold();
    const el = video.current;
    if (!el) return;
    pause();
    const from = pendingSeek.current ?? el.currentTime;
    seek(fps ? frameTime(frameAt(from, fps) + frames, fps) : from + frames / 30);
  };

  // Self-heal AVPlayer clock stalls in WKWebView after rapid timeline seeks/speed shifts so the viewer never has to stop & restart
  useEffect(() => {
    if (!playing || holding > 0 || shuttle < 0) return;
    let lastPos = -1;
    let stuck = 0;
    const id = window.setInterval(() => {
      const el = video.current;
      if (!el || el.paused || el.ended || el.seeking || pendingSeek.current !== null || scrubbingRef.current) {
        lastPos = el?.currentTime ?? -1;
        stuck = 0;
        return;
      }
      const localReady = el.readyState >= 2 && isLocalSrc(play.src);
      if (el.readyState < 3 && !localReady) {
        stuck = 0;
        return;
      }
      if (Math.abs(el.currentTime - lastPos) > 1e-4) {
        lastPos = el.currentTime;
        stuck = 0;
        return;
      }
      stuck++;
      if (stuck === 1) {
        syncVideoRate(el);
        void el.play().catch(() => {});
      } else if (stuck >= 2) {
        stuck = 0;
        transientPauseRef.current = true;
        el.pause();
        syncVideoRate(el);
        void el.play().catch(() => {
          transientPauseRef.current = false;
          setPlaying(false);
        });
      }
    }, 650);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- watches live video refs while playing
  }, [playing, holding, shuttle, play.src]);

  useEffect(() => {
    if (!playing) {
      lastVfc.current = 0;
      return;
    }
    const el = video.current;
    let lastSync = 0;
    let lastFrameT = el?.currentTime ?? 0;
    const update = (t: number, now: number) => {
      if (scrubbingRef.current || pendingSeek.current !== null || el?.seeking) return;
      lastVfc.current = performance.now();
      paintClock(t);
      // Trigger immediate React updates only on plan edit boundaries or live range drags; otherwise ~5 Hz
      const crossed = planBoundaryCrossed(clockMeta.current.plan, t, lastFrameT);
      lastFrameT = t;
      if (crossed || clockMeta.current.liveRange || now - lastSync >= 200) {
        lastSync = now;
        setTime(t);
      }
    };
    // the time of the frame on screen, not the video's clock (which runs up to a frame ahead):
    // the timeline edits drawn over the picture change exactly on its frames
    if (el && "requestVideoFrameCallback" in el) {
      let id = 0;
      const onFrame = (now: number, meta: VideoFrameCallbackMetadata) => {
        update(meta.mediaTime, now);
        id = el.requestVideoFrameCallback(onFrame);
      };
      id = el.requestVideoFrameCallback(onFrame);
      return () => el.cancelVideoFrameCallback(id);
    }
    let raf = 0;
    const tick = (now: number) => {
      update(video.current?.currentTime ?? 0, now);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, paintClock]);

  // a clicked button or slider never keeps the keys: after a press it lets go,
  // so Space, the arrows and Delete stay the player's and the timeline's. Text boxes keep theirs, and
  // menus and dialogs their own focus; Tab goes to the comment box, Shift+Tab still reaches everything.
  useEffect(() => {
    const up = () => setTimeout(() => { // after the press's own handlers
      const a = document.activeElement as HTMLElement | null;
      if (!a?.matches?.("button:not([aria-haspopup]), input[type=range], input[type=checkbox], [role=slider], [role=switch]")) return;
      if (a.closest("[role=menu], [role=dialog], [role=alertdialog], [role=listbox], [data-radix-popper-content-wrapper]")) return;
      a.blur();
    }, 0);
    window.addEventListener("pointerup", up, true);
    return () => window.removeEventListener("pointerup", up, true);
  }, []);

  // play, speed (1/2/3), shuttle (J/K/L) and step from the editor's keys (lib/nle/keys.ts)
  const keys = useKeymap();
  const onKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  onKeyRef.current = (e: KeyboardEvent) => {
    // a key the timeline took (EditTimeline, which listens first): C cuts there in Edit mode, not a comment
    if (e.defaultPrevented || comparing || screenEditor || typing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape" && rangeIn !== null) {
      clearRange();
      return;
    }
    const k = e.key.toLowerCase();
    const digit = /^Digit[123]$/.test(e.code) ? e.code[5] : e.key;
    if (!e.shiftKey && (digit === "1" || digit === "2" || digit === "3")) {
      e.preventDefault();
      if (e.repeat) return;
      if (digit === "1") applySpeed(speed === 0.5 && shuttle === 0 ? 1 : 0.5, { play: true });
      else if (digit === "2") applySpeed(1, { play: true });
      else applySpeed(speed === 1.5 && shuttle === 0 ? 2 : 1.5, { play: true });
      return;
    }
    const a = keyAction(e, keys);
    const second = Math.max(1, Math.round(fps || 30));
    if (a === "play") toggle();
    else if (a === "stop") shuttleTo(0);
    else if (a === "forward") {
      const now = shuttle > 0 ? shuttle : playing ? speed : 0;
      shuttleTo(now > 0 ? rampUp(now) : 1);
    } else if (a === "reverse") shuttleTo(shuttle < 0 ? -rampUp(-shuttle) : -1);
    else if (a === "start" || a === "end") seek(a === "start" ? 0 : duration);
    else if (a === "nudgeBack" || a === "nudgeBack5") step(a === "nudgeBack" ? -1 : -5);
    else if (a === "nudgeOn" || a === "nudgeOn5") step(a === "nudgeOn" ? 1 : 5);
    else if (a === "prevMarker" || a === "nextMarker") { // the comments are Review's markers
      const now = pendingSeek.current ?? video.current?.currentTime ?? time;
      const half = 0.5 / (fps || 30);
      const timed = shown.filter((c) => c.t !== undefined);
      const to = a === "nextMarker" ? timed.find((c) => c.t! > now + half) : [...timed].reverse().find((c) => c.t! < now - half);
      if (to) focusComment(to);
    }
    else if (a === "frameBack" || a === "secondBack") step(a === "frameBack" ? -1 : -second);
    else if (a === "frameOn" || a === "secondOn") step(a === "frameOn" ? 1 : second);
    else if (k === "m") setMuted((m) => !m);
    else if (k === "f") void fullscreen();
    else if (k === "c" || k === "enter") {
      if (!composerBox.current) useFeedback.setState({ on: true }); // beside the chats: the box opens in feedback mode, focused
      composerBox.current?.focus();
    }
    // Tab = straight into the comment box; Shift+Tab, menus and dialogs keep Tab's own job
    else if (k === "tab" && !e.shiftKey && composerBox.current
      && !(e.target as HTMLElement | null)?.closest?.("[role=menu], [role=dialog], [role=alertdialog], [role=listbox]")) {
      composerBox.current.focus();
    }
    else if (k === "i" || k === "o") { // in and out points: the comment's range (Resolve, Premiere)
      const now = video.current?.currentTime ?? time;
      setWithTime(true);
      if (k === "i") {
        setRangeIn(now);
        if (rangeOut !== null && rangeOut <= now) setRangeOut(null);
      } else if (rangeIn === null || rangeIn >= now) { // no start before here: the range starts here
        setRangeIn(now);
        setRangeOut(null);
      } else {
        setRangeOut(now);
      }
    }
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => onKeyRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ⌘Z / ⇧⌘Z: a plug-in's own edits (its undo history registers on the bridge)
  useEffect(() => {
    const onUndo = (e: KeyboardEvent) => {
      const z = e.key.toLowerCase();
      if (comparing || screenEditor || typing(e) || !(e.metaKey || e.ctrlKey) || e.altKey || (z !== "z" && z !== "y")) return;
      if (bridge.history(z === "y" || e.shiftKey)) e.preventDefault();
    };
    window.addEventListener("keydown", onUndo);
    return () => window.removeEventListener("keydown", onUndo);
  }, [bridge, comparing, screenEditor]);

  // a sent comment clears the plug-ins' chips and data
  const fullscreen = async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await player.current?.requestFullscreen().catch(() => {});
  };

  // ---- comments ----
  const all = view.comments.filter((c) => c.version === n);
  const threads = all
    .filter((c) => !c.parentId)
    .sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || a.createdAt - b.createdAt);
  const shown = threads.filter((c) => (filter === "all" ? true : filter === "done" ? c.resolved : !c.resolved));
  // beside the chats the comments column goes, and the comment box moves into the chat's place in feedback mode
  // (owner, 2026-11-16; lib/review-feedback)
  const besideChat = useChatShown();
  const feedbackOn = useFeedback((s) => s.on);
  const feedbackSlot = useFeedback((s) => s.slot);
  const offered = besideChat && !locked;
  const place = (box: React.ReactNode) => (!besideChat ? box : feedbackOn && feedbackSlot ? createPortal(box, feedbackSlot) : null);
  const replies = (id: string) => all.filter((c) => c.parentId === id).sort((a, b) => a.createdAt - b.createdAt);
  const sel = threads.find((c) => c.id === selected);
  const frameTol = fps ? 1 / fps : 0.05;
  const overlay: Stroke[] =
    drawMode || draft.length
      ? draft
      : sel?.drawing && !playing && sel.t !== undefined && Math.abs(time - sel.t) < frameTol
        ? sel.drawing
        : [];

  // how many comments sit on each timeline clip, and a click on a clip's count goes through them, newest first
  const pinKey = (a: ReviewAnchor) => `${a.track}:${a.rec}`;
  const clipsOf = (c: ReviewComment) => (c.anchors ?? (c.anchor ? [c.anchor] : []));
  const pins = threads.reduce<Record<string, number>>((acc, c) => {
    for (const k of new Set(clipsOf(c).map(pinKey))) acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});
  type Clip = { track: string; rec: number; len: number; label: string };
  const clipOf = (i: Clip): ReviewAnchor => ({ track: i.track, rec: i.rec, len: i.len, label: i.label });
  const shownClips = anchors.length ? anchors : sel ? clipsOf(sel) : [];
  const timelinePin = {
    selected: shownClips[0] ? pinKey(shownClips[0]) : null,
    marked: shownClips.slice(1).map(pinKey),
    pins,
    onSelect: (item: Clip | null, group?: Clip[], editing?: boolean) => {
      setAnchors(!item ? [] : group && group.length > 1 ? group.map(clipOf) : [clipOf(item)]);
      // a clip picked to comment on takes the typing; one picked in Edit mode leaves the keys with the timeline
      if (item && !editing) composerBox.current?.focus();
    },
    onPin: (key: string) => {
      const on = threads.filter((c) => clipsOf(c).some((a) => pinKey(a) === key)).sort((a, b) => b.createdAt - a.createdAt);
      if (!on.length) return;
      const c = on[(on.findIndex((x) => x.id === selected) + 1) % on.length]!;
      setFilter((f) => (f === "done" && !c.resolved ? "all" : f === "open" && c.resolved ? "all" : f));
      focusComment(c);
      setFlash(c.id);
    },
    // the comment being written's range, else the picked comment's; a drag across the lanes sets it
    range: rangeIn !== null ? [rangeIn, rangeOut ?? time] as [number, number]
      : sel?.t !== undefined && sel.tEnd !== undefined ? [sel.t, sel.tEnd] as [number, number] : null,
    onRange: (from: number, to: number) => {
      pause();
      setWithTime(true);
      setRangeIn(from);
      setRangeOut(to);
      seek(to);
      composerBox.current?.focus();
    },
    onClearRange: clearRange,
  };

  const focusComment = (c: ReviewComment) => {
    setSelected(c.id);
    if (c.t !== undefined) {
      pause();
      seek(c.t, false, true); // a comment supersedes a stalled range read immediately
    }
    document.getElementById(`c-${c.id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };

  const arrived = useRef(false);
  useEffect(() => {
    if (arrived.current || !play.src) return; // the player's src first: in the Mac app it waits for where the file is
    arrived.current = true;
    const c = threads.find((x) => x.id === focusId);
    if (c) focusComment(c);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once when play.src resolves
  }, [play.src, focusId, view.comments]);

  const patchComments = (fn: (list: ReviewComment[]) => ReviewComment[]) =>
    setView((v) => (v ? { ...v, comments: fn(v.comments) } : v));

  const focusRef = useRef(focusComment);
  focusRef.current = focusComment;
  const patchRef = useRef(patchComments);
  patchRef.current = patchComments;
  const returnToTimeline = () => {
    composerBox.current?.blur();
    if (player.current) player.current.focus({ preventScroll: true });
    else (document.activeElement as HTMLElement | null)?.blur();
  };

  useEffect(() => {
    if (!offered) {
      useFeedback.setState({ count: null, current: null });
      return;
    }
    const vThreads = view.comments
      .filter((c) => c.version === n && !c.parentId)
      .sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || a.createdAt - b.createdAt);
    useFeedback.setState({
      count: vThreads.length,
      current: {
        asset: asset.id,
        n,
        title: asset.name,
        href: `/review/${asset.id}?v=${n}`,
        comments: vThreads,
        focus: (c) => focusRef.current(c),
        patch: (fn) => patchRef.current(fn),
      },
    });
  }, [offered, asset.id, asset.name, n, view.comments]);
  useEffect(() => () => useFeedback.setState({ count: null, current: null }), []);

  const needName = () => {
    if (!guest || name.trim()) return false;
    setPostError("Add your name first");
    document.getElementById("review-name")?.focus();
    return true;
  };

  const post = async () => {
    if (posting || uploadingRefs || (!text.trim() && !draft.length && !refIds.length && !plugged) || needName()) return;
    const plugins = bridge.payload();
    const pluginsWhy = payloadError(plugins);
    if (pluginsWhy) {
      setPostError(pluginsWhy);
      return;
    }
    const need = bridge.textNeeded();
    if (need && !text.trim()) {
      setPostError(need);
      return;
    }
    const at = video.current?.currentTime ?? time;
    const timed = withTime || draft.length > 0;
    const [a, b] = rangeIn === null ? [at, undefined] : [Math.min(rangeIn, rangeOut ?? at), Math.max(rangeIn, rangeOut ?? at)];
    // Snap keys back to the player/timeline immediately on Enter — don't wait for the POST round-trip
    returnToTimeline();
    setPosting(true);
    setPostError("");
    try {
      if (guest) setReviewerName(name.trim());
      const c = await api.comment({
        version: n,
        text: text.trim(),
        ...(timed ? { t: a, ...(b !== undefined && b > a ? { tEnd: b } : {}) } : {}),
        ...(draft.length ? { drawing: draft } : {}),
        ...(guest ? { author: name.trim() } : {}),
        ...(refIds.length ? { refs: refIds } : {}),
        ...(plugins ? { plugins } : {}),
        ...(anchor ? { anchor, ...(anchors.length > 1 ? { anchors } : {}) } : {}),
      });
      patchComments((l) => [...l, c]);
      setAnchor(null);
      setText("", text);
      setRefs([]);
      setDraft([]);
      setDrawMode(false);
      clearRange();
      bridge.sent();
      setSelected(c.id);
      setFilter((f) => (f === "done" ? "all" : f));
      setFlash(c.id);
      if (offered) {
        useFeedback.setState({ added: { asset: asset.id, n, id: c.id, at: Date.now() } });
        window.setTimeout(() => {
          useFeedback.setState((s) => (s.added?.id === c.id ? { added: null } : s));
        }, 1800);
      }
    } catch (e) {
      setPostError((e as Error).message);
      composerBox.current?.focus();
    } finally {
      setPosting(false);
    }
  };

  const reply = async (parentId: string, body: string) => {
    if (needName()) return false;
    if (guest) setReviewerName(name.trim());
    const c = await api.comment({ version: n, text: body, parentId, ...(guest ? { author: name.trim() } : {}) });
    patchComments((l) => [...l, c]);
    return true;
  };
  const edit = async (id: string, patch: { text?: string; resolved?: boolean }) => {
    const c = await api.editComment(id, patch);
    patchComments((l) => l.map((x) => (x.id === id ? c : x)));
  };
  const remove = async (id: string) => {
    if (!(await confirmDialog({ title: "Delete this comment?", body: "Its replies are deleted too.", ok: "Delete", danger: true, deleting: true }))) return;
    await api.deleteComment(id);
    patchComments((l) => l.filter((x) => x.id !== id && x.parentId !== id));
  };
  const approve = async (status: Approval) => {
    if (needName()) return;
    if (guest) setReviewerName(name.trim());
    const was = asset.approval.status;
    const put = async (to: Approval) => {
      const a = await api.approve(to, guest ? name.trim() : undefined);
      setView((v) => (v ? { ...v, asset: { ...v.asset, approval: a.approval, versions: a.versions } } : v));
      return a.finals;
    };
    const finals = await put(status);
    if (finals && "error" in finals) toast.error(`Approved, not in Finals: ${finals.error}`);
    // a reviewer on a share link may only approve or ask for changes, so there is no way back for them to take
    if (manage && was !== status) undoable(`set to ${APPROVAL[status].label}${finals && "pieceId" in finals ? " and sent to Finals" : ""}`, () => put(was));
  };

  // ---- fit the video box to the stage so drawings line up with the picture ----
  const stage = useRef<HTMLDivElement>(null);
  // the picture's size and top-left in the stage, and the stage's size
  const [fit, setFit] = useState({ w: 0, h: 0, ox: 0, oy: 0, sw: 0, sh: 0 });
  const aspect = natural ?? (version.width && version.height ? version.width / version.height : 16 / 9);
  // rulers and guides, this viewer's own
  const [rulers, setRulers] = useState(() => PictureRulers.load().on);
  const [guides, setGuides] = useState<Guide[]>(() => PictureRulers.load().guides);
  useEffect(() => PictureRulers.save({ on: rulers, guides }), [rulers, guides]);
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => {
      const pad = rulers ? RULER : 0; // the picture sits clear of the rulers
      const [cw, ch] = [el.clientWidth - pad, el.clientHeight - pad];
      const w = Math.max(0, Math.min(cw, ch * aspect));
      setFit({ w, h: w / aspect, ox: pad + (cw - w) / 2, oy: pad + (ch - w / aspect) / 2, sw: el.clientWidth, sh: el.clientHeight });
    };
    measure(); // now, not only when a resize is reported
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [aspect, rulers]);

  // ---- zoom into the picture: ⌥ + scroll or a pinch over it, drag (or middle-drag) to move it, the % button fits;
  // the picture always covers its own frame ----
  const wrap = useRef<HTMLDivElement>(null);
  const [pic, setPic] = useState({ z: 1, x: 0, y: 0 });
  const picNow = useRef({ pic, fit });
  useLayoutEffect(() => {
    picNow.current = { pic, fit };
  });
  const picAt = (z: number, x: number, y: number, f = fit) => ({
    z, x: Math.min(0, Math.max(-(z - 1) * f.w, x)), y: Math.min(0, Math.max(-(z - 1) * f.h, y)),
  });
  /** by `factor` about a point on screen (the middle of the picture without one) */
  const zoomPic = (factor: number, cx?: number, cy?: number) => {
    const w = wrap.current;
    if (!w) return;
    const { pic: p, fit: f } = picNow.current;
    const st = (w.offsetParent as HTMLElement | null)?.getBoundingClientRect();
    const [ox, oy] = [(st?.left ?? 0) + w.offsetLeft, (st?.top ?? 0) + w.offsetTop]; // where the unzoomed picture sits (layout, not the transform)
    const [sx, sy] = [cx ?? ox + f.w / 2, cy ?? oy + f.h / 2];
    const [px, py] = [(sx - ox - p.x) / p.z, (sy - oy - p.y) / p.z];
    const z = Math.min(8, Math.max(1, p.z * factor));
    const next = picAt(z, sx - ox - z * px, sy - oy - z * py, f);
    picNow.current = { pic: next, fit: f }; // wheel events come faster than renders: the next one builds on this
    setPic(next);
  };
  const zoomPicRef = useRef(zoomPic);
  useLayoutEffect(() => {
    zoomPicRef.current = zoomPic;
  });
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!(e.altKey || (e.ctrlKey && !e.metaKey))) return; // ⌥ + scroll, or a pinch (sent as Ctrl)
      e.preventDefault();
      zoomPicRef.current(Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.006), e.clientX, e.clientY);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  const panFrom = useRef<{ x0: number; y0: number; x: number; y: number } | null>(null);
  const panned = useRef(false); // a drag that moved the picture isn't a click on it (play / pause)

  const stroke = useRef<Stroke | null>(null);
  const point = (e: ReactPointerEvent<SVGSVGElement>): [number, number] => {
    const r = e.currentTarget.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };

  return (
    <div
      data-fills-window
      className="flex h-dvh flex-col bg-zinc-950 text-zinc-200"
      // a file dropped anywhere on the page (textbox included) attaches to the comment
      // being written; a near miss used to open the image in the tab instead
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDropping(true);
        clearTimeout(dropTimer.current);
        // dragover repeats while a drag is over the page (≤ 550 ms apart); silence = it left
        dropTimer.current = window.setTimeout(() => setDropping(false), 600);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDropping(false);
        if (!locked) attach([...e.dataTransfer.files]);
      }}
    >
      <Header
        view={view}
        setView={setView}
        locked={locked}
        n={n}
        pickVersion={pickVersion}
        reload={reload}
        api={api}
        approve={approve}
        comments={view.comments}
        onCompare={() => {
          pause();
          setComparing(true);
        }}
        onZoom={() => {
          pause();
          setScreenEditor(true);
        }}
        actions={slots.actions}
        slotCtx={slotCtx}
        bind={bindSlot}
      />
      {/* the plug-ins' panels */}
      <ReviewPanelSlots slots={slots.panels} ctx={slotCtx} bind={bindSlot} />
      {comparing && (
        <ReviewCompare
          versions={asset.versions.filter((v) => v.status === "ready" && !v.removed)}
          media={(x) => api.media(asset.versions.find((v) => v.n === x)!, "play")}
          n={n}
          start={video.current?.currentTime ?? time}
          onClose={() => setComparing(false)}
        />
      )}
      {screenEditor && (
        <ScreenRecordingEditor
          key={`${asset.id}:${version.n}`}
          source={reviewSource(asset.id, version, play.src)}
          meta={{ name: version.name, duration: version.duration, width: version.width, height: version.height }}
          href={`/review/${asset.id}`}
          onClose={() => setScreenEditor(false)}
          actions={[
            {
              label: "Make the next version",
              primary: true,
              title: "Renders it on this computer and adds it to this video as the next version",
              run: async ({ blob, name, workspace }, progress, signal) => {
                const made = await uploadReviewFile(
                  new File([blob], `${name}.mp4`, { type: "video/mp4" }),
                  (pct) => progress("Uploading", pct),
                  { assetId: asset.id, workspace, signal },
                );
                signal.throwIfAborted();
                const top = made.versions.at(-1);
                if (mounted.current && window.location.pathname === `/review/${asset.id}` && (!workspace || currentWorkspace() === workspace)) {
                  setScreenEditor(false);
                  void reload().then(() => top && pickVersion(top.n));
                } else {
                  if (!workspace || currentWorkspace() === workspace) void reload();
                  toast.success("New version uploaded to Review", {
                    action: { label: "Open", onClick: () => openInWorkspace(navigate, `/review/${asset.id}${top ? `?v=${top.n}` : ""}`, workspace) },
                  });
                }
              },
            },
          ]}
        />
      )}

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* ---------- player ---------- */}
        <div ref={player} tabIndex={-1} className="flex min-h-0 min-w-0 flex-col bg-zinc-900 outline-none dark:bg-black lg:flex-1">
          <div ref={stage} style={rulers ? { paddingLeft: RULER, paddingTop: RULER } : undefined}
            className="relative flex h-[40dvh] items-center justify-center overflow-hidden lg:h-auto lg:min-h-0 lg:flex-1">
            {version.status === "ready" && !version.removed && (
              // the viewer's tools, top left
              <div className="absolute z-30 hidden items-center gap-1 text-xs text-zinc-300 sm:flex"
                style={{ left: (rulers ? RULER : 0) + 8, top: (rulers ? RULER : 0) + 8 }}>
                <div className="flex items-center rounded-md bg-zinc-950/80 shadow" title="Zoom into the picture: ⌥ + scroll or pinch over it, drag to move it">
                  <button aria-label="Zoom out" title="Zoom out" onClick={() => zoomPic(1 / 1.5)} disabled={pic.z <= 1}
                    className="rounded-l-md px-2 py-1 hover:bg-zinc-800 disabled:opacity-30">−</button>
                  <button onClick={() => setPic({ z: 1, x: 0, y: 0 })} title="Fit the picture"
                    className="w-12 py-1 text-center tabular-nums hover:bg-zinc-800">{Math.round(pic.z * 100)}%</button>
                  <button aria-label="Zoom in" title="Zoom in" onClick={() => zoomPic(1.5)} disabled={pic.z >= 8}
                    className="px-2 py-1 hover:bg-zinc-800 disabled:opacity-30">+</button>
                  <button aria-label="Fit the picture" title="Fit the picture" onClick={() => setPic({ z: 1, x: 0, y: 0 })}
                    disabled={pic.z === 1} className="rounded-r-md px-2 py-1.5 hover:bg-zinc-800 disabled:opacity-30">
                    <RotateCcw className="h-3 w-3" />
                  </button>
                </div>
                <button aria-pressed={rulers} onClick={() => setRulers((r) => !r)}
                  title={rulers ? "Hide rulers and guides" : "Show rulers"}
                  className={cn("rounded-md px-2 py-1.5 shadow", rulers ? "bg-violet-600 text-white" : "bg-zinc-950/80 hover:bg-zinc-800")}>
                  <Ruler className="h-3 w-3" />
                </button>
                {rulers && guides.length > 0 && (
                  <button onClick={() => setGuides([])}
                    className="rounded-md bg-zinc-950/80 px-2 py-1 shadow hover:bg-zinc-800">Clear guides</button>
                )}
              </div>
            )}
            {rulers && version.status === "ready" && !version.removed && (
              <PictureRulers fit={fit} pic={pic} guides={guides} setGuides={setGuides}
                px={{ w: version.width || 1080, h: version.height || 1920 }} />
            )}
            {version.removed ? (
              <div className="flex flex-col items-center gap-3 px-6 text-center text-sm text-zinc-400">
                <span className="block h-[30dvh] overflow-hidden rounded bg-zinc-900 opacity-40" style={{ aspectRatio: `${version.width || 9} / ${version.height || 16}` }}>
                  <Picture src={api.media(version, "thumb")} alt="" className="h-full w-full object-contain" />
                </span>
                {versionLabel(version)}'s video was deleted to save space.
              </div>
            ) : version.status === "ready" ? (
              <div ref={wrap} data-media-group className={cn("relative bg-black", "overflow-hidden", pic.z > 1 && !drawMode && "cursor-grab active:cursor-grabbing")}
                style={{ width: fit.w, height: fit.h, ...(pic.z > 1 ? { transform: `translate(${pic.x}px, ${pic.y}px) scale(${pic.z})`, transformOrigin: "0 0" } : {}) }}
                onPointerDown={(e) => {
                  panned.current = false;
                  if (drawMode || (e.target as HTMLElement).closest("button")) return;
                  if (e.button === 1 || (e.button === 0 && pic.z > 1)) {
                    if (e.button === 1) e.preventDefault();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    panFrom.current = { x0: e.clientX, y0: e.clientY, x: pic.x, y: pic.y };
                  }
                }}
                onPointerMove={(e) => {
                  const p = panFrom.current;
                  if (!p) return;
                  const [dx, dy] = [e.clientX - p.x0, e.clientY - p.y0];
                  if (!panned.current && Math.hypot(dx, dy) < 4) return;
                  panned.current = true;
                  setPic(picAt(pic.z, p.x + dx, p.y + dy));
                }}
                onPointerUp={() => (panFrom.current = null)}
                onPointerCancel={() => (panFrom.current = null)}>
                <video
                  ref={video}
                  // the Mac app's files are another origin: set crossOrigin before src so WebKit opens them with CORS enabled
                  crossOrigin={isLocalSrc(play.src) ? "anonymous" : undefined}
                  src={play.src}
                  onError={() => {
                    setBuffering(false);
                    play.onError();
                  }}
                  className="h-full w-full"
                  playsInline
                  preload="auto"
                  muted={muted || voiceLive || editSound.live || mutedAt(plan, time)}
                  style={frameNow || lookNow ? {
                    ...(frameNow && {
                      transform: `scale(${1 / frameNow.box.k}) translate(${-frameNow.box.x * 100}%, ${-frameNow.box.y * 100}%)`,
                      transformOrigin: "0 0",
                    }),
                    ...(lookNow && { filter: lookNow.filter }),
                  } : undefined}
                  onClick={() => (panned.current ? (panned.current = false) : toggle())}
                  onLoadStart={() => setBuffering(true)}
                  onWaiting={() => setBuffering(true)}
                  onLoadedData={() => setBuffering(false)}
                  onCanPlay={() => setBuffering(false)}
                  onPlaying={(e) => {
                    setBuffering(false);
                    syncVideoRate(e.currentTarget);
                  }}
                  onLoadedMetadata={(e) => {
                    const el = e.currentTarget;
                    if (el.videoWidth && el.videoHeight) setNatural(el.videoWidth / el.videoHeight);
                    if (Number.isFinite(el.duration)) setDuration(el.duration);
                    syncVideoRate(el);
                    const saved = upgradeResume.current;
                    if (saved) {
                      upgradeResume.current = null;
                      if (saved.forKey === versionKey) {
                        // a seek made while the cached copy loaded (a drag, a click) is newer than the saved place
                        const to = pendingSeek.current ?? saved.time;
                        pendingSeek.current = null;
                        if (to > 0 && (!Number.isFinite(el.duration) || to < el.duration)) {
                          el.currentTime = to;
                        }
                        syncVideoRate(el);
                        if (saved.playing) void el.play().catch(() => {});
                        return;
                      }
                    }
                    const queued = pendingSeek.current;
                    if (queued !== null) {
                      pendingSeek.current = null;
                      if (Math.abs(el.currentTime - queued) > 0.005) el.currentTime = queued;
                    }
                  }}
                  onTimeUpdate={(e) => {
                    const el = e.currentTarget;
                    if (el.readyState >= 3) setBuffering(false);
                    if (pendingSeek.current !== null || scrubbingRef.current || el.seeking) return;
                    // rVFC drives the clock while playing, unless WKWebView stalls rVFC after a speed change or seek
                    if (playing && performance.now() - lastVfc.current < 300) return;
                    const t = el.currentTime;
                    paintClock(t);
                    setTime(t);
                  }}
                  onSeeked={(e) => {
                    const el = e.currentTarget;
                    clearSeekWatchdog();
                    setBuffering(false);
                    if (seekStartedAt.current > 0) {
                      slowSeek.current = performance.now() - seekStartedAt.current > 120;
                      seekStartedAt.current = 0;
                    }
                    const next = pendingSeek.current;
                    if (next !== null) {
                      pendingSeek.current = null;
                      if (Math.abs(el.currentTime - next) > 0.005) {
                        const exact = skimTo(el, next, scrubbingRef.current, preferFast());
                        seekStartedAt.current = exact ? performance.now() : 0;
                        return;
                      }
                    }
                    syncVideoRate(el);
                    const t = scrubTarget.current ?? el.currentTime; // a skim lands on a keyframe: the clock stays on the cursor
                    paintClock(t);
                    setTime(t);
                    if (!scrubbingRef.current && scrubWasPlaying.current) resumeAfterScrub(el);
                  }}
                  onPlay={() => {
                    scrubbingRef.current = false;
                    transientPauseRef.current = false;
                    setPlaying(true);
                  }}
                  onPause={(e) => {
                    setBuffering(false);
                    if (transientPauseRef.current) {
                      transientPauseRef.current = false;
                      return;
                    }
                    scrubWasPlaying.current = false;
                    setPlaying(false);
                    const t = pendingSeek.current ?? e.currentTarget.currentTime;
                    paintClock(t);
                    setTime(t);
                  }}
                  onEnded={(e) => {
                    scrubWasPlaying.current = false;
                    scrubbingRef.current = false;
                    transientPauseRef.current = false;
                    setBuffering(false);
                    setPlaying(false);
                    setShuttle(0);
                    const t = e.currentTarget.currentTime;
                    paintClock(t);
                    setTime(t);
                  }}
                />
                {buffering && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25">
                    <Loader2 className="h-6 w-6 animate-spin text-zinc-200/80" />
                  </div>
                )}
                {/* an edit's talent shots from their camera originals, when it plays from them */}
                <OriginalsPicture video={video} plan={plan} holding={holding} filter={lookNow?.filter} />
                {plan && <PlanOverlay cards={plan.cards} fps={fps} time={time} holding={holding} playing={playing} rate={effectiveSpeed} />}
                <svg
                  viewBox="0 0 1 1"
                  preserveAspectRatio="none"
                  className={cn("absolute inset-0 h-full w-full", drawMode ? "cursor-crosshair touch-none" : "pointer-events-none")}
                  onPointerDown={(e) => {
                    if (!drawMode) return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    stroke.current = { color, points: [point(e)] };
                    setDraft((d) => [...d, stroke.current!]);
                  }}
                  onPointerMove={(e) => {
                    const s = stroke.current;
                    if (!s) return;
                    const next = { ...s, points: [...s.points, point(e)] };
                    stroke.current = next;
                    setDraft((d) => [...d.slice(0, -1), next]);
                  }}
                  onPointerUp={() => (stroke.current = null)}
                >
                  {overlay.map((s, i) => (
                    <polyline
                      key={i}
                      points={s.points.map(([x, y]) => `${x},${y}`).join(" ")}
                      fill="none"
                      stroke={s.color}
                      strokeWidth={4}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                </svg>
              </div>
            ) : version.status === "processing" ? (
              // keyed: the video that replaces it is a new box, not this one growing
              <div key="processing" className="flex flex-col items-center gap-3 text-sm text-zinc-400">
                <span className="h-1 w-48 overflow-hidden rounded-full bg-zinc-800">
                  <span className="block h-full bg-violet-500 transition-[width] duration-500" style={{ width: `${Math.round(version.progress * 100)}%` }} />
                </span>
                Preparing · {Math.round(version.progress * 100)}%
                {manage && <PrepareAction run={() => stopReview(asset.id)} label="Stop" busy="Stopping" failed="Could not stop" onDone={reload} />}
              </div>
            ) : (
              <p className="flex max-w-md items-center gap-2 px-6 text-sm text-red-400">
                <TriangleAlert className="h-4 w-4 shrink-0" /> {version.error || "Could not prepare this version. Upload it again."}
                {manage && <PrepareAction run={() => retryReview(asset.id)} label="Retry" busy="Queueing" failed="Could not retry" onDone={reload} />}
              </p>
            )}
          </div>

          <Timeline
            duration={duration}
            time={time}
            threads={threads}
            selected={selected}
            rangeIn={rangeIn}
            rangeOut={rangeOut}
            fillRef={fillEl}
            headRef={headEl}
            sprite={version.sprite && { url: api.media(version, "sprite"), ...version.sprite }}
            onSeek={(t, scrub) => {
              setSelected(null);
              seek(t, scrub);
            }}
            onPick={focusComment}
          />

          <div className="flex items-center gap-1 px-3 pb-2 text-zinc-300">
            <IconBtn label={playing ? "Pause (space)" : "Play (space)"} onClick={toggle}>
              {playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
            </IconBtn>
            <IconBtn label="Previous frame (←)" onClick={() => step(-1)}>
              <SkipBack className="h-4 w-4" />
            </IconBtn>
            <IconBtn label="Next frame (→)" onClick={() => step(1)}>
              <SkipForward className="h-4 w-4" />
            </IconBtn>
            <span className="ml-1 whitespace-nowrap font-mono text-sm tabular-nums">
              <span ref={timecodeEl}>{timecode(time, fps)}</span>
              <span className="hidden text-zinc-600 sm:inline"> / {timecode(duration, fps)}</span>
            </span>
            {fps > 0 && <span className="ml-2 hidden text-xs text-zinc-600 sm:inline">{fps} fps</span>}
            {manage && version.quick && version.versionId && macImports() && !isLocalSrc(play.src) && play.src && play.cacheStatus?.state !== "local" && (
              <>
                <button className="ml-2 text-xs text-zinc-400 hover:underline" disabled={checkingFile}
                  onClick={() => localInput.current?.click()}>
                  {checkingFile ? "Checking…" : "Use local file…"}
                </button>
                <input ref={localInput} type="file" hidden accept="video/*,audio/*,.mov,.mxf,.mkv" onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void chooseOriginal(file);
                }} />
              </>
            )}
            {play.cacheStatus?.state === "local" && (
              <span className="ml-2 hidden items-center gap-1 text-xs text-emerald-500/90 sm:inline-flex" title="Playing from this Mac">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                Local
              </span>
            )}
            {play.cacheStatus?.state === "ready" && (
              <span className="ml-2 hidden items-center gap-1 text-xs text-emerald-500/90 sm:inline-flex" title="Saved on this Mac: plays from here when you pause">
                <span className="h-1.5 w-1.5 rounded-full border border-emerald-500" />
                Cached
              </span>
            )}
            {play.cacheStatus?.state === "caching" && (
              <span className="ml-2 hidden items-center gap-1 text-xs tabular-nums text-zinc-400 sm:inline-flex" title="Downloading to local cache for smooth playback">
                <Loader2 className="h-3 w-3 animate-spin" />
                Streaming · Saving{play.cacheStatus.pct != null ? ` ${play.cacheStatus.pct}%` : "…"}
              </span>
            )}
            {(play.cacheStatus?.state === "disk_away" || play.cacheStatus?.state === "no_space") && (
              <span
                className="ml-2 hidden items-center gap-1 text-xs text-amber-400/90 sm:inline-flex"
                title={play.cacheStatus.state === "disk_away"
                  ? "Download disk isn't connected — streaming from the server"
                  : "Not enough free disk space to cache — streaming from the server"}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                Streaming
              </span>
            )}
            {shuttle !== 0 && (
              <span className="ml-2 rounded bg-violet-600/30 px-1.5 text-xs tabular-nums text-violet-200">
                {shuttle < 0 ? "◀◀" : "▶▶"} {Math.abs(shuttle)}×
              </span>
            )}
            <div className="ml-auto flex items-center gap-1">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button className="rounded px-2 py-1 text-xs tabular-nums hover:bg-zinc-800">{effectiveSpeed}×</button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  onCloseAutoFocus={(e) => {
                    e.preventDefault();
                    player.current?.focus({ preventScroll: true });
                  }}
                >
                  {SPEEDS.map((s) => (
                    <DropdownMenuItem key={s} onSelect={() => applySpeed(s)}>
                      {s}×
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <IconBtn label="Mute (m)" onClick={() => setMuted((m) => !m)}>
                {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
              </IconBtn>
              <IconBtn label="Fullscreen (f)" onClick={() => void fullscreen()}>
                <Maximize className="h-4 w-4" />
              </IconBtn>
            </div>
          </div>

          {/* the timeline on a version with a timeline, under play/pause, so the controls sit by the picture (everyone; its edit tools are the managers') */}
          {version.status === "ready" && !version.removed && (
            <ReviewEdits {...slotCtx} {...bindSlot(REVIEW_TIMELINE_ID)} hooks={timelineHooks} pin={timelinePin} faceAt={faceAt} playUrl={play.src ?? null} />
          )}

          {/* no enhanced voice in the set (none is made before the finish): no lone Off button. A set from before `fx` offers its one */}
          {version.stems && version.stems.fx?.length !== 0 && version.status === "ready" && !version.removed && (
            <VoiceMix
              key={`${version.n}-${version.createdAt}`}
              video={video}
              stems={version.stems}
              url={(f) => api.stem(version, f)}
              muted={muted || editSound.live}
              onLive={setVoiceLive}
              save={made && !locked && !me?.viewOnly ? (mix, voice) => saveVoiceMix(made.edit, made.name, mix, voice).then(
                () => "Making the next version with this voice") : undefined}
            />
          )}

        </div>

        {/* ---------- comments ---------- */}
        <aside className={cn("flex min-h-0 flex-1 flex-col border-zinc-900 lg:w-[380px] lg:flex-none lg:border-l", besideChat && "hidden")}>
          <div className={cn("flex items-center gap-1 border-b border-zinc-900 px-3 py-2 text-xs")}>
            {(["all", "open", "done"] as const).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={cn("rounded-md px-2.5 py-1 capitalize", filter === f ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:text-zinc-300")}
              >
                {f}
                <span className="ml-1 text-zinc-600">
                  {f === "all" ? threads.length : threads.filter((c) => (f === "done" ? c.resolved : !c.resolved)).length}
                </span>
              </button>
            ))}
          </div>

          <div className="clears-bubble min-h-0 flex-1 overflow-y-scroll px-3 py-2">
            {shown.length === 0 ? (
              <p className="px-2 py-10 text-center text-sm text-zinc-600">
                {threads.length ? `No ${filter} comments` : "No comments"}
              </p>
            ) : (
              shown.map((c) => (
                <Thread
                  key={c.id}
                  c={c}
                  replies={replies(c.id)}
                  fps={fps}
                  active={c.id === selected}
                  flash={c.id === flash}
                  manage={manage}
                  locked={locked}
                  refUrl={api.refUrl}
                  onPick={() => focusComment(c)}
                  onReply={(body) => reply(c.id, body)}
                  onEdit={edit}
                  onDelete={remove}
                />
              ))
            )}
          </div>

          {/* composer: drop (anywhere on the page) or paste images and videos in as references */}
          {/* in the window's bottom right corner: the assistant's bubble sits above this box, not over Send (dock-place.ts) */}
          {!locked && place(<div ref={cornerTaken} className={cn(!besideChat && "border-t border-zinc-900 p-3", dropping && "bg-[color-mix(in_srgb,var(--workspace-tint)_12%,transparent)] ring-2 ring-inset ring-[var(--workspace-tint)]")}>
            {guest && (
              <input
                id="review-name"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setPostError("");
                }}
                placeholder="Your name"
                maxLength={60}
                className="mb-2 w-full rounded-md border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-sm outline-none focus:border-[var(--workspace-tint)]"
              />
            )}
            {attached.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {attached.map((x) => (
                  <div
                    key={x.key}
                    title={x.error ?? x.name}
                    className={cn(
                      "relative flex h-12 w-12 items-center justify-center overflow-hidden rounded-md border bg-zinc-900",
                      x.error ? "border-red-500" : "border-zinc-800",
                    )}
                  >
                    {x.ref ? (
                      <Picture src={api.refUrl(n, x.ref.id, "look")} alt={x.name} className="h-full w-full object-cover" />
                    ) : x.error ? (
                      <TriangleAlert className="h-5 w-5 text-red-400" />
                    ) : (
                      <span className="h-full w-full animate-pulse bg-zinc-800" />
                    )}
                    <button
                      aria-label={`Remove ${x.name}`}
                      onClick={() => setRefs((l) => l.filter((y) => y.key !== x.key))}
                      className="absolute right-0 top-0 rounded-bl bg-zinc-950/80 px-1 text-xs leading-4 text-zinc-300 hover:text-zinc-50"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
            {refFailed && <p className="mb-2 text-xs text-red-400">{refFailed.name}: {refFailed.error}</p>}
            {anchor && (
              <div className="mb-2 flex items-center gap-2 rounded-md border border-[color-mix(in_srgb,var(--workspace-tint)_60%,transparent)] bg-[color-mix(in_srgb,var(--workspace-tint)_12%,transparent)] px-2 py-1 text-xs text-[var(--workspace-tint)] dark:text-white">
                <span className="min-w-0 flex-1 truncate">
                  {anchors.length > 1 ? `About ${anchors.length} clips: ${anchors.map((a) => a.label).join(", ")}` : `About ${anchor.label} (${anchor.track})`}
                </span>
                <button aria-label={anchors.length > 1 ? "Remove clips" : "Remove clip"} onClick={() => setAnchor(null)} className="rounded px-1 opacity-75 hover:opacity-100">×</button>
              </div>
            )}
            <textarea
              ref={composerBox}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={(e) => {
                if (!e.clipboardData.files.length) return;
                e.preventDefault();
                attach([...e.clipboardData.files]);
              }}
              onFocus={pause}
              autoFocus={besideChat}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void post();
                } else if (e.key === "Escape") { // the range and the picked item go too
                  clearRange();
                  returnToTimeline();
                }
              }}
              rows={3}
              placeholder={dropping ? "Drop to attach it to this comment" : drawMode ? "Draw on the frame, then say what to change" : besideChat ? "Comment on this video" : "Write a comment"}
              className="[field-sizing:content] min-h-20 max-h-[50vh] w-full resize-none rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-[var(--workspace-tint)]"
            />
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <Chip on={withTime || draft.length > 0} onClick={() => setWithTime((w) => !w)} title="Attach to this timecode">
                <Clock className="h-3.5 w-3.5" />
                {withTime || draft.length ? (
                  <span className="font-mono tabular-nums">
                    {rangeIn !== null && `${timecode(rangeIn, fps)} → `}
                    {timecode(rangeIn !== null && rangeOut !== null ? rangeOut : time, fps)}
                  </span>
                ) : (
                  "No timecode"
                )}
              </Chip>
              <Chip
                on={rangeIn !== null}
                onClick={() => {
                  setWithTime(true);
                  setRangeOut(null);
                  setRangeIn((r) => (r === null ? (video.current?.currentTime ?? time) : null));
                }}
                title="Range: starts here, ends at the playhead when the comment is sent"
              >
                <MoveHorizontal className="h-3.5 w-3.5" /> Range
              </Chip>
              <Chip
                on={drawMode}
                onClick={() => {
                  pause();
                  setDrawMode((d) => !d);
                }}
                title="Draw on the frame"
              >
                <PenLine className="h-3.5 w-3.5" />
              </Chip>
              <Chip on={false} onClick={() => refInput.current?.click()}
                title="Attach an image or video (or paste or drop one)">
                <Paperclip className="h-3.5 w-3.5" />
              </Chip>
              <input
                ref={refInput}
                type="file"
                accept="image/*,video/*"
                multiple
                hidden
                onChange={(e) => {
                  attach([...(e.target.files ?? [])]);
                  e.target.value = "";
                }}
              />
              {(drawMode || draft.length > 0) && (
                <>
                  {COLORS.map((c) => (
                    <button
                      key={c}
                      aria-label={`Colour ${c}`}
                      onClick={() => setColor(c)}
                      className={cn("h-5 w-5 rounded-full border-2", color === c ? "border-white" : "border-transparent")}
                      style={{ background: c }}
                    />
                  ))}
                  <IconBtn label="Undo stroke" onClick={() => setDraft((d) => d.slice(0, -1))}>
                    <Undo2 className="h-3.5 w-3.5" />
                  </IconBtn>
                </>
              )}
              <Button
                size="sm"
                className="ml-auto h-8 rounded-md px-3 text-sm font-medium bg-[var(--workspace-tint)] text-white hover:opacity-90"
                disabled={posting || uploadingRefs || (!text.trim() && !draft.length && !refIds.length && !plugged)}
                onClick={() => void post()}
              >
                {/* beside the chats the same box place also sends chat messages: name what this one adds */}
                {posting ? <Loader2 className="animate-spin" /> : <Send />} {besideChat ? "Add comment" : "Send"}
              </Button>
            </div>
            {bridge.pendingLabels().length > 0 && (
              <ul className="mt-1.5 flex flex-wrap gap-1 text-[11px] text-[var(--workspace-tint)] dark:text-white">
                {bridge.pendingLabels().map((l, i) => (
                  <li key={i} className="rounded bg-[color-mix(in_srgb,var(--workspace-tint)_14%,transparent)] px-1.5 py-0.5">{l}</li>
                ))}
              </ul>
            )}
            {postError && <p className="mt-1.5 text-xs text-red-400">{postError}</p>}
            <p className="mt-1.5 hidden text-[11px] text-zinc-600 lg:block">
              Space play · 1/2/3 speed (0.5× / 1× / 1.5–2×) · J/K/L shuttle · ←/→ frame · Shift ←/→ second · C comment
            </p>
          </div>)}
        </aside>
      </div>
    </div>
  );
}

// ---------- header: title, versions, approval, share ----------

function Header({
  view,
  setView,
  n,
  pickVersion,
  reload,
  api,
  approve,
  comments,
  onCompare,
  onZoom,
  actions,
  slotCtx,
  bind,
  locked,
}: {
  view: ReviewView;
  setView: React.Dispatch<React.SetStateAction<ReviewView | null>>;
  n: number;
  pickVersion: (n: number) => void;
  reload: () => Promise<void>;
  api: Api;
  approve: (s: Approval) => Promise<void>;
  comments: ReviewComment[];
  onCompare: () => void;
  /** A screen recording: open Zoom & pointer. */
  onZoom: () => void;
  /** Toolbar buttons plug-ins add (shown to managers on a ready version). */
  actions: ReviewActionEntry[];
  slotCtx: ReviewBaseContext;
  bind: ReviewBind;
  /** Read: no rename, versions, timeline, zoom, captions, share, plug-in actions or delete */
  locked: boolean;
}) {
  const [error, setError] = useState("");
  const { asset, manage } = view;
  const me = useMe();
  const { ptoken } = useParams();
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // the editing app's timeline file for this version (owners): added or replaced, then reloaded
  const timelineInput = useRef<HTMLInputElement>(null);
  const [timelineError, setTimelineError] = useState("");
  const addTimeline = (file: File) => {
    setTimelineError("");
    attachTimeline(asset.id, n, file).then(reload, (e: Error) => {
      if (desktop) toast.error("Could not upload timeline file", { description: e.message });
      else setTimelineError(e.message);
    });
  };
  const version = asset.versions.find((v) => v.n === n)!;
  const desktop = manage && hasThisMac();
  const canCompare = asset.versions.filter((v) => v.status === "ready" && !v.removed).length > 1;
  const editableVersion = manage && !locked && version.status === "ready" && !version.removed;
  const canAttachTimeline = editableVersion && !version.edit && !version.draft;
  const timelineAction = version.timelineFile ? "Change timeline file" : "Add timeline file";
  const timelineHint = "OTIO, FCP 7 XML, FCPXML or EDL. Resolve: File → Export → Timeline. Premiere: File → Export → Final Cut Pro XML. Final Cut: File → Export XML (pick Info.fcpxml inside the .fcpxmld).";
  const [materializeOpen, setMaterializeOpen] = useState(false);
  useEffect(() => {
    setMaterializeOpen(false);
  }, [asset.id, version.n]);
  const unmaterializedSymbolic = isSymbolicUnmaterialized(version.symbolic);
  const source = reviewProduction(version);
  const editorLink = source.edit && source.variant
    ? `/editor/${encodeURIComponent(source.edit)}/${encodeURIComponent(source.variant)}` : null;
  const previousDraft = manage && !editorLink && [...asset.versions].reverse().find(v =>
    v.n < version.n && !v.removed && v.status === "ready" && reviewProduction(v).kind === "Editor draft");
  const linkedDraft =
    version.draft ??
    (version.symbolic?.editId && version.symbolic?.variant
      ? { edit: version.symbolic.editId, name: version.symbolic.variant }
      : null);
  const materializeTarget: MaterializeTarget | null = unmaterializedSymbolic
    ? linkedDraft
      ? { kind: "draft", editId: linkedDraft.edit, variant: linkedDraft.name }
      : { kind: "review", assetId: asset.id, version: version.n }
    : null;
  const setAsset = (a: ReviewAsset) => setView((v) => (v ? { ...v, asset: { ...v.asset, ...a } } : v));
  const libraryPath = asset.projectId ? `/review?p=${asset.projectId}` : "/review";
  const back = manage ? libraryPath : ptoken ? `/rp/${ptoken}` : null;

  const uploadVersion = async (file: File) => {
    captureReviewFiles([file]);
    setUploadPct(0);
    setError("");
    try {
      const a = await uploadReviewFile(file, setUploadPct, { assetId: asset.id });
      await reload();
      pickVersion(a.versions.at(-1)!.n);
    } catch (e) {
      setError(`${(e as Error).message.replace(/\.$/, "")}. Upload the same file again to continue where it stopped.`);
    } finally {
      setUploadPct(null);
    }
  };

  const exportCsv = () => {
    const cell = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const rows = comments
      .filter((c) => c.version === n)
      .sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity))
      .map((c) =>
        [
          c.t === undefined ? "" : timecode(c.t, version.fps),
          c.tEnd === undefined ? "" : timecode(c.tEnd, version.fps),
          c.parentId ? "reply" : "comment",
          c.author,
          c.resolved ? "done" : "",
          c.text,
        ]
          .map(cell)
          .join(","),
      );
    const blob = new Blob([["In,Out,Type,Author,Status,Comment", ...rows].join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${assetTitle(asset.name)} ${versionLabel(version)} comments.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    // the app's bar (AppBar) for the owner: logo, Review › this video; a reviewer on a link gets only the way back
    // this bar holds more than any other: beside the chats (chat mode) it wraps to a second row before it runs off the page
    <header data-titlebar data-review-bar={desktop ? "" : undefined} className="flex min-h-14 flex-wrap items-center gap-2 px-3 py-2 sm:h-14 sm:flex-nowrap sm:px-4 chat:h-auto chat:flex-wrap">
      {manage ? (
        <>
          {/* as in the app's bar: chat mode's one button, first (in chat mode it stands at the top of the chats) */}
          {/* the name 8px after it, as in the app's bar (gap-2) */}
          {me && !isPhoneHub() && <ChatModeButton />}
          <HomeLink />
          <HistoryArrows />
          <Link to={libraryPath} className="shrink-0 text-sm font-semibold tracking-tight text-zinc-500 hover:text-zinc-200">
            Review
          </Link>
          <ChevronRight className="h-4 w-4 shrink-0 text-zinc-500" />
        </>
      ) : back && (
        <Link to={back} className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200" aria-label="All videos">
          <ArrowLeft className="h-5 w-5" />
        </Link>
      )}
      {renaming ? (
        <input
          autoFocus
          defaultValue={asset.name}
          maxLength={160}
          className="min-w-0 rounded-md border border-violet-500 bg-zinc-950 px-2 py-1 text-sm outline-none"
          onBlur={async (e) => {
            setRenaming(false);
            const name = e.target.value.trim();
            if (name && name !== asset.name) setAsset(await patchReviewAsset(asset.id, { name }));
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") setRenaming(false);
          }}
        />
      ) : (
        <h1
          className={cn("min-w-0 truncate text-sm font-semibold", manage && !locked && "cursor-text rounded px-1 hover:bg-zinc-900")}
          onClick={() => manage && !locked && setRenaming(true)}
          title={desktop ? assetTitle(asset.name) : manage && !locked ? "Rename" : undefined}
        >
          {assetTitle(asset.name)}
        </h1>
      )}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button className="flex items-center gap-1 rounded-md border border-zinc-800 px-2 py-1 text-xs font-medium hover:bg-zinc-900">
            <Layers className="h-3.5 w-3.5" /> {versionLabel(version, asset.versions)}
            {manage && !version.removed && version.status === "ready" && <span className="text-muted-foreground">· {source.kind}</span>}
            <ChevronDown className="h-3 w-3 text-zinc-500" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          <DropdownMenuLabel>{asset.versions.some((v) => cutOf(v.name) || v.draft) ? "Drafts" : "Versions"}</DropdownMenuLabel>
          {previousDraft && (
            <DropdownMenuItem onClick={() => pickVersion(previousDraft.n)}>
              View earlier edit · {versionLabel(previousDraft)}
            </DropdownMenuItem>
          )}
          {[...asset.versions].reverse().map((v) => (
            <DropdownMenuItem key={v.n} onClick={() => pickVersion(v.n)} className="flex items-center gap-2">
              <span className="shrink-0 font-medium">{versionLabel(v)}</span>
              {manage && !v.removed && v.status === "ready" && <span className="shrink-0 text-xs text-muted-foreground">{reviewProduction(v).kind}</span>}
              {/* a cut's file name only repeats the label; its time tells two saves of one draft apart */}
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{cutOf(v.name) || v.draft ? whenSaid(v.createdAt) : v.name}</span>
              {v.captioned && <CC />}
              {v.removed && <span className="text-[10px] text-zinc-500" title="Video deleted to save space">No file</span>}
              {v.notBlurred && <span className="text-[10px] text-amber-300">Not blurred yet</span>}
              <span className="flex items-center gap-0.5 text-xs text-muted-foreground">
                <MessageSquare className="h-3 w-3" />
                {comments.filter((c) => c.version === v.n && !c.parentId).length}
              </span>
              {v.n === n && <Check className="h-3.5 w-3.5" />}
            </DropdownMenuItem>
          ))}
          {desktop && canCompare && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onCompare}><Columns2 /> Compare versions</DropdownMenuItem>
            </>
          )}
          {manage && !locked && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={uploadPct !== null} onClick={() => fileInput.current?.click()}>Upload new version…</DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {version.notBlurred && (
        <span
          title={version.approvedAsFilmed
            ? `Approved as filmed by ${version.approvedAsFilmed.by}, ${new Date(version.approvedAsFilmed.at).toLocaleString()}`
            : "This cut uses clips that aren't blurred yet: the faces show as filmed"}
          className="rounded-md bg-amber-500/15 px-2 py-1 text-xs font-medium text-amber-300"
        >
          Not blurred yet{version.approvedAsFilmed ? " · approved as filmed" : ""}
        </span>
      )}
      {!desktop && canCompare && (
        <button
          onClick={onCompare}
          title="Compare two versions side by side"
          className="flex items-center gap-1 rounded-md border border-zinc-800 px-2 py-1 text-xs font-medium hover:bg-zinc-900"
        >
          <Columns2 className="h-3.5 w-3.5" /> Compare
        </button>
      )}
      {!desktop && editableVersion && version.screen && (
        <button
          onClick={onZoom}
          title="Zooms where you clicked, a smooth pointer, background and frame shape; makes the next version"
          className="rounded-md bg-violet-600/20 px-2 py-1 text-xs font-medium text-violet-200 hover:bg-violet-600/30"
        >
          Zoom & pointer
        </button>
      )}
      {/* an AI Editor version has its own timeline (the editor's), so no file is added here */}
      {canAttachTimeline && (
        <>
          {!desktop && (
            <span className="contents chat:hidden">
              {version.timelineFile && <span className="truncate text-xs text-zinc-500">Timeline from {version.timelineFile}</span>}
              <button
                onClick={() => timelineInput.current?.click()}
                title={timelineHint}
                className="rounded px-1 text-xs text-violet-300 hover:bg-zinc-900 hover:text-violet-200"
              >
                {timelineAction}
              </button>
              {timelineError && <span className="text-xs text-red-400">{timelineError}</span>}
            </span>
          )}
          <input
            ref={timelineInput}
            type="file"
            accept={TIMELINE_ACCEPT}
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) addTimeline(f);
            }}
          />
        </>
      )}
      <input
        ref={fileInput}
        type="file"
        accept="video/*,audio/*,.mov,.mxf,.mkv"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void uploadVersion(f);
        }}
      />
      {uploadPct !== null && (
        <span className="flex items-center gap-1.5 text-xs text-zinc-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Uploading V{asset.versions.length + 1} · {uploadPct}%
        </span>
      )}
      {error && <span className="text-xs text-red-400">{error}</span>}

      <div data-bar-actions className="ml-auto flex items-center gap-2">
        <ApprovalControl asset={asset} manage={manage} locked={locked} approve={(s) => approve(s).catch((e) => setError((e as Error).message))} />
        {isLocalOnThisMac(version) && canReveal() && version.status !== "error" ? (
          // made on a computer: its own file, shown in Finder when it is on this Mac (else Review's copy downloads)
          <button
            type="button"
            onClick={() =>
              void revealReviewFile(asset.id, version.n, version.local!).then((problem) => {
                if (!problem) return;
                setError(`${problem}: downloading Review's copy`);
                if (asset.download) location.assign(api.media(version, "download"));
              })
            }
            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"
            title="Show in Finder"
          >
            <FolderOpen className="h-4 w-4" />
          </button>
        ) : asset.download && version.status !== "error" && !version.removed && (
          <a
            href={api.media(version, "download")}
            download
            className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"
            title="Download original"
          >
            <Download className="h-4 w-4" />
          </a>
        )}
        {manage && version.status !== "error" && !version.removed && (version.edit || version.draft || version.symbolic) && (
          unmaterializedSymbolic ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 border-zinc-800 bg-transparent text-xs"
                title="Open this version's timeline in the Editor"
                onClick={() => setMaterializeOpen(true)}
              >
                Open in Editor
              </Button>
              <MaterializeConfirmDialog
                open={materializeOpen}
                target={materializeTarget}
                alreadyRunning={Boolean(version.symbolic?.materializing)}
                editName={assetTitle(asset.name)}
                draftLabel={versionLabel(version, asset.versions)}
                onClose={() => setMaterializeOpen(false)}
                onReady={(editorHref) => {
                  setMaterializeOpen(false);
                  navigate(editorHref);
                }}
              />
            </>
          ) : editorLink ? (
            // a version an AI Editor cut: its timeline, to edit by hand (the chat sees what is changed there)
            <Button asChild size="sm" variant="outline" className="h-7 border-zinc-800 bg-transparent text-xs" title="Open this version's timeline in the Editor">
              <Link to={editorLink}>Open in Editor</Link>
            </Button>
          ) : null
        )}
        {manage && version.status !== "error" && !version.removed &&
          (version.captioned ? (
            <CaptionedPair asset={asset} n={n} />
          ) : locked ? null : (
            <CaptionStudioButton asset={asset} n={n} next={asset.approval.status === "approved"} />
          ))}
        {manage && !locked && (
          <ReviewShareButton
            share={asset.share}
            url={asset.share ? shareUrl(asset.share.token) : ""}
            what="every version"
            warning={asset.share?.enabled && asset.versions.some((v) => v.notBlurred && !v.removed) ? "This link shows a cut whose faces aren't blurred yet" : undefined}
            update={async (share) => setAsset(await patchReviewAsset(asset.id, { share }))}
          />
        )}
        {!locked && <ReviewActionButtons actions={actions} ctx={slotCtx} bind={bind} />}
        {manage && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100" aria-label="More">
                <MoreHorizontal className="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {desktop && editableVersion && version.screen && <DropdownMenuItem onSelect={onZoom}>Zoom & pointer</DropdownMenuItem>}
              {desktop && canAttachTimeline && (
                <DropdownMenuItem title={timelineHint} className="flex-col items-start gap-0" onSelect={() => timelineInput.current?.click()}>
                  {timelineAction}…
                  {version.timelineFile && <span className="max-w-60 truncate text-xs text-muted-foreground">{version.timelineFile}</span>}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={exportCsv}>Export {versionLabel(version)} comments (CSV)</DropdownMenuItem>
              {!locked && <CaptionsMenu asset={asset} n={n} setAsset={setAsset} onError={setError} />}
              {!locked && <DropdownMenuSeparator />}
              {!locked && <DropdownMenuItem
                className="text-red-400"
                onClick={async () => {
                  if (!(await confirmDialog({ title: `Move “${asset.name}” to the trash?`, body: "It can be restored for 30 days.", ok: "Move to trash", danger: true, deleting: true }))) return;
                  await deleteReviewAsset(asset.id);
                  navigate(libraryPath);
                }}
              >
                <Trash2 /> Move to trash
              </DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {view.user && (
          // phones: the library's header has it; this row is full
          <span data-bar-account className="hidden sm:contents">
            <HomeActivity />
            <UserMenu />
          </span>
        )}
      </div>
    </header>
  );
}

/** Caption this version: opens its Caption Studio project on the same file.
 *  Approved is the cue: then it becomes the page's next step, and it offers to
 *  delete the earlier versions' video files (the review rounds are over). */
function CaptionStudioButton({ asset, n, next }: { asset: ReviewAsset; n: number; next: boolean }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <>
      {error && <span className="text-xs text-red-400">{error}</span>}
      <Button
        size="sm"
        variant={next ? "default" : "outline"}
        disabled={busy}
        title="Open this version in Caption Studio"
        className={cn(
          "h-7 text-xs",
          next ? "bg-emerald-600 text-white hover:bg-emerald-500" : "border-zinc-800 bg-transparent",
        )}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            // same rule as the server's clearableBefore
            const kept = new Set(asset.versions.filter((x) => x.n >= n).map((x) => x.madeFrom));
            const old = asset.versions.filter((x) => x.n < n && !x.removed && x.status !== "processing" && !kept.has(x.n));
            if (
              next &&
              old.length &&
              (await confirmDialog({
                title: `Delete the video files of ${old.map((x) => versionLabel(x, asset.versions)).join(", ")} now that ${versionLabel(asset.versions.find((x) => x.n === n) ?? { n, name: "" })} is approved?`,
                body: `Frees ${fmtBytes(old.reduce((sum, x) => sum + x.bytes, 0))}; their comments and thumbnails are kept.`,
                ok: "Delete files",
                danger: true,
              }))
            ) {
              await clearEarlierVersions(asset.id, n);
            }
            const { projectId } = await openInCaptionStudio(asset.id, n);
            navigate(`/captions?project=${projectId}`);
          } catch (e) {
            setError((e as Error).message);
            setBusy(false);
          }
        }}
      >
        {busy ? <Loader2 className="animate-spin" /> : <Captions />}
        <span data-caption-label>{busy ? "Preparing…" : "Caption Studio"}</span>
      </Button>
    </>
  );
}

const CC = () => (
  <span className="rounded bg-zinc-700 px-1 text-[10px] font-semibold leading-4 text-zinc-100" title="Captions burned in">
    CC
  </span>
);

/** "Captions burned in" for a version that skipped Caption Studio, and which
 *  version without captions it was made from (the pair Save to Content sends). */
function CaptionsMenu({
  asset,
  n,
  setAsset,
  onError,
}: {
  asset: ReviewAsset;
  n: number;
  setAsset: (a: ReviewAsset) => void;
  onError: (e: string) => void;
}) {
  const version = asset.versions.find((v) => v.n === n)!;
  const sources = asset.versions.filter((v) => v.n !== n && !v.captioned);
  const mark = (patch: { captioned: boolean; madeFrom?: number }) =>
    markCaptioned(asset.id, n, patch)
      .then(setAsset)
      .catch((e: Error) => onError(e.message));
  const tick = (on: boolean) => on && <Check className="ml-auto h-3.5 w-3.5" />;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>{versionLabel(version)} captions</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-72">
        <DropdownMenuItem onClick={() => void mark({ captioned: false })}>
          Not burned in {tick(!version.captioned)}
        </DropdownMenuItem>
        {sources.map((v) => (
          <DropdownMenuItem key={v.n} onClick={() => void mark({ captioned: true, madeFrom: v.n })}>
            <span className="min-w-0 truncate">
              Burned in, made from {versionLabel(v)} <span className="text-xs text-muted-foreground">{v.name}</span>
            </span>
            {tick(!!version.captioned && version.madeFrom === v.n)}
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem onClick={() => void mark({ captioned: true })}>
          Burned in, no version without captions {tick(!!version.captioned && !version.madeFrom)}
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** A captioned version needs no Caption Studio: it shows as captioned, and the version it was made from. */
function CaptionedPair({ asset, n }: { asset: ReviewAsset; n: number }) {
  const version = asset.versions.find((v) => v.n === n)!;
  const made = version.madeFrom ? asset.versions.find((v) => v.n === version.madeFrom) : undefined;
  const from = made ? versionLabel(made) : version.madeFrom ? `V${version.madeFrom}` : "";
  return (
    <>
      <span
        className="flex items-center gap-1.5 rounded-md border border-zinc-800 px-2 py-1 text-xs"
        title={from ? `Captions burned in, made from ${from}` : "Captions burned in"}
      >
        <CC /> {from ? `from ${from}` : "Captioned"}
      </span>
    </>
  );
}

function ApprovalControl({
  asset,
  manage,
  locked,
  approve,
}: {
  asset: ReviewAsset;
  manage: boolean;
  locked: boolean;
  approve: (s: Approval) => Promise<void>;
}) {
  const cur = asset.approval;
  // what approving the newest cut starts (an AI Editor edit in passes)
  const next = asset.versions.at(-1)?.next;
  const badge = (
    <span className="flex items-center gap-1.5 rounded-md border border-zinc-800 px-2 py-1 text-xs">
      <span className={cn("h-2 w-2 rounded-full", APPROVAL[cur.status].dot)} />
      {APPROVAL[cur.status].label}
      {cur.by && cur.status !== "none" && <span className="hidden text-zinc-500 sm:inline">· {cur.by}</span>}
      {manage && !locked && <ChevronDown className="h-3 w-3 text-zinc-500" />}
    </span>
  );
  if (locked) return badge;
  if (manage) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button>{badge}</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {(Object.keys(APPROVAL) as Approval[]).map((s) => (
            <DropdownMenuItem key={s} onClick={() => void approve(s)} className="gap-2">
              <span className={cn("h-2 w-2 rounded-full", APPROVAL[s].dot)} /> {APPROVAL[s].label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }
  return (
    <div className="flex items-center gap-1.5">
      {cur.status !== "none" && badge}
      {/* Approve left, Request changes right, as in the chat and on the phone */}
      {cur.status !== "approved" && (
        <Button size="sm" className="h-7 bg-emerald-600 text-xs text-white hover:bg-emerald-500" onClick={() => void approve("approved")}>
          <Check /> {next ? `Approve · add ${next}` : "Approve"}
        </Button>
      )}
      {cur.status !== "changes" && (
        <Button size="sm" variant="outline" className="h-7 border-zinc-800 bg-transparent text-xs" onClick={() => void approve("changes")}>
          Request changes
        </Button>
      )}
    </div>
  );
}

// ---------- timeline with comment markers ----------

function Timeline({
  duration,
  time,
  threads,
  selected,
  rangeIn,
  rangeOut,
  inset,
  fillRef,
  headRef,
  sprite,
  onSeek,
  onPick,
}: {
  duration: number;
  time: number;
  threads: ReviewComment[];
  selected: string | null;
  rangeIn: number | null;
  rangeOut?: number | null;
  /** px from each side where 0:00 and the end are: lines up with the edit timeline below */
  inset?: { left: number; right: number };
  fillRef?: React.RefObject<HTMLDivElement | null>;
  headRef?: React.RefObject<HTMLDivElement | null>;
  /** The version's scrub strip: the frame under the pointer shows above it while hovering or dragging. */
  sprite?: { url: string; w: number; h: number; frames: number };
  onSeek: (t: number, scrub?: boolean) => void;
  onPick: (c: ReviewComment) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  // moved by hand, not by state: a pointer move re-renders nothing
  const showTip = (e: ReactPointerEvent) => {
    const el = tip.current;
    if (!el || !sprite || !duration) return;
    const r = bar.current!.getBoundingClientRect();
    const x = Math.min(Math.max(0, e.clientX - r.left), r.width);
    const i = Math.min(sprite.frames - 1, Math.floor((x / r.width) * sprite.frames));
    el.style.left = `${x}px`;
    el.style.backgroundPosition = `${sprite.frames > 1 ? (i / (sprite.frames - 1)) * 100 : 0}% 0`;
    el.style.display = "block";
  };
  const hideTip = () => {
    if (tip.current) tip.current.style.display = "none";
  };
  const tipH = sprite && sprite.w >= sprite.h ? 72 : 112;
  const dragging = useRef(false);
  const pct = (t: number) => `${duration ? Math.min(100, (t / duration) * 100) : 0}%`;
  const at = (e: ReactPointerEvent) => {
    const r = bar.current!.getBoundingClientRect();
    return (Math.min(Math.max(0, e.clientX - r.left), r.width) / r.width) * duration;
  };
  return (
    <div className="px-3 pt-2" style={inset && { paddingLeft: 12 + inset.left, paddingRight: 12 + inset.right }}>
      <div
        ref={bar}
        className="group relative h-9 cursor-pointer touch-none"
        onPointerDown={(e) => {
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          onSeek(at(e), true);
        }}
        onPointerMove={(e) => {
          showTip(e);
          if (!dragging.current || e.buttons !== 1) return;
          onSeek(at(e), true);
        }}
        onPointerLeave={hideTip}
        onPointerUp={(e) => {
          if (e.pointerType !== "mouse") hideTip();
          if (!dragging.current) return;
          dragging.current = false;
          onSeek(at(e), false);
        }}
        onPointerCancel={() => {
          dragging.current = false;
        }}
      >
        {sprite && (
          <div
            ref={tip}
            aria-hidden
            className="pointer-events-none absolute bottom-full z-20 mb-1 hidden -translate-x-1/2 rounded border border-white/20 bg-black bg-no-repeat shadow-lg"
            // the strip loads the first time this shows (display none until then)
            style={{
              height: tipH,
              width: Math.round((tipH * sprite.w) / sprite.h),
              backgroundImage: `url("${localThumb(sprite.url) ?? sprite.url}")`,
              backgroundSize: `${sprite.frames * 100}% 100%`,
            }}
          />
        )}
        {/* markers */}
        {threads.map((c) =>
          c.t === undefined ? null : (
            <button
              key={c.id}
              title={`${c.author}: ${c.text}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onPick(c)}
              className={cn(
                "absolute top-0 z-10 flex h-4 -translate-x-1/2 items-center justify-center rounded-full text-[9px] font-semibold text-white ring-2 ring-black",
                avatarColor(c.author),
                c.tEnd !== undefined ? "min-w-4" : "w-4",
                c.resolved && "opacity-40",
                c.id === selected && "ring-white",
              )}
              style={{ left: pct(c.t) }}
            >
              {c.author.slice(0, 1).toUpperCase()}
            </button>
          ),
        )}
        {/* ranges */}
        {threads.map((c) =>
          c.t !== undefined && c.tEnd !== undefined ? (
            <div
              key={`r-${c.id}`}
              className={cn("absolute top-[22px] h-1 rounded-full opacity-70", avatarColor(c.author))}
              style={{ left: pct(c.t), width: `calc(${pct(c.tEnd)} - ${pct(c.t)})` }}
            />
          ) : null,
        )}
        {rangeIn !== null && (
          <div
            className="absolute top-[22px] h-1 rounded-full bg-violet-400"
            style={{ left: pct(Math.min(rangeIn, rangeOut ?? time)), width: `calc(${pct(Math.max(rangeIn, rangeOut ?? time))} - ${pct(Math.min(rangeIn, rangeOut ?? time))})` }}
          />
        )}
        {/* track */}
        <div className="absolute inset-x-0 top-7 h-1 rounded-full bg-zinc-800 group-hover:h-1.5">
          <div ref={fillRef} className="h-full rounded-full bg-violet-500" style={{ width: pct(time) }} />
        </div>
        <div ref={headRef} className="absolute top-[22px] h-4 w-0.5 -translate-x-1/2 bg-white" style={{ left: pct(time) }} />
      </div>
    </div>
  );
}

// ---------- one comment thread ----------

function Thread({
  c,
  replies,
  fps,
  active,
  flash,
  manage,
  locked,
  refUrl,
  onPick,
  onReply,
  onEdit,
  onDelete,
}: {
  c: ReviewComment;
  replies: ReviewComment[];
  fps: number;
  active: boolean;
  /** just sent: lit up for a moment */
  flash?: boolean;
  manage: boolean;
  /** Read: no reply, edit, resolve or delete */
  locked: boolean;
  refUrl: Api["refUrl"];
  onPick: () => void;
  onReply: (body: string) => Promise<boolean>;
  onEdit: (id: string, patch: { text?: string; resolved?: boolean }) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const [replying, setReplying] = useState(false);
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  // an edit stays open until Save or Cancel: clicking away keeps it
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const saveEdit = async () => {
    const x = [c, ...replies].find((y) => y.id === editingId);
    const text = editText.trim();
    try {
      if (x && text && text !== x.text) await onEdit(x.id, { text });
      setEditingId(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const editProps = (x: ReviewComment) => ({
    startEdit: () => {
      setReplying(false);
      setError("");
      setEditingId(x.id);
      setEditText(x.text);
    },
    edit: editingId === x.id ? { text: editText, set: setEditText, save: saveEdit, cancel: () => setEditingId(null) } : null,
  });
  const sending = useRef(false);
  const send = async () => {
    if (!body.trim() || sending.current) return;
    sending.current = true;
    try {
      if (await onReply(body.trim())) {
        setBody("");
        setReplying(false);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      sending.current = false;
    }
  };
  return (
    <div
      id={`c-${c.id}`}
      className={cn(
        "mb-2 rounded-lg border px-3 py-2.5 transition-[background-color,border-color,box-shadow] duration-700",
        flash ? "border-violet-400 bg-violet-950/70 ring-[3px] ring-violet-400/35"
          : active ? "border-violet-500/60 bg-zinc-900" : "border-transparent hover:bg-zinc-900/60",
        c.resolved && "opacity-60",
      )}
    >
      <Entry c={c} fps={fps} manage={manage} locked={locked} refUrl={refUrl} onPick={onPick} onEdit={onEdit} onDelete={onDelete} top {...editProps(c)} />
      {replies.map((r) => (
        <div key={r.id} className="ml-8 mt-2 border-l border-zinc-800 pl-3">
          <Entry c={r} fps={fps} manage={manage} locked={locked} refUrl={refUrl} onEdit={onEdit} onDelete={onDelete} {...editProps(r)} />
        </div>
      ))}
      {replying ? (
        <div className="ml-8 mt-2">
          <textarea
            autoFocus
            value={body}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              } else if (e.key === "Escape") setReplying(false);
            }}
            rows={2}
            placeholder="Write a reply"
            className="[field-sizing:content] min-h-16 max-h-60 w-full resize-none rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-sm outline-none focus:border-violet-500"
          />
          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>
      ) : editingId ? (
        <div className="ml-8 mt-1.5 flex items-center gap-3 text-xs">
          <button className="h-8 rounded-md bg-violet-600 px-3 text-sm font-medium text-white hover:bg-violet-500" onClick={() => void saveEdit()}>
            Save
          </button>
          <button className="text-zinc-500 hover:text-zinc-300" onClick={() => setEditingId(null)}>
            Cancel
          </button>
          {error && <span className="text-red-400">{error}</span>}
        </div>
      ) : locked ? null : (
        <div className="ml-8 mt-1.5 flex gap-3 text-xs text-zinc-500">
          <button className="hover:text-zinc-300" onClick={() => setReplying(true)}>
            Reply
          </button>
          {c.mine && (
            <button className="hover:text-zinc-300" onClick={editProps(c).startEdit}>
              Edit
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Entry({
  c,
  fps,
  manage,
  locked,
  refUrl,
  top,
  onPick,
  onEdit,
  onDelete,
  edit,
  startEdit,
}: {
  c: ReviewComment;
  fps: number;
  manage: boolean;
  locked: boolean;
  refUrl: Api["refUrl"];
  top?: boolean;
  onPick?: () => void;
  onEdit: (id: string, patch: { text?: string; resolved?: boolean }) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  /** Being edited: the text so far; the thread's Save / Cancel act on it. */
  edit: { text: string; set: (text: string) => void; save: () => Promise<void>; cancel: () => void } | null;
  startEdit: () => void;
}) {
  return (
    <div className="flex gap-2.5">
      <span
        className={cn(
          "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white",
          avatarColor(c.author),
        )}
      >
        {c.author.slice(0, 1).toUpperCase()}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-xs">
          <span className="truncate font-medium text-zinc-200">{c.author}</span>
          <span className="shrink-0 text-zinc-600">{timeAgo(c.createdAt)}</span>
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {top && !locked && (manage || c.mine) && (
              <button
                title={c.resolved ? "Reopen" : "Mark done"}
                onClick={() => void onEdit(c.id, { resolved: !c.resolved })}
                className={cn(
                  "flex h-5 w-5 items-center justify-center rounded-full border",
                  c.resolved ? "border-emerald-500 bg-emerald-500 text-black" : "border-zinc-700 text-transparent hover:text-zinc-500",
                )}
              >
                <Check className="h-3 w-3" />
              </button>
            )}
            {!locked && (manage || c.mine) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button className="rounded p-0.5 text-zinc-600 hover:text-zinc-300" aria-label="Comment actions">
                    <MoreHorizontal className="h-4 w-4" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {c.mine && <DropdownMenuItem onClick={startEdit}>Edit</DropdownMenuItem>}
                  <DropdownMenuItem className="text-red-400" onClick={() => void onDelete(c.id)}>
                    Delete
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
        <div className="mt-1 text-sm text-zinc-300">
          {top && c.t !== undefined && (
            <button
              onClick={onPick}
              className="mr-1.5 inline-flex items-center gap-1 rounded bg-violet-600/20 px-1.5 py-px font-mono text-xs tabular-nums text-violet-300 hover:bg-violet-600/40"
            >
              {timecode(c.t, fps)}
              {c.tEnd !== undefined && ` → ${timecode(c.tEnd, fps)}`}
              {c.drawing && <PenLine className="h-3 w-3" />}
            </button>
          )}
          {top && c.anchor && (
            <span className="mr-1.5 inline-flex max-w-[12rem] truncate rounded bg-zinc-800 px-1.5 py-px text-xs text-zinc-300"
              title={`On the timeline: ${(c.anchors ?? [c.anchor]).map((a) => `${a.label} (${a.track})`).join(", ")}`}>
              {c.anchors && c.anchors.length > 1 ? `${c.anchors.length} clips` : c.anchor.label}
            </span>
          )}
          {edit ? (
            <textarea
              autoFocus
              value={edit.text}
              onChange={(e) => edit.set(e.target.value)}
              rows={3}
              className="mt-1 max-h-60 w-full resize-none rounded-md border border-violet-500 bg-zinc-950 px-2 py-1 text-sm outline-none [field-sizing:content]"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void edit.save();
                } else if (e.key === "Escape") edit.cancel();
              }}
            />
          ) : (
            <span className="whitespace-pre-wrap break-words" onClick={top ? onPick : undefined}>
              {c.text}
              {c.editedAt && <span className="ml-1 text-xs text-zinc-600">(edited)</span>}
            </span>
          )}
        </div>
        {!!c.refs?.length && (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {c.refs.map((r) => (
              <a
                key={r.id}
                href={refUrl(c.version, r.id, "file")}
                target="_blank"
                rel="noreferrer"
                title={r.name}
                className="relative block h-16 w-16 overflow-hidden rounded-md border border-zinc-800 hover:border-violet-500"
              >
                {/* a GIF plays as itself; a video shows the frames the AI reads */}
                <Picture
                  src={refUrl(c.version, r.id, r.mime === "image/gif" ? "file" : "look")}
                  alt={r.name}
                  className="h-full w-full object-cover"
                />
                {r.kind === "video" && r.mime !== "image/gif" && (
                  <Play className="absolute inset-0 m-auto h-5 w-5 fill-white text-white drop-shadow" />
                )}
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- small bits ----------

function IconBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button title={label} aria-label={label} onClick={onClick} className="rounded-md p-1.5 hover:bg-zinc-800">
      {children}
    </button>
  );
}

function Chip({
  on,
  onClick,
  title,
  children,
}: {
  on: boolean;
  onClick: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      title={title}
      onClick={onClick}
      className={cn(
        "flex h-7 items-center gap-1 rounded-md border px-2 text-xs",
        on ? "border-[color-mix(in_srgb,var(--workspace-tint)_60%,transparent)] bg-[color-mix(in_srgb,var(--workspace-tint)_14%,transparent)] text-[var(--workspace-tint)] dark:text-white" : "border-zinc-800 text-zinc-500 hover:text-zinc-300",
      )}
    >
      {children}
    </button>
  );
}

/** Stop for a video being prepared (its versions end as Stopped, the uploaded files stay), Retry for one that ended. */
function PrepareAction({ run, label, busy, failed, onDone }: { run: () => Promise<unknown>; label: string; busy: string; failed: string; onDone: () => Promise<void> }) {
  const [state, setState] = useState<"busy" | "failed" | null>(null);
  const go = async () => {
    setState("busy");
    try {
      await run();
      setState(null);
      await onDone().catch(() => {});
    } catch {
      setState("failed");
    }
  };
  return (
    <span className="flex items-center gap-2">
      <Button variant="outline" size="sm" disabled={state === "busy"} onClick={() => void go()}>
        {state === "busy" ? busy : label}
      </Button>
      {state === "failed" && <span className="text-xs text-red-400">{failed}</span>}
    </span>
  );
}
