import { AlertCircle, ArrowUp, Check, Clock, Copy, Loader2, MoreHorizontal, Plus, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { aboutTime, aboutUsd } from "@/components/LibraryProcessing";
import { kindOf, type AssetCard } from "@contracts/library";
import { cn } from "@/lib/utils";
import { KIND_ICON } from "./ClipCards";
import { wideShape } from "./Gallery";
import type { Upload } from "./Uploads";

/**
 * A drop's files as they go in (11-19, the way a photo library fills in): each is a card in the grid at once, a grey
 * frame with its name and, as soon as it is read, its own picture (12-01; made in the page, lib/onMac.ts thumbOf). Its
 * state is a frosted chip, edge accent, and picture treatment: waiting, dimmed and desaturated, Queued; working, full
 * colour with a violet ring, step/percent chip, radial transfer ring when progress is counted, and a bar along its foot;
 * added, full colour with an emerald ring and check until the clip's own card takes its place; failed, dimmed with a
 * red wash/ring, "Not added", and Retry. Cancel is in its menu. Above the grid one quiet line counts them, with Cancel
 * all. There is no list of uploads. A card is the size its clip's card will be, so nothing moves when it takes its
 * place (11-19, Andri: "fill the row height"): in the Gallery the file's own shape (tall: a cell, wide: two) once read,
 * the library's usual shape before; in the other views the clip card's frame. It fills its row's height either way.
 */

/** The library's usual shape (width / height): the middle one of the clips on the page; none, a phone's (portrait). */
export function commonAspect(cards: readonly Pick<AssetCard, "width" | "height">[]): number {
  const all = cards.flatMap((a) => (a.width && a.height ? [a.width / a.height] : [])).sort((x, y) => x - y);
  return all.length ? all[Math.floor(all.length / 2)]! : 9 / 16;
}

/** Wide in the Gallery: two cells like a wide clip's card. */
export const placeholderWide = (u: Upload, usual: number) => wideShape(u.aspect ?? usual);

/** Still to go or on its way. */
export const going = (u: Upload) => u.status === "waiting" || u.status === "checking" || u.status === "copying" || u.status === "uploading";
const working = (u: Upload) => u.status === "checking" || u.status === "copying" || u.status === "uploading";
const done = (u: Upload) => u.status === "added" || u.status === "duplicate";

/** A file's card while it goes in: shown while going or failed, and once added until its clip's card is on the page. */
export const placeholderShown = (u: Upload, onPage: (assetId: string) => boolean) =>
  going(u) || u.status === "failed" || (u.status === "added" && !!u.assetId && !onPage(u.assetId));

/** A going card's step, with how far a copy, upload, or local index is (`part`: 0 to 1, null before progress starts). */
export function stepWords(u: Upload, part: number | null): string {
  const pct = part === null ? "" : ` ${Math.round(part * 100)}%`;
  if (u.status === "waiting") return "Queued";
  if (u.status === "checking") return "Checking";
  if (u.status === "copying") return `Copying${pct}`;
  return u.inPlace ? `Adding${pct}` : `Uploading${pct}`;
}

/** The state chips of a clip's own card (Gallery.tsx): frosted dark pills, white words on the picture in both themes. */
const CHIP = "absolute left-1.5 top-1.5 flex max-w-[calc(100%-2.25rem)] items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium backdrop-blur-md ring-1";
const RING_R = 16;
const RING_C = 2 * Math.PI * RING_R;

/** Translucent circular progress indicator for active copying, uploading, and Mac indexing progress. */
function TransferRing({ part, copying, inPlace }: { part: number; copying: boolean; inPlace?: boolean }) {
  const clamped = Math.min(1, Math.max(0, part));
  const Icon = copying ? Copy : inPlace ? Plus : ArrowUp;
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div className="relative flex h-10 w-10 items-center justify-center rounded-full bg-black/55 backdrop-blur-md ring-1 ring-white/15">
        <svg className="h-10 w-10 -rotate-90" viewBox="0 0 40 40">
          <circle cx="20" cy="20" r={RING_R} fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="2.5" />
          <circle
            cx="20"
            cy="20"
            r={RING_R}
            fill="none"
            stroke="rgb(167 139 250)"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={RING_C}
            strokeDashoffset={RING_C * (1 - clamped)}
            className="transition-[stroke-dashoffset] duration-150"
          />
        </svg>
        <Icon className="absolute h-3.5 w-3.5 text-white" />
      </div>
    </div>
  );
}

/** `gallery`: the Gallery's cell (its name on the picture, `wide` two cells); else the clip card's frame with the name under it. */
export function PlaceholderTile({ upload: u, onRetry, onCancel, onDismiss, gallery, wide }: { upload: Upload; onRetry: () => void; onCancel: () => void; onDismiss?: () => void; gallery?: boolean; wide?: boolean }) {
  const waiting = u.status === "waiting";
  const active = working(u);
  const added = done(u);
  const failed = u.status === "failed";
  // real progress once the first byte or indexed frame arrives; shimmer while waiting for it or on steps without length
  const part = (u.status === "copying" || u.status === "uploading") && u.sent > 0 ? Math.min(1, u.sent / Math.max(1, u.file.size)) : null;
  const pct = part === null ? null : Math.min(100, Math.max(0, Math.round(part * 100)));
  const Icon = KIND_ICON[kindOf(u.file.name)];
  const showMenu = going(u) || (failed && (!u.final || !!onDismiss));
  return (
    <div data-placeholder={u.status} className="group relative flex h-full flex-col gap-1.5" title={failed ? u.error : undefined}>
      {/* the clip cards' own frame colour; its height grows to the row's (flex-1), its shape the least */}
      <div
        data-frame
        className={cn(
          "relative min-h-0 flex-1 overflow-hidden bg-zinc-900 ring-1 transition-[box-shadow,border-color] duration-300",
          gallery ? (wide ? "aspect-[3/2] rounded-md" : "aspect-[3/4] rounded-md") : "aspect-video rounded-lg",
          waiting && "ring-zinc-500/20",
          active && "ring-violet-500/75 shadow-[0_0_0_1px_rgba(139,92,246,0.22)]",
          added && "ring-emerald-500/60",
          failed && "ring-red-500/75",
        )}
      >
        {/* out of the frame's flow, so the picture never sizes the card */}
        {u.thumb ? (
          <img
            src={u.thumb}
            alt=""
            draggable={false}
            className={cn(
              "absolute inset-0 h-full w-full object-cover transition-[opacity,filter] duration-300",
              waiting && "opacity-45 grayscale brightness-90",
              active && "opacity-85",
              failed && "opacity-35 grayscale brightness-75",
            )}
          />
        ) : (
          <div className={cn("absolute inset-0 flex items-center justify-center text-zinc-500", active && "motion-safe:animate-pulse")}>
            <Icon className="h-7 w-7" />
          </div>
        )}
        {failed && <div aria-hidden className="pointer-events-none absolute inset-0 bg-red-500/15" />}
        {active && part !== null && <TransferRing part={part} copying={u.status === "copying"} inPlace={u.inPlace} />}
        {gallery && (
          <span
            className={cn(
              "pointer-events-none absolute inset-x-0 bottom-0 truncate px-2 pt-6 text-xs font-medium",
              active ? "pb-3" : "pb-2",
              u.thumb ? "bg-gradient-to-t from-black/85 via-black/40 to-transparent text-white/95" : "text-zinc-500",
            )}
          >
            {u.file.name}
          </span>
        )}
        {active && (
          <div className="absolute inset-x-0 bottom-0 h-1.5 overflow-hidden bg-black/60" aria-label="Adding">
            {pct === null ? (
              <div className="processing-progress-shimmer absolute inset-y-0 w-1/3 bg-gradient-to-r from-transparent via-violet-400 to-transparent" />
            ) : (
              <div className="h-full bg-violet-400 transition-[width] duration-150" style={{ width: `${pct}%` }} />
            )}
          </div>
        )}
        {/* a card still to start and one already in look alike otherwise, so a drop seemed to run from its middle (11-24) */}
        {waiting && (
          <span className={cn(CHIP, "bg-black/70 text-white/90 ring-white/15")}>
            <Clock aria-hidden className="h-3 w-3 shrink-0 text-white/70" />
            <span className="truncate">Queued</span>
          </span>
        )}
        {active && (
          <span className={cn(CHIP, "bg-black/75 text-white ring-violet-500/55")}>
            <Loader2 aria-hidden className="h-3 w-3 shrink-0 motion-safe:animate-spin" style={{ color: "rgb(196 181 253)" }} />
            <span className="truncate tabular-nums">{stepWords(u, part)}</span>
          </span>
        )}
        {added && (
          <span className={cn(CHIP, "bg-black/75 text-white ring-emerald-500/50")}>
            <Check aria-hidden className="h-3 w-3 shrink-0" style={{ color: "rgb(52 211 153)" }} />
            Added
          </span>
        )}
        {failed && (
          <span className={cn(CHIP, "bg-black/80 text-white ring-red-500/60")}>
            <AlertCircle aria-hidden className="h-3 w-3 shrink-0" style={{ color: "rgb(248 113 113)" }} />
            Not added
          </span>
        )}
        {failed && (!u.final || u.error) && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 px-2.5 text-center">
            {!u.final && (
              <Button
                size="sm"
                variant="secondary"
                onClick={onRetry}
                className="h-7 gap-1.5 rounded-md bg-black/75 px-2.5 text-xs font-medium text-white backdrop-blur-md ring-1 ring-white/20 hover:bg-black/90"
              >
                <RotateCcw aria-hidden className="h-3 w-3" />
                Retry
              </Button>
            )}
            {u.error && (
              <span className="line-clamp-3 rounded bg-black/75 px-2 py-1 text-[11px] leading-snug text-white/95 backdrop-blur-md">
                {u.error}
              </span>
            )}
          </div>
        )}
        {showMenu && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`More for ${u.file.name}`}
                className="absolute right-1.5 top-1.5 h-6 w-6 rounded-md bg-black/65 text-white backdrop-blur-md ring-1 ring-white/15 opacity-0 transition-opacity hover:bg-black/85 hover:text-white group-hover:opacity-100 focus-visible:opacity-100"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {failed && !u.final && <DropdownMenuItem onSelect={onRetry}>Retry</DropdownMenuItem>}
              {failed && onDismiss && <DropdownMenuItem onSelect={onDismiss}>Dismiss</DropdownMenuItem>}
              {going(u) && <DropdownMenuItem onSelect={onCancel}>Cancel</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {!gallery && <p className="truncate text-xs font-medium text-zinc-600 dark:text-zinc-400">{u.file.name}</p>}
    </div>
  );
}

/** The line's words: "Adding 58 clips · 12 done · about 9 min left · about $11" (the cost only when given). */
export function summaryLine(uploads: readonly Upload[], startedAt: number, now: number, usd: number | null): string | null {
  const batch = uploads.filter((u) => u.status !== "cancelled");
  if (!batch.some(going)) return null;
  const n = batch.length;
  const finished = batch.filter(done).length;
  const failed = batch.filter((u) => u.status === "failed").length;
  const parts = [`Adding ${n.toLocaleString()} ${n === 1 ? "clip" : "clips"}`, `${finished.toLocaleString()} done`];
  if (failed) parts.push(`${failed} not added`);
  // the pace so far: what is left at the rate the finished ones took
  const left = batch.filter(going).length;
  if (finished > 0) parts.push(`${aboutTime(((now - startedAt) / 1000 / finished) * left)} left`);
  if (usd !== null && usd > 0) parts.push(aboutUsd(usd));
  return parts.join(" · ");
}

export function ImportSummary({ line, onCancelAll }: { line: string; onCancelAll: () => void }) {
  return (
    <div role="status" className="flex items-center gap-3 text-xs text-zinc-500">
      <span>{line}</span>
      <button type="button" className="underline-offset-4 hover:underline" onClick={onCancelAll}>
        Cancel all
      </button>
    </div>
  );
}

/** After a drop finishes: why anything didn't land (skipped duplicates or errors). Null while going or when all landed. */
export function outcomeLine(uploads: readonly Upload[], inFolder = false): string | null {
  const batch = uploads.filter((u) => u.status !== "cancelled");
  if (batch.some(going)) return null;
  const failed = batch.filter((u) => u.status === "failed");
  const dups = batch.filter((u) => u.status === "duplicate");
  if (!failed.length && !dups.length) return null;
  const parts: string[] = [];
  if (failed.length) {
    const label = `${failed.length.toLocaleString()} ${failed.length === 1 ? "clip" : "clips"} not added`;
    const reasons = new Set(failed.map((u) => u.error?.trim()).filter(Boolean));
    parts.push(reasons.size === 1 ? `${label} — ${[...reasons][0]}` : label);
  }
  if (dups.length) {
    parts.push(`${dups.length.toLocaleString()} ${dups.length === 1 ? "file" : "files"} already ${inFolder ? "in this folder" : "in the library"}`);
  }
  return parts.join(" · ");
}

export function ImportOutcome({ line, error, onDismiss }: { line: string; error?: boolean; onDismiss: () => void }) {
  return (
    <div role={error ? "alert" : "status"} className={cn("flex items-center gap-3 text-xs", error ? "text-red-500 dark:text-red-400" : "text-zinc-500")}>
      <span>{line}</span>
      <button type="button" className="underline-offset-4 hover:underline" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}
