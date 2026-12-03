import { useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { Command as CommandPrimitive } from "cmdk";
import { ArrowUpRight, Check, ChevronDown, Loader2, PanelRight, Pin, Plus, Search, X } from "lucide-react";
import { Command, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useChatMode, washTo } from "@/lib/chat-mode";
import { cn } from "@/lib/utils";
import { defaultWorkTab, useRecentWork, workAt, workTabs, type WorkItem } from "@/lib/work";
import { currentProject, useWorkspace } from "@/lib/workspace";
import { ago } from "./ChatList";

/** How many of the newest items a tab mounts before anything is searched. */
const SHOWN = 30;

/**
 * On the new-chat screen, under the question: what this chat is to work on. Pick a Workshop session (default) or switch
 * tabs on the left rail for Pinned items or video Edits; picking one opens its page beside the chat, and moving on to
 * another page changes it here too. Nothing picked is something new: only the chats, as the screen starts.
 */
export function WorkPicker({ onPickWork, onSomethingNew }: { onPickWork?: (path: string) => void; onSomethingNew?: () => void } = {}) {
  const items = useRecentWork();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // the page stands beside the chat
  const beside = useChatMode((s) => s.page && !s.bare);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [tabId, setTabId] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const tabs = useMemo(() => (items?.length ? workTabs(items) : []), [items]);
  const picked = beside && items?.length ? workAt(items, pathname) : undefined;
  const activeTab = tabs.find((t) => t.id === tabId) ?? tabs.find((t) => t.id === defaultWorkTab(tabs, picked)) ?? tabs[0];

  if (!items?.length || !activeTab) return null;

  // a page beside the chat that is none of the listed work (Home, an older edit): the chat works on that page
  const label = picked ? picked.title : beside ? "The page beside the chat" : "Something new";
  const find = q.trim().toLowerCase();
  const shown = find ? activeTab.items.filter((w) => w.title.toLowerCase().includes(find)) : activeTab.items.slice(0, SHOWN);
  const more = !find ? activeTab.items.length - shown.length : 0;
  // pinned items already belong to a category tab, so skip "pinned" to avoid duplicate jump buttons
  const otherHits =
    find && !shown.length
      ? tabs
          .filter((t) => t.id !== activeTab.id && t.id !== "pinned")
          .map((tab) => ({ tab, count: tab.items.filter((w) => w.title.toLowerCase().includes(find)).length }))
          .filter((x) => x.count > 0)
      : [];

  const handleOpenChange = (next: boolean) => {
    if (next) {
      setQ("");
      setTabId(defaultWorkTab(tabs, picked));
    }
    setOpen(next);
  };

  const switchTab = (id: string) => {
    setTabId(id);
    inputRef.current?.focus();
  };

  const pick = (w: WorkItem) => {
    setOpen(false);
    if (w === picked) return;
    const to = w.open ?? w.to;
    onPickWork?.(to);
    navigate(to);
  };

  const pickNew = () => {
    setOpen(false);
    onSomethingNew?.();
    if (beside) washTo({ bare: true });
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="What this chat works on"
          className="flex h-7 max-w-[min(20rem,100%)] items-center gap-1.5 rounded-md border px-2.5 text-xs text-foreground outline-none transition-colors hover:bg-accent data-[state=open]:bg-accent"
        >
          {picked ? <picked.icon className="size-3.5 shrink-0 text-[rgb(var(--violet-600))]" /> : beside ? <PanelRight className="size-3.5 shrink-0 text-muted-foreground" /> : <Plus className="size-3.5 shrink-0 text-muted-foreground" />}
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      {/* over the floating dock (z-[55]); pointerdown stops click-away from closing the dock */}
      <PopoverContent
        data-wheel-own
        align="center"
        onPointerDown={(e) => e.stopPropagation()}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          inputRef.current?.focus();
        }}
        className="z-[60] w-[23rem] max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg p-0 shadow-lg"
      >
        <div className="flex min-h-[12rem]">
          {tabs.length > 1 && (
            <div role="tablist" aria-label="Work categories" aria-orientation="vertical" className="flex w-11 shrink-0 flex-col items-center gap-1 border-r bg-muted/20 py-2">
              {tabs.map((t) => {
                const active = t.id === activeTab.id;
                return (
                  <Tooltip key={t.id}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        aria-label={t.label}
                        onClick={() => switchTab(t.id)}
                        className={cn(
                          "relative flex size-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[rgb(var(--violet-600))]",
                          active ? "bg-accent/80 text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                        )}
                      >
                        <t.icon className="size-4" aria-hidden />
                        {active && <span aria-hidden className="absolute -right-[6px] top-1.5 bottom-1.5 w-[2px] rounded-full bg-[rgb(var(--violet-600))]" />}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="left" sideOffset={8} className="z-[70]">
                      {t.label}
                    </TooltipContent>
                  </Tooltip>
                );
              })}
            </div>
          )}
          <Command shouldFilter={false} className="min-w-0 flex-1 rounded-none bg-transparent">
            <div className="flex h-9 items-center gap-2 border-b px-3 transition-colors focus-within:border-[rgb(var(--violet-600))]">
              <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <CommandPrimitive.Input
                ref={inputRef}
                value={q}
                onValueChange={setQ}
                placeholder={`Search ${activeTab.label}…`}
                aria-label={`Search ${activeTab.label}`}
                className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
              />
              {q && (
                <button
                  type="button"
                  // cmdk catches Enter on <Command> and selects the highlighted row instead of clicking focused buttons
                  onKeyDown={(e) => e.key === "Enter" && e.stopPropagation()}
                  onClick={() => {
                    setQ("");
                    inputRef.current?.focus();
                  }}
                  aria-label="Clear search"
                  className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              )}
            </div>
            <div className="flex items-center justify-between px-2.5 pt-2 pb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              <span>{find ? `${shown.length} found` : activeTab.label}</span>
              {!find && <span className="tabular-nums opacity-70">{activeTab.items.length}</span>}
            </div>
            <CommandList className="max-h-64 p-1 pt-0">
              {shown.length > 0 ? (
                <>
                  {shown.map((w) => {
                    const isPicked = w.key === picked?.key;
                    return (
                      <CommandItem key={w.key} value={w.key} onSelect={() => pick(w)} className="gap-2 rounded-md px-2 py-1.5 text-[13px]">
                        <w.icon className={cn("size-3.5 shrink-0", isPicked ? "text-[rgb(var(--violet-600))]" : "text-muted-foreground")} />
                        <span className="min-w-0 flex-1 truncate">{w.title}</span>
                        {w.busy && <Loader2 className="size-3 shrink-0 text-muted-foreground motion-safe:animate-spin" />}
                        {w.pinned && activeTab.id !== "pinned" && <Pin className="size-3 shrink-0 text-muted-foreground/60" aria-label="Pinned" />}
                        {isPicked && <Check className="size-3.5 shrink-0 text-[rgb(var(--violet-600))]" />}
                        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{ago(w.at)}</span>
                      </CommandItem>
                    );
                  })}
                  {more > 0 && <p className="px-2 py-1.5 text-center text-[11px] text-muted-foreground">Type to search {more} more…</p>}
                </>
              ) : (
                <div className="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs text-muted-foreground">
                  <span>No matches in {activeTab.label}</span>
                  {otherHits.length > 0 && (
                    <div className="flex flex-wrap justify-center gap-1.5">
                      {otherHits.map(({ tab, count }) => (
                        <button
                          key={tab.id}
                          type="button"
                          onKeyDown={(e) => e.key === "Enter" && e.stopPropagation()}
                          onClick={() => switchTab(tab.id)}
                          className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent"
                        >
                          <tab.icon className="size-3 text-muted-foreground" />
                          <span>
                            Show {count} in {tab.label}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </CommandList>
          </Command>
        </div>
        {/* nothing beside the chat (whatever page stands there now is put away): it is told what to make */}
        <div className="border-t bg-muted/20 p-1">
          <button
            type="button"
            onClick={pickNew}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
          >
            <Plus className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="flex-1">Something new</span>
            {!picked && !beside && <Check className="size-3.5 shrink-0 text-[rgb(var(--violet-600))]" />}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** What a new chat offers to ask, beyond what it is carrying on with. */
export const START_POOL = [
  "Where did I leave off?",
  "What can I finish right away?",
  "Find my next content idea",
  "What should I post this week?",
  "How did my last five posts do?",
  "Write three hooks for my next reel",
  "What's waiting for me in Review?",
];

/**
 * Three things to ask on a new chat's screen, a different three for each new chat (by its id, so they never change
 * under the pointer): the newest thing in the works first when there is one, the workspace's name in the idea.
 */
export function startSuggestions(seed: string, workspace?: string, newest?: string): string[] {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const pool = START_POOL.map((s) => (workspace && s === "Find my next content idea" ? `${s} for ${workspace}` : s));
  // a shuffle the seed decides
  for (let i = pool.length - 1; i > 0; i--) {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
    const j = h % (i + 1);
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  const first = newest?.trim() ? [`Carry on with "${newest.trim().length > 40 ? `${newest.trim().slice(0, 39)}…` : newest.trim()}"`] : [];
  return [...first, ...pool].slice(0, 3);
}

/** Under the box on a new chat's screen: the three, side by side in the middle; a press sends one. */
export function StartSuggestions({ seed, disabled, onPick }: { seed: string; disabled: boolean; onPick: (text: string) => void }) {
  const items = useRecentWork();
  const workspace = useWorkspace((s) => currentProject(s)?.name);
  // waits for the list of work, so the first chip does not swap in after the others
  if (items === null) return null;
  const newest = items.find((w) => w.kind === "Workshop") ?? items[0];
  return (
    <div className="flex flex-wrap justify-center gap-2 pt-2">
      {startSuggestions(seed, workspace, newest?.title).map((s, i) => (
        <button
          key={s}
          type="button"
          disabled={disabled}
          onClick={() => onPick(s)}
          style={{ animationDelay: `${i * 90}ms` }}
          className="group flex max-w-full items-center gap-2 rounded-2xl border bg-background px-3.5 py-2 text-left text-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-[color-mix(in_srgb,var(--tint)_50%,transparent)] hover:shadow-md active:translate-y-0 motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95 motion-safe:fill-mode-both motion-safe:duration-300"
        >
          <span className="min-w-0 truncate">{s}</span>
          <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--tint)]" />
        </button>
      ))}
    </div>
  );
}
