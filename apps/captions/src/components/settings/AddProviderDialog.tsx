import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Monitor } from "lucide-react";
import { DRIVERS, driverFields, isDefaultHome, type Driver, type DriverCatalog, type Effort, type MacReport, type PresetView, type ProviderInstance } from "@contracts/providers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { msg } from "./helpers";
import { DriverMark } from "./ProviderInstanceCard";
import { InstallHelp, SIGN_IN } from "./AiSetup";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { effortLabel, supportedEffortsFor } from "@/lib/providers";
import { ModelPicker } from "./ProviderDetail";
import { Row, SettingsDialog, SettingsDialogContent, SettingsSelect } from "./ui";

const supportsAccounts = (driver: Driver) => driver === "codex" || driver === "claude";

/** The id a new AI gets: "~/.claude-work" → "claude_work"; no folder → the tool's id. Starts with a letter, unique. */
export function instanceId(driver: Driver, home: string, taken: string[]): string {
  let base = home.trim() ? basename(home).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) : "";
  if (base && !/^[a-z]/.test(base)) base = `${driver}_${base}`;
  base = base || driver;
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}_${n}`;
  return id;
}

/** "Claude (work)" for ~/.claude-work; "Codex" or "Antigravity" with no custom folder. */
export function defaultName(driver: Driver, home: string): string {
  const label = DRIVERS.find((d) => d.id === driver)?.label ?? driver;
  const part = driverFields(driver).home ? basename(home).replace(/^\./, "").replace(/^(claude|codex|grok|gemini)[-_]?/i, "") : "";
  return part ? `${label} (${part})` : label;
}

/**
 * The one way an AI is built from the add dialog's answers: the tool, its folder (empty = the tool's default), its name, the
 * computer that runs it, and for the local command its program. The Settings page sends it on; setup's Connect builds the
 * same shape on the server (addInstanceTo).
 */
export function buildInstance(o: { driver: Driver; home?: string; name: string; device: string; takenIds: string[]; command?: string }): ProviderInstance {
  const home = (o.home ?? "").trim();
  return {
    id: instanceId(o.driver, home, o.takenIds),
    driver: o.driver,
    name: o.name.trim(),
    enabled: true,
    device: o.device,
    ...(home ? { home } : {}),
    ...(o.driver === "acp" && o.command?.trim() ? { acp: { command: o.command.trim(), args: [] } } : {}),
  };
}

function basename(home: string): string {
  return home.trim().replace(/\/+$/, "").split("/").pop() ?? "";
}

/**
 * The tool tiles, one grid for every path. Tools the computer has come first and say "Installed"; the featured ones follow;
 * the rest sit behind "Show more". A tool the Mac app can't run is disabled with the server's reason.
 */
export function ToolGrid({
  catalog,
  report,
  driver,
  showMore,
  added,
  presets,
  presetId,
  onPick,
  onPreset,
  onToggleMore,
}: {
  catalog: DriverCatalog | null;
  report: MacReport | null;
  driver: Driver | null;
  showMore: boolean;
  /** tools already added on this computer */
  added: Driver[];
  /** a plug-in's ready-made AI, shown as a tile */
  presets?: PresetView[];
  presetId?: string;
  onPick: (d: Driver) => void;
  onPreset?: (p: PresetView) => void;
  onToggleMore: () => void;
}) {
  const all: Array<{ id: Driver; label: string; featured: boolean }> = [
    ...DRIVERS.map((d) => ({ id: d.id as Driver, label: d.label, featured: d.featured })),
    ...(catalog?.drivers ?? []).filter((e) => !DRIVERS.some((d) => d.id === e.id)).map((e) => ({ id: e.id, label: e.label, featured: e.featured })),
  ];
  const installed = (id: Driver) => !!report?.drivers.find((x) => x.driver === id)?.installed;
  const shown = all
    .filter((d) => d.featured || installed(d.id) || showMore)
    .sort((a, b) => Number(installed(b.id)) - Number(installed(a.id)));
  const tile = (d: { id: Driver; label: string }) => {
    const entry = catalog?.drivers.find((x) => x.id === d.id);
    const runs = !!entry?.runs;
    const another = added.includes(d.id) && (supportsAccounts(d.id) || d.id === "acp");
    const isAdded = added.includes(d.id) && !another;
    return (
      <Tile
        key={d.id}
        driver={d.id}
        label={d.label}
        selected={driver === d.id && !presetId}
        disabled={(!!catalog && !runs) || isAdded}
        sub={isAdded ? "Added" : !catalog ? undefined : !runs ? (entry?.reason ?? "Not supported by the Mac app") : another ? (d.id === "acp" ? "Add another command" : "Add another account") : installed(d.id) ? "Installed" : undefined}
        onClick={() => onPick(d.id)}
      />
    );
  };
  const presetTile = (p: PresetView) => {
    const runs = !!catalog?.drivers.find((d) => d.id === p.driver)?.runs;
    return <Tile key={`preset-${p.id}`} driver={p.driver} label={p.name} selected={p.id === presetId} disabled={!runs || !onPreset} sub={p.badge} onClick={() => onPreset?.(p)} />;
  };
  const hidden = all.some((d) => !d.featured && !installed(d.id));
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {(presets ?? []).map(presetTile)}
        {shown.map(tile)}
      </div>
      {hidden && (
        <Button type="button" variant="ghost" size="xs" aria-expanded={showMore} onClick={onToggleMore}>
          {showMore ? "Show less" : "Show more"}
          <ChevronDown className={cn("transition-transform", showMore && "rotate-180")} />
        </Button>
      )}
    </div>
  );
}

function Tile({ driver, label, selected, disabled, sub, onClick }: { driver: Driver; label: string; selected: boolean; disabled: boolean; sub?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        "flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60",
        selected ? "border-primary bg-primary/5 ring-1 ring-primary" : "border-border/60 hover:bg-accent/50",
      )}
    >
      <DriverMark driver={driver} className="size-5" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-foreground">{label}</span>
        {sub && <span className="block truncate text-xs text-muted-foreground">{sub}</span>}
      </span>
      {selected && (
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
          <Check className="size-3" />
        </span>
      )}
    </button>
  );
}

export function AddProviderDialog({
  deviceName,
  report,
  instances,
  initialDriver,
  onClose,
  onAdd,
  onAdded,
  signInFor,
  onBackgroundError,
  canInstall,
  onInstall,
  installing,
}: {
  deviceName: string;
  report: MacReport | null;
  instances: ProviderInstance[];
  /** a tool to start on (an installed one listed on the page) */
  initialDriver?: Driver;
  onClose: () => void;
  /** Adds the AI to the page's set (the page sets its computer). Throws a sentence when it can't. */
  onAdd: (inst: ProviderInstance) => Promise<ProviderInstance | void>;
  onAdded?: (inst: ProviderInstance) => void;
  signInFor?: (driver: Driver) => ((inst: ProviderInstance) => void) | undefined;
  /** called when an install or save fails after the user switched to another tool or closed the dialog */
  onBackgroundError?: (message: string) => void;
  /** whether the app can install this tool on the computer (this Mac) */
  canInstall?: (d: Driver) => boolean;
  /** installs it: true, or the sentence that says why not */
  onInstall?: (d: Driver) => Promise<true | string>;
  /** a tool's install progress while it runs ("Installing…", "Downloading 42%") */
  installing?: (d: Driver) => string | undefined;
}) {
  const [driver, setDriver] = useState<Driver | null>(initialDriver ?? null);
  const [step, setStep] = useState(initialDriver ? 1 : 0);
  const [preset, setPreset] = useState<PresetView>();
  const [custom, setCustom] = useState(false);
  const [model, setModel] = useState<string>();
  const [effort, setEffort] = useState<Effort>("recommended");
  // A long install may finish while the person is setting up another account.
  const draft = useRef(0);
  const mounted = useRef(true);
  // Switching to another draft lets an install finish. Explicit cancellation abandons its pending add.
  const cancelled = useRef(false);
  const cancel = () => {
    cancelled.current = true;
    onClose();
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [showMore, setShowMore] = useState(false);
  const [home, setHome] = useState("");
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [command, setCommand] = useState("");
  const [saving, setSaving] = useState<Record<string, true>>({});
  const [error, setError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<DriverCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/providers/drivers")
      .then(async (r) => {
        const j = (await r.json().catch(() => null)) as (DriverCatalog & { error?: string }) | null;
        if (!r.ok) throw new Error(j?.error || `Request failed (${r.status})`);
        return j as DriverCatalog;
      })
      .then(setCatalog)
      .catch((e: unknown) => setCatalogError(msg(e)));
  }, []);

  const entry = catalog?.drivers.find((d) => d.id === driver);
  const runs = !!entry?.runs;
  const found = driver ? report?.drivers.find((x) => x.driver === driver) : undefined;
  const accountPicker = driver && supportsAccounts(driver) && !preset;
  const homes = report?.homes.filter((h) => h.driver === driver) ?? [];
  const folders = ["", ...new Set(homes.filter((h) => !isDefaultHome(h.driver, h.home)).map((h) => h.home))];
  const chosenHome = home.trim().replace(/\/+$/, "");
  const used = (folder: string) => instances.some((i) =>
    i.driver === driver && (i.home ?? "").replace(/\/+$/, "") === folder && i.preset === preset?.id && i.acp?.command === (command.trim() || undefined),
  );
  const label = driver ? (nameDraft ?? preset?.name ?? defaultName(driver, chosenHome)) : "";
  const toolLabel = entry?.label ?? "";
  const source = preset ? undefined : homes.find((h) => chosenHome ? h.home === chosenHome : isDefaultHome(h.driver, h.home));
  const fallback = chosenHome || preset ? undefined : found;
  const info = source?.modelInfo ?? fallback?.modelInfo ?? [];
  const models = source?.models ?? fallback?.models ?? info.map((m) => m.id);
  const infoById = new Map(info.map((m) => [m.id, m]));
  const selected = model ?? models[0] ?? "";
  const efforts = supportedEffortsFor(infoById.get(selected));
  const missing = found?.installed === false;
  const installLabel = driver ? installing?.(driver) : undefined;
  const installFirst = !!driver && missing && !!onInstall && !!canInstall?.(driver);
  const needsLogin = !chosenHome && !preset && (installFirst || found?.signedIn === false);
  const signIn = driver && needsLogin && (!missing || installFirst) ? signInFor?.(driver) : undefined;
  const busy = !!driver && (!!saving[driver] || !!installLabel);
  const antigravityRuns = !!catalog?.drivers.find((d) => d.id === "antigravity")?.runs;
  const antigravityAdded = instances.some((i) => i.driver === "antigravity");

  const chooseHome = (value: string, other = false) => {
    draft.current++;
    setCustom(other);
    setHome(value);
    setModel(undefined);
    setEffort("recommended");
    setError(null);
  };
  const pick = (d: Driver, next?: PresetView) => {
    if (driver === d && next?.id === preset?.id) return;
    setDriver(d);
    setPreset(next);
    chooseHome(next?.home ?? "");
    setNameDraft(null);
    setCommand("");
  };
  const go = (next: number) => {
    if (busy && step === 2) draft.current++;
    setError(null);
    setStep(next);
  };
  const submit = async () => {
    if (!driver) return setError("Choose a provider.");
    if (!runs) return setError(entry?.reason ?? "Not supported by the Mac app");
    if (step === 0) return go(1);
    if (!label.trim()) return setError("Enter a display name.");
    if (custom && (!/^\/Users\/[^/]+\/.+/.test(chosenHome) || isDefaultHome(driver, chosenHome))) {
      return setError("Enter a different account folder inside your Mac user folder, or choose Default folder.");
    }
    if (driver === "acp" && !command.trim()) return setError("Enter a command.");
    if (used(chosenHome)) return setError(accountPicker ? "Choose another account folder." : "Already added on this computer.");
    if (step === 1) return go(2);
    if (busy) return;
    const target = driver;
    const current = draft.current;
    const inst = buildInstance({ driver, home: chosenHome, name: label, device: "", takenIds: instances.map((i) => i.id), command });
    const active = () => mounted.current && !cancelled.current && current === draft.current;
    setError(null);
    setSaving((s) => ({ ...s, [target]: true }));
    try {
      if (installFirst) {
        const result = await onInstall!(target);
        if (cancelled.current) return;
        if (result !== true) throw new Error(result);
      }
      const next = { ...inst, model: selected, effort, ...(preset && { preset: preset.id }) };
      const saved = (await onAdd(next)) ?? next;
      if (active()) {
        onAdded?.(saved);
        onClose();
        signIn?.(saved);
      }
    } catch (e) {
      if (cancelled.current) return;
      if (active()) setError(msg(e));
      else onBackgroundError?.(msg(e));
    } finally {
      if (mounted.current) setSaving(({ [target]: _, ...rest }) => rest);
    }
  };

  return (
    <SettingsDialog open onOpenChange={(open) => !open && cancel()}>
      <SettingsDialogContent className="max-h-[90dvh] gap-0 overflow-hidden p-0 sm:max-w-[38rem]">
        <form className="flex max-h-[90dvh] min-w-0 flex-col" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <DialogHeader className="gap-1 px-5 pt-5">
            <DialogTitle>Add provider</DialogTitle>
            <DialogDescription className="flex items-center gap-1.5 text-xs"><Monitor className="size-3.5" />{deviceName}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-3 gap-2 border-b px-5 pt-4">
            {["Provider", "Account", "Setup"].map((title, i) => (
              <button
                type="button" key={title} aria-current={step === i ? "step" : undefined}
                disabled={i >= step} onClick={() => go(i)}
                className={cn("flex items-center gap-1.5 border-b-2 pb-2.5 text-xs font-medium",
                  step === i ? "border-primary" : "border-transparent text-muted-foreground enabled:hover:text-foreground")}
              >
                <span className={cn("grid size-5 place-items-center rounded-full", i <= step ? "bg-primary text-primary-foreground" : "bg-muted")}>
                  {i < step ? <Check className="size-3" /> : i + 1}
                </span>
                {title}
              </button>
            ))}
          </div>
          <div key={step} className="min-h-0 space-y-4 overflow-y-auto px-5 py-5">
            {step === 0 && (
              <ToolGrid
                catalog={catalog} report={report} driver={driver} showMore={showMore}
                added={instances.filter((i) => !i.preset).map((i) => i.driver)}
                presets={catalog?.presets?.filter((p) => !instances.some((i) => i.preset === p.id))}
                presetId={preset?.id} onPick={pick} onPreset={(p) => pick(p.driver, p)}
                onToggleMore={() => setShowMore((s) => !s)}
              />
            )}
            {driver && step > 0 && (
              <div className="flex items-center gap-2.5">
                <DriverMark driver={driver} className="size-6" />
                <div className="min-w-0">
                  <div className="break-words text-sm font-semibold">{step === 1 ? preset?.name ?? toolLabel : label}</div>
                  <div className="break-all text-xs text-muted-foreground">
                    {step === 2 && accountPicker ? chosenHome || "Default folder" : found?.installed ? ["Installed", found.version].filter(Boolean).join(" · ") : missing ? "Not installed" : deviceName}
                  </div>
                </div>
              </div>
            )}
            {step === 1 && driver === "gemini" && antigravityRuns && (
              <div className="space-y-2 rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">
                <p>{antigravityAdded ? "Antigravity is already added on this computer." : "Use Antigravity for Google models instead. It supports more tools and thinking levels."}</p>
                {!antigravityAdded && <Button type="button" size="sm" variant="outline" onClick={() => pick("antigravity")}>Use Antigravity</Button>}
              </div>
            )}
            {step === 1 && accountPicker && (
              <fieldset className="space-y-2">
                <legend className="mb-1 text-sm font-medium">Account folder</legend>
                {folders.map((path) => (
                  <label key={path} className={cn("flex items-center gap-2 rounded-md border px-3 py-2 text-sm",
                    used(path) ? "text-muted-foreground" : !custom && home === path ? "border-primary bg-primary/5" : "cursor-pointer")}>
                    <input type="radio" name="folder" checked={!custom && home === path && !used(path)} disabled={used(path)} onChange={() => chooseHome(path)} />
                    <span className="min-w-0 flex-1 break-all">{path || "Default folder"}</span>
                    {used(path) && <span className="text-xs">Added</span>}
                  </label>
                ))}
                <label className="flex cursor-pointer items-center gap-2 px-3 py-1 text-sm">
                  <input type="radio" name="folder" checked={custom} onChange={() => chooseHome("", true)} />Other folder
                </label>
                {custom && <Input aria-label="Account folder" placeholder={`/Users/you/.${driver}-work`} value={home} onChange={(e) => chooseHome(e.target.value, true)} />}
              </fieldset>
            )}
            {step === 1 && (
              <label className="block space-y-1.5 text-sm font-medium">
                <span>Display name</span>
                <Input aria-label="Name" maxLength={60} value={label} onChange={(e) => setNameDraft(e.target.value)} />
              </label>
            )}
            {step === 1 && driver === "acp" && (
              <label className="block space-y-1.5 text-sm font-medium">
                <span>Command</span>
                <Input aria-label="Command" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="Path to an ACP program" />
              </label>
            )}
            {step === 2 && driver && (
              <>
                <div className="divide-y rounded-lg border">
                  <Row title="Model" control={
                    <ModelPicker value={selected} models={models} infoById={infoById}
                      onChange={(id) => { setModel(id); setEffort("recommended"); }} />
                  } />
                  {efforts.length > 0 && <Row title="Thinking" control={
                    <SettingsSelect label="Thinking level" value={effort} onValueChange={(value) => setEffort(value as Effort)}
                      options={efforts.map((e) => ({ value: e, label: effortLabel(e) }))} />
                  } />}
                </div>
                {missing && !installFirst && <InstallHelp driver={driver} home={chosenHome} />}
                {installFirst && <p className="text-sm text-muted-foreground">{toolLabel} will be installed on {deviceName}{signIn ? " and sign-in will open" : ""}.</p>}
                {needsLogin && !missing && !signIn && SIGN_IN[driver] && (
                  <p className="text-sm text-muted-foreground">To sign in on {deviceName}, run <code>{SIGN_IN[driver]}</code> in Terminal.</p>
                )}
              </>
            )}
          </div>
          {(error || catalogError) && <p role="alert" className="px-5 pb-3 text-sm text-destructive">{error ?? catalogError}</p>}
          <DialogFooter className="flex-row items-center border-t px-5 py-3">
            {step > 0 && <Button type="button" variant="ghost" className="mr-auto" onClick={() => go(step - 1)}>Back</Button>}
            <Button type="button" variant="outline" onClick={cancel}>Cancel</Button>
            <Button type="submit" disabled={!catalog || (step === 2 && busy)}>
              {step < 2 ? "Next" : installLabel ?? (busy ? "Saving…" : installFirst ? "Install and add" : signIn ? "Add and sign in" : "Add provider")}
            </Button>
          </DialogFooter>
        </form>
      </SettingsDialogContent>
    </SettingsDialog>
  );
}
