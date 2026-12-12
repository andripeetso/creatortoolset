import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, FileVideo, Loader2, Upload, X, type LucideIcon } from "lucide-react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { openActivity } from "@/components/HomeActivity";
import { cn } from "@/lib/utils";
import {
  alphaFileName,
  cameraCut,
  drawnCamera,
  deadEdges,
  defaultCamera,
  defaultLook,
  faceFollower,
  normalizeLook,
  reframe,
  opaqueLook,
  outputSize,
  pointerAt,
  pointerPath,
  keptParts,
  zoomFloor,
  type CursorImages,
  type FaceTrack,
  type FrameShape,
  type ScreenEvents,
  type ScreenLook,
} from "@/lib/screen-recording";
import { exportBitrate, releaseExportBlob, renderScreenVideo } from "@/lib/screen-export";
import { clearScreenExportError, startScreenExport, stopScreenExport, useScreenExport } from "@/lib/screen-export-jobs";
import { cameraFor, editCamera, timing } from "@/lib/screen-edit";
import { EditingTools, useRecordingJob, workspaceStyle } from "./screen-editor/EditingTools";
import { useWaveform } from "./screen-editor/useWaveform";
import { heardTracks, splitSound } from "@/lib/screen-sound";
import { currentWorkspace } from "@/lib/current-workspace";
import { canSaveTransparent, tellRecorder, transparentVideoMade } from "@/lib/mac-record";
import type { ScreenSource } from "@/lib/screen-source";
import { Inspector, type InspectorTab } from "@/components/screen-editor/Inspector";
import { Timeline } from "@/components/screen-editor/Timeline";
import { Segmented } from "@/components/screen-editor/controls";
import { useMacRecorderState } from "@/components/settings/ThisMacSection";
import { usePlayer } from "@/components/screen-editor/usePlayer";
import { ExportDialog, exportSize, parseExportSettings, type ExportSettings } from "@/components/screen-editor/ExportDialog";

/**
 * A way out for the finished video. `run` gets it (`name` has no extension) and reports its own steps; `camera`: the
 * camera as its own file, where Export's Separate file is on (`blob` then has no camera).
 */
export type EditorAction = {
  label: string;
  title?: string;
  icon?: LucideIcon;
  primary?: boolean;
  /** A guide needs the narration and the picture in one clip. */
  singleFile?: boolean;
  /** asked before the video is made (`name` with no extension; `apart`: the camera comes as its own file too); false stops there */
  before?: (name: string, apart: boolean, workspace?: string) => Promise<boolean>;
  /** `signal`: the person pressed Stop; nothing should go on after it */
  run: (out: { blob: Blob; name: string; camera?: Blob; workspace?: string }, progress: (step: string, pct: number) => void, signal: AbortSignal) => Promise<void>;
};

const SIZE_KEY = "screen-editor-size";
const SETTINGS_KEY = "screen-editor-export";

const SHAPES: { id: FrameShape; label: string; title: string }[] = [
  { id: "source", label: "Auto", title: "The shape of what you recorded" },
  { id: "16:9", label: "16:9", title: "Wide" },
  { id: "9:16", label: "9:16", title: "Tall, for phones" },
  { id: "1:1", label: "1:1", title: "Square" },
  { id: "4:5", label: "4:5", title: "Portrait" },
];
const typing = (e: KeyboardEvent) => {
  const el = e.target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
};

/** A window's dead corners and edge lines (deadEdges), read from a frame half a second in; null where none or it can't be read. */
async function readDead(url: string): Promise<ScreenEvents["dead"] | null> {
  const v = document.createElement("video");
  v.muted = true;
  v.preload = "auto";
  v.src = url;
  try {
    await new Promise<void>((done, fail) => {
      setTimeout(() => fail(new Error("too slow")), 10_000);
      v.onloadeddata = () => {
        v.onseeked = () => done();
        v.currentTime = Math.min(0.5, (v.duration || 1) / 2);
      };
      v.onerror = () => fail(new Error("unreadable"));
    });
    const w = v.videoWidth;
    const h = v.videoHeight;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    if (!ctx || !w || !h) return null;
    ctx.drawImage(v, 0, 0);
    const px = ctx.getImageData(0, 0, w, h).data;
    return deadEdges((x, y) => Math.max(px[(y * w + x) * 4], px[(y * w + x) * 4 + 1], px[(y * w + x) * 4 + 2]), w, h);
  } catch {
    return null; // a picture from elsewhere can't be read: its corners stay as recorded
  } finally {
    v.removeAttribute("src");
    v.load();
  }
}

/**
 * The editor of a screen recording: the picture with its look, playing as it opens; under it the recording and its
 * zooms on a timeline; beside it the look (background, pointer, zooms, camera). Export makes the video on this
 * computer; the caller says where it goes (`actions`): Review adds it as the next version, the Screen Recorder saves
 * it or uploads it. `extra` goes before Export. `embedded` fills its parent (a page) instead of covering the window;
 * such a page hands over a place in its own top bar (`barSlot`) and Export goes there, so the screen has one bar.
 * `download` saves a file the way the page's downloads go. With it, in a Mac app that turns the editor's packed file
 * into a see-through video (lib/mac-record.ts canSaveTransparent), the background can be None: Export then has one
 * way out, that video. Anywhere else None is not offered and a look that says it is shown with the first gradient.
 * `cameraApart`: Export offers the camera as a file of its own (each action takes `camera`).
 */
export function ScreenRecordingEditor({
  source,
  meta,
  actions,
  download,
  onClose,
  extra,
  original,
  embedded = false,
  barSlot,
  cameraApart = false,
  href,
  destination,
}: {
  source: ScreenSource;
  meta: { name: string; duration: number; width: number; height: number };
  actions: EditorAction[];
  download?: (blob: Blob, fileName: string) => void;
  onClose?: () => void;
  extra?: ReactNode;
  /** Operations on the unedited recording, kept separate from the edited destinations. */
  original?: ReactNode;
  embedded?: boolean;
  barSlot?: HTMLElement | null;
  cameraApart?: boolean;
  /** Route back to this recording (e.g. `/record/<id>`), used by Activity and to reconnect progress on return. */
  href: string;
  /** Workspace name targeted by Send/Upload actions in ExportDialog. */
  destination?: string;
}) {
  const [events, setEvents] = useState<ScreenEvents | null>(null);
  const [saved, setLook] = useState<ScreenLook | null>(null);
  const canClear = !!download && canSaveTransparent();
  // what is shown and made; changes go to the saved one, which keeps its "none" for where it can be made
  const look = useMemo(() => (saved && !canClear ? opaqueLook(saved) : saved), [saved, canClear]);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<number | null>(null);
  const [tab, setTab] = useState<InspectorTab>("background");
  const [settings, setSettings] = useState<ExportSettings>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Record<string, unknown>;
      // kept by the older dialog: 1080p or 4K, and a bit rate of smaller, standard or best
      const old = { smaller: "medium", standard: "high", best: "best" }[String(kept.detail)];
      return parseExportSettings({ short: localStorage.getItem(SIZE_KEY) === "hd" ? 1080 : undefined, quality: old, ...kept });
    } catch {
      return parseExportSettings(null);
    }
  });
  const [exporting, setExporting] = useState<string | null>(null);
  const exportTrigger = useRef<HTMLButtonElement>(null);
  const [preparing, setPreparing] = useState(false);
  const asking = useRef(false);
  const activeJob = useScreenExport((s) => s.job);
  const exportError = useScreenExport((s) => s.error);
  const making = activeJob?.href === href ? activeJob : null;
  const otherExport = activeJob && activeJob.href !== href ? activeJob : null;
  // the source is read through a ref: its identity can change on every page render, its url cannot
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const { width, height } = meta;
  const base = meta.name.replace(/\.(mp4|mov|m4v|webm)$/i, "");

  const path = useMemo(() => (events ? pointerPath(events) : []), [events]);
  // Follow my face: where the face is in the camera (found before, or found now by the Mac app), and the cut that follows it
  const [faceTrack, setFaceTrack] = useState<FaceTrack | null | undefined>(undefined);
  const [finding, setFinding] = useState<number | null>(null);
  useEffect(() => {
    void sourceRef.current.faces?.().then(setFaceTrack, () => setFaceTrack(null));
  }, [source.url]);
  const follower = useMemo(() => faceFollower(faceTrack), [faceTrack]);
  // the pointer as it really looked: the cursors the recording saved (an I-beam over text, a hand over a link)
  const [cursorImages, setCursorImages] = useState<CursorImages | undefined>(undefined);
  useEffect(() => {
    const shapes = events?.cursors ?? [];
    const at = sourceRef.current.cursor;
    if (!shapes.length || !at) return;
    let gone = false;
    void Promise.all(
      shapes.map((_, i) =>
        fetch(at(i))
          .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
          .then((b) => createImageBitmap(b))
          .catch(() => null),
      ),
    ).then((images) => !gone && setCursorImages(images));
    return () => {
      gone = true;
    };
  }, [events?.cursors]);
  const mac = useMacRecorderState();
  const canFind = !!source.findFaces && !!mac && !!mac.faces;
  const findFaces = async () => {
    if (finding !== null) return;
    setFinding(0);
    try {
      setFaceTrack(await sourceRef.current.findFaces!((p) => setFinding(Math.round(p * 100))));
    } catch (e) {
      setFaceTrack(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setFinding(null);
    }
  };
  const player = usePlayer({ url: source.url, cameraUrl: source.cameraUrl, look, events, path, duration: meta.duration, width, height, faces: follower, cursors: cursorImages });
  // a recording filed without its length (one that stopped early) takes it from the file
  const duration = meta.duration > 0 ? meta.duration : player.mediaDuration;
  const tracks = events && look && heardTracks(look, events);
  const audioWave = useWaveform(source, duration, tracks?.voice ?? null, tracks?.sound ?? null);
  const workspaceId = source.workspace ?? currentWorkspace() ?? "local";
  const loaded = useRef<{ events: ScreenEvents; look: Partial<ScreenLook> | null } | null>(null);
  const [retry, setRetry] = useState(0);
  const [recovery, setRecovery] = useState<ScreenEvents | null>(null);

  useEffect(() => {
    let active=true;
    sourceRef.current
      .load()
      .then(({ events, look, warning, unreadable }) => {
        if (!active) return;
        if (!events) throw new Error("This recording has no pointer log");
        if (warning) setError(warning);
        if (unreadable) {
          setRecovery(events);
          return;
        }
        loaded.current = { events, look };
        setEvents(events);
        // a window's recording has black corners: read them from a frame, so they are drawn see-through
        if (!events.dead) void readDead(sourceRef.current.url).then((dead) => active && dead && setEvents((e) => (e ? { ...e, dead } : e)));
      })
      .catch((e: Error) => active && setError(e.message));
    return ()=>{active=false};
    // the url names the recording; a new source for the same one must not reload and lose edits
  }, [source.url, retry]);

  // the look needs the length: read it once both are known
  const lookRef = useRef<ScreenLook | null>(null);
  useEffect(() => {
    if (lookRef.current || !loaded.current || !(duration > 0)) return;
    const { events, look } = loaded.current;
    const base = normalizeLook(look, events, duration);
    const style = !look && sourceRef.current.study ? workspaceStyle(workspaceId, !!sourceRef.current.cameraUrl) : undefined;
    lookRef.current = style ? reframe(base,style,events,duration) : base;
    setLook(lookRef.current);
  }, [events, duration, workspaceId]);

  // every change is kept (the page can close any time), and can be undone
  const history = useRef({ past: [] as ScreenLook[], future: [] as ScreenLook[], at: 0 });
  const [, setSteps] = useState(0);
  const unsaved = useRef<ScreenLook | null>(null);
  const saver = useRef(0);
  const writing = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  // Send writes in order. A receipt for an older edit must never clear a newer one.
  const flush = useCallback(async () => {
    window.clearTimeout(saver.current);
    if (writing.current || !unsaved.current) return;
    writing.current = true;
    setSaving(true);
    try {
      while (unsaved.current) {
        const next: ScreenLook = unsaved.current;
        await sourceRef.current.saveLook(next);
        if (unsaved.current === next) unsaved.current = null;
        setSaveError("");
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Could not save this edit.");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }, []);
  const keep = useCallback((next: ScreenLook) => {
    lookRef.current = next;
    setLook(next);
    unsaved.current = next;
    window.clearTimeout(saver.current);
    saver.current = window.setTimeout(flush, 700);
  }, [flush]);
  useEffect(() => () => { void flush(); }, [flush]);
  const change = useCallback(
    (patch: Partial<ScreenLook>) => {
      const now = lookRef.current;
      if (!now) return;
      const h = history.current;
      const at = performance.now();
      // one drag is one step back: changes less than 0.6 s apart count as the same one
      if (at - h.at > 600) {
        h.past.push(now);
        if (h.past.length > 200) h.past.shift();
        setSteps((n) => n + 1);
      }
      h.at = at;
      h.future = [];
      keep(events ? reframe(now,patch,events,duration) : { ...now, ...patch });
    },
    [keep,events,duration],
  );
  const job = useRecordingJob(source, lookRef, (data, patch) => {
    setEvents((old) => (old ? { ...old, ...data } : old));
    change(patch);
  });
  const step = useCallback(
    (back: boolean) => {
      const h = history.current;
      const now = lookRef.current;
      const to = (back ? h.past : h.future).pop();
      if (!now || !to) return;
      (back ? h.future : h.past).push(now);
      h.at = 0;
      setSteps((n) => n + 1);
      keep(to);
    },
    [keep],
  );

  // where a zoom at t should look: the pointer there, or the nearest edge when it was outside the picture
  const aim = useCallback(
    (t: number) => {
      const p = pointerAt(path, t) ?? { x: 0.5, y: 0.5 };
      const inside = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000;
      return { x: inside(p.x), y: inside(p.y) };
    },
    [path],
  );
  const zoom = look && picked !== null ? look.zooms[picked] : undefined;

  /** Picks a zoom: its settings open, and the picture goes to where it is zoomed in, so a change is seen at once. */
  const pick = useCallback(
    (index: number | null) => {
      setPicked(index);
      const z = index !== null ? lookRef.current?.zooms[index] : undefined;
      if (!z) return;
      setTab("zoom");
      player.pause();
      const t = player.time();
      if (t < z.start + 0.7 || t > z.end - 0.7) player.seek((z.start + z.end) / 2);
    },
    [player],
  );

  // The camera in the picture: drag it to move what it shows, scroll over it to go closer (the Camera tab's Framing).
  // A press that moves is no play/pause click.
  const dragged = useRef(false);
  const updateCamera = useCallback(
    (patch: Partial<ScreenLook>) => {
      const look = lookRef.current;
      if (look) change(editCamera(look, player.time(), patch));
    },
    [change, player],
  );
  const camAt = (e: { clientX: number; clientY: number }) => {
    const c = player.canvas.current;
    const now = lookRef.current;
    const size = player.cameraSize();
    if (!c || !now || !size || !sourceRef.current.cameraUrl) return null;
    const cam = cameraFor(now,player.time()) ?? defaultCamera();
    const rect = drawnCamera(c);
    const b = c.getBoundingClientRect();
    const k = c.width / b.width;
    const x = (e.clientX - b.left) * k;
    const y = (e.clientY - b.top) * k;
    if (!rect || x < rect.x || x > rect.x + rect.w || y < rect.y || y > rect.y + rect.h) return null;
    return { cam, r: rect, size, k };
  };
  const grabCamera = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    dragged.current = false;
    const hit = e.button === 0 ? camAt(e) : null;
    if (!hit) return;
    const { cam, r, size, k } = hit;
    if (cam.follow && follower) return; // the face decides where it looks; a scroll still goes closer
    const cut = cameraCut(size.width, size.height, r, cam, cam.mirror);
    const fw = cut.sw / size.width;
    const fh = cut.sh / size.height;
    const inside = (v: number, f: number) => (f >= 1 ? 0.5 : Math.min(1 - f / 2, Math.max(f / 2, v)));
    const from = { x: inside(cam.x ?? 0.5, fw), y: inside(cam.y ?? 0.5, fh), cx: e.clientX, cy: e.clientY };
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    el.style.cursor = "grabbing";
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - from.cx;
      const dy = ev.clientY - from.cy;
      if (!dragged.current && Math.hypot(dx, dy) < 3) return;
      dragged.current = true;
      const round = (v: number) => Math.round(v * 1000) / 1000;
      updateCamera({
        camera: { ...cam, x: round(inside(from.x - ((dx * k) / r.w) * fw, fw)), y: round(inside(from.y - ((dy * k) / r.h) * fh, fh)) },
      });
    };
    const up = () => {
      el.style.cursor = "";
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const camAtRef = useRef(camAt);
  camAtRef.current = camAt;
  useEffect(() => {
    const c = player.canvas.current;
    if (!c) return;
    const wheel = (e: WheelEvent) => {
      const hit = camAtRef.current(e);
      if (!hit) return;
      e.preventDefault();
      const zoom = Math.round(Math.min(3, Math.max(1, (hit.cam.zoom ?? 1) * Math.exp(-e.deltaY * 0.002))) * 100) / 100;
      updateCamera({ camera: { ...hit.cam, zoom } });
    };
    c.addEventListener("wheel", wheel, { passive: false });
    return () => c.removeEventListener("wheel", wheel);
  }, [player.canvas, updateCamera]);

  // Space plays, the arrows step, Delete removes the picked zoom, ⌘Z and ⇧⌘Z undo and redo. Taken before anything
  // else gets the key (capture), and kept from going further: a button pressed a moment ago still has the focus and
  // would take the Space, and a page under this editor (Review) has keys of its own.
  useEffect(() => {
    const elsewhere = (e: KeyboardEvent) =>
      typing(e) || !!(e.target as Partial<HTMLElement> | null)?.closest?.('[data-slot="popover-content"], [data-slot="dialog-content"], [role="menu"]');
    const onKey = (e: KeyboardEvent) => {
      const look = lookRef.current;
      if (!look || elsewhere(e)) return;
      const on = (e.target as Partial<HTMLElement> | null)?.closest?.("[role=slider], [role=radiogroup], [role=tablist]");
      if (e.key === " ") player.toggle();
      else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !on && !e.metaKey && !e.altKey) {
        player.seek(player.time() + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 0.1 : 1));
      } else if ((e.key === "Backspace" || e.key === "Delete") && picked !== null && look.zooms[picked]) {
        change({ zooms: look.zooms.filter((_, i) => i !== picked) });
        setPicked(null);
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "z") step(!e.shiftKey);
      else if (e.key === "Escape" && picked !== null) setPicked(null);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    // the Space that played must not also press the focused button when it comes up
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== " " || !lookRef.current || elsewhere(e)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [player, picked, change, step]);

  /** Makes the video and hands it to `a`; null: the see-through video (1080p), handed to the app as a download, which writes it. */
  const run = async (a: EditorAction | null) => {
    if (!look || !events || useScreenExport.getState().job) return;
    const workspace = currentWorkspace() ?? undefined;
    setExporting(null);
    player.pause();
    const name = `${base} (edited)`;
    const src = sourceRef.current;
    // Separate file: the video without the camera, then the camera's whole picture alone at its own shape
    const apart = !!a && !a.singleFile && cameraApart && settings.cameraFile && !!src.cameraUrl;
    const camSize = apart ? player.cameraSize() : null;
    if (apart && !camSize) return setError("Could not read the camera's video");
    if (a?.before) {
      if (asking.current) return;   // a second click while the save panel is on its way
      asking.current = true;
      setPreparing(true);
      try {
        if (!(await a.before(name, apart, workspace))) return;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      } finally {
        asking.current = false;
        setPreparing(false);
      }
    }
    const out = a ? exportSize(settings, look.shape, width, height) : outputSize(look.shape, width, height, 1080);
    const parts = keptParts(look, duration);
    const cam = look.camera ?? defaultCamera();
    const curLook = look;
    const curEvents = events;
    const curFaces = follower;
    const curCursors = cursorImages;
    const curSettings = settings;
    const curDownload = download;
    setError("");
    clearScreenExportError(href);
    const started = startScreenExport({ href, title: meta.name, ...(workspace ? { workspace } : {}) }, async (progress, signal) => {
      let handed = false;
      let runStarted = false;
      let blob: Blob | undefined;
      let camera: Blob | undefined;
      try {
        const render = (seen: ScreenLook, size: { width: number; height: number }, step: string, audio = seen) =>
          renderScreenVideo({
            url: src.url,
            cameraUrl: src.cameraUrl ?? undefined,
            file: src.file,
            cameraFile: src.cameraFile,
            events: curEvents,
            look: seen,
            audio,
            faces: curFaces,
            cursors: curCursors,
            ...size,
            parts: curLook.trim || curLook.cuts?.length ? parts : undefined,
            ...(a ? { fps: curSettings.fps, bitrate: exportBitrate(size.width, size.height, curSettings.fps, curSettings.quality, curSettings.mbps) } : {}),
            alpha: !a,
            signal,
            onProgress: (p) => progress(step, p * 100),
          });
        // two files: the voice goes with the camera's, the played sound stays with the screen's (splitSound)
        const split = splitSound(curLook, curEvents);
        blob = await render(apart ? { ...curLook, scenes: undefined, camera: { ...cam, layout: "hidden" } } : curLook,
          out, "Exporting", apart ? split.screen : curLook);
        if (signal.aborted) return;
        if (camSize) {
          // never past the camera's own resolution: a 1080p camera at 4K is a bigger file with nothing more in it
          const size = outputSize("source", camSize.width, camSize.height, Math.min(curSettings.short, camSize.width, camSize.height));
          camera = await render({ ...split.camera, scenes:undefined, captions:false, camera: { ...cam, layout: "only", zoom: 1, follow: false } }, size, "Exporting camera");
          if (signal.aborted) return;
        }
        if (!a) {
          // the app asks where the video goes and writes it; the button counts along until it is there (Stop ends it)
          const made = transparentVideoMade((part) => progress("Writing", part * 100), signal);
          progress("Writing", 0);
          runStarted = true;
          curDownload?.(blob, alphaFileName(`${base} (transparent)`, out.width, out.height));
          return await made;
        }
        runStarted = true;
        await a.run({ blob, name, camera, workspace }, (step, pct) => progress(step, pct), signal);
        handed = true;
      } finally {
        // stopped or failed before its video went: the place the app asked for waits for no other download
        if (a?.before && !handed) tellRecorder("save-drop");
        const release = () => {
          if (blob) void releaseExportBlob(blob);
          if (camera) void releaseExportBlob(camera);
        };
        if (runStarted) {
          // Actions like Export trigger an async <a download> whose object URL stays alive 60s before revocation;
          // defer OPFS removal to match so the browser finishes reading the file before its temp entry is unlinked,
          // even if a multi-file action later throws or aborts mid-run.
          window.setTimeout(release, 60_000);
        } else {
          release();
        }
      }
    });
    if (!started && a?.before) tellRecorder("save-drop");
    if (started && embedded) openActivity();   // the one place it is followed and stopped from now on
  };

  // no background (only where the see-through video can be made): one way out, at 1080p
  const clear = look?.background === "none";
  const kept = look ? timing(keptParts(look, duration),look.speeds).duration : null;
  // where zooms fill the whole frame, none is shallower than what covers it: the panel and the timeline say that depth
  const shape = (width && height ? width / height : player.ratio()) || 16 / 9;
  const floor = look ? Math.ceil(zoomFloor(look, shape, source.cameraUrl ? (look.camera ?? defaultCamera()) : null) * 10 - 1e-6) / 10 : 1;
  const initial = useMemo(() => (events ? defaultLook(events, duration) : null), [events, duration]);
  const h = history.current;
  const playbackError = (!look && error) || (player.failed ? "Could not play this recording" : "");
  const shownError = error || (exportError?.href === href ? exportError.message : "");

  const ways = clear
    ? [{ label: "Export transparent video", primary: true, icon: FileVideo, title: "Save a transparent ProRes 4444 video as a .mov file.", action: null }]
    : actions.map((action) => ({ ...action, action }));
  // Resolve by name on each render. The workspace and its available destinations can change while the dialog is open.
  const selected = ways.find((a) => a.label === exporting);
  const exportButton = (
    <Button
      ref={exportTrigger}
      size="sm"
      disabled={!look || !!activeJob || preparing}
      title={otherExport ? `Wait for “${otherExport.title}” to finish exporting` : making ? "Exporting in Activity" : undefined}
      onClick={embedded ? undefined : () => setExporting(ways[0]?.label ?? null)}
      className="bg-violet-600 text-white hover:bg-violet-500"
    >
      {preparing ? <Loader2 className="animate-spin" /> : <Upload />} Export {embedded && <ChevronDown className="opacity-75" />}
    </Button>
  );

  const buttons = (
    <>
      {extra}
      {/* covering the window (Review), the top bar's Activity is behind it: how far the export is stands here. In a
          page's own bar Activity beside it says so, and Export waits */}
      {making && !embedded ? (
        <>
          <span className="flex items-center gap-1.5 text-sm text-zinc-300" title="Keeps exporting in the background if you leave this page">
            <Loader2 className="size-4 animate-spin" /> {making.step} {making.pct}%
          </span>
          <Button size="sm" variant="outline" onClick={stopScreenExport}>
            Stop
          </Button>
        </>
      ) : (
        <>
          {embedded ? (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>{exportButton}</DropdownMenuTrigger>
              {/* The exiting menu would still receive outside clicks while the dialog is open. */}
              {!selected && <DropdownMenuContent
                align="end"
                className="w-60"
                onCloseAutoFocus={(e) => { if (document.querySelector('[data-slot="dialog-content"]')) e.preventDefault(); }}
              >
                <DropdownMenuLabel className="text-xs text-muted-foreground">Edited video</DropdownMenuLabel>
                {ways.map(({ label, icon: Icon, title }) => (
                  <DropdownMenuItem key={label} title={title} onSelect={() => setExporting(label)}>
                    {Icon && <Icon />} {label}…
                  </DropdownMenuItem>
                ))}
                {original && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger><FileVideo /> Original recording</DropdownMenuSubTrigger>
                      <DropdownMenuSubContent>{original}</DropdownMenuSubContent>
                    </DropdownMenuSub>
                  </>
                )}
              </DropdownMenuContent>}
            </DropdownMenu>
          ) : exportButton}
          {look && events && kept !== null && selected && (
            <ExportDialog
              onClose={() => setExporting(null)}
              returnFocus={() => {
                const button = exportTrigger.current;
                if (button && button.getAttribute("aria-expanded") !== "true") button.focus();
              }}
              name={meta.name}
              look={look}
              events={events}
              hasCamera={!!source.cameraUrl}
              cameraApart={cameraApart && !selected.action?.singleFile}
              src={{ width, height }}
              settings={settings}
              onSettings={(s) => {
                setSettings(s);
                try {
                  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
                } catch {
                  // kept for this visit only
                }
              }}
              length={kept}
              whole={duration}
              clear={clear}
              destination={selected.primary ? undefined : destination}
              way={{ label: selected.label, title: selected.title, run: () => void run(selected.action) }}
            />
          )}
        </>
      )}
    </>
  );

  return (
    <div
      className={cn("flex flex-col bg-zinc-950 text-zinc-100", embedded ? "min-h-0 flex-1" : "fixed inset-0 z-50")}
      role={embedded ? undefined : "dialog"}
      aria-label="Zoom and pointer"
    >
      {embedded ? (
        barSlot ? (
          createPortal(buttons, barSlot)
        ) : (
          <div className="flex min-h-12 items-center justify-end gap-2 border-b border-zinc-800 px-4">{buttons}</div>
        )
      ) : (
        <div className="flex min-h-14 items-center gap-3 px-4" data-titlebar>
          <span className="text-sm font-semibold">Zoom & pointer</span>
          <span className="truncate text-xs text-zinc-400">{meta.name}</span>
          <div data-bar-actions className="ml-auto flex items-center gap-2">
            {buttons}
            {onClose && (
              <Button size="icon" variant="ghost" onClick={onClose} aria-label="Close">
                <X />
              </Button>
            )}
          </div>
        </div>
      )}

      {saveError && (
        <div role="alert" className="flex shrink-0 items-center gap-3 border-b border-border bg-background px-4 py-2 text-xs">
          <p className="flex-1 text-red-600 dark:text-red-400">{saveError} Keep this editor open to retry.</p>
          <Button size="sm" variant="outline" disabled={saving} onClick={flush}>{saving ? "Saving…" : "Retry save"}</Button>
        </div>
      )}
      {shownError && look && (
        <div role="alert" className="flex shrink-0 items-center gap-3 border-b border-border bg-background px-4 py-2 text-xs">
          <p className="max-h-24 min-w-0 flex-1 overflow-y-auto text-red-600 [overflow-wrap:anywhere] dark:text-red-400">{shownError}</p>
          <Button
            size="icon"
            variant="ghost"
            className="size-6 shrink-0 text-muted-foreground"
            aria-label="Dismiss error"
            onClick={() => error ? setError("") : clearScreenExportError(href)}
          >
            <X />
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {/* the frame's shape, over the picture it changes, whichever tab is open */}
          {look && (
            <div className="flex justify-center pt-3">
              <div className="w-80">
                {/* a split shares a frame of its own shape: no Auto */}
                <Segmented
                  label="Frame shape"
                  value={look.shape}
                  options={source.cameraUrl && look.camera?.layout === "split" ? SHAPES.filter((s) => s.id !== "source") : SHAPES}
                  onChange={(shape) => change({ shape })}
                />
              </div>
            </div>
          )}
          {/* the picture: fitted into this box by the player, a press plays and pauses */}
          <div className="relative min-h-0 flex-1 p-6">
            <div ref={player.stage} className="flex h-full w-full items-center justify-center">
              <canvas
                ref={player.canvas}
                data-wheel="snap"
                onClick={() => (dragged.current ? (dragged.current = false) : player.toggle())}
                onPointerDown={grabCamera}
                onPointerMove={(e) => {
                  if (e.buttons === 0) e.currentTarget.style.cursor = camAt(e) ? "grab" : "";
                }}
                className={cn("cursor-pointer shadow-2xl transition-opacity", player.ready && look ? "opacity-100" : "opacity-0")}
              />
            </div>
            {(!player.ready || !look) && (
              <div className="absolute inset-0 flex items-center justify-center">
                {playbackError ? (
                  <div className="max-w-md space-y-3 text-center text-sm" role="alert">
                    <p className="text-red-400">{playbackError}</p>
                    {recovery && <p className="text-zinc-300">Starting fresh opens the original. Your next edit will replace the saved changes.</p>}
                    <div className="flex justify-center gap-2">
                      {!look && <Button onClick={() => { setRecovery(null); setError(""); setRetry((n) => n + 1); }}>Retry</Button>}
                      {recovery && (
                        <Button variant="outline" onClick={() => {
                          loaded.current = { events: recovery, look: { ...defaultLook(recovery, duration), keyboard: "off" } };
                          setEvents(recovery);
                          setError("");
                          setRecovery(null);
                        }}>Start fresh</Button>
                      )}
                    </div>
                  </div>
                ) : (
                  <Loader2 className="h-6 w-6 animate-spin text-zinc-600" />
                )}
              </div>
            )}
            {/* the videos themselves: the player makes them here, out of sight */}
            <div ref={player.holder} data-media-group />
          </div>

          {look && events && (
            <Timeline
              player={player}
              duration={duration}
              look={look}
              clicks={events.clicks}
              markers={look.markers ?? events.markers ?? []}
              wave={audioWave.wave}
              picked={zoom ? picked : null}
              onPick={pick}
              change={change}
              aim={aim}
              depth={look.zooms.at(-1)?.scale ?? 2}
              floor={floor}
              undo={h.past.length ? () => step(true) : null}
              redo={h.future.length ? () => step(false) : null}
            />
          )}
        </div>

        {look && events && initial && (
          <Inspector
            tools={<EditingTools workspace={workspaceId} hasCamera={!!source.cameraUrl} look={look} events={events} duration={duration} player={player} change={change}
              wave={audioWave.wave} reading={audioWave.busy} waveError={audioWave.error} canStudy={!!source.study && !!mac && !!mac.study} job={job} />}
            tab={tab}
            onTab={(t) => {
              setTab(t);
              if (t !== "zoom") setPicked(null);
            }}
            look={look}
            initial={initial}
            change={change}
            events={events}
            duration={duration}
            picked={zoom ? picked : null}
            onPick={pick}
            player={player}
            aim={aim}
            hasCamera={!!source.cameraUrl}
            faces={{ found: follower !== null, tried: faceTrack != null, can: canFind, finding, find: () => void findFaces() }}
            canClear={canClear}
            floor={floor}
          />
        )}
      </div>
    </div>
  );
}
