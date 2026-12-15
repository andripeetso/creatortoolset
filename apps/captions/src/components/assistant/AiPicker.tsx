import { useState } from "react";
import { Check } from "lucide-react";
import type { ModelInfo, Selection } from "@contracts/providers";
import { activeSet, modelInfoOf, modelsOf, shortSelectionLabel, supportedEffortsFor, useProviders } from "@/lib/providers";
import { ModelListPane, ModelOptionsColumn, ProviderRail, resolveModeForPick, withSelectionMode } from "@/components/settings/JobAiPicker";
import { ProviderLogo } from "@/components/settings/ProviderLogos";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { CommandGroup, CommandItem } from "@/components/ui/command";
import { cn } from "@/lib/utils";

/**
 * The message box's AI button, in both chats: 3-pane picker with left provider rail (Favorites + providers),
 * sub-provider grouped models respecting hidden/favorite settings, and dynamic Reasoning + Mode options.
 */
export function AiPicker({ ai, fallback: given, onChange, forLayouts = false }: { ai?: Selection; fallback?: Selection; onChange: (ai: Selection | null) => void; forLayouts?: boolean }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showLegacy, setShowLegacy] = useState(false);
  const [railTab, setRailTab] = useState<string>("");
  const view = useProviders().data;
  const set = view && activeSet(view);
  const base = given ?? (forLayouts ? set?.settings.jobs.workshop : undefined) ?? set?.settings.default;
  const fallback: Selection | undefined = forLayouts && base ? { ...base, effort: "low" } : base;
  const shown = ai ?? fallback;
  if (!view || !set || !shown) return null;

  const installedOnDevice = (i: (typeof set.settings.instances)[number]) => {
    if (i.binaryPath) return true;
    const found = view.devices.find((d) => d.id === i.device)?.report?.drivers.find((d) => d.driver === i.driver);
    return !found || found.installed;
  };
  const instances = set.settings.instances.filter((i) => i.enabled && i.device && (i.id === shown.instance || installedOnDevice(i)));
  const infoMaps = new Map<string, Map<string, ModelInfo>>(
    set.settings.instances.map((i) => [i.id, new Map(modelInfoOf(view, i).map((m) => [m.id, m]))]),
  );
  const activeInfoMap = infoMaps.get(shown.instance) ?? new Map<string, ModelInfo>();
  const activeInfo = shown.model ? activeInfoMap.get(shown.model) : undefined;
  const fallbackInfo = fallback?.model ? infoMaps.get(fallback.instance)?.get(fallback.model) : undefined;
  const activeEfforts = supportedEffortsFor(activeInfo);
  const activeModes = activeInfo?.modes ?? [...activeInfoMap.values()].find((m) => m.modes?.length)?.modes ?? [];
  const nameOf = (id: string) => set.settings.instances.find((i) => i.id === id)?.name ?? "AI";
  const driverOf = (id: string) => set.settings.instances.find((i) => i.id === id)?.driver ?? "";
  const label = shortSelectionLabel(shown, nameOf(shown.instance), activeInfo);

  const hasFavorites = instances.some((i) => (i.favoriteModels?.length ?? 0) > 0);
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
          aria-label={forLayouts ? `Layout model · ${label}` : `AI for this chat: ${label}${ai ? "" : " (default)"}`}
          title={forLayouts ? `Layout model · ${nameOf(shown.instance)}, ${label} · Low effort` : ai ? `This chat's AI: ${nameOf(shown.instance)}, ${label}` : `Default AI: ${nameOf(shown.instance)}, ${label}`}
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
        <ModelListPane
          placeholder="Search models…"
          query={query}
          onQueryChange={setQuery}
          activeTab={activeTab}
          set={set.settings}
          visibleInstances={instances}
          listModels={(i) => modelsOf(view, i)}
          infoMaps={infoMaps}
          showDefaultModelOption={false}
          defaultModelLabel="Default model"
          showDefaultBadge={false}
          isSelected={(inst, m) => ai?.instance === inst.id && ai.model === m}
          selectedModelOf={(inst) => (ai?.instance === inst.id ? ai.model : "")}
          onPickModel={(inst, m) => {
            const nextMode = resolveModeForPick(inst, m, infoMaps.get(inst.id) ?? new Map(), shown.instance, shown.mode);
            pick(forLayouts ? { instance: inst.id, model: m, effort: "low" } : withSelectionMode({ instance: inst.id, model: m, effort: shown.effort }, nextMode));
          }}
          showLegacy={showLegacy}
          onToggleLegacy={() => setShowLegacy((v) => !v)}
          topGroups={
            fallback && (
              <CommandGroup>
                <CommandItem value="default" onSelect={() => pick(null)}>
                  <span className="flex-1">Default</span>
                  <span className="truncate text-xs text-muted-foreground">{shortSelectionLabel(fallback, nameOf(fallback.instance), fallbackInfo)}</span>
                  <Check className={cn("size-3.5", ai && "invisible")} />
                </CommandItem>
              </CommandGroup>
            )
          }
        />
        {!forLayouts && <ModelOptionsColumn
          heading="Reasoning"
          efforts={activeEfforts}
          effort={shown.effort}
          fallbackEffort={fallback?.effort}
          modes={activeModes}
          mode={shown.mode}
          fallbackMode={fallback?.mode}
          onEffort={(e) => pick(withSelectionMode({ ...shown, effort: e }, shown.mode))}
          onMode={(nextMode) => pick(withSelectionMode(shown, nextMode))}
        />}
      </PopoverContent>
    </Popover>
  );
}
