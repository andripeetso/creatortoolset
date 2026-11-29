import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { toast } from "sonner";
import type { LibrarySummary, WatchStatus } from "@contracts/library";
import type { NleControl, NleDrop } from "@/components/nle/NleEditor";
import { useMe } from "@/lib/auth";
import { clipSource } from "@/lib/editor";
import { getAsset, getWatch, listLibraries } from "@/lib/library";
import { useImportQueue } from "@/lib/import-queue";
import { useWorkspace } from "@/lib/workspace";
import { faceBlurOn } from "@/pages/library/face-blur";
import { useAddFiles } from "@/pages/library/AddFiles";
import { readDropped } from "@/pages/library/LibraryDrop";
import { summaryLine } from "@/pages/library/Placeholders";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A library clip as the editor lays it, keyed by its version id: its rate, length and size from the server, and a picture
 *  with no sound brings no voice clip. */
export async function dropOf(edit: string, clip: string): Promise<NleDrop> {
  const { source, sound } = await clipSource(edit, clip);
  return { path: source.name, name: source.name, seconds: source.dur / source.fps, fps: source.fps, w: source.w, h: source.h, sound, src: clip, source: { ...source } };
}

/** The version of a file the import queue added, once the Media Library has read it (ready); null when it failed, was
 *  cancelled, or the edit was left (`alive`). */
export async function readyVersion(libraryId: string, key: number, alive: () => boolean): Promise<string | null> {
  // capture assetId synchronously from store updates: a second drop prunes finished items before the next poll tick
  let assetId: string | undefined;
  let aborted = false;
  const inspect = (items: { key: number; status: string; assetId?: string }[]) => {
    if (assetId || aborted) return;
    const u = items.find((x) => x.key === key);
    if (!u || u.status === "failed" || u.status === "cancelled" || (u.status === "duplicate" && !u.assetId)) aborted = true;
    else if (u.assetId) assetId = u.assetId;
  };
  inspect(useImportQueue.getState().items);
  const unsub = assetId || aborted ? null : useImportQueue.subscribe((s) => inspect(s.items));
  try {
    for (;;) {
      if (!alive() || aborted) return null;
      if (assetId) {
        unsub?.();
        const a = await getAsset(libraryId, assetId).catch(() => null);
        if (a?.state === "ready") return a.versionId;
        if (a?.state === "failed" || a?.state === "missing") return null;
      }
      await new Promise((done) => setTimeout(done, 1000));
    }
  } finally {
    unsub?.();
  }
}

/**
 * The AI Editor's files from the computer: they go to the edit's Media Library (the same add as the Library page,
 * ../library/AddFiles.tsx), and a drop on a lane lays each one at the drop point as its version is ready, end to end in
 * the order dropped. `line`: the status line while files are on their way.
 */
export function useDraftFiles({ id, name, workspace, enabled, editable, control }: {
  id: string;
  name: string;
  workspace?: string;
  enabled: boolean;
  editable: boolean;
  control: MutableRefObject<NleControl | null>;
}) {
  const me = useMe();
  const faceBlur = useWorkspace((s) => faceBlurOn(me, s.pluginsOff, s.currentProjectId));
  const [libraries, setLibraries] = useState<LibrarySummary[] | null>(null);
  const library = libraries?.[0] ?? null;
  const [watch, setWatch] = useState<WatchStatus | null>(null);
  // the keys of the files of the last add, and how many of them are still to lay on the timeline
  const [keys, setKeys] = useState<number[]>([]);
  const [waiting, setWaiting] = useState(0);
  const { items, startedAt, usd } = useImportQueue();
  const scope = `${id}/${name}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  // the edit's libraries of its workspace; the first is the one its bin lists and its files go to
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setLibraries(null);
    setWatch(null);
    // a library that can't be read here (or its watch) leaves the bin empty, and an add answers as a hosted server does
    void listLibraries(workspace)
      .then(async (ls) => {
        if (!live) return;
        setLibraries(ls);
        const w = ls[0] ? await getWatch(ls[0].id) : null;
        if (live) setWatch(w);
      })
      .catch(() => live && setWatch(null));
    return () => void (live = false);
  }, [enabled, workspace]);

  useEffect(() => {
    setKeys([]);
    setWaiting(0);
  }, [scope]);

  const adds = useAddFiles({ library, watch, folder: null, faceBlur, onError: (m) => toast.error(m) });

  // files from the computer: a drop (`src` the DataTransfer, read now) or the Add files button (`src` the picked files).
  // `at`: the lane's drop point, where the first file lands; the next one follows it
  const onFiles = (src: DataTransfer | File[], at?: { track: string; frame: number }) => {
    if (!editable) return;
    if (!library) return toast.error("Needs a Media Library");
    const scoped = scopeRef.current;
    const alive = () => scopeRef.current === scoped;
    const read = Array.isArray(src) ? Promise.resolve({ files: src, paths: new Map<File, string>(), holds: undefined }) : readDropped(src, !!watch?.allowed);
    void read.then(async ({ files, paths, holds }) => {
      if (holds) return toast.error(holds);
      const got = await adds.add(files, paths.size ? paths : undefined);
      if (!alive()) return;
      setKeys((was) => [...was.filter((k) => useImportQueue.getState().items.some((u) => u.key === k)), ...got]);
      if (!at || !got.length) return;
      setWaiting((w) => w + got.length);
      const pending = got.map((key) => readyVersion(library.id, key, alive));
      let frame = at.frame;
      for (const next of pending) {
        const version = await next;
        if (!alive()) return;
        if (version) {
          const d = await dropOf(id, version).catch((e: unknown) => {
            toast.error(message(e));
            return null;
          });
          if (!alive()) return;
          if (d && control.current) frame = control.current.dropAt(d, { track: at.track, frame });
        }
        setWaiting((w) => Math.max(0, w - 1));
      }
    }, (e) => toast.error(message(e)));
  };

  const batch = items.filter((u) => keys.includes(u.key));
  const going = summaryLine(batch, startedAt, Date.now(), usd);
  const line = going ?? (waiting ? `Preparing ${waiting} ${waiting === 1 ? "clip" : "clips"}` : null);
  return { library, libraries, dialog: adds.dialog, onFiles, line };
}
