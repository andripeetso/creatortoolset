import { useState } from "react";
import { Check, ChevronRight, Star } from "lucide-react";
import { MODEL_RE, type Selection } from "@contracts/providers";
import {
  activeSet,
  effectiveSelection,
  groupModelsByProvider,
  modelChoices,
  modelDisplayName,
  modelInfoOf,
  modelName,
  modelSubProvider,
  modelsOf,
  shortSelectionLabel,
  supportedEffortsFor,
  useProviders,
  visibleModelsForPicker,
} from "@/lib/providers";
import { ModelOptionsColumn, ProviderRail } from "@/components/settings/JobAiPicker";
import { ProviderLogo } from "@/components/settings/ProviderLogos";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";

/**
 * The message box's AI button, in both chats: 3-pane picker with left provider rail (Favorites + providers),
 * sub-provider grouped models respecting hidden/favorite settings, and dynamic Reasoning + Mode options.
 */
export function AiPicker({ ai, fallback: given, onChange }: { ai?: Selection; fallback?: Selection; onChange: (ai: Selection | null) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showLegacy, setShowLegacy] = useState(false);
  const view = useProviders().data;
  const set = view && activeSet(view);
  const fallback = given ?? set?.settings.default;
  const shown = ai ?? fallback;
  const [railTab, setRailTab] = useState<string>("");
  if (!view || !set || !shown) return null;

  const installedOnDevice = (i: (typeof set.settings.instances)[number]) => {
    if (i.binaryPath) return true;
    const found = view.devices.find((d) => d.id === i.device)?.report?.drivers.find((d) => d.driver === i.driver);
    return !found || found.installed;
  };
  const instances = set.settings.instances.filter((i) => i.enabled && i.device && (i.id === shown.instance || installedOnDevice(i)));
  const activeInst = set.settings.instances.find((i) => i.id === shown.instance);
  const activeInfoList = activeInst ? modelInfoOf(view, activeInst) : [];
  const activeInfo = shown.model ? activeInfoList.find((m) => m.id === shown.model) : undefined;
  const activeEfforts = supportedEffortsFor(activeInfo);
  const activeModes = activeInfo?.modes ?? activeInfoList.find((m) => m.modes?.length)?.modes ?? [];
  const nameOf = (id: string) => set.settings.instances.find((i) => i.id === id)?.name ?? "AI";
  const driverOf = (id: string) => set.settings.instances.find((i) => i.id === id)?.driver ?? "";
  const label = shortSelectionLabel(shown, nameOf(shown.instance));

  const favoriteItems = instances.flatMap((i) => (i.favoriteModels ?? []).map((m) => ({ inst: i, model: m })));
  const hasFavorites = favoriteItems.length > 0;
  const defaultTab = instances.some((i) => i.id === shown.instance) ? shown.instance : (instances[0]?.id ?? "__favorites__");
  const activeTab =
    railTab === "__favorites__" && hasFavorites
      ? "__favorites__"
      : instances.some((i) => i.id === railTab)
        ? railTab
        : defaultTab;

  const pick = (next: Selection | null) => {
    onChange(next);
    setQuery("");
    setOpen(false);
  };
  const withMode = (s: Selection, mode: string | undefined): Selection => {
    const { mode: _, ...rest } = s;
    return mode ? { ...rest, mode } : rest;
  };
  const typed = query.trim();
  const isSearching = typed.length > 0;
  const customSlug = !!typed && MODEL_RE.test(typed) && (/[/:.-]/.test(typed) || instances.some((i) => modelsOf(view, i).length === 0));
  const listedInstances = isSearching
    ? instances
    : activeTab === "__favorites__"
      ? []
      : instances.filter((i) => i.id === activeTab);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setRailTab(defaultTab);
        } else {
          setQuery("");
          setShowLegacy(false);
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-8 min-w-0 max-w-36 shrink items-center gap-1.5 rounded-full px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label={`AI for this chat: ${label}${ai ? "" : " (default)"}`}
          title={ai ? `This chat's AI: ${nameOf(shown.instance)}, ${label}` : `Default AI: ${nameOf(shown.instance)}, ${label}`}
        >
          <ProviderLogo driver={driverOf(shown.instance)} inherit className="size-3.5 opacity-80" />
          <span className={cn("truncate", !ai && "opacity-70")}>{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent data-wheel-own side="top" align="end" onPointerDown={(e) => e.stopPropagation()} className="z-[60] flex w-[32rem] max-w-[calc(100vw-2rem)] overflow-hidden p-0">
        <ProviderRail
          instances={instances}
          selected={activeTab}
          hasFavorites={hasFavorites}
          deviceNameOf={(i) => view.devices.find((d) => d.id === i.device)?.name}
          onSelect={(next) => {
            setRailTab(next);
            setQuery("");
          }}
        />
        <Command className="min-w-0 flex-1 rounded-none">
          <CommandInput value={query} onValueChange={setQuery} placeholder="Search models…" />
          <CommandList className="max-h-72">
            <CommandEmpty>No models found</CommandEmpty>
            {fallback && (
              <CommandGroup>
                <CommandItem value="default" onSelect={() => pick(null)}>
                  <span className="flex-1">Default</span>
                  <span className="truncate text-xs text-muted-foreground">{shortSelectionLabel(fallback, nameOf(fallback.instance))}</span>
                  <Check className={cn("size-3.5", ai && "invisible")} />
                </CommandItem>
              </CommandGroup>
            )}
            {!isSearching && activeTab === "__favorites__" && (
              <CommandGroup heading="Favorites">
                {favoriteItems.map(({ inst, model: m }) => {
                  const infoMap = new Map(modelInfoOf(view, inst).map((x) => [x.id, x]));
                  const info = infoMap.get(m);
                  const sub = modelSubProvider(m, info);
                  return (
                    <CommandItem
                      key={`fav:${inst.id}:${m}`}
                      value={`favorite ${inst.id} ${inst.name} ${m} ${modelDisplayName(m, info)} ${sub ?? ""}`}
                      onSelect={() => pick(withMode({ instance: inst.id, model: m, effort: shown.effort }, shown.mode))}
                    >
                      <ProviderLogo driver={inst.driver} className="size-3.5" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{modelDisplayName(m, info)}</span>
                        <span className="truncate text-[10px] text-muted-foreground">{sub ? `${inst.name} · ${sub}` : inst.name}</span>
                      </span>
                      <Check className={cn("size-3.5", !(ai?.instance === inst.id && ai.model === m) && "invisible")} />
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )}
            {listedInstances.map((inst) => {
              const rawModels = modelsOf(view, inst);
              const infoMap = new Map(modelInfoOf(view, inst).map((x) => [x.id, x]));
              const own = effectiveSelection(set.settings, inst, rawModels);
              const keep = [own.model, ai?.instance === inst.id ? ai.model : ""];
              const baseModels = modelChoices(visibleModelsForPicker(rawModels, inst, keep), own.model);
              const allModels = ai?.instance === inst.id && ai.model ? modelChoices(baseModels, ai.model) : baseModels;
              const favSet = new Set(inst.favoriteModels ?? []);
              const legacyModels = allModels.filter((m) => infoMap.get(m)?.legacy && m !== ai?.model && !favSet.has(m));
              const legacySet = new Set(legacyModels);
              const mainModels = isSearching || showLegacy ? allModels : allModels.filter((m) => !legacySet.has(m));
              const groups = groupModelsByProvider(mainModels, infoMap);
              const hasSubProviders = groups.some((g) => g.provider);
              const renderItem = (m: string, subLabel?: string) => {
                const info = m ? infoMap.get(m) : undefined;
                const display = m ? modelDisplayName(m, info) : "Default model";
                return (
                  <CommandItem
                    key={`${inst.id}:${m}`}
                    value={`${inst.id} ${inst.name} ${inst.driver} ${m} ${display} ${m ? modelName(m) : "default model"} ${subLabel ?? ""}`}
                    onSelect={() => pick(withMode({ instance: inst.id, model: m, effort: shown.effort }, shown.mode))}
                  >
                    <ProviderLogo driver={inst.driver} className="size-3.5" />
                    <span className="flex-1 truncate">{display}</span>
                    {m && favSet.has(m) && <Star className="size-3 shrink-0 fill-amber-400 text-amber-400" />}
                    <Check className={cn("size-3.5", !(ai?.instance === inst.id && ai.model === m) && "invisible")} />
                  </CommandItem>
                );
              };
              const legacyToggle = !isSearching && legacyModels.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowLegacy((v) => !v)}
                  className="flex w-full items-center gap-1 px-2.5 py-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  <ChevronRight className={cn("size-3 transition-transform", showLegacy && "rotate-90")} />
                  {showLegacy ? "Hide older models" : `Older models (${legacyModels.length})`}
                </button>
              );
              if (hasSubProviders) {
                const ungrouped = groups.find((g) => !g.provider)?.models ?? [];
                return (
                  <div key={inst.id}>
                    {ungrouped.length > 0 && <CommandGroup heading={inst.name}>{ungrouped.map((m) => renderItem(m))}</CommandGroup>}
                    {groups
                      .filter((g) => g.provider)
                      .map((g) => (
                        <CommandGroup key={`${inst.id}:${g.provider}`} heading={`${inst.name} · ${g.label}`}>
                          {g.models.map((m) => renderItem(m, g.label))}
                        </CommandGroup>
                      ))}
                    {legacyToggle}
                  </div>
                );
              }
              return (
                <div key={inst.id}>
                  <CommandGroup heading={inst.name}>
                    {(mainModels.length ? mainModels : [""]).map((m) => renderItem(m))}
                  </CommandGroup>
                  {legacyToggle}
                </div>
              );
            })}
            {customSlug && instances.some((i) => !modelsOf(view, i).includes(typed)) && (
              <CommandGroup heading="Custom model">
                {instances
                  .filter((i) => !modelsOf(view, i).includes(typed))
                  .map((i) => (
                    <CommandItem
                      key={`custom:${i.id}:${typed}`}
                      value={`custom ${typed} ${i.name} ${i.driver}`}
                      onSelect={() => pick(withMode({ instance: i.id, model: typed, effort: shown.effort }, shown.mode))}
                    >
                      <ProviderLogo driver={i.driver} className="size-3.5" />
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
        <ModelOptionsColumn
          heading="Reasoning"
          efforts={activeEfforts}
          effort={shown.effort}
          fallbackEffort={fallback?.effort}
          modes={activeModes}
          mode={shown.mode}
          fallbackMode={fallback?.mode}
          onEffort={(e) => pick(withMode({ ...shown, effort: e }, shown.mode))}
          onMode={(nextMode) => pick(withMode(shown, nextMode))}
        />
      </PopoverContent>
    </Popover>
  );
}
