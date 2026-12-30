import { useEffect, useMemo, useRef, useState } from "react";
import type { ReviewEditRef, ReviewPlayCard, ReviewPlayPlan, ReviewSlotContext, ReviewTimelineSlot } from "@/lib/plugin";
import { CameraView, RecropBox, WindowBox } from "@/components/RecropBox";
import { toast } from "sonner";
import { EditTimeline, OWN_CUT_RULES, type Placeholder } from "@/components/EditTimeline";
import { getEdit, makeCut, retryJob } from "@/lib/editor";
import { useCachedLoad } from "@/lib/local-cache";
import type { Edit } from "@contracts/editor";
import { GradeFilter, GradePanel } from "@/components/GradePanel";
import { FacePanel } from "@/components/FacePanel";
import type { Grade } from "@contracts/grade";
import { loudest, peaks, wavePeaks, whenIdle } from "@/lib/waveform";
import { askMediaFolder, localMediaFiles, localMediaUrl } from "@/lib/local-files";
import { allowFolders, awayLine as originalsAway, findOriginals, foldersToAllow, openOriginals, type Originals } from "@/lib/relink";
import { WORDS } from "@/lib/wording";
import type { StorageFolder } from "@contracts/storage";
import { libraryCopies, rootName, useHere } from "@/lib/here";
import { listLibraries } from "@/lib/library";
import { openAssistant } from "@/lib/assistant";
import { usePageNote } from "@/lib/page-context";
import { describeEdits } from "@contracts/edit-summary";
import { macPlaces } from "@/lib/thisMac";
import {
  cameraIn,
  clampCrop,
  cropToFraming,
  framingToCrop,
  isSymbolicUnmaterialized,
  PLACEHOLDER_LOOKS,
  picturePieces,
  playPlan,
  renderPieces,
  soundPieces,
  type PlayCard,
  splitView,
  stackEdits,
  type CropBox,
  type Framing,
  type ItemEdit,
  type TimelineItem,
  type TimelineView,
} from "@contracts/edit-timeline";
import {
  EMPTY_PENDING,
  freshHist,
  histChange,
  histRedo,
  histUndo,
  layOn,
  sentForm,
  sentOf,
  type Hist,
  type Pending,
} from "@/lib/edit-history";

// Review's timeline editor, on every version with a timeline (an imported XML, FCPXML, OTIO or EDL, or one a plug-in
// filed), under the header. Moves, trims, cuts, removals, colour and a placeholder, with ⌘Z / ⇧⌘Z for its own edits.
// They play on the player (the preview plan) and go into the comment box as chips; the next comment carries them
// under REVIEW_TIMELINE_ID. What open comments already sent stays on the timeline until they are resolved (`sent`).
// Everyone who can watch the version sees it and can pin a comment to a clip (`pin`, from the page); the edit tools
// are the managers'. The reframe window and full-quality colour need the
// AI edit behind the version and a plug-in that sends its camera files (`hooks`, lib/plugin.ts ReviewTimelineSlot).
// On a moment the app's own AI Editor reframed to 9:16 (TimelineItem.window), Reframe opens the whole picture with the
// frame over it: drag it to hold it, or pick who it follows; Make the next version cuts that in.
// A plug-in's AI edit gets the same button where the plug-in can make such a cut (`hooks.next`): the panel hands it the
// edits, says what its maker is doing, and takes the next version in when it is filed.
// On a cut the app's own AI Editor made (`version.draft`), Make the next version cuts the edits into it as they are,
// with no AI (api/editor/edits.ts), and the timeline offers only the edits that makes (OWN_CUT_RULES). The panel follows that
// edit's steps for this version: it says while the next version is being made, takes it in when it is filed, and shows
// a step that failed with Try again. The edit loads for its creator only, so nobody else gets the button.

/** The id the editor's data goes under on a comment (`plugins[id]`); no plug-in may take it. */
export const REVIEW_TIMELINE_ID = "timeline-edits";

/** The page's comment pins: the clip the comment being written is about, how many comments sit on each clip. */
export interface TimelinePins {
  selected: string | null;
  /** the other clips of a comment about several, ringed with `selected` */
  marked?: string[];
  pins: Record<string, number>;
  /** a click on a clip (Shift/⌘-click: `group` is every clip picked) */
  /** `editing`: picked in the timeline's Edit mode, where the keys stay the timeline's (Delete, Q / W, the nudges) */
  onSelect: (item: TimelineItem | null, group?: TimelineItem[], editing?: boolean) => void;
  onPin: (key: string) => void;
  /** the comment's time range (seconds); a drag across empty lane space sets it */
  range?: [number, number] | null;
  onRange?: (from: number, to: number) => void;
  onClearRange?: () => void;
}

export default function ReviewEdits(ctx: ReviewSlotContext & { hooks?: ReviewTimelineSlot; pin?: TimelinePins; faceAt?: number | null; playUrl?: string | null }) {
  const { version } = ctx;
  if (!version.timeline) return null;
  // a new version starts clean: the panel remounts per version
  return <Edits key={version.n} {...ctx} hooks={ctx.hooks ?? {}} edit={version.edit} />;
}

/** What the maker of the next version is doing, after "Making the next version": its line as a clause that ends, or just "…". */
const doing = (line?: string) => (line ? `: ${line}${/[.…!?]$/.test(line) ? "" : "."}` : "…");
const framingOf = (i: TimelineItem): Framing => ({ zoom: i.zoom ?? 1, pan: i.pan ?? 0, tilt: i.tilt ?? 0 });
const secs = (s: number) => `${s.toFixed(1)}s`;
// the SVG filter id of a grade span, by its place in the plan (the plan is rebuilt on each render, so an index is stable)
const gradeId = (i: number) => `review-grade-${i}`;
// the SVG filter of the grade the colour panel is showing on its shot (see `shotLook`)
const LIVE_GRADE = "review-grade-live";

/** A planned card as the page draws it: a plug-in's clip plays in it, for managers only. */
const toCard = (c: PlayCard, manage: boolean, clipSrc?: (clip: number) => string): ReviewPlayCard => ({
  from: c.from,
  to: c.to,
  track: c.track,
  label: c.label,
  kind: c.kind,
  look: c.look,
  color: c.color,
  ...(manage && clipSrc && c.clip !== undefined ? { src: clipSrc(c.clip), at: c.at } : {}),
});

function Edits({ asset, version, api, reload, player, composer, history, preview, sent, edit, manage, hooks, pin, faceAt, playUrl }: ReviewSlotContext & { edit?: ReviewEditRef; hooks: ReviewTimelineSlot; pin?: TimelinePins; faceAt?: number | null; playUrl?: string | null }) {
  const [view, setView] = useState<TimelineView | null>(null);
  const [hist, setHist] = useState<Hist<Pending>>(() => freshHist(EMPTY_PENDING));
  const [crop, setCrop] = useState<{ item: TimelineItem; box: CropBox } | null>(null);
  // the reframed shot whose frame is being moved (an own moment's window), by key: the shown item is read fresh each render
  const [win, setWin] = useState<string | null>(null);
  // the edit being dragged (an edge or a slip plays as it goes), and the preview: the planned edits play over the old cut
  const [live, setLive] = useState<[TimelineItem, Partial<ItemEdit>][] | null>(null);
  const [previewOn, setPreviewOn] = useState(true);
  // a cut of the app's own AI Editor: its timeline edits can be made into the next version, and it is being asked for
  const isSymbolic = isSymbolicUnmaterialized(view?.symbolic);
  const own = manage
    ? (version.draft ?? (view?.symbolic?.editId && view?.symbolic?.variant ? { edit: view.symbolic.editId, name: view.symbolic.variant } : undefined))
    : undefined;
  const [making, setMaking] = useState(false);
  const [aiRevising, setAiRevising] = useState(false);
  const ownEdit = useCachedLoad<Edit>(own ? `/api/editor/${own.edit}` : null, () => getEdit(own!.edit));
  const ownJobs = own ? (ownEdit.data?.jobs ?? []).filter((j) => (j.variant === own.name || j.variant === "") && j.kind !== "materialize") : [];
  const working = ownJobs.find((j) => j.state === "running") ?? ownJobs.find((j) => j.state === "queued");
  const failed = working ? undefined : ownJobs.find((j) => (j.state === "failed" || j.state === "needs_key") && j.error !== "Stopped");
  // a plug-in's AI edit whose plug-in makes such a cut (ReviewTimelineSlot.next): what its maker says while it is being
  // made, or why it was not; leaving the page ends the wait, not the making
  const theirs = manage && edit ? hooks.next : undefined;
  const [their, setTheir] = useState<{ line: string } | { error: string } | null>(null);
  const theirAsk = useRef<AbortController | null>(null);
  useEffect(() => () => theirAsk.current?.abort(), []);
  // the version that was being made is filed: the page takes it in
  const wasWorking = useRef(false);
  useEffect(() => {
    if (wasWorking.current && !working && !failed) {
      setAiRevising(false);
      void reload();
    } else if (failed) {
      setAiRevising(false);
    }
    wasWorking.current = !!working;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when the steps start, end or fail
  }, [!!working, !!failed]);
  // the talent shot being graded (the colour panel, opened from the timeline's Color) and the grade it shows while you work
  const [colour, setColour] = useState<TimelineItem | null>(null);
  const [liveGrade, setLiveGrade] = useState<Grade | null>(null);
  // the talent shot Face is open on (the face refinement strength, from a plug-in that renders it)
  const [face, setFace] = useState<TimelineItem | null>(null);
  // the comment box's text: a placeholder's words are its label on the picture (the page's own text, as typed)
  const [text, setText] = useState("");
  const [time, setTime] = useState(0);
  // the whole camera frame under the reframe window: its URL once the plug-in has it
  const [cam, setCam] = useState<{ url?: string; error?: string }>({});
  const camAsk = useRef<AbortController | null>(null);
  // the slot's functions are rebuilt on each render: read the latest through refs, and subscribe once
  const slots = useRef({ player, composer, preview });
  slots.current = { player, composer, preview };
  // the colour panel's video: read on each use, so a remounted player element is the one it grades
  const video = useMemo(() => ({ get current() { return slots.current.player.video(); } }), []);
  useEffect(() => () => camAsk.current?.abort(), []);
  // the edit's recordings on this computer (source key to path: an AI edit's from the plug-in, an imported timeline's
  // from its file; managers only) and the ones the Mac app plays (lib/relink.ts): with every voice clip's file found,
  // the timeline's edits play with their real sound (a voice pulled out plays its words). An AI edit's sources are
  // library clips (their keys are version ids): in a Mac app that checks where originals are (lib/here.ts), the ones it
  // answers for play from where this computer has them, asked again as disks come and go; the rest by path, as before.
  const [paths, setPaths] = useState<Record<string, string> | null>(null);
  const [libraries, setLibraries] = useState<string[] | null>(null);
  const [originals, setOriginals] = useState<Originals | null>(null);
  const store = () => `${asset.id}.${version.n}`; // what was found here, per version
  useEffect(() => {
    const sources = edit ? hooks.sources && ((s: AbortSignal) => hooks.sources!(edit, s)) : () => api.timelineSources(version.n);
    if (!manage || !sources || !localMediaFiles()) return;
    const ctl = new AbortController();
    const libs = edit && macPlaces() ? listLibraries().then((ls) => ls.map((l) => l.id), () => []) : [];
    Promise.all([sources(ctl.signal), libs]).then(([p, l]) => {
      if (!Object.keys(p).length || ctl.signal.aborted) return;
      setLibraries(l.length ? l : null);
      setPaths(p);
    }, () => {});
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per edit
  }, [edit?.project, edit?.draft, manage]);
  const [here, hereAgain] = useHere(libraries, paths ? Object.keys(paths) : []);
  const waiting = !!libraries && !here;
  useEffect(() => {
    if (!paths || waiting) return;
    let gone = false;
    void openOriginals(Object.fromEntries(Object.entries(paths).filter(([s]) => !here?.[s])), store()).then((o) => !gone && setOriginals(o));
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once the library's answer is in
  }, [paths, waiting]);
  const { found, urls } = useMemo(() => {
    const placed = Object.entries(here ?? {}).flatMap(([s, c]) => (c.state === "here" && c.url ? [[s, c] as const] : []));
    return {
      found: { ...originals?.found, ...Object.fromEntries(placed.map(([s, c]) => [s, c.path])) } as Record<string, string>,
      urls: Object.fromEntries(placed.map(([s, c]) => [s, c.url])) as Record<string, string>,
    };
  }, [here, originals]);
  const urlOf = (s: string) => urls[s] ?? localMediaUrl(found[s]);
  const allowOriginals = async () => {
    if (originals) setOriginals(await findOriginals(originals, store()));
  };
  // files in a Settings → Folders folder this Mac hasn't been allowed to read: its folders, for Allow on this Mac
  const [toAllow, setToAllow] = useState<StorageFolder[]>([]);
  useEffect(() => {
    if (originals) void foldersToAllow(originals).then(setToAllow, () => {});
  }, [originals]);
  const { edits: handEdits, hole } = hist.now;
  const { edits: sentEdits, holes: sentHoles } = useMemo(() => sentOf(sent), [sent]);
  const planEdits = useMemo(() => stackEdits([sentEdits, handEdits]), [sentEdits, handEdits]);

  // the timeline of this version (404 when it has none)
  useEffect(() => {
    if (!version.timeline) return;
    let gone = false;
    api
      .timeline(version.n)
      .then((v) => !gone && setView(v as unknown as TimelineView), () => !gone && setView(null));
    return () => {
      gone = true;
    };
  }, [api, version.n, version.timeline, version.symbolic?.materialized]);

  // the audio lanes' waveforms: the voice on A1 and the rest of the sound on the others (the
  // version's stems), else compact precomputed /peaks JSON (falling back to the video's sound, capped at 30 MB)
  const [waves, setWaves] = useState<Record<string, Float32Array> | null>(null);
  const [clipWaves, setClipWaves] = useState<Record<string, Float32Array> | null>(null);
  const stems = version.stems;
  useEffect(() => {
    setWaves(null);
    if (!version.timeline || version.status !== "ready" || version.removed) return;
    if (!stems && playUrl === null) return;
    let gone = false;
    const got = stems
      ? Promise.all([
        Promise.all(stems.groups.map((g) => peaks(api.stem(version, `${g.key}.original.m4a`)))).then(loudest),
        peaks(api.stem(version, "rest.m4a")),
      ]).then(([A1, rest]) => ({ A1, "*": rest }))
      : (() => {
        const serverPlay = api.media(version, "play");
        const peaksUrl = serverPlay.replace(/\/play(\?|$)/, "/peaks$1");
        const fallbackPlay = playUrl || serverPlay;
        return (peaksUrl !== serverPlay ? wavePeaks(peaksUrl).catch(() => peaks(fallbackPlay)) : peaks(fallbackPlay)).then((mix) => ({ "*": mix }));
      })();
    got.then((w) => !gone && setWaves(w), () => {});
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per version and its sound
  }, [api, version.n, version.timeline, version.status, version.removed, stems, playUrl]);

  const scrubSyncAt = useRef(-1e9);
  const scrubTimer = useRef<number | null>(null);
  const ownSeekTarget = useRef<number | null>(null);
  // the hand leads while it drags the playhead: the picture skims keyframes behind it, and where it lands is not where
  // the playhead is (the reframe picture and the window box read this time too). Over when the pointer lifts.
  const scrubbing = useRef(false);
  const syncTimelineSeek = (t: number, scrub = false) => {
    ownSeekTarget.current = t;
    scrubbing.current = scrub;
    if (!scrub) {
      if (scrubTimer.current !== null) {
        window.clearTimeout(scrubTimer.current);
        scrubTimer.current = null;
      }
      scrubSyncAt.current = performance.now();
      setTime(t);
      return;
    }
    const now = performance.now();
    if (now - scrubSyncAt.current >= 50) {
      scrubSyncAt.current = now;
      setTime(t);
    } else {
      if (scrubTimer.current !== null) window.clearTimeout(scrubTimer.current);
      scrubTimer.current = window.setTimeout(() => {
        scrubTimer.current = null;
        scrubSyncAt.current = performance.now();
        setTime(t);
      }, 50);
    }
  };
  useEffect(() => () => {
    if (scrubTimer.current !== null) window.clearTimeout(scrubTimer.current);
  }, []);

  // the playhead, for the timeline's cursor: event-driven when paused, 200ms ticks only while playing
  useEffect(() => {
    let timer: number | null = null;
    let retry: number | null = null;
    let attached: HTMLVideoElement | null = null;
    const sync = () => {
      if (!scrubbing.current) setTime(attached?.currentTime ?? 0);
    };
    const handUp = () => {
      scrubbing.current = false;
    };
    window.addEventListener("pointerup", handUp, true);
    window.addEventListener("pointercancel", handUp, true);
    const onSeeking = () => {
      if (scrubbing.current) return;
      const cur = attached?.currentTime ?? 0;
      if (ownSeekTarget.current !== null && Math.abs(cur - ownSeekTarget.current) < 0.02) return;
      ownSeekTarget.current = null;
      setTime(cur);
    };
    const onSeeked = () => {
      ownSeekTarget.current = null;
      sync();
    };
    const stopTick = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const startTick = () => {
      if (timer === null) timer = window.setInterval(sync, 200);
    };
    const onPlay = () => {
      ownSeekTarget.current = null;
      sync();
      startTick();
    };
    const onPause = () => {
      stopTick();
      sync();
    };
    const bind = () => {
      const el = slots.current.player.video();
      if (!el) return false;
      attached = el;
      sync();
      if (typeof el.addEventListener === "function") {
        el.addEventListener("play", onPlay);
        el.addEventListener("pause", onPause);
        el.addEventListener("ended", onPause);
        el.addEventListener("seeking", onSeeking);
        el.addEventListener("seeked", onSeeked);
        el.addEventListener("loadedmetadata", sync);
        if (!el.paused && !el.ended) startTick();
      }
      return true;
    };
    if (!bind()) {
      retry = window.setInterval(() => {
        if (bind() && retry !== null) {
          window.clearInterval(retry);
          retry = null;
        }
      }, 250);
    }
    return () => {
      stopTick();
      window.removeEventListener("pointerup", handUp, true);
      window.removeEventListener("pointercancel", handUp, true);
      if (retry !== null) window.clearInterval(retry);
      if (attached && typeof attached.removeEventListener === "function") {
        attached.removeEventListener("play", onPlay);
        attached.removeEventListener("pause", onPause);
        attached.removeEventListener("ended", onPause);
        attached.removeEventListener("seeking", onSeeking);
        attached.removeEventListener("seeked", onSeeked);
        attached.removeEventListener("loadedmetadata", sync);
      }
    };
  }, [version.n, version.status]);

  // what the comment box shows and carries: the edits with an open reframe made (as Send does), and the placeholder.
  // Keyed on state only: the slot's `sent` array is new on every render, and a dependency on it would loop.
  useEffect(() => {
    const c = slots.current.composer;
    const fps = view?.fps || version.fps || 25;
    const outgoing = withCropOf(handEdits, crop, view, sentEdits);
    const { chips, payload } = sentForm(handEdits, outgoing, hole, fps);
    c.setPending(chips);
    c.setPayload(payload);
    c.setNeedsText(hole ? "Say what goes in the placeholder" : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sentEdits comes from `sent`, which is new each render
  }, [handEdits, hole, crop, view, version.fps]);

  // the assistant reads what was changed by hand here before it is sent with a comment (page-context.ts), each edit whole
  const asPatch = JSON.stringify(handEdits);
  const unsent = handEdits.length
    ? `Review timeline, version ${version.n}: ${handEdits.length} timeline edit${handEdits.length === 1 ? "" : "s"} the user made by hand, not sent yet (the next version keeps each one as made): ${describeEdits(handEdits, view?.fps || version.fps || 25)}.${asPatch.length < 1200 ? ` As editor_patch edits: ${asPatch}` : ""}` // the page's lines are cut at 2000 characters
    : null;
  useEffect(() => usePageNote.setState({ note: unsent }), [unsent]);
  useEffect(() => () => usePageNote.setState({ note: null }), []);

  useEffect(() => slots.current.composer.onText(setText), []);
  // a sent comment clears them; the ⌘Z history registers once
  useEffect(() => slots.current.composer.onSent(() => {
    setHist(freshHist(EMPTY_PENDING));
    setCrop(null);
    setWin(null);
  }), []);
  useEffect(() => history.register({ undo, redo }), []);
  useEffect(() => () => {
    slots.current.composer.setPending([]);
    slots.current.composer.setPayload(null);
    slots.current.composer.setNeedsText(null);
    slots.current.preview.setPlan(null);
  }, []);

  const change = (fn: (p: Pending) => Pending) => setHist((h) => histChange(h, fn));
  const applyEdits = (changes: [TimelineItem, Partial<ItemEdit>][]) => change((p) => ({
    ...p,
    edits: changes.reduce((acc, [item, patch]) => layOn(sentEdits, acc, item.key, item.label, patch), p.edits),
  }));
  const setHole = (v: Placeholder | null) => change((p) => ({ ...p, hole: v }));
  const undo = () => setHist(histUndo);
  const redo = () => setHist(histRedo);
  const activeVersion = useRef({ mounted: true, key: `${asset?.id ?? ""}:${version.n}` });
  activeVersion.current.key = `${asset?.id ?? ""}:${version.n}`;
  useEffect(() => {
    activeVersion.current.mounted = true;
    return () => {
      activeVersion.current.mounted = false;
    };
  }, []);
  const makeNext = () => {
    if (isSymbolic) {
      if (!own) return;
      const startKey = `${asset.id}:${version.n}`;
      const isActive = () => activeVersion.current.mounted && activeVersion.current.key === startKey;
      setMaking(true);
      fetch(`/api/editor/${encodeURIComponent(own.edit)}/drafts/${encodeURIComponent(own.name)}/revise`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ asset: asset.id, n: version.n, edits: planEdits, symbolic: true }),
      })
        .then(async (r) => {
          const out = (await r.json().catch(() => ({}))) as Edit & { error?: string; revisedBy?: "chat" | "step"; chatId?: string };
          if (!r.ok) throw new Error(out.error ?? `Request failed (${r.status})`);
          return out;
        })
        .then((e) => {
          if (!isActive()) return;
          const hasJobs = e && Array.isArray(e.jobs);
          if (hasJobs) ownEdit.set(e);
          const hasActiveJob = hasJobs && e.jobs.some((j) => (j.variant === own.name || j.variant === "") && j.kind !== "materialize" && (j.state === "running" || j.state === "queued"));
          setHist((h) => histChange(h, () => EMPTY_PENDING));
          setCrop(null);
          setWin(null);
          if (e.revisedBy === "chat") {
            setAiRevising(false);
            toast.success("Sent edits to the AI Editor chat", {
              action: e.chatId
                ? {
                    label: "Open chat",
                    onClick: () => openAssistant(),
                  }
                : undefined,
            });
            openAssistant();
          } else if (hasActiveJob) {
            setAiRevising(true);
            toast.success("Sent edits to the AI Editor");
          } else {
            setAiRevising(false);
            toast.success("Sent edits to the AI Editor");
          }
        }, (e: Error) => {
          if (!isActive()) return;
          setAiRevising(false);
          toast.error(e.message || "Could not apply edits with AI");
        })
        .finally(() => {
          if (isActive()) setMaking(false);
        });
      return;
    }
    if (theirs && edit) {
      const ctl = (theirAsk.current = new AbortController());
      setTheir({ line: "" });
      theirs(edit, { asset: asset.id, n: version.n, edits: planEdits }, { signal: ctl.signal, progress: (line) => !ctl.signal.aborted && setTheir({ line }) })
        .then(async () => {
          if (ctl.signal.aborted) return;
          setHist(freshHist(EMPTY_PENDING));
          setCrop(null);
          await reload(); // the next version: the panel starts again on it
          setTheir(null);
        }, (e: Error) => !ctl.signal.aborted && setTheir({ error: e.message || "Could not make the next version" }));
      return;
    }
    if (!own) return;
    setMaking(true);
    makeCut(own.edit, own.name, { asset: asset.id, n: version.n, edits: planEdits })
      .then((e) => {
        ownEdit.set(e);
        setHist(freshHist(EMPTY_PENDING));
        setCrop(null);
        setWin(null);
      }, (e: Error) => toast.error(e.message || "Could not make the next version"))
      .finally(() => setMaking(false));
  };

  // the camera frame from the plug-in (it may have to make it first); a newer ask or leaving the page stops the last one
  const askCamera = () => {
    const camera = hooks.camera;
    if (!edit || !camera) return;
    camAsk.current?.abort();
    const ctl = (camAsk.current = new AbortController());
    setCam({});
    camera(edit, ctl.signal).then(
      (url) => !ctl.signal.aborted && setCam({ url }),
      (e: Error) => !ctl.signal.aborted && setCam({ error: e.message || "Could not get the camera frame" }),
    );
  };

  // the planned edits as the player plays them: the open comments' edits and the ones being made (an edge being dragged
  // plays as it goes), cut at their frames; placeholders sent and being written. Off = the cut as rendered.
  const playEdits = useMemo(
    () => (live ? stackEdits([sentEdits, live.reduce((acc, [i, p]) => layOn(sentEdits, acc, i.key, i.label, p), handEdits)]) : planEdits),
    [live, sentEdits, handEdits, planEdits],
  );
  // the voice clips' files: all found = played from them; else the header offers to find them
  const voiceFiles = useMemo(
    () => [...new Set((view?.tracks.find((t) => t.id === "A1")?.items ?? []).flatMap((i) => i.src && paths?.[i.src] ? [i.src] : []))],
    [view, paths],
  );
  const filesFound = voiceFiles.filter((s) => found[s]).length;
  const originalsOn = voiceFiles.length > 0 && filesFound === voiceFiles.length;
  // what this computer said of the voice clips that are library clips: one folder to allow, or why they don't play
  const voiceHere = voiceFiles.flatMap((s) => here?.[s] ?? []);
  const access = voiceHere.find((c) => c.state === "here" && c.needs === "access");
  const off = voiceHere.filter((c) => c.state === "away" || c.state === "gone");
  const offLine = off[0] && `${off.length} of ${voiceFiles.length} originals ${
    off[0].state === "gone" ? "missing on this computer" : `on ${off[0].root ? rootName(off[0].root) : "a drive"}, which isn't connected`}`;
  const lost = voiceFiles.filter((s) => !found[s] && !here?.[s]);
  // what this Mac said of the files by path: a drive away, or a folder waiting for an OK (with its Allow); else the reach text
  const pathAway = originals && lost.length > 0 ? originalsAway(originals) : null;
  const pathLine = pathAway === WORDS.needsOk && !toAllow.length ? null : pathAway;
  // each sound clip's own waveform from its file, once the files are found: the timeline draws a clip and what its
  // edges are pulled out to from it (`waves[item.key]`, the file from its first second), so a stretched edge shows the
  // words that are really there. Sound files only, capped at 25 MB with max 2 concurrent decodes to prevent WKWebView OOM.
  const LOCAL_WAVE_MAX_BYTES = 25 * 1024 * 1024;
  const LOCAL_WAVE_CONCURRENCY = 2;
  const audioFile = (p: string) => /\.(wav|aif|aiff|m4a|mp3|flac|caf)$/i.test(p);
  const waveFiles = originalsOn ? Object.entries(found).filter(([, p]) => audioFile(p)) : [];
  const waveKey = JSON.stringify(waveFiles);
  useEffect(() => {
    if (!waveFiles.length || !view) return void setClipWaves(null);
    let gone = false;
    const got: ([string, Float32Array] | null)[] = new Array(waveFiles.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (!gone && next < waveFiles.length) {
        const wait = whenIdle?.();
        if (wait) await wait;
        if (gone) break;
        const idx = next++;
        if (idx >= waveFiles.length) break;
        const [src] = waveFiles[idx];
        got[idx] = await peaks(urlOf(src), LOCAL_WAVE_MAX_BYTES).then((d): [string, Float32Array] => [src, d], () => null);
      }
    };
    const workers = Array.from({ length: Math.min(LOCAL_WAVE_CONCURRENCY, waveFiles.length) }, worker);
    void Promise.all(workers).then(() => {
      if (gone) return;
      const bySrc = Object.fromEntries(got.filter((g): g is [string, Float32Array] => !!g));
      const out: Record<string, Float32Array> = {};
      for (const t of view.tracks) {
        if (t.id[0] !== "A") continue;
        for (const it of t.items) if (it.src && bySrc[it.src]) out[it.key] = bySrc[it.src];
      }
      setClipWaves(Object.keys(out).length ? out : null);
    });
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per set of found files
  }, [waveKey, view]);

  // memoized so 200ms playhead ticks never re-run splitView, playPlan, or JSON.stringify
  const { planned, shotLook, grades, play, playJson } = useMemo(() => {
    const split = view && previewOn ? splitView(view, playEdits) : null;
    const plan = split
      ? playPlan(split, playEdits, [...sentHoles, ...(hole ? [{ ...hole, text: text.trim() || hole.text }] : [])])
      : null;
    // played from the originals only when edits need sound or frames not already in the rendered cut (pulled-out edges,
    // moved/slipped clips, holds, overlay trims/toggles, wide reframes, or track-level audio mutes); pure cuts play from the render
    const soundLanes = version.stems ? ["A1"] : (view?.tracks ?? []).filter((t) => t.id[0] === "A").map((t) => t.id);
    const editByKey = new Map(playEdits.map((e) => [e.key, e]));
    const shiftsMedia = (e: ItemEdit | undefined, it: TimelineItem) =>
      !e?.remove && !e?.off && ((e?.head ?? 0) > 0 || (e?.tail ?? 0) > 0 || !!e?.move || !!e?.slip || !!e?.copyOf || !!it.copyOf || !!e?.track);
    const trimsOrHides = (e: ItemEdit | undefined) => !!e?.remove || !!e?.off || (e?.head ?? 0) < 0 || (e?.tail ?? 0) < 0;
    const hasAudioShift = !!split && split.tracks.some((t) => t.id[0] === "A" && t.items.some((it) => {
      const e = editByKey.get(it.key);
      return shiftsMedia(e, it) || (t.id !== "A1" && trimsOrHides(e));
    }));
    const hasWideReframe = !!plan?.frames.some(({ box: b }) => b.x < -1e-3 || b.y < -1e-3 || b.x + b.k > 1 + 1e-3 || b.y + b.k > 1 + 1e-3);
    const hasVideoShift = !!split && (!!plan?.holds.length || hasWideReframe || split.tracks.some((t) => t.id[0] === "V" && t.items.some((it) => {
      const e = editByKey.get(it.key);
      return shiftsMedia(e, it) || (t.id !== "V1" && trimsOrHides(e));
    })));
    const hasLiveMute = !!plan && plan.mutes.some(([a, b]) => !plan.skips.some(([s0, s1]) => s0 <= a && s1 >= b));
    const needsSound = hasAudioShift || !!plan?.holds.length || (hasLiveMute && (!!version.stems || soundLanes.length > 1));
    // not with a speed edit: Web Audio would change the voice's pitch with its rate, where the rendered cut keeps it
    const sound = split && view && plan && originalsOn && !plan.rates?.length && needsSound ? [
      ...soundPieces(split, playEdits, plan, soundLanes)
        .filter((p) => found[p.src]).map((p) => ({ ...p, src: urlOf(p.src) })),
      ...(version.stems ? renderPieces(plan, Math.round(version.duration * view.fps), view.fps, api.stem(version, "rest.m4a")) : []),
    ] : null;
    // and the talent shots from their camera originals only when video shots extend/shift beyond the rendered cut
    const picture = split && view && plan && originalsOn && hasVideoShift ? picturePieces(split, playEdits, plan, (s) => !!found[s])
      .filter((p) => found[p.src])
      .map(({ src, at, frames, offset, rate, zoom, pan, tilt }) => {
        const box = cameraIn({ zoom, pan, tilt }, { x: 0, y: 0, k: 1 }, view.width, view.height);
        return { src: urlOf(src), at, frames, offset, ...(rate ? { rate } : {}), x: box.x, y: box.y, s: box.s };
      }) : null;
    const planned = !!plan && (plan.skips.length + plan.mutes.length + plan.holds.length + plan.cards.length + plan.frames.length + plan.grades.length > 0);
    // the shot being graded plays the panel's grade over its whole span while the panel is open, in place of the shot's
    // planned grades (while the reframe window is open the picture takes no look)
    const shotLook = colour && liveGrade && !crop ? { from: colour.rec, to: colour.rec + colour.len, was: colour.grade, grade: liveGrade } : null;
    const grades = (plan?.grades ?? []).filter((g) => !shotLook || g.to <= shotLook.from || g.from >= shotLook.to);
    // what the player is told: skips, holds, mutes and reframes as they are, the cards (B-roll, graphics, placeholders,
    // gone ones too: the page draws them), and the grades as looks over their spans. A plug-in's clip plays in its card for managers only.
    const play: ReviewPlayPlan | null = view && (planned || shotLook) ? {
      fps: view.fps || version.fps || 25,
      skips: plan?.skips ?? [],
      mutes: plan?.mutes ?? [],
      holds: plan?.holds ?? [],
      cards: plan?.cards.map((c) => toCard(c, manage, hooks.clipSrc)) ?? [],
      frames: plan?.frames ?? [],
      ...(plan?.rates?.length ? { rates: plan.rates } : {}),
      looks: crop ? [] : [
        ...grades.map((g, i) => ({ from: g.from, to: g.to, filter: `url(#${gradeId(i)})` })),
        ...(shotLook ? [{ from: shotLook.from, to: shotLook.to, filter: `url(#${LIVE_GRADE})` }] : []),
      ],
      ...(sound ? { sound } : {}),
      ...(picture?.length ? { picture } : {}),
    } : null;
    return { planned, shotLook, grades, play, playJson: JSON.stringify(play) };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- urlOf reads memoized found/urls
  }, [view, previewOn, playEdits, sentHoles, hole, text, originalsOn, found, urls, version, api, colour, liveGrade, crop, manage, hooks.clipSrc]);
  // a new plan goes to the player; the page compares it with the last one, so a same plan costs nothing
  useEffect(() => {
    slots.current.preview.setPlan(play);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the JSON, so a rebuilt object does not resend
  }, [playJson]);

  // a link with ?face=<frame> (the assistant's "refine my face") opens Face on the talent shot at that frame, once
  const faceOpened = useRef(false);
  useEffect(() => {
    if (!view || faceAt == null || faceOpened.current || !manage || !edit || !hooks.face) return;
    faceOpened.current = true;
    const f = faceAt;
    const shots = view.tracks.flatMap((t) => t.items).filter((i) => i.track === "V1");
    const it = shots.find((i) => f >= i.rec && f < i.rec + i.len) ?? shots[0];
    if (!it) return;
    slots.current.player.pause();
    slots.current.player.seek((f >= it.rec && f < it.rec + it.len ? f : it.rec + Math.floor(it.len / 2)) / (view.fps || version.fps || 25));
    setFace(it);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per link, when the timeline is there
  }, [view, faceAt]);

  const shown = useMemo(() => (view ? splitView(view, planEdits) : null), [view, planEdits]);

  if (!view || !shown) return null;
  const fps = view.fps || version.fps || 25;
  const w = view.width;
  const h = view.height;

  // the reframe window opens on the shot as it is now, or as a pending reframe left it
  // Face: paused on the shot (its middle, when the playhead is elsewhere); Color and Reframe close
  const openFace = (item: TimelineItem) => {
    slots.current.player.pause();
    setCrop(null);
    setColour(null);
    setWin(null);
    const f = time * fps;
    if (f < item.rec || f >= item.rec + item.len) slots.current.player.seek((item.rec + Math.floor(item.len / 2)) / fps);
    setFace(item);
  };
  const reframe = (item: TimelineItem) => {
    const f0 = framingOf(item);
    const e = handEdits.find((x) => x.key === item.key);
    const box = e?.zoom !== undefined
      ? framingToCrop(f0, { zoom: e.zoom, pan: e.pan ?? 0, tilt: e.tilt ?? 0 }, w, h)
      : { x: 0, y: 0, k: 1 };
    setFace(null);
    setWin(null);
    setCrop({ item, box: clampCrop(f0, box, w, h) });
    askCamera();
  };
  // Apply: a window back at the AI's framing clears the reframe; anything else sets the new zoom, pan and tilt
  const applyCrop = () => {
    if (!crop) return;
    const { item, box } = crop;
    const same = Math.abs(box.k - 1) < 0.005 && Math.abs(box.x) < 0.003 && Math.abs(box.y) < 0.003;
    const patch: Partial<ItemEdit> = same
      ? { zoom: undefined, pan: undefined, tilt: undefined }
      : cropToFraming(framingOf(item), box, w, h);
    change((p) => ({ ...p, edits: layOn(sentEdits, p.edits, item.key, item.label, patch) }));
    setCrop(null);
  };
  const looks = PLACEHOLDER_LOOKS;
  // an own moment's shot: its frame over the whole picture (WindowBox), where the playhead is in it or at its start
  const winItem = win ? shown.tracks.find((t) => t.id === "V1")?.items.find((i) => i.key === win && i.window) : undefined;
  const openWindow = (item: TimelineItem) => {
    if (isSymbolic && !(item.window && item.src)) return;
    setCrop(null);
    setColour(null);
    setFace(null);
    setWin(item.key);
  };

  return (
    <div className="space-y-2 px-3 pb-2">
      {/* the grade looks the player takes (its filter ids are in `play.looks`); url(#id) resolves across the page */}
      {grades.map((g, i) => <GradeFilter key={gradeId(i)} id={gradeId(i)} from={g.was} to={g.grade} />)}
      {shotLook && <GradeFilter id={LIVE_GRADE} from={shotLook.was} to={shotLook.grade} />}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[11px] text-zinc-500">
          {isSymbolic && (
            <span
              className="rounded-full border border-zinc-700/80 bg-zinc-900/70 px-2 py-0.5 text-[11px] text-zinc-300"
              title="Tweaks guide the AI to rebuild cleanly. Click Open in Editor to split into editable tracks."
            >
              Map view · Edits guide the AI
            </span>
          )}
          {!own && !theirs && !manage && "Click a clip to comment on it"}
          {originals && lost.length > 0 && !pathLine && (
            <button onClick={() => void allowOriginals()} className="rounded px-1.5 py-0.5 text-violet-300 hover:bg-zinc-800"
              title="Edits play with the sound of the original recordings: allow their folder, or the folder they are in now">
              {originals.tried || lost.some((s) => originals.away?.[s]?.state === "not_here")
                ? "Find the original files" : "Play edits from the originals"}
            </button>
          )}
          {pathLine && <span>{pathLine}</span>}
          {originals && pathLine === WORDS.needsOk && (
            <button onClick={() => void allowFolders(originals, toAllow, store()).then(setOriginals)} className="rounded px-1.5 py-0.5 text-violet-300 hover:bg-zinc-800">
              {WORDS.allowOnThisMac}
            </button>
          )}
          {access && (
            <button onClick={() => void askMediaFolder(access.folder).then(hereAgain)} className="rounded px-1.5 py-0.5 text-violet-300 hover:bg-zinc-800">
              Allow access to {access.root?.name ?? access.folder.split("/").filter(Boolean).pop() ?? access.folder}
            </button>
          )}
          {offLine && <span>{offLine}</span>}
          {originals?.tried && !originalsOn && voiceFiles.length > 0 && <span>{filesFound} of {voiceFiles.length} files found</span>}
        </div>
        {((own && ownEdit.data && !working) || (!isSymbolic && theirs && !(their && "line" in their))) && planEdits.length > 0 && !crop && (
          <button type="button" disabled={making || !!hole} onClick={makeNext}
            title={
              hole
                ? "A placeholder goes with a comment: send it or remove it first"
                : isSymbolic
                  ? "Send these timeline tweaks to AI Revise to rebuild the next version"
                  : "Cut the next version from these timeline edits exactly as they are"
            }
            className="ml-auto rounded-full bg-violet-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-violet-500 disabled:opacity-40">
            {making ? "Starting…" : isSymbolic ? "Apply edits with AI" : "Make the next version"}
          </button>
        )}
        {(planned || !previewOn) && !crop && (
          <button type="button" onClick={() => setPreviewOn((v) => !v)}
            title="Play the timeline edits and placeholders on this version (cards where B-roll or a placeholder goes, cut frames skipped, longer shots held, reframes zoomed)"
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${previewOn ? "bg-violet-600 text-white" : "bg-zinc-800 text-zinc-300"}`}>
            {previewOn ? "Edits shown" : "Edits hidden"}
          </button>
        )}
      </div>
      {own && working && (
        <div role="status" className="text-[11px] text-violet-300">
          {isSymbolic ? `Revising with AI${doing(working.line)}` : `${working.kind === "critique" ? "Checking this version" : "Making the next version"}${doing(working.line)}`}
        </div>
      )}
      {own && !working && aiRevising && (
        <div role="status" className="text-[11px] text-violet-300">Revising with AI…</div>
      )}
      {their && "line" in their && (
        <div className="text-[11px] text-violet-300">Making the next version{doing(their.line)}</div>
      )}
      {their && "error" in their && (
        <div role="alert" className="text-[11px] text-rose-400">Could not make the next version: {their.error}</div>
      )}
      {own && failed && (
        <div className="flex items-center gap-2 text-[11px] text-rose-400">
          <span className="min-w-0 flex-1">Could not make the next version: {failed.error}</span>
          <button type="button" onClick={() => retryJob(own.edit, failed.id).then(ownEdit.set, (e: Error) => toast.error(e.message))}
            className="shrink-0 rounded border border-rose-400/50 px-1.5 py-0.5 text-rose-200 hover:bg-rose-950">
            Retry
          </button>
        </div>
      )}
      {own && !!ownEdit.data?.coverage?.left.length && (
        <div className="text-[11px] text-amber-300">
          Footage left out: {ownEdit.data.coverage.left.map((l) => `${l.title} (${l.why})`).join(", ")}
        </div>
      )}
      {sentEdits.length > 0 && (
        <div className="text-[11px] text-zinc-500">
          {sentEdits.length} edit{sentEdits.length === 1 ? "" : "s"} already sent with an open comment, shown until it is resolved
        </div>
      )}
      {crop && (
        <div className="relative mx-auto" style={{ width: "min(100%, 360px)", aspectRatio: `${w} / ${h}` }}>
          {cam.url && (() => {
            // the whole camera frame under the render: the picture past the AI's framing, on the playhead's frame
            const r = cameraIn(framingOf(crop.item), crop.box, w, h);
            return <CameraView src={cam.url!} time={time}
              style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.s * 100}%`, height: `${r.s * 100}%` }} />;
          })()}
          <RecropBox
            box={crop.box}
            framing={framingOf(crop.item)}
            w={w}
            h={h}
            onChange={(box) => setCrop((c) => c && { ...c, box })}
            onApply={applyCrop}
            onCancel={() => setCrop(null)}
          />
        </div>
      )}
      {winItem?.window && winItem.src && (
        <WindowBox
          item={winItem as TimelineItem & { window: NonNullable<TimelineItem["window"]> }}
          aspect={w / h}
          local={libraryCopies(here?.[winItem.src])}
          src={`/api/library/media/${encodeURIComponent(winItem.src)}/play`}
          mediaAt={(winItem.ins ?? 0) + Math.min(winItem.len - 1, Math.max(0, time * fps - winItem.rec)) / fps}
          crop={planEdits.find((e) => e.key === winItem.key)?.crop}
          onCrop={(c) => applyEdits([[winItem, { crop: c }]])}
          onClose={() => setWin(null)}
        />
      )}
      {crop && !cam.url && (
        <div className={cam.error ? "text-[11px] text-rose-400" : "text-[11px] text-zinc-500"}>
          {cam.error ?? "Getting the whole camera frame…"}
        </div>
      )}
      {hole && (
        <div className="flex items-center gap-2 rounded-md border border-amber-700/70 bg-amber-950/30 px-2 py-1 text-xs text-amber-200">
          <span className="min-w-0 flex-1 truncate">
            Placeholder on {hole.track} · {secs(hole.rec / fps)} → {secs((hole.rec + hole.len) / fps)}
          </span>
          <button aria-label="Remove the placeholder" onClick={() => setHole(null)}
            className="rounded px-1 text-amber-400 hover:text-zinc-50">×</button>
        </div>
      )}
      {hole && hole.track[0] === "V" && (
        <div className="flex items-center gap-1 text-[11px] text-zinc-400">
          <span>Look</span>
          {looks.map((l) => (
            <button key={l} onClick={() => setHole({ ...hole, look: l })}
              className={`rounded px-1.5 py-0.5 capitalize ${(hole.look ?? "card") === l ? "bg-violet-600 text-white" : "hover:bg-amber-900/40"}`}>
              {l}
            </button>
          ))}
          {hole.look === "solid" && (
            <input type="color" aria-label="Placeholder colour" value={hole.color ?? "#6d28d9"}
              onChange={(e) => setHole({ ...hole, color: e.target.value })} />
          )}
        </div>
      )}
      {face && edit && hooks.face && (
        <FacePanel slot={hooks.face} edit={edit} item={face} fps={fps} video={video} onClose={() => setFace(null)} />
      )}
      {colour && (
        <GradePanel view={view} item={colour} video={video} edit={edit} look={hooks.look}
          pending={planEdits.find((e) => e.key === colour.key)?.grade}
          onLive={setLiveGrade} onApply={applyEdits} onClose={() => setColour(null)} />
      )}
      <EditTimeline
        view={shown}
        time={time}
        onSeek={(t, scrub) => {
          syncTimelineSeek(t, scrub);
          slots.current.player.seek(t, scrub);
        }}
        edits={planEdits}
        waves={clipWaves ? { ...waves, ...clipWaves } : waves}
        placeholders={[...sentHoles, ...(hole ? [hole] : [])]}
        selected={pin?.selected}
        marked={pin?.marked}
        pins={pin?.pins}
        onSelect={pin ? (item, editing, group) => {
          pin.onSelect(item ?? null, group, editing);
          if (item) slots.current.player.pause();
        } : undefined}
        onPin={pin?.onPin}
        range={pin?.range}
        onRange={pin?.onRange}
        onClearRange={pin?.onClearRange}
        {...(manage ? {
          onLive: setLive,
          onEdit: applyEdits,
          onPlaceholder: (p: Placeholder | null) => {
            setHole(p);
            slots.current.player.pause();
          },
          onReframe: own
            ? openWindow
            : edit && hooks.camera && w && h
              ? isSymbolic
                ? (item: TimelineItem) => {
                    if (item.window && item.src) reframe(item);
                  }
                : reframe
              : undefined,
          // a per-shot grade is not something the app's own AI Editor cuts in: not offered on its cuts
          onColor: own ? undefined : (item: TimelineItem) => {
            slots.current.player.pause();
            setCrop(null);
            const f = time * fps;
            if (f < item.rec || f >= item.rec + item.len) slots.current.player.seek((item.rec + Math.min(item.len - 1, Math.floor(item.len / 2))) / fps);
            setFace(null);
            setWin(null);
            setColour(item);
          },
          onFace: edit && hooks.face ? (item: TimelineItem) => openFace(item) : undefined,
          history: { back: hist.past.length, ahead: hist.future.length, undo, redo },
          rules: isSymbolic
            ? { ...(own ? OWN_CUT_RULES : {}), reframe: (it: TimelineItem) => !!(it.window && it.src) }
            : own
              ? OWN_CUT_RULES
              : undefined,
        } : {})}
      />
    </div>
  );
}

// The unsent edits with an open reframe box made in: the same as Send does with the box open (a window back at the AI's
// framing clears the reframe). Pure, so it is not rebuilt inside the effect's closure by hand.
function withCropOf(
  list: ItemEdit[],
  crop: { item: TimelineItem; box: CropBox } | null,
  view: TimelineView | null,
  sent: ItemEdit[],
): ItemEdit[] {
  if (!crop || !view) return list;
  const { item, box } = crop;
  const same = Math.abs(box.k - 1) < 0.005 && Math.abs(box.x) < 0.003 && Math.abs(box.y) < 0.003;
  return layOn(sent, list, item.key, item.label, same
    ? { zoom: undefined, pan: undefined, tilt: undefined }
    : cropToFraming(framingOf(item), box, view.width, view.height));
}
