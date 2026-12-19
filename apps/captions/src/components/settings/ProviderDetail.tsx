import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ArrowDown, ArrowLeft, ArrowUp, Check, ChevronDown, Plus, RefreshCw, Search, Star, X } from "lucide-react";
import {
  DRIVERS,
  driverFields,
  ENV_NAME_RE,
  MODEL_RE,
  MAX_CUSTOM_MODELS,
  MAX_FAVORITE_MODELS,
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
import { DriverMark, type ProviderStatus } from "./ProviderInstanceCard";
import { InstallHelp, SignInHelp } from "./AiSetup";
import { Advanced, RowMenu, Row, SettingsSelect, Status, TextField, saveFailed, type RowMenuItem } from "./ui";

/** The list selects an editor. Only an explicit action changes the default provider. */
export function ProviderDetail({
  inst,
  status,
  fallbacks,
  check,
  checking,
  canTest,
  models,
  modelInfo,
  selection,
  isDefault = false,
  onMakeDefault,
  computer,
  signedIn,
  version,
  source,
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
  fallbacks?: string[];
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
  isDefault?: boolean;
  onMakeDefault?: () => void;
  computer?: string;
  signedIn?: boolean;
  version?: string;
  source?: { manager?: string; skipped?: string };
  /** the computers this AI can move to (only when it runs on none, or on one that was removed) */
  computers?: Array<{ id: string; name: string }>;
  /** the state of its computer, when that needs saying: "Computer removed" */
  computerNote?: string;
  /** in a narrow window this page is a sub-page: its back arrow goes here */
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
  const modes = selectedInfo?.modes ?? (selection.model ? [] : modelInfo?.find((m) => m.modes?.length)?.modes ?? []);
  const showMode = modes.length > 0 || !!selection.mode;
  const testTitle = `Send one short test question to ${selection.model ? modelDisplayName(selection.model, selectedInfo) : "the tool’s default model"}.`;
  // An ordinary request also updates the status. Only a timed test has a duration.
  const answered = check?.ok && !check.note
    ? `${check.ms ? "Tested" : "Last success"} ${fmtAgo(check.at)}${check.model ? ` · ${modelName(check.model)}` : ""}${check.ms > 0 ? ` · ${(check.ms / 1000).toFixed(1)} s` : ""}`
    : undefined;
  const menu: RowMenuItem[] = [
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
  const chooseModel = (model: string) => {
    const next = infoById.get(model);
    const available = supportedEffortsFor(next);
    onChange({
      model,
      ...(!available.includes(selection.effort) ? { effort: "recommended" } : {}),
      ...(selection.mode && !next?.modes?.some((m) => m.id === selection.mode) ? { mode: "" } : {}),
    });
  };
  const statusLine = (
    <span className="flex min-w-0">
      {!inst.enabled && !status.action ? "Off" : checking ? (
        "Testing…"
      ) : status.text && status.tone !== "neutral" ? (
        <Status tone={status.tone}>{status.text}{check && !check.ok && status.action === "test" ? ` · ${fmtAgo(check.at)}` : ""}</Status>
      ) : (
        [status.text || (signedIn ? "Signed in" : ""), answered ?? (status.text ? "" : "Not tested")].filter(Boolean).join(" · ")
      )}
    </span>
  );
  const effortChoices = efforts.length && !efforts.includes(selection.effort) ? [...efforts, selection.effort] : efforts;

  return (
    <div className="provider-fields min-w-0 space-y-5 py-4">
      <div>
        <div className="flex items-center gap-2.5 px-3 pb-2 sm:px-4">
          {backTo && (
            <Button asChild variant="ghost" size="icon-xs" className="provider-back" aria-label="Back to Providers">
              <Link to={backTo}>
                <ArrowLeft />
              </Link>
            </Button>
          )}
          <DriverMark driver={inst.driver} className="size-5" />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-base font-semibold" title={inst.name}>{inst.name}</h3>
            <p className="truncate text-xs text-muted-foreground">{[computer, version && `v${version}`, source?.skipped ?? source?.manager].filter(Boolean).join(" · ")}</p>
          </div>
          {isDefault ? <span className="text-xs font-medium text-muted-foreground">Default</span> : onMakeDefault && (
            <Button variant="outline" size="xs" onClick={onMakeDefault}>Make default</Button>
          )}
          <RowMenu label={`${inst.name} actions`} items={menu} />
        </div>

        <Row
          className="provider-field"
          title="Status"
          description={statusLine}
          control={
            status.action === "install" ? install : (
              <div className="flex items-center gap-2">
                {status.action === "sign-in" && onSignIn && (
                  <Button size="sm" variant="outline" disabled={signingIn} onClick={onSignIn}>
                    {signingIn ? "Signing in…" : "Sign in"}
                  </Button>
                )}
                <Button size="sm" variant="outline" disabled={!canTest || checking} title={testTitle} onClick={onTest}>
                  {checking ? "Testing…" : "Test"}
                </Button>
              </div>
            )
          }
        >
          {!checking && check?.answeredAt && (!check.ok || check.note) && (
            <p className="text-xs text-muted-foreground">Last answered {fmtAgo(check.answeredAt)}</p>
          )}
          {!!fallbacks?.length && (
            <p className="text-xs text-muted-foreground">Available at a plan limit · {fallbacks.join(", ")}</p>
          )}
          {status.action === "install" && !install && <InstallHelp driver={inst.driver} home={inst.home} />}
          {!checking && status.action === "test" && (
            <p className="text-xs text-muted-foreground">
              {status.text === "Computer offline"
                ? "Open the Mac app on that computer, then try Test again."
                : "Use Test to send a short request with the selected model and refresh this status."}
            </p>
          )}
          {status.action === "sign-in" && !onSignIn && <SignInHelp driver={inst.driver} home={inst.home} computer={computer ?? "its computer"} />}
          {status.tone !== "neutral" && check && !check.ok && check.error && (
            <details className="text-xs text-muted-foreground" open={status.action === "test" && check.error.length <= 125}>
              <summary className="cursor-pointer">Error details{check.model ? ` · ${modelName(check.model)}` : ""}</summary>
              <p className="mt-1.5 select-text [overflow-wrap:anywhere]">{check.error}</p>
            </details>
          )}
        </Row>

        {computers && onMove && (
          <Row
            className="provider-field"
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
          className="provider-field"
          title="Display name"
          control={<TextField label="Name" maxLength={60} value={inst.name} placeholder={driver?.label} onCommit={(v) => onChange({ name: v.trim() || inst.name })} />}
        />
      </div>
      <div>
        <h4 className="px-3 pb-1 text-sm font-semibold sm:px-4">Setup</h4>
        <Row
          className="provider-field"
          title="Model"
          description={isDefault ? "Used by jobs set to Default." : "Used when this provider is chosen."}
          control={
            <ModelPicker
              value={selection.model}
              models={visibleModelsForPicker(models, inst, [selection.model])}
              infoById={infoById}
              onChange={chooseModel}
            />
          }
        />
        <Row
          className="provider-field"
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
            className="provider-field"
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

        {(fields.home || fields.program || fields.args || fields.env) && (
          <Rare fold={[fields.home, fields.program, fields.args, fields.env].filter(Boolean).length >= 3}>
            {fields.home && (
              <Row
                className="provider-field"
                title="Account folder"
                description="Leave blank to use the default."
                control={
                  <TextField label="Account folder" value={inst.home ?? ""} placeholder="Default folder" onCommit={(v) => onChange({ home: v.trim() || undefined })} />
                }
              />
            )}
            {fields.program && (
              <Row
                className="provider-field"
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
      <ProviderModelsManager
        inst={inst}
        selected={selection.model}
        onPick={chooseModel}
        models={models}
        infoById={infoById}
        onChange={onChange}
        onRefresh={onRefreshModels}
        refreshing={refreshingModels}
      />
    </div>
  );
}

const Rare = ({ fold, children }: { fold: boolean; children: ReactNode }) => (fold ? <Advanced summary="Advanced">{children}</Advanced> : <>{children}</>);

/**
 * Searchable model picker with real sub-provider grouping (for `provider/model` slugs such as OpenCode's) and direct
 * custom model ID entry when the typed value is not in the discovered list.
 */
export function ModelPicker({
  value,
  models,
  infoById,
  onChange,
}: {
  value: string;
  models: string[];
  infoById: ReadonlyMap<string, ModelInfo>;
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
            <CommandGroup>
              <CommandItem value="tool default" onSelect={() => pick("")}>
                <span className="flex-1 truncate text-muted-foreground">Tool default</span>
                <Check className={cn("size-3.5 shrink-0", !!value && "invisible")} />
              </CommandItem>
            </CommandGroup>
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
  selected,
  onPick,
  models,
  infoById,
  onChange,
  onRefresh,
  refreshing,
}: {
  inst: ProviderInstance;
  selected: string;
  onPick: (model: string) => void;
  models: string[];
  infoById: ReadonlyMap<string, ModelInfo>;
  onChange: (patch: Partial<ProviderInstance>) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  const [filter, setFilter] = useState("");
  const [draft, setDraft] = useState<string | null>(null);
  const [modelError, setModelError] = useState("");

  const customList = inst.customModels ?? [];
  const customSet = new Set(customList);
  const favSet = new Set(inst.favoriteModels ?? []);
  const favoritesFull = favSet.size >= MAX_FAVORITE_MODELS;
  const hiddenSet = new Set((inst.hiddenModels ?? []).filter((m) => !customSet.has(m)));
  // Keep any starred model that temporarily dropped out of discovery so its star can still be cleared.
  const allIds = [...new Set([...models, ...customList, ...(inst.favoriteModels ?? [])])];
  const ordered = orderModelsForInstance(allIds, inst);
  const discoveredIds = allIds.filter((id) => !customSet.has(id));
  const allHidden = discoveredIds.length > 0 && discoveredIds.every((id) => hiddenSet.has(id));
  const favCount = ordered.filter((id) => favSet.has(id)).length;
  const hiddenCount = discoveredIds.filter((id) => hiddenSet.has(id)).length;

  const showFilter = allIds.length > FILTER_THRESHOLD || !!filter;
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

  const addCustom = () => {
    const slug = draft?.trim() ?? "";
    if (!MODEL_RE.test(slug)) return setModelError("Enter a model ID using letters, digits, dots, underscores, slashes, colons or hyphens.");
    if (allIds.includes(slug)) return setModelError("This model is already listed.");
    onChange({ customModels: [...customList, slug] });
    setFilter("");
    setDraft(null);
  };

  const removeCustom = (slug: string) => {
    const nextCustom = customList.filter((m) => m !== slug);
    const nextFav = (inst.favoriteModels ?? []).filter((m) => m !== slug);
    const nextOrder = (inst.modelOrder ?? []).filter((m) => m !== slug);
    onChange({
      ...(selected === slug ? { model: "", effort: "recommended", mode: "" } : {}),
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
    <section className="space-y-2 px-3 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">Models</h4>
        {onRefresh && (
          <Button size="xs" variant="ghost" disabled={refreshing} onClick={onRefresh} aria-label="Refresh models" title="Refresh models">
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            {refreshing ? "Refreshing…" : "Refresh"}
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        Select a model to use it. Switches show or hide models in menus.
        {favoritesFull && " Remove a favorite to add another."}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {showFilter ? (
          <label className="relative min-w-32 flex-1">
            <Search className="absolute left-2 top-2 size-3.5 text-muted-foreground" />
            <input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter) { e.stopPropagation(); setFilter(""); }
              }}
              aria-label="Filter models"
              placeholder="Filter models"
              spellCheck={false}
              className="h-8 w-full rounded-md border border-input bg-transparent pl-7 pr-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </label>
        ) : <span className="mr-auto text-xs text-muted-foreground">{summary}</span>}
        {discoveredIds.length > 0 && (
          <Button size="xs" variant="ghost" onClick={toggleAllHidden}>
            {allHidden ? "Show all" : "Hide all"}
          </Button>
        )}
        <Button size="xs" variant="outline" disabled={customList.length >= MAX_CUSTOM_MODELS || draft !== null} onClick={() => { setDraft(""); setModelError(""); }}>
          <Plus /> Add model
        </Button>
      </div>
      {draft !== null && (
        <form onSubmit={(e) => { e.preventDefault(); addCustom(); }}>
          <div className="flex items-center gap-1.5">
            <input
              autoFocus required aria-label="Model ID" spellCheck={false}
              className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2.5 font-mono text-xs focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive"
              placeholder="Model ID" value={draft} aria-invalid={!!modelError}
              onChange={(e) => { setDraft(e.target.value); setModelError(""); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") { e.stopPropagation(); setDraft(null); }
              }}
            />
            <Button type="button" size="xs" variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
            <Button type="submit" size="xs">Add</Button>
          </div>
          {modelError && <p role="alert" className="mt-1 text-xs text-destructive">{modelError}</p>}
        </form>
      )}
      <div>
        {visible.length > 0 && (
          <div className="provider-model-list -mx-2">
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
                  <div className={cn("group flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs hover:bg-muted/50", isHidden && "opacity-60", selected === id && "bg-muted/70")}>
                    <button
                      type="button"
                      aria-label={isFav ? `Remove ${id} from favorites` : `Favorite ${id}`}
                      disabled={!isFav && favoritesFull}
                      title={isFav ? "Remove from favorites" : favoritesFull ? "Remove a favorite to add another" : "Add to favorites"}
                      onClick={() => toggleFavorite(id)}
                      className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                    >
                      <Star className={cn("size-3.5", isFav && "fill-amber-400 text-amber-400")} />
                    </button>
                    <button
                      type="button" aria-pressed={selected === id} title={id} aria-label={`Use model ${label}`}
                      className="flex min-w-0 flex-1 items-center gap-1.5 rounded py-1 text-left focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => onPick(id)}
                    >
                      <span className="truncate font-medium">{label}</span>
                      {selected === id && <Check className="size-3.5 shrink-0" />}
                      {sub && <span className="truncate text-[11px] text-muted-foreground">{sub}</span>}
                      {isCustom && <span className="shrink-0 text-[11px] text-muted-foreground">Custom</span>}
                      {noThinking && <span className="truncate text-[11px] text-muted-foreground">No thinking</span>}
                    </button>
                    {!q && !isHidden && (
                      <div className="provider-move flex shrink-0 items-center">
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
        {!visible.length && <p className="py-1 text-xs text-muted-foreground">{q ? "No matching models." : "No models reported yet."}</p>}
      </div>
    </section>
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
      className="provider-field"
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
