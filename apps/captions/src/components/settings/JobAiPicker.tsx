import { useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { toast } from "sonner";
import {
  EFFORTS,
  MODEL_RE,
  type JobId,
  type ProviderCheck,
  type ProviderInstance,
  type ProviderSettings,
  type ProvidersView,
  type Scope,
  type Selection,
} from "@contracts/providers";
import { useAuth } from "@/lib/auth";
import {
  effectiveSelection,
  effortLabel,
  groupModelsByProvider,
  modelChoices,
  modelName,
  modelProviderLabel,
  modelShortName,
  modelsOf,
  saveOwn,
  saveWorkspace,
  shortSelectionLabel,
  splitModelId,
  useProviders,
} from "@/lib/providers";
import { ProviderLogo } from "./ProviderLogos";
import { ownKeySet, useMyKeys } from "./MyKeysSection";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";

function HealthDot({ check, enabled }: { check?: ProviderCheck; enabled: boolean }) {
  const tone = !enabled
    ? "bg-muted-foreground/40"
    : check?.ok === true
      ? "bg-emerald-500"
      : check?.ok === false
        ? "bg-red-500"
        : "bg-amber-400/70";
  const title = !enabled
    ? "Provider is turned off"
    : check?.ok === true
      ? "Ready"
      : check?.ok === false
        ? check.error || "Last check failed"
        : "Not checked yet";
  return <span className={cn("inline-block size-1.5 shrink-0 rounded-full", tone)} title={title} />;
}

/** A job on the person's own Anthropic key instead of a connected AI: the pick's name and its quiet line. */
const OWN_KEY = "Anthropic API";
const OWN_KEY_NOTE = "Your own key";

export interface JobAiPickerProps {
  label: string;
  sel?: Selection;
  /** Default selection when `sel` is unset (omit for the top-level Default row itself). */
  fallback?: Selection;
  set: ProviderSettings;
  listModels: (i: ProviderInstance) => string[];
  checkOf?: (i: ProviderInstance) => ProviderCheck | undefined;
  deviceNameOf?: (i: ProviderInstance) => string | undefined;
  disabled?: boolean;
  /** Hide turned-off providers (except the currently selected one, if already chosen). */
  onlyEnabled?: boolean;
  compact?: boolean;
  align?: "start" | "end";
  /** The person's own Anthropic key as this job's pick (ProviderSettings.keyJobs), offered once they added one. */
  ownKey?: { on: boolean; pick: () => void };
  /** The compact button's own look, where it is not on a dark toolbar. */
  className?: string;
  onChange: (next: Selection | undefined) => void;
}

/**
 * Rich searchable AI provider + model + thinking-level picker with provider logos and live health dots.
 * Used both in Settings → Providers → AI by job and inline inside tools (e.g. Caption Studio).
 */
export function JobAiPicker({
  label,
  sel,
  fallback,
  set,
  listModels,
  checkOf,
  deviceNameOf,
  disabled,
  onlyEnabled = false,
  compact = false,
  align = "end",
  ownKey,
  className,
  onChange,
}: JobAiPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const isDefaultRow = !fallback;
  const cur: Selection = sel ?? fallback ?? set.default;
  const inst = set.instances.find((i) => i.id === cur.instance);
  const curModels = inst ? listModels(inst) : [];
  const resolvedCur = inst ? effectiveSelection(set, inst, curModels) : { model: cur.model, effort: cur.effort };
  const shownModel = cur.model || resolvedCur.model;
  const shownParts = shownModel ? splitModelId(shownModel) : null;
  const shownEffort = cur.effort || resolvedCur.effort;
  const onKey = !!ownKey?.on;
  const explicit = !onKey && (isDefaultRow || !!sel);
  const curCheck = inst ? checkOf?.(inst) : undefined;

  const fallbackInst = fallback ? set.instances.find((i) => i.id === fallback.instance) : undefined;
  const fallbackEffective = fallback && fallbackInst
    ? effectiveSelection(set, fallbackInst, listModels(fallbackInst))
    : undefined;

  const visibleInstances = onlyEnabled
    ? set.instances.filter((i) => i.enabled || i.id === cur.instance)
    : set.instances;

  const pick = (next: Selection | undefined) => {
    onChange(next);
    setQuery("");
    setOpen(false);
  };

  const compactText = onKey
    ? OWN_KEY
    : inst
    ? shortSelectionLabel({ instance: inst.id, model: shownModel, effort: shownEffort }, inst.name)
    : "Select AI";
  const primaryText = onKey
    ? OWN_KEY
    : !explicit
    ? "Default"
    : inst
      ? shownModel
        ? modelShortName(shownModel)
        : inst.name
      : "Select AI";
  const secondaryText = onKey
    ? OWN_KEY_NOTE
    : !explicit && inst
    ? shownModel
      ? `${inst.name} · ${modelName(shownModel)}`
      : inst.name
    : explicit && inst && shownModel
      ? shownParts?.provider
        ? `${inst.name} · ${modelProviderLabel(shownParts.provider)}`
        : inst.name
      : undefined;

  const typed = query.trim();
  const customSlug = !!typed && MODEL_RE.test(typed) && (/[/:.-]/.test(typed) || visibleInstances.some((i) => listModels(i).length === 0));

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (disabled) return;
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        {compact ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={label}
            title={inst ? `${inst.name}${shownModel ? ` · ${modelName(shownModel)}` : ""} · ${effortLabel(shownEffort)}` : label}
            className={cn("flex h-6 max-w-48 min-w-0 items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900/80 px-2 text-[11px] text-zinc-200 transition-colors hover:border-zinc-500 hover:bg-zinc-800 disabled:opacity-40", className)}
          >
            {(onKey || inst) && <ProviderLogo driver={onKey ? "claude" : inst!.driver} className="size-3.5 shrink-0" />}
            {inst && !onKey && <HealthDot check={curCheck} enabled={inst.enabled} />}
            <span className="truncate">{compactText}</span>
            <ChevronDown className="size-3 shrink-0 opacity-60" />
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            aria-label={label}
            className="flex min-h-9 w-full min-w-[14rem] max-w-[22rem] items-center gap-2 rounded-lg border border-input bg-background px-2.5 py-1.5 text-left text-sm shadow-xs transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {onKey || inst ? (
              <ProviderLogo driver={onKey ? "claude" : inst!.driver} className="size-4 shrink-0" />
            ) : (
              <span className="size-4 shrink-0 rounded-full bg-muted" />
            )}
            {inst && !onKey && <HealthDot check={curCheck} enabled={inst.enabled} />}
            <span className="flex min-w-0 flex-1 flex-col leading-tight">
              <span className="flex items-center gap-1.5 truncate font-medium text-foreground">
                <span className="truncate">{primaryText}</span>
                {explicit && shownEffort !== "recommended" && (
                  <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-normal text-muted-foreground">
                    {effortLabel(shownEffort)}
                  </span>
                )}
              </span>
              {secondaryText && (
                <span className="truncate text-[11px] text-muted-foreground">{secondaryText}</span>
              )}
            </span>
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align={align}
        onPointerDown={(e) => e.stopPropagation()}
        className="z-[60] flex w-[31rem] max-w-[calc(100vw-2rem)] p-0"
      >
        <Command className="min-w-0 flex-1 rounded-r-none">
          <CommandInput value={query} onValueChange={setQuery} placeholder="Search providers & models…" />
          <CommandList className="max-h-72">
            <CommandEmpty>No models found</CommandEmpty>
            {fallback && (
              <CommandGroup>
                <CommandItem value="default use default" onSelect={() => pick(undefined)}>
                  {fallbackInst && <ProviderLogo driver={fallbackInst.driver} className="size-4 shrink-0" />}
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium">Default</span>
                    {fallbackInst && (
                      <span className="truncate text-[11px] text-muted-foreground">
                        {fallbackInst.name}
                        {fallbackEffective?.model ? ` · ${modelName(fallbackEffective.model)}` : ""}
                      </span>
                    )}
                  </div>
                  <Check className={cn("size-3.5 shrink-0", (sel || onKey) && "invisible")} />
                </CommandItem>
              </CommandGroup>
            )}
            {ownKey && (
              <CommandGroup>
                <CommandItem
                  value={`${OWN_KEY} ${OWN_KEY_NOTE}`}
                  onSelect={() => {
                    ownKey.pick();
                    setQuery("");
                    setOpen(false);
                  }}
                >
                  <ProviderLogo driver="claude" className="size-4 shrink-0" />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium">{OWN_KEY}</span>
                    <span className="truncate text-[11px] text-muted-foreground">{OWN_KEY_NOTE}</span>
                  </div>
                  <Check className={cn("size-3.5 shrink-0", !onKey && "invisible")} />
                </CommandItem>
              </CommandGroup>
            )}
            {visibleInstances.map((i) => {
              const own = effectiveSelection(set, i, listModels(i));
              const baseModels = modelChoices(listModels(i), own.model);
              const models = cur.instance === i.id && cur.model ? modelChoices(baseModels, cur.model) : baseModels;
              const groups = groupModelsByProvider(models);
              const hasSubProviders = groups.some((g) => g.provider);
              const check = checkOf?.(i);
              const dev = deviceNameOf?.(i);
              const headingOf = (sub?: string) => (
                <span className="flex items-center gap-1.5">
                  <HealthDot check={check} enabled={i.enabled} />
                  <span className="truncate">{sub ? `${i.name} · ${sub}` : i.name}</span>
                  {!i.enabled && <span className="text-[10px] font-normal opacity-70">(off)</span>}
                  {dev && <span className="ml-auto truncate text-[10px] font-normal opacity-60">{dev}</span>}
                </span>
              );
              const renderItem = (m: string, subLabel?: string) => {
                const selected = explicit && cur.instance === i.id && (m ? cur.model === m : !cur.model);
                return (
                  <CommandItem
                    key={`${i.id}:${m}`}
                    value={`${i.id} ${i.name} ${i.driver} ${m} ${m ? modelName(m) : "provider default"} ${subLabel ?? ""}`}
                    onSelect={() => pick({ instance: i.id, model: m, effort: shownEffort })}
                  >
                    <ProviderLogo driver={i.driver} className="size-4 shrink-0" />
                    <span className="flex-1 truncate">{m ? modelShortName(m) : "Provider default"}</span>
                    {m && m === own.model && (
                      <span className="shrink-0 text-[10px] text-muted-foreground">default</span>
                    )}
                    <Check className={cn("size-3.5 shrink-0", !selected && "invisible")} />
                  </CommandItem>
                );
              };
              if (hasSubProviders) {
                const ungrouped = groups.find((g) => !g.provider)?.models ?? [];
                return (
                  <div key={i.id}>
                    <CommandGroup heading={headingOf()}>
                      {renderItem("")}
                      {ungrouped.map((m) => renderItem(m))}
                    </CommandGroup>
                    {groups
                      .filter((g) => g.provider)
                      .map((g) => (
                        <CommandGroup key={`${i.id}:${g.provider}`} heading={headingOf(g.label)}>
                          {g.models.map((m) => renderItem(m, g.label))}
                        </CommandGroup>
                      ))}
                  </div>
                );
              }
              const choices = models.length ? ["", ...models] : [""];
              return (
                <CommandGroup key={i.id} heading={headingOf()}>
                  {choices.map((m) => renderItem(m))}
                </CommandGroup>
              );
            })}
            {customSlug && visibleInstances.some((i) => !listModels(i).includes(typed)) && (
              <CommandGroup heading="Custom model">
                {visibleInstances
                  .filter((i) => !listModels(i).includes(typed))
                  .map((i) => (
                    <CommandItem
                      key={`custom:${i.id}:${typed}`}
                      value={`custom ${typed} ${i.name} ${i.driver}`}
                      onSelect={() => pick({ instance: i.id, model: typed, effort: shownEffort })}
                    >
                      <ProviderLogo driver={i.driver} className="size-4 shrink-0" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-mono text-xs">{typed}</span>
                        <span className="truncate text-[10px] text-muted-foreground">{i.name}</span>
                      </span>
                    </CommandItem>
                  ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
        <div className="flex w-44 shrink-0 flex-col border-l p-1.5">
          <p className="px-2 py-1.5 text-xs font-medium text-muted-foreground">Thinking</p>
          {EFFORTS.map((e) => (
            <button
              key={e}
              type="button"
              disabled={!cur.instance || onKey}
              onClick={() => pick({ instance: cur.instance, model: cur.model, effort: e })}
              className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              <span className="flex-1">
                {effortLabel(e)}
                {fallback?.effort === e && (
                  <span className="ml-1.5 text-[10px] text-muted-foreground">Default</span>
                )}
              </span>
              <Check className={cn("size-3.5 shrink-0", shownEffort !== e && "invisible")} />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Self-contained inline AI switcher for a specific job (e.g. Caption Studio's `jobs.captions`), or for the Default
 * every job without a pick uses when no job is given (DefaultAiButton).
 * Updates the active editable provider set directly without reloading the page or disturbing ongoing work.
 */
export function JobAiSwitcher({
  job,
  label,
  align = "end",
  className,
  onSwitched,
}: {
  job?: JobId;
  label: string;
  align?: "start" | "end";
  className?: string;
  onSwitched?: () => void;
}) {
  const me = useAuth((s) => s.me);
  const providers = useProviders();
  const [saving, setSaving] = useState(false);
  const { data: myKeys } = useMyKeys();
  const view = providers.data;
  if (!view || !me) return null;

  const canEditWorkspace = !!view.workspace?.editable;
  const toOwn = !canEditWorkspace || (view.own?.instances.length ?? 0) > 0;
  const editing: ProviderSettings | null = toOwn ? view.own : (view.workspace?.settings ?? null);
  if (!editing) return null;

  const curInstance = ((job && editing.jobs[job]) ?? editing.default).instance;
  if (!editing.instances.some((i) => i.enabled || i.id === curInstance)) return null;

  const scope: Scope = toOwn ? me.username : "workspace";
  const apply = async (nextSel: Selection | undefined) => {
    if (me.viewOnly || (!job && !nextSel)) return;
    const jobs = { ...editing.jobs };
    if (job && nextSel) jobs[job] = nextSel;
    else if (job) delete jobs[job];
    // a pick here takes the job off the person's own key (Settings → Providers → AI by job), which answers ahead of it
    const nextSettings: ProviderSettings = job
      ? { ...editing, jobs, keyJobs: (editing.keyJobs ?? []).filter((k) => k !== job) }
      : { ...editing, default: nextSel! };
    const optimistic: ProvidersView = toOwn
      ? { ...view, own: nextSettings, using: nextSettings.instances.length ? "own" : view.using }
      : { ...view, workspace: view.workspace ? { ...view.workspace, settings: nextSettings } : view.workspace };
    providers.set(optimistic);
    setSaving(true);
    try {
      if (toOwn) {
        const fresh = await saveOwn(nextSettings);
        providers.set(fresh);
      } else {
        const saved = await saveWorkspace(nextSettings);
        providers.set((cur) =>
          cur ? { ...cur, workspace: cur.workspace ? { ...cur.workspace, settings: saved } : cur.workspace } : cur,
        );
      }
      onSwitched?.();
    } catch (err) {
      providers.set(view);
      void providers.refresh().catch(() => {});
      toast.error(err instanceof Error ? err.message : "Could not switch AI model");
    } finally {
      setSaving(false);
    }
  };

  return (
    <JobAiPicker
      compact
      className={className}
      onlyEnabled
      align={align}
      label={label}
      sel={job ? editing.jobs[job] : editing.default}
      fallback={job ? editing.default : undefined}
      set={editing}
      disabled={saving || !!me.viewOnly}
      listModels={(i) => modelsOf(view, i)}
      checkOf={(i) => view.checks[`${scope}:${i.id}`]}
      deviceNameOf={(i) => view.devices.find((d) => d.id === i.device)?.name}
      // the job on their own key shows as that: it answers ahead of the pick below until another AI is picked here
      ownKey={job && toOwn && editing.keyJobs?.includes(job) && ownKeySet(myKeys, "ANTHROPIC_API_KEY") ? { on: true, pick: () => {} } : undefined}
      onChange={(next) => void apply(next)}
    />
  );
}

/**
 * The Default AI as a button that is always there: in the bar on top of every page (AppBar), and under the chats in chat
 * mode, where index.css hides the page's own. Nothing on a phone (the bar keeps its one row; Settings → Providers has it
 * there), for an account with no AI of its own to change, or in a plain browser that only views.
 */
export function DefaultAiButton({ align }: { align?: "start" | "end" }) {
  const me = useAuth((s) => s.me);
  if (!me || me.viewOnly) return null;
  return (
    // contents: no box of its own, so it leaves no gap in the row while the picker draws nothing
    <span data-default-ai className="contents max-sm:hidden">
      <JobAiSwitcher
        label="Default AI"
        align={align}
        className="h-7 border-border bg-transparent text-xs text-foreground hover:border-border hover:bg-accent data-[state=open]:bg-accent"
      />
    </span>
  );
}
