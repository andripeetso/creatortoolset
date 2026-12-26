import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useSetup } from "@/lib/setup";
import { ChevronDown, Clapperboard, Clock, Copy, Download, FileText, FolderInput, FolderOpen, Images, Link2, MoreHorizontal, Pencil, RotateCcw, RotateCw, ScanFace, Share2, Trash2, X } from "lucide-react";
import { CtMark } from "@/components/CtMark";
import { failedWords, LIBRARY_WORDS, NEEDS, type AssetCard, type AssetDetail, type SearchHit, type SimilarMatch, type TagCount } from "@contracts/library";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SheetTitle } from "@/components/ui/sheet";
import { canChange, hasTeam, useAuth, useMe } from "@/lib/auth";
import { useWorkspace } from "@/lib/workspace";
import { BLUR_WORDS, blurState, faceBlurOn, useFaceBlurAuto } from "./face-blur";
import { FixFaceBlur } from "./FixFaceBlur";
import { clipHref, folderAction } from "./folders";
import { downloadText } from "@/lib/download";
import { fmtBytes } from "@/lib/exports";
import { afterBlur, alikeShots, getAsset, getWhere, listTags, relatedAssets, rerunJobs, retryUpload, setAssetBlur, updateAsset, updateShot, useLibraryChanges } from "@/lib/library";
import { undoable } from "@/lib/undo";
import { cn } from "@/lib/utils";
import { placeLine } from "@/lib/wording";
import type { PlaceCheck, PlaceWord } from "@contracts/places";
import { localMediaFiles, localMediaUrl, placesState } from "@/lib/local-files";
import { matchesPhotoSize } from "@/lib/photo-cache";
import { thisMacDevice } from "@/lib/providers";
import { canReveal, clock, day, factsOf, clipDownload, needsProxyDownload, photoVersion, revealClip, revealsAnywhere, revealsHere, revealsVersion, shotsByMoment, tagSuggestions, useClipView } from "./clip";
import { ClipImage, ClipPlayer, FileAccess } from "./ClipPlayer";
import { awayLine, editorProxy, useHere } from "@/lib/here";
import { macPlaces, revealProxy } from "@/lib/thisMac";
import { ClipShare } from "./ClipShare";
import { Locate } from "./Locate";

/**
 * One clip, opened from the Media Library's grid, in a window (the player large on the left, a column on the right:
 * name, description, facts, its file, tags, what is said, its versions, clips that share its pictures or are close in
 * meaning, and the actions at the bottom) or in the
 * side panel (Settings → Appearance; the same parts one under another). The player starts as it opens. ←/→ step to
 * the neighbours the page gives, Space plays and pauses; Escape closes.
 */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A clip's files, in the chain's order (docs/media-library-proxies-prd.md §1): each copy is made from the one before it. */
type FileKind = "original" | "blurred" | "proxy";
/** The File row's and the Location menu's words (the plan's D4): Original, Blurred, Proxy. */
const WORDS = {
  file: { original: "Original", blurred: "Blurred", proxy: "Proxy" } satisfies Record<FileKind, string>,
  show: (f?: FileKind) => (f ? `Show ${f} in Finder` : "Show in Finder"),
  copyPath: (f?: FileKind) => (f ? `Copy ${f} path` : "Copy path"),
  couldNotCopy: "Could not copy",
  server: "Server",
};

type Props = {
  libraryId: string;
  asset: AssetCard;
  /** the second the player opens at (a line said in the clip) */
  startAt: number;
  /** the server plays this clip (its library's Upload is not none, shared with members, or a finished video); see ClipPlayer */
  serverPlays?: boolean;
  inTrash: boolean;
  /** someone else's library to look at: nothing to edit, move, turn or delete (only the owner changes or deletes footage) */
  readOnly?: boolean;
  /** this person may turn Blur faces off for a file (LibrarySummary.mayKeepAsFilmed) */
  mayKeepAsFilmed?: boolean;
  /** where Move to can take the clip: the top level (id null) and the folders, `depth` under their parents */
  moveTo: { id: string | null; name: string; depth: number }[];
  /** true: to the trash; false: back out of it */
  onTrash: (trash: boolean) => void;
  onMove: (folderId: string | null) => Promise<void>;
  onSaved: (a: AssetCard) => void;
  onError: (e: string) => void;
  /** the clip before and after this one in the page's grid (← and →); absent at either end */
  onPrev?: () => void;
  onNext?: () => void;
  onLocalPhotoLoad?: () => void;
  onPhotoChanged?: (card: AssetCard) => void;
};

/** Typing, and the player (Video.js's skin seeks and plays with ← → and Space there), keep their keys: the clip stays. */
export const ownKeys = (t: Element | null) => !!t?.closest("input, textarea, select, [contenteditable=true], [data-player]");

export function ClipPanel(props: Props) {
  // a new clip is a new panel: its player, detail and state never carry over from the one before
  return <Panel key={props.asset.id} {...props} />;
}

function Panel({ libraryId, asset, startAt, serverPlays, inTrash, readOnly, mayKeepAsFilmed, moveTo, onTrash, onMove, onSaved, onError, onPrev, onNext, onLocalPhotoLoad, onPhotoChanged }: Props) {
  const media = useRef<(HTMLVideoElement & HTMLAudioElement) | null>(null);
  const [detail, setDetail] = useState<AssetDetail | null>(null);
  const [reread, setReread] = useState(0);
  const reading = useRef(false);
  const pending = useRef(false);
  const edits = useRef(0);
  const [sharing, setSharing] = useState(false);
  const [now, setNow] = useState(-1);
  const [same, setSame] = useState<SimilarMatch[]>([]);
  const [near, setNear] = useState<AssetCard[]>([]);
  // More like this: from the whole clip, or from the shot it was asked on (`at`)
  const [alike, setAlike] = useState<{ at?: number; hits: SearchHit[] }>({ hits: [] });
  const [copied, setCopied] = useState(false);
  // the File row's pick: which of the clip's files plays and the Size and Location rows describe. Only for this window:
  // the next time the clip opens it plays as the player picks (never the original of a blurred copy unasked). `swapAt`:
  // where the player was on a swap
  const [picked, setPicked] = useState<FileKind>();
  const [swapAt, setSwapAt] = useState<number>();
  const navigate = useNavigate();
  const me = useMe();
  const a = detail ?? asset;
  // a file waiting for its blurred copy: what Face Blur is doing with it (face-blur.ts)
  const faceBlur = useWorkspace((s) => faceBlurOn(me, s.pluginsOff, s.currentProjectId));
  const { auto, retry } = useFaceBlurAuto(faceBlur && !!a.notBlurred);
  const blur = faceBlur ? blurState(a.versionId, !!a.notBlurred, auto) : null;
  const win = useClipView() === "window";
  // where its original is, asked when the clip opens (the card's word until then)
  const [location, setLocation] = useState<{ versionId: string; word: PlaceWord; path?: string }>();
  const [photo, setPhoto] = useState<{ versionId: string; path: string; check?: PlaceCheck }>();
  const [lookup, setLookup] = useState(0);
  // Cards saved on this Mac have the path for this version. Try it without asking the
  // server for the same location twice (where and the Mac's library-wide places lookup).
  const cardPath = a.kind === "image" && thisMacDevice() && localMediaFiles()
    ? a.photoPath ?? (asset.versionId === a.versionId ? asset.photoPath : undefined)
    : undefined;
  const currentPhoto = photo && photo.versionId === a.versionId ? photo : undefined;
  const localFirst = !!cardPath && !lookup && (!currentPhoto || (currentPhoto.check?.state === "here" && !!currentPhoto.check.url));
  useEffect(() => {
    if (localFirst) return;
    let live = true;
    const versionId = a.versionId;
    const device = thisMacDevice();
    getWhere(libraryId, [versionId]).then(({ versions }) => {
      const row = versions[versionId];
      if (!live || !row) return;
      const { word } = row;
      const file = device && a.kind === "image" ? row.computers.find((c) => c.device === device)?.original : undefined;
      setLocation({ versionId, word, path: file?.state === "verified" || file?.state === "found" ? file.path : undefined });
    }).catch(() => {});
    return () => void (live = false);
  }, [libraryId, a.versionId, a.kind, lookup, localFirst]);
  const where = location?.versionId === a.versionId ? location : undefined;
  const placeWord = where?.word ?? a.placeWord;
  // The grid, Location and the detail can arrive in any order. Only open this version's file,
  // and only after this Mac checks it. Never substitute the unblurred original for a missing copy.
  const photoPath = a.kind === "image" && thisMacDevice() && localMediaFiles()
    ? where?.path ?? cardPath ?? (placeWord?.word === "here" ? detail?.sourcePath : undefined)
    : undefined;
  useEffect(() => {
    if (!photoPath) return;
    const versionId = a.versionId;
    const path = photoPath;
    let turn = 0;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      const n = ++turn;
      clearTimeout(timer);
      // Try the other locations if this drive stalls, including on a focus or disk change.
      timer = setTimeout(() => {
        if (n === turn) setPhoto((old) => old?.versionId === versionId && old.path === path ? old : { versionId, path });
      }, 3000);
      const answer = await placesState([path]);
      if (turn !== n) return;
      const state = answer?.states[path];
      const matches = state === "here" && await matchesPhotoSize(path, a.bytes);
      if (turn !== n) return;
      clearTimeout(timer);
      let check: PlaceCheck | undefined;
      if (state === "here" && matches) {
        check = { state, path, url: localMediaUrl(path) };
      } else if (state === "needs_ok" || state === "not_granted") {
        const folder = path.slice(0, path.lastIndexOf("/")) || "/";
        check = { state: "here", path, needs: "access", folder };
      } else if (state) {
        check = { state: state === "disk_away" ? "away" : "gone" };
      }
      setPhoto({ versionId, path, check });
    };
    void ask();
    window.addEventListener("mac-places", ask);
    window.addEventListener("focus", ask);
    return () => {
      turn++;
      clearTimeout(timer);
      window.removeEventListener("mac-places", ask);
      window.removeEventListener("focus", ask);
    };
  }, [a.versionId, a.bytes, photoPath, lookup]);
  // the player's Allow folder and Connect buttons, drawn under where the clip is
  const [playerButtons, setPlayerButtons] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    let live = true;
    reading.current = true;
    pending.current = false;
    const before = edits.current;
    getAsset(libraryId, asset.id)
      .then((d) => {
        if (!live || before !== edits.current) return;
        setDetail(d);
        if (d.kind === "image" && d.versionId !== asset.versionId) {
          const { versions, jobs, collections, sourcePath, transcript, timeline, shots, timelineSeenOnly, ...card } = d;
          onPhotoChanged?.(card);
        }
      })
      .catch(() => {}) // keep the last good detail during a server interruption
      .finally(() => {
        if (!live) return;
        reading.current = false;
        if (pending.current) setReread((n) => n + 1);
      });
    return () => void (live = false);
  }, [libraryId, asset.id, reread]);

  // Changes cover the whole library. A busy import must not continually supersede this photo's lookup.
  useLibraryChanges(() => {
    if (reading.current) pending.current = true;
    else setReread((n) => n + 1);
  });

  // a transcript still being made: look again in three seconds (its progress line is not a change)
  const job = detail?.jobs.find((j) => j.kind === "transcribe");
  const waiting = job?.state === "queued" || job?.state === "running";
  useEffect(() => {
    if (!waiting) return;
    const t = setTimeout(() => setReread((n) => n + 1), 3000);
    return () => clearTimeout(t);
  }, [waiting, detail]);

  const printed = !!detail?.jobs.some((j) => j.kind === "fingerprint" && j.state === "done");
  useEffect(() => {
    if (!printed || inTrash) return;
    let live = true;
    fetch(`/api/library/versions/${asset.versionId}/similar`)
      .then((r) => (r.ok ? (r.json() as Promise<{ matches: SimilarMatch[] }>) : null))
      .then((r) => live && r && setSame(r.matches.filter((m) => m.assetId !== asset.id).slice(0, 6)))
      .catch(() => {});
    return () => void (live = false);
  }, [asset.versionId, asset.id, printed, inTrash]);

  // clips close in meaning, from the vectors search by meaning keeps (none without them)
  useEffect(() => {
    if (inTrash) return;
    let live = true;
    relatedAssets(libraryId, asset.id).then(
      (r) => live && setNear(r),
      () => {},
    );
    return () => void (live = false);
  }, [libraryId, asset.id, inTrash]);

  // shots that look alike, from the picture vectors search by picture keeps (none without them)
  useEffect(() => {
    if (inTrash) return;
    let live = true;
    alikeShots(libraryId, asset.id).then(
      (hits) => live && setAlike({ hits }),
      () => {},
    );
    return () => void (live = false);
  }, [libraryId, asset.id, inTrash]);
  const alikeAt = (at: number) =>
    alikeShots(libraryId, asset.id, at).then(
      (hits) => setAlike({ at, hits }),
      (e) => onError(message(e)),
    );

  // ← → for the neighbours, Space to play and pause; typing, the share dialog and a focused control keep their keys
  useEffect(() => {
    if (sharing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target instanceof Element ? e.target : null;
      if (ownKeys(t)) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const go = e.key === "ArrowLeft" ? onPrev : onNext;
        if (!go || e.repeat) return;
        e.preventDefault();
        go();
      } else if (e.key === " " && !t?.closest("button, a, video, audio")) {
        const v = media.current;
        if (!v) return;
        e.preventDefault();
        if (v.paused) void v.play().catch(() => {});
        else v.pause();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [sharing, onPrev, onNext]);

  const saved = (x: AssetCard) => {
    edits.current++;
    // the PATCH answers with the whole detail, but for its proxy, which only the read says: kept, so the File row and a
    // playing proxy stay as they are
    setDetail((d) => ({ ...(x as AssetDetail), ...(d?.proxy ? { proxy: d.proxy } : {}) }));
    onSaved(x);
  };
  const seek = (s: number) => {
    const v = media.current;
    if (!v) return;
    v.currentTime = s;
    void v.play().catch(() => {});
  };
  // New edit opens with this take picked: the other takes, the style and the rest are chosen there, and no edit is
  // made before Create and run (EditorPage reads the pick from the navigation's state)
  const newEdit = () => navigate("/editor?new=1", { state: { pick: [{ versionId: a.versionId, title: a.title }] } });
  // the folders it is in are read again after the move: its Folder line says where it is now
  const move = (id: string | null) => void onMove(id).then(() => setReread((n) => n + 1));
  // the file's blur answer (contracts Blur): turning it on queues the blur; off needs no second ask (owner, 2026-12-01)
  const changeBlur = async (on: boolean) => {
    const apply = async (before: AssetCard, blur: "yes" | "no") => {
      const result = await setAssetBlur(libraryId, before.id, blur, before.versionId);
      const card = afterBlur(before, result);
      if (before.kind === "image") {
        edits.current++;
        if (result.versionId) {
          setDetail(null);
          setPicked(undefined);
        }
        onPhotoChanged?.(card);
      }
      setReread((n) => n + 1);
      return result.versionId ? card : null;
    };
    try {
      const next = await apply(a, on ? "yes" : "no");
      if (next) undoable(on ? "photo blurred" : "photo kept as shot", async () => { await apply(next, on ? "no" : "yes"); });
    } catch (error) {
      onError(message(error));
    }
  };
  // a quarter turn each press: the player, the thumbnail and the strip show it so (api/library/turn.ts)
  const rotate = (by: 90 | 270) => void updateAsset(libraryId, a.id, { turn: ((a.turn ?? 0) + by) % 360 }).then(saved, (e) => onError(message(e)));

  const playable = a.kind === "video" || a.kind === "audio";
  // the description, shot lines and tags are edited where they are (owner, 2026-11-17: no separate edit mode); not in the trash
  const fixed = inTrash || !!readOnly;
  // the clip's rarer tools in one menu: sharing, a new edit, editing, turning, the trash. It stays open on a turn, so upside down is two presses
  const file = clipDownload(a, detail);
  // the blurred copy is the clip's current version; its original is the version it was made from (`of`), when it has a path here
  const current = detail?.versions?.find((v) => v.id === a.versionId);
  const madeFrom = current?.of;
  const maybeFilmed = madeFrom && revealsVersion() ? detail?.versions?.find((v) => v.id === madeFrom && v.path) : undefined;
  // what this computer has of the clip now (the Mac app's places check): its file, its kept proxy, and the original of
  // a blurred copy (only on the computer that made the blur)
  const ids = localFirst ? [] : [a.versionId];
  if (maybeFilmed) ids.push(maybeFilmed.id);
  const [here, again] = useHere(libraryId, ids, a.kind === "image");
  const direct = currentPhoto?.path === photoPath ? currentPhoto?.check : undefined;
  const check = direct?.state === "here" && direct.url ? direct : here?.[a.versionId] ?? direct;
  const filmed = maybeFilmed && here?.[maybeFilmed.id]?.state === "here" ? maybeFilmed : undefined;
  // the clip's proxy where it plays here (this computer's kept one, else the server's) and its size; null: it has none
  const proxy = playable ? editorProxy(a, check, serverPlays) : null;
  // the clip's own file is on this computer (the Mac app found it; outside the allowed folders the player asks for access)
  const currentHere = check?.state === "here";
  const currentKind: FileKind = current?.blurred || filmed ? "blurred" : "original";
  // the files that play on this computer, in the chain's order; the File row shows when there is a choice
  const files: FileKind[] = [...(filmed ? (["original"] as const) : []), ...(currentHere ? [currentKind] : []), ...(proxy ? (["proxy"] as const) : [])];
  // nothing picked: what the player takes by itself, the clip's own file when it plays here, else its proxy
  const shown = !detail || files.length < 2 ? undefined : picked && files.includes(picked) ? picked : (currentHere && check.url) || !proxy ? currentKind : "proxy";
  const showOriginal = !!filmed && shown === "original";
  const selectedId = showOriginal ? filmed.id : a.versionId;
  const selectedCheck = showOriginal ? here?.[selectedId] : check;
  const checkPhoto = async (path: string) => {
    if (here?.[selectedId]) {
      const fresh = (await again())[selectedId];
      if (fresh) return fresh.state === "here" && !!fresh.url;
    }
    // A verified location can be the only answer, even after a pick. Check it again on
    // this Mac without waiting for another server lookup or opening a different version.
    if (selectedId !== a.versionId || (await placesState([path]))?.states[path] !== "here" || !(await matchesPhotoSize(path, a.bytes))) return false;
    setPhoto({ versionId: selectedId, path, check: { state: "here", path, url: localMediaUrl(path) } });
    return true;
  };
  const showProxy = !!proxy && shown === "proxy";
  const own = detail?.sourcePath ?? (check?.state === "here" && check.url ? check.path : undefined);
  const path = showOriginal ? filmed.path : own;
  // Frame rate is the same for every file of a clip (each copy keeps its original's); Size is the proxy's own
  const facts = factsOf(showProxy ? { ...a, width: proxy.w, height: proxy.h } : a);
  // the file is on this Mac and Finder can show it (either the server's place row or the Mac app's live check confirms it)
  const away = a.kind === "image" ? awayLine(selectedCheck) : null;
  const canShowHere = !away && (revealsHere(placeWord) || (canReveal() && currentHere));
  // Modern Mac apps resolve the version themselves. A photo known to be here doesn't need
  // to wait for the detail's path before the person can reveal it.
  const byId = a.kind === "image" && revealsAnywhere() && (currentHere || placeWord?.word === "here");
  const inFinder = a.state !== "missing" && canShowHere && (!!path || byId);
  const more = !inTrash && (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" aria-label="More" title="More" className="ml-auto h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground">
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {inFinder && file && (
          <DropdownMenuItem asChild>
            <a href={file.href} download={file.name}>
              <Download className="h-4 w-4" />
              {file.label}
            </a>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => setSharing(true)}>
          <Share2 className="h-4 w-4" />
          Share
        </DropdownMenuItem>
        {/* only a take someone talks in: an edit is built on those, and B-roll is laid over them by the edit itself */}
        {a.kind === "video" && a.roll === "a" && canChange(me, "editor") && (
          <DropdownMenuItem onSelect={newEdit}>
            <Clapperboard className="h-4 w-4" />
            New project
          </DropdownMenuItem>
        )}
        {a.blur === "yes" && !fixed && mayKeepAsFilmed && faceBlur && (
          <DropdownMenuItem onSelect={() => void changeBlur(false)}>
            <ScanFace className="h-4 w-4" />
            Keep as shot
          </DropdownMenuItem>
        )}
        {a.blur === "no" && !fixed && faceBlur && (
          <DropdownMenuItem onSelect={() => void changeBlur(true)}>
            <ScanFace className="h-4 w-4" />
            Blur faces
          </DropdownMenuItem>
        )}
        {a.kind === "video" && !a.review && !readOnly && <DropdownMenuSeparator />}
        {a.kind === "video" && !a.review && !readOnly && (
          <>
            <DropdownMenuItem onSelect={(e) => { e.preventDefault(); rotate(270); }}>
              <RotateCcw className="h-4 w-4" />
              Rotate left
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={(e) => { e.preventDefault(); rotate(90); }}>
              <RotateCw className="h-4 w-4" />
              Rotate right
            </DropdownMenuItem>
          </>
        )}
        {!a.review && !readOnly && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => onTrash(true)}>
              <Trash2 className="h-4 w-4" />
              Move to trash
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const inFolders = detail?.collections ?? [];
  const revealable = a.state !== "missing" && canShowHere;
  const tell = (problem: string | null) => void (problem && onError(problem));
  const revealFile = (p?: string, id = photoVersion(a)) => void revealClip(libraryId, a.id, p, id).then(tell);
  // the files on this computer the Location menu shows or copies, in the chain's order: the original of a blurred copy,
  // the clip's own file, and its kept proxy once the Mac app says where that is (an older one names no path: no items)
  const kept = check?.proxyPath;
  const before = filmed?.path;
  const filesHere: { kind: FileKind; path: string; show?: () => void }[] = [
    ...(before && own ? [{ kind: "original" as const, path: before, show: revealable ? () => revealFile(before, filmed?.id) : undefined }] : []),
    ...(own ? [{ kind: currentKind, path: own, show: revealable ? () => revealFile(own) : undefined }] : []),
    ...(kept ? [{ kind: "proxy" as const, path: kept, show: () => void revealProxy(a.versionId).then(tell) }] : []),
  ];
  // one file, the clip's own, needs no name
  const named = filesHere.length > 1 || !own;
  const kind = useAuth((s) => s.kind);
  // This Mac's server is this computer: what it holds is here
  const server = kind === "mac" ? placeLine({ word: "here" }) : WORDS.server;
  // where the shown file is: the proxy on this computer or on the server, else the original's place
  let effectivePlace = placeWord;
  if (!showProxy && selectedCheck?.state === "here") {
    if (selectedCheck.needs === "access") effectivePlace = { word: "needs_ok" };
    else if (a.kind === "image" || placeWord?.word !== "needs_ok") effectivePlace = { word: "here" };
  }
  const whereLine = showProxy
    ? (proxy.url.startsWith("/api/") ? server : placeLine({ word: "here" }))
    : away ?? (effectivePlace ? placeLine(effectivePlace) : (filesHere[0]?.path ?? server));
  // a server others open has a link to the clip; This Mac's own address opens on this Mac only
  const linkable = hasTeam(kind);
  // no clipboard (a server opened over plain http) and a write the browser refuses both say so
  const copyText = (p: string) =>
    void (navigator.clipboard?.writeText(p) ?? Promise.reject(new Error("no clipboard"))).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => onError(WORDS.couldNotCopy),
    );
  const reveal = () => revealFile(path, showOriginal ? filmed.id : undefined);
  const open = (id: string, at?: number) => navigate(`/library?library=${encodeURIComponent(libraryId)}&asset=${encodeURIComponent(id)}${at ? `&at=${at}` : ""}`);

  const title = <SheetTitle className={cn("min-w-0 flex-1 break-words text-base", win && "pr-8")}>{a.title}</SheetTitle>;
  const head = (
    <div className="flex flex-col gap-3">
      {!win && (
        <div className="flex items-start gap-2">{title}</div>
      )}
      <DescriptionBox key={a.versionId} libraryId={libraryId} asset={a} readOnly={fixed} onSaved={saved} onError={onError} />
      {faceBlur && !fixed && mayKeepAsFilmed && canChange(me, "media") && a.kind === "image" && a.blur === "yes" && current?.blurred && current.of && (
        <FixFaceBlur key={`blur-${a.versionId}`} versionId={a.versionId} onDone={() => setReread((n) => n + 1)} onKeep={() => changeBlur(false)} />
      )}
      <WhatHappens
        key={`shots-${a.versionId}`}
        libraryId={libraryId}
        detail={detail}
        now={now}
        readOnly={fixed}
        onSeek={seek}
        onAlike={alike.hits.length || alike.at !== undefined ? alikeAt : undefined}
        onSaved={saved}
        onError={onError}
      />
      {(facts.length > 0 || inFolders.length > 0 || filesHere.length > 0 || linkable || placeWord) && (
        // one list of label and value: the facts, the clip's folders, which file plays (Original / Blurred / Proxy) and where it is
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1 text-xs">
          {[...facts, ...(inFolders.length ? [[inFolders.length > 1 ? "Folders" : "Folder", inFolders.map((c) => c.name).join(", ")] as const] : [])].map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-zinc-500">{k}</dt>
              <dd className="truncate tabular-nums">{v}</dd>
            </div>
          ))}
          {shown && (
            <div className="contents">
              <dt className="text-zinc-500">File</dt>
              <dd>
                <ToggleGroup type="single" variant="outline" size="sm" className="justify-start" value={shown} onValueChange={(v) => {
                    if (!v) return;
                    setSwapAt(media.current?.currentTime);
                    setPicked(v as FileKind);
                  }} aria-label="File">
                  {files.map((f) => (
                    <ToggleGroupItem key={f} value={f} className="h-6 px-2 text-xs">
                      {WORDS.file[f]}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </dd>
            </div>
          )}
          {(filesHere.length > 0 || linkable || placeWord || showProxy) && (
            <div className="contents">
              <dt className="text-zinc-500">Location</dt>
              <dd className="min-w-0">
                {filesHere.length || linkable ? (
                  // the files on this computer (the admin, on a server that has it): show each in Finder, copy each path; on a server, its link too
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="sm" variant="ghost" className="h-6 max-w-full gap-1 px-0 text-xs font-normal hover:bg-transparent hover:text-foreground">
                        <span className="truncate">{copied ? "Copied" : whereLine}</span>
                        <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start">
                      {filesHere.map(
                        (f) =>
                          f.show && (
                            <DropdownMenuItem key={`show-${f.kind}`} onSelect={f.show}>
                              <FolderOpen className="h-4 w-4" />
                              {WORDS.show(named ? f.kind : undefined)}
                            </DropdownMenuItem>
                          ),
                      )}
                      {filesHere.some((f) => f.show) && <DropdownMenuSeparator />}
                      {filesHere.map((f) => (
                        <DropdownMenuItem key={`copy-${f.kind}`} title={f.path} onSelect={() => copyText(f.path)}>
                          <Copy className="h-4 w-4" />
                          {WORDS.copyPath(named ? f.kind : undefined)}
                        </DropdownMenuItem>
                      ))}
                      {linkable && filesHere.length > 0 && <DropdownMenuSeparator />}
                      {linkable && (
                        <DropdownMenuItem onSelect={() => copyText(new URL(clipHref(libraryId, a.id), window.location.origin).href)}>
                          <Link2 className="h-4 w-4" />
                          Copy link
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <span className="block truncate">{whereLine}</span>
                )}
              </dd>
            </div>
          )}
        </dl>
      )}
      {/* a no says why (contracts BlurNote): Face Blur went over it and found no face, or a person kept it. A file left
          as it was when Blur faces went on says nothing (What's made counts it). Blur faces, the way back, is in the ⋯ menu */}
      {a.blur === "no" && a.blurNote !== "skipped" && faceBlur && (
        <div className="text-xs text-zinc-400">{a.blurNote === "none" ? LIBRARY_WORDS.noFaces : LIBRARY_WORDS.keptAsFilmed}</div>
      )}
      {blur && (
        <div className="flex items-center justify-between gap-2 text-xs text-zinc-400">
          {BLUR_WORDS[blur.kind]}
          {blur.kind === "failed" && !fixed && (
            <Button size="sm" variant="outline" className="h-7" onClick={() => void retry(a.versionId).catch((e: unknown) => onError(message(e)))}>
              Retry
            </Button>
          )}
        </div>
      )}
      {(() => {
        const sendJob = detail?.jobs.find((j) => j.kind === "send" && j.state === "failed");
        const failedSend = detail ? !!sendJob : a.failed?.step === "send";
        if (!failedSend) return null;
        const err = detail ? sendJob?.error : a.failed?.error;
        return (
          <div className="flex items-center justify-between gap-2 text-xs text-amber-500">
            <span>{failedWords("send", err ?? "")}</span>
            {!fixed && (
              <Button
                size="sm"
                variant="outline"
                className="h-7"
                onClick={() =>
                  void retryUpload(libraryId, a.id).then(
                    () => setReread((n) => n + 1),
                    (e: unknown) => onError(message(e)),
                  )
                }
              >
                Retry
              </Button>
            )}
          </div>
        );
      })()}
      <TagEditor libraryId={libraryId} asset={a} readOnly={fixed} onSaved={saved} onError={onError} />
      {!placeWord && a.state === "missing" && (
        <p className="text-xs text-zinc-400">
          The file was moved or renamed, or its drive isn't connected.
        </p>
      )}
      {a.kind === "image" ? <FileAccess key={`access-${selectedId}`} check={selectedCheck} refresh={again} checkPhoto={checkPhoto} /> : <div ref={setPlayerButtons} className="empty:hidden" />}
      <Locate libraryId={libraryId} versionId={a.versionId} missing={a.state === "missing"} onMac={!!a.onMac} />
    </div>
  );

  // one row: the everyday tools written out, the rest in the menu at the end
  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      {inTrash ? (
        !a.review && !readOnly && (
          <Button size="sm" variant="outline" onClick={() => onTrash(false)}>
            <RotateCcw className="h-4 w-4" />
            Restore
          </Button>
        )
      ) : (
        <>
          {inFinder ? (
            <Button size="sm" variant="outline" onClick={reveal}>
              <FolderOpen className="h-4 w-4" />
              Show in Finder
            </Button>
          ) : (
            file && (a.state !== "missing" || current?.download || needsProxyDownload(a)) && (
              <Button size="sm" variant="outline" asChild>
                <a href={file.href} download={file.name}>
                  <Download className="h-4 w-4" />
                  {file.label}
                </a>
              </Button>
            )
          )}
          {moveTo.length > 0 && !readOnly && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="outline">
                  <FolderInput className="h-4 w-4" />
                  {folderAction(moveTo)}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80">
                {moveTo.map((o) => (
                  <DropdownMenuItem key={o.id ?? "top"} onSelect={() => move(o.id)} style={{ paddingLeft: `${0.5 + o.depth * 0.75}rem` }}>
                    {o.name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {more}
        </>
      )}
    </div>
  );

  const said = playable && (
    <Transcript detail={detail} now={now} inTrash={inTrash} onSeek={seek} onRetry={() => rerunJobs(libraryId, a.id, ["transcribe"]).then(() => setReread((n) => n + 1), (e) => onError(message(e)))} />
  );

  // a small quiet strip, and nothing at all when no clip shares its pictures
  const similar = same.length > 0 && (
    <section aria-label="Shares pictures with" className="flex flex-col gap-1.5">
      <span className="text-xs text-zinc-500">Shares pictures with</span>
      <ul className="grid grid-cols-4 gap-1.5">
        {same.map((m) => (
          <li key={m.versionId}>
            <button
              type="button"
              className="block w-full"
              title={`${m.title} · ${Math.round(m.overlap * 100)}% the same`}
              aria-label={`${m.title}, ${Math.round(m.overlap * 100)}% the same`}
              onClick={() => navigate(`/library?library=${encodeURIComponent(m.libraryId)}&asset=${encodeURIComponent(m.assetId)}`)}
            >
              <img src={m.thumbUrl} alt="" className="aspect-video w-full rounded-md bg-zinc-900 object-cover transition-opacity hover:opacity-80" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );

  // close in meaning: the same quiet strip, nothing when no clip is near
  const related = near.length > 0 && (
    <section aria-label="Close in meaning" className="flex flex-col gap-1.5">
      <span className="text-xs text-zinc-500">Close in meaning</span>
      <ul className="grid grid-cols-4 gap-1.5">
        {near.map((c) => (
          <li key={c.id}>
            <button type="button" className="block w-full" title={c.title} aria-label={c.title} onClick={() => open(c.id)}>
              <img
                src={`/api/library/media/${c.versionId}/thumb`}
                alt=""
                className="aspect-video w-full rounded-md bg-zinc-900 object-cover transition-opacity hover:opacity-80"
              />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );

  // More like this: the same strip; a shot of this clip plays here, another clip opens at its shot
  const looks = alike.hits.length > 0 && (
    <section aria-label="More like this" className="flex flex-col gap-1.5">
      <span className="text-xs text-zinc-500">{alike.at === undefined ? "More like this" : `More like ${clock(alike.at)}`}</span>
      <ul className="grid grid-cols-4 gap-1.5">
        {alike.hits.slice(0, 8).map((h) => (
          <li key={`${h.asset.id}@${h.seconds ?? ""}`}>
            <button
              type="button"
              className="block w-full"
              title={h.seconds === undefined ? h.asset.title : `${h.asset.title} · ${clock(h.seconds)}`}
              aria-label={h.seconds === undefined ? h.asset.title : `${h.asset.title} at ${clock(h.seconds)}`}
              onClick={() => (h.asset.id === asset.id && h.seconds !== undefined ? seek(h.seconds) : open(h.asset.id, h.seconds))}
            >
              <img
                src={`/api/library/media/${h.asset.versionId}/thumb`}
                alt=""
                className="aspect-video w-full rounded-md bg-zinc-900 object-cover transition-opacity hover:opacity-80"
              />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );

  // the clip's earlier files, each downloadable; only once there is more than one
  const versions = (detail?.versions?.length ?? 0) > 1 && detail && (
    <section aria-label="Versions" className="flex flex-col gap-1">
      <span className="text-xs text-zinc-500">Versions</span>
      <ul className="-mx-1 flex flex-col">
        {detail.versions.map((v) => {
          const file = clipDownload({ title: `${a.title} v${v.n}`, versionId: v.id, download: v.download });
          const label = file ? `${file.label} version ${v.n}` : undefined;
          return (
            <li key={v.id} className="flex items-center gap-2 rounded px-1 text-sm hover:bg-zinc-500/10">
              <span className="w-5 shrink-0 tabular-nums text-zinc-500">{v.n}</span>
              <span className="min-w-0 flex-1 truncate tabular-nums">
                {day(v.createdAt)}
                <span className="text-zinc-500">{` · ${fmtBytes(v.bytes)} · ${v.createdBy}${detail.versions.some((x) => x.blurred) ? (v.blurred ? " · Blurred" : " · Original") : ""}`}</span>
              </span>
              {file && <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" asChild>
                <a href={file.href} download={file.name} aria-label={label} title={label}>
                  <Download className="h-3.5 w-3.5" />
                </a>
              </Button>}
            </li>
          );
        })}
      </ul>
    </section>
  );

  const jobs = detail?.jobs
    .filter((j) => (j.kind === "describe" || j.kind === "embed") && (j.state === "needs_key" || j.state === "failed"))
    .map((j) => (
      <p key={j.kind} className="text-xs text-zinc-500">
        {j.kind === "describe" ? "Description" : "Search by meaning"}
        {/* waiting for an AI or a key: a few words, the place to add it one click away */}
        {j.state === "needs_key" ? (
          <>
            {" "}
            <Link to={NEEDS[j.kind === "describe" ? "describe" : "embed"].href} className="underline-offset-4 hover:underline">
              needs {NEEDS[j.kind === "describe" ? "describe" : "embed"].needs}
            </Link>
          </>
        ) : (
          `: ${j.error ?? "not made"}`
        )}
      </p>
    ));

  const picture = playable ? (
    <ClipPlayer
      // a pick remounts the player; with none it takes the proxy by itself where the clip's own file isn't here
      key={showOriginal ? filmed.id : picked === "proxy" && showProxy ? `${a.versionId}:proxy` : a.versionId}
      asset={showOriginal ? { ...a, versionId: filmed.id, proxyOnly: filmed.download === "proxy" || undefined } : a}
      file={picked === "proxy" && showProxy ? "proxy" : undefined}
      detail={detail}
      media={media}
      startAt={swapAt ?? startAt} onPrev={onPrev} onNext={onNext} onTime={setNow} fill={win} serverPlays={showOriginal ? false : serverPlays} actions={playerButtons} />
  ) : a.kind === "image" ? (
    <ClipImage
      key={selectedId}
      onLocalLoad={onLocalPhotoLoad}
      asset={showOriginal ? { ...a, versionId: selectedId, bytes: filmed.bytes, thumbUrl: undefined, photoPath: undefined } : a}
      fill={win}
      check={selectedCheck ?? (macPlaces() && !here ? null : undefined)}
      retry={() => {
        setLookup((n) => n + 1);
        setReread((n) => n + 1);
        return again();
      }}
    />
  ) : (
    win && (
      <div className="flex h-40 w-full items-center justify-center text-zinc-600 md:h-full">
        <FileText className="h-10 w-10" />
      </div>
    )
  );
  const share = !inTrash && <ClipShare libraryId={libraryId} assetId={a.id} versionId={a.versionId} title={a.title} open={sharing} onOpenChange={setSharing} />;

  if (win)
    return (
      // focusable first, so the window puts the focus here and Space is the player's, not the first button's
      <div tabIndex={0} className="flex h-full min-h-0 flex-col outline-none md:flex-row">
        <div className="relative flex shrink-0 items-center justify-center bg-black md:min-h-0 md:min-w-0 md:flex-1">{picture}</div>
        <aside aria-label="About this clip" className="flex min-h-0 flex-1 flex-col border-t border-border md:w-96 md:flex-none md:border-l md:border-t-0">
          {/* the name stays put beside the close button; what is under it scrolls */}
          <div className="px-5 pb-3 pt-5">{title}</div>
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-scroll px-5 pb-5">
            {head}
            {said}
            {versions}
            {similar}
            {related}
            {looks}
            {jobs}
          </div>
          {/* the assistant's button is hidden while a clip is open (index.css), so the actions need no room for it */}
          <div className="border-t border-border p-4">{actions}</div>
        </aside>
        {share}
      </div>
    );

  return (
    <div tabIndex={0} className="flex flex-col gap-4 p-4 pt-12 outline-none">
      {picture}
      {head}
      {actions}
      {said}
      {versions}
      {similar}
      {related}
      {looks}
      {jobs}
      {share}
    </div>
  );
}

/**
 * The clip's tags: a chip each (the AI's marked), × takes one off (Undo puts it back), and a box that adds one, with the
 * library's tags that fit as suggestions (↑ ↓ pick, Enter adds, Escape closes them). Saved as the whole list (PATCH
 * tags): a tag kept keeps whose it is.
 */
function TagEditor({
  libraryId,
  asset,
  readOnly,
  onSaved,
  onError,
}: {
  libraryId: string;
  asset: AssetCard;
  readOnly: boolean;
  onSaved: (a: AssetCard) => void;
  onError: (e: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const [all, setAll] = useState<TagCount[] | null>(null);
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState(-1);
  // an Undo after the clip closed or another opened must not put this one back on screen
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  const shown = (x: AssetCard) => alive.current && onSaved(x);
  const save = (tags: string[], aiTags?: string[]) => updateAsset(libraryId, asset.id, { tags, aiTags });
  const list = open && all ? tagSuggestions(all, asset.tags, typed) : [];
  const busy = open && (typed !== "" || list.length > 0); // Escape is the box's while it has something to close

  const add = (t: string) => {
    const tag = t.trim();
    setTyped("");
    setPick(-1);
    if (!tag || asset.tags.some((x) => x.toLowerCase() === tag.toLowerCase())) return;
    save([...asset.tags, tag]).then(shown, (e) => onError(message(e)));
  };
  const remove = (t: string) =>
    save(asset.tags.filter((x) => x !== t)).then(
      (x) => {
        shown(x);
        const ai = asset.aiTags.includes(t);
        undoable("tag removed", () => getAsset(libraryId, asset.id).then((d) => (d.tags.includes(t) ? d : save([...d.tags, t], ai ? [t] : undefined))).then(shown), 1);
      },
      (e) => onError(message(e)),
    );

  const userTags = asset.tags.filter((t) => !asset.aiTags.includes(t));
  const aiTags = asset.tags.filter((t) => asset.aiTags.includes(t));
  if (readOnly && !asset.tags.length) return null;
  return (
    <section aria-label="Tags" className="flex flex-col gap-1.5">
      <ul className="flex flex-wrap items-center gap-1">
        {[...userTags, ...aiTags].map((t) => (
          <li
            key={t}
            title={asset.aiTags.includes(t) ? "Tagged by the AI" : undefined}
            className={`flex items-center rounded-full border py-0.5 pl-2 pr-1 text-[11px] ${asset.aiTags.includes(t) ? "border-zinc-500/25 text-zinc-500" : "border-transparent bg-zinc-500/15 text-zinc-300"}`}
          >
            {t}
            {readOnly ? (
              <span className="w-1" />
            ) : (
              <button type="button" aria-label={`Remove ${t}`} title="Remove" className="ml-0.5 rounded-full p-0.5 hover:bg-zinc-500/20 hover:text-zinc-300" onClick={() => void remove(t)}>
                <X className="h-3 w-3" />
              </button>
            )}
          </li>
        ))}
        {!readOnly && (
          // the box that adds one sits after the chips, as small as one
          <li className="flex">
            <input
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                setPick(-1);
                setOpen(true);
              }}
              onFocus={() => {
                setOpen(true);
                if (!all) listTags(libraryId).then(setAll, () => setAll([]));
              }}
              onBlur={() => setOpen(false)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  if (!list.length) return;
                  e.preventDefault();
                  setPick((i) => (e.key === "ArrowDown" ? (i + 1) % list.length : i <= 0 ? list.length - 1 : i - 1));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  add(list[pick] ?? typed);
                } else if (e.key === "Escape" && busy) {
                  setTyped("");
                  setPick(-1);
                  setOpen(false);
                }
              }}
              data-own-escape={busy ? "" : undefined}
              placeholder="Add tag"
              aria-label="Add a tag"
              role="combobox"
              aria-expanded={list.length > 0}
              aria-controls="clip-tag-suggestions"
              aria-activedescendant={pick >= 0 ? `clip-tag-${pick}` : undefined}
              className="h-[22px] w-20 rounded-full border border-dashed border-zinc-500/40 bg-transparent px-2 text-[11px] text-zinc-300 placeholder:text-zinc-500 transition-[width] hover:border-zinc-500/60 focus:w-40 focus:border-solid focus:border-zinc-500/60 focus:outline-none"
            />
          </li>
        )}
      </ul>
      {list.length > 0 && (
        <ul id="clip-tag-suggestions" role="listbox" aria-label="Suggested tags" className="flex flex-col rounded-md border border-zinc-500/25 py-1 text-xs">
          {list.map((t, i) => (
            <li
              key={t}
              id={`clip-tag-${i}`}
              role="option"
              aria-selected={i === pick}
              // pressed before the box loses the focus, so the pick lands
              onMouseDown={(e) => {
                e.preventDefault();
                add(t);
              }}
              className={cn("cursor-pointer px-2 py-1 text-zinc-400 hover:bg-zinc-500/10", i === pick && "bg-zinc-500/15 text-zinc-200")}
            >
              {t}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * What happens in the clip, under its description: its timeline's moments (api/library/timeline.ts, from its picture and
 * sound), each a button that plays from there, what the sound adds and what changed quieter under it; its shot
 * descriptions under the moment each starts in, shown with Shots. Without a timeline, the shots alone, and Make timeline
 * asks for one (its look runs again, lines kept, and Gemini watches it). Each line marks itself while it plays. The
 * person can rewrite a shot's line; theirs wins over the AI's (shown quieter, as the AI's description is), and saving it
 * empty brings the AI's back. Nothing while the clip has neither.
 */
function WhatHappens({
  libraryId,
  detail,
  now,
  readOnly,
  onSeek,
  onAlike,
  onSaved,
  onError,
}: {
  libraryId: string;
  detail: AssetDetail | null;
  now: number;
  readOnly: boolean;
  onSeek: (s: number) => void;
  /** More like this on one shot; absent where the clip has no picture vectors */
  onAlike?: (at: number) => void;
  onSaved: (a: AssetCard) => void;
  onError: (e: string) => void;
}) {
  const [editing, setEditing] = useState<{ seg: number; text: string; was: string } | null>(null);
  const [withShots, setWithShots] = useState(false);
  const [asked, setAsked] = useState(false);
  const have = useSetup((s) => s.view?.have);
  const shots = detail?.shots ?? [];
  const events = detail?.timeline ?? [];
  if (!detail || (!shots.length && !events.length)) return null;
  const save = () =>
    editing &&
    updateShot(libraryId, detail.id, editing.seg, editing.text.trim())
      .then((x) => {
        setEditing(null);
        onSaved(x);
      })
      .catch((e) => onError(message(e)));
  const makeTimeline = () =>
    rerunJobs(libraryId, detail.id, ["timeline"])
      .then(() => setAsked(true))
      .catch((e) => onError(message(e)));
  const shotsShown = !events.length || withShots;
  const shot = (s: (typeof shots)[number]) =>
    editing?.seg === s.seg ? (
      <form
        key={s.seg}
        className="flex flex-col gap-1.5 px-1 py-0.5"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <input
          autoFocus
          value={editing.text}
          maxLength={200}
          aria-label={`Shot at ${clock(s.a)}`}
          onChange={(e) => setEditing({ ...editing, text: e.target.value })}
          className="w-full rounded-md border border-zinc-500/30 bg-transparent px-2 py-1 text-sm"
        />
        <div className="flex items-center gap-2">
          <Button size="sm" type="submit" disabled={editing.text.trim() === editing.was}>
            Save
          </Button>
          <Button size="sm" type="button" variant="ghost" onClick={() => setEditing(null)}>
            Cancel
          </Button>
        </div>
      </form>
    ) : (
      <div key={s.seg} className={cn("group flex items-start rounded hover:bg-zinc-500/10", now >= s.a && now < s.b && "bg-zinc-500/15")}>
        <button
          type="button"
          onClick={() => onSeek(s.a)}
          aria-current={now >= s.a && now < s.b ? "true" : undefined}
          className={cn("flex min-w-0 flex-1 gap-2 px-1 py-0.5 text-left text-sm", s.source === "ai" && "text-zinc-400")}
        >
          <span className="shrink-0 font-mono text-xs leading-5 text-zinc-500">{clock(s.a)}</span>
          <span>
            {s.text}
            {s.flaws?.map((f) => (
              <span key={f} className="ml-1.5 whitespace-nowrap rounded bg-zinc-500/15 px-1 text-xs text-zinc-500">
                {f}
              </span>
            ))}
          </span>
        </button>
        {onAlike && (
          <button
            type="button"
            aria-label={`More like the shot at ${clock(s.a)}`}
            title="More like this"
            onClick={() => onAlike(s.a)}
            className="shrink-0 rounded p-1 text-zinc-500 opacity-0 hover:text-zinc-300 focus-visible:opacity-100 group-hover:opacity-100"
          >
            <Images className="h-3.5 w-3.5" />
          </button>
        )}
        {!readOnly && (
          <button
            type="button"
            aria-label={`Edit the shot at ${clock(s.a)}`}
            title="Edit"
            onClick={() => setEditing({ seg: s.seg, text: s.text, was: s.text })}
            className="shrink-0 rounded p-1 text-zinc-500 opacity-0 hover:text-zinc-300 focus-visible:opacity-100 group-hover:opacity-100"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    );
  const moment = (e: (typeof events)[number]) => {
    const on = now >= e.a && now < Math.max(e.b, e.a + 0.5);
    return (
      <button
        type="button"
        onClick={() => onSeek(e.a)}
        aria-current={on ? "true" : undefined}
        className={cn("flex gap-2 rounded px-1 py-0.5 text-left text-sm hover:bg-zinc-500/10", on && "bg-zinc-500/15")}
      >
        <span className="shrink-0 font-mono text-xs leading-5 text-zinc-500">{clock(e.a)}</span>
        <span className="flex min-w-0 flex-col">
          <span>{e.what}</span>
          {(e.sound || e.change) && <span className="text-xs text-zinc-500">{[e.sound, e.change].filter(Boolean).join(" · ")}</span>}
        </span>
      </button>
    );
  };
  return (
    <section aria-label="What happens" className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <span className="text-xs text-zinc-500">What happens</span>
        {events.length > 0 && shots.length > 0 && (
          <button
            type="button"
            aria-pressed={withShots}
            onClick={() => setWithShots(!withShots)}
            className={cn("rounded px-1.5 text-xs text-zinc-500 hover:text-zinc-300", withShots && "bg-zinc-500/15 text-zinc-300")}
          >
            Shots
          </button>
        )}
      </div>
      <div className="-mx-1 flex max-h-96 flex-col gap-0.5 overflow-y-auto [scrollbar-gutter:stable]">
        {shotsByMoment(events, shots).map((g, i) => (
          <div key={i} className="flex flex-col gap-0.5">
            {g.event && moment(g.event)}
            {shotsShown && g.shots.length > 0 && <div className={cn("flex flex-col gap-0.5", g.event && "pl-4")}>{g.shots.map(shot)}</div>}
          </div>
        ))}
      </div>
      {detail.timelineSeenOnly && !readOnly && !!have && !have.includes("GEMINI_API_KEY") && (
        <p className="text-xs text-zinc-500">
          Made from the picture alone:{" "}
          <Link to="/settings/keys#api-key-GEMINI_API_KEY" className="underline underline-offset-4 hover:text-zinc-300">
            a Gemini key
          </Link>{" "}
          adds what is heard
        </p>
      )}
      {!events.length && !readOnly && (
        <div className="-ml-2 flex">
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-zinc-500" disabled={asked} onClick={() => void makeTimeline()}>
            <Clock className="h-3.5 w-3.5" />
            {asked ? "Queued" : "Make timeline"}
          </Button>
        </div>
      )}
    </section>
  );
}

/** What is said in the clip, each line a button that plays from there; the line playing now is marked. */
function Transcript({
  detail,
  now,
  inTrash,
  onSeek,
  onRetry,
}: {
  detail: AssetDetail | null;
  now: number;
  inTrash: boolean;
  onSeek: (s: number) => void;
  onRetry: () => void;
}) {
  const job = detail?.jobs.find((j) => j.kind === "transcribe");
  const waiting = job?.state === "queued" || job?.state === "running";
  const transcript = detail?.transcript;
  if (detail && transcript)
    return (
      <section aria-label="Transcript" className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-zinc-500">Transcript</span>
          <Button
            size="sm" variant="ghost" className="h-7 px-2 text-xs"
            onClick={() => downloadText(
              `${detail.title.replace(/[\/:]/g, "_")} transcript.txt`,
              transcript.segments.map((seg) => `[${clock(seg.start)}] ${seg.text}`).join("\n"),
              "text/plain;charset=utf-8",
            )}
          >
            <Download className="h-3.5 w-3.5" /> Save transcript
          </Button>
        </div>
        <div className="-mx-1 flex flex-col gap-0.5">
          {transcript.segments.map((seg, i) => {
            const on = now >= seg.start && now < seg.end;
            return (
              <button
                key={i}
                type="button"
                onClick={() => onSeek(seg.start)}
                aria-current={on ? "true" : undefined}
                className={cn("flex gap-2 rounded px-1 py-0.5 text-left text-sm hover:bg-zinc-500/10", on && "bg-zinc-500/15")}
              >
                <span className="shrink-0 font-mono text-xs leading-5 text-zinc-500">{clock(seg.start)}</span>
                <span>{seg.text}</span>
              </button>
            );
          })}
        </div>
      </section>
    );
  if (!job) return null;
  return (
    <p className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
      {waiting ? job.error || "Transcribing" : job.state === "done" ? "No speech" : job.state === "stopped" ? "Transcript stopped" : job.error ?? "Could not transcribe the clip"}
      {(job.state === "needs_key" || job.state === "failed" || job.state === "stopped") && !inTrash && (
        <Button size="sm" variant="outline" className="h-7" onClick={onRetry}>
          Retry
        </Button>
      )}
    </p>
  );
}

/**
 * The asset's description: a person's text wins over the AI's, which shows (marked AI) until someone writes one. Edit
 * opens the box; saving it empty removes the person's text. "Describe with AI" queues the describe job as the caller.
 */
function DescriptionBox({
  libraryId,
  asset,
  readOnly,
  onSaved,
  onError,
}: {
  libraryId: string;
  asset: AssetCard;
  readOnly: boolean;
  onSaved: (a: AssetCard) => void;
  onError: (e: string) => void;
}) {
  const mine = asset.description?.source === "user" ? asset.description.text : "";
  const [text, setText] = useState<string | null>(null); // null: not editing
  const [queued, setQueued] = useState(false);
  const save = () =>
    updateAsset(libraryId, asset.id, { description: (text ?? "").trim() })
      .then((x) => {
        setText(null);
        onSaved(x);
      })
      .catch((e) => onError(message(e)));
  const describe = () =>
    rerunJobs(libraryId, asset.id, ["describe"])
      .then(() => setQueued(true))
      .catch((e) => onError(message(e)));

  if (text !== null)
    return (
      <section aria-label="Description" className="flex flex-col gap-1.5 text-sm">
        <textarea
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          placeholder="Describe this clip"
          aria-label="Description"
          className="w-full rounded-md border border-zinc-500/30 bg-transparent p-2"
        />
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={text.trim() === mine} onClick={() => void save()}>
            Save
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setText(null)}>
            Cancel
          </Button>
        </div>
      </section>
    );

  return (
    <section aria-label="Description" className="flex flex-col gap-1 text-sm">
      {asset.description && (
        <p className={cn("leading-relaxed", asset.description.source === "ai" && "text-zinc-400")}>
          {asset.description.text}
        </p>
      )}
      {asset.description?.ai && <p className="leading-relaxed text-zinc-400">{asset.description.ai}</p>}
      {!readOnly && (
        <div className="-ml-2 flex flex-wrap items-center">
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-zinc-500" onClick={() => setText(mine)}>
            <Pencil className="h-3.5 w-3.5" />
            {asset.description ? "Edit" : "Add description"}
          </Button>
          {(asset.kind === "video" || asset.kind === "image") && (
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-zinc-500" disabled={queued} onClick={() => void describe()}>
              <CtMark className="h-3.5 w-3.5" />
              {queued ? "Queued" : "Describe"}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
