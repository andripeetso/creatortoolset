import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Clapperboard, Loader2, Terminal } from "lucide-react";
import type { AssistantRef } from "@contracts/assistant";
import { refKey, type DraggedClip } from "@/lib/chat-clips";
import { cn } from "@/lib/utils";
import {
  MENTION_CATEGORIES,
  refIcon,
  useMentionCatalog,
  type MentionCategoryId,
  type MentionChoice,
  type MentionDrill,
  type MentionMode,
  type SkillChoice,
} from "./mention-data";

export interface MentionMenuHandle {
  /** Handles a textarea keydown while the menu is open; returns true when consumed. */
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
}

export interface MentionMenuProps {
  mode: MentionMode;
  query: string;
  workspaceId?: string | null;
  selectedRefs: AssistantRef[];
  selectedClips: DraggedClip[];
  onPickRef: (ref: AssistantRef) => void;
  onPickClip: (clip: DraggedClip) => void;
  onClose: () => void;
}

function matchRank(query: string, title: string, subtitle?: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = title.toLowerCase();
  if (t === q) return 4;
  if (t.startsWith(q)) return 3;
  if (t.includes(q)) return 2;
  if (subtitle && subtitle.toLowerCase().includes(q)) return 1;
  return 0;
}

const CAT_BY_ID = Object.fromEntries(MENTION_CATEGORIES.map((c) => [c.id, c])) as Record<MentionCategoryId, (typeof MENTION_CATEGORIES)[number]>;

/**
 * Floating picker directly above the assistant composer:
 * - `/` shows a flat list of enabled assistant skills.
 * - `@` shows a compact two-column browser (Type rail on the left, items on the right, with folder/project drill-in)
 *   and collapses to a single-column filtered list as soon as you type a query after `@`.
 */
export const MentionMenu = forwardRef<MentionMenuHandle, MentionMenuProps>(function MentionMenu(
  { mode, query, workspaceId, selectedRefs, selectedClips, onPickRef, onPickClip, onClose },
  ref,
) {
  const { catalog, skills, loading, drillItems, drillLoading, loadDrill, clipHits, searchingClips } = useMentionCatalog(true, mode, workspaceId, query);

  const selectedRefKeys = useMemo(() => new Set(selectedRefs.map(refKey)), [selectedRefs]);
  const selectedClipIds = useMemo(() => new Set(selectedClips.map((c) => c.versionId)), [selectedClips]);

  // Visible categories (only those with items in this workspace)
  const categories = useMemo(
    () => MENTION_CATEGORIES.filter((c) => catalog.items[c.id].length > 0),
    [catalog.items],
  );

  const [activeCat, setActiveCat] = useState<MentionCategoryId>("library");
  const [drillStack, setDrillStack] = useState<MentionDrill[]>([]);
  const [pane, setPane] = useState<"left" | "right">("right");
  const [rightIdx, setRightIdx] = useState(0);
  const [leftIdx, setLeftIdx] = useState(0);

  const q = query.trim();
  const isSearch = mode === "ref" && q.length > 0 && drillStack.length === 0;
  const currentDrill = drillStack.at(-1) ?? null;

  // Reset drill & indices when mode or query changes
  useEffect(() => {
    setDrillStack([]);
    setPane("right");
    setRightIdx(0);
  }, [mode, q]);

  // Ensure activeCat always points to an available category
  useEffect(() => {
    if (!categories.length) return;
    if (!categories.some((c) => c.id === activeCat)) {
      setActiveCat(categories[0]!.id);
      setLeftIdx(0);
      setRightIdx(0);
    }
  }, [categories, activeCat]);

  // Load children whenever the top of drillStack changes
  useEffect(() => {
    if (currentDrill) void loadDrill(currentDrill);
  }, [currentDrill, loadDrill]);

  // Filtered skills for `/` mode
  const filteredSkills: SkillChoice[] = useMemo(() => {
    if (mode !== "skill") return [];
    if (!q) return skills;
    return skills
      .map((s) => ({ s, rank: matchRank(q, s.name, s.when) }))
      .filter((x) => x.rank > 0)
      .sort((a, b) => b.rank - a.rank)
      .map((x) => x.s);
  }, [mode, q, skills]);

  // Flat search results for `@query`
  const searchChoices: MentionChoice[] = useMemo(() => {
    if (!isSearch) return [];
    const scored: Array<{ choice: MentionChoice; rank: number; order: number }> = [];
    let order = 0;
    for (const cat of MENTION_CATEGORIES) {
      for (const item of catalog.items[cat.id]) {
        const rank = matchRank(q, item.title, item.subtitle);
        if (rank > 0) scored.push({ choice: item, rank, order: order++ });
      }
    }
    scored.sort((a, b) => b.rank - a.rank || a.order - b.order);
    const out = scored.map((x) => x.choice).slice(0, 24);
    for (const clip of clipHits) out.push(clip);
    return out;
  }, [isSearch, catalog.items, q, clipHits]);

  // Items in the right column (when in `@` browse or drill-in mode)
  const drillKey = currentDrill
    ? currentDrill.kind === "libraryFolder"
      ? `folder:${currentDrill.libraryId}:${currentDrill.folderId}`
      : `workshop:${currentDrill.sessionId}`
    : null;
  const isDrillLoading = !!drillKey && drillLoading === drillKey;

  const rightChoices: MentionChoice[] = useMemo(() => {
    if (mode !== "ref") return [];
    if (isSearch) return searchChoices;
    if (currentDrill && drillKey) {
      const useAll: MentionChoice = {
        key: `use-all:${refKey(currentDrill.ref)}`,
        kind: "ref",
        ref: currentDrill.ref,
        category: currentDrill.kind === "libraryFolder" ? "library" : "projects",
        title: `Use all of ${currentDrill.title}`,
        subtitle: currentDrill.kind === "libraryFolder" ? "Whole folder" : "Whole project",
      };
      const nested =
        currentDrill.kind === "libraryFolder"
          ? (catalog.subfolders[`${currentDrill.libraryId}:${currentDrill.folderId}`] ?? [])
          : [];
      const children = drillItems[drillKey] ?? [];
      return [useAll, ...nested, ...children];
    }
    return catalog.items[activeCat] ?? [];
  }, [mode, isSearch, searchChoices, currentDrill, drillKey, catalog.items, catalog.subfolders, drillItems, activeCat]);

  // Siblings shown on the left rail when drilled in
  const drillSiblings: MentionChoice[] = useMemo(() => {
    if (!currentDrill) return [];
    const cat: MentionCategoryId = currentDrill.kind === "libraryFolder" ? "library" : "projects";
    return catalog.items[cat].filter((x) => x.kind === "ref" && !!x.drill);
  }, [currentDrill, catalog.items]);

  // Clamp indices when lists shrink
  const activeListLen = mode === "skill" ? filteredSkills.length : rightChoices.length;
  useEffect(() => {
    setRightIdx((i) => (activeListLen === 0 ? 0 : Math.min(i, activeListLen - 1)));
  }, [activeListLen]);

  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView?.({ block: "nearest" });
  }, [rightIdx, leftIdx, pane, activeCat, drillStack.length]);

  const pickChoice = (choice: MentionChoice) => {
    if (choice.kind === "clip") onPickClip(choice.clip);
    else onPickRef(choice.ref);
  };

  const openDrill = (drill: MentionDrill) => {
    setDrillStack((s) => [...s, drill]);
    setPane("right");
    setRightIdx(0);
  };

  const stepBack = () => {
    setDrillStack((s) => s.slice(0, -1));
    setPane("right");
    setRightIdx(0);
  };

  const switchCategory = (id: MentionCategoryId, idx?: number) => {
    setActiveCat(id);
    if (idx !== undefined) setLeftIdx(idx);
    setRightIdx(0);
  };

  const switchDrillSibling = (choice: MentionChoice) => {
    if (choice.kind !== "ref" || !choice.drill) return;
    setDrillStack((s) => [...s.slice(0, -1), choice.drill!]);
    setPane("right");
    setRightIdx(0);
  };

  useImperativeHandle(
    ref,
    () => ({
      onKeyDown(e) {
        if (e.nativeEvent.isComposing) return false;
        if (e.key === "Escape") {
          e.preventDefault();
          if (drillStack.length > 0) stepBack();
          else onClose();
          return true;
        }

        // `/` flat skills mode
        if (mode === "skill") {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            if (filteredSkills.length) setRightIdx((i) => (i + 1) % filteredSkills.length);
            return true;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            if (filteredSkills.length) setRightIdx((i) => (i - 1 + filteredSkills.length) % filteredSkills.length);
            return true;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            const pick = filteredSkills[rightIdx];
            if (!pick) return false;
            e.preventDefault();
            onPickRef(pick.ref);
            return true;
          }
          return false;
        }

        // `@` mode: browse (two-column) or flat search
        if (e.key === "ArrowDown") {
          e.preventDefault();
          if (!isSearch && pane === "left" && !currentDrill && categories.length) {
            const next = (leftIdx + 1) % categories.length;
            switchCategory(categories[next]!.id, next);
          } else if (rightChoices.length) {
            setRightIdx((i) => (i + 1) % rightChoices.length);
          }
          return true;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          if (!isSearch && pane === "left" && !currentDrill && categories.length) {
            const next = (leftIdx - 1 + categories.length) % categories.length;
            switchCategory(categories[next]!.id, next);
          } else if (rightChoices.length) {
            setRightIdx((i) => (i - 1 + rightChoices.length) % rightChoices.length);
          }
          return true;
        }
        if (e.key === "ArrowRight") {
          if (!isSearch && pane === "left") {
            e.preventDefault();
            setPane("right");
            setRightIdx(0);
            return true;
          }
          const cur = rightChoices[rightIdx];
          if (cur && cur.kind === "ref" && cur.drill) {
            e.preventDefault();
            openDrill(cur.drill);
            return true;
          }
          return false;
        }
        if (e.key === "ArrowLeft") {
          if (drillStack.length > 0) {
            e.preventDefault();
            stepBack();
            return true;
          }
          if (!isSearch && pane === "right" && categories.length > 1) {
            e.preventDefault();
            const idx = Math.max(0, categories.findIndex((c) => c.id === activeCat));
            setLeftIdx(idx);
            setPane("left");
            return true;
          }
          return false;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          if (!isSearch && pane === "left") {
            e.preventDefault();
            setPane("right");
            setRightIdx(0);
            return true;
          }
          const cur = rightChoices[rightIdx];
          if (!cur) return false;
          e.preventDefault();
          pickChoice(cur);
          return true;
        }
        return false;
      },
    }),
    [mode, isSearch, pane, leftIdx, rightIdx, categories, activeCat, drillStack, currentDrill, filteredSkills, rightChoices, onPickRef, onPickClip, onClose],
  );

  const isSelected = (choice: MentionChoice) =>
    choice.kind === "clip" ? selectedClipIds.has(choice.clip.versionId) : selectedRefKeys.has(refKey(choice.ref));

  const renderChoiceRow = (choice: MentionChoice, idx: number, showCategoryBadge: boolean) => {
    const active = pane === "right" && idx === rightIdx;
    const picked = isSelected(choice);
    const Icon = choice.kind === "clip" ? Clapperboard : refIcon(choice.ref);
    const canDrill = choice.kind === "ref" && !!choice.drill;
    const badge = showCategoryBadge ? (choice.kind === "clip" ? "Clip" : CAT_BY_ID[choice.category].shortLabel) : undefined;
    const isUseAll = choice.key.startsWith("use-all:");

    return (
      <div
        key={choice.key}
        role="option"
        aria-selected={active}
        data-active={active ? "true" : undefined}
        onMouseEnter={() => {
          setPane("right");
          setRightIdx(idx);
        }}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => pickChoice(choice)}
        className={cn(
          "group flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] transition-colors select-none",
          active ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-accent/60",
          isUseAll && "font-medium",
        )}
      >
        {choice.kind === "clip" && choice.clip.thumbUrl ? (
          <img src={choice.clip.thumbUrl} alt="" className="size-6 shrink-0 rounded object-cover" />
        ) : (
          <Icon className={cn("size-3.5 shrink-0", picked || isUseAll ? "text-[var(--tint)]" : "text-muted-foreground")} aria-hidden />
        )}
        <span className="min-w-0 flex-1 truncate">
          <span className="block truncate">{choice.title}</span>
          {choice.subtitle && !showCategoryBadge && !isUseAll && (
            <span className="block truncate text-[11px] text-muted-foreground">{choice.subtitle}</span>
          )}
        </span>
        {choice.kind === "ref" && choice.count !== undefined && !showCategoryBadge && (
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{choice.count}</span>
        )}
        {badge && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{badge}</span>}
        {picked && <Check className="size-3.5 shrink-0 text-[var(--tint)]" aria-label="Added" />}
        {canDrill && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={`Open ${choice.title}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              openDrill(choice.drill!);
            }}
            className={cn(
              "inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-background hover:text-foreground",
              active ? "opacity-100" : "opacity-70 group-hover:opacity-100",
            )}
          >
            <span>Open</span>
            <ChevronRight className="size-3" aria-hidden />
          </button>
        )}
      </div>
    );
  };

  return (
    <div
      role="listbox"
      aria-label={mode === "skill" ? "Skills" : "Workspace items"}
      data-wheel-own
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.preventDefault()}
      className="absolute right-0 bottom-full left-0 z-[60] mb-1.5 overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-lg shadow-black/25 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-150"
    >
      {mode === "skill" ? (
        <div ref={listRef} className="max-h-60 overflow-y-auto p-1">
          {loading && !skills.length ? (
            <div className="flex items-center gap-2 px-2.5 py-3 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              <span>Loading skills…</span>
            </div>
          ) : filteredSkills.length > 0 ? (
            filteredSkills.map((s, i) => {
              const active = i === rightIdx;
              const picked = selectedRefKeys.has(s.key);
              return (
                <div
                  key={s.key}
                  role="option"
                  aria-selected={active}
                  data-active={active ? "true" : undefined}
                  onMouseEnter={() => setRightIdx(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onPickRef(s.ref)}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] transition-colors select-none",
                    active ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-accent/60",
                  )}
                >
                  <Terminal className={cn("size-3.5 shrink-0", picked ? "text-[var(--tint)]" : "text-muted-foreground")} aria-hidden />
                  <span className="shrink-0 font-medium">/{s.name}</span>
                  {s.when && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{s.when}</span>}
                  {picked && <Check className="size-3.5 shrink-0 text-[var(--tint)]" aria-label="Added" />}
                </div>
              );
            })
          ) : (
            <p className="px-2.5 py-3 text-xs text-muted-foreground">
              {q ? `No skills match "${q}"` : "No assistant skills enabled for this workspace"}
            </p>
          )}
        </div>
      ) : isSearch ? (
        <div ref={listRef} className="max-h-64 overflow-y-auto p-1">
          {searchChoices.length > 0 ? (
            searchChoices.map((choice, i) => renderChoiceRow(choice, i, true))
          ) : loading || searchingClips ? (
            <div className="flex items-center gap-2 px-2.5 py-3 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              <span>Searching…</span>
            </div>
          ) : (
            <p className="px-2.5 py-3 text-xs text-muted-foreground">No matches for &ldquo;{q}&rdquo;</p>
          )}
          {searchingClips && searchChoices.length > 0 && (
            <div className="flex items-center gap-1.5 px-2.5 py-1 text-[11px] text-muted-foreground">
              <Loader2 className="size-3 animate-spin" aria-hidden />
              <span>Searching clips…</span>
            </div>
          )}
        </div>
      ) : (
        <div className="flex max-h-64 min-h-[11rem]">
          {/* Left column: types at root, or Back + sibling folders/projects when drilled in */}
          <div className="flex w-[40%] max-w-[10.5rem] shrink-0 flex-col overflow-y-auto border-r bg-muted/20 p-1">
            {currentDrill ? (
              <>
                <button
                  type="button"
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={stepBack}
                  className="mb-1 flex items-center gap-1 rounded-md px-2 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <ChevronLeft className="size-3.5 shrink-0" aria-hidden />
                  <span className="truncate">{drillStack.length > 1 ? drillStack[drillStack.length - 2]!.title : "Types"}</span>
                </button>
                <div className="space-y-0.5">
                  {drillSiblings.map((sib) => {
                    const isCurrent =
                      sib.kind === "ref" &&
                      sib.drill &&
                      ((sib.drill.kind === "libraryFolder" && currentDrill.kind === "libraryFolder" && sib.drill.folderId === currentDrill.folderId) ||
                        (sib.drill.kind === "workshop" && currentDrill.kind === "workshop" && sib.drill.sessionId === currentDrill.sessionId));
                    const Icon = sib.kind === "ref" ? refIcon(sib.ref) : Clapperboard;
                    return (
                      <button
                        key={sib.key}
                        type="button"
                        tabIndex={-1}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => switchDrillSibling(sib)}
                        className={cn(
                          "flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                          isCurrent ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                        )}
                      >
                        <Icon className="size-3.5 shrink-0" aria-hidden />
                        <span className="min-w-0 flex-1 truncate">{sib.title}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            ) : loading && !categories.length ? (
              <div className="flex items-center gap-1.5 px-2 py-2 text-xs text-muted-foreground">
                <Loader2 className="size-3 animate-spin" aria-hidden />
                <span>Loading…</span>
              </div>
            ) : (
              <div className="space-y-0.5">
                {categories.map((cat, idx) => {
                  const active = cat.id === activeCat;
                  const count = catalog.items[cat.id].length;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      tabIndex={-1}
                      data-active={pane === "left" && active ? "true" : undefined}
                      onMouseEnter={() => {
                        switchCategory(cat.id, idx);
                        setPane("right");
                      }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        switchCategory(cat.id, idx);
                        setPane("right");
                      }}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                        active ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                        pane === "left" && active && "ring-1 ring-[var(--tint)]/50",
                      )}
                    >
                      <cat.icon className={cn("size-3.5 shrink-0", active && "text-[var(--tint)]")} aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{cat.label}</span>
                      <span className="shrink-0 text-[10px] tabular-nums opacity-65">{count}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right column: items in the selected category, or contents of the drilled-in folder/project */}
          <div ref={listRef} className="min-w-0 flex-1 overflow-y-auto p-1">
            {loading && !categories.length ? (
              <div className="flex items-center gap-2 px-2.5 py-3 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
                <span>Loading workspace…</span>
              </div>
            ) : rightChoices.length > 0 ? (
              <>
                {rightChoices.map((choice, i) => (
                  <div key={choice.key}>
                    {renderChoiceRow(choice, i, false)}
                    {currentDrill && i === 0 && <div className="my-1 border-b" />}
                  </div>
                ))}
                {isDrillLoading && (
                  <div className="flex items-center gap-1.5 px-2.5 py-2 text-xs text-muted-foreground">
                    <Loader2 className="size-3 animate-spin" aria-hidden />
                    <span>Loading…</span>
                  </div>
                )}
                {currentDrill && !isDrillLoading && rightChoices.length === 1 && (
                  <p className="px-2.5 py-2 text-xs text-muted-foreground">
                    {currentDrill.kind === "libraryFolder" ? "No clips inside" : "No pieces yet"}
                  </p>
                )}
              </>
            ) : (
              <p className="px-2.5 py-3 text-xs text-muted-foreground">Nothing to tag in this workspace yet</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
