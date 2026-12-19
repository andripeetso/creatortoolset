import { useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import {
  AudioLines, Captions, CheckCircle2, Circle, Clapperboard, FileText, Film, Library, MessageSquareText, NotebookPen, PenTool, ScanSearch, Scissors, Video,
  type LucideIcon,
} from "lucide-react";
import { MY_KEYS, type MyKeyEnv } from "@contracts/service-keys";
import { PLANS, type PlanId } from "@contracts/plans";
import { NEED_SENTENCE, needAction, optionalAdds, readiness, TOOL_NAMES, TOOL_NEEDS, type Have, type Need, type SetupView, type Tool } from "@contracts/tools";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ConnectorsSection } from "@/components/settings/ConnectorsSection";
import { MyKeysSection } from "@/components/settings/MyKeysSection";
import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ProjectForm } from "@/components/workshop/ProjectForm";
import { addProjectFiles, createProject } from "@/lib/workshop";
import { useWorkspace } from "@/lib/workspace";
import { useSetup } from "@/lib/setup";
import { webPlugins } from "@/plugins.gen";

const isKey = (h: Have): h is MyKeyEnv => MY_KEYS.some((k) => k.env === h);

/** The screen that sets one row up: the same form Settings has, never a second copy. */
function NeedForm({ need }: { need: Need }) {
  const here = useLocation();
  const projectId = useWorkspace((s) => s.currentProjectId);
  if (need.form === "keys")
    return (
      <>
        <MyKeysSection only={need.anyOf.filter(isKey)} />
        {/* the free way (api/setup.ts haveFor): a speech model on one of the person's computers meets the row too */}
        {(need.alsoMetBy?.includes("deviceTranscripts") || need.alsoMetBy?.includes("computerTranscripts") || need.alsoMetBy?.includes("editorDeviceTranscripts")) && (
          <p className="mt-2 text-xs text-muted-foreground">
            Free instead: a speech model on one of your computers, in{" "}
            <Link to="/settings/voice" className="underline">
              Settings → Voice
            </Link>
            .
          </p>
        )}
      </>
    );
  if (need.form === "apify") return <ConnectorsSection projectId={projectId ?? undefined} back={here.pathname + here.search} compact />;
  if (need.form === "project") return <ProjectForm busy={false} onSave={(f, files) => createProject(f).then((p) => (files.length ? addProjectFiles(p.id, files) : undefined))} />;
  if (need.form === "library")
    return (
      <p className="text-xs text-muted-foreground">
        The <Link to="/library?setup=1" className="underline">Media Library</Link> is set up once: where its files are kept, and how imports behave.
      </p>
    );
  return (
    <>
      <ProvidersSection />
      {!need.anyOf.includes("ownAi") && (
        <>
          <h4 className="mb-2 mt-4 text-xs font-medium">Or an API key of your own</h4>
          <MyKeysSection only={["ANTHROPIC_API_KEY"]} />
        </>
      )}
    </>
  );
}

/** A plug-in's Settings sections that also meet this row (NeedWay.settings), each as Settings draws it. */
function WaySections({ need }: { need: Need }) {
  const ways = useSetup((s) => s.view?.ways);
  const ids = new Set((ways ?? []).filter((w) => w.settings && need.alsoMetBy?.includes(w.have)).map((w) => w.settings));
  return webPlugins
    .flatMap((p) => p.settings ?? [])
    .filter((s) => ids.has(s.id))
    .map((s) => (
      <div key={s.id} className="mt-3">
        <h4 className="mb-2 text-xs font-medium">{s.title}</h4>
        {s.body}
      </div>
    ));
}

/** One checklist line: ticked or open, its name and sentence, its one button; what the button opens goes under it. */
export function NeedLine({ met, name, line, button, children }: { met: boolean; name: ReactNode; line?: ReactNode; button?: ReactNode; children?: ReactNode }) {
  return (
    <li className="py-2">
      <div className="flex items-center gap-2 text-sm">
        {met ? <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" /> : <Circle className="h-4 w-4 shrink-0 text-muted-foreground/60" />}
        <span className={met ? "flex-1 text-muted-foreground" : "flex-1"}>
          {name}
          {line && <span className="block text-xs text-muted-foreground">{line}</span>}
        </span>
        {!met && button}
      </div>
      {!met && children && <div className="mt-2 pl-6">{children}</div>}
    </li>
  );
}

/** The thin mark beside a row the tool works without (owner, 2026-11-26): on hover or focus, what that means. */
function OptionalBadge() {
  return (
    <Tooltip delayDuration={350}>
      <TooltipTrigger asChild>
        <Badge variant="outline" tabIndex={0} className="ml-2 h-4 cursor-default select-none px-1.5 py-0 align-middle text-[10px] font-normal leading-none text-muted-foreground">
          Optional
        </Badge>
      </TooltipTrigger>
      <TooltipContent side="top">Works without it, and better with it.</TooltipContent>
    </Tooltip>
  );
}

/**
 * A need's line: the thing to do (needAction: "Connect your AI"), ticked once done. An open row the tool works without
 * carries the Optional badge, with what it adds under it; with `welcome` a required row has its sentence. `form`: what
 * its button opens in place of the need's own form (setup opens its own Connect your AI).
 */
export function NeedRow({ need, met, welcome, focus, form }: { need: Need; met: boolean; welcome?: boolean; focus?: boolean; form?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const action = needAction(need);
  return (
    <NeedLine
      met={met}
      name={
        <>
          {action.title}
          {need.optional && !met && <OptionalBadge />}
        </>
      }
      line={met ? undefined : need.optional ? optionalAdds(need) : welcome && (action.line ?? NEED_SENTENCE[need.anyOf[0]])}
      button={
        <Button size="sm" variant="outline" className="h-7" autoFocus={focus} onClick={() => setOpen(!open)}>
          {/* a row a plug-in's sign-in also meets is not only a key */}
          {open ? "Close" : need.form === "keys" && need.alsoMetBy?.some((h) => h.startsWith("plugin:")) ? "Set up" : action.button}
        </Button>
      }
    >
      {open &&
        (form ?? (
          <>
            <NeedForm need={need} />
            <WaySections need={need} />
          </>
        ))}
    </NeedLine>
  );
}

/**
 * One tool's checklist (contracts/tools.ts TOOL_NEEDS): what it needs, then what else it can do ("Also available"),
 * each row ticked from what the server sees and opening its own form in place. `missingOnly`: leave out what is done.
 * `welcome`: the first-open card only: the required rows still missing, with their short names and sentences.
 */
export function ToolNeeds({ tool, have, missingOnly, title = true, welcome }: { tool: Tool; have: readonly Have[]; missingOnly?: boolean; title?: boolean; welcome?: boolean }) {
  const r = readiness(tool, have);
  const needs = TOOL_NEEDS[tool].filter((n) => !n.optional && (!missingOnly || r.missing.includes(n)));
  const extra = welcome ? [] : TOOL_NEEDS[tool].filter((n) => n.optional && (!missingOnly || r.extra.includes(n)));
  const met = (n: Need) => !r.missing.includes(n) && !r.extra.includes(n);
  return (
    <section className="mb-4">
      {title && (
        <h3 className="flex items-center gap-2 text-sm font-medium">
          {TOOL_NAMES[tool]}
          <span className={r.ready ? "text-xs font-normal text-emerald-600 dark:text-emerald-400" : "text-xs font-normal text-muted-foreground"}>{r.ready ? "ready" : "needs setting up"}</span>
        </h3>
      )}
      {!TOOL_NEEDS[tool].length && <p className="text-xs text-muted-foreground">Needs nothing</p>}
      {needs.length > 0 && (
        <ul className="divide-y divide-border">
          {needs.map((n, i) => <NeedRow key={n.what} need={n} met={met(n)} welcome={welcome} focus={welcome && i === 0} />)}
        </ul>
      )}
      {extra.length > 0 && (
        <>
          <p className="mt-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Also available</p>
          <ul className="divide-y divide-border">{extra.map((n) => <NeedRow key={n.what} need={n} met={met(n)} />)}</ul>
        </>
      )}
    </section>
  );
}

/** Each tool's icon, the same as on Home. */
export const TOOL_ICONS: Record<Tool, LucideIcon> = {
  instagram: ScanSearch, workshop: NotebookPen, enhance: AudioLines, captions: Captions, review: MessageSquareText, media: Library,
  editor: Clapperboard, stories: Scissors, design: PenTool, animator: Film, notes: Video, guides: FileText,
};


/**
 * "Which plan are you on?" (Settings → Setup only). Setup never asks, and nothing is saved from the CLI on its own:
 * the plan the CLI reported is shown as a note until the person picks one (contracts/plans.ts mapping).
 */
export function PlanQuestion({ view, onSave }: { view: SetupView; onSave: (plan: PlanId | null) => void }) {
  const reported = !view.plan && view.detected ? PLANS.find((p) => p.id === view.detected)?.label : undefined;
  return (
    <label className="flex flex-col gap-1 text-sm sm:w-80">
      <span className="font-medium">Which plan are you on?</span>
      <select value={view.plan ?? ""} onChange={(e) => onSave((e.target.value || null) as PlanId | null)} className="rounded-md border border-input bg-background px-2 py-1.5 text-sm" aria-label="Which plan are you on?">
        <option value="">Not sure</option>
        {PLANS.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
      <span className="text-xs text-muted-foreground">
        {reported && `The AI plan is ${reported}. `}On Pro or Plus, heavy runs (the Editor, deep research, big Analyzer runs) ask first: they can use up the 5-hour limit.
      </span>
    </label>
  );
}
