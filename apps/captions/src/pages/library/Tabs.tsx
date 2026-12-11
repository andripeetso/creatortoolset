import { useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";
import { LIBRARY_REFS } from "@/lib/chat-clips";
import { DRAG } from "./moves";

/**
 * The tabs across the top of the Gallery (LibraryPage.tsx): All, A-roll, B-roll, Videos, Photos, Audio, each with its count.
 * A tab opens what it names; clips dragged from the grid drop on it (filed as that roll, or moved to the top level).
 * A folder is never a tab: it is a card under them (owner, 2026-12-11: a tab for every top-level folder filled the row).
 */
export interface Tab {
  id: string;
  label: string;
  count?: number;
  active: boolean;
  onOpen: () => void;
  /** clips dropped on it; leave it out and nothing drops */
  onItems?: (ids: string[]) => void;
  /** its right-click menu (ContextMenuItem) */
  menu?: ReactNode;
  /** its sign before the name (an automatic folder's) */
  icon?: LucideIcon;
  /** Optional drag payload (e.g. dragging a folder tab into the assistant chat). */
  drag?: (e: React.DragEvent) => void;
}

/** The tabs this person hid in one library: this browser's own list (a tab is a view; the folder behind it stays).
 *  Read for the library on screen at every draw, so another library's list never shows for a frame. */
const hiddenNow = new Map<string, string[]>(); // only when storage refuses the write: hidden for this visit
const readHidden = (key: string): string[] => {
  const kept = hiddenNow.get(key);
  if (kept) return kept;
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};
export function useHiddenTabs(libraryId: string | null | undefined): [string[], (id: string, hide: boolean) => void] {
  const key = `ct.library.hiddenTabs.${libraryId ?? ""}`;
  const [, redraw] = useState(0);
  const hidden = readHidden(key);
  const set = (id: string, hide: boolean) => {
    const next = hide ? [...new Set([...hidden, id])] : hidden.filter((x) => x !== id);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      hiddenNow.set(key, next);
    }
    redraw((n) => n + 1);
  };
  return [hidden, set];
}

/** `menu`: the row's own right-click menu, for the space between tabs */
export function LibraryTabs({ tabs, menu }: { tabs: Tab[]; menu?: ReactNode }) {
  const row = (
    // its own sideways scroll on a narrow screen; the page never scrolls sideways
    <nav aria-label="Library tabs" className="flex min-w-0 gap-1 overflow-x-auto border-b border-zinc-500/20 [scrollbar-width:none]">
      {tabs.map((t) => (
        <TabButton key={t.id} tab={t} />
      ))}
    </nav>
  );
  if (!menu) return row;
  // a tab's own menu is opened first, and this one is then left closed (Radix skips a handled right-click)
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="w-48">{menu}</ContextMenuContent>
    </ContextMenu>
  );
}

function TabButton({ tab: t }: { tab: Tab }) {
  const [over, setOver] = useState(false);
  const button = (
    <button
      type="button"
      onClick={t.onOpen}
      aria-current={t.active ? "page" : undefined}
      data-tab={t.id}
      draggable={Boolean(t.drag)}
      onDragStart={
        t.drag
          ? (e) => {
              e.dataTransfer.effectAllowed = "copy";
              e.dataTransfer.setData("text/plain", t.label); // a drag needs some data in Firefox
              t.drag!(e);
            }
          : undefined
      }
      onDragOver={(e) => {
        // a page's own drag type may only be listed at the drop (some browsers): files and chat folder drags are not clips
        if (
          !t.onItems ||
          (e.dataTransfer.types.includes(LIBRARY_REFS) && !e.dataTransfer.types.includes(DRAG)) ||
          (e.dataTransfer.types.includes("Files") && !e.dataTransfer.types.includes(DRAG))
        )
          return;
        e.preventDefault();
        e.stopPropagation();
        setOver(true);
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(false)}
      onDrop={(e) => {
        const ids = e.dataTransfer.getData(DRAG);
        setOver(false);
        if (!ids || !t.onItems) return;
        e.preventDefault();
        e.stopPropagation();
        t.onItems(ids.split(","));
      }}
      className={cn(
        "relative -mb-px flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-t-md border-b-2 px-2.5 py-2 text-sm transition-colors",
        t.active ? "border-violet-500 font-medium text-zinc-100" : "border-transparent text-zinc-500 hover:text-zinc-200",
        over && "bg-violet-500/15 text-zinc-100",
      )}
    >
      {t.icon && <t.icon aria-hidden className="h-3.5 w-3.5 shrink-0 text-violet-400" />}
      {t.label}
      {t.count !== undefined && <span className="tabular-nums text-xs text-zinc-500">{t.count.toLocaleString()}</span>}
    </button>
  );
  if (!t.menu) return button;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
      <ContextMenuContent className="w-48">{t.menu}</ContextMenuContent>
    </ContextMenu>
  );
}
