import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Settings2, Star } from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";
import {
  providerIssue,
  MODEL_RE,
  RETEST_AFTER_MS,
  type Effort,
  type JobId,
  type ModelInfo,
  type ModelMode,
  type ProviderCheck,
  type ProviderInstance,
  type ProviderSettings,
  type ProvidersView,
  type Scope,
  type Selection,
} from "@contracts/providers";
import { useAuth } from "@/lib/auth";
import {
  checkForJob,
  effectiveSelection,
  effortLabel,
  groupModelsByProvider,
  modelChoices,
  modelDisplayName,
  modelInfoOf,
  modelName,
  modelSubProvider,
  failedCheckReason,
  modelsOf,
  retryFailedProvider,
  saveOwn,
  saveWorkspace,
  shortModelLabel,
  shortSelectionLabel,
  supportedEffortsFor,
  useProviders,
  visibleModelsForPicker,
} from "@/lib/providers";
import { ProviderLogo } from "./ProviderLogos";
import { Tip } from "@/components/design/Tip";
import { ownKeySet, useMyKeys } from "./MyKeysSection";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";

function healthLabel(enabled: boolean, check?: ProviderCheck) {
  if (!enabled) return "Off";
  if (!check) return "Not tested";
  if (!check.ok) return failedCheckReason(check);
  return check.note ? "Plan limit" : "Ready";
}

export function HealthDot({ check, enabled }: { check?: ProviderCheck; enabled: boolean }) {
  const tone = !enabled
    ? "bg-muted-foreground/40"
    : check?.note ? "bg-amber-400" : check?.ok === true
      ? "bg-emerald-500"
      : check?.ok === false
        ? "bg-red-500"
        : "bg-amber-400/70";
  const title = !enabled
    ? "Provider is turned off"
    : check?.ok === true
      ? check.note || "Ready"
      : check?.ok === false
        ? check.error || failedCheckReason(check)
        : "Not checked yet";
  return <span className={cn("inline-block size-1.5 shrink-0 rounded-full", tone)} title={title} />;
}

/** Left icon rail shared by JobAiPicker and AiPicker: ★ Favorites + one button per visible provider instance. */
export function ProviderRail({
  instances,
  selected,
  hasFavorites,
  checkOf,
  deviceNameOf,
  onSelect,
}: {
  instances: ProviderInstance[];
  selected: string;
  hasFavorites: boolean;
  checkOf?: (i: ProviderInstance) => ProviderCheck | undefined;
  deviceNameOf?: (i: ProviderInstance) => string | undefined;
  onSelect: (id: string) => void;
}) {
  if (instances.length <= 1 && !hasFavorites) return null;
  return (
    <div
      role="tablist"
      aria-label="Providers"
      aria-orientation="vertical"
      data-provider-rail
      className="flex w-11 shrink-0 flex-col items-center gap-1 border-r bg-muted/25 p-1"
    >
      {hasFavorites && (
        <>
          <Tip label="Favorites" side="left" delay={0}>
            <button
              type="button"
              role="tab"
              aria-selected={selected === "__favorites__"}
              aria-label="Favorites"
              onClick={() => onSelect("__favorites__")}
              className={cn(
                "relative flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                selected === "__favorites__" && "bg-accent text-foreground",
              )}
            >
              {selected === "__favorites__" && (
                <span className="absolute right-0.5 h-4 w-0.5 rounded-full bg-primary" />
              )}
              <Star className="size-4 fill-amber-400 text-amber-400" />
              <span data-provider-name className="hidden truncate">Favorites</span>
            </button>
          </Tip>
          <div className="my-0.5 w-6 border-b border-border/60" />
        </>
      )}
      {instances.map((i) => {
        const active = selected === i.id;
        const dev = deviceNameOf?.(i);
        const check = checkOf?.(i);
        const status = checkOf ? healthLabel(i.enabled, check) : undefined;
        const tip = [i.name, dev, status ?? (!i.enabled ? "Off" : ""), i.enabled && (check?.error || check?.note)].filter(Boolean).join(" · ");
        return (
          <Tip key={i.id} label={tip} side="left" delay={0}>
            <button
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={i.name}
              aria-description={status}
              onClick={() => onSelect(i.id)}
              className={cn(
                "relative flex min-h-8 w-8 items-center justify-center rounded-md transition-colors hover:bg-accent",
                checkOf && "py-1",
                active && "bg-accent",
                !i.enabled && "opacity-50",
              )}
            >
              {active && <span className="absolute right-0.5 h-4 w-0.5 rounded-full bg-primary" />}
              <ProviderLogo driver={i.driver} className="size-4" />
              <span data-provider-name className="hidden min-w-0">
                <span className="block truncate leading-4">{i.name}</span>
                {status && <span className="block truncate text-[11px] leading-4 opacity-80">{status}</span>}
              </span>
              {checkOf && (
                <span className="absolute bottom-1 right-1">
                  <HealthDot check={check} enabled={i.enabled} />
                </span>
              )}
            </button>
          </Tip>
        );
      })}
    </div>
  );
}

/** Right column shared by JobAiPicker and AiPicker: dynamic Thinking levels + optional Mode selector for the active model. */
export function ModelOptionsColumn({
  heading = "Thinking",
  efforts,
  effort,
  fallbackEffort,
  modes,
  mode,
  fallbackMode,
  disabled,
  onEffort,
  onMode,
}: {
  heading?: string;
  efforts: Effort[];
  effort: Effort;
  fallbackEffort?: Effort;
  modes: ModelMode[];
  mode?: string;
  fallbackMode?: string;
  disabled?: boolean;
  onEffort: (e: Effort) => void;
  onMode: (mode: string | undefined) => void;
}) {
  const showModes = modes.length > 0 || !!mode;
  const shownEfforts = efforts.length ? (efforts.includes(effort) ? efforts : [...efforts, effort]) : [];
  return (
    <div className="flex w-44 shrink-0 flex-col border-l p-1.5">
      <p className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{heading}</p>
      {shownEfforts.length > 0 ? (
        shownEfforts.map((e) => (
          <button
            key={e}
            type="button"
            disabled={disabled}
            onClick={() => onEffort(e)}
            className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-40"
          >
            <span className="flex-1">
              {effortLabel(e)}
              {fallbackEffort === e && (
                <span className="ml-1.5 text-[10px] text-muted-foreground">Default</span>
              )}
            </span>
            <Check className={cn("size-3.5 shrink-0", effort !== e && "invisible")} />
          </button>
        ))
      ) : (
        <p className="px-2 py-1.5 text-xs text-muted-foreground">No thinking levels</p>
      )}
      {showModes && (
        <>
          <div className="my-1.5 border-t border-border/60" />
          <p className="px-2 py-1 text-xs font-medium text-muted-foreground">Mode</p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onMode(undefined)}
            className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-40"
          >
            <span className="flex-1">Default</span>
            <Check className={cn("size-3.5 shrink-0", !!mode && "invisible")} />
          </button>
          {modes.map((m) => (
            <button
              key={m.id}
              type="button"
              disabled={disabled}
              onClick={() => onMode(m.id)}
              className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              <span className="flex-1 truncate">
                {m.label}
                {fallbackMode === m.id && (
                  <span className="ml-1.5 text-[10px] text-muted-foreground">Default</span>
                )}
              </span>
              <Check className={cn("size-3.5 shrink-0", mode !== m.id && "invisible")} />
            </button>
          ))}
        </>
      )}
    </div>
  );
}

/** Keeps the current mode only when staying on the same provider and the target model supports it; otherwise uses the target provider's own mode. */
export function resolveModeForPick(
  targetInst: ProviderInstance,
  targetModel: string,
  targetInfoMap: ReadonlyMap<string, ModelInfo>,
  currentInstanceId: string,
  currentMode?: string,
): string | undefined {
  if (targetInst.id !== currentInstanceId) return targetInst.mode || undefined;
  if (!currentMode) return undefined;
  const targetModes =
    (targetModel ? targetInfoMap.get(targetModel)?.modes : undefined) ??
    [...targetInfoMap.values()].find((m) => m.modes?.length)?.modes ??
    [];
  return targetModes.some((m) => m.id === currentMode) ? currentMode : undefined;
}

export function withSelectionMode(s: Selection, mode: string | undefined): Selection {
  const { mode: _, ...rest } = s;
  return mode ? { ...rest, mode } : rest;
}

/** Shared center pane for JobAiPicker and AiPicker: search, Favorites view, sub-provider grouped models, legacy fold, and custom slug entry. */
export function ModelListPane({
  placeholder,
  query,
  onQueryChange,
  activeTab,
  set,
  visibleInstances,
  listModels,
  infoMaps,
  checkOf,
  deviceNameOf,
  showDefaultModelOption,
  defaultModelLabel,
  showDefaultBadge,
  isSelected,
  selectedModelOf,
  onPickModel,
  showLegacy,
  onToggleLegacy,
  topGroups,
  footer,
}: {
  placeholder: string;
  query: string;
  onQueryChange: (q: string) => void;
  activeTab: string;
  set: ProviderSettings;
  visibleInstances: ProviderInstance[];
  listModels: (i: ProviderInstance) => string[];
  infoMaps: ReadonlyMap<string, ReadonlyMap<string, ModelInfo>>;
  checkOf?: (i: ProviderInstance) => ProviderCheck | undefined;
  deviceNameOf?: (i: ProviderInstance) => string | undefined;
  showDefaultModelOption: boolean;
  defaultModelLabel: string;
  showDefaultBadge: boolean;
  isSelected: (inst: ProviderInstance, model: string) => boolean;
  selectedModelOf: (inst: ProviderInstance) => string;
  onPickModel: (inst: ProviderInstance, model: string) => void;
  showLegacy: boolean;
  onToggleLegacy: () => void;
  topGroups?: ReactNode;
  footer?: ReactNode;
}) {
  const typed = query.trim();
  const isSearching = typed.length > 0;
  const customSlug = !!typed && MODEL_RE.test(typed) && (/[/:.-]/.test(typed) || visibleInstances.some((i) => listModels(i).length === 0));
  const favoriteItems = visibleInstances.flatMap((i) => (i.favoriteModels ?? []).map((m) => ({ inst: i, model: m })));
  const listedInstances = isSearching
    ? visibleInstances
    : activeTab === "__favorites__"
      ? []
      : visibleInstances.filter((i) => i.id === activeTab);

  return (
    <Command className="min-w-0 flex-1 rounded-none">
      <CommandInput autoFocus value={query} onValueChange={onQueryChange} placeholder={placeholder} />
      <CommandList className="max-h-72">
        <CommandEmpty>No models found</CommandEmpty>
        {topGroups}
        {!isSearching && activeTab === "__favorites__" && (
          <CommandGroup heading="Favorites">
            {favoriteItems.map(({ inst: i, model: m }) => {
              const info = infoMaps.get(i.id)?.get(m);
              const sub = modelSubProvider(m, info);
              return (
                <CommandItem
                  key={`fav:${i.id}:${m}`}
                  value={`favorite ${i.id} ${i.name} ${m} ${modelDisplayName(m, info)} ${sub ?? ""}`}
                  onSelect={() => onPickModel(i, m)}
                >
                  <ProviderLogo driver={i.driver} className="size-4 shrink-0" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{modelDisplayName(m, info)}</span>
                    <span className="truncate text-[10px] text-muted-foreground">{sub ? `${i.name} · ${sub}` : i.name}</span>
                  </span>
                  <Check className={cn("size-3.5 shrink-0", !isSelected(i, m) && "invisible")} />
                </CommandItem>
              );
            })}
          </CommandGroup>
        )}
        {listedInstances.map((i) => {
          const rawModels = listModels(i);
          const infoMap = infoMaps.get(i.id) ?? new Map<string, ModelInfo>();
          const own = effectiveSelection(set, i, rawModels);
          const curM = selectedModelOf(i);
          const baseModels = modelChoices(visibleModelsForPicker(rawModels, i, [own.model, curM]), own.model);
          const allModels = curM ? modelChoices(baseModels, curM) : baseModels;
          const favSet = new Set(i.favoriteModels ?? []);
          const legacyModels = allModels.filter((m) => infoMap.get(m)?.legacy && m !== curM && !favSet.has(m));
          const legacySet = new Set(legacyModels);
          const mainModels = isSearching || showLegacy ? allModels : allModels.filter((m) => !legacySet.has(m));
          const groups = groupModelsByProvider(mainModels, infoMap);
          const hasSubProviders = groups.some((g) => g.provider);
          const check = checkOf?.(i);
          const dev = deviceNameOf?.(i);
          const headingOf = (sub?: string) => (
            <span className="flex items-center gap-1.5">
              {checkOf && <HealthDot check={check} enabled={i.enabled} />}
              <span className="truncate">{sub ? `${i.name} · ${sub}` : i.name}</span>
              {(checkOf || !i.enabled) && <span className="shrink-0 text-[11px] font-normal">{healthLabel(i.enabled, check)}</span>}
              {dev && <span className="ml-auto truncate text-[10px] font-normal opacity-60">{dev}</span>}
            </span>
          );
          const renderItem = (m: string, subLabel?: string) => {
            const info = m ? infoMap.get(m) : undefined;
            const display = m ? modelDisplayName(m, info) : defaultModelLabel;
            return (
              <CommandItem
                key={`${i.id}:${m}`}
                value={`${i.id} ${i.name} ${i.driver} ${m} ${display} ${m ? modelName(m) : defaultModelLabel.toLowerCase()} ${subLabel ?? ""}`}
                onSelect={() => onPickModel(i, m)}
              >
                <ProviderLogo driver={i.driver} className="size-4 shrink-0" />
                <span className="flex-1 truncate">{display}</span>
                {m && favSet.has(m) && <Star className="size-3 shrink-0 fill-amber-400 text-amber-400" />}
                {showDefaultBadge && m && m === own.model && (
                  <span className="shrink-0 text-[10px] text-muted-foreground">default</span>
                )}
                <Check className={cn("size-3.5 shrink-0", !isSelected(i, m) && "invisible")} />
              </CommandItem>
            );
          };
          const legacyToggle = !isSearching && legacyModels.length > 0 && (
            <button
              type="button"
              onClick={onToggleLegacy}
              className="flex w-full items-center gap-1 px-2.5 py-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            >
              <ChevronRight className={cn("size-3 transition-transform", showLegacy && "rotate-90")} />
              {showLegacy ? "Hide older models" : `Older models (${legacyModels.length})`}
            </button>
          );
          if (hasSubProviders) {
            const ungrouped = groups.find((g) => !g.provider)?.models ?? [];
            return (
              <div key={i.id}>
                {(showDefaultModelOption || ungrouped.length > 0) && (
                  <CommandGroup heading={headingOf()}>
                    {showDefaultModelOption && renderItem("")}
                    {ungrouped.map((m) => renderItem(m))}
                  </CommandGroup>
                )}
                {groups
                  .filter((g) => g.provider)
                  .map((g) => (
                    <CommandGroup key={`${i.id}:${g.provider}`} heading={headingOf(g.label)}>
                      {g.models.map((m) => renderItem(m, g.label))}
                    </CommandGroup>
                  ))}
                {legacyToggle}
              </div>
            );
          }
          const choices = mainModels.length
            ? (showDefaultModelOption ? ["", ...mainModels] : mainModels)
            : [""];
          return (
            <div key={i.id}>
              <CommandGroup heading={headingOf()}>
                {choices.map((m) => renderItem(m))}
              </CommandGroup>
              {legacyToggle}
            </div>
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
                  onSelect={() => onPickModel(i, typed)}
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
      {footer}
    </Command>
  );
}

/** A job on the person's own Anthropic key instead of a connected AI: the pick's name and its quiet line. */
const OWN_KEY = "Anthropic API";
const OWN_KEY_NOTE = "Your own key";

export interface JobAiPickerProps {
  /** Only the account's default picker follows up on a failed request. */
  recovery?: { scope: Scope; refresh: () => Promise<void> };
  label: string;
  sel?: Selection;
  /** Default selection when `sel` is unset (omit for the top-level Default row itself). */
  fallback?: Selection;
  set: ProviderSettings;
  listModels: (i: ProviderInstance) => string[];
  listModelInfo?: (i: ProviderInstance) => ModelInfo[];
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
 * 3-pane searchable AI provider + model + thinking/mode picker with left provider rail (Favorites + providers),
 * sub-provider grouping, hidden-model filtering, legacy folding, and live health dots.
 */
export function JobAiPicker({
  recovery,
  label,
  sel,
  fallback,
  set,
  listModels,
  listModelInfo,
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
  const [showLegacy, setShowLegacy] = useState(false);
  const isDefaultRow = !fallback;
  const cur: Selection = sel ?? fallback ?? set.default;
  const visibleInstances = onlyEnabled
    ? set.instances.filter((i) => i.enabled || i.id === cur.instance)
    : set.instances;

  // Build one ModelInfo lookup map per instance per render (reused by trigger, rail, favorites, and groups).
  const infoMaps = new Map<string, Map<string, ModelInfo>>(
    set.instances.map((i) => [i.id, new Map((listModelInfo ? listModelInfo(i) : []).map((m) => [m.id, m]))]),
  );

  const inst = set.instances.find((i) => i.id === cur.instance);
  const curModels = inst ? listModels(inst) : [];
  const curInfoMap = (inst && infoMaps.get(inst.id)) || new Map<string, ModelInfo>();
  const resolvedCur = inst ? effectiveSelection(set, inst, curModels) : { model: cur.model, effort: cur.effort, mode: cur.mode };
  const shownModel = cur.model ?? resolvedCur.model;
  const shownInfo = shownModel ? curInfoMap.get(shownModel) : undefined;
  const shownSub = shownModel ? modelSubProvider(shownModel, shownInfo) : undefined;
  const shownEffort = cur.effort || resolvedCur.effort;
  const shownMode = cur.mode ?? resolvedCur.mode;
  const activeEfforts = supportedEffortsFor(shownInfo);
  const activeModes = shownInfo?.modes ?? [...curInfoMap.values()].find((m) => m.modes?.length)?.modes ?? [];
  const onKey = !!ownKey?.on;
  const explicit = !onKey && (isDefaultRow || !!sel);
  const checkForSelection = checkOf && ((i: ProviderInstance) => {
    const check = checkOf(i);
    const model = i.id === cur.instance ? shownModel : effectiveSelection(set, i, listModels(i)).model;
    return check?.at === 0 || check?.model === model ? check : undefined;
  });
  const curCheck = inst ? checkForSelection?.(inst) : undefined;
  const failedAt = recovery && !disabled && inst?.enabled && curCheck?.at && curCheck.ok === false ? curCheck.at : undefined;
  const { scope, refresh } = recovery ?? {};
  const retrying = useRef(false);
  const revisit = useCallback(() => {
    if (!scope || !refresh || failedAt === undefined || retrying.current || document.hidden) return;
    retrying.current = true;
    // A successful run may already have cleared the dot while this window was asleep.
    // For an older failure the server also checks for a fresh report before sending a short test.
    const retry = Date.now() - failedAt >= RETEST_AFTER_MS ? retryFailedProvider(scope, cur.instance, failedAt) : Promise.resolve();
    void retry.catch(() => {}).then(refresh).catch(() => {}).finally(() => { retrying.current = false; });
  }, [scope, refresh, cur.instance, failedAt]);
  useEffect(() => {
    if (failedAt === undefined) return;
    if (Date.now() - failedAt >= RETEST_AFTER_MS) revisit();
    window.addEventListener("focus", revisit);
    document.addEventListener("visibilitychange", revisit);
    return () => {
      window.removeEventListener("focus", revisit);
      document.removeEventListener("visibilitychange", revisit);
    };
  }, [failedAt, revisit]);

  const fallbackInst = fallback ? set.instances.find((i) => i.id === fallback.instance) : undefined;
  const fallbackEffective = fallback && fallbackInst
    ? effectiveSelection(set, fallbackInst, listModels(fallbackInst))
    : undefined;
  const fallbackInfo = fallbackInst && fallbackEffective?.model ? infoMaps.get(fallbackInst.id)?.get(fallbackEffective.model) : undefined;

  const hasFavorites = visibleInstances.some((i) => (i.favoriteModels?.length ?? 0) > 0);
  const defaultTab = inst && visibleInstances.some((i) => i.id === inst.id) ? inst.id : (visibleInstances[0]?.id ?? "__favorites__");
  const [railTab, setRailTab] = useState<string>(defaultTab);
  const activeTab =
    railTab === "__favorites__" && hasFavorites
      ? "__favorites__"
      : visibleInstances.some((i) => i.id === railTab)
        ? railTab
        : defaultTab;

  const pick = (next: Selection | undefined) => {
    onChange(next);
    setQuery("");
    setOpen(false);
  };

  const formatSummary = (model: string, info?: ModelInfo) => {
    const sub = modelSubProvider(model, info);
    const disp = modelDisplayName(model, info);
    return sub ? `${disp} · ${sub}` : disp;
  };

  const compactText = onKey
    ? OWN_KEY
    : !inst
    ? "Select AI"
    : isDefaultRow
    ? shortModelLabel(shownModel, inst.name, shownInfo)
    : shortSelectionLabel({ instance: inst.id, model: shownModel, effort: shownEffort }, inst.name, shownInfo);
  const primaryText = onKey
    ? OWN_KEY
    : !explicit
    ? "Default"
    : inst
      ? shownModel
        ? modelDisplayName(shownModel, shownInfo)
        : inst.name
      : "Select AI";
  const secondaryText = onKey
    ? OWN_KEY_NOTE
    : !explicit && inst
    ? shownModel
      ? `${inst.name} · ${formatSummary(shownModel, shownInfo)}`
      : inst.name
    : explicit && inst && shownModel
      ? shownSub
        ? `${inst.name} · ${shownSub}`
        : inst.name
      : undefined;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (disabled) return;
        setOpen(next);
        if (next) {
          revisit();
          setRailTab(defaultTab);
        } else {
          setQuery("");
          setShowLegacy(false);
        }
      }}
    >
      <PopoverTrigger asChild>
        {compact ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={label}
            aria-description={inst && !onKey ? healthLabel(inst.enabled, curCheck) : undefined}
            title={inst ? `${inst.name}${shownModel ? ` · ${formatSummary(shownModel, shownInfo)}` : ""} · ${effortLabel(shownEffort)}${shownMode ? ` · ${shownMode}` : ""}` : label}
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
                {explicit && shownMode && (
                  <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-normal text-muted-foreground">
                    {activeModes.find((m) => m.id === shownMode)?.label ?? shownMode}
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
        className="z-[60] flex w-[34rem] max-w-[calc(100vw-2rem)] overflow-hidden p-0"
      >
        <ProviderRail
          instances={visibleInstances}
          selected={activeTab}
          hasFavorites={hasFavorites}
          checkOf={checkForSelection}
          deviceNameOf={deviceNameOf}
          onSelect={(next) => {
            setRailTab(next);
            setQuery("");
          }}
        />
        <ModelListPane
          placeholder="Search providers & models…"
          footer={compact && isDefaultRow && (
            <Link to="/settings/providers" onClick={() => setOpen(false)}
              className="flex shrink-0 items-center gap-2 border-t px-3 py-2 text-xs font-medium hover:bg-accent focus-visible:bg-accent">
              <Settings2 className="size-3.5" /> Manage providers
              <ChevronRight className="ml-auto size-3.5 opacity-60" />
            </Link>
          )}
          query={query}
          onQueryChange={setQuery}
          activeTab={activeTab}
          set={set}
          visibleInstances={visibleInstances}
          listModels={listModels}
          infoMaps={infoMaps}
          checkOf={checkForSelection}
          deviceNameOf={deviceNameOf}
          showDefaultModelOption
          defaultModelLabel="Provider default"
          showDefaultBadge
          isSelected={(i, m) => explicit && cur.instance === i.id && (m ? cur.model === m : !cur.model)}
          selectedModelOf={(i) => (cur.instance === i.id ? cur.model : "")}
          onPickModel={(i, m) => {
            const nextMode = resolveModeForPick(i, m, infoMaps.get(i.id) ?? new Map(), cur.instance, shownMode);
            pick(withSelectionMode({ instance: i.id, model: m, effort: shownEffort }, nextMode));
          }}
          showLegacy={showLegacy}
          onToggleLegacy={() => setShowLegacy((v) => !v)}
          topGroups={
            <>
              {fallback && (
                <CommandGroup>
                  <CommandItem value="default use default" onSelect={() => pick(undefined)}>
                    {fallbackInst && <ProviderLogo driver={fallbackInst.driver} className="size-4 shrink-0" />}
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium">Default</span>
                      {fallbackInst && (
                        <span className="truncate text-[11px] text-muted-foreground">
                          {fallbackInst.name}
                          {fallbackEffective?.model ? ` · ${formatSummary(fallbackEffective.model, fallbackInfo)}` : ""}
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
            </>
          }
        />
        <ModelOptionsColumn
          efforts={activeEfforts}
          effort={shownEffort}
          fallbackEffort={fallback?.effort}
          modes={activeModes}
          mode={shownMode}
          fallbackMode={fallback?.mode}
          disabled={!cur.instance || onKey}
          onEffort={(e) => pick(withSelectionMode({ instance: cur.instance, model: cur.model, effort: e }, shownMode))}
          onMode={(nextMode) => pick(withSelectionMode({ instance: cur.instance, model: cur.model, effort: shownEffort }, nextMode))}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * Self-contained inline AI switcher for a specific job (e.g. Caption Studio's `jobs.captions`), or for the Default
 * every job without a pick uses when no job is given (DefaultAiButton).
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
      recovery={job ? undefined : { scope, refresh: providers.refresh }}
      className={className}
      onlyEnabled
      align={align}
      label={label}
      sel={job ? editing.jobs[job] : editing.default}
      fallback={job ? editing.default : undefined}
      set={editing}
      disabled={saving || !!me.viewOnly}
      listModels={(i) => modelsOf(view, i)}
      listModelInfo={(i) => modelInfoOf(view, i)}
      checkOf={(i) => {
        const check = checkForJob(view, scope, editing, i, job);
        const computer = view.devices.find((d) => d.id === i.device);
        const issue = providerIssue(i, computer, check);
        if (issue && i.enabled && (!computer?.online || check?.ok && !check.note))
          return { ok: false, at: 0, ms: 0, error: issue };
        return check;
      }}
      deviceNameOf={(i) => view.devices.find((d) => d.id === i.device)?.name}
      ownKey={job && toOwn && editing.keyJobs?.includes(job) && ownKeySet(myKeys, "ANTHROPIC_API_KEY") ? { on: true, pick: () => {} } : undefined}
      onChange={(next) => void apply(next)}
    />
  );
}

export function DefaultAiButton({ align }: { align?: "start" | "end" }) {
  const me = useAuth((s) => s.me);
  if (!me || me.viewOnly) return null;
  return (
    <span data-default-ai className="contents max-sm:hidden">
      <JobAiSwitcher
        label="Default AI"
        align={align}
        className="h-7 border-border bg-transparent text-xs text-foreground hover:border-border hover:bg-accent data-[state=open]:bg-accent"
      />
    </span>
  );
}
