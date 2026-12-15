import { useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router";
import { BookOpenText, Compass, LayoutGrid, Package, Puzzle, ScreenShare, Search, X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { hasThisMac } from "@/components/settings/ThisMacSection";
import { Card, ErrorRow, LoadingRow } from "@/components/settings/ui";
import { PACK_KINDS, PACK_TOOLS, packKinds, reachesTool } from "@/components/community/packs-helpers";
import { ExploreView, KindView, SkillCatalog, ToolView } from "@/components/community/CatalogViews";
import { InstalledView } from "@/components/community/PacksInstalled";
import { ToolPlugins, stepsFor, useSteps } from "@/components/community/PluginsCatalog";
import { TOOL_ICONS } from "@/components/setup/ToolNeeds";
import { HOME_TILES, HOME_TILE_NAMES, isHomeTile, type HomeTile } from "@contracts/tools";
import { PackDetailView } from "@/components/community/PackDetailView";
import { useCommunityData } from "@/components/community/useCommunityData";
import { hasTeam, useAuth, useMe } from "@/lib/auth";
import { mergePluginInfo } from "@/lib/plugin";
import { webPlugins } from "@/plugins.gen";

const TILE_ICONS: Record<HomeTile, LucideIcon> = { ...TOOL_ICONS, record: ScreenShare };
const SECTIONS = ["explore", "tool", "home", "other", "installed", "skills"];
/** Sections from before Community was sorted by tool, and where they are now. */
const RETIRED: Record<string, string> = {
  frameworks: "/community/tool/workshop",
  guides: "/community/tool/workshop",
  captions: "/community/tool/captions",
  editing: "/community/tool/editor",
  analyzer: "/community/tool/instagram",
  plugins: "/community/explore",
};

// The sidebar item of Settings (SettingsPage.tsx itemCls), so the two windows read as one family.
const itemCls = (on: boolean) =>
  cn(
    "flex h-8 shrink-0 items-center gap-2 rounded-md px-2.5 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring md:w-full",
    on ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground" : "text-sidebar-foreground/80 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
  );

/**
 * Community: its own window over the page behind it, from the account menu, at /community/<section>: Explore (every plug-in, then
 * the packs), the shared catalog by
 * the tool it adds to (/community/tool/<tile>: the team's plug-ins for that tool, then the packs that reach it, each
 * labelled with what kind of thing it is), Home layouts, the plug-ins that name no tool (Other), and what's installed
 * (the plug-ins this server is built with, then the packs). /community/pack/<id> is one pack. A tool's page in
 * Settings → Tools sends here with "Get more for <tool>". The frame is Settings' frame: a header with the breadcrumb, a sidebar, a content column.
 */
export default function CommunityPage({ onClose }: { onClose: () => void }) {
  const [, , section = "explore", sub] = useLocation().pathname.split("/");
  const navigate = useNavigate();
  const desktop = hasThisMac();
  const data = useCommunityData();
  const me = useMe();
  const team = useAuth((s) => hasTeam(s.kind));
  const [q, setQ] = useState("");
  const steps = useSteps();
  const isCatalog = ["explore", "tool", "home", "other", "skills"].includes(section);
  if (RETIRED[section]) return <Navigate to={RETIRED[section]} replace />;
  if (section === "tool" && !isHomeTile(sub)) return <Navigate to="/community/explore" replace />;
  if (section !== "pack" && !SECTIONS.includes(section)) return <Navigate to="/community/explore" replace />;
  // the tools anything can be added to: the ones packs reach, and the ones a plug-in names
  const tools = HOME_TILES.filter((t) => PACK_TOOLS.includes(t) || stepsFor(steps.view, t).length > 0);
  const others = stepsFor(steps.view, null).length;
  const installed = data.installed ?? [];
  const catalogSkills = data.catalog?.filter(e => e.contains.skills || installed.some(p => p.id === e.id && p.skills?.length));
  const skillUpdates = data.updates.some(u => u.latest && u.skill);
  const plugins = mergePluginInfo(webPlugins, data.serverPlugins, { me, team });
  const waiting = data.updates.length;
  const title =
    section === "pack" ? "Pack" : section === "installed" ? "Installed" : section === "skills" ? "Skills" : section === "explore" ? "Explore" : section === "home" ? PACK_KINDS.home : section === "other" ? "Other" : HOME_TILE_NAMES[sub as HomeTile];
  const nav = (id: string, label: string, Icon: LucideIcon, count?: number, dot = false) => {
    const on = `${section}${sub ? `/${sub}` : ""}` === id;
    return (
      <Link key={id} to={`/community/${id}`} replace aria-current={on ? "page" : undefined} className={desktop ? "mac-settings-link shrink-0" : itemCls(on)}>
        <Icon className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {dot && <span aria-label="Updates available" className="size-1.5 shrink-0 rounded-full bg-amber-500" />}
        {count !== undefined && <span className={desktop ? "text-xs opacity-75" : "text-xs text-sidebar-foreground/60"}>{count}</span>}
      </Link>
    );
  };
  const catalogWaiting = data.catalog === null;
  const waitingCard = (
    <Card>
      {data.catalogError || data.error ? <ErrorRow title="Could not load Community" detail={data.catalogError || data.error || undefined} retry={data.reload} /> : <LoadingRow />}
    </Card>
  );
  const body =
    section === "pack" ? (
      <PackDetailView id={sub ?? ""} installed={installed.find((p) => p.id === sub)} reload={data.reload} />
    ) : section === "other" ? (
      <ToolPlugins steps={steps} tool={null} q={q} />
    ) : section === "skills" ? (
      catalogWaiting || !data.installed ? waitingCard : <SkillCatalog entries={catalogSkills ?? []} installed={installed} updates={data.updates} q={q} reload={data.reload} />
    ) : section === "installed" ? (
      <InstalledView plugins={plugins} folderPlugins={data.folderPlugins} installed={data.installed} updates={data.updates} reload={data.reload} error={data.error} />
    ) : section === "tool" && !PACK_TOOLS.includes(sub as HomeTile) ? (
      <ToolPlugins steps={steps} tool={sub as HomeTile} q={q} />
    ) : section === "explore" ? (
      // every plug-in first (the team's, and the ones this server is built with), then the packs
      <>
        <ToolPlugins steps={steps} tool="all" q={q} />
        {catalogWaiting ? waitingCard : <ExploreView entries={data.catalog ?? []} installed={installed} updates={data.updates} q={q} reload={data.reload} />}
      </>
    ) : catalogWaiting ? (
      waitingCard
    ) : section === "home" ? (
      <KindView kind="home" entries={data.catalog ?? []} installed={installed} updates={data.updates} q={q} reload={data.reload} />
    ) : (
      <>
        <ToolPlugins steps={steps} tool={sub as HomeTile} q={q} />
        <ToolView tool={sub as HomeTile} entries={data.catalog ?? []} installed={installed} updates={data.updates} q={q} reload={data.reload} />
      </>
    );
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-mac-window={desktop ? "community" : undefined}
        showCloseButton={false}
        aria-describedby={undefined}
        // focus the dialog itself, as Settings does: opening it drew a focus ring on the search field
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement).focus();
        }}
        className="flex h-dvh w-full max-w-none flex-col gap-0 overflow-hidden rounded-none border-0 p-0 shadow-none sm:h-[min(60rem,calc(100dvh-3rem))] sm:w-[min(80rem,calc(100vw-3rem))] sm:max-w-none sm:rounded-2xl sm:border sm:shadow-2xl lg:h-[min(60rem,calc(100dvh-5rem))] lg:w-[min(80rem,calc(100vw-5rem))]"
      >
        <header className="flex h-12 shrink-0 items-center gap-3 border-b ps-5 pe-3">
          <DialogTitle className="min-w-0 flex-1 truncate text-sm font-normal">
            {!desktop && (
              <>
                <span className="text-muted-foreground">Community</span>{" "}
                <span aria-hidden className="text-muted-foreground/60">›</span>{" "}
              </>
            )}
            <span className={desktop ? "text-lg font-semibold tracking-tight" : "font-medium text-foreground"}>{title}</span>
          </DialogTitle>
          <Tooltip>
            <TooltipTrigger asChild>
              <DialogClose asChild>
                <Button variant="ghost" size="icon-xs" aria-label="Close">
                  <X />
                </Button>
              </DialogClose>
            </TooltipTrigger>
            <TooltipContent>Close (Esc)</TooltipContent>
          </Tooltip>
        </header>
        <div className={desktop ? "contents" : "flex min-h-0 flex-1 flex-col md:flex-row"}>
          {/* the Settings sidebar's shape: search at the top, then the sections */}
          <div data-community-sidebar className={desktop ? "row-span-full col-start-1 row-start-1 flex min-h-0 flex-col border-e" : "shrink-0 border-b border-border bg-sidebar p-2 text-sidebar-foreground md:w-60 md:border-b-0 md:border-e"}>
            {desktop && <div className="mac-settings-name">Community</div>}
            <label className="relative mb-2 block">
              <Search aria-hidden className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  if (!isCatalog) navigate("/community/explore", { replace: true });
                }}
                placeholder={desktop ? "Search" : "Search Community"}
                aria-label="Search Community"
                className="h-8 w-full rounded-md border border-border/60 bg-background/50 ps-8 pe-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
            <nav aria-label="Community sections" className={desktop ? "mac-settings-list flex flex-col gap-0.5" : "flex gap-1 overflow-x-auto md:flex-col md:overflow-visible"}>
              <span className="hidden px-2.5 pb-1 text-xs font-medium text-sidebar-foreground/60 md:block">Discover</span>
              {nav("explore", "Explore", Compass, data.catalog ? data.catalog.length + stepsFor(steps.view, "all").length : undefined)}
              {nav("skills", "Skills", BookOpenText, catalogSkills?.length, skillUpdates)}
              {tools.map((t) =>
                nav(`tool/${t}`, HOME_TILE_NAMES[t], TILE_ICONS[t], data.catalog ? data.catalog.filter((e) => reachesTool(e.contains, t)).length + stepsFor(steps.view, t).length : undefined),
              )}
              {nav("home", PACK_KINDS.home, LayoutGrid, data.catalog?.filter((e) => packKinds(e.contains).some((k) => k.id === "home")).length)}
              {/* the team's plug-ins that add to no Home tool */}
              {others > 0 && nav("other", "Other", Puzzle, others)}
              <span className="hidden px-2.5 pb-1 pt-4 text-xs font-medium text-sidebar-foreground/60 md:block">You</span>
              {nav("installed", "Installed", Package, data.installed ? installed.length + plugins.length : undefined, waiting > 0)}
            </nav>
          </div>
          {/* a div, not <main>: chat mode lays out and hides every <main> as the page beside the chats (SettingsPage) */}
          <div key={desktop ? `${section}/${sub}` : undefined} className={desktop ? "mac-settings-content min-h-0 min-w-0" : "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-scroll"}>
            <div className="mx-auto w-full max-w-4xl space-y-8 px-5 pt-6 pb-24 sm:px-6 sm:pb-12">{body}</div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
