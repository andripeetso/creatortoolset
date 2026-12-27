import { Fragment, useEffect, useState, type CSSProperties } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router";
import { ArrowRight, ChevronRight, CalendarDays, Lock, ScreenShare, Star, X, type LucideIcon } from "lucide-react";
import { firstDestination, type FirstTask } from "@contracts/first-task";
import { useStudio } from "@/lib/store";
import { firstWriter } from "@/lib/first-task";
import { canChange, canUse, canUseTile, useAuth, useMe, type Me } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { isPhoneHub } from "@/lib/mobile";
import { shownTools, useOpenTool, withPluginTiles, type Tool as HomeTool } from "@/lib/tools";
import { onMacBrowser, openInAppHref } from "@/components/AuthGate";
import { AppBar } from "@/components/AppBar";
import { ProjectSwitcher } from "@/components/workspace/ProjectSwitcher";
import { editWaits, useRunning, useTodoLists, type Chip } from "@/components/HomeActivity";
import { waitsOnYou } from "@/lib/review";
import { HomeIntro, IntroCaption, STAGE_SAYS, useIntroBeat } from "@/components/HomeIntro";
import { plural, ProductionCount, ProductionStop } from "@/components/HomeProduction";
import { TOOL_ICONS } from "@/components/setup/ToolNeeds";
import { webPlugins } from "@/plugins.gen";
import { useSessionSummaries } from "@/lib/workshop-summary";
import { accentFor, accentTones, currentProject, projectColor, useWorkspace } from "@/lib/workspace";
import { useAppearance } from "@/lib/settings";
import { useShareTheme } from "@/components/ShareTheme";
import { needsLine, onHome, readiness, TOOL_GROUPS, TOOL_NAMES, type HomeTile, type Tool } from "@contracts/tools";
import { DOWNLOAD_URL, onSettingsClosed, openSetupAt, setupFlag, setupFinished, shareDownload, startIntro, stillMotion, useSetup, useSetupShown } from "@/lib/setup";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * Creator Toolset: the landing hub. Two boxes side by side, Plan (analyze, write) and Make (edit, review), in the order
 * the work happens; under them the Extras, quieter. The order and the groups come from TOOL_GROUPS (contracts/tools.ts),
 * so this page and the rest of the app cannot drift. Each tile shows whether the tool is ready or needs setup, and a
 * red badge says how many things wait on you there. Each tool keeps its own route; this page just picks one.
 * Phones (and the installed PWA) use /m: the same stages, stacked, as icon grids. Caption Studio opens the simplified
 * /m/captions flow there. The top bar is the tool pages' own (AppBar), so nothing moves between Home and a tool.
 */

/** A tile on this page: a contracts tool, or the Mac app's Screen Recorder (no tool of its own, so no setup row). */
type Key = Tool | "record" | "finals" | "scheduler";

/** What a tile links to and says on hover. The tool's name and order come from TOOL_GROUPS and TOOL_NAMES. */
const PAGE: Record<Key, { to: string; phoneTo?: string; desc: string }> = {
  instagram: { to: "/instagram", desc: "Collect posts you like, rank them, find what works." },
  workshop: { to: "/workshop", desc: "Research, notes and drafts for reels, carousels and ads." },
  editor: { to: "/editor", desc: "Raw takes in, draft timelines out." },
  review: { to: "/review", desc: "Share a cut with one link; comments on the frame." },
  media: { to: "/library", desc: "Your footage in one place, searchable." },
  enhance: { to: "/enhance", desc: "Studio sound for any recording." },
  captions: { to: "/captions?view=projects", phoneTo: "/m/captions", desc: "Transcribe, caption and export." },
  stories: { to: "/stories", desc: "One video in, stories of about 20 s out." },
  design: { to: "/design", desc: "Carousels, covers and thumbnails, designed in layers you can edit." },
  animator: { to: "/animator", desc: "Animated cards and transparent motion overlays, drawn to clip." },
  notes: { to: "/clips", desc: "A recording in: transcript, summary, chapters." },
  guides: { to: "/documents", desc: "Turn recordings into guides and SOPs." },
  // the Mac app's recorder (apps/mac Recorder.swift); Review and Video Notes start it too
  record: { to: "/record", desc: "Record your screen, a window or an area, with your camera and voice." },
  scheduler: { to: "/scheduler", desc: "Schedule Reels, check what went live and compare trials." },
  finals: { to: "/finals", desc: "Your finished reels, carousels and other pieces, with the winner, versions and where each was posted." },
};
const NAME: Record<Key, string> = { ...TOOL_NAMES, record: "Screen Recorder", finals: "Finals", scheduler: "Scheduler" };
const ICON: Record<Key, LucideIcon> = { ...TOOL_ICONS, record: ScreenShare, finals: Star, scheduler: CalendarDays };

/** The plug-in tiles (lib/tools.ts): each joins the box its stage names; a stage with no box here (Distribute) goes to Extras. */
let tiles: ReturnType<typeof withPluginTiles> | undefined;
const plugged = () => (tiles ??= withPluginTiles(webPlugins));
const pluginTilesFor = (stage: string, me: Me | null): HomeTool[] =>
  shownTools(
    stage === "Extras"
      ? [...plugged().workflow.filter((s) => !["Plan", "Make", "Distribute"].includes(s.stage)).flatMap((s) => s.tools), ...plugged().other]
      : plugged().workflow.find((s) => s.stage === stage)?.tools ?? [],
    me,
  ).filter((t) => t.pluginTile);

/** A stage box's edge and fill (Make, the middle one, in the project's colour). The welcome's frame draws the same (index.css .intro-frame). */
const boxLook = (id: string) =>
  id === "make"
    ? "border-[color-mix(in_srgb,var(--tint)_30%,transparent)] bg-[color-mix(in_srgb,var(--tint)_5%,transparent)]"
    : "border-zinc-800/80 bg-zinc-900/30";

/** Finals and Scheduler use the Media Library; the rest is the tile's own rule (canUseTile: the Screen Recorder's is there). */
const canUseKey = (me: Me | null, k: Key) => (k === "finals" || k === "scheduler" ? canUse(me, "media") : canUseTile(me, k));

export default function ToolsetHome() {
  const location = useLocation();
  const setupUp = useSetupShown((s) => s.shown);

  const [shared, setShared] = useState<Awaited<ReturnType<typeof shareDownload>> | null>(null);
  const openTool = useOpenTool();
  const me = useMe();
  const phone = isPhoneHub();
  const showCounts = canUse(me, "workshop");
  const waiting = useWaiting(me);
  const project = useWorkspace(currentProject);
  const { projectTint, homeGlow, ownColour } = useAppearance();
  // what's working right now (HomeActivity.tsx useRunning: replies, clips being prepared, edits, exports): its stage's
  // box pulses while it moves and the tile says how far it is
  const running = useRunning(me);
  // which tools are ready: the saved setup, live (lib/setup.ts useSetupSync). Read again on coming Home and when Settings
  // closes, since this window's own changes (a key added in a tool or in Settings) send it no notice
  const setup = useSetup((s) => s.view);
  // a plain browser is for viewing: nothing is set up there (the tiles the person hid stay hidden: `setup`)
  const view = me?.viewOnly ? null : setup;
  const viewingAs = useAuth((s) => s.viewedBy);
  const [hiddenFor, setHiddenFor] = useState<string>();
  const connected = view?.have.includes("ai") || view?.have.includes("ownAi");
  const aiTask = view?.first?.task?.kind === "agents";
  const suggestAi = me && view && !connected && !aiTask && hiddenFor !== me.username &&
    !setupFlag(me.username, "hide-ai").get() && (canChange(me, "workshop") || canChange(me, "editor"));
  const imported = useStudio((s) => s.firstImport);
  const clipProject = useStudio((s) => s.previewProject === s.projectId ? s.projectId : null);
  const pending = view?.first;
  const interrupted = pending?.pending && imported && pending.attempt === imported.attempt && clipProject
    ? { kind: "captions" as const, id: clipProject, sample: imported.sample } : null;
  const shortcut = interrupted ?? (aiTask && connected ? { kind: "start" as const } : view?.first?.task ?? null);
  const load = useSetup((s) => s.load);
  // Home's tiles are all but the ones switched off under Settings → Tools (contracts onHome). Tiles wait for the
  // setup to load (or to fail: a guest has none, and then nothing is hidden), so a hidden tile is never drawn and dropped.
  // Every tile waits, Finals and a plug-in's too: drawn alone on a first visit, they jumped to their place when the rest came.
  const [loaded, setLoaded] = useState(false);
  const known = loaded || setup !== null;
  // A quit can leave the cached shortcut one import behind the recovered edit.
  // In that case let the existing refresh settle before offering the old project.
  const shortcutReady = loaded || !imported || (!pending?.pending && pending?.attempt === imported.attempt);
  const shownOnHome = (t: HomeTile) => known && onHome(setup?.hidden, t);
  useEffect(() => {
    if (!me) return;
    void load().finally(() => setLoaded(true));
    return onSettingsClosed(() => void load());
  }, [me, load]);

  // Home’s optional tour also has a direct link.
  const beat = useIntroBeat();
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("intro")) startIntro(!phone && !stillMotion());
  }, [phone]);
  // the welcome brings the boxes' tiles in one at a time, in the order they are drawn (index.css .intro-tile)
  let nth = 0;

  const { dark } = useShareTheme();
  if (phone && location.pathname === "/") {
    return <Navigate to={{ pathname: "/m", search: location.search }} replace />;
  }
  if (!phone && location.pathname === "/m") {
    return <Navigate to={{ pathname: "/", search: location.search }} replace />;
  }

  /** What a tile still needs, from the account's setup, in one line ("Needs an Apify key"); null when nothing. */
  const statusOf = (k: Key): string | null => {
    if (!view || !canUseKey(me, k)) return null;
    // the recorder needs nothing Review doesn't; Finals and Scheduler use the Media Library
    const tool = k === "record" ? "review" : k === "finals" || k === "scheduler" ? "media" : k;
    if (view.tools && !view.tools.includes(tool)) return null;
    const missing = readiness(tool, view.have).missing;
    return missing.length ? needsLine(missing) : null;
  };
  // a plain browser shows only what it opens: a tool with nothing to look at has no tile there (contracts/tools.ts VIEWED)
  const tileHere = (k: Parameters<typeof shownOnHome>[0]) => shownOnHome(k) && !(me?.viewOnly && !canUseKey(me, k));
  const extrasGroup = TOOL_GROUPS.find((g) => g.id === "tools");
  // the Designer is worked with a pointer and keys on a wide canvas: a phone's Home leaves it out
  const extras: Key[] = [...(extrasGroup?.tools ?? []), "record" as const].filter(tileHere).filter((t) => !(phone && t === "design"));

  // the current project's colour (Settings → Appearance can keep it violet), as CSS variables for the tiles and glow
  const c = accentTones(accentFor(projectTint, ownColour, project ? projectColor(project) : null));
  const tintStyle = { "--tint": `rgb(${c.rgb})`, "--tint-text": `rgb(${dark ? c.text : c.rgb})`, transition: "--tint 500ms, --tint-text 500ms" } as React.CSSProperties;

  // one tile: its icon (in the project's colour), its name and its status; quiet = Extras, smaller and grey
  const tile = (k: Key, quiet = false) => {
    const Icon = ICON[k];
    const p = PAGE[k];
    const dest = phone && p.phoneTo ? p.phoneTo : p.to;
    const ok = canUseKey(me, k);
    const missing = statusOf(k);
    const body = (
      <>
        <span className={quiet
          ? "relative flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-800/80 transition-colors duration-200 group-hover:bg-zinc-700"
          : "relative flex h-12 w-12 items-center justify-center rounded-2xl hub-2xl:h-14 hub-2xl:w-14 bg-[color-mix(in_srgb,var(--tint)_90%,transparent)] transition-colors duration-200 group-hover:bg-[var(--tint)]"}>
          <Icon className={quiet ? "h-5 w-5 text-[var(--tint-text)]" : "h-6 w-6 text-white"} />
          {!ok && <Lock className="absolute -bottom-1 -right-1 h-4 w-4 rounded-full bg-zinc-900 p-0.5 text-zinc-300" />}
          {ok && running[dest] ? <Running chip={running[dest]} /> : null}
          {ok && (k === "workshop" ? showCounts && <WorkshopBadge /> : k !== "record" && k !== "finals" && k !== "scheduler" && <Badge n={waiting[k] ?? 0} means={BADGE_MEANS[k]} />)}
          {ok && missing && <span aria-hidden className="intro-late absolute -right-1 -top-1 h-3 w-3 rounded-full bg-amber-400" />}
        </span>
        <span className={`text-xs leading-tight transition-colors duration-200 group-hover:text-zinc-50 ${quiet ? "text-zinc-400" : "text-zinc-300"}`}>{NAME[k]}</span>
      </>
    );
    // a light hover: the icon and the name brighten a little, faded, never moving (owner, 2026-11-08)
    const className = "group flex w-[88px] flex-col items-center gap-2 rounded-xl px-1 py-2 text-center hub-2xl:w-[104px]";
    if (!ok) {
      return (
        <div key={k} aria-disabled="true" title="Switched off for this account" className={`${className} cursor-not-allowed opacity-40`}>
          {body}
        </div>
      );
    }
    const link = dest.startsWith("https://") ? (
      <a key={k} href={dest} title={missing ? undefined : p.desc} className={className}>
        {body}
      </a>
    ) : (
      <Link key={k} to={dest} title={missing ? undefined : p.desc} onClick={(e) => openTool(e, dest)} className={className}>
        {body}
      </Link>
    );
    // A single tab stop. Pointer hover and keyboard focus explain the same setup dot.
    return missing ? (
      <Tooltip key={k}>
        <TooltipTrigger asChild>{link}</TooltipTrigger>
        <TooltipContent side="top" sideOffset={4} className="max-w-64 text-left">{missing}</TooltipContent>
      </Tooltip>
    ) : link;
  };

  // a plug-in's tile (lib/tools.ts withPluginTiles): its own icon, name and link; no status or badge
  const pluginTile = (t: HomeTool, quiet = false) => {
    const dest = phone && t.phoneTo ? t.phoneTo : t.to;
    const Icon = t.icon;
    const className = "group flex w-[88px] flex-col items-center gap-2 rounded-xl px-1 py-2 text-center hub-2xl:w-[104px]";
    const body = (
      <>
        <span className={quiet
          ? "relative flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-800/80 transition-colors duration-200 group-hover:bg-zinc-700"
          : "relative flex h-12 w-12 items-center justify-center rounded-2xl hub-2xl:h-14 hub-2xl:w-14 bg-[color-mix(in_srgb,var(--tint)_90%,transparent)] transition-colors duration-200 group-hover:bg-[var(--tint)]"}>
          <Icon className={quiet ? "h-5 w-5 text-[var(--tint-text)]" : "h-6 w-6 text-white"} />
        </span>
        <span className={`text-xs leading-tight transition-colors duration-200 group-hover:text-zinc-50 ${quiet ? "text-zinc-400" : "text-zinc-300"}`}>{t.name}</span>
      </>
    );
    return dest.startsWith("https://") ? (
      <a key={t.to} href={dest} title={t.desc} className={className}>{body}</a>
    ) : (
      <Link key={t.to} to={dest} title={t.desc} onClick={(e) => openTool(e, dest)} className={className}>{body}</Link>
    );
  };

  // the boxed groups with their tiles: a group whose tiles are all switched off (Settings → Tools) is not drawn, and
  // the row of boxes keeps its arrows between the ones that are left
  const boxes = (known ? TOOL_GROUPS : []).filter((g) => g.id !== "tools")
    .map((g) => ({
      g,
      nodes: [...(g.id === "distribute" ? ["finals", "scheduler"] as Key[] : g.tools.filter(tileHere)).map((t) => tile(t)), ...pluginTilesFor(g.label, me).map((t) => pluginTile(t))],
    }))
    .filter((b) => b.nodes.length > 0);
  // In production, the stop between Plan and Make (components/HomeProduction.tsx), sits on the arrow into Make. What
  // comes after it moves over, and the last box gives the room (index.css .stop-box)
  const make = showCounts ? boxes.findIndex((b) => b.g.id === "make") : -1;
  const stopAt = make > 0 ? make : Infinity;
  const boxColumns = ["", "hub:grid-cols-1", "hub:grid-cols-[1fr_auto_1fr]", "hub:grid-cols-[1fr_auto_1fr_auto_1fr]"][boxes.length] ?? "";
  // a plain browser has no Extras: none of them is for viewing, and a plug-in's tile is a tool too
  const extraTiles = known && !me?.viewOnly ? [...extras.map((k) => tile(k, true)), ...pluginTilesFor("Extras", me).map((t) => pluginTile(t, true))] : [];

  return (
    <div
      style={tintStyle}
      data-intro={beat ?? undefined}
      className={`home-hub relative isolate select-none flex min-h-dvh flex-col items-center bg-zinc-950 pt-safe pb-safe text-zinc-200 ${
        phone ? "justify-start gap-3" : "justify-center"
      }`}
    >
      {homeGlow && dark && ( // light: no glow (it banded and distracted there)
        <div aria-hidden className="home-glow-wrap pointer-events-none absolute inset-0 -z-10 overflow-hidden">
          <div
            className="home-glow absolute inset-0"
            style={{ background: "radial-gradient(ellipse 70% 50% at 50% 55%, color-mix(in srgb, var(--tint) 10%, transparent), transparent 70%)" }}
          />
        </div>
      )}
      {/* the tool pages' own bar (components/AppBar.tsx) with no tool and an invisible edge, so the name, the arrows and
          the account sit exactly where they do on every tool page and never move between them */}
      {beat && <HomeIntro beat={beat} />}
      <AppBar className={phone ? "intro-bar bg-transparent" : "intro-bar absolute inset-x-0 top-0 mt-[env(safe-area-inset-top)] bg-transparent"}>
        {canUse(me, "instagram") || canUse(me, "workshop") ? <ProjectSwitcher /> : null}
      </AppBar>

      {/* the boxes go by the room the page has, not the window: a chat docked to the right takes 400px of it. As
          much room above and below as the bar takes, so a tall column stays clear of the bar and a short one centred */}
      <div className={`flex w-full justify-center [container:hub/inline-size] ${phone ? "" : "my-14"}`}>
      <div className="intro-body relative flex w-[520px] max-w-[94%] flex-col gap-3 hub:w-[1120px] hub:gap-6 hub-2xl:w-[1280px]">
        {beat && <IntroCaption beat={beat} />}
        {me?.viewOnly && !viewingAs && !phone && <div className="flex flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm">
          <p className="mr-auto">You can view work here. Open the Mac app to create and edit.</p>
          {onMacBrowser() && <a className="rounded-lg bg-white px-3 py-2 font-medium text-zinc-950" href={openInAppHref(window.location.origin, "/")}>Open in Creator Toolset</a>}
          <a href={DOWNLOAD_URL} className="underline underline-offset-4">Download for Mac</a>
        </div>}
        {view && !phone && !setupUp && !beat && (suggestAi || !stillMotion()) && <div className="flex flex-wrap items-center gap-3 text-sm text-zinc-400">
          {suggestAi && <>
            <button className="font-medium text-zinc-100 hover:underline" onClick={() => openSetupAt("agents", true)}>Connect your AI</button>
            <span>{canChange(me, "workshop") && canChange(me, "editor") ? "Get writing suggestions and automatic rough cuts." : canChange(me, "editor") ? "Make automatic rough cuts." : "Get writing suggestions."}</span>
            <button aria-label="Hide AI suggestion" className="p-1 hover:text-white" onClick={() => {
              setupFlag(me.username, "hide-ai").set(true);
              setHiddenFor(me.username);
            }}><X size={16} /></button>
          </>}
          {!stillMotion() && <button className="ml-auto hover:text-white" onClick={() => startIntro(true)}>Watch tour</button>}
        </div>}
        {/* setup happens on the computer: a phone gets the way there, never the setup itself */}
        {view && !setupFinished(view) && phone && !view.have.includes("project") && (
          <div className="flex flex-col gap-3 rounded-xl border border-violet-500/30 bg-violet-500/5 px-4 py-3">
            <p className="text-sm text-zinc-100">Set up Creator Toolset on a computer, then add this phone from there.</p>
            <Button size="sm" variant="outline" className="self-start" onClick={() => void shareDownload().then(setShared)}>
              {shared === "copied" ? "Link copied" : shared === "shown" ? DOWNLOAD_URL.replace("https://", "") : "Share download link"}
            </Button>
          </div>
        )}
        {view && shortcutReady && !phone && !setupUp && (!beat || beat === "all") &&
          (view.first?.workspace ?? null) === (project?.id ?? null) &&
          (view.first?.task || !setupFinished(view)) && (
            <ContinueWork key={project?.id} task={shortcut} recover={!!interrupted} />
          )}

        {/* the boxed groups (Plan, Make, Distribute) in a row with arrows between, then Extras: quieter, a centred label */}
        <div className={`stop-row flex flex-col gap-1.5 hub:grid ${boxColumns} hub:gap-2`}>
          {boxes.map(({ g, nodes }, i) => (
            <Fragment key={g.id}>
              {i > 0 && (
                <div
                  style={{ "--i": i } as CSSProperties}
                  className={`intro-link relative flex items-center justify-center gap-2 self-center hub:w-20 hub:flex-col hub:gap-1 hub:px-2 ${i === stopAt ? "stop-link" : i > stopAt ? "stop-after" : ""}`}
                >
                  {i === stopAt && <ProductionCount />}
                  <ArrowRight className="intro-arrow h-4 w-4 shrink-0 rotate-90 text-zinc-600 hub:rotate-0" />
                  {i === stopAt && <ProductionStop shut={!!beat} />}
                  {beat && <i className="intro-line" />}
                </div>
              )}
              <section
                style={{ "--i": i } as CSSProperties}
                className={`intro-box relative rounded-2xl border p-3 ${g.tools.some((t) => canUse(me, t) && running[PAGE[t].to]?.moving) ? "home-busy" : ""} ${boxLook(g.id)} ${i < stopAt ? "" : i === boxes.length - 1 ? "stop-last" : "stop-after"}`}
              >
                {/* the welcome only: the stage before it is a box (its number, name and what you do there), and the frame that opens into the box */}
                {beat && (
                  <>
                    <i className={`intro-frame ${boxLook(g.id)}`} />
                    <div className="intro-node">
                      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--tint)] text-xs font-semibold text-white">{i + 1}</span>
                      <b className="text-zinc-50">{g.label}</b>
                      <span className="text-sm text-zinc-400">{STAGE_SAYS[g.id]}</span>
                    </div>
                  </>
                )}
                <h2 className="intro-label px-1 pb-2 text-[11px] font-medium uppercase tracking-wider text-zinc-500">{g.label}</h2>
                <div className="home-tiles flex items-start justify-center gap-4 hub:justify-evenly hub:gap-0">
                  {nodes.map((node, j) => (
                    <Fragment key={j}>
                      {j > 0 && <ChevronRight className="intro-chev mt-6 h-4 w-4 shrink-0 text-zinc-700 hub-2xl:mt-7" />}
                      <div className="intro-tile" style={{ "--i": nth++ } as CSSProperties}>{node}</div>
                    </Fragment>
                  ))}
                </div>
              </section>
            </Fragment>
          ))}
        </div>


        {/* Extras wrap independently so an extra plug-in never pushes out a tool */}
        {extraTiles.length > 0 && (
        <section className="intro-extras">
          <h2 className="intro-extras-head flex items-center gap-3 pb-2 text-[11px] font-medium uppercase tracking-wider text-zinc-600">
            <span className="h-px flex-1 bg-zinc-800/80" />
            {extrasGroup?.label ?? "Extras"}
            <span className="h-px flex-1 bg-zinc-800/80" />
          </h2>
          <div className="flex flex-wrap justify-center gap-x-2 gap-y-1 hub:justify-evenly hub:gap-x-0">
            {extraTiles.map((node, j) => (
              <div key={j} className="intro-extra flex" style={{ "--i": j } as CSSProperties}>{node}</div>
            ))}
          </div>
        </section>
        )}
      </div>
      </div>

    </div>
  );
}

/**
 * What waits on you at a tool, by its route: only what needs you, never what the AI or someone else is working on.
 * Workshop: replies you haven't read. AI Editor: edits whose last step failed or needs a key. Review: videos marked
 * Needs review that you haven't opened. From the Activity list's saved lists, live (HomeActivity.tsx useTodoLists).
 */
function useWaiting(me: Me | null): Record<string, number> {
  const { edits, assets } = useTodoLists(me);
  return {
    editor: edits.filter(editWaits).length,
    review: assets.filter(waitsOnYou).length,
  };
}

/** Its own component, so only an account that can read the Workshop polls its sessions. */
function WorkshopBadge() {
  return <Badge n={(useSessionSummaries() ?? []).filter((r) => r.ready).length} means={BADGE_MEANS.workshop} />;
}

/** What a badge counts, said on hover. */
const BADGE_MEANS: Partial<Record<Tool, (n: number) => string>> = {
  workshop: (n) => `${plural(n, "project")} with unread replies`,
  editor: (n) => `${plural(n, "edit")} whose last step failed or needs a key`,
  review: (n) => `${plural(n, "video")} to review`,
};

/** Work running at a tool: a light sweeping round the icon's edge, under its badge, never red; work that waits has a still
 *  ring (index.css .tile-running). What it is stays in the Activity list and for screen readers. */
function Running({ chip }: { chip: Chip }) {
  return <span role="status" aria-label={chip.title} className={`intro-late tile-running${chip.moving ? "" : " tile-waiting"}`} />;
}

function Badge({ n, means }: { n: number; means?: (n: number) => string }) {
  if (!n) return null;
  return (
    <span
      aria-label={means?.(n) ?? `${n} waiting`}
      title={means?.(n)}
      className="intro-late absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-red-500 px-1 text-[11px] font-semibold leading-none text-white ring-2 ring-zinc-950"
    >
      {n > 99 ? "99+" : n}
    </span>
  );
}

function ContinueWork({ task, recover }: { task: FirstTask | null; recover: boolean }) {
  const navigate = useNavigate();
  const me = useMe();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const tool = task?.kind === "write" ? "workshop" : task?.kind === "ideas" || task?.kind === "social" ? "instagram" :
    task?.kind === "edit" || task?.kind === "library" ? "editor" : task?.kind === "captions" ? "captions" : null;
  if (tool && !canChange(me, tool)) return null;
  const video = canChange(me, "captions") || (canChange(me, "editor") && canChange(me, "media"));
  const label = !task || task.kind === "start" ? (video ? "Make a video" : "Choose where to start") : task.kind === "captions" ? task.sample ? "Continue editing Dawn" : "Continue your video" :
    task.kind === "edit" ? "Continue your edit" : task.kind === "write" ? "Continue your script" :
    task.kind === "ideas" ? "Find ideas" : task.kind === "library" ? "Choose clips" : task.kind === "connect" ? "From my phone" :
    task.kind === "social" ? "Social accounts" : task.kind === "account" ? "Account" : "Connect your AI";
  const resume = async () => {
    const first = useSetup.getState().view?.first;
    if (!first?.pending || task?.kind !== "captions" || first.attempt !== useStudio.getState().firstImport?.attempt) return;
    const current = () => me?.username === useAuth.getState().me?.username &&
      first.workspace === useWorkspace.getState().currentProjectId && useStudio.getState().projectId === task.id;
    setBusy(true);
    setError(false);
    try {
      // The original window may have finished this same write after Home opened.
      // Read the winner on a conflict or lost reply. Never replay a stale choice.
      try { await useSetup.getState().save({ first: { ...first, pending: false, task } }); }
      catch { if (current()) await useSetup.getState().load(); }
      if (!current()) return;
      const saved = useSetup.getState().view?.first;
      if (saved && saved.attempt === first.attempt && saved.workspace === first.workspace && !saved.pending &&
          saved.task?.kind === "captions" && saved.task.id === task.id) navigate(firstDestination(saved.task));
      else setError(true);
    } finally { setBusy(false); }
  };
  const dismiss = async () => {
    setBusy(true);
    try { await (await firstWriter())(null); } catch { setError(true); } finally { setBusy(false); }
  };
  return <div className="mb-4 flex w-full items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm">
    <button className="flex flex-1 items-center gap-2 text-left font-medium" disabled={busy} onClick={() => {
      if (recover) return void resume();
      const kind = task?.kind;
      if (kind === "social" || kind === "agents" || kind === "account" || kind === "own") openSetupAt(kind, true);
      else navigate(firstDestination(task ?? { kind: "start" }));
    }}>
      {label}<ChevronRight size={16} />
    </button>
    {error && <span role="alert">Changes weren’t saved. Try again.</span>}
    {task && task.kind !== "start" && <Link className="text-zinc-400 hover:text-white" to="/?setup=start">New video</Link>}
    <button aria-label="Dismiss suggestion" disabled={busy} onClick={() => void dismiss()}><X size={16} /></button>
  </div>;
}
