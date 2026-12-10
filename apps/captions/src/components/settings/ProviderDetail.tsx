import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ArrowDown, ArrowLeft, ArrowUp, Check, ChevronDown, Plus, RefreshCw, Star, X } from "lucide-react";
import {
  DRIVERS,
  driverFields,
  ENV_NAME_RE,
  MODEL_RE,
  type Effort,
  type ModelInfo,
  type ProviderCheck,
  type ProviderInstance,
} from "@contracts/providers";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import {
  effortLabel,
  groupModelsByProvider,
  modelChoices,
  modelDisplayName,
  modelName,
  modelSubProvider,
  orderModelsForInstance,
  supportedEffortsFor,
  visibleModelsForPicker,
} from "@/lib/providers";
import { fmtAgo } from "./helpers";
import { cn } from "@/lib/utils";
import { DriverMark, PROVIDER_ROW, type ProviderStatus } from "./ProviderInstanceCard";
import { InstallHelp, SignInHelp } from "./AiSetup";
import { Advanced, RowMenu, Row, SettingsSelect, Status, TextField, saveFailed, type RowMenuItem } from "./ui";

/**
 * One AI provider's settings: the right half of the Providers panel from `lg`, its own page below it. Rows with a line
 * between them, no cards of their own: Status, Name, Model, Thinking, Mode (when advertised), Models (show/hide,
 * favorites, ordering, custom IDs, refresh), and Advanced with only the fields the Mac reads for this tool.
 */
export function ProviderDetail({
  inst,
  status,
  check,
  checking,
  canTest,
  models,
  modelInfo,
  selection,
  isDefault = false,
  computers,
  computerNote,
  backTo,
  onChange,
  onTest,
  onRefreshModels,
  refreshingModels,
  onSignIn,
  signingIn,
  install,
  onMove,
  onRemove,
  onDeleteProgram,
}: {
  inst: ProviderInstance;
  status: ProviderStatus;
  check?: ProviderCheck;
  checking: boolean;
  /** a test can run now: the computer is online and no test is running */
  canTest: boolean;
  /** the models this AI offers; empty = the tool's own default */
  models: string[];
  /** rich per-model metadata (names, sub-providers, supported efforts, modes) when known */
  modelInfo?: ModelInfo[];
  /** the model, thinking level, and optional mode it really runs with (effectiveSelection) */
  selection: { model: string; effort: Effort; mode?: string };
  /** whether this provider is currently the set's Default (allows clearing model back to Tool default) */
  isDefault?: boolean;
  /** the computers this AI can move to (only when it runs on none, or on one that was removed) */
  computers?: Array<{ id: string; name: string }>;
  /** the state of its computer, when that needs saying: "Computer removed" */
  computerNote?: string;
  /** below `lg` this page is a sub-page: its back arrow goes here */
  backTo?: string;
  onChange: (patch: Partial<ProviderInstance>) => void;
  onTest: () => void;
  /** re-probes live models on this provider's computer */
  onRefreshModels?: () => void;
  refreshingModels?: boolean;
  /** set only where the Mac app shows this page and the AI is on this Mac: opens the CLI's sign-in in Terminal */
  onSignIn?: () => void;
  /** true while a sign-in flow for this provider is in progress */
  signingIn?: boolean;
  /** the Install button, where the app can install this AI (this Mac); absent: the lines that say how */
  install?: ReactNode;
  onMove?: (deviceId: string) => void;
  onRemove: () => void;
  /** a program the app downloaded for this AI (Antigravity) on this computer: deletes it, the sign-in stays */
  onDeleteProgram?: () => void;
}) {
  const driver = DRIVERS.find((d) => d.id === inst.driver);
  const fields = driverFields(inst.driver);
  const infoById = new Map((modelInfo ?? []).map((m) => [m.id, m]));
  const selectedInfo = selection.model ? infoById.get(selection.model) : undefined;
  const efforts = supportedEffortsFor(selectedInfo);
  const modes = selectedInfo?.modes ?? modelInfo?.find((m) => m.modes?.length)?.modes ?? [];
  const showMode = modes.length > 0 || !!selection.mode;
  const testTitle = "Sends one short test question.";
  // what is true when it works: the last test, its model and how long it took
  const answered = check?.ok && !check.note
    ? `Tested ${fmtAgo(check.at)}${check.model ? ` · ${modelName(check.model)}` : ""}${check.ms > 0 ? ` · ${(check.ms / 1000).toFixed(1)} s` : ""}`
    : undefined;
  const menu: RowMenuItem[] = [
    {
      label: "Test",
      tooltip: testTitle,
      onSelect: () => {
        if (!canTest) throw new Error(checking ? "A test is running." : "Computer offline");
        onTest();
      },
    },
    ...(onRefreshModels
      ? [{ label: "Refresh models", onSelect: onRefreshModels }]
      : []),
    ...(onDeleteProgram
      ? [{ label: "Delete program", destructive: true, onSelect: onDeleteProgram, confirm: { title: "Delete the Antigravity program?", body: "The downloaded program is deleted from this computer; the sign-in stays.", ok: "Delete" } }]
      : []),
    {
      label: "Remove",
      destructive: true,
      onSelect: onRemove,
      confirm: { title: `Remove ${inst.name}?`, body: "Its settings are removed from Creator Toolset; its sign-in on the computer stays.", ok: "Remove" },
    },
  ];
  const statusLine = (
    <span className="flex min-w-0">
      {checking ? (
        "Testing…"
      ) : status.text && status.tone !== "neutral" ? (
        <Status tone={status.tone}>{status.text}</Status>
      ) : (
        [status.text, answered ?? (status.text ? "" : "Not tested")].filter(Boolean).join(" · ")
      )}
    </span>
  );
  const effortChoices = efforts.length ? (efforts.includes(selection.effort) ? efforts : [...efforts, selection.effort]) : [];

  return (
    <div className="min-w-0 [&>*+*]:border-t [&>*+*]:border-border/50">
      <div className={cn(PROVIDER_ROW, "flex items-center gap-2.5 px-3 sm:px-4")}>
        {backTo && (
          <Button asChild variant="ghost" size="icon-xs" className="lg:hidden" aria-label="Back to Providers">
            <Link to={backTo}>
              <ArrowLeft />
            </Link>
          </Button>
        )}
        <DriverMark driver={inst.driver} className="size-5" />
        <h3 className="min-w-0 flex-1 truncate text-base font-semibold text-foreground">{inst.name}</h3>
        <RowMenu label={`${inst.name} actions`} items={menu} />
      </div>

      <Row
        title="Status"
        description={statusLine}
        control={
          status.action === "test" ? (
            <Button size="sm" variant="outline" className="min-w-28 justify-center" disabled={!canTest || checking} title={testTitle} onClick={onTest}>
              {checking ? "Testing…" : "Test"}
            </Button>
          ) : status.action === "sign-in" && onSignIn ? (
            <Button size="sm" variant="outline" disabled={signingIn} onClick={onSignIn}>
              {signingIn ? "Signing in…" : "Sign in"}
            </Button>
          ) : status.action === "install" ? (
            install
          ) : undefined
        }
      >
        {status.action === "install" && !install && <InstallHelp driver={inst.driver} />}
        {status.action === "sign-in" && !onSignIn && <SignInHelp driver={inst.driver} computer="its computer" />}
        {status.tone !== "neutral" && check && !check.ok && check.error && <p className="break-words text-xs text-muted-foreground">{check.error}</p>}
      </Row>

      {computers && onMove && (
        <Row
          title="Computer"
          description={computerNote ? <Status tone="attention">{computerNote}</Status> : undefined}
          control={
            <SettingsSelect
              label="Computer"
              value="choose"
              onValueChange={(id) => id !== "choose" && onMove(id)}
              options={[{ value: "choose", label: "Choose" }, ...computers.map((c) => ({ value: c.id, label: c.name }))]}
            />
          }
        />
      )}

      <Row
        title="Name"
        control={<TextField label="Name" value={inst.name} placeholder={driver?.label} onCommit={(v) => onChange({ name: v.trim() || inst.name })} />}
      />
      <Row
        title="Model"
        description="Used unless a job sets its own."
        control={
          <ModelPicker
            value={selection.model}
            models={visibleModelsForPicker(models, inst, [selection.model])}
            infoById={infoById}
            allowToolDefault={isDefault || models.length === 0 || !selection.model}
            onChange={(m) => onChange({ model: m })}
          />
        }
      />
      <Row
        title="Thinking"
        control={
          effortChoices.length > 0 ? (
            <SettingsSelect
              label="Thinking level"
              value={selection.effort}
              onValueChange={(e) => onChange({ effort: e as ProviderInstance["effort"] })}
              options={effortChoices.map((e) => ({ value: e, label: effortLabel(e) }))}
            />
          ) : (
            <span className="text-sm text-muted-foreground">None</span>
          )
        }
      />
      {showMode && (
        <Row
          title="Mode"
          description="Agent mode used unless a job sets its own."
          control={
            <SettingsSelect
              label="Mode"
              value={selection.mode || "default"}
              onValueChange={(m) => onChange({ mode: m === "default" ? "" : m })}
              options={[
                { value: "default", label: "Default" },
                ...modes.map((m) => ({ value: m.id, label: m.label })),
                ...(selection.mode && !modes.some((m) => m.id === selection.mode)
                  ? [{ value: selection.mode, label: selection.mode }]
                  : []),
              ]}
            />
          }
        />
      )}

      <ProviderModelsManager
        inst={inst}
        models={models}
        infoById={infoById}
        onChange={onChange}
        onRefresh={onRefreshModels}
        refreshing={refreshingModels}
      />

      {/* folded only with three rows or more: one or two are drawn open, as rows of the panel */}
      {(fields.home || fields.program || fields.args || fields.env) && (
        <Rare fold={[fields.home, fields.program, fields.args, fields.env].filter(Boolean).length >= 3}>
          {fields.home && (
            <Row
              title="Account folder"
              description="Empty uses the tool's default folder."
              control={
                <TextField label="Account folder" value={inst.home ?? ""} placeholder="Default folder" onCommit={(v) => onChange({ home: v.trim() || undefined })} />
              }
            />
          )}
          {fields.program && (
            <Row
              title="Program"
              description="Full path to the program, if not the installed one."
              control={
                <TextField label="Program" value={inst.binaryPath ?? ""} placeholder="/usr/local/bin/…" onCommit={(v) => onChange({ binaryPath: v.trim() || undefined })} />
              }
            />
          )}
          {fields.args && (
            <ListField title="Arguments" description="Passed to the program, in this order." add="Add argument" label="Argument" value={inst.launchArgs ?? []} onCommit={(list) => onChange({ launchArgs: list.length ? list : undefined })} />
          )}
          {fields.env && (
            <ListField
              title="Variables"
              description="Names only: the values come from the computer that runs it."
              add="Add variable"
              label="Variable name"
              placeholder="API_KEY"
              valid={ENV_NAME_RE}
              invalid="A variable name is letters, digits and _, not starting with a digit."
              value={inst.envNames ?? []}
              onCommit={(list) => onChange({ envNames: list.length ? list : undefined })}
            />
          )}
        </Rare>
      )}
    </div>
  );
}

const Rare = ({ fold, children }: { fold: boolean; children: ReactNode }) => (fold ? <Advanced summary="Advanced">{children}</Advanced> : <>{children}</>);

/**
 * Searchable model picker with real sub-provider grouping (for `provider/model` slugs such as OpenCode's) and direct
 * custom model ID entry when the typed value is not in the discovered list.
 */
function ModelPicker({
  value,
  models,
  infoById,
  allowToolDefault,
  onChange,
}: {
  value: string;
  models: string[];
  infoById: ReadonlyMap<string, ModelInfo>;
  allowToolDefault: boolean;
  onChange: (model: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const choices = modelChoices(models, value);
  const groups = groupModelsByProvider(choices, infoById);
  const typed = query.trim();
  const canUseTyped = !!typed && MODEL_RE.test(typed) && !choices.includes(typed);
  const selectedInfo = value ? infoById.get(value) : undefined;
  const selectedSub = value ? modelSubProvider(value, selectedInfo) : undefined;

  const pick = (next: string) => {
    onChange(next);
    setQuery("");
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Model"
          title={value || "Tool default"}
          className="flex h-9 w-full items-center gap-2 rounded-md border border-input bg-background px-3 text-left text-sm shadow-xs transition-colors hover:bg-accent/50 sm:w-64"
        >
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            {value ? (
              <>
                <span className="truncate text-foreground">{modelDisplayName(value, selectedInfo)}</span>
                {selectedSub && <span className="shrink-0 truncate text-xs text-muted-foreground">{selectedSub}</span>}
              </>
            ) : (
              <span className="truncate text-muted-foreground">Tool default</span>
            )}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" onPointerDown={(e) => e.stopPropagation()} className="z-[60] w-80 max-w-[calc(100vw-2rem)] p-0">
        <Command>
          <CommandInput value={query} onValueChange={setQuery} placeholder="Search or enter model ID…" />
          <CommandList className="max-h-72">
            <CommandEmpty>{typed && !MODEL_RE.test(typed) ? "Invalid model ID" : "No models found"}</CommandEmpty>
            {allowToolDefault && (
              <CommandGroup>
                <CommandItem value="tool default" onSelect={() => pick("")}>
                  <span className="flex-1 truncate text-muted-foreground">Tool default</span>
                  <Check className={cn("size-3.5 shrink-0", !!value && "invisible")} />
                </CommandItem>
              </CommandGroup>
            )}
            {groups.map((g, idx) => (
              <CommandGroup key={g.provider ?? `g-${idx}`} heading={g.label}>
                {g.models.map((m) => {
                  const info = infoById.get(m);
                  const display = modelDisplayName(m, info);
                  return (
                    <CommandItem key={m} value={`${m} ${display} ${modelName(m)} ${g.label ?? ""}`} onSelect={() => pick(m)}>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{display}</span>
                        {(g.provider || display !== m) && <span className="truncate font-mono text-[10px] text-muted-foreground">{m}</span>}
                      </span>
                      <Check className={cn("size-3.5 shrink-0", value !== m && "invisible")} />
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}
            {canUseTyped && (
              <CommandGroup heading="Custom">
                <CommandItem value={`use custom ${typed}`} onSelect={() => pick(typed)}>
                  <span className="flex-1 truncate font-mono text-xs">{typed}</span>
                  <span className="shrink-0 text-[10px] text-muted-foreground">Use</span>
                </CommandItem>
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

const FILTER_THRESHOLD = 8;

/**
 * Full model list for a provider: filter, favorite (star), show/hide in pickers (with Hide all / Show all),
 * reorder, refresh live catalog, and add/remove custom model IDs.
 */
function ProviderModelsManager({
  inst,
  models,
  infoById,
  onChange,
  onRefresh,
  refreshing,
}: {
  inst: ProviderInstance;
  models: string[];
  infoById: ReadonlyMap<string, ModelInfo>;
  onChange: (patch: Partial<ProviderInstance>) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  const [filter, setFilter] = useState("");
  const [adding, setAdding] = useState(false);

  const customList = inst.customModels ?? [];
  const customSet = new Set(customList);
  const favSet = new Set(inst.favoriteModels ?? []);
  const hiddenSet = new Set((inst.hiddenModels ?? []).filter((m) => !customSet.has(m)));
  // Keep any starred model that temporarily dropped out of discovery so its star can still be cleared.
  const allIds = [...new Set([...models, ...customList, ...(inst.favoriteModels ?? [])])];
  const ordered = orderModelsForInstance(allIds, inst);
  const discoveredIds = allIds.filter((id) => !customSet.has(id));
  const allHidden = discoveredIds.length > 0 && discoveredIds.every((id) => hiddenSet.has(id));
  const favCount = ordered.filter((id) => favSet.has(id)).length;
  const hiddenCount = discoveredIds.filter((id) => hiddenSet.has(id)).length;

  const showFilter = allIds.length > FILTER_THRESHOLD;
  const q = filter.trim().toLowerCase();
  const visible = q
    ? ordered.filter((id) => {
        const info = infoById.get(id);
        const name = modelDisplayName(id, info).toLowerCase();
        const sub = (modelSubProvider(id, info) ?? "").toLowerCase();
        return id.toLowerCase().includes(q) || name.includes(q) || sub.includes(q);
      })
    : ordered;

  const groupOf = (id: string) => (favSet.has(id) ? "favorite" : hiddenSet.has(id) ? "hidden" : "shown");

  const toggleFavorite = (id: string) => {
    const addingFav = !favSet.has(id);
    const nextFav = addingFav ? [...(inst.favoriteModels ?? []), id] : (inst.favoriteModels ?? []).filter((m) => m !== id);
    const nextHidden = addingFav && hiddenSet.has(id) ? (inst.hiddenModels ?? []).filter((m) => m !== id) : inst.hiddenModels;
    onChange({
      favoriteModels: nextFav.length ? nextFav : undefined,
      ...(addingFav && hiddenSet.has(id) ? { hiddenModels: nextHidden?.length ? nextHidden : undefined } : {}),
    });
  };

  const setHidden = (id: string, hide: boolean) => {
    const nextHidden = hide
      ? [...new Set([...(inst.hiddenModels ?? []), id])]
      : (inst.hiddenModels ?? []).filter((m) => m !== id);
    const nextFav = hide && favSet.has(id) ? (inst.favoriteModels ?? []).filter((m) => m !== id) : inst.favoriteModels;
    onChange({
      hiddenModels: nextHidden.length ? nextHidden : undefined,
      ...(hide && favSet.has(id) ? { favoriteModels: nextFav?.length ? nextFav : undefined } : {}),
    });
  };

  const toggleAllHidden = () => {
    const nextHidden = allHidden ? [] : discoveredIds;
    const hideSet = new Set(nextHidden);
    const nextFav = (inst.favoriteModels ?? []).filter((m) => !hideSet.has(m));
    onChange({
      hiddenModels: nextHidden.length ? nextHidden : undefined,
      ...(hideSet.size > 0 && nextFav.length !== (inst.favoriteModels ?? []).length
        ? { favoriteModels: nextFav.length ? nextFav : undefined }
        : {}),
    });
  };

  const move = (id: string, dir: -1 | 1) => {
    const idx = ordered.indexOf(id);
    const nextIdx = idx + dir;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ordered.length) return;
    if (groupOf(ordered[idx]!) !== groupOf(ordered[nextIdx]!)) return;
    const next = [...ordered];
    [next[idx], next[nextIdx]] = [next[nextIdx]!, next[idx]!];
    onChange({ modelOrder: next });
  };

  const addCustom = (raw: string) => {
    const slug = raw.trim();
    if (!slug) return;
    if (!MODEL_RE.test(slug)) {
      saveFailed("A model ID uses letters, digits, ., _, /, : and -.");
      return false;
    }
    if (customSet.has(slug)) return true;
    onChange({ customModels: [...customList, slug] });
    return true;
  };

  const removeCustom = (slug: string) => {
    const nextCustom = customList.filter((m) => m !== slug);
    const nextFav = (inst.favoriteModels ?? []).filter((m) => m !== slug);
    const nextOrder = (inst.modelOrder ?? []).filter((m) => m !== slug);
    onChange({
      customModels: nextCustom.length ? nextCustom : undefined,
      ...(inst.favoriteModels ? { favoriteModels: nextFav.length ? nextFav : undefined } : {}),
      ...(inst.modelOrder ? { modelOrder: nextOrder.length ? nextOrder : undefined } : {}),
    });
  };

  const summary = [
    `${allIds.length} ${allIds.length === 1 ? "model" : "models"}`,
    favCount > 0 ? `${favCount} ${favCount === 1 ? "favorite" : "favorites"}` : "",
    hiddenCount > 0 ? `${hiddenCount} hidden` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Row
      title="Models"
      description={allIds.length > 0 ? summary : "Choose which models appear in pickers, or add a model ID."}
      control={
        <div className="flex flex-wrap items-center gap-1.5">
          {onRefresh && (
            <Button size="sm" variant="ghost" disabled={refreshing} onClick={onRefresh} aria-label="Refresh models" title="Refresh models">
              <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
              <span className="hidden sm:inline">{refreshing ? "Refreshing…" : "Refresh"}</span>
            </Button>
          )}
          {discoveredIds.length > 0 && (
            <Button size="sm" variant="ghost" onClick={toggleAllHidden}>
              {allHidden ? "Show all" : "Hide all"}
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={customList.length >= 50} onClick={() => setAdding(true)}>
            <Plus /> Add model
          </Button>
        </div>
      }
    >
      <div className="space-y-2">
        {showFilter && (
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) {
                e.stopPropagation();
                setFilter("");
              }
            }}
            aria-label="Filter models"
            placeholder="Filter models"
            spellCheck={false}
            className="h-8 w-full rounded-md border border-input bg-transparent px-2.5 text-xs outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring sm:w-64"
          />
        )}

        {adding && (
          <div className="flex items-center gap-1.5">
            <input
              autoFocus
              aria-label="Model ID"
              spellCheck={false}
              className="h-8 w-full rounded-md border border-input bg-transparent px-2.5 font-mono text-xs outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive sm:w-64"
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (!v) {
                  setAdding(false);
                  return;
                }
                if (addCustom(v) === false) {
                  e.target.setAttribute("aria-invalid", "true");
                  return;
                }
                setAdding(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") {
                  e.currentTarget.value = "";
                  setAdding(false);
                }
              }}
            />
            <Button size="xs" variant="ghost" onMouseDown={(e) => e.preventDefault()} onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </div>
        )}

        {visible.length > 0 && (
          <div className="max-h-72 overflow-y-auto rounded-md border border-border/50 divide-y divide-border/40">
            {visible.map((id, idx) => {
              const info = infoById.get(id);
              const isCustom = customSet.has(id);
              const isFav = favSet.has(id);
              const isHidden = hiddenSet.has(id);
              const group = groupOf(id);
              const prev = visible[idx - 1];
              const startsGroup = !prev || groupOf(prev) !== group;
              const label = modelDisplayName(id, info);
              const sub = modelSubProvider(id, info);
              const noThinking = info?.efforts !== undefined && info.efforts.length === 0;
              const ordIdx = ordered.indexOf(id);
              const canUp = !q && !isHidden && ordIdx > 0 && groupOf(ordered[ordIdx - 1]!) === group;
              const canDown = !q && !isHidden && ordIdx < ordered.length - 1 && groupOf(ordered[ordIdx + 1]!) === group;

              return (
                <div key={id}>
                  {startsGroup && (favCount > 0 || hiddenCount > 0) && (
                    <div className="bg-muted/30 px-2.5 py-1 text-[10px] font-medium text-muted-foreground">
                      {group === "favorite" ? "Favorites" : group === "hidden" ? "Hidden" : "Shown"}
                    </div>
                  )}
                  <div className={cn("flex items-center gap-2 px-2 py-1.5 text-xs hover:bg-muted/30", isHidden && "opacity-55")}>
                    <button
                      type="button"
                      aria-label={isFav ? `Remove ${id} from favorites` : `Favorite ${id}`}
                      title={isFav ? "Remove from favorites" : "Add to favorites"}
                      onClick={() => toggleFavorite(id)}
                      className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <Star className={cn("size-3.5", isFav && "fill-amber-400 text-amber-400")} />
                    </button>
                    <div className="min-w-0 flex-1" title={id}>
                      <div className="flex items-baseline gap-1.5">
                        <span className="truncate font-medium text-foreground">{label}</span>
                        {sub && <span className="shrink-0 truncate text-[11px] text-muted-foreground">{sub}</span>}
                        {isCustom && <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">Custom</span>}
                        {noThinking && <span className="shrink-0 text-[10px] text-muted-foreground">No thinking</span>}
                      </div>
                      {label !== id && <div className="truncate font-mono text-[10px] text-muted-foreground/80">{id}</div>}
                    </div>
                    {!q && !isHidden && (
                      <div className="flex shrink-0 items-center">
                        <Button size="icon-xs" variant="ghost" disabled={!canUp} aria-label={`Move ${id} up`} onClick={() => move(id, -1)}>
                          <ArrowUp className="size-3" />
                        </Button>
                        <Button size="icon-xs" variant="ghost" disabled={!canDown} aria-label={`Move ${id} down`} onClick={() => move(id, 1)}>
                          <ArrowDown className="size-3" />
                        </Button>
                      </div>
                    )}
                    {isCustom ? (
                      <Button size="icon-xs" variant="ghost" aria-label={`Remove ${id}`} onClick={() => removeCustom(id)}>
                        <X className="size-3.5" />
                      </Button>
                    ) : (
                      <Switch
                        checked={!isHidden}
                        aria-label={`Show ${id} in pickers`}
                        onCheckedChange={(checked) => setHidden(id, !checked)}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {q && visible.length === 0 && <p className="text-xs text-muted-foreground">No matching models.</p>}
      </div>
    </Row>
  );
}

/** A list of short values (arguments, variable names): one field each with its remove button, and Add for one more. Saved as each field is left. */
function ListField({ title, description, add, label, placeholder, valid, invalid, value, onCommit }: {
  title: string;
  description: string;
  add: string;
  label: string;
  placeholder?: string;
  /** what an item must match; a field that does not keeps its text, marked, and nothing is saved */
  valid?: RegExp;
  invalid?: string;
  value: string[];
  onCommit: (list: string[]) => void;
}) {
  const [adding, setAdding] = useState(false);
  const wrong = (v: string) => !!valid && !!v.trim() && !valid.test(v.trim());
  const save = (list: string[]) => onCommit(list.map((x) => x.trim()).filter(Boolean));
  return (
    <Row
      title={title}
      description={description}
      control={
        // the server keeps 32 at most
        <Button size="sm" variant="outline" disabled={value.length >= 32} onClick={() => setAdding(true)}>
          <Plus /> {add}
        </Button>
      }
    >
      {(value.length > 0 || adding) && (
        <div className="space-y-1.5">
          {value.map((v, i) => (
            // keyed by place: a save never remounts a row, so a remove clicked right after an edit still lands
            <div key={i} className="flex items-center gap-1.5">
              <TextField
                label={label}
                value={v}
                className="font-mono text-xs"
                onCommit={(next) => {
                  if (wrong(next)) throw new Error(invalid);
                  save(value.map((x, j) => (j === i ? next : x)));
                }}
              />
              {/* the field keeps focus, so its blur doesn't save and re-render the list under the click */}
              <Button size="icon-xs" variant="ghost" aria-label={`Remove ${v}`} onMouseDown={(e) => e.preventDefault()} onClick={() => save(value.filter((_, j) => j !== i))}>
                <X />
              </Button>
            </div>
          ))}
          {adding && (
            <input
              autoFocus
              aria-label={label}
              placeholder={placeholder}
              spellCheck={false}
              className="h-8 w-full rounded-md border border-input bg-transparent px-3 font-mono text-xs outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive sm:w-64"
              onBlur={(e) => {
                // a wrong name stays in the box, marked, until it is fixed or Escape drops it
                if (wrong(e.target.value)) {
                  e.target.setAttribute("aria-invalid", "true");
                  return saveFailed(invalid ?? "That can't be saved.");
                }
                if (e.target.value.trim()) save([...value, e.target.value]);
                setAdding(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") {
                  e.currentTarget.value = ""; // a blur as the box goes away then saves nothing
                  setAdding(false);
                }
              }}
            />
          )}
        </div>
      )}
    </Row>
  );
}
