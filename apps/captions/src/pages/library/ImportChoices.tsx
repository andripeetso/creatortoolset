import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { kindOf, LIBRARY_WORDS } from "@contracts/library";
import { IMPORTS_DIR } from "@contracts/storage";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import type { PickedCopyFolder } from "./Import";

/**
 * The one sheet of an add (owner, 2026-11-24): how its files are processed and, for files from outside every folder this
 * Mac reads, whether they are copied or used where they are. Processing is two ticks of the one chain (Original →
 * Blurred copy → Proxy), Blur faces and Generate proxies: a file can get both, and neither is no processing. Upload to
 * server (owner, 2026-12-01) starts at the library's Upload; unticked, the files stay on this computer for good.
 */
export type Processing = { blur: boolean; proxy: boolean };
export type ImportChoice = Processing & { copy: boolean; copyFolder?: PickedCopyFolder; upload?: boolean };
export type ImportAsk = {
  id: number;
  count: number;
  /** the ticks as the sheet opens: the library's and the folder's settings */
  start: Processing;
  /** Blur faces is a choice here; where it is not, the files keep `start.blur` */
  blurOffered: boolean;
  /** Generate proxies is a choice here (a video among the files); where it is not, the files keep `start.proxy` */
  proxyOffered: boolean;
  /** Upload to server is a choice here: the Mac app on a server whose library uploads something */
  uploadOffered?: boolean;
  /** files from outside every folder this Mac reads (0: no Location section) */
  outside: number;
  /** The preferred Source media folder and the path below it, fixed when this add started. */
  copyFolder?: string;
  subfolder?: string;
  /** Any outside file is on a mounted camera card volume (DCIM, M4ROOT, AVCHD, etc.). */
  cameraCard?: boolean;
  /** Choose a Media folder inline when none is set yet; returns PickedCopyFolder, { error }, or null/undefined on cancel. */
  onPickCopyFolder?: () => Promise<PickedCopyFolder | { error: string } | null | undefined>;
  /** Release an inline-picked folder if replaced, cancelled, or unmounted before Add. */
  onReleaseCopyFolder?: (picked: PickedCopyFolder) => void;
  done: (c: ImportChoice | null) => void;
};

/**
 * The answer as an add's options (lib/import-queue.ts AddOptions). Blurred, or with no proxy where the library keeps no
 * originals, the files are indexed on this Mac and nothing is sent (a blurred copy goes later, as Upload says). Photos
 * also stay on this Mac where the library keeps no originals (macImages: proxies-only servers reject image uploads).
 * `asFilmed` unticks the library's Blur faces, `askBlur` sets it where the library doesn't blur. `proxy` is the file's
 * own answer over the library's Generate proxies, kept only when the person moved its tick off `start` (what the
 * library's settings gave): Add as it opened keeps nothing, so turning proxies on later still covers these files.
 */
export function importOptions(c: Processing & { upload?: boolean }, at: { start: Processing; libraryBlurs: boolean; macRemote: boolean; onMac: boolean; hostsOriginals: boolean; readOnly?: boolean }) {
  return {
    // Upload to server unticked: indexed where it is, and the clip keeps nothing on the server (db.ts versionUpload)
    mac: at.onMac || (at.macRemote && (c.upload === false || (!c.proxy && !at.hostsOriginals))),
    ...(at.macRemote && c.upload === false ? { upload: "no" as const } : {}),
    ...(at.macRemote && !at.hostsOriginals && !at.readOnly ? { macImages: true } : {}),
    blur: c.blur,
    asFilmed: at.libraryBlurs && !c.blur,
    askBlur: !at.libraryBlurs && c.blur,
    ...(c.proxy === at.start.proxy ? {} : { proxy: c.proxy ? ("yes" as const) : ("no" as const) }),
  };
}

/** What a file gets, by the server's kind of it (contracts/library.ts): a proxy only a video, Blur faces a video or a photo. */
export const fileLooks = (f: { name: string }) => {
  const k = kindOf(f.name);
  return { video: k === "video", visual: k === "video" || k === "image" };
};

/** A new add starts from its own choice (keyed by the ask), never the last one's. */
export function ImportChoices({ ask }: { ask: ImportAsk | null }) {
  return ask ? <Sheet key={ask.id} ask={ask} /> : null;
}

function Sheet({ ask }: { ask: ImportAsk }) {
  const [blur, setBlur] = useState(ask.start.blur);
  const [proxy, setProxy] = useState(ask.start.proxy);
  const [upload, setUpload] = useState(true);
  const [where, setWhere] = useState<"copy" | "here">("copy");
  const [pickedFolder, setPickedFolder] = useState<PickedCopyFolder | undefined>(undefined);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const liveRef = useRef<{ picked?: PickedCopyFolder; settled: boolean; mounted: boolean }>({ settled: false, mounted: false });
  liveRef.current.picked = pickedFolder;
  useEffect(() => {
    const state = liveRef.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
      // Strict Mode immediately reattaches effects. Only a real departure cancels the import.
      queueMicrotask(() => {
        if (state.mounted || state.settled) return;
        state.settled = true;
        if (state.picked) ask.onReleaseCopyFolder?.(state.picked);
        ask.done(null);
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- unmount-only cleanup when navigating away (e.g. Face Blur settings link)
  }, []);
  const targetFolder = ask.copyFolder ?? pickedFolder?.path;
  const cancel = () => {
    if (liveRef.current.settled) return;
    liveRef.current.settled = true;
    if (pickedFolder) ask.onReleaseCopyFolder?.(pickedFolder);
    ask.done(null);
  };
  const pickFolder = async () => {
    if (!ask.onPickCopyFolder || picking) return;
    setFolderError(null);
    setPicking(true);
    const res = await ask.onPickCopyFolder().catch(() => ({ error: "Could not choose a folder" }));
    if (liveRef.current.mounted) setPicking(false);
    if (!res) return;
    if (!liveRef.current.mounted || liveRef.current.settled) {
      if ("path" in res) ask.onReleaseCopyFolder?.(res);
      return;
    }
    if ("error" in res) {
      setFolderError(res.error);
      return;
    }
    if (pickedFolder && pickedFolder.path !== res.path) ask.onReleaseCopyFolder?.(pickedFolder);
    liveRef.current.picked = res;
    setPickedFolder(res);
    setWhere("copy");
  };
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (liveRef.current.settled || picking) return;
    if (where === "copy" && ask.outside && !targetFolder && ask.onPickCopyFolder) return pickFolder();
    liveRef.current.settled = true;
    if (where !== "copy" && pickedFolder) ask.onReleaseCopyFolder?.(pickedFolder);
    // unticking Blur faces is the answer: no second ask (owner, 2026-12-01)
    ask.done({ blur, proxy, ...(ask.uploadOffered ? { upload } : {}), copy: where === "copy", ...(where === "copy" && pickedFolder ? { copyFolder: pickedFolder } : {}) });
  };
  const row = (id: string, control: React.ReactNode, title: string, line: string, extra?: React.ReactNode) => (
    <div key={id} className="flex items-start gap-2.5 text-sm">
      {control}
      <span className="flex min-w-0 flex-col gap-0.5 [overflow-wrap:anywhere]">
        <label htmlFor={id} className="font-medium">
          {title}
        </label>
        <span className="text-xs text-zinc-500">{line}</span>
        {extra}
      </span>
    </div>
  );
  const option = (group: string, value: string, title: string, line: string, extra?: React.ReactNode) =>
    row(`${group}-${value}`, <RadioGroupItem id={`${group}-${value}`} value={value} className="mt-0.5" />, title, line, extra);
  // a form with one Add: an on/off choice is a checkbox
  const tick = (id: string, on: boolean, set: (on: boolean) => void, words: { label: string; tip: string }, extra?: React.ReactNode) =>
    row(id, <Checkbox id={id} checked={on} onCheckedChange={(v) => set(v === true)} className="mt-0.5" />, words.label, words.tip, extra);
  const section = (title: string, body: React.ReactNode, line?: string) => (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-0.5">
        <div className="text-xs font-medium text-zinc-500">{title}</div>
        {line && <div className="text-xs text-zinc-500">{line}</div>}
      </div>
      {body}
    </div>
  );
  const copyLine = targetFolder
    ? `${targetFolder.replace(/\/+$/, "")}/${ask.subfolder ?? IMPORTS_DIR}`
    : ask.onPickCopyFolder
      ? "Choose where this workspace keeps its source media."
      : "Copied once into your Media folder.";
  return (
    <Dialog open onOpenChange={(o) => !o && cancel()}>
      <DialogContent aria-describedby={undefined} className="sm:max-w-md">
        <form onSubmit={(e) => void add(e)} className="flex flex-col gap-4">
          <DialogTitle className="text-base">
            Add {ask.count.toLocaleString()} {ask.count === 1 ? "file" : "files"}
          </DialogTitle>
          {(ask.blurOffered || ask.proxyOffered) && section(
            "Processing",
            // in the order of the chain: the proxy is made from the blurred copy
            <div role="group" aria-label="Processing" className="flex flex-col gap-3">
              {ask.blurOffered &&
                tick(
                  "process-blur",
                  blur,
                  setBlur,
                  LIBRARY_WORDS.blurFaces,
                  <Link to="/settings/blur-faces" className="w-fit text-xs text-violet-500 hover:underline">
                    Face Blur settings
                  </Link>,
                )}
              {ask.proxyOffered && tick("process-proxy", proxy, setProxy, LIBRARY_WORDS.generateProxies)}
            </div>,
          )}
          {ask.uploadOffered &&
            section("Server", tick("process-upload", upload, setUpload, { label: "Upload to server", tip: "Off keeps the files on this computer only." }))}
          {ask.outside > 0 &&
            section(
              "Location",
              <RadioGroup value={where} onValueChange={(v) => setWhere(v as "copy" | "here")} aria-label="Location" className="gap-3">
                {option(
                  "where",
                  "copy",
                  "Copy to Media Library",
                  copyLine,
                  !ask.copyFolder && ask.onPickCopyFolder ? (
                    <span className="mt-1 flex flex-col gap-1">
                      <Button type="button" size="xs" variant="outline" className="w-fit" disabled={picking} onClick={() => void pickFolder()}>
                        {pickedFolder ? "Change folder" : "Choose folder"}
                      </Button>
                      {folderError && <span className="text-xs text-red-400">{folderError}</span>}
                    </span>
                  ) : undefined,
                )}
                {option(
                  "where",
                  "here",
                  "Use where they are",
                  "Their folders are added to Folder access.",
                  ask.cameraCard ? <span className="text-xs text-amber-500">Files on a camera card go offline when the card is ejected.</span> : undefined,
                )}
              </RadioGroup>,
              // some files are in a folder this Mac reads already: those are used where they are
              ask.outside < ask.count ? `${ask.outside.toLocaleString()} of ${ask.count.toLocaleString()} files are outside Folder access.` : undefined,
            )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={cancel}>
              Cancel
            </Button>
            <Button type="submit" autoFocus disabled={picking}>
              Add
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
