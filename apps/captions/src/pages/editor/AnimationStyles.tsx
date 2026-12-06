import { useEffect, useMemo, useRef, useState } from "react";
import { Film, Image as ImageIcon, Loader2, Plus, X } from "lucide-react";
import { ANIMATION_BRIEF_MAX, CAROUSEL_BRIEF_MAX, STYLE_NAME_MAX, type AnimationStyle, type StylePicture } from "@contracts/editor-styles";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { RowMenu } from "@/components/settings/ui";
import { addStylePictures, createAnimationStyle, deleteAnimationStyle, listAnimationStyles, removeStylePicture, restoreStyleBrief, stylePictureUrl, stylePreviewUrl, updateAnimationStyle, type StyleKind } from "@/lib/editor";
import { cn } from "@/lib/utils";

/**
 * The AI Editor's Animation styles tab, and the Designer's Carousel styles tab (`kind`): the person's styles as cards,
 * and the sheet one is made and changed in. A style is a name, a brief in their own words and pictures: the ones they
 * add (inspirations) and stills of cards they liked on an edit (made). `open` is the style in the sheet, "new" for a
 * new one; the page owns it, so its own "New … style" button opens the same sheet. `onChat`: an AI answers in the
 * assistant, so a first style is set up by talking to it (the empty tab's button), with the form one quiet button away.
 */

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const DARK_CHECKER_STYLE = {
  backgroundColor: "#14161e",
  backgroundImage:
    "linear-gradient(45deg, rgba(255,255,255,0.055) 25%, transparent 25%), linear-gradient(-45deg, rgba(255,255,255,0.055) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.055) 75%), linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.055) 75%)",
  backgroundSize: "24px 24px",
  backgroundPosition: "0 0, 0 12px, 12px -12px, -12px 0",
} as const;

/** What the two kinds of style are called, and what their sheet asks. */
export const STYLE_WORDS = {
  animation: { one: "Animation style", new: "New animation style", describe: "Describe the animation style", brief: ANIMATION_BRIEF_MAX },
  carousel: { one: "Carousel style", new: "New carousel style", describe: "Describe the carousel style", brief: CAROUSEL_BRIEF_MAX },
} as const;

export type OpenAnimation = AnimationStyle | "new" | null;

const prefersReducedMotion = () =>
  typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * Visual stage for a style card or sheet: plays a looping video preview when one exists, cycles through the style's
 * pictures as a looping visual reel when multiple stills exist, shows a single still/image preview, or a quiet empty stage.
 */
function StyleVisual({ style, kind, base, paused = false, className }: { style: AnimationStyle; kind: StyleKind; base?: string; paused?: boolean; className?: string }) {
  const [videoFailed, setVideoFailed] = useState(false);
  const [frame, setFrame] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const reducedMotion = prefersReducedMotion();

  const orderedPictures = useMemo(() => {
    const made = style.pictures.filter((p) => p.kind === "made").sort((a, b) => b.at - a.at);
    const insp = style.pictures.filter((p) => p.kind !== "made").sort((a, b) => b.at - a.at);
    return [...made, ...insp].slice(0, 8);
  }, [style.pictures]);

  useEffect(() => {
    setVideoFailed(false);
  }, [style.id, style.preview?.rev]);

  const showClip = style.preview?.kind === "clip" && !videoFailed;
  const shouldPlay = showClip && !paused && !reducedMotion;

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (shouldPlay) void el.play().catch(() => {});
    else el.pause();
  }, [shouldPlay, style.id, style.preview?.rev]);

  const cycleCount = !showClip ? orderedPictures.length : 0;

  useEffect(() => {
    setFrame(0);
    if (cycleCount <= 1 || paused || reducedMotion) return;
    const t = window.setInterval(() => setFrame((n) => (n + 1) % cycleCount), 1600);
    return () => window.clearInterval(t);
  }, [cycleCount, paused, reducedMotion, style.id]);

  if (showClip && style.preview) {
    const poster = orderedPictures[0] ? stylePictureUrl(style.id, orderedPictures[0].id, kind, base) : undefined;
    return (
      <div
        className={cn("relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-zinc-950", className)}
        style={style.preview.alpha ? DARK_CHECKER_STYLE : undefined}
      >
        <video
          ref={videoRef}
          src={stylePreviewUrl(style.id, style.preview.rev, kind, base)}
          poster={poster}
          autoPlay={shouldPlay}
          loop
          muted
          playsInline
          preload="metadata"
          onError={() => setVideoFailed(true)}
          className="h-full w-full object-contain"
        />
      </div>
    );
  }

  if (orderedPictures.length > 0) {
    const active = orderedPictures[frame % orderedPictures.length]!;
    return (
      <div className={cn("relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-zinc-950", className)}>
        <img
          src={stylePictureUrl(style.id, active.id, kind, base)}
          alt=""
          className="h-full w-full object-contain"
        />
        {orderedPictures.length > 1 && (
          <span className="pointer-events-none absolute bottom-2 left-1/2 flex -translate-x-1/2 gap-1 rounded-full bg-black/55 px-2 py-1 backdrop-blur-sm">
            {orderedPictures.map((p, idx) => (
              <span
                key={p.id}
                className={cn("h-1.5 w-1.5 rounded-full transition-colors", idx === frame % orderedPictures.length ? "bg-white" : "bg-white/35")}
              />
            ))}
          </span>
        )}
      </div>
    );
  }

  if (style.preview?.kind === "image") {
    return (
      <div className={cn("relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-zinc-950", className)}>
        <img
          src={stylePreviewUrl(style.id, style.preview.rev, kind, base)}
          alt=""
          className="h-full w-full object-contain"
        />
      </div>
    );
  }

  const EmptyIcon = kind === "animation" ? Film : ImageIcon;
  return (
    <div className={cn("flex aspect-[4/3] w-full flex-col items-center justify-center gap-1.5 border-b border-zinc-500/15 bg-zinc-500/[0.05] px-4 text-center", className)}>
      <EmptyIcon className="h-5 w-5 text-zinc-400" />
      <span className="text-[11px] text-zinc-500">
        {videoFailed
          ? "Preview could not play in this browser"
          : kind === "animation"
            ? "No preview yet — add pictures or render with this style"
            : "No preview yet — add pictures"}
      </span>
    </div>
  );
}

/** `editable` false (the app is set to Read): styles open to look at; no new one, no delete, nothing saved. */
export function AnimationStyles({ styles, open, onOpen, onChanged, onChat, kind = "animation", base, editable = true }: { styles: AnimationStyle[]; open: OpenAnimation; onOpen: (s: OpenAnimation) => void; onChanged: () => Promise<unknown>; onChat?: () => void; kind?: StyleKind; base?: string; editable?: boolean }) {
  const sheetOpen = open !== null;
  return (
    <>
      {styles.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-16">
          {editable && <Button size="sm" onClick={onChat ?? (() => onOpen("new"))}>
            <Plus className="h-4 w-4" />
            {STYLE_WORDS[kind].new}
          </Button>}
          {editable && onChat && (
            <Button size="sm" variant="ghost" className="text-zinc-500" onClick={() => onOpen("new")}>
              Use a form
            </Button>
          )}
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {styles.map((s) => (
            <li key={s.id} className="relative flex flex-col overflow-hidden rounded-xl border border-zinc-500/20 bg-card transition-colors hover:border-violet-500/60">
              <StyleVisual style={s} kind={kind} base={base} paused={sheetOpen} />
              <div className="flex flex-1 flex-col gap-1 p-3.5 pr-10">
                <span className="w-full truncate text-sm font-medium">{s.name}</span>
                {s.brief && <span className="line-clamp-2 whitespace-pre-line text-xs text-zinc-500">{s.brief}</span>}
                {s.preview?.kind === "clip" && s.pictures.length > 0 && (
                  <span className="mt-1.5 flex gap-1.5">
                    {s.pictures.slice(-4).map((p) => (
                      <img key={p.id} src={stylePictureUrl(s.id, p.id, kind, base)} alt="" className="h-8 w-8 rounded bg-zinc-800 object-cover" />
                    ))}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => onOpen(s)}
                aria-label={`Open ${s.name}`}
                className="absolute inset-0 z-10 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500"
              />
              <div className="absolute bottom-2.5 right-2 z-20">
                {editable && <RowMenu
                  label={`More for ${s.name}`}
                  items={[{ label: "Delete", destructive: true, confirm: { title: `Delete “${s.name}”?` }, onSelect: () => deleteAnimationStyle(s.id, kind, base).then(onChanged) }]}
                />}
              </div>
            </li>
          ))}
        </ul>
      )}
      {open && <AnimationSheet editable={editable} key={open === "new" ? "new" : `${open.id}:${open.updatedAt}`} kind={kind} base={base} style={open === "new" ? null : open} onClose={() => onOpen(null)} onSaved={onChanged} />}
    </>
  );
}

/** A picture waiting for its style to be saved: the file and an address to show it by. */
interface Waiting {
  file: File;
  url: string;
}

/**
 * One style's sheet. Pictures dropped anywhere on it are added: on a saved style at once, on a new one when it is
 * saved. A picture added here is an inspiration; "Made & liked" fills from the 👍 on an edit's cards.
 */
export function AnimationSheet({ style, onClose, onSaved, kind = "animation", base, editable = true }: { style: AnimationStyle | null; onClose: () => void; onSaved: (saved: AnimationStyle) => Promise<unknown>; kind?: StyleKind; base?: string; editable?: boolean }) {
  const words = STYLE_WORDS[kind];
  const [saved, setSaved] = useState(style);
  const [name, setName] = useState(style?.name ?? "");
  const [brief, setBrief] = useState(style?.brief ?? "");
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const urls = useRef<string[]>([]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(message(e));
    }
    setBusy(false);
  };

  const add = (list: FileList | File[] | null) => {
    const files = Array.from(list ?? []).filter((f) => f.type.startsWith("image/")); // before any await: clearing the input empties the list in WebKit
    if (!files.length) return;
    if (!saved) {
      const more = files.map((file) => ({ file, url: URL.createObjectURL(file) }));
      urls.current.push(...more.map((w) => w.url));
      setWaiting((w) => [...w, ...more]);
      return;
    }
    void run(async () => {
      const s = await addStylePictures(saved.id, files, kind, false, base);
      setSaved(s);
      await onSaved(s);
    });
  };

  const save = () =>
    run(async () => {
      const s = saved ? await updateAnimationStyle(saved.id, { name, brief }, kind, base) : await createAnimationStyle({ name, brief }, kind, base);
      setSaved(s);
      const files = waiting.map((w) => w.file);
      setWaiting([]);
      try {
        if (files.length) await addStylePictures(s.id, files, kind, false, base);
      } catch (e) {
        // the style is there now, with the pictures that were taken before the one refused: the sheet stays on it
        setSaved((await listAnimationStyles(kind, base)).styles.find((x) => x.id === s.id) ?? s);
        await onSaved(s);
        throw e;
      }
      await onSaved(s);
      onClose();
    });

  const take = (p: StylePicture) =>
    run(async () => {
      const s = await removeStylePicture(saved!.id, p.id, kind, base);
      setSaved(s);
      await onSaved(s);
    });

  const group = (kind: StylePicture["kind"]) => (saved?.pictures ?? []).filter((p) => p.kind === kind);
  const made = group("made");
  const inspirations = group("inspiration");

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" aria-describedby={undefined} className="w-full overflow-y-scroll p-0 sm:max-w-xl">
        <form
          className={cn("flex min-h-full flex-col gap-4 p-4 pt-12", over && "bg-violet-500/10")}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setOver(false);
            add(e.dataTransfer.files);
          }}
        >
          <SheetTitle className="text-base">{style ? words.one : words.new}</SheetTitle>
          {saved && (saved.preview ?? style?.preview) && (
            <StyleVisual
              style={{ ...saved, preview: saved.preview ?? style?.preview }}
              kind={kind}
              base={base}
              className="rounded-lg border border-zinc-500/20"
            />
          )}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="animation-name">Name</Label>
            <Input id="animation-name" disabled={!editable} value={name} onChange={(e) => setName(e.target.value)} maxLength={STYLE_NAME_MAX} autoFocus={!style} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="animation-brief">{words.describe}</Label>
            <Textarea id="animation-brief" disabled={!editable} value={brief} onChange={(e) => setBrief(e.target.value)} rows={5} maxLength={words.brief} />
            {editable && saved?.earlier?.length ? (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none">Earlier descriptions ({saved.earlier.length})</summary>
                <ul className="mt-1.5 flex flex-col gap-1.5">
                  {saved.earlier.map((e) => (
                    <li key={e.at} className="flex items-start gap-2">
                      <p className="min-w-0 flex-1 whitespace-pre-wrap">{e.brief}</p>
                      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => {
                        const s = await restoreStyleBrief(saved.id, e.at, kind, base);
                        setSaved(s);
                        setBrief(s.brief);
                        await onSaved(s);
                      })}>Use this</Button>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
          {made.length > 0 && (
            <section aria-label="Made & liked" className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">Made &amp; liked</h3>
              <Pictures styleId={saved!.id} kind={kind} base={base} pictures={made} busy={busy} onTake={editable ? take : undefined} />
            </section>
          )}
          <section aria-label="Inspirations" className="flex flex-col gap-2">
            <h3 className="text-sm font-medium">Inspirations</h3>
            {(inspirations.length > 0 || waiting.length > 0) && (
              <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                <Pictures styleId={saved?.id ?? ""} kind={kind} base={base} pictures={inspirations} busy={busy} onTake={editable ? take : undefined} bare />
                {waiting.map((w) => (
                  <Tile key={w.url} src={w.url} label="Remove this picture" disabled={busy} onTake={() => setWaiting((all) => all.filter((x) => x !== w))} />
                ))}
              </ul>
            )}
            <input
              ref={fileRef}
              type="file"
              multiple
              accept="image/*"
              className="hidden"
              aria-label="Pictures from this computer"
              onChange={(e) => {
                add(e.target.files);
                e.target.value = "";
              }}
            />
            {editable && <div className={cn("flex flex-wrap items-center gap-3 rounded-lg border border-dashed px-3 py-3", over ? "border-violet-500" : "border-zinc-500/30")}>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
                <Plus className="h-3.5 w-3.5" />
                Add pictures
              </Button>
            </div>}
          </section>
          {error && <p className="text-sm text-red-400">{error}</p>}
          {editable && <Button type="submit" disabled={busy || !name.trim()} className="self-start">
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            Save
          </Button>}
        </form>
      </SheetContent>
    </Sheet>
  );
}

/** One picture with its ×. */
function Tile({ src, label, disabled, onTake }: { src: string; label: string; disabled: boolean; onTake?: () => void }) {
  return (
    <li className="relative">
      <img src={src} alt="" className="aspect-square w-full rounded-lg bg-zinc-800 object-cover" />
      {onTake && <button type="button" aria-label={label} disabled={disabled} onClick={onTake} className="absolute right-1 top-1 rounded-full bg-black/70 p-1 text-white hover:bg-black disabled:opacity-50">
        <X className="h-3 w-3" />
      </button>}
    </li>
  );
}

/** A style's saved pictures as tiles; `bare` leaves the list around them to the caller. */
function Pictures({ styleId, kind, base, pictures, busy, onTake, bare }: { styleId: string; kind: StyleKind; base?: string; pictures: StylePicture[]; busy: boolean; onTake?: (p: StylePicture) => void; bare?: boolean }) {
  const tiles = pictures.map((p) => <Tile key={p.id} src={stylePictureUrl(styleId, p.id, kind, base)} label="Remove this picture" disabled={busy} onTake={onTake && (() => onTake(p))} />);
  return bare ? <>{tiles}</> : <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">{tiles}</ul>;
}
